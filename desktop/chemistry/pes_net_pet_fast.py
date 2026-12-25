"""CUDA tensor evaluation sharing the packaged conservative PET-MAD XS model.

The transformer, adaptive cutoff, and padded reverse-edge adaptations use
metatrain 2026.4.1 (BSD-3-Clause), copyright (c) 2023, Laboratory of
Computational Science and Modeling. See licenses/NET-CORE-ADAPTATIONS.md.
"""
from types import FunctionType, MethodType
import math
import sys

import numpy as np
import torch
import warp as wp
from metatrain.pet.modules.utilities import cutoff_func_bump
from pes_net_cuda_failure import raise_if_cuda_context_lost


@wp.kernel(enable_backward=False)
def _wp_adaptive_cutoff_newton(
    row_ptr: wp.array(dtype=wp.int64),        # [N + 1] CSR offsets for sorted centers
    edge_dist: wp.array(dtype=wp.float32),    # [E]
    num_nbr_target: wp.float32,
    max_cutoff: wp.float32,
    inv_max_cutoff: wp.float32,
    cutoff_width: wp.float32,
    out_r: wp.array(dtype=wp.float32),        # [N]
    out_dn: wp.array(dtype=wp.float32),       # [N]
):
    i = wp.tid()
    start = wp.int32(row_ptr[i])
    end = wp.int32(row_ptr[i + 1])

    r_lo = wp.float32(0.0)
    r_hi = max_cutoff
    r = wp.float32(0.5) * r_hi
    inv_w = wp.float32(1.0) / cutoff_width
    pi = wp.float32(3.14159265358979323846)
    half_pi_inv_w = wp.float32(0.5) * pi * inv_w

    for _ in range(10):
        n_acc = wp.float32(0.0)
        dn_acc = wp.float32(0.0)
        r_minus_w = r - cutoff_width
        for e in range(start, end):
            d = edge_dist[e]
            scaled = (d - r_minus_w) * inv_w
            if scaled <= 0.0:
                n_acc += 1.0
            elif scaled < 1.0:
                safe = wp.clamp(scaled, 1.0e-6, 1.0 - 1.0e-6)
                s = pi * safe
                sin_s = wp.sin(s)
                cos_s = wp.cos(s)
                cot_s = cos_s / sin_s
                th = wp.tanh(cot_s)
                n_acc += 0.5 * (1.0 + th)
                sech_sq = 1.0 - th * th
                dn_acc += half_pi_inv_w * sech_sq / (sin_s * sin_s)
        x = r * inv_max_cutoff
        n_val = n_acc + num_nbr_target * x * x * x
        dn_val = dn_acc + 3.0 * num_nbr_target * x * x * inv_max_cutoff
        f_val = n_val - num_nbr_target
        if f_val <= 0.0:
            r_lo = r
        else:
            r_hi = r
        dn_safe = wp.max(dn_val, 1.0e-6)
        r_newt = r - f_val / dn_safe
        if r_newt >= r_lo and r_newt <= r_hi:
            r = r_newt
        else:
            r = 0.5 * (r_lo + r_hi)

    # Final dn_root evaluation at converged r
    dn_acc = wp.float32(0.0)
    r_minus_w = r - cutoff_width
    for e in range(start, end):
        d = edge_dist[e]
        scaled = (d - r_minus_w) * inv_w
        if scaled > 0.0 and scaled < 1.0:
            safe = wp.clamp(scaled, 1.0e-6, 1.0 - 1.0e-6)
            s = pi * safe
            sin_s = wp.sin(s)
            cot_s = wp.cos(s) / sin_s
            th = wp.tanh(cot_s)
            sech_sq = 1.0 - th * th
            dn_acc += half_pi_inv_w * sech_sq / (sin_s * sin_s)
    x = r * inv_max_cutoff
    out_r[i] = r
    out_dn[i] = dn_acc + 3.0 * num_nbr_target * x * x * inv_max_cutoff


def _ordered_neighbor_count(radii, distances, centers, counts, width, inv_max, target):
    # CSR row lengths already include isolated atoms. Keep metatrain's exact
    # bump function and derivative, without unordered FP32 atomic additions.
    per_edge = cutoff_func_bump(distances, radii[centers], width)
    return torch.segment_reduce(per_edge, "sum", lengths=counts, unsafe=True) + target * (radii * inv_max).pow(3)


def _ordered_images(centers, neighbors, shifts, size, *, single_image=False):
    # The GPU cell list fills slots concurrently. Preserve every image and
    # order by (center, neighbor, a, b, c) without packing unbounded shifts.
    if single_image:
        order = (centers * size + neighbors).argsort()
        return centers[order], neighbors[order], shifts[order]
    order = shifts[:, 2].argsort(stable=True)
    for key in (shifts[:, 1], shifts[:, 0], centers * size + neighbors):
        order = order[key[order].argsort(stable=True)]
    return centers[order], neighbors[order], shifts[order]


def warp_adaptive_cutoffs_solver(
    centers: torch.Tensor,
    edge_distances: torch.Tensor,
    num_neighbors_adaptive: float,
    num_nodes: int,
    max_cutoff: float,
    cutoff_width: float,
) -> torch.Tensor:
    """Fuse the cutoff root solve and attach its implicit derivative."""
    from pes_net_cuda_failure import require_warp_cuda
    require_warp_cuda(centers.device, wp)
    # Row-major neighbor tables supply centers in CSR order.
    counts = torch.zeros(num_nodes, dtype=torch.int64, device=centers.device)
    counts.scatter_add_(0, centers, torch.ones_like(centers, dtype=torch.int64))
    row_ptr = torch.zeros(num_nodes + 1, dtype=torch.int64, device=centers.device)
    torch.cumsum(counts, dim=0, out=row_ptr[1:])

    ed_d = edge_distances.detach().contiguous()
    out_r = torch.empty(num_nodes, dtype=torch.float32, device=centers.device)
    out_dn = torch.empty(num_nodes, dtype=torch.float32, device=centers.device)
    wp_st = wp.stream_from_torch(torch.cuda.current_stream(centers.device))
    with wp.ScopedStream(wp_st, sync_enter=False, sync_exit=False):
        wp.launch(
            _wp_adaptive_cutoff_newton,
            dim=num_nodes,
            device=str(centers.device),
            inputs=[
                wp.from_torch(row_ptr, dtype=wp.int64, requires_grad=False, return_ctype=True),
                wp.from_torch(ed_d, dtype=wp.float32, requires_grad=False, return_ctype=True),
                float(num_neighbors_adaptive),
                float(max_cutoff),
                1.0 / float(max_cutoff),
                float(cutoff_width),
                wp.from_torch(out_r, dtype=wp.float32, requires_grad=False, return_ctype=True),
                wp.from_torch(out_dn, dtype=wp.float32, requires_grad=False, return_ctype=True),
            ],
        )
    # Attach the implicit derivative of the converged cutoff to positions.
    n_residual = _ordered_neighbor_count(
        out_r, edge_distances, centers, counts, cutoff_width,
        1.0 / float(max_cutoff), float(num_neighbors_adaptive),
    ) - float(num_neighbors_adaptive)
    return (out_r - n_residual / out_dn.clamp_min(1e-6)).clamp(float(max_cutoff) / 16.0, float(max_cutoff))


def _zero_sync_cartesian_forward(
    self,
    input_node_embeddings: torch.Tensor,
    input_messages: torch.Tensor,
    element_indices_neighbors: torch.Tensor,
    edge_vectors: torch.Tensor,
    padding_mask: torch.Tensor,
    edge_distances: torch.Tensor,
    cutoff_factors: torch.Tensor,
    use_manual_attention: bool,
):
    """CartesianTransformer forward with the padded cutoff mask on the device."""
    node_embeddings = input_node_embeddings
    edge_embeddings = torch.cat([edge_vectors, edge_distances[:, :, None]], dim=2).to(edge_vectors.dtype)
    edge_embeddings = self.edge_embedder(edge_embeddings)
    if not self.is_first:
        neighbor_elements_embeddings = self.neighbor_embedder(element_indices_neighbors)
        edge_tokens = torch.cat([edge_embeddings, neighbor_elements_embeddings, input_messages], dim=2)
    else:
        edge_tokens = torch.cat([edge_embeddings, input_messages], dim=2)
    edge_tokens = self.compress(edge_tokens)

    padding_mask_with_central_token = torch.ones(padding_mask.shape[0], dtype=torch.bool, device=padding_mask.device)
    total_padding_mask = torch.cat([padding_mask_with_central_token[:, None], padding_mask], dim=1)
    cutoff_subfactors = torch.ones(padding_mask.shape[0], dtype=cutoff_factors.dtype, device=padding_mask.device)
    cutoff_factors = torch.cat([cutoff_subfactors[:, None], cutoff_factors], dim=1)
    cutoff_factors = cutoff_factors * total_padding_mask.to(cutoff_factors.dtype)
    cutoff_factors = cutoff_factors[:, None, :].expand(-1, cutoff_factors.shape[1], -1)

    initial_num_tokens = edge_vectors.shape[1]
    max_num_tokens = input_messages.shape[1]
    output_node_embeddings, output_edge_embeddings = self.trans(
        node_embeddings[:, None, :],
        edge_tokens[:, :max_num_tokens, :],
        cutoff_factors=cutoff_factors[:, : (max_num_tokens + 1), : (max_num_tokens + 1)],
        use_manual_attention=use_manual_attention,
    )
    if max_num_tokens < initial_num_tokens:
        padding = torch.zeros(
            output_edge_embeddings.shape[0],
            initial_num_tokens - max_num_tokens,
            output_edge_embeddings.shape[2],
            device=output_edge_embeddings.device,
            dtype=output_edge_embeddings.dtype,
        )
        output_edge_embeddings = torch.cat([output_edge_embeddings, padding], dim=1)
    return output_node_embeddings.squeeze(1), output_edge_embeddings


_GRADIENT_INPUTS = ("edge_vectors", "edge_distances", "cutoff_factors")
_EDGE_INPUTS = (*_GRADIENT_INPUTS, "padding_mask", "element_indices_neighbors")
_FEATURE_INPUTS = (*_EDGE_INPUTS, "reverse_neighbor_index", "element_indices_nodes")
_NEIGHBOR_BUCKET = 8
_MIB = 1024**2


def _with_bindings(function, **bindings):
    """Bind this backend without changing TorchScript imports."""
    return FunctionType(function.__code__, {**function.__globals__, **bindings},
                        function.__name__, function.__defaults__, function.__closure__)


def _build_backend(scripted, energy_key):
    from metatrain.pet.modules.backend import PETBackend
    from metatrain.pet.modules.structures import compute_batch_tensors

    parameters = (
        "cutoff", "cutoff_function", "cutoff_width", "num_neighbors_adaptive",
        "adaptive_cutoff_method", "d_pet", "d_node", "d_head", "d_feedforward",
        "num_heads", "num_gnn_layers", "num_attention_layers", "normalization",
        "activation", "attention_temperature", "transformer_type", "featurizer_type",
    )
    if scripted.system_conditioning is not None or scripted.nl_is_strict:
        raise ValueError("Fast PET expects the unconditioned short-range XS backend")
    hypers = {name: getattr(scripted, name) for name in parameters}
    hypers.update(long_range={"enable": False}, system_conditioning=False)
    species = [index for index, label in enumerate(scripted.species_to_species_index.cpu().tolist())
               if label >= 0]
    backend = PETBackend(hypers, species)
    state = scripted.state_dict()
    prefix = f"node_last_layers.{energy_key}.0."
    outputs = {key.removeprefix(prefix).removesuffix(".weight"): [value.shape[0]]
               for key, value in state.items() if key.startswith(prefix) and key.endswith(".weight")}
    if not outputs:
        raise ValueError("Missing conservative PET energy head")
    backend.add_output(energy_key, outputs)
    # Assign the resident TorchScript tensors. No second GPU weight copy is made.
    backend.load_state_dict({key: state[key] for key in backend.state_dict()}, strict=True, assign=True)
    backend.eval().requires_grad_(False)
    preprocess = _with_bindings(compute_batch_tensors,
                                get_adaptive_cutoffs_solver=warp_adaptive_cutoffs_solver)
    backend.preprocess = MethodType(_with_bindings(PETBackend.preprocess,
                                    compute_batch_tensors=preprocess), backend)
    for layer in backend.gnn_layers:
        layer.forward = MethodType(_zero_sync_cartesian_forward, layer)
    return backend


def _pad_features(batch, width):
    """Pad the NEF grid and rebase real reverse-edge indices to its new stride."""
    features = {name: batch[name] for name in _FEATURE_INPUTS}
    original = features["padding_mask"].shape[1]
    extra = width - original
    if extra == 0:
        return features
    if original == 0:
        raise ValueError("Cannot bucket an empty PET edge grid")
    for name in _EDGE_INPUTS:
        value = features[name]
        empty_shape = (value.shape[0], extra, *value.shape[2:])
        features[name] = torch.cat((value, value.new_zeros(empty_shape)), dim=1)
    reverse_index = features["reverse_neighbor_index"]
    rebased = (reverse_index // original) * width + reverse_index % original
    rebased = torch.cat((rebased, rebased.new_zeros((rebased.shape[0], extra))), dim=1)
    mask = features["padding_mask"]
    # Keep distinct dummy slots, as in the upstream preprocessing.
    dummy = (~mask).reshape(-1).to(torch.int64).cumsum(0).reshape_as(rebased) - 1
    features["reverse_neighbor_index"] = torch.where(mask, rebased, dummy)
    return features


class _Graph:
    def __init__(self, key, graph, tensors, cell, systems, energy, derivatives):
        self.key, self.graph, self.tensors = key, graph, tensors
        self.cell, self.systems = cell, systems
        self.energy, self.derivatives = energy, derivatives

    def evaluate(self, features, cell, systems, positions):
        with torch.no_grad():
            for name, dest in self.tensors.items():
                dest.copy_(features[name], non_blocking=True)
            self.cell.copy_(cell, non_blocking=True)
            self.systems.copy_(systems, non_blocking=True)
        self.graph.replay()
        outputs, derivatives = [], []
        for name, derivative in zip(_GRADIENT_INPUTS, self.derivatives, strict=True):
            actual = features[name]
            if derivative is not None and actual.requires_grad:
                outputs.append(actual)
                derivatives.append(derivative)
        gradient, = torch.autograd.grad(outputs, positions, grad_outputs=derivatives)
        return self.energy, gradient


class FastPet:
    """The resident model owns one captured CUDA graph pool."""

    def __init__(self, calculator, *, memory_budget=None):
        selected = getattr(getattr(calculator, '_base_calculator', None), '_device', None)
        if selected is not None and str(selected).startswith('cuda'):
            from pes_net_cuda_failure import require_warp_cuda
            require_warp_cuda(selected, wp)
        from metatensor.torch import load_buffer
        from metatrain.composition import CompositionModel

        base = calculator._base_calculator
        self.model = base._model.module.model
        self.device, self.dtype = base._device, base._dtype
        self.energy_key = base._energy_key
        if self.dtype != torch.float32 or self.model.long_range:
            raise ValueError("Fast PET expects the packaged full-precision XS model")
        self.neighbor_cutoff = float(self.model.requested_neighbor_lists()[0].cutoff)
        scale = load_buffer(self.model.scaler.energy_scaler_buffer.cpu()).block().values
        if scale.numel() != 1 or scale.dtype != torch.float64:
            raise ValueError("Fast PET requires the stored float64 energy scale")
        self.scale = float(scale.item())
        if not math.isfinite(self.scale) or self.scale <= 0:
            raise ValueError("Invalid stored PET energy scale")
        self.composition = tuple(module for module in self.model.additive_models
                                 if self.energy_key in module.outputs)
        if any(type(module) is not CompositionModel
               and getattr(module, "original_name", None) != "CompositionModel" for module in self.composition):
            raise ValueError("PET contains a geometry-dependent additive energy")
        self.backend = _build_backend(self.model.backend, self.energy_key)
        self.memory_budget = memory_budget
        self.graph = None
        self.graph_idle = False
        self.failed_capture = None
        self.graph_captures = 0
        self.layout_consumers = 0
        self.capture_stream = None
        self.capture_footprint = None

    def composition_energy(self, atoms):
        from metatomic.torch import ModelOutput, System
        from metatomic_ase._calculator import _ase_to_torch_data

        system = System(*_ase_to_torch_data(atoms=atoms, dtype=self.dtype, device=self.device))
        outputs = {self.energy_key: ModelOutput(unit="eV", sample_kind="atom")}
        # Upstream system-mode composition uses a float32 indexed addition.
        # Reduce the model's atomic terms in float64 before caching the offset.
        offset = 0.
        with torch.no_grad():
            for model in self.composition:
                values = model([system], outputs, None)[self.energy_key].block().values
                if values.shape != (len(atoms), 1):
                    raise ValueError("PET composition did not return one energy for each atom")
                subtotal = float(values.sum(dtype=torch.float64).item())
                if not math.isfinite(subtotal):
                    raise ValueError("PET composition returned non-finite atomic energy")
                offset += subtotal
        return offset

    def atomic_energies(self, features, cell, systems):
        nodes, edges = self.backend.calculate_features(features)
        atomic, _, _ = self.backend.predict(nodes, edges, features, cell, systems, [self.energy_key])
        return atomic[self.energy_key]

    def energy(self, features, cell, systems):
        return sum(block.sum(dtype=torch.float64) for block in self.atomic_energies(features, cell, systems))

    def evaluate_many(self, geometries, coordinates, gradient):
        """Join independent neighbor tables before a single PET forward and backward."""
        self.release_graph_under_pressure()
        sizes = [geometry.size for geometry in geometries]
        centers, neighbors, shifts = [], [], []
        positions, cells, species, systems = [], [], [], []
        offset = 0
        for index, (geometry, cartesian) in enumerate(zip(geometries, coordinates, strict=True)):
            xyz = torch.as_tensor(cartesian, dtype=self.dtype, device=self.device)
            local_centers, local_neighbors, local_shifts = geometry._neighbors(xyz)
            if not local_centers.numel():
                raise ValueError("PET GPU neighbor table has no edges for a batch row")
            centers.append(local_centers + offset)
            neighbors.append(local_neighbors + offset)
            shifts.append(local_shifts)
            positions.append(xyz)
            species.append(geometry.species)
            cells.append(geometry.cell)
            systems.append(geometry.systems + index)
            offset += geometry.size

        with torch.set_grad_enabled(gradient):
            xyz = torch.cat(positions).requires_grad_(gradient)
            cells, systems = torch.cat(cells), torch.cat(systems)
            batch = self.backend.preprocess(xyz, torch.cat(centers), torch.cat(neighbors), torch.cat(species),
                                            cells, torch.cat(shifts), systems, self.model.cutoff_width_adaptive)
            if not batch["padding_mask"].shape[1]:
                raise ValueError("PET adaptive cutoff has no active edges")
            features = {name: batch[name] for name in _FEATURE_INPUTS}
            blocks = self.atomic_energies(features, cells, systems)
            if not blocks or any(block.shape != (offset, 1) for block in blocks):
                raise ValueError("PET did not return a scalar energy for each batch atom")
            # Atomic samples are contiguous in system order. Segment reduction
            # avoids mixing systems or depending on the vendor's FP32 indexed sum.
            lengths = torch.as_tensor(sizes, dtype=torch.int64, device=self.device)
            energy = sum(torch.segment_reduce(block[:, 0].to(torch.float64), "sum", lengths=lengths, unsafe=True)
                         for block in blocks)
            if gradient:
                derivatives, = torch.autograd.grad(energy.sum(), xyz)
                packed = torch.cat((energy, derivatives.reshape(-1))).detach().cpu().numpy()
                derivatives = packed[len(sizes):].reshape(-1, 3) * self.scale
                chunks = np.split(derivatives, np.cumsum(sizes)[:-1])
            else:
                packed = energy.detach().cpu().numpy()
                chunks = [None] * len(sizes)

        energies = [float(value) * self.scale + geometry.offset
                    for value, geometry in zip(packed[:len(sizes)], geometries, strict=True)]
        if not np.isfinite(energies).all() or gradient and not np.isfinite(derivatives).all():
            raise FloatingPointError("Non-finite Fast PET batch result")
        return list(zip(energies, chunks, strict=True))

    def _differentiate_edges(self, features, cell, systems):
        energy = self.energy(features, cell, systems)
        derivatives = torch.autograd.grad(energy, tuple(features[name] for name in _GRADIENT_INPUTS),
                                          allow_unused=True)
        return energy, derivatives

    def acquire_layout(self):
        # Creation, use and retirement run on the broker's evaluation lane.
        self.layout_consumers += 1

    def release_layout(self):
        self.layout_consumers -= 1
        if self.layout_consumers == 0:
            if self.graph is not None:
                from pes_net_accelerator_periodic import can_retain_cuda_graph

                _, memory = self._graph_memory()
                if memory is not None and can_retain_cuda_graph(memory):
                    self.graph_idle = True
                    return
            self._drop_graph_for_memory()

    def release_graph(self):
        self.graph_idle = False
        if self.graph is not None:
            graph, self.graph = self.graph, None
            graph.graph.reset()

    def recover(self, error):
        self.release_graph()
        if isinstance(error, torch.OutOfMemoryError):
            torch.cuda.empty_cache()

    def _graph_memory(self):
        if self.device.type != "cuda" or self.memory_budget is None:
            return None, None
        sample = self.memory_budget.sample()
        if sample.device.backend != "cuda" or not sample.cuda_total or sample.telemetry_error:
            return None, sample
        ordinal = self.device.index if self.device.index is not None else torch.cuda.current_device()
        if sample.device.ordinal != ordinal or (sys.platform == "win32" and sample.wddm is None):
            return None, sample
        return sample.headroom(sample.cuda_total // 10), sample

    @staticmethod
    def _replay_bytes(slots):
        return 32 * _MIB + slots * 128

    def _capture_bytes(self, slots, key=None):
        # The A27 8192-slot PET graph added about 608 MiB of allocator reserve.
        # Scale conservatively with the actual padded layout, independently of
        # the nominal card class. Reuse a measured reserve for the same shape.
        projected = 128 * _MIB + slots * (96 * 1024)
        if self.capture_footprint is not None and self.capture_footprint[0] == key:
            projected = max(projected, (3 * self.capture_footprint[1]) // 2)
        return projected

    def _drop_graph_for_memory(self):
        self.release_graph()
        torch.cuda.empty_cache()

    def release_graph_under_pressure(self):
        if self.graph is not None:
            headroom, sample = self._graph_memory()
            slots = self.graph.tensors["padding_mask"].numel()
            if not self._graph_has_room(headroom, sample, slots):
                self._drop_graph_for_memory()

    def _graph_has_room(self, headroom, sample, slots):
        if headroom is None or headroom < self._replay_bytes(slots):
            return False
        if self.graph_idle:
            from pes_net_accelerator_periodic import can_retain_cuda_graph

            return can_retain_cuda_graph(sample)
        return True

    def _capture(self, key, features, cell, systems):
        caller = torch.cuda.current_stream(self.device)
        if self.capture_stream is None:
            # Keep one cuBLAS stream workspace for the resident model. A new
            # stream on each recapture leaves another allocator workspace.
            self.capture_stream = torch.cuda.Stream(device=self.device)
        capture_stream = self.capture_stream
        static = {name: value.detach().clone() for name, value in features.items()}
        for name in _GRADIENT_INPUTS:
            static[name].requires_grad_(True)
        cell, systems = cell.clone(), systems.clone()
        capture_stream.wait_stream(caller)
        graph = torch.cuda.CUDAGraph()
        try:
            with torch.cuda.stream(capture_stream):
                for _ in range(3):
                    self._differentiate_edges(static, cell, systems)
                capture_stream.synchronize()
                graph.capture_begin(capture_error_mode="thread_local")
                try:
                    energy, derivatives = self._differentiate_edges(static, cell, systems)
                finally:
                    graph.capture_end()
            caller.wait_stream(capture_stream)
        except RuntimeError as error:
            raise_if_cuda_context_lost(error)
            graph.reset()
            raise
        return _Graph(key, graph, static, cell, systems, energy, derivatives)

    def _graph_gradient(self, batch, cell, systems, positions, bucket):
        slots = batch["padding_mask"].shape[0] * bucket
        headroom, sample = self._graph_memory()
        if self.graph is not None and not self._graph_has_room(headroom, sample, slots):
            self._drop_graph_for_memory()
            return None
        if self.graph is None and (headroom is None or headroom < self._capture_bytes(slots)):
            return None
        try:
            graph_features = _pad_features(batch, bucket)
        except torch.OutOfMemoryError:
            graph_features = None
        if graph_features is None:
            self._drop_graph_for_memory()
            return None
        tensors = (*graph_features.values(), cell, systems)
        layout = tuple((tuple(value.shape), value.dtype, value.device) for value in tensors)
        key = layout, torch.get_float32_matmul_precision(), torch.backends.cuda.matmul.allow_tf32
        if self.graph is not None and self.graph.key != key:
            self._drop_graph_for_memory()
            headroom, sample = self._graph_memory()
        if self.graph is None:
            if self.failed_capture == key or headroom is None or headroom < self._capture_bytes(slots, key):
                return None
            try:
                self.graph = self._capture(key, graph_features, cell, systems)
            except torch.OutOfMemoryError:
                self.graph = None
            except RuntimeError as error:
                raise_if_cuda_context_lost(error)
                self.failed_capture = key
                return None
            if self.graph is None:
                # A future call can try again when the actual allocator allows it.
                del graph_features, tensors
                torch.cuda.empty_cache()
                return None
            self.graph_captures += 1
            headroom = self._record_capture_footprint(key, sample)
            if headroom is None or headroom < self._replay_bytes(slots):
                self._drop_graph_for_memory()
                return None
        try:
            value = self.graph.evaluate(graph_features, cell, systems, positions)
            self.graph_idle = False
            return value
        except torch.OutOfMemoryError:
            pass
        except RuntimeError as error:
            raise_if_cuda_context_lost(error)
            self.release_graph()
            self.failed_capture = key
            return None
        del graph_features, tensors
        self._drop_graph_for_memory()
        return None

    def _record_capture_footprint(self, key, baseline):
        headroom, after = self._graph_memory()
        if after is not None and after.torch_reserved is not None and baseline.torch_reserved is not None:
            reserved_growth = max(0, after.torch_reserved - baseline.torch_reserved)
            if self.capture_footprint is not None and self.capture_footprint[0] == key:
                reserved_growth = max(reserved_growth, self.capture_footprint[1])
            self.capture_footprint = key, reserved_growth
        return headroom

    def evaluate_gradient(self, batch, cell, systems, positions, bucket):
        if bucket is not None:
            graph_result = self._graph_gradient(batch, cell, systems, positions, bucket)
            if graph_result is not None:
                energy, gradient = graph_result
                return energy, gradient, "cuda-graph"
        features = {name: batch[name] for name in _FEATURE_INPUTS}
        energy = self.energy(features, cell, systems)
        gradient, = torch.autograd.grad(energy, positions)
        return energy, gradient, "eager"


class FastPetGeometry:
    """A per-structure view of the common model and its GPU neighbor table."""

    def __init__(self, evaluator, atoms):
        self.evaluator = evaluator
        self.periodic = bool(atoms.pbc.all())
        self.size = len(atoms)
        if self.periodic:
            self.cell_vectors = atoms.cell.array.copy()
        else:
            self.cell_vectors = np.zeros((3, 3))
        device = evaluator.device
        self.species = torch.as_tensor(atoms.numbers, dtype=torch.int32, device=device)
        self.systems = torch.zeros(self.size, dtype=torch.int64, device=device)
        self.cell = torch.tensor(self.cell_vectors, dtype=evaluator.dtype, device=device).unsqueeze(0)
        self.offset = evaluator.composition_energy(atoms)
        self.state = None
        if self.periodic:
            from nvalchemiops.torch.neighbors import neighbor_list, prepare_neighbor_list

            self.neighbor_list = neighbor_list
            self.prepare_neighbor_list = prepare_neighbor_list
            self.pbc = torch.ones((1, 3), dtype=torch.bool, device=device)
            # If every lattice-plane spacing exceeds the cutoff diameter,
            # no two images of one atom can occur in a single neighbor row.
            spacing = 1. / np.linalg.norm(np.linalg.inv(self.cell_vectors), axis=0)
            self.single_image = spacing.min() > 2 * evaluator.neighbor_cutoff + 1.e-3
            density = self.size / abs(float(np.linalg.det(self.cell_vectors)))
            expected = density * (4 * math.pi / 3) * evaluator.neighbor_cutoff**3
            self.capacity = max(64, int(expected * 1.3) + 32)
        else:
            self.self_mask = torch.eye(self.size, dtype=torch.bool, device=device)
        self.evaluator.acquire_layout()

    def close(self):
        evaluator, self.evaluator = self.evaluator, None
        if evaluator is not None:
            self.state = self.species = self.systems = self.cell = self.pbc = self.self_mask = None
            evaluator.release_layout()

    def _neighbors(self, positions):
        detached = positions.detach().contiguous()
        cutoff = self.evaluator.neighbor_cutoff
        if not self.periodic:
            distances = torch.cdist(detached, detached, compute_mode="donot_use_mm_for_euclid_dist")
            centers, neighbors = ((distances <= cutoff) & ~self.self_mask).nonzero(as_tuple=True)
            shifts = torch.zeros((len(centers), 3), dtype=torch.int32, device=positions.device)
            return centers, neighbors, shifts
        while True:
            if self.state is None:
                self.state = self.prepare_neighbor_list(detached, cutoff, cell=self.cell, pbc=self.pbc,
                                                        max_neighbors=self.capacity, fixed_cell=True,
                                                        fill_value=self.size, method="naive", wrap_positions=True)
            neighbors, counts, shifts = self.neighbor_list(detached, state=self.state)
            required = int(counts.amax().item())
            if required <= self.capacity:
                break
            self.capacity = max(self.capacity + 32, int(required * 1.25) + 16)
            self.state = None
        centers, slots = ((neighbors >= 0) & (neighbors < self.size)).nonzero(as_tuple=True)
        return _ordered_images(centers, neighbors[centers, slots].long(), shifts[centers, slots].int(),
                               self.size, single_image=self.single_image)

    def evaluate(self, cartesian, gradient, use_graph=True):
        # The prepared neighbor table returns image shifts for these coordinates.
        core = self.evaluator
        with torch.set_grad_enabled(gradient):
            positions = torch.tensor(cartesian, dtype=core.dtype, device=core.device, requires_grad=gradient)
            centers, neighbors, shifts = self._neighbors(positions)
            if centers.numel() == 0:
                raise ValueError("PET GPU neighbor table has no edges")
            batch = core.backend.preprocess(positions, centers, neighbors, self.species, self.cell, shifts,
                                            self.systems, core.model.cutoff_width_adaptive)
            width = batch["padding_mask"].shape[1]
            if width == 0:
                raise ValueError("PET adaptive cutoff has no active edges")
            bucket = ((width + _NEIGHBOR_BUCKET - 1) // _NEIGHBOR_BUCKET) * _NEIGHBOR_BUCKET
            # Pure energies never build a force graph.
            previous_captures = core.graph_captures
            if gradient:
                energy, derivative, mode = core.evaluate_gradient(batch, self.cell, self.systems,
                                                                   positions, bucket if use_graph else None)
                packed = torch.cat((energy.reshape(1), derivative.reshape(-1))).detach().cpu().numpy()
                energy = float(packed[0]) * core.scale + self.offset
                derivative = packed[1:].astype(np.float64).reshape(-1, 3) * core.scale
            else:
                core.release_graph_under_pressure()
                features = {name: batch[name] for name in _FEATURE_INPUTS}
                energy = float(core.energy(features, self.cell, self.systems).item()) * core.scale + self.offset
                derivative, mode = None, "eager"
        if not math.isfinite(energy) or derivative is not None and not np.isfinite(derivative).all():
            if mode == "cuda-graph":
                core._drop_graph_for_memory()
                return self.evaluate(cartesian, gradient, use_graph=False)
            raise FloatingPointError("Non-finite Fast PET result")
        return energy, derivative, {
            "petEvaluationMode": f"fast-pet-{mode}",
            "energyGradientMode": mode,
            "petNeighborEdges": int(batch["centers"].numel()),
            "petGraphBucketWidth": bucket if mode == "cuda-graph" else None,
            "petGraphReused": mode == "cuda-graph" and previous_captures == core.graph_captures,
        }
