"""Optional, session-owned E/G acceleration for the bundled ORB and MACE models."""

from collections import deque
from contextlib import nullcontext
from importlib.metadata import version
from math import ceil
from statistics import median
import sys
from time import perf_counter

from pes_net_accelerator_orb import OrbEnergyForce, deterministic_reductions, replace_attributes
from pes_net_cuda_failure import raise_if_cuda_context_lost


_DIRECT_EG_MODELS = {'mace-polar-1-m'}
_MACE_MH = {'mace-mh1-omat-pbe', 'mace-mh1-oc20'}
_WINDOWS_GRAPH_MODELS = _MACE_MH | {'orb-v3-omat', 'orbmol-v2'}
_GIB = 1024**3


def can_retain_cuda_graph(memory):
    free = memory.headroom()
    return (memory.source == 'cuda+dxgi' and free is not None and memory.cuda_total is not None
            and free > max(4 * _GIB, memory.cuda_total // 4))


def _pack(value, leaves, torch):
    if torch.is_tensor(value):
        # Host tensor values used by Python must stay constant for a graph.
        host = value.detach().numpy().tobytes() if value.device.type == 'cpu' else None
        index = len(leaves)
        leaves.append(value)
        return ('tensor', index, value.dtype, value.device, tuple(value.shape),
                value.stride(), value.requires_grad, host)
    if isinstance(value, dict):
        return ('dict', tuple((key, _pack(item, leaves, torch)) for key, item in value.items()))
    if value is None or isinstance(value, (bool, int, float, str, torch.device, torch.dtype)):
        return ('value', type(value), value)
    raise TypeError(f'Unsupported NET graph input {type(value).__name__}')


def _unpack(layout, leaves):
    kind = layout[0]
    if kind == 'tensor':
        return leaves[layout[1]]
    if kind == 'dict':
        return {key: _unpack(node, leaves) for key, node in layout[1]}
    return layout[2]


def _collect(torch, result):
    if not isinstance(result, tuple):
        return float(result.detach().item())
    energy, forces = result
    data = torch.cat((energy.detach().reshape(1), forces.detach().reshape(-1))).cpu().numpy()
    # ORB's absolute energy is float64 and its force is float32. Keep both
    # public output dtypes even though they share a transfer.
    force_dtype = {torch.float32: 'float32', torch.float64: 'float64'}[forces.dtype]
    return float(data[0]), data[1:].reshape(forces.shape).astype(force_dtype, copy=False)


def _energy_agrees(model, energy, test_energy):
    import numpy as np

    if not np.isfinite(energy) or not np.isfinite(test_energy):
        return False
    if model == 'orbmol-v2':
        # Standard float32-high OrbMol repeats vary even at fixed geometry.
        energy_atol = .001
    else:
        ulp = float(np.spacing(np.float32(abs(energy))))
        energy_atol = (ulp if model == 'mace-polar-1-m' else max(3e-5, 4 * ulp))
    return abs(energy - test_energy) <= energy_atol


def _agrees(model, original, candidate):
    import numpy as np

    energy, forces = original
    test_energy, test_forces = candidate
    force_atol = .001 if model == 'orbmol-v2' else 1e-5
    return (_energy_agrees(model, energy, test_energy) and forces.shape == test_forces.shape
            and np.isfinite(test_forces).all()
            and np.allclose(forces, test_forces, rtol=2e-5, atol=force_atol))


def release_windows_graph_pool(windows_graph_pool):
    owner = windows_graph_pool.get('owner')
    if owner is not None:
        owner.release()


class _OrbGraphWork:
    """Defer costly first captures unless the current layout has work to repay them."""

    def __init__(self, gradient_ceiling):
        self.gradient_ceiling = (gradient_ceiling if type(gradient_ceiling) is int and gradient_ceiling > 0 else None)
        self.calls = 0
        self.layout = None
        self.repeated = 0
        self.direct_seconds = deque(maxlen=5)

    def observe(self, layout):
        self.calls += 1
        if layout != self.layout:
            self.layout = layout
            self.repeated = 0
            self.direct_seconds.clear()
        self.repeated += 1

    def worth_capturing(self):
        if len(self.direct_seconds) < 2:
            return False
        typical = median(self.direct_seconds)
        # On the measured small ORB layouts, first capture takes about 0.10 s.
        # At Si1000 it took ~10 direct calls, for a 3.4 ms median replay saving.
        if typical <= .030:
            return True
        savings = min(.05 * typical, .0035)
        required = ceil(10 * typical / savings)
        if self.gradient_ceiling is None:
            return self.repeated >= required
        return (self.repeated >= min(required, 24)
                and self.gradient_ceiling - self.calls >= required)


class _CapturedCall:
    """Capture only the model/force portion of a known tensor layout."""

    # The five changing edge layouts in the accepted surface fixture all fit.
    # A larger layout set always uses ordinary model evaluation.
    layout_limit = 5
    # Capture requires several extra forwards. Favor layouts that recur
    # during this part of the run, including interleaved periodic edge counts.
    layout_observations = 3
    layout_window = 16

    def __init__(self, torch, forward, model, capture_scope=None, *,
                 windows_graph_pool=None, gradient_ceiling=None, orb_identity=None, memory_budget=None):
        self.torch = torch
        self.forward = forward
        self.model = model
        self.capture_scope = capture_scope
        self.windows_graph_pool = windows_graph_pool
        self.memory_budget = memory_budget
        if windows_graph_pool is not None:
            self.layout_limit = 1
        self.entries = {}
        self.recent_layouts = deque(maxlen=self.layout_window)
        self.disabled = False
        self.disabled_orbmol_orders = set()
        self.capture_bytes = 0
        self.device = None
        self.replay_stream = None
        self.capture_stream = None
        self.detached = False
        self.orb_identity = orb_identity
        self.captured_now = False
        self.last_memory_cleanup = None
        self.orb_work = (_OrbGraphWork(gradient_ceiling)
                         if windows_graph_pool is not None and model == 'orb-v3-omat' else None)

    def _return_cuda_memory(self):
        with self.torch.cuda.device(self.device):
            self.torch.cuda.empty_cache()

    def release(self, *, offer_reuse=False):
        self.recent_layouts.clear()
        owns_slot = self.windows_graph_pool is not None and self.windows_graph_pool.get('owner') is self
        if (offer_reuse and owns_slot and self.model != 'orbmol-v2'
                and self.memory_budget is not None and can_retain_cuda_graph(self.memory_budget.sample())):
            self.detached = True
            return
        if owns_slot:
            del self.windows_graph_pool['owner']
        if self.entries:
            if self.replay_stream is not None:
                self.replay_stream.synchronize()
            for graph, _, _ in self.entries.values():
                graph.reset()
            self.entries.clear()
            self._return_cuda_memory()

    def _matches(self, reference, replay):
        if isinstance(reference, tuple):
            return _agrees(self.model, reference, replay)
        return _energy_agrees(self.model, reference, replay)

    def _shared_entry(self, signature):
        owner = self.windows_graph_pool.get('owner')
        if owner is None or owner.model != self.model:
            return None
        entry = owner.entries.get(signature)
        if entry is None:
            return None
        if self.model in _MACE_MH and owner.forward is self.forward:
            # MH-1 forwards are bound to a head and shared by the worker.
            return entry
        if (self.orb_identity is None or owner.orb_identity is None
                or any(left is not right for left, right in zip(self.orb_identity, owner.orb_identity, strict=True))):
            return None
        cuda = self.torch.cuda
        if cuda.current_stream(owner.device) != owner.replay_stream:
            return None
        # Borrow a resident ORB graph. Only the packed transfer has to be
        # allocated for the replay, so leave room for a small allocator block.
        if self.memory_budget is None and cuda.mem_get_info(owner.device)[0] < self._replay_bytes(entry):
            return None
        return entry

    def _available_memory(self, device):
        if self.memory_budget is None:
            return self.torch.cuda.mem_get_info(device)[0]
        sample = self.memory_budget.sample()
        if sample.cuda_total is None or sample.device.ordinal != device.index:
            return None
        if self.windows_graph_pool is not None and sample.wddm is None:
            return None
        return sample.headroom(sample.cuda_total // 10)

    @staticmethod
    def _replay_bytes(entry):
        output = entry[2]
        tensors = output if isinstance(output, tuple) else (output,)
        return max(2 * 1024**2, sum(t.numel() for t in tensors) * max(t.element_size() for t in tensors))

    def _eager(self, data):
        started = perf_counter() if self.orb_work is not None else None
        result = _collect(self.torch, self.forward(data))
        if started is not None:
            self.orb_work.direct_seconds.append(perf_counter() - started)
        return result, False

    def _windows_minimum_free(self, data):
        # RTX 5080 Si300 (13,800 directed edges) measured private pool growth
        # of about 6.6 GiB for MH-1 and 3.0 GiB for ORB-v3 after eager release.
        # Round the per-edge estimate up for unfamiliar layouts. This decides
        # whether to capture an optional graph. Eager uses the same model.
        if self.model in _MACE_MH:
            edges = data.get('edge_index')
            estimate = 0 if edges is None else edges.shape[1] * (512 * 1024)
            return max(7 * _GIB // 2, estimate)
        if self.model == 'orb-v3-omat':
            edges = data.get('senders')
            estimate = 0 if edges is None else edges.shape[0] * (256 * 1024)
            return max(3 * _GIB, estimate)
        return 3 * _GIB

    def _capture(self, device, layout, tensors):
        torch = self.torch
        inputs = [t.detach().clone(memory_format=torch.preserve_format).requires_grad_(t.requires_grad)
                  for t in tensors]
        stream = torch.cuda.Stream(device=device) if self.capture_stream is None else self.capture_stream
        self.capture_stream = stream
        current = torch.cuda.current_stream(device)
        stream.wait_stream(current)
        graph = torch.cuda.CUDAGraph()
        self.replay_stream = current
        try:
            with torch.cuda.stream(stream):
                original = (_collect(torch, self.forward(_unpack(layout, inputs)))
                            if self.capture_scope is not None else None)
                with self.capture_scope() if self.capture_scope is not None else nullcontext():
                    for _ in range(3):
                        eager = self.forward(_unpack(layout, inputs))
                    reference = _collect(torch, eager)
                    graph.capture_begin(capture_error_mode='global')
                    try:
                        output = self.forward(_unpack(layout, inputs))
                    finally:
                        graph.capture_end()
            current.wait_stream(stream)
            graph.replay()
            replay = _collect(torch, output)
            if self._matches(reference, replay) and (original is None or self._matches(original, replay)):
                return (graph, inputs, output), replay
        except BaseException as error:
            raise_if_cuda_context_lost(error)
            stream.synchronize()
            current.synchronize()
            graph.reset()
            raise
        graph.reset()
        return None, original if original is not None else reference

    def __call__(self, data):
        self.captured_now = False
        orbmol_order = data.get('energy_only') if self.model == 'orbmol-v2' else None
        if self.disabled or orbmol_order in self.disabled_orbmol_orders:
            return _collect(self.torch, self.forward(data)), False
        values = []
        layout = _pack(data, values, self.torch)
        signature = (layout, self.torch.get_float32_matmul_precision(), self.torch.get_default_dtype(),
                     self.torch.are_deterministic_algorithms_enabled())
        if self.orb_work is not None:
            self.orb_work.observe(signature)
        entry = self.entries.get(signature)
        windows = self.windows_graph_pool is not None
        if entry is None and windows:
            entry = self._shared_entry(signature)
        if windows and self.memory_budget is not None:
            owner = self.windows_graph_pool.get('owner')
            if owner is not None:
                if entry is None:
                    release_windows_graph_pool(self.windows_graph_pool)
                elif owner.detached and not can_retain_cuda_graph(self.memory_budget.sample()):
                    # Drop aliases to tensors before returning the private pool.
                    entry = None
                    release_windows_graph_pool(self.windows_graph_pool)
                    return self._eager(data)
                elif (free := self._available_memory(owner.device)) is None or free < self._replay_bytes(entry):
                    entry = None
                    release_windows_graph_pool(self.windows_graph_pool)
                    return self._eager(data)
        if windows or len(self.entries) < self.layout_limit:
            # Replays advance the window without holding another reference
            # to a signature that already has a cached graph.
            self.recent_layouts.append(signature if entry is None else None)
        if entry is None:
            if ((not windows and len(self.entries) == self.layout_limit)
                    or self.recent_layouts.count(signature) < self.layout_observations
                    or (self.orb_work is not None and not self.orb_work.worth_capturing())):
                return self._eager(data)
            device = next(t.device for t in values if t.device.type == 'cuda')
            cuda = self.torch.cuda
            self.device = device
            released_pool = windows and self.windows_graph_pool.get('owner') is not None
            if windows:
                # The worker serializes predictions. Drop the previous private pool
                # before reserving memory for another layout, session or order.
                release_windows_graph_pool(self.windows_graph_pool)
            minimum_free = self._windows_minimum_free(data) if windows else 0
            needed = max(minimum_free, self.capture_bytes)
            free = self._available_memory(device) if needed else 0
            if free is None:
                return self._eager(data)
            if free < needed:
                if windows and not released_pool and self.last_memory_cleanup != signature:
                    # Eager warmups can leave reusable blocks in this process.
                    # Re-read physical free memory once after returning them.
                    self._return_cuda_memory()
                    self.last_memory_cleanup = signature
                    free = self._available_memory(device)
                if free is None or free < needed:
                    return self._eager(data)
            self.last_memory_cleanup = None
            reserved = cuda.memory_reserved(device)
            try:
                entry, result = self._capture(device, layout, values)
            except RuntimeError as error:
                raise_if_cuda_context_lost(error)
                # A driver or kernel can decline CUDA graph capture. Leave
                # this session in eager mode without altering the calculator.
                entry, result = None, None
            if entry is None:
                if orbmol_order is None:
                    self.disabled = True
                else:
                    self.disabled_orbmol_orders.add(orbmol_order)
                self.release()
                if windows:
                    self._return_cuda_memory()
                if result is None:
                    return _collect(self.torch, self.forward(data)), False
            else:
                self.entries[signature] = entry
                self.captured_now = True
                self.capture_bytes = max(self.capture_bytes, cuda.memory_reserved(device) - reserved)
                if windows:
                    self.windows_graph_pool['owner'] = self
                    if self.orb_identity is not None:
                        self.replay_stream = cuda.current_stream(device)
                if len(self.entries) == self.layout_limit:
                    self.recent_layouts.clear()
            return result, entry is not None

        graph, inputs, output = entry
        try:
            with self.torch.no_grad():
                for source, target in zip(values, inputs, strict=True):
                    if source.device.type == 'cuda':
                        target.copy_(source, non_blocking=True)
            graph.replay()
            return _collect(self.torch, output), True
        except RuntimeError as error:
            raise_if_cuda_context_lost(error)
        if orbmol_order is None:
            self.disabled = True
        else:
            self.disabled_orbmol_orders.add(orbmol_order)
        del graph, inputs, output, entry
        if windows:
            # The failed graph may have been borrowed from another session.
            release_windows_graph_pool(self.windows_graph_pool)
        self.release()
        return self._eager(data)


def _mace_mask_head(torch, features, head, num_heads):
    """MACE head mask without a dynamically sized advanced-index update.

    Adapted from mace-torch 0.3.17 (MIT, copyright 2022 ACEsuit/mace).
    """
    active = head.reshape(-1, 1) == torch.arange(num_heads, device=features.device)
    mask = active.unsqueeze(-1).expand(features.shape[0], num_heads, features.shape[1] // num_heads)
    return features * mask.reshape(features.shape).to(dtype=torch.get_default_dtype())


class _PolarReciprocal:
    """Cache only reciprocal data independent of positions and their gradient."""

    def __init__(self, torch, model):
        from graph_longrange.gto_utils import GTOBasis
        from mace.modules import extensions

        self.torch = torch
        self.extensions = extensions
        self.kspace = extensions.compute_k_vectors_flat
        self.bases = [(basis, basis.forward) for basis in model.modules()
                      if isinstance(basis, GTOBasis) and not any(p.requires_grad for p in basis.parameters())]
        self.key = None
        self.vector_key = None
        self.vectors = None
        self.basis_outputs = {}

    def prepare(self, atoms):
        key = (atoms.cell.array.tobytes(), atoms.pbc.tobytes(),
               self.torch.get_float32_matmul_precision())
        if self.key != key:
            self.key = key
            self.vector_key = None
            self.vectors = None
            self.basis_outputs.clear()

    def _kspace(self, cutoff, cell, reciprocal_cell):
        if cell.requires_grad or reciprocal_cell.requires_grad or cell.shape != (1, 3, 3):
            return self.kspace(cutoff, cell, reciprocal_cell)
        key = (id(cutoff), cell.device, cell.dtype, reciprocal_cell.dtype)
        if self.vector_key != key:
            self.vectors = self.kspace(cutoff, cell, reciprocal_cell)
            self.vector_key = key
            self.basis_outputs.clear()
        return self.vectors

    def _basis(self, module, forward):
        def evaluate(vectors, norms, origin_mask):
            cached = self.vectors
            if cached is None or any(a is not b for a, b in zip(
                    (vectors, norms, origin_mask), (cached[0], cached[1], cached[3]), strict=True)):
                return forward(vectors, norms, origin_mask)
            if module not in self.basis_outputs:
                self.basis_outputs[module] = forward(vectors, norms, origin_mask)
            return self.basis_outputs[module]
        return evaluate

    def replacements(self):
        return [(self.extensions, 'compute_k_vectors_flat', self._kspace), *(
            (basis, 'forward', self._basis(basis, forward)) for basis, forward in self.bases)]


class _MaceEnergyForce:
    def __init__(self, torch, calc, polar):
        from mace.modules import blocks
        from mace.tools.torch_tools import default_dtype

        self.torch = torch
        self.calc = calc
        self.model = calc.models[0]
        self.default_dtype = default_dtype
        self.blocks = blocks
        self.reciprocal = _PolarReciprocal(torch, self.model) if polar else None

    def prepare(self, atoms):
        if self.reciprocal is not None:
            self.calc._validate_electrostatic_pbcs(atoms)
            self.reciprocal.prepare(atoms)
        batch = self.calc._atoms_to_batch(atoms).to_dict()
        dtype = next(self.model.parameters()).dtype
        return {key: value.to(dtype=dtype) if self.torch.is_tensor(value) and value.is_floating_point()
                else value for key, value in batch.items()}

    def __call__(self, data):
        if self.reciprocal is None:
            attrs = [(self.blocks, 'mask_head',
                      lambda x, head, n: _mace_mask_head(self.torch, x, head, n))]
        else:
            attrs = self.reciprocal.replacements()
        with self.default_dtype(self.calc.default_dtype), replace_attributes(attrs):
            output = self.model(dict(data), compute_stress=False, training=False)
        return output['energy'].detach(), output['forces'].detach()


class _EnergyForce:
    def __init__(self, torch, implementation, model, atoms, windows_graph_pool=None, gradient_ceiling=None,
                 memory_budget=None):
        self.torch = torch
        self.implementation = implementation
        self.model = model
        self.numbers = atoms.numbers.copy()
        self.pbc = atoms.pbc.copy()
        info = getattr(atoms, 'info', {})
        self.electronic_state = ((info.get('charge'), info.get('spin'))
                                 if model in {'orbmol-v2', 'mace-polar-1-m'} else None)
        # Native OrbMol reductions on this GPU can vary beyond the original
        # validation tolerance for larger structures. Compare like with like
        # once in a deterministic scope, then use the same direct forward.
        self.stable_orb = model == 'orbmol-v2' and len(self.numbers) >= 300
        windows = sys.platform == 'win32' and model in _WINDOWS_GRAPH_MODELS
        self.windows_graph_pool = ({} if windows_graph_pool is None else windows_graph_pool) if windows else None
        direct = model in _DIRECT_EG_MODELS or (self.stable_orb and not windows)
        forward = self._orbmol_forward if model == 'orbmol-v2' else implementation
        # Fixed-cell ORB-v3 has no molecular pair cache. A worker serializes
        # calls and verifies the weight bound to this exact calculator.
        orb_identity = ((implementation.calc, implementation.calc.model)
                        if windows and model == 'orb-v3-omat' and isinstance(implementation, OrbEnergyForce) else None)
        self.graph = None if direct else _CapturedCall(
            torch, forward, model, windows_graph_pool=self.windows_graph_pool,
            gradient_ceiling=gradient_ceiling, orb_identity=orb_identity,
            memory_budget=memory_budget if windows else None)
        self.mode = None
        self.energy_mode = None
        self.graph_phase = None
        self.checked = False
        self.energy_checked = False
        self.parity = None
        self.weight_identity = None
        self.enabled = True
        self.energy_enabled = model == 'orbmol-v2'

    def _official_result(self, atoms, energy_only=False):
        from ase.calculators.calculator import all_changes

        calc = self.implementation.calc
        calc.reset()
        calc.calculate(atoms, ['energy'] if energy_only else ['energy', 'forces'], all_changes)
        if energy_only:
            return float(calc.results['energy'])
        return float(calc.results['energy']), calc.results['forces']

    def _reference(self, atoms, prepared, *, energy_only=False):
        if self.stable_orb and isinstance(self.implementation, OrbEnergyForce):
            result = self.implementation.reference(prepared, energy_only=energy_only)
            return _collect(self.torch, result)
        if energy_only:
            return self._official_result(atoms, energy_only=True)
        return self._official_result(atoms)

    def _compatible(self, atoms):
        import numpy as np

        return (not atoms.constraints and np.array_equal(self.numbers, atoms.numbers)
                and np.array_equal(self.pbc, atoms.pbc))

    def __call__(self, atoms):
        if self.enabled and self._compatible(atoms):
            return self._evaluate(atoms, energy_only=False)
        return None

    def energy(self, atoms):
        if self.energy_enabled and self._compatible(atoms):
            return self._evaluate(atoms, energy_only=True)
        return None

    def parity_prefix(self, energy_only):
        torch = self.torch
        cuda_device = torch.cuda.current_device() if torch.cuda.is_available() else None
        return (self.model, self.weight_identity, energy_only, self.stable_orb, tuple(self.pbc),
                self.electronic_state, torch.__version__, torch.get_default_dtype(), torch.get_float32_matmul_precision(),
                torch.are_deterministic_algorithms_enabled(), cuda_device)

    def first_gradient_verified(self):
        if self.parity is None or not self.enabled:
            return False
        return self.parity_prefix(False) in self.parity

    def retire(self, *, offer_reuse=False):
        if self.graph is not None:
            self.graph.release(offer_reuse=offer_reuse)
            self.graph = None
        self.enabled = self.energy_enabled = False
        self.implementation = None

    def invalidate_parity(self):
        if self.parity is not None:
            for order in (False, True):
                self.parity.discard(self.parity_prefix(order))
        self.checked = self.energy_checked = False

    def _needs_reference(self, energy_only, fresh_capture, candidate_valid):
        if self.parity is None:
            return (not (self.energy_checked if energy_only else self.checked)
                    or fresh_capture or not candidate_valid), None
        key = self.parity_prefix(energy_only)
        if not candidate_valid:
            self.parity.discard(key)
            if self.graph is not None:
                self.graph.release()
            return True, None
        return key not in self.parity or fresh_capture, key

    def _orbmol_forward(self, data):
        if data['energy_only']:
            return self.implementation.energy(data['features'])
        return self.implementation(data['features'])

    def _allow_graph(self, prepared):
        if self.windows_graph_pool is None:
            return self.graph is not None
        count = len(self.numbers)
        if self.model in _MACE_MH:
            edge_index = prepared.get('edge_index')
            allowed = count <= 500 and edge_index is not None and edge_index.shape[1] <= 30_000
        else:
            allowed = count <= (500 if self.model == 'orbmol-v2' else 1200)
        if not allowed:
            # A shape outside the measured capture range still uses the
            # original direct implementation, with the old pool released.
            release_windows_graph_pool(self.windows_graph_pool)
        return allowed and self.graph is not None

    def _evaluate(self, atoms, *, energy_only):
        with deterministic_reductions(self.torch) if self.stable_orb else nullcontext():
            result = self._evaluate_once(atoms, energy_only=energy_only)
        if result is not None:
            return result
        # Keep the existing deterministic retry for noisy mid-size OrbMol.
        self.stable_orb = True
        self.checked = self.energy_checked = False
        if self.graph is not None:
            self.graph.release()
            if self.windows_graph_pool is None:
                self.graph = None
        with deterministic_reductions(self.torch):
            return self._evaluate_once(atoms, energy_only=energy_only)

    def _evaluate_once(self, atoms, *, energy_only):
        prepared = self.implementation.prepare(atoms)
        molecular = self.model == 'orbmol-v2'
        data = dict(features=prepared, energy_only=energy_only) if molecular else prepared
        forward = self._orbmol_forward if molecular else self.implementation
        if self._allow_graph(prepared):
            result, replayed = self.graph(data)
        else:
            result, replayed = _collect(self.torch, forward(data)), False
        captured = replayed and self.graph.captured_now is True
        self.graph_phase = ('capture' if captured else 'replay') if replayed else None
        new_orbmol_capture = molecular and captured
        import numpy as np

        label = 'orb' if self.model.startswith('orb') else 'mace'
        if energy_only:
            self.energy_mode = 'orb-cuda-graph-e' if replayed else 'orb-lean-e'
            verify, key = self._needs_reference(True, new_orbmol_capture, np.isfinite(result))
            if verify:
                original = self._reference(atoms, prepared, energy_only=True)
                if not _energy_agrees(self.model, original, result):
                    if self.parity is not None:
                        self.parity.discard(key)
                    if len(self.numbers) >= 100 and not self.stable_orb:
                        return None
                    self.energy_enabled = False
                    self.energy_mode = 'eager'
                    self.graph_phase = None
                    if self.graph is not None:
                        self.graph.release()
                    return original
                self.energy_checked = True
                if key is not None:
                    self.parity.add(key)
            return result

        energy, forces = result
        self.mode = f'{label}-cuda-graph' if replayed else f'{label}-lean-eg'
        if self.model == 'mace-polar-1-m':
            self.mode = 'mace-polar-reciprocal-eg'
        if isinstance(self.implementation, _MaceEnergyForce):
            calc = self.implementation.calc
            energy *= calc.energy_units_to_eV
            forces = forces * (calc.energy_units_to_eV / calc.length_units_to_A)
        verify, key = self._needs_reference(False, new_orbmol_capture, np.isfinite(energy)
                                            and forces.shape == (len(self.numbers), 3) and np.isfinite(forces).all())
        if verify:
            original = self._reference(atoms, prepared)
            if not _agrees(self.model, original, (energy, forces)):
                if self.parity is not None:
                    self.parity.discard(key)
                if molecular and len(self.numbers) >= 100 and not self.stable_orb:
                    return None
                self.checked = True
                self.enabled = False
                if self.graph is not None:
                    self.graph.release()
                self.mode = 'eager'
                self.graph_phase = None
                return original
            self.checked = True
            if key is not None:
                self.parity.add(key)
        return energy, forces


def make_accelerator(calc, *, model, device, atoms, shared_mace=None, windows_graph_pool=None, gradient_ceiling=None,
                     memory_budget=None):
    """Create the CUDA optimization for a session and its validated calculator."""
    if device != 'cuda':
        return None
    import torch

    if model in ('orbmol-v2', 'orb-v3-omat') and version('orb-models') == '0.7.0':
        from orb_models.forcefield.models.conservative_regressor import ConservativeForcefieldRegressor

        molecular = model == 'orbmol-v2'
        if (type(calc.model) is not ConservativeForcefieldRegressor or calc.model.training
                or (not molecular and calc.model.has_stress)
                or (calc.model.coulomb_module is not None) != molecular
                or (atoms.pbc.any() if molecular else not atoms.pbc.all())):
            return None
        implementation = OrbEnergyForce(torch, calc, model, len(atoms))
    elif model in ('mace-mh1-omat-pbe', 'mace-mh1-oc20', 'mace-polar-1-m') and version('mace-torch') == '0.3.17':
        from mace.modules.extensions import PolarMACE
        from mace.modules.models import ScaleShiftMACE

        polar = model == 'mace-polar-1-m'
        if (len(calc.models) != 1 or type(calc.models[0]) is not (PolarMACE if polar else ScaleShiftMACE)
                or calc.use_compile or calc.compute_stress or calc.compute_atomic_stresses
                or calc.pad_num_atoms > 0 or calc.pad_num_edges > 0 or not atoms.pbc.all()
                or getattr(calc, 'external_field', None) is not None or getattr(calc, 'compute_bec', False)):
            return None
        if polar or shared_mace is None:
            implementation = _MaceEnergyForce(torch, calc, polar)
        else:
            # One stateless E/G implementation per head-bound calculator.
            # Input layouts, capture state and outputs still belong to the task.
            if model not in shared_mace:
                shared_mace[model] = _MaceEnergyForce(torch, calc, polar=False)
            implementation = shared_mace[model]
    else:
        return None
    return _EnergyForce(torch, implementation, model, atoms, windows_graph_pool, gradient_ceiling, memory_budget)
