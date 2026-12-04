"""Same-device CUDA D3(BJ), using the packaged nvalchemi-toolkit-ops kernels."""

from importlib.metadata import version

import numpy as np
import torch
import warp as wp
from nvalchemiops.interactions.dispersion import _dftd3 as native
from nvalchemiops.interactions.dispersion._dftd3 import (
    _bj_damping, _c6ab_interpolate, _compute_distance_vector_pbc, _s5_switch, _unit_shift_to_cartesian,
)
from nvalchemiops.torch._warp_op_helpers import scoped_warp_stream
from nvalchemiops.torch.neighbors import neighbor_list, prepare_neighbor_list

from pes_net_dispersion import BOHR_ANGSTROM, RATIONAL_PARAMETERS, periodic_neighbor_estimate


RADIUS_TABLE_NAME = 'dftd3_data.pt'
COORDINATION_STEEPNESS = 16.
C6_INTERPOLATION_STEEPNESS = -4.


@wp.kernel(enable_backward=False, launch_bounds=(256, 4))
def _energy_by_atom(
    coords: wp.array(dtype=wp.vec3d),
    numbers: wp.array(dtype=wp.int32),
    batch: wp.array(dtype=wp.int32),
    indices: wp.array2d(dtype=wp.int32),
    shifts: wp.array2d(dtype=wp.vec3i),
    cells: wp.array(dtype=wp.mat33d),
    cn: wp.array(dtype=wp.float32),
    r4r2: wp.array(dtype=wp.float32),
    c6: wp.array4d(dtype=wp.float32),
    cnref: wp.array4d(dtype=wp.float32),
    a1: wp.float32, a2: wp.float32, s6: wp.float32, s8: wp.float32,
    on: wp.float32, off: wp.float32, inv: wp.float32, stride: wp.int32,
    result: wp.array(dtype=wp.float64),
):
    atom, lane = wp.tid()
    zi = numbers[atom]
    pos_i = coords[atom]
    cell = cells[batch[atom]]
    energy = wp.float64(0.)
    offset = lane
    while offset < indices.shape[1]:
        neighbor = indices[atom, offset]
        if neighbor < numbers.shape[0]:
            zj = numbers[neighbor]
            shift = _unit_shift_to_cartesian(shifts[atom, offset], cell)
            distance, ri, rhat, delta = _compute_distance_vector_pbc(pos_i, coords[neighbor], shift, True, False)
            if distance > wp.float32(1.e-12):
                cij, g_i, g_j = _c6ab_interpolate(cn[atom], cn[neighbor], c6[zi, zj],
                                                   cnref[zi, zj], cnref[zj, zi], wp.float32(-4.))
                damping, t1, t2, t3, t4, t5 = _bj_damping(distance, r4r2[zi], r4r2[zj], a1, a2, s6, s8)
                switch, ds = _s5_switch(distance, on, off, inv)
                energy -= wp.float64(cij * damping * switch)
        offset += stride
    total = wp.tile_sum(wp.tile(energy))[0]
    if lane == 0:
        result[atom] = wp.float64(.5) * total


class CudaD3:
    library = 'nvalchemi-toolkit-ops'

    def __init__(self, root, device_index, *, table_path=None):
        from pathlib import Path
        from pes_net_cuda_failure import require_warp_cuda
        require_warp_cuda(device_index, wp)
        self.version = version(self.library)
        self.device = torch.device('cuda', device_index)
        table = Path(table_path) if table_path else root / 'aimnet' / 'aimnet' / RADIUS_TABLE_NAME
        data = torch.load(table, map_location='cpu', weights_only=True)
        fields = (data['rcov'], data['r4r2'], data['c6ab'][..., 0], data['c6ab'][..., 1])
        self.parameters = tuple(field.to(device=self.device, dtype=torch.float32).contiguous() for field in fields)

    def create(self, numbers, positions, cell, pbc, cutoffs):
        if cutoffs.method not in RATIONAL_PARAMETERS:
            raise ValueError('当前 CUDA 色散库不支持此配方。可选择 CPU 运行同一配方。')
        if min(numbers) < 1 or max(numbers) >= self.parameters[0].numel():
            raise ValueError('CUDA D3(BJ) 参数表缺少当前结构的元素。可选择 CPU 运行同一配方。')
        return _CudaLayout(numbers, cell, pbc, cutoffs, self.device, self.parameters)

    def close(self):
        self.parameters = ()


class _CudaLayout:
    def __init__(self, numbers, cell, pbc, cutoffs, device, parameters):
        self.arguments = (numbers, cell, pbc, cutoffs, device, parameters)
        self.scalar = self.batch = None

    def evaluate(self, positions, gradient):
        if self.scalar is None:
            self.scalar = _CudaBuffers(*self.arguments, width=1)
        try:
            return self.scalar.evaluate(positions[None], gradient)[0]
        except torch.cuda.OutOfMemoryError:
            self.scalar = None
            raise

    def evaluate_many(self, positions):
        width = len(positions)
        if width == 1:
            return [self.evaluate(positions[0], gradient=True)]
        if self.batch is None or self.batch.width != width:
            self.batch = None
            self.batch = _CudaBuffers(*self.arguments, width=width)
        try:
            return self.batch.evaluate(positions, gradient=True)
        except torch.cuda.OutOfMemoryError:
            self.batch = None
            raise

    def launch_rows(self, positions, gradient):
        width = len(positions)
        if width == 1:
            if self.scalar is None:
                self.scalar = _CudaBuffers(*self.arguments, width=1)
            buffers = self.scalar
        else:
            if self.batch is None or self.batch.width != width:
                self.batch = _CudaBuffers(*self.arguments, width=width)
            buffers = self.batch
        return buffers, buffers.launch(positions, gradient), gradient

    @staticmethod
    def collect(ticket):
        buffers, outputs, gradient = ticket
        return buffers.collect(outputs, gradient)

    @property
    def energy_kernel_key(self):
        if self.scalar is None:
            return None
        return self.scalar.is_periodic, len(self.scalar.cutoffs), self.scalar.energy_block_size()

    def close(self):
        self.scalar = self.batch = None


class _CudaBuffers:
    def __init__(self, numbers, cell, pbc, cutoffs, device, parameters, *, width):
        self.width, self.atoms = width, len(numbers)
        self.size = width * self.atoms
        self.device, self.parameters = device, parameters
        self.host_tensor = torch.empty((self.size, 3), dtype=torch.float64, pin_memory=True)
        self.host_coords = self.host_tensor.numpy()
        self.coords = torch.empty((self.size, 3), dtype=torch.float64, device=device)
        self.numbers = torch.as_tensor(numbers, dtype=torch.int32, device=device).repeat(width)
        is_periodic = bool(np.any(pbc))
        self.is_periodic = is_periodic
        box = np.asarray(cell) / BOHR_ANGSTROM if is_periodic else np.eye(3)
        self.cells = torch.as_tensor(box[None], dtype=torch.float64, device=device).repeat(width, 1, 1)
        self.pbc = torch.as_tensor(np.asarray(pbc)[None], dtype=torch.bool, device=device).repeat(width, 1)
        self.batch = torch.arange(width, dtype=torch.int32, device=device).repeat_interleave(self.atoms)
        self.batch_ptr = torch.arange(width + 1, dtype=torch.int32, device=device) * self.atoms
        self.atom_indices = torch.arange(self.size, dtype=torch.int32, device=device)
        self.cn = torch.empty(self.size, dtype=torch.float32, device=device)
        self.atomic_energies = torch.empty(self.size, dtype=torch.float64, device=device)
        self.derivatives = None

        pair = cutoffs.pair_angstrom / BOHR_ANGSTROM
        coordination = cutoffs.coordination_angstrom / BOHR_ANGSTROM
        smoothing = cutoffs.smoothing_angstrom / BOHR_ANGSTROM
        self.cutoffs = sorted({pair, coordination})
        self.pair_index = self.cutoffs.index(pair)
        self.cn_index = self.cutoffs.index(coordination)
        self.smooth = (pair - smoothing, pair, 1. / smoothing)
        s6, s8, _, a1, a2, _ = RATIONAL_PARAMETERS[cutoffs.method]
        self.damping = (a1, a2, s6, s8)
        self.capacities = []
        for radius in self.cutoffs:
            if is_periodic:
                estimate = periodic_neighbor_estimate(self.atoms, box, radius)
                self.capacities.append(max(24, round(1.12 * estimate) + 12))
            else:
                self.capacities.append(min(self.atoms, 32))
        # State preparation consumes metadata. Initialize the exemplar only
        # after uploading the first geometry to avoid reading uninitialized coordinates.
        self.neighbors = None
        self.cartesian = None

    def _prepare(self):
        args = dict(cell=self.cells, pbc=self.pbc, max_neighbors=self.capacities[0],
                    batch_idx=self.batch, batch_ptr=self.batch_ptr, fixed_cell=True, fill_value=self.size,
                    method='naive' if self.width == 1 else 'batch_naive')
        if len(self.cutoffs) == 2:
            args.update(cutoff2=self.cutoffs[1], max_neighbors2=self.capacities[1])
        self.neighbors = None
        self.cartesian = [None] * len(self.cutoffs)
        self.neighbors = prepare_neighbor_list(self.coords, self.cutoffs[0], **args)

    def energy_block_size(self):
        return 64 if self.capacities[self.pair_index] > 4096 else 32

    def _kernels(self, entries, gradient):
        fp, i32, double = wp.float32, wp.int32, wp.float64

        def view(tensor, dtype):
            return wp.from_torch(tensor.detach(), dtype=dtype, requires_grad=False, return_ctype=True)

        coords, numbers, batch = view(self.coords, wp.vec3d), view(self.numbers, i32), view(self.batch, i32)
        cells = view(self.cells, wp.mat33d)
        rcov, r4r2, c6, cnref = [view(tensor, fp) for tensor in self.parameters]
        fill = i32(self.size)

        def launch(kernel, block, inputs, outputs):
            wp.launch(kernel[double], (self.size, block), inputs=inputs, outputs=outputs,
                      block_dim=block, device=str(self.device))

        def with_cartesian_shifts(group):
            indices, _, shifts = entries[group]
            if self.cartesian[group] is None:
                allocate = torch.empty if self.is_periodic else torch.zeros
                self.cartesian[group] = allocate((self.size, self.capacities[group], 3),
                                                 device=self.device, dtype=self.coords.dtype)
            cart = view(self.cartesian[group], wp.vec3d)
            index = view(indices, i32)
            if self.is_periodic:
                block = native.DFTD3_MATRIX_CARTESIAN_SHIFTS_BLOCK_SIZE
                launch(native._compute_cartesian_shifts_matrix_overload, block,
                       [cells, view(shifts, wp.vec3i), index, batch, fill, i32(block)], [cart])
            return index, cart

        cn_matrix, cn_shifts = with_cartesian_shifts(self.cn_index)
        cn = view(self.cn.zero_(), fp)
        block = native.DFTD3_MATRIX_CN_BLOCK_SIZE
        launch(native._cn_kernel_matrix_overload, block,
               [coords, numbers, cn_matrix, cn_shifts, rcov, fp(COORDINATION_STEEPNESS), fill, i32(block), True], [cn])
        smooth = tuple(fp(x) for x in self.smooth)
        damping = tuple(fp(x) for x in self.damping)
        if not gradient:
            pair_matrix, _, pair_shifts = entries[self.pair_index]
            block = self.energy_block_size()
            wp.launch(_energy_by_atom, (self.size, block), block_dim=block, device=str(self.device),
                      inputs=[coords, numbers, batch, view(pair_matrix, i32), view(pair_shifts, wp.vec3i), cells,
                              cn, r4r2, c6, cnref, *damping, *smooth, i32(block)],
                      outputs=[view(self.atomic_energies, double)])
            return self.atomic_energies.reshape(self.width, self.atoms).sum(dim=1), None

        if self.derivatives is None:
            self.derivatives = (torch.empty_like(self.cn),
                                torch.empty_like(self.coords, dtype=torch.float32), torch.empty_like(self.cn))
        slopes, forces, energies = self.derivatives
        slope_view, force_view, energy_view = (view(slopes.zero_(), fp), view(forces.zero_(), wp.vec3f),
                                              view(energies.zero_(), fp))
        pair_matrix, pair_shifts = ((cn_matrix, cn_shifts) if self.pair_index == self.cn_index
                                    else with_cartesian_shifts(self.pair_index))
        block = native.DFTD3_MATRIX_DIRECT_FORCES_BLOCK_SIZE
        launch(native._direct_forces_and_dE_dCN_kernel_matrix_overload, block,
               [coords, numbers, pair_matrix, pair_shifts, cn, r4r2, c6, cnref, fp(C6_INTERPOLATION_STEEPNESS),
                *damping, *smooth, fill, i32(block), True, view(self.atom_indices, i32)],
               [slope_view, force_view, energy_view])
        launch(native._cn_forces_contrib_kernel_matrix_overload, block,
               [coords, numbers, cn_matrix, cn_shifts, rcov, slope_view, fp(COORDINATION_STEEPNESS),
                fill, i32(block), True], [force_view])
        return energies.reshape(self.width, self.atoms).sum(dim=1, dtype=torch.float64), forces

    def evaluate(self, positions, gradient):
        return self.collect(self.launch(positions, gradient), gradient)

    def launch(self, positions, gradient):
        np.divide(np.asarray(positions).reshape(self.size, 3), BOHR_ANGSTROM, out=self.host_coords)
        self.coords.copy_(self.host_tensor, non_blocking=True)
        return self._launch(gradient)

    def _launch(self, gradient):
        with scoped_warp_stream(self.device):
            if self.neighbors is None:
                self._prepare()
            raw = neighbor_list(self.coords, state=self.neighbors)
            entries = [raw[3 * i:3 * i + 3] for i in range(len(self.capacities))]
            energies, forces = self._kernels(entries, gradient)
        needed = [entry[1].amax().reshape(1) for entry in entries]
        outputs = [energies, *needed]
        if gradient:
            outputs.append(-forces.ravel())
        return torch.cat(outputs), len(needed)

    def collect(self, pending, gradient):
        while True:
            tensor, count = pending
            host = tensor.cpu().numpy()
            end = self.width + count
            largest = [int(count) for count in host[self.width:end]]
            if all(count <= cap for count, cap in zip(largest, self.capacities, strict=True)):
                gradients = host[end:].reshape(self.width, self.atoms, 3) if gradient else [None] * self.width
                return [(float(energy), g) for energy, g in zip(host[:self.width], gradients, strict=True)]
            self.capacities = [max(cap, count + count // 8 + 16)
                               for cap, count in zip(self.capacities, largest, strict=True)]
            self.neighbors = None
            pending = self._launch(gradient)
