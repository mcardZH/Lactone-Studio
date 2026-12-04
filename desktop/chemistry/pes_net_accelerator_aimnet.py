"""Optional CUDA E/G for the bundled AIMNet2 calculators on the broker lane."""

from importlib.metadata import version
from pes_net_cuda_failure import raise_if_cuda_context_lost


_PARTITIONED_WEIGHTS = {
    'aimnet2-rxn': 'ce8bc2a4cc6fcb5ebaa1bc8897fcd75104e5a00fe86e9d5fc6a020d572174894',
    'aimnet2-nse': 'b98b3449b2a3765de6a188edff9344a38cc72df75f9d9bf68f4b898a253c5864',
}


def energy_forces(out):
    return out['energy'].item(), out['forces'].detach().cpu().numpy()


def numeric_context(torch):
    if (torch.is_inference_mode_enabled() or torch.is_autocast_enabled('cuda')
            or torch.are_deterministic_algorithms_enabled() or not torch.is_grad_enabled()):
        return None
    return torch.get_default_dtype(), torch.get_float32_matmul_precision()


class NativeGraph:
    mode = 'aimnet-native-graph'

    def __init__(self, cache, torch):
        self.cache = cache
        self.torch = torch
        self.context = numeric_context(torch)

    def compatible_context(self):
        return self.cache is not None and self.context is not None and numeric_context(self.torch) == self.context

    def retire(self):
        cache, self.cache = self.cache, None
        if cache is not None:
            cache.clear()

    def __call__(self, data):
        if not self.compatible_context():
            return None
        self.cache.used_reference = False
        cuda = self.torch.cuda
        # The stock PyTorch capture context can fail before restoring its
        # stream on capture_end. Preserve the broker lane's stream explicitly.
        with cuda.stream(cuda.current_stream(data['coord'].device)):
            out = self.cache.eval(data, forces=True, validate_species=True)
        if out is None:
            return None
        self.mode = 'eager' if self.cache.used_reference else 'aimnet-native-graph'
        return energy_forces(out)


def native_graph(calc, torch):
    from aimnet.calculators.cuda_graph import CUDAGraphCache, cache as vendor_cache

    describe_failure = getattr(vendor_cache, '_failure', None)
    if not callable(describe_failure):
        return None

    def checked_failure(error):
        raise_if_cuda_context_lost(error)
        return describe_failure(error)

    class SessionCache(CUDAGraphCache):
        used_reference = False

        def eval(self, *args, **kwargs):
            # The pinned vendor cache normally turns caught failures into
            # strings. Check the live exception before it can attempt eager.
            previous = vendor_cache._failure
            vendor_cache._failure = checked_failure
            try:
                return super().eval(*args, **kwargs)
            finally:
                vendor_cache._failure = previous

        def _regular_answer(self):
            # The stock cache can return a valid eager reference on rejection.
            self.used_reference = True
            return super()._regular_answer()

    cache = SessionCache.create(calc, cuda_graph=True, cache_size=1)
    return NativeGraph(cache, torch) if cache is not None else None


class PreparedGraph:
    mode = 'aimnet-prepared-graph'

    def __init__(self, calc, torch):
        self.calc = calc
        self.torch = torch
        self.graph = None
        self.layout = None
        self.static = None
        self.output = None
        self.replay_stream = None

    def signature(self, prepared):
        torch = self.torch
        # CPU values control Python branches inside the pinned model. GPU values
        # (including every neighbour/mask entry and the charge/spin fields) are
        # copied each replay. Their layout must match the captured operations.
        return tuple((key, value.device, value.dtype, tuple(value.shape), tuple(value.stride()),
                      value.requires_grad, value.detach().numpy().tobytes() if value.device.type == 'cpu' else None)
                     for key, value in prepared.items() if isinstance(value, torch.Tensor))

    def __call__(self, data):
        torch, calc = self.torch, self.calc
        context = numeric_context(torch)
        if context is None or calc._train or calc._deterministic or calc.inference_kernels:
            self.retire()
            return None
        prepared = calc.model.prepare_input(calc.prepare_input(data))
        signature = self.signature(prepared)
        if len(signature) != len(prepared):
            self.retire()
            return None
        layout = (context, signature)
        if self.graph is not None:
            if layout != self.layout:
                self.retire()
                return None
            return self.replay(prepared)

        reference = energy_forces(calc(data, forces=True))
        self.capture(prepared)
        try:
            accelerated = self.replay(prepared)
            # Check the captured operations against the same eager reference.
            energy, forces = accelerated
            ref_energy, ref_forces = reference
            count = data['coord'].shape[0]
            if (forces.shape != ref_forces.shape or not abs(energy - ref_energy) <= 5e-6 * count
                    or not abs(forces - ref_forces).max() <= 1e-4 + 1e-5 * abs(ref_forces).max() + 1e-7 * count):
                raise ValueError('AIMNet2 prepared graph disagrees with the eager E/G result')
        except BaseException as error:
            raise_if_cuda_context_lost(error)
            self.retire()
            raise
        self.layout = layout
        return accelerated

    def capture(self, prepared):
        torch = self.torch
        device = prepared['coord'].device
        static = {key: value.detach().clone(memory_format=torch.preserve_format).requires_grad_(value.requires_grad)
                  for key, value in prepared.items()}
        stream = vars(self.calc).get('_es_prepared_capture_stream')
        if stream is None:
            # The broker owns this calculator and one serial evaluation lane.
            # Both scalar and batch captures reuse its one cuBLAS workspace.
            stream = self.calc._es_prepared_capture_stream = torch.cuda.Stream(device=device)
        current = torch.cuda.current_stream(device)
        stream.wait_stream(current)
        graph = torch.cuda.CUDAGraph()
        evaluate = self.calc._evaluate_prepared
        try:
            with torch.cuda.device(device), torch.cuda.stream(stream):
                for _ in range(3):
                    evaluate(dict(static), forces=True, model_prepared=True)
                stream.synchronize()
                graph.capture_begin()
                try:
                    output = evaluate(dict(static), forces=True, model_prepared=True)
                finally:
                    # End the capture even when a vendor op fails. The enclosing
                    # stream context always restores the caller's original stream.
                    graph.capture_end()
        except BaseException as error:
            raise_if_cuda_context_lost(error)
            stream.synchronize()
            graph.reset()
            raise
        current.wait_stream(stream)
        self.static, self.output, self.graph = static, output, graph

    def replay(self, prepared):
        return energy_forces(self.replay_outputs(prepared))

    def replay_outputs(self, prepared):
        self.replay_stream = self.torch.cuda.current_stream(prepared['coord'].device)
        with self.torch.no_grad():
            for key, value in prepared.items():
                if value.device.type == 'cuda':
                    self.static[key].copy_(value, non_blocking=True)
        self.graph.replay()
        return self.calc.process_output(dict(self.output))

    def retire(self):
        graph, self.graph = self.graph, None
        stream, self.replay_stream = self.replay_stream, None
        self.static = self.output = self.layout = None
        if graph is not None:
            if stream is not None:
                stream.synchronize()
            graph.reset()
            self.torch.cuda.empty_cache()


class PreparedBatchGraph(PreparedGraph):
    """Keep the physical per-molecule tensor axes through a prepared E/G replay."""

    mode = 'aimnet-prepared-batch-graph'

    def __init__(self, calc, torch):
        super().__init__(calc, torch)
        self.replayed = self.captured = False

    def __call__(self, data):
        import numpy as np

        self.replayed = self.captured = False
        torch, calc = self.torch, self.calc
        context = numeric_context(torch)
        shape = tuple(data['coord'].shape)
        if (context is None or calc._train or calc._deterministic or calc.inference_kernels
                or len(shape) != 3 or shape[0] < 2):
            self.retire()
            return None
        # The pinned calculator chooses its rectangular route below this
        # vendor threshold in the absence of a cell; skip duplicate preparation.
        if data.get('cell') is None and shape[1] <= calc.nb_threshold:
            self.retire()
            return None
        native = calc.prepare_input(data)
        # The rectangular reference builds dense neighbor masks with host-side
        # scalar queries. Only the packed partitioned route can be captured.
        if 'mol_idx' not in native or 'nbmat' not in native:
            self.retire()
            return None
        prepared = calc.model.prepare_input(native)
        signature = self.signature(prepared)
        if len(signature) != len(prepared):
            self.retire()
            return None
        layout = context, shape, signature
        if self.graph is not None:
            if self.layout != layout:
                self.retire()
                return None
            result = self.replay_outputs(prepared)
            self.replayed = True
            return result

        def observations(result):
            energy = result['energy'].detach().reshape(-1).cpu().numpy()
            forces = result['forces'].detach().cpu().numpy()
            if energy.shape != (shape[0],) or forces.shape != shape:
                raise ValueError('AIMNet2 prepared batch did not preserve row and atom dimensions')
            return energy, forces

        energies, forces = observations(calc(data, forces=True))
        self.capture(prepared)
        try:
            values = self.replay_outputs(prepared)
            new_energies, new_forces = observations(values)
            force_limit = 1e-4 + 1e-5 * abs(forces).max(axis=(1, 2)) + 1e-7 * shape[1]
            if (not np.all(abs(new_energies - energies) <= 5e-6 * shape[1])
                    or not np.all(abs(new_forces - forces).max(axis=(1, 2)) <= force_limit)):
                raise ValueError('AIMNet2 prepared batch disagrees with the eager per-row E/G result')
            self.layout = layout
            self.captured = True
            return values
        except BaseException as error:
            raise_if_cuda_context_lost(error)
            self.retire()
            raise


def make_prepared_batch_graph(calc, *, model, weight_sha256, torch):
    if (model in _PARTITIONED_WEIGHTS and version('aimnet') == '0.2.6' and torch.__version__ == '2.10.0+cu128'
            and _PARTITIONED_WEIGHTS.get(model) == weight_sha256):
        return PreparedBatchGraph(calc, torch)
    return None


def make_accelerator(calc, *, model, weight_sha256, torch):
    if version('aimnet') != '0.2.6' or torch.__version__ != '2.10.0+cu128':
        return None
    if model == 'aimnet2':
        return native_graph(calc, torch)
    if _PARTITIONED_WEIGHTS.get(model) == weight_sha256:
        return PreparedGraph(calc, torch)
    return None
