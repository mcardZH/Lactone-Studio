"""Locked fixed-cell NET configurations for the application-owned broker."""

from contextlib import contextmanager, nullcontext
from io import BytesIO
import math
from numbers import Integral
import os
from pathlib import Path


ORB = 'orb-v3-omat'
POLAR = 'mace-polar-1-m'
MACE_HEADS = {
    'mace-mh1-omat-pbe': 'omat_pbe',
    'mace-mh1-oc20': 'oc20_usemppbe',
}


@contextmanager
def orb_precision():
    """Keep the tested ORB-v3 precision local to this broker call."""
    import torch
    saved_precision = torch.get_float32_matmul_precision()
    saved_dtype = torch.get_default_dtype()
    try:
        torch.set_float32_matmul_precision('highest')
        torch.set_default_dtype(torch.float32)
        yield
    finally:
        torch.set_float32_matmul_precision(saved_precision)
        torch.set_default_dtype(saved_dtype)


@contextmanager
def orb_execution(calc):
    """Build Warp edges on the same ordered stream as their Torch inputs."""
    with orb_precision():
        if str(calc.device).startswith('cuda') and getattr(calc, 'edge_method', None) != 'knn_brute_force':
            import torch
            import warp as wp
            stream = wp.stream_from_torch(torch.cuda.current_stream(calc.device))
            with wp.ScopedStream(stream, sync_enter=False, sync_exit=False):
                yield
        else:
            yield


def load_calculator(model, weights, device, head, resident_network=None, *, emulated=False, stress=False):
    if model == ORB:
        if not isinstance(weights, Path) or head is not None:
            raise ValueError('ORB-v3 OMat 需要随包权重及固定模型配置。')
        from pes_net_accelerator_orb import orb_neighbor_options
        from orb_models.forcefield.inference.calculator import ORBCalculator
        from orb_models.forcefield.pretrained import orb_v3_conservative_inf_omat

        with (nullcontext() if stress else orb_precision()):
            network, atoms_adapter = orb_v3_conservative_inf_omat(
                weights_path=str(weights), device=device, precision='float64' if stress else 'float32-highest', compile=False,
            )
            # These routes hold the cell fixed and consume only energy and
            # forces. Configure the model before ASE reads its properties.
            if not stress:
                network.disable_stress()
            return ORBCalculator(network, atoms_adapter=atoms_adapter, device=device,
                                 **orb_neighbor_options(device, emulated))

    if model not in MACE_HEADS and (model != POLAR or stress):
        raise ValueError('未知的固定晶胞 NET 模型。')
    if (head != MACE_HEADS.get(model)
            or (not isinstance(weights, BytesIO) if resident_network is None else model not in MACE_HEADS)):
        raise ValueError('MACE 权重或模型头与固定配置不一致。')

    import torch
    # MACE's bundled import sets a process-wide Torch compatibility flag to
    # load its own shipped constants. Restore the policy used by AIMNet.
    name = 'TORCH_FORCE_NO_WEIGHTS_ONLY_LOAD'
    saved = os.environ.get(name)
    try:
        from mace.calculators import MACECalculator
        from mace.modules.extensions import PolarMACE
    finally:
        if saved is None:
            os.environ.pop(name, None)
        else:
            os.environ[name] = saved

    # The broker has SHA-verified this very BytesIO, so full checkpoint
    # deserialization remains scoped to the release asset.
    network = (torch.load(weights, map_location=device, weights_only=False)
               if resident_network is None else resident_network)
    if model == POLAR:
        if not isinstance(network, PolarMACE):
            raise ValueError('已核验的权重无法按 PolarMACE 配置读取。')
        return MACECalculator(models=network, device=device, model_type='PolarMACE',
                              default_dtype='float32', compute_stress=False)
    if head not in getattr(network, 'heads', ()):
        raise ValueError(f'权重缺少固定的 MACE 模型头 {head}。')
    calc = MACECalculator(models=network, device=device, default_dtype='float64' if stress else 'float32',
                          head=head, compute_stress=stress)
    if calc.head != head:
        raise ValueError('MACE 返回的有效模型头与请求不符。')
    return calc


def _orb_energy(calc, atoms, torch):
    from orb_models.forcefield.models.conservative_regressor import ConservativeForcefieldRegressor
    from orb_models.forcefield.models.forcefield_heads import EnergyHead

    model = calc.model
    if (type(model) is not ConservativeForcefieldRegressor or model.training or model.coulomb_module is not None
            or 'latent_charges' in model.heads or 'latent_spins' in model.heads):
        return None
    head = model.heads[model.energy_name]
    if type(head) is not EnergyHead:
        return None
    batch = calc.adapter.from_ase_atoms(atoms=atoms, max_num_neighbors=calc.max_num_neighbors,
        edge_method=calc.edge_method, half_supercell=calc.half_supercell, device=calc.device).to(calc.device)
    with torch.no_grad():
        vectors, displacement, generator = batch.compute_differentiable_edge_vectors()
        batch.edge_features['vectors'] = vectors
        batch.system_features['stress_displacement'] = displacement
        batch.system_features['generator'] = generator
        features = model.model(batch)['node_features']
        energy = head(features, batch)
        if model.pair_repulsion:
            energy = energy + model.pair_repulsion_fn(batch)['energy']
        return head.absolute_energy(energy, batch, fp64=True).item()


def _energy_only(calc, atoms, model):
    import torch

    if model == ORB:
        return _orb_energy(calc, atoms, torch)
    if model == POLAR or model in MACE_HEADS:
        try:
            predict = predict_polar_batch if model == POLAR else predict_mh_batch
            (energy, _), = predict(calc, [atoms], model, torch, gradient=False)
            return float(energy)
        except NotImplementedError:
            return None
    return None


def evaluate(calc, atoms, model, charge, multiplicity, order, check, mark_start, try_eg=None):
    """Return eV, physical gradient in eV/Å, and actual model settings."""
    from ase.calculators.calculator import all_changes

    if order not in (0, 1):
        raise ValueError('固定晶胞 NET 直接返回能量和一阶梯度。')
    slab = model in MACE_HEADS and atoms.pbc.sum() == 2
    if not atoms.pbc.all() and not slab:
        raise ValueError('此模型不支持当前周期方向。')
    if slab:
        # The native ASE/MACE neighbor list preserves each individual PBC flag.
        # The fixed-cell accelerator assumes a fully periodic lattice.
        try_eg = None

    identity = {'electronicStateMode': 'trained-state', 'stressRequested': False, 'periodicBoundaryFlags':atoms.pbc.tolist()}
    if model == POLAR:
        # MACE-POLAR consumes total_spin as spin multiplicity; its model
        # subtracts one internally before forming spin-channel charges.
        atoms.info.update(charge=charge, spin=multiplicity)
        identity.update(electronicStateMode='charge-multiplicity', charge=charge, multiplicity=multiplicity)
    if model == ORB:
        identity.update(precision='float32-highest', neighbourCutoffAngstrom=6.0, maxNeighbours=120)
    else:
        identity.update(precision=calc.default_dtype, head=calc.head)

    properties = ['energy', 'forces'] if order else ['energy']
    # ASE rebuilds each geometry's own neighbour data and force outputs.
    calc.reset()
    check()
    try:
        with orb_execution(calc) if model == ORB else nullcontext():
            mark_start()
            if order == 0:
                energy = _energy_only(calc, atoms, model)
                if energy is not None:
                    check()
                    return energy, None, {**identity, 'energyPredictionMode': 'energy-only'}
            accelerated = try_eg() if try_eg is not None else None
            if accelerated is None:
                calc.calculate(atoms, properties, all_changes)
        check()
        if accelerated is not None:
            energy, gradient, identity['energyGradientMode'] = accelerated
        else:
            energy = float(calc.results['energy'])
            gradient = -calc.results['forces'] if order else None
        return energy, gradient, identity
    finally:
        calc.reset()


def _mace_cuda_edges(structures, cutoff, device, torch):
    """Enumerate directed fixed-cell edges in one locked Alchemi call."""
    from pes_net_cuda_failure import require_warp_cuda
    require_warp_cuda(device)
    from importlib.metadata import version
    import numpy as np
    from nvalchemiops.torch.neighbors import NeighborOverflowError, neighbor_list

    if version('nvalchemi-toolkit-ops') != '0.5.0':
        raise NotImplementedError('GPU fixed-cell edges require the verified Alchemi API.')
    count = len(structures[0])
    cells = np.stack([atoms.cell.array for atoms in structures])
    volumes = np.abs(np.linalg.det(cells))
    if not np.isfinite(volumes).all() or not (volumes > 0).all():
        raise NotImplementedError('Native MACE owns invalid or singular-cell diagnostics.')
    # Use double precision and include a small shell, then enforce MACE's
    # physical cutoff on the original positions and image shifts.
    radius_guard = 1e-8 * max(1.0, cutoff)
    search_cutoff = cutoff + radius_guard
    capacity = max(64, math.ceil(1.3 * count / volumes.min() * (4.0 / 3.0) * math.pi * search_cutoff**3) + 32)
    positions = torch.as_tensor(np.stack([atoms.positions for atoms in structures]), dtype=torch.float64, device=device)
    positions = positions.reshape(-1, 3).contiguous()
    cells = torch.as_tensor(cells, dtype=torch.float64, device=device)
    pointers = torch.arange(len(structures) + 1, dtype=torch.int32, device=device) * count
    pbc = torch.ones((len(structures), 3), dtype=torch.bool, device=device)
    try:
        neighbors, degrees, units = neighbor_list(
            positions, search_cutoff, cell=cells, pbc=pbc, batch_ptr=pointers,
            method='batch_naive', max_neighbors=capacity, fill_value=-1, wrap_positions=True,
            max_atoms_per_system=count,
        )
    except NeighborOverflowError as exc:
        raise NotImplementedError('Dense or crowded cells use the complete native MACE edge list.') from exc
    if int(degrees.max().item()) > capacity:
        raise NotImplementedError('Dense or crowded cells use the complete native MACE edge list.')
    centers, slots = (neighbors >= 0).nonzero(as_tuple=True)
    receivers = neighbors[centers, slots].long()
    units = units[centers, slots].long()
    rows = centers // count
    # An unexpected cross-row pair or an image offset not relative to the
    # submitted geometry cannot be substituted for the official list.
    if torch.any((receivers >= len(positions)) | (receivers // count != rows)).item():
        raise NotImplementedError('GPU neighbor identity differs from the MACE batch.')
    shifts = torch.bmm(units.to(cells.dtype).unsqueeze(1), cells[rows]).squeeze(1)
    distances = torch.linalg.vector_norm(positions[receivers] - positions[centers] + shifts, dim=-1)
    if torch.any((torch.abs(distances - cutoff) <= radius_guard) |
                 (distances > search_cutoff + radius_guard)).item():
        raise NotImplementedError('An image or cutoff boundary needs the native MACE edge convention.')
    mask = (distances < cutoff) & ((centers != receivers) | (units != 0).any(dim=-1))
    return torch.stack((centers[mask], receivers[mask])), shifts[mask], units[mask].to(cells.dtype)


def _mace_input_batch(calc, structures, keys, torch, *, gpu_edges):
    import numpy as np
    from mace import data
    from mace.data import atomic_data
    from mace.tools import torch_geometric
    from pes_net_accelerator_orb import gpu_neighbor_jit_unavailable, replace_attributes
    from pes_net_cuda_failure import raise_if_cuda_context_lost

    def graphs():
        return [data.AtomicData.from_config(data.config_from_atoms(atoms, key_specification=keys, head_name=calc.head),
                z_table=calc.z_table, cutoff=calc.r_max, heads=calc.available_heads) for atoms in structures]

    prepared = None
    if gpu_edges and len(structures) > 1 and torch.device(calc.device).type == 'cuda':
        try:
            prepared = _mace_cuda_edges(structures, float(calc.r_max), calc.device, torch)
        except (ImportError, NotImplementedError) as error:
            raise_if_cuda_context_lost(error)
        except Exception as exc:
            if not gpu_neighbor_jit_unavailable(exc):
                raise
    if prepared is None:
        return torch_geometric.Batch.from_data_list(graphs()).to(calc.device), 'mace-native'

    def empty_neighborhood(positions, cutoff, pbc, cell):
        # Retain the upstream atom features, head and cell. Insert the
        # already global edge indices after PyG applies its row offsets.
        return np.empty((2, 0), dtype=np.int64), np.empty((0, 3)), np.empty((0, 3)), cell

    with replace_attributes([(atomic_data, 'get_neighborhood', empty_neighborhood)]):
        batch = torch_geometric.Batch.from_data_list(graphs()).to(calc.device)
    batch['edge_index'], batch['shifts'], batch['unit_shifts'] = prepared
    return batch, 'mace-alchemi-cuda'


def _predict_mace_batch(calc, structures, model, torch, *, gradient, details, polar):
    from importlib.metadata import version
    from mace import data
    from mace.modules.extensions import PolarMACE
    from mace.modules.models import ScaleShiftMACE
    from mace.tools import torch_tools
    import numpy as np

    correct_model = model == POLAR if polar else model in MACE_HEADS and calc.head == MACE_HEADS[model]
    if (not structures or not correct_model or version('mace-torch') != '0.3.17' or len(calc.models) != 1
            or type(calc.models[0]) is not (PolarMACE if polar else ScaleShiftMACE) or calc.use_compile
            or calc.compute_stress or calc.compute_atomic_stresses or calc.pad_num_atoms or calc.pad_num_edges
            or getattr(calc, 'external_field', None) is not None or getattr(calc, 'compute_bec', False)):
        raise NotImplementedError('This fixed-cell MACE configuration uses individual E/G.')
    first = structures[0]
    if any(not atoms.pbc.all() or not np.array_equal(first.numbers, atoms.numbers) for atoms in structures):
        raise NotImplementedError('Fixed-cell MACE batches require the same atom identities and full PBC.')
    if polar:
        for atoms in structures:
            charge, spin = atoms.info.get('charge'), atoms.info.get('spin')
            if (not isinstance(charge, Integral) or isinstance(charge, bool)
                    or not isinstance(spin, Integral) or isinstance(spin, bool) or spin < 1):
                raise NotImplementedError('PolarMACE requires the original charge and spin multiplicity of every row.')
            calc._validate_electrostatic_pbcs(atoms)
    keys = data.KeySpecification(info_keys=calc.info_keys, arrays_keys={**calc.arrays_keys, 'charges': calc.charges_key})
    network = calc.models[0]
    with torch_tools.default_dtype(calc.default_dtype):
        batch, neighbor_mode = _mace_input_batch(calc, structures, keys, torch, gpu_edges=not polar)
        if polar:
            charge = batch['total_charge'].detach().cpu().tolist()
            spin = batch['total_spin'].detach().cpu().tolist()
            if charge != [atoms.info['charge'] for atoms in structures] or spin != [atoms.info['spin'] for atoms in structures]:
                raise NotImplementedError('PolarMACE graph did not bind the submitted charge and spin multiplicity.')
        dtype = next(network.parameters()).dtype
        for key in batch.keys:
            value = batch[key]
            if torch.is_tensor(value) and torch.is_floating_point(value):
                batch[key] = value.to(dtype=dtype)
        with torch.enable_grad() if gradient else torch.no_grad():
            out = network(batch.to_dict(), training=False, compute_stress=False, compute_force=gradient,
                          compute_edge_forces=False, compute_atomic_stresses=False)
    if details is not None:
        details.update(netModelBatchRows=len(structures), netNeighborMode=neighbor_mode,
                       precision=calc.default_dtype, head=calc.head, stressRequested=False)
    energies = out['energy'].detach().cpu().numpy().reshape(len(structures)) * calc.energy_units_to_eV
    if not gradient:
        return zip(energies, [None] * len(structures))
    gradients = -out['forces'].detach().cpu().numpy().reshape(len(structures), len(structures[0]), 3)
    gradients *= calc.energy_units_to_eV / calc.length_units_to_A
    return zip(energies, gradients)


def predict_mh_batch(calc, structures, model, torch, *, gradient=True, details=None):
    """Use one forward for independent fixed-cell graphs at the calculator's head."""
    return _predict_mace_batch(calc, structures, model, torch, gradient=gradient, details=details, polar=False)


def predict_polar_batch(calc, structures, model, torch, *, gradient=True, details=None):
    """Use one PolarMACE forward with independent electrostatics and q/M per row."""
    return _predict_mace_batch(calc, structures, model, torch, gradient=gradient, details=details, polar=True)

