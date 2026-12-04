"""The conservative PET-MAD-1.6 evaluator for isolated and fixed-cell geometries."""

from dataclasses import dataclass

import numpy as np
from pes_net_cuda_failure import raise_if_cuda_context_lost


def load_pet(checkpoint, device, *, memory_budget=None):
    from upet.ase import UPETCalculator

    calculator = UPETCalculator(checkpoint_path=checkpoint, device=device, dtype='float32',
                                non_conservative=False, uncertainty_threshold=None)
    calculator._base_calculator.set(do_gradients_with_energy=False)
    calculator._es_pet_memory_budget = memory_budget
    return calculator


def fixed_cell_basis(cell):
    a, b, _ = cell
    first = a / np.linalg.norm(a)
    perpendicular = b - np.dot(b, first) * first
    second = perpendicular / np.linalg.norm(perpendicular)
    return np.column_stack((first, second, np.cross(first, second)))


def _resident_fast_pet(calculator):
    if not hasattr(calculator, "_es_fast_pet"):
        from pes_net_cuda_failure import require_warp_cuda
        require_warp_cuda(calculator._base_calculator._device)
        from pes_net_pet_fast import FastPet

        calculator._es_fast_pet = FastPet(calculator, memory_budget=getattr(calculator, "_es_pet_memory_budget", None))
    return calculator._es_fast_pet


class PetLayout:
    def __init__(self, atoms):
        self.atoms = atoms.copy()
        self.fast_geometry = None
        self.basis = fixed_cell_basis(atoms.cell.array) if atoms.pbc.all() else None
        if self.basis is not None:
            self.atoms.set_cell(np.round(atoms.cell.array @ self.basis, 13), scale_atoms=False)

    def close(self):
        geometry, self.fast_geometry = self.fast_geometry, None
        if geometry is not None:
            geometry.close()

    def _fast_layout(self, evaluator):
        if self.fast_geometry is None or self.fast_geometry.evaluator is not evaluator:
            from pes_net_pet_fast import FastPetGeometry

            self.close()
            self.fast_geometry = FastPetGeometry(evaluator, self.atoms)
        return self.fast_geometry

    def evaluate(self, calculator, positions, gradient):
        base = getattr(calculator, "_base_calculator", None)
        device = getattr(base, "_device", None)
        if getattr(device, "type", None) != "cuda" or (self.basis is None and self.atoms.pbc.any()):
            return self.evaluate_ase(calculator, positions, gradient)
        accelerated = None
        try:
            accelerated = _resident_fast_pet(calculator)
            geometry = self._fast_layout(accelerated)
            cartesian = positions if self.basis is None else positions @ self.basis
            energy, derivative, details = geometry.evaluate(cartesian, gradient)
            if derivative is not None and self.basis is not None:
                derivative = derivative @ self.basis.T
            return energy, derivative, {**self.identity(), **details}
        except (AttributeError, ImportError, KeyError, OverflowError, RuntimeError, TypeError, ValueError) as error:
            raise_if_cuda_context_lost(error)
            failure = type(error).__name__
            if accelerated is not None and isinstance(error, RuntimeError):
                accelerated.recover(error)
        energy, derivative, details = self.evaluate_ase(calculator, positions, gradient)
        return energy, derivative, {**details, "petFallback": failure}

    def identity(self):
        return dict(precision="float32", electronicStateMode="trained-state",
                    coordinateConvention="fixed-cell-basis" if self.basis is not None else "original-cartesian",
                    gradientMode="conservative-autograd", petEnergyAccumulation="atomic-float64")

    def evaluate_ase(self, calculator, positions, gradient):
        from ase.calculators.calculator import all_changes

        self.atoms.positions[:] = positions if self.basis is None else positions @ self.basis
        # The model's per-system CUDA indexed reduction is order-dependent.
        # Use the native atomic output and a stable float64 total even on fallback.
        calculator.calculate(self.atoms, ['energies', 'forces'] if gradient else ['energies'], all_changes)
        energies = np.asarray(calculator.results['energies'], dtype=np.float64)
        if energies.shape != (len(self.atoms),) or not np.isfinite(energies).all():
            raise ValueError("PET did not return one finite energy for each atom")
        e = float(energies.sum(dtype=np.float64))
        g = -np.asarray(calculator.results['forces']) if gradient else None
        if gradient and self.basis is not None:
            g = g @ self.basis.T
        return e, g, {**self.identity(), "petEvaluationMode": "ase", "energyGradientMode": "eager"}


@dataclass(frozen=True)
class PetBatchRow:
    layout: PetLayout
    positions: np.ndarray
    charge: int
    multiplicity: int


def evaluate_pet_batch(calculator, rows, *, gradient=True):
    """Return ordered eV and Cartesian eV/Å from one resident PET forward.

    The dispatch lane owns the layouts and handles resource backoff or scalar
    fallback. Positions are in the original basis and may vary for each row.
    """
    rows = tuple(rows)
    if not rows:
        return []
    if len(rows) == 1:
        row = rows[0]
        return [row.layout.evaluate(calculator, row.positions, gradient)]

    base = getattr(calculator, "_base_calculator", None)
    if getattr(getattr(base, "_device", None), "type", None) != "cuda":
        raise NotImplementedError("Fast PET batches require the CUDA evaluator")
    electronic_state = rows[0].charge, rows[0].multiplicity
    for row in rows:
        if (row.charge, row.multiplicity) != electronic_state:
            raise ValueError("A PET batch requires the same electronic state for every row")
        if row.layout.basis is None and row.layout.atoms.pbc.any():
            raise NotImplementedError("Fast PET batches require isolated or fully periodic rows")
        if row.positions.shape != (len(row.layout.atoms), 3) or not np.isfinite(row.positions).all():
            raise ValueError("Invalid PET batch positions")

    try:
        evaluator = _resident_fast_pet(calculator)
        geometries = [row.layout._fast_layout(evaluator) for row in rows]
        coords = [row.positions if row.layout.basis is None else row.positions @ row.layout.basis for row in rows]
        values = evaluator.evaluate_many(geometries, coords, gradient)
    except (ImportError, RuntimeError) as error:
        from pes_net_accelerator_orb import gpu_neighbor_jit_unavailable

        raise_if_cuda_context_lost(error)
        if not (isinstance(error, ImportError) or gpu_neighbor_jit_unavailable(error)):
            raise
        raise NotImplementedError('The original PET evaluator owns this GPU graph fallback.') from error
    results = []
    for row, (energy, derivative) in zip(rows, values, strict=True):
        if derivative is not None and row.layout.basis is not None:
            derivative = derivative @ row.layout.basis.T
        details = row.layout.identity()
        details.update(petEvaluationMode="fast-pet-batch-eager", energyGradientMode="batch")
        results.append((energy, derivative, details))
    return results
