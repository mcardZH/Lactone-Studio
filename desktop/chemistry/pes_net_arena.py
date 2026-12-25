"""Cell-dependent FastPet and native D3 kernels for analytic stress."""

import numpy as np
import torch

from pes_net_dispersion import HARTREE_EV, BOHR_ANGSTROM


class PetStress:
    """Keep the model resident and rebind the fixed-cell layout on deformation."""

    def __init__(self, calculator):
        from pes_net_pet import _resident_fast_pet

        self.core = _resident_fast_pet(calculator)
        self.geometry = None
        self.identity = None
        self.rebinds = 0

    def close(self):
        if self.geometry is not None:
            self.geometry.close()
            self.geometry = None
            self.identity = None

    def _bind(self, atoms):
        from pes_net_pet_fast import FastPetGeometry

        cell = np.array(atoms.cell.array, dtype=np.float64, copy=True)
        identity = (tuple(atoms.numbers), tuple(atoms.pbc), cell.tobytes())
        if identity != self.identity:
            self.close()
            self.geometry = FastPetGeometry(self.core, atoms)
            self.identity = identity
            self.rebinds += 1
        return self.geometry

    def evaluate(self, atoms, *, forces=True, stress=False, use_graph=True):
        if not atoms.pbc.all():
            raise ValueError("PET stress expects a fully periodic cell")
        geometry = self._bind(atoms)
        if not stress:
            energy, gradient, details = geometry.evaluate(atoms.positions, forces, use_graph=use_graph)
            return energy, -gradient if forces else None, None, details

        positions = torch.as_tensor(atoms.positions, dtype=self.core.dtype, device=self.core.device)
        positions.requires_grad_(forces)
        strain = torch.zeros((3, 3), dtype=positions.dtype, device=positions.device, requires_grad=True)
        transform = torch.eye(3, dtype=positions.dtype, device=positions.device) + (strain + strain.T) / 2
        centers, neighbors, shifts = geometry._neighbors(positions)
        cell = geometry.cell @ transform
        batch = self.core.backend.preprocess(
            positions @ transform, centers, neighbors, geometry.species, cell, shifts,
            geometry.systems, self.core.model.cutoff_width_adaptive,
        )
        energy = self.core.energy(batch, cell, geometry.systems)
        derivatives = torch.autograd.grad(energy, (positions, strain) if forces else (strain,))
        f = -derivatives[0].detach().cpu().numpy().astype(np.float64) * self.core.scale if forces else None
        sigma = derivatives[-1].detach().cpu().numpy().astype(np.float64) * self.core.scale / atoms.get_volume()
        return float(energy.item()) * self.core.scale + geometry.offset, f, sigma, {"mode": "strain-autograd"}


class D3Overlay:
    """Rebind native D3 on cell changes; expose its virial in ASE stress convention."""

    def __init__(self, api, cutoffs):
        self.api = api
        self.cutoffs = cutoffs
        self.layout = None
        self.identity = None
        self.rebinds = 0

    def close(self):
        if self.layout is not None:
            self.layout.close()
            self.layout = None
            self.identity = None

    def evaluate(self, atoms, forces=True, stress=False):
        cell = np.asarray(atoms.cell.array, dtype=np.float64)
        identity = (tuple(atoms.numbers), tuple(atoms.pbc), cell.tobytes())
        if identity != self.identity:
            self.close()
            self.layout = self.api.create(atoms.numbers, atoms.positions, cell, atoms.pbc, self.cutoffs)
            self.identity = identity
            self.rebinds += 1
        energy, gradient = self.layout.evaluate(atoms.positions, forces or stress)
        force = -gradient.copy() * (HARTREE_EV / BOHR_ANGSTROM) if forces else None
        sigma = self.layout.virial.copy() * (HARTREE_EV / atoms.get_volume()) if stress else None
        return energy * HARTREE_EV, force, sigma
