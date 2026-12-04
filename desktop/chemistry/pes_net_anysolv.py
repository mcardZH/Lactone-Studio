"""The pinned AnySolv Compact SMD increment, resident with the active NET."""

from collections import defaultdict
from contextlib import contextmanager, nullcontext
from copy import copy, deepcopy
from dataclasses import dataclass, field
import hashlib
from importlib.metadata import version
from itertools import accumulate
import math
import os
from pathlib import Path
from time import monotonic
from weakref import WeakSet

import numpy as np

from pes_net_cuda_failure import raise_if_cuda_context_lost


COMPACT_SHA256 = 'f1983178f6987a74870044b9077d9f49bd5138aab532765841dabe0b3bf19b2d'
COMPACT_VERSION = '0.1.0'
_CUDA_GRAPH_ATOMS = 300
_CUDA_GRAPH_FREE_BYTES = 1 << 30
_WARP_PARALLEL_FREE_BYTES = 3 << 30
_WARP_AGREEMENT = 1.e-5
_PRESSURE_REFRESH_SECONDS = .25


class _SolventMemory:
    """One cached device observation and optional allocations per broker."""

    def __init__(self, budget):
        self.budget = budget
        self.layouts = WeakSet()
        self.warp_weights = {}
        self.next_sample = 0.
        self.sample_device = None
        self.available = None
        self.reclaim_pending = False
        self.batch_inflight = 0

    def headroom(self, device):
        import torch

        now = monotonic()
        if device == self.sample_device and now < self.next_sample:
            return self.available
        self.next_sample = now + _PRESSURE_REFRESH_SECONDS
        self.sample_device = device
        self.available = None
        if self.budget is not None:
            try:
                sample = self.budget.sample()
                ordinal = device.index if device.index is not None else torch.cuda.current_device()
                usable = (sample.cuda_total is not None and sample.device.ordinal == ordinal
                          and (os.name != 'nt' or sample.wddm is not None))
                self.available = sample.headroom(sample.cuda_total // 10) if usable else None
            except (AttributeError, OSError, RuntimeError, ValueError) as error:
                raise_if_cuda_context_lost(error)
                self.available = None
        if self.available is None or self.available < _WARP_PARALLEL_FREE_BYTES:
            reference = self.available is None or self.available < _CUDA_GRAPH_FREE_BYTES
            released = False
            layouts = list(self.layouts)
            for layout in layouts:
                if layout.pending is not None:
                    continue
                if layout.warp is not None:
                    layout.warp.close()
                    layout.warp = None
                    released = True
                if reference:
                    released = layout._close_reference_graphs() or released
            if not self.batch_inflight and self.warp_weights:
                self.warp_weights.clear()
                released = True
            self.reclaim_pending = self.reclaim_pending or released
        self.return_idle_allocations()
        return self.available

    def return_idle_allocations(self):
        if self.reclaim_pending and not self.batch_inflight and all(layout.pending is None for layout in self.layouts):
            import torch

            if torch.cuda.is_available():
                torch.cuda.empty_cache()
            self.reclaim_pending = False


class AnySolvCompact:
    def __init__(self, root, *, memory_budget=None):
        local_python = os.environ.get('ES_NET_LOCAL_PYTHON') == '1'
        directory = Path(root).resolve() / 'anysolv'
        checkpoint = directory / 'models' / 'model_compact.pt'
        import anysolv

        pkg_dir = Path(anysolv.__file__).resolve().parent
        if local_python and not checkpoint.is_file():
            checkpoint = pkg_dir / 'models' / 'model_compact.pt'
        self.checkpoint = checkpoint
        with self.checkpoint.open('rb') as stream:
            digest = hashlib.file_digest(stream, 'sha256').hexdigest()
        if digest != COMPACT_SHA256:
            raise ValueError('AnySolv Compact 运行库或权重与本版本的固定配置不符。')

        self.version = version('anysolv')
        if not local_python and (self.version != COMPACT_VERSION or pkg_dir != directory):
            raise ValueError('AnySolv Compact 运行库或权重与本版本的固定配置不符。')
        self.models = {}
        self.memory = _SolventMemory(memory_budget)

    def _warp_evaluator(self, device, data, static):
        from pes_net_cuda_failure import require_warp_cuda
        require_warp_cuda(static['atomic_numbers'].device)
        from pes_net_anysolv_warp import WarpCompact, WarpWeights

        model = self.models[device]
        if not model._prepared:
            model._prepare(data)
        if device not in self.memory.warp_weights:
            self.memory.warp_weights[device] = WarpWeights(model.backbone)
        return WarpCompact(model, data, static, derived=self.memory.warp_weights[device])

    def create_layout(self, atoms, charge, multiplicity, solvent, device, descriptors=None):
        from anysolv.model import load_model

        if atoms.pbc.any() or max(atoms.numbers) > 83:
            raise ValueError('AnySolv Compact 用于含 H–Bi 元素的非周期分子。')
        if device not in self.models:
            self.models[device] = load_model(str(self.checkpoint), device=device)
        identity = dict(method='anysolv', solvent=solvent, correctionDevice=device,
                        weightSha256=COMPACT_SHA256, library='anysolv', libraryVersion=self.version)
        model = self.models[device]
        vector, template, raw = _solvent_vector(model, solvent, descriptors)
        neighbor_mode = 'cell-list-direct-distance-fp32' if len(atoms) > 2000 else 'direct-distance-fp32'
        identity.update(descriptors=raw, epsTransform=getattr(model, 'eps_transform', None),
                        neighborMode=neighbor_mode, neighborPrecision='float32')
        if template != solvent:
            identity['templateSolvent'] = template
        return _Layout(model, atoms.numbers, charge, multiplicity, vector, device, identity,
                       lambda data, static: self._warp_evaluator(device, data, static), memory=self.memory)


def _solvent_vector(model, solvent, descriptors):
    import torch
    from anysolv.solvent import SOLVENT_DESCRIPTOR_ORDER, _load_raw, normalize, resolve_solvent_name

    eps_transform = getattr(model, 'eps_transform', None)
    template = resolve_solvent_name(solvent)
    if not template:
        raise ValueError('AnySolv 要求实际溶剂或自定义溶剂模板。')
    entry = _load_raw()['solvents'][template]
    raw = [entry[key] for key in SOLVENT_DESCRIPTOR_ORDER]
    if descriptors is not None:
        epsilon = SOLVENT_DESCRIPTOR_ORDER.index('epsilon')
        if (not isinstance(descriptors, list) or len(descriptors) != len(raw)
                or not all(type(value) in (float, int) and math.isfinite(value) for value in descriptors)
                or descriptors[epsilon] <= 0):
            raise ValueError('自定义 AnySolv 需要七项有限 SMD 描述符与正介电常数。')
        if any(override != value for i, (override, value) in enumerate(zip(descriptors, raw)) if i != epsilon):
            raise ValueError('自定义 AnySolv 只允许改变模板的介电常数。')
        raw[epsilon] = descriptors[epsilon]
    vector = torch.tensor([normalize(raw, eps_transform=eps_transform) + [1.0]], dtype=torch.float32)
    if not bool(torch.isfinite(vector).all()):
        raise ValueError('自定义 AnySolv 描述符超出可表示范围。')
    return vector, template, raw


def _edges(positions):
    """Build the pinned 6 Å radius graph from coordinate differences."""
    import torch
    from anysolv.data import radius_graph_cell_list

    n = len(positions)
    if n > 2000:
        return radius_graph_cell_list(positions, 6.0)
    # The default GEMM distance expands squared absolute coordinates. A
    # different calculator's matmul setting can then change physical edges,
    # especially when a long molecule spans large absolute coordinates.
    distances = torch.cdist(positions, positions, compute_mode='donot_use_mm_for_euclid_dist')
    within = (distances <= 6.0) & ~torch.eye(n, dtype=torch.bool, device=positions.device)
    if n > 301 and bool((within.sum(dim=1) > 300).any()):
        # Retain the pinned non-strict max-neighbor rule and its 0.01 Å tie margin
        # using the same direct distances as the ordinary radius graph.
        src, dst = [], []
        for index, mask in enumerate(within):
            neighbors, = mask.nonzero(as_tuple=True)
            if len(neighbors) > 300:
                distance = distances[index, neighbors]
                order = torch.argsort(distance)
                neighbors, distance = neighbors[order], distance[order]
                neighbors = neighbors[distance <= distance[300] + 0.01]
            src.append(neighbors)
            dst.append(torch.full_like(neighbors, index))
        return torch.stack((torch.cat(src), torch.cat(dst)))
    destinations, sources = within.nonzero(as_tuple=True)
    return torch.stack((sources, destinations))


def _energy_only(model, data):
    import torch
    from anysolv._backbone.escn_md import compute_energy

    if not model._prepared:
        model._prepare(data)
    else:
        model.backbone.on_predict_check(data)
    head = model.output_heads['efs']
    with torch.no_grad():
        # The pinned backbone's public decorator re-enables autograd for the
        # force head. Here the same forward body feeds only the energy head.
        features = model.backbone.forward.__wrapped__(model.backbone, data)
        energy, _ = compute_energy(features, head.energy_block, data['batch'],
                                   len(data['natoms']), natoms=data['natoms'], reduce=head.reduce)
        return energy * data['solvent'][:, -1].to(energy.dtype) if head.solvent_output_gate else energy


def _cache_omol_embedding(model):
    import torch
    from anysolv._backbone.nn.embedding import DatasetEmbedding

    class InferenceDatasetEmbedding(torch.nn.Module):
        def __init__(self, original):
            super().__init__()
            self.original = original
            with torch.no_grad():
                self.register_buffer('omol', original(['omol']), persistent=False)

        def forward(self, labels):
            if labels == ['omol']:
                return self.omol
            return self.original(labels)

    current = model.backbone.dataset_embedding
    if type(current) is DatasetEmbedding and not current.training:
        model.backbone.dataset_embedding = InferenceDatasetEmbedding(current).eval()


@contextmanager
def _fp32(torch):
    precision = torch.get_float32_matmul_precision()
    if precision != 'highest':
        torch.set_float32_matmul_precision('highest')
    try:
        yield
    finally:
        if precision != 'highest':
            torch.set_float32_matmul_precision(precision)


@dataclass(frozen=True)
class _SolventTicket:
    stream: object
    outputs: tuple
    gradient: bool
    edge_count: int
    edge_capacity: int


@dataclass(frozen=True)
class _CanonicalTicket:
    stream: object
    outputs: tuple
    edge_count: int


def _agrees(outputs, reference):
    import torch

    return all(actual.shape == expected.shape and bool(torch.isfinite(actual).all())
               and (actual.numel() == 0 or float((actual.detach() - expected.detach()).abs().max()) <= _WARP_AGREEMENT)
               for actual, expected in zip(outputs, reference, strict=True))


def _canonical_gradient_capture(torch, forward, memory_budget):
    from pes_net_accelerator_periodic import _CapturedCall, _pack

    class _CanonicalGradientCapture(_CapturedCall):
        # The native model consumes unpadded edges. Keep two observed
        # layouts so a crossing can return to the previous validated graph.
        layout_limit = 2
        layout_observations = 1

        def _matches(self, reference, replay):
            energy, forces = reference
            test_energy, test_forces = replay
            return (math.isfinite(energy) and math.isfinite(test_energy)
                    and abs(energy - test_energy) <= _WARP_AGREEMENT
                    and forces.shape == test_forces.shape
                    and np.isfinite(forces).all() and np.isfinite(test_forces).all()
                    and np.max(np.abs(forces - test_forces)) <= _WARP_AGREEMENT)

        def replay_if_ready(self, data):
            values = []
            layout = _pack(data, values, torch)
            signature = (layout, torch.get_float32_matmul_precision(), torch.get_default_dtype(),
                         torch.are_deterministic_algorithms_enabled())
            entry = self.entries.get(signature)
            if entry is None:
                return None
            graph, inputs, outputs = entry
            with torch.no_grad():
                for source, target in zip(values, inputs, strict=True):
                    target.copy_(source, non_blocking=True)
            graph.replay()
            return outputs

    return _CanonicalGradientCapture(torch, forward, 'anysolv', capture_scope=lambda: _fp32(torch),
                                     memory_budget=memory_budget)


class _Layout:
    def __init__(self, model, numbers, charge, multiplicity, vector, device, identity, warp_factory=None, *, memory=None):
        import torch

        self.model, self.device, self.identity = model, device, identity
        self.charge = charge
        self.mean = model.norm['energy']['mean']
        self.rmsd = model.norm['energy']['rmsd']
        self.warp_factory = warp_factory
        self.memory = memory if memory is not None else _SolventMemory(None)
        n = len(numbers)
        self.static = dict(
            atomic_numbers=torch.tensor(numbers, dtype=torch.long, device=device),
            batch=torch.zeros(n, dtype=torch.long, device=device),
            natoms=torch.tensor([n], dtype=torch.long, device=device),
            charge=torch.tensor([int(charge)], dtype=torch.long, device=device),
            spin=torch.tensor([int(multiplicity)], dtype=torch.long, device=device),
            dataset=['omol'], cell=torch.zeros(1, 3, 3, dtype=torch.float32, device=device),
            solvent=vector.to(dtype=torch.float32, device=device),
        )
        self._reset_scratch()
        self.memory.layouts.add(self)

    def _reset_scratch(self):
        self.graphs = {}
        self.warp = None
        self.warp_unavailable = False
        self.warp_checked = set()
        self.warp_rejected = set()
        self.warp_capture_rejected = set()
        self.warp_batch_checked = set()
        self.warp_batch_rejected = set()
        self.stream = None
        self.pending = None
        self.use_graphs = self.device == 'cuda' and len(self.static['atomic_numbers']) <= _CUDA_GRAPH_ATOMS

    def fork(self):
        """Clone molecular input; the pinned model remains resident."""
        cloned = copy(self)
        cloned.identity = deepcopy(self.identity)
        cloned.static = {key: list(value) if isinstance(value, list) else value.clone()
                         for key, value in self.static.items()}
        cloned._reset_scratch()
        cloned.memory.layouts.add(cloned)
        return cloned

    def data(self, pos, edges):
        import torch
        from anysolv.data import AtomicData

        n_edges = edges.shape[1]
        return AtomicData(self.static, pos=pos, edge_index=edges,
                          cell_offsets=torch.zeros(n_edges, 3, dtype=pos.dtype, device=pos.device),
                          nedges=torch.tensor([n_edges], dtype=torch.long, device=pos.device))

    def _prediction(self, data, gradient):
        from anysolv.predict import _unwrap

        if not gradient:
            raw = _energy_only(self.model, data).reshape(-1)[:1]
            return raw * self.rmsd + self.mean, raw.new_empty((0,))
        output = self.model(data)
        raw = _unwrap(output['energy'], 'energy').reshape(-1)[:1]
        forces = _unwrap(output['forces'], 'forces')
        return raw * self.rmsd + self.mean, forces * self.rmsd

    def _capture(self, gradient):
        import torch
        from anysolv.data import AtomicData
        from pes_net_accelerator_orb import deterministic_reductions
        from pes_net_accelerator_periodic import _CapturedCall

        available = self.memory.headroom(self.static['atomic_numbers'].device)
        if available is None or available < _CUDA_GRAPH_FREE_BYTES:
            return None
        if gradient not in self.graphs:
            _cache_omol_embedding(self.model)

            def forward(values):
                return self._prediction(AtomicData(values, dataset=['omol']), gradient)

            if gradient and self.charge != 0:
                call = _canonical_gradient_capture(torch, forward, self.memory.budget)
            else:
                call = _CapturedCall(torch, forward, 'anysolv', capture_scope=lambda: deterministic_reductions(torch),
                                     memory_budget=self.memory.budget)
                call.layout_limit = 1
            self.graphs[gradient] = call
        return self.graphs[gradient]

    def close(self):
        if self.pending is not None:
            self.discard_async(self.pending)
        self.memory.layouts.discard(self)
        if self.warp is not None:
            self.warp.close()
            self.warp = None
        released = self._close_reference_graphs()
        if not self.memory.layouts and not self.memory.batch_inflight and self.memory.warp_weights:
            self.memory.warp_weights.clear()
            released = True
        self.memory.reclaim_pending = self.memory.reclaim_pending or released
        self.memory.return_idle_allocations()

    def _close_reference_graphs(self):
        had_graphs = any(call.entries for call in self.graphs.values())
        self.graphs.clear()
        return had_graphs

    def _result(self, outputs, gradient, mode, **identity):
        import torch

        raw_e, raw_f = outputs
        packed = torch.cat((raw_e.reshape(1), raw_f.reshape(-1))).detach().cpu().numpy()
        slope = -np.asarray(packed[1:].reshape(raw_f.shape), dtype=np.float64) if gradient else None
        return float(packed[0]), slope, dict(self.identity, **identity), mode

    def _reference(self, pos, edges, gradient, allow_graph):
        import torch

        with _fp32(torch):
            data = self.data(pos, edges)
            capture = self._capture(gradient) if allow_graph and self.use_graphs and self.model._prepared else None
            replayed = False
            if capture is not None:
                data.pop('dataset')
                (energy, forces), replayed = capture(data)
                if capture.captured_now:
                    self.memory.next_sample = 0.
                slope = -np.asarray(forces, dtype=np.float64) if gradient else None
                return energy, slope, dict(self.identity, edgeCount=edges.shape[1]), 'cuda-graph' if replayed else 'eager'
            return self._result(self._prediction(data, gradient), gradient, 'eager', edgeCount=edges.shape[1])


    def _new_warp(self, pos, edges):
        import torch

        if self.warp is None and not self.warp_unavailable:
            try:
                self.warp = self.warp_factory(self.data(pos, edges), self.static)
            except (ImportError, AttributeError, OSError, RuntimeError, ValueError) as error:
                raise_if_cuda_context_lost(error)
                self.warp_unavailable = not isinstance(error, torch.OutOfMemoryError)
                self.memory.next_sample = 0.
        return self.warp

    def _fast(self, pos, edges, gradient, stream, allow_graph, available):
        import torch

        count = edges.shape[1]
        if not count or gradient in self.warp_rejected:
            return None
        reference = None
        with _fp32(torch):
            engine = self._new_warp(pos, edges)
            if engine is None:
                return None
            if gradient not in self.warp_checked:
                reference = self._prediction(self.data(pos, edges), gradient)
                try:
                    eager = engine.eager(pos, edges, gradient, stream)
                except (RuntimeError, ValueError, OSError) as error:
                    raise_if_cuda_context_lost(error)
                    self.warp_rejected.add(gradient)
                    return self._result(reference, gradient, 'eager')
                if not _agrees(eager, reference):
                    self.warp_rejected.add(gradient)
                    return self._result(reference, gradient, 'eager')
                self.warp_checked.add(gradient)
            else:
                eager = None
            if allow_graph and available >= _WARP_PARALLEL_FREE_BYTES and gradient not in self.warp_capture_rejected:
                if engine.can_replay(edges, gradient, stream):
                    outputs, capacity = engine.replay(pos, edges)
                    return self._result(outputs, gradient, 'cuda-graph', warpBackend='split-m-fp32', warpVersion=engine.version,
                                        warpGraphReused=True, edgeCount=count, edgeCapacity=capacity)
                if eager is None:
                    eager = engine.eager(pos, edges, gradient, stream)
                try:
                    outputs, capacity = engine.capture(pos, edges, gradient, stream)
                    self.memory.next_sample = 0.
                    if _agrees(outputs, eager) and (reference is None or _agrees(outputs, reference)):
                        return self._result(outputs, gradient, 'cuda-graph', warpBackend='split-m-fp32', warpVersion=engine.version,
                                            warpGraphReused=False, edgeCount=count, edgeCapacity=capacity)
                except torch.OutOfMemoryError:
                    self.memory.next_sample = 0.
                    return self._result(eager, gradient, 'eager', warpBackend='split-m-fp32', warpVersion=engine.version,
                                        edgeCount=count)
                except (RuntimeError, ValueError, OSError) as error:
                    raise_if_cuda_context_lost(error)
                engine.close()
                self.warp_capture_rejected.add(gradient)
            elif engine.graph is not None:
                engine.close()
            if eager is None:
                eager = engine.eager(pos, edges, gradient, stream)
            return self._result(eager, gradient, 'eager', warpBackend='split-m-fp32', warpVersion=engine.version,
                                edgeCount=count)

    def evaluate(self, positions, *, gradient, allow_graph=True, stream=None):
        import torch

        if self.pending is not None:
            raise RuntimeError('AnySolv evaluation already has a pending result')
        device = self.static['atomic_numbers'].device
        available = self.memory.headroom(device) if device.type == 'cuda' else None
        if device.type == 'cuda' and gradient and self.charge != 0:
            # The independent charged-solute cutoff crossing exceeded the
            # component force tolerance in both fused gradient routes.
            # Pure energy was equivalent and keeps its own graph eligibility.
            current = torch.cuda.current_stream(device)
            stream = stream or current
            if stream != current:
                stream.wait_stream(current)
            with torch.cuda.stream(stream), _fp32(torch):
                pos = torch.as_tensor(positions, dtype=torch.float32, device=device)
                energy, slope, identity, mode = self._reference(pos, _edges(pos), True, allow_graph)
            if mode == 'cuda-graph':
                return energy, slope, dict(identity, canonicalBackend='anysolv-general-fp32',
                                           canonicalGraphReused=not self.graphs[True].captured_now), mode
            return energy, slope, dict(identity, warpFallback='charged-gradient-reference'), mode
        if (available is not None and available >= _WARP_PARALLEL_FREE_BYTES
                and self.warp_factory is not None and not self.warp_unavailable):
            if stream is None or stream == torch.cuda.default_stream(device):
                if self.stream is None:
                    self.stream = torch.cuda.Stream(device=device)
                stream = self.stream
            stream.wait_stream(torch.cuda.current_stream(device))
            with torch.cuda.stream(stream):
                pos = torch.as_tensor(positions, dtype=torch.float32, device=device)
                edges = _edges(pos)
                try:
                    result = self._fast(pos, edges, gradient, stream, allow_graph, available)
                except (RuntimeError, ValueError, OSError) as error:
                    raise_if_cuda_context_lost(error)
                    if self.warp is not None:
                        self.warp.close()
                    self.warp_rejected.add(gradient)
                    result = None
                if result is not None:
                    return result
                return self._reference(pos, edges, gradient, allow_graph)
        pos = torch.as_tensor(positions, dtype=torch.float32, device=device)
        return self._reference(pos, _edges(pos), gradient, allow_graph)

    def _launch_canonical_async(self, positions, stream):
        import torch

        graph_set = self.graphs.get(True)
        if graph_set is None or graph_set.disabled or not graph_set.entries:
            return None
        device = self.static['atomic_numbers'].device
        if stream.device != device or stream == torch.cuda.default_stream(device):
            return None
        stream.wait_stream(torch.cuda.current_stream(device))
        with torch.cuda.stream(stream), _fp32(torch):
            pos = torch.as_tensor(positions, dtype=torch.float32, device=device)
            edges = _edges(pos)
            data = self.data(pos, edges)
            data.pop('dataset')
            try:
                outputs = graph_set.replay_if_ready(data)
            except RuntimeError as error:
                raise_if_cuda_context_lost(error)
                stream.synchronize()
                if self._close_reference_graphs():
                    torch.cuda.empty_cache()
                return None
            if outputs is None:
                return None
        self.pending = _CanonicalTicket(stream, outputs, edges.shape[1])
        return self.pending

    def launch_async(self, positions, *, gradient, stream):
        import torch

        if self.pending is not None:
            raise RuntimeError('AnySolv evaluation already has a pending result')
        device = self.static['atomic_numbers'].device
        if device.type != 'cuda':
            return None
        available = self.memory.headroom(device)
        if available is None or available < _WARP_PARALLEL_FREE_BYTES:
            return None
        if gradient and self.charge != 0:
            return self._launch_canonical_async(positions, stream)
        engine = self.warp
        if engine is None or gradient not in self.warp_checked or gradient in self.warp_rejected:
            return None
        device = engine.device
        if stream.device != device or stream == torch.cuda.default_stream(device):
            return None
        stream.wait_stream(torch.cuda.current_stream(device))
        try:
            with torch.cuda.stream(stream), _fp32(torch):
                pos = torch.as_tensor(positions, dtype=torch.float32, device=device)
                edges = _edges(pos)
                count = edges.shape[1]
                if not count or not engine.can_replay(edges, gradient, stream):
                    return None
                outputs, capacity = engine.replay(pos, edges)
                self.pending = _SolventTicket(stream, outputs, gradient, count, capacity)
        except (RuntimeError, OSError) as error:
            raise_if_cuda_context_lost(error)
            engine.close()
            self.warp_capture_rejected.add(gradient)
            return None
        return self.pending

    def finish_async(self, ticket):
        import torch

        if ticket is not self.pending or ticket is None:
            raise ValueError('AnySolv result belongs to another evaluation')
        try:
            with torch.cuda.stream(ticket.stream):
                if isinstance(ticket, _CanonicalTicket):
                    return self._result(ticket.outputs, True, 'cuda-graph',
                                        canonicalBackend='anysolv-general-fp32', canonicalGraphReused=True,
                                        edgeCount=ticket.edge_count)
                return self._result(ticket.outputs, ticket.gradient, 'cuda-graph', warpBackend='split-m-fp32',
                                    warpVersion=self.warp.version, warpGraphReused=True, edgeCount=ticket.edge_count,
                                    edgeCapacity=ticket.edge_capacity)
        finally:
            self.pending = None
            self.memory.return_idle_allocations()

    def discard_async(self, ticket):
        if ticket is self.pending and ticket is not None:
            try:
                ticket.stream.synchronize()
            finally:
                self.pending = None
                self.memory.return_idle_allocations()


_CORRECTION_ERRORS = (ValueError, RuntimeError, ImportError, OSError, KeyError, TypeError, AttributeError)
_EDGE_ENCODING = 'sha256-i64le-lexicographic-src-dst-zero-images-v1'


def _edge_identity(edges, atom_count):
    """Stable adjacency identity in the row's original atom order."""
    pairs = edges.detach().cpu().numpy().T.astype('<i8', copy=False)
    order = np.lexsort((pairs[:, 1], pairs[:, 0]))
    header = np.array((atom_count, len(pairs)), dtype='<i8')
    digest = hashlib.sha256(header.tobytes() + pairs[order].tobytes()).hexdigest()
    return {'edgeIdentity': digest, 'edgeEncoding': _EDGE_ENCODING}


def _combine_rows(torch, rows):
    from anysolv.data import AtomicData

    positions = [row[1] for row in rows]
    lengths = [len(pos) for pos in positions]
    offsets = list(accumulate(lengths, initial=0))
    edges = [_edges(pos) for pos in positions]
    edge_counts = [edge.shape[1] for edge in edges]
    device = positions[0].device
    static = {name: torch.cat([layout.static[name] for layout, _ in rows])
              for name in ('atomic_numbers', 'natoms', 'charge', 'spin', 'cell', 'solvent')}
    static['batch'] = torch.repeat_interleave(torch.arange(len(rows), device=device), static['natoms'],
                                              output_size=offsets[-1])
    static['dataset'] = ['omol'] * len(rows)
    edge_index = torch.cat([edge + offset for edge, offset in zip(edges, offsets[:-1], strict=True)], dim=1)
    data = AtomicData(static, pos=torch.cat(positions), edge_index=edge_index,
                      cell_offsets=positions[0].new_zeros((sum(edge_counts), 3)),
                      nedges=torch.tensor(edge_counts, dtype=torch.long, device=device))
    return data, static, offsets, edges


def _native_rows(model, data, gradient, mean, rmsd):
    from anysolv.predict import _unwrap

    if not gradient:
        return _energy_only(model, data).reshape(-1) * rmsd + mean, None
    raw = model(data)
    return (_unwrap(raw['energy'], 'energy').reshape(-1) * rmsd + mean,
            _unwrap(raw['forces'], 'forces') * rmsd)


def _correction_rows(torch, rows, gradient, stream, allow_warp):
    data, static, offsets, edges = _combine_rows(torch, rows)
    layout = rows[0][0]
    mode = 'batch-eager'
    extra = {'canonicalBackend': 'anysolv-general-fp32'}
    if allow_warp:
        if any(edge.shape[1] == 0 for edge in edges):
            raise ValueError('AnySolv Warp correction requires a nonempty radius graph in every row')
        engine = layout.warp_factory(data, static)
        try:
            energy, forces = engine.eager(data['pos'], data['edge_index'], gradient, stream)
        finally:
            engine.close()
        mode = 'batch-warp-eager'
        extra = {'warpBackend': 'split-m-fp32', 'warpVersion': engine.version}
    else:
        energy, forces = _native_rows(layout.model, data, gradient, layout.mean, layout.rmsd)
    values = torch.cat((energy.reshape(-1), forces.reshape(-1))) if gradient else energy.reshape(-1)
    if energy.numel() != len(rows) or gradient and forces.shape != (offsets[-1], 3):
        raise ValueError('AnySolv 批量结果的行或原子数量不匹配。')
    return values, offsets, edges, extra, mode


def _materialize_rows(rows, raw, gradient, include_edge_identity):
    values, offsets, edges, extra, mode = raw
    values = values.detach().cpu().numpy().astype(np.float64)
    slopes = -values[len(rows):].reshape(-1, 3) if gradient else None
    outputs = []
    for index, ((layout, _), edge) in enumerate(zip(rows, edges, strict=True)):
        slope = slopes[offsets[index]:offsets[index + 1]] if slopes is not None else None
        if not np.isfinite(values[index]) or slope is not None and not np.isfinite(slope).all():
            outputs.append(ValueError('AnySolv 当前构型的能量或梯度为非有限值。'))
            continue
        identity = dict(layout.identity, edgeCount=edge.shape[1], solventBatchSize=len(rows), **extra)
        if include_edge_identity:
            identity.update(_edge_identity(edge, offsets[index + 1] - offsets[index]))
        outputs.append((float(values[index]), slope, identity, mode))
    return outputs


def _single_correction(layout, position, gradient, include_edge_identity):
    edge = _edges(position)
    energy, slope, identity, mode = layout._reference(position, edge, gradient, False)
    if not math.isfinite(energy) or slope is not None and not np.isfinite(slope).all():
        raise ValueError('AnySolv 当前构型的能量或梯度为非有限值。')
    if include_edge_identity:
        identity = dict(identity, **_edge_identity(edge, len(position)))
    return energy, slope, identity, mode


@dataclass
class _CorrectionBatchTicket:
    outputs: list
    gradient: bool
    include_edge_identity: bool
    coordinate_identities: dict
    jobs: list
    streams: list
    closed: bool = False
    overlapped: bool = False
    memories: set = field(default_factory=set)


def launch_corrections(requests, *, gradient=True, stream=None, allow_warp=False, include_edge_identity=False):
    """Launch solvent correction only; the owner must finish or discard the ticket."""
    import torch

    outputs = [None] * len(requests)
    groups = defaultdict(list)
    coordinate_identities = {}
    headrooms = {}
    for slot, (layout, geometry) in enumerate(requests):
        try:
            if layout.pending is not None:
                raise RuntimeError('AnySolv 暂有尚未归还的所属结果。')
            xyz = np.array(geometry, dtype=np.float32, copy=True)
            if xyz.shape != (len(layout.static['atomic_numbers']), 3) or not np.isfinite(xyz).all():
                raise ValueError('AnySolv 当前构型的坐标无效。')
            if include_edge_identity:
                ordered = np.ascontiguousarray(geometry, dtype='<f8')
                coordinate_identities[slot] = hashlib.sha256(ordered.tobytes()).hexdigest()
            available = None
            if layout.device == 'cuda':
                if layout.memory not in headrooms:
                    headrooms[layout.memory] = layout.memory.headroom(layout.static['atomic_numbers'].device)
                available = headrooms[layout.memory]
            can_overlap = available is not None and available >= _WARP_PARALLEL_FREE_BYTES
            warp = (allow_warp and can_overlap and layout.warp_factory is not None and layout.charge == 0
                    and gradient not in layout.warp_batch_rejected)
            groups[layout.model, layout.device, warp, can_overlap].append((slot, layout, xyz))
        except _CORRECTION_ERRORS as error:
            if layout.device == 'cuda':
                raise_if_cuda_context_lost(error)
            outputs[slot] = error.with_traceback(None)

    ticket = _CorrectionBatchTicket(outputs, gradient, include_edge_identity, coordinate_identities, [], [])
    ticket.memories = set(headrooms)
    for memory in ticket.memories:
        memory.batch_inflight += 1
    try:
        _submit_correction_jobs(torch, ticket, groups, stream)
    except BaseException:
        discard_corrections(ticket)
        raise
    return ticket


def _submit_correction_jobs(torch, ticket, groups, stream):
    for (_, device, use_warp, can_overlap), group in groups.items():
        current = torch.cuda.current_stream(device) if device == 'cuda' else None
        actual_stream = stream if can_overlap else None
        if actual_stream is not None and actual_stream != current:
            ticket.overlapped = True
        if use_warp:
            actual_stream = current if actual_stream is None else actual_stream
            if actual_stream == torch.cuda.default_stream(device):
                actual_stream = torch.cuda.Stream(device=device)
        if actual_stream is not None and actual_stream != current:
            actual_stream.wait_stream(current)
        if current is not None:
            used_stream = actual_stream if actual_stream is not None else current
            if used_stream not in ticket.streams:
                ticket.streams.append(used_stream)
        producer = actual_stream if actual_stream is not None else current
        scope = torch.cuda.stream(producer) if producer is not None else nullcontext()
        with scope, _fp32(torch):
            rows, slots = [], []
            for slot, layout, xyz in group:
                try:
                    rows.append((layout, torch.as_tensor(xyz, dtype=torch.float32, device=device)))
                    slots.append(slot)
                except _CORRECTION_ERRORS as error:
                    if current is not None:
                        raise_if_cuda_context_lost(error)
                    ticket.outputs[slot] = error.with_traceback(None)
            values = reference = None
            available = (True, False) if use_warp else (False,)
            for warp in available if rows else ():
                try:
                    if warp and any(ticket.gradient not in layout.warp_batch_checked for layout, _ in rows):
                        reference = _correction_rows(torch, rows, ticket.gradient, actual_stream, False)
                    values = _correction_rows(torch, rows, ticket.gradient, actual_stream, warp)
                    break
                except _CORRECTION_ERRORS as error:
                    if current is not None:
                        raise_if_cuda_context_lost(error)
                    if reference is not None:
                        values, reference = reference, None
                        break
                    if isinstance(error, torch.OutOfMemoryError):
                        break
            ticket.jobs.append((producer, slots, rows, values, reference))


def _qualified_warp_rows(rows, values, references, gradient):
    for index, ((layout, _), value, reference) in enumerate(zip(rows, values, references, strict=True)):
        if isinstance(reference, Exception):
            values[index] = reference
            continue
        agrees = (not isinstance(value, Exception) and abs(value[0] - reference[0]) <= _WARP_AGREEMENT
                  and (not gradient or np.all(np.abs(value[1] - reference[1]) <= _WARP_AGREEMENT)))
        if agrees:
            layout.warp_batch_checked.add(gradient)
        else:
            layout.warp_batch_rejected.add(gradient)
            values[index] = reference
    return values


def finish_corrections(ticket):
    """Resolve a live ticket into ordered row results in eV and eV/Å, or row exceptions."""
    import torch

    if ticket.closed:
        raise RuntimeError('AnySolv 批量校正已归还。')
    try:
        for stream, slots, rows, raw, reference in ticket.jobs:
            scope = torch.cuda.stream(stream) if stream is not None else nullcontext()
            with scope:
                try:
                    values = None if raw is None else _materialize_rows(
                        rows, raw, ticket.gradient, ticket.include_edge_identity)
                    if reference is not None:
                        checks = _materialize_rows(rows, reference, ticket.gradient, ticket.include_edge_identity)
                        values = _qualified_warp_rows(rows, values, checks, ticket.gradient)
                except _CORRECTION_ERRORS as error:
                    if stream is not None:
                        raise_if_cuda_context_lost(error)
                    values = None
                for index, (slot, (layout, position)) in enumerate(zip(slots, rows, strict=True)):
                    value = values[index] if values is not None else None
                    if value is None or isinstance(value, Exception):
                        try:
                            value = _single_correction(layout, position, ticket.gradient, ticket.include_edge_identity)
                        except _CORRECTION_ERRORS as error:
                            if stream is not None:
                                raise_if_cuda_context_lost(error)
                            value = error.with_traceback(None)
                    if ticket.include_edge_identity and not isinstance(value, Exception):
                        energy, gradient, identity, mode = value
                        value = energy, gradient, dict(identity, coordinateSha256=ticket.coordinate_identities[slot]), mode
                    ticket.outputs[slot] = value
        return ticket.outputs
    finally:
        discard_corrections(ticket)


def discard_corrections(ticket):
    """Drain producers before releasing temporary buffers, including after owner cancellation."""
    if not ticket.closed:
        try:
            for stream in ticket.streams:
                stream.synchronize()
        finally:
            ticket.jobs.clear()
            ticket.streams.clear()
            for memory in ticket.memories:
                memory.batch_inflight -= 1
                memory.return_idle_allocations()
            ticket.memories.clear()
            ticket.closed = True


def evaluate_corrections(requests, *, gradient=True, stream=None, allow_warp=False, include_edge_identity=False):
    """Complete a correction batch synchronously in its original row and atom order."""
    return finish_corrections(launch_corrections(requests, gradient=gradient, stream=stream,
                                                 allow_warp=allow_warp, include_edge_identity=include_edge_identity))
