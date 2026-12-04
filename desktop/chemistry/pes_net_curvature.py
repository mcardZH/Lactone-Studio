"""Exact NET Hessian kernels for physical Cartesian coordinates."""

from numbers import Integral

import numpy as np

from pes_net_cuda_failure import raise_if_cuda_context_lost


def active_cartesian_dofs(active_dofs, dimension):
    """Validate the original Cartesian order shared with the PES constraints."""
    if active_dofs is None:
        return np.arange(dimension, dtype=np.int64)
    indices = list(active_dofs)
    if (any(isinstance(i, (bool, np.bool_)) or not isinstance(i, Integral)
            or not 0 <= i < dimension for i in indices)
            or any(a >= b for a, b in zip(indices, indices[1:]))):
        raise ValueError('NET Hessian active degrees of freedom must be unique ordered Cartesian indices.')
    return np.asarray(indices, dtype=np.int64)


def _batched_vjp_unavailable(error):
    message = str(error).lower()
    return ('batching rule not implemented' in message or 'does not have a vmap rule' in message
            or "cannot access data pointer of tensor that doesn't have storage" in message)


def _out_of_memory(torch, error):
    return isinstance(error, getattr(torch, 'OutOfMemoryError', ())) or 'out of memory' in str(error).lower()


class _VjpMemory:
    def __init__(self, cuda, device, budget, evidence):
        self.cuda = cuda
        self.device = device
        self.budget = budget
        self.evidence = evidence
        self.peak_bytes_per_row = None
        self.start_bytes = None
        self.start_reserved = None
        evidence.update(widthCounts={}, measuredPeakBytesByWidth={}, scalarCalibrationRows=0,
                        budgetSources=[], oomRetries=0, headroomUnknown=False)

    @staticmethod
    def describe(memory, headroom):
        measured = dict(source=memory.source, headroomBytes=headroom,
                        cudaFreeBytes=getattr(memory, 'cuda_free', None),
                        cudaTotalBytes=getattr(memory, 'cuda_total', None),
                        allocatedBytes=getattr(memory, 'torch_allocated', None),
                        reservedBytes=getattr(memory, 'torch_reserved', None))
        wddm = getattr(memory, 'wddm', None)
        if wddm is not None:
            measured.update(adapterLuid=wddm.luid, wddmLocalBudgetBytes=wddm.local.budget,
                            wddmLocalUsageBytes=wddm.local.current_usage)
            if wddm.nonlocal_memory is not None:
                measured['wddmNonlocalUsageBytes'] = wddm.nonlocal_memory.current_usage
        return measured

    def width(self, requested, remaining):
        memory = self.budget.sample()
        source = memory.source
        if source not in self.evidence['budgetSources']:
            self.evidence['budgetSources'].append(source)
        headroom = memory.headroom()
        if 'firstMemorySample' not in self.evidence:
            self.evidence['firstMemorySample'] = self.describe(memory, headroom)
        if headroom is None:
            self.evidence['headroomUnknown'] = True
            return 1
        previous = self.evidence.get('minimumHeadroomBytes')
        if previous is None or headroom < previous:
            self.evidence['minimumHeadroomBytes'] = headroom
            self.evidence['minimumHeadroomSample'] = self.describe(memory, headroom)
        if self.peak_bytes_per_row is None:
            # Compute a needed physical row to establish the first footprint.
            self.evidence['scalarCalibrationRows'] += 1
            return 1
        # Keep headroom for the live derivative graph and other Windows clients.
        # Retain the worst observed per-row footprint when widening.
        allowed = headroom // (2 * self.peak_bytes_per_row)
        return max(1, min(requested, remaining, allowed))

    def start(self):
        try:
            self.start_bytes = self.cuda.memory_allocated(self.device)
            self.start_reserved = self.cuda.memory_reserved(self.device)
            self.cuda.reset_peak_memory_stats(self.device)
        except (AttributeError, RuntimeError, ValueError) as error:
            raise_if_cuda_context_lost(error)
            self.start_bytes = None
            self.peak_bytes_per_row = None

    def after(self, width):
        counts = self.evidence['widthCounts']
        counts[str(width)] = counts.get(str(width), 0) + 1
        if self.start_bytes is None:
            return
        try:
            peak = max(0, self.cuda.max_memory_allocated(self.device) - self.start_bytes,
                       self.cuda.max_memory_reserved(self.device) - self.start_reserved)
        except (AttributeError, RuntimeError, ValueError) as error:
            raise_if_cuda_context_lost(error)
            self.peak_bytes_per_row = None
            return
        measured = self.evidence['measuredPeakBytesByWidth']
        measured[str(width)] = max(measured.get(str(width), 0), peak)
        if peak:
            self.peak_bytes_per_row = max(self.peak_bytes_per_row or 0, (peak + width - 1) // width)


def _physical_jacobian(torch, components, coord, output_columns, check, width, memory=None, evidence=None):
    """Keep completed rows on the device and bound the temporary VJPs."""
    size = components.numel()
    matrix = components.new_empty((size, output_columns.numel()))
    if not size:
        return matrix

    def vjp(seed):
        row, = torch.autograd.grad(components, coord, grad_outputs=seed,
                                   retain_graph=True, allow_unused=True)
        if row is None:
            row = torch.zeros_like(coord)
        return row.reshape(-1).index_select(0, output_columns)

    start = 0
    while start < size:
        check()
        count = (memory.width(width, size - start) if memory is not None else min(width, size - start))
        if memory is not None:
            memory.start()
        if count == 1:
            row, = torch.autograd.grad(components[start], coord, retain_graph=start + 1 < size,
                                       allow_unused=True)
            matrix[start] = 0 if row is None else row.detach().reshape(-1).index_select(0, output_columns)
        else:
            rows = torch.arange(count, device=components.device)
            seeds = components.new_zeros((count, size))
            seeds[rows, start + rows] = 1
            try:
                values = torch.func.vmap(vjp)(seeds).detach()
            except (RuntimeError, NotImplementedError) as error:
                raise_if_cuda_context_lost(error, coord.device.type)
                if _out_of_memory(torch, error):
                    width = max(1, count // 2)
                    if memory is not None:
                        memory.evidence['oomRetries'] += 1
                elif _batched_vjp_unavailable(error):
                    width = 1
                else:
                    raise
                continue
            matrix[start:start + count] = values
            del values
        if memory is not None:
            memory.after(count)
        elif evidence is not None:
            counts = evidence['widthCounts']
            counts[str(count)] = counts.get(str(count), 0) + 1
        start += count
    return matrix


def aimnet_hessian(torch, forces, coord, check, *, real_atom_mask=None, active_dofs=None,
                   memory_budget=None, evidence=None):
    """Return AIMNet's native N×3×N×3 layout with only requested VJP rows."""
    atomic_coord = coord.reshape(-1, 3)
    forces = forces.reshape(-1, 3)
    if real_atom_mask is None:
        real = torch.arange(len(atomic_coord) - 1, device=coord.device)
        forces = forces[:-1]
    else:
        if coord.ndim == 3 and coord.shape[0] != 1:
            raise ValueError('NET Hessian requires a single structure.')
        mask = real_atom_mask.reshape(-1)
        real = mask.nonzero(as_tuple=True)[0]
        if len(forces) == len(atomic_coord):
            forces = forces[mask]
    if len(forces) != len(real):
        raise ValueError('AIMNet Hessian forces and real atom coordinates differ in size.')
    n = len(real)
    if n == 0:
        raise ValueError('NET Hessian requires real atoms.')
    indices = active_cartesian_dofs(active_dofs, 3 * n)
    selected = torch.as_tensor(indices, dtype=torch.long, device=coord.device)
    coordinate_columns = (3 * real[:, None] + torch.arange(3, device=coord.device)).reshape(-1)
    maximum = 48 if coord.device.type == 'cuda' else 24
    width = min(maximum, max(1, 72 * 149**2 // n**2))
    if evidence is None:
        evidence = {}
    evidence.update(activeDofCount=len(indices), maximumVjpWidth=width)
    memory = None
    if coord.device.type == 'cuda' and memory_budget is not None:
        memory = _VjpMemory(torch.cuda, coord.device, memory_budget, evidence)
    else:
        evidence.update(widthCounts={}, budgetSources=['cpu' if coord.device.type == 'cpu' else 'unconfigured'])
    partial = _physical_jacobian(torch, -forces.reshape(-1).index_select(0, selected), coord,
                                  coordinate_columns.index_select(0, selected), check, width, memory, evidence)
    if len(indices) != 3 * n:
        # AIMNet's public calculator still has a full tensor return contract.
        # The caller publishes only the requested block as physical evidence.
        matrix = partial.new_zeros((3 * n, 3 * n))
        matrix[selected[:, None], selected] = partial
    else:
        matrix = partial
    return matrix.reshape(n, 3, n, 3)


def orbmol_hessian(torch, gradient, positions, check, *, active_dofs=None, vectorized=False):
    """Return the physical eV/Å² matrix from the existing OrbMol force graph."""
    indices = active_cartesian_dofs(active_dofs, positions.numel())
    columns = torch.as_tensor(indices, dtype=torch.long, device=positions.device)
    components = gradient.reshape(-1).index_select(0, columns)
    width = min(8, max(1, 72 * 149**2 // (positions.numel() // 3)**2)) if vectorized else 1
    matrix = _physical_jacobian(torch, components, positions, columns, check, width)
    return matrix.detach().cpu().numpy().astype(np.float64, copy=False)
