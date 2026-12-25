"""Choose a CUDA E/G batch width using the current model's actual requests."""

from collections import Counter, OrderedDict, deque
from collections.abc import Mapping
from contextlib import nullcontext
from dataclasses import dataclass
import os
from statistics import median
import time

from pes_net_cuda_failure import is_cuda_context_lost, raise_if_cuda_context_lost
from pes_net_dispersion import Cutoffs
from pes_net_protocol import MAX_BATCH_EG

BASE_WIDTHS = (1, 2, 4, 8)
WIDTHS = (*BASE_WIDTHS, 16, MAX_BATCH_EG)
PET, POLAR = 'pet-mad-1.6-xs', 'mace-polar-1-m'
AIMNET_GRAPHS = {'aimnet2', 'aimnet2-nse', 'aimnet2-rxn'}
MACE_MH = {'mace-mh1-omat-pbe', 'mace-mh1-oc20'}
GPU_MODELS = AIMNET_GRAPHS | {'orb-v3-omat'} | MACE_MH
CPU_MODELS = {'aimnet2'}
SAME_REQUEST_MODELS = {'cpu': {'orbmol-v2'}, 'cuda': {PET, POLAR}}
# On the accepted 80-atom replay, the initial captures cost about 0.32 s
# and saved about 22 ms per 24 warm rows. Do not prime short operations.
GRAPH_REUSE_ROWS = 360
GRAPH_OBSERVED_ROWS = 64
BATCH_TIMING_SAMPLES = 2


def remaining_gradient_rows(rows):
    owners = {id(row.scalar_session or row.session): row.scalar_session or row.session for row in rows}
    remaining = 0
    for owner in owners.values():
        estimates = [owner.packet.get(key) for key in ('gradientCeiling', 'gradientWorkHint')]
        estimates = [value for value in estimates if type(value) is int and value > 0]
        if estimates:
            remaining += max(0, min(estimates) - owner.completed_gradients)
    return remaining


def signature(session):
    packet = session.packet
    cell = packet.get('cell')
    solvent = packet.get('solvation')
    medium = None
    if solvent is not None:
        descriptors = solvent.get('descriptors')
        if isinstance(descriptors, Mapping):
            descriptors = tuple(sorted(descriptors.items()))
        elif descriptors is not None:
            descriptors = tuple(descriptors)
        medium = solvent['model'], solvent['solvent'], descriptors
        hash(medium)
    return (packet['model'], packet['weightSha256'], tuple(packet['elements']), packet['threads'],
            packet['charge'], packet['multiplicity'],
            None if cell is None else (tuple(cell['pbc']), tuple(tuple(row) for row in cell['vectors'])),
            Cutoffs.from_request(packet.get('dispersion')), medium, packet.get('netGpuBatchLimit', 'auto'))


class BatchProfile:
    def __init__(self):
        self.ranges = {width: deque(maxlen=5) for width in WIDTHS}
        self.oom_at = {}
        self.unavailable_widths = set()
        self.completed_rows = 0
        self.graph_width = None
        self.graph_warmed = False

    def available_widths(self, ready, free_bytes, limit='auto', *, maximum=MAX_BATCH_EG):
        def fits(width):
            if width in self.unavailable_widths:
                return False
            if free_bytes is None:
                return True
            if free_bytes <= 0 or any(trial <= width and free_bytes <= failed_free
                                      for trial, failed_free in self.oom_at.items()):
                return False
            samples = self.ranges.get(width)
            if samples:
                return max(peak for _, peak in samples) <= free_bytes
            estimates = [peak * width / known for known, history in self.ranges.items()
                         if known < width for _, peak in history]
            if width > BASE_WIDTHS[-1] and not self.ranges[width // 2]:
                return False
            return bool(estimates) and 1.25 * max(estimates) <= free_bytes

        choices = WIDTHS if limit == 'auto' else range(1, min(ready, limit) + 1)
        return [width for width in choices if width <= min(ready, maximum) and (width == 1 or fits(width))]

    def can_probe(self, width, available, future_groups):
        missing = BATCH_TIMING_SAMPLES - len(self.ranges[width])
        # Count full batches already queued. Count each prospective dispatch
        # once, and reserve useful repeats after the timing probes.
        return missing > 0 and (future_groups is None
                                or available // width + future_groups >= missing + BATCH_TIMING_SAMPLES)

    def choose(self, available, free_bytes, limit='auto', *, maximum=MAX_BATCH_EG, future_groups=None):
        allowed = self.available_widths(available, free_bytes, limit, maximum=maximum)
        if limit != 'auto':
            return allowed[-1]
        measured = []
        for width in allowed:
            if len(self.ranges[width]) >= BATCH_TIMING_SAMPLES:
                measured.append(width)
            elif width == 1 or self.can_probe(width, available, future_groups):
                return width

        def throughput_cost(width):
            samples = [seconds / width for seconds, _ in self.ranges[width]]
            typical = median(samples)
            return typical, median(abs(sample - typical) for sample in samples)

        costs = {width: throughput_cost(width) for width in measured}
        fastest, fastest_spread = min(costs.values())
        # Near-ties favor the smaller allocation. Compare the visible repeat
        # spread as well as a small tolerance for clock and queue noise.
        return next(width for width in measured if costs[width][0] - fastest
                    <= max(.03 * fastest, fastest_spread, costs[width][1]))

    def measured(self, width, seconds, peak_bytes):
        self.ranges.setdefault(width, deque(maxlen=5)).append((seconds, peak_bytes))

    def graph_trial(self, rows, free, limit, *, maximum=MAX_BATCH_EG):
        if self.graph_width is not None or self.completed_rows < GRAPH_OBSERVED_ROWS:
            return None
        if remaining_gradient_rows(rows) < GRAPH_REUSE_ROWS:
            return None
        width = self.available_widths(len(rows), free, limit, maximum=maximum)[-1]
        if width > 1:
            self.graph_width = width
            self.ranges.setdefault(width, deque(maxlen=5)).clear()
            return width
        return None


class _PetDifferenceProfile(BatchProfile):
    """Keep +/- Cartesian probes on a repeatable, memory-checked width ramp."""

    def choose(self, available, free_bytes, limit='auto', *, maximum=MAX_BATCH_EG, future_groups=None):
        # A two-row tail is faster on the already resident scalar graph
        # than starting a separate eager two-geometry forward/backward.
        if available <= 2:
            return 1
        allowed = self.available_widths(available, free_bytes, limit, maximum=maximum)
        for width in allowed:
            if len(self.ranges[width]) < BATCH_TIMING_SAMPLES:
                return width
        return allowed[-1]


def _pet_difference_profile(rows, resident):
    """Use only for one session's explicit, paired single-axis displacements."""
    import numpy as np

    owner = rows[0].scalar_session
    if owner is None or len(rows) % 2 or any(row.scalar_session is not owner for row in rows):
        return resident
    local = getattr(owner, '_pet_difference_profile', None)
    if len(rows) == 2 and local is None:
        return resident
    xyz = np.asarray([row.session.positions for row in rows])
    plus, minus = xyz[::2], xyz[1::2]
    if not np.all(np.count_nonzero(plus != minus, axis=(1, 2)) == 1):
        return resident
    # No operation label is sent over this protocol. Require a common
    # midpoint to avoid applying a Hessian policy to a path image batch.
    midpoint = .5 * (plus + minus)
    if not np.allclose(midpoint, midpoint[0], rtol=1e-14, atol=1e-14):
        return resident
    if local is None:
        # Throughput history from the previous molecule/session changes
        # matmul shapes and hence finite-difference columns. Keep all
        # broker-level OOM/unsupported-width exclusions, not its timings.
        local = owner._pet_difference_profile = _PetDifferenceProfile()
        local.oom_at = resident.oom_at
        local.unavailable_widths = resident.unavailable_widths
    return local


def predictions(calc, torch, sessions, device, family, accelerator=None, *, owner=None):
    """Perform one existing model forward for an ordered set of independent geometries."""
    import numpy as np

    first = sessions[0]
    model_name = first.packet['model']
    structures = [row.atoms for row in sessions]
    if model_name == PET:
        from pes_net_pet import PetBatchRow, PetLayout, evaluate_pet_batch

        layout_owner = owner or first
        if layout_owner.pet_layout is None:
            layout_owner.pet_layout = PetLayout(first.atoms)
        return evaluate_pet_batch(calc, [
            PetBatchRow(layout_owner.pet_layout, row.positions, row.packet['charge'], row.packet['multiplicity'])
            for row in sessions])
    details = {}
    if model_name in MACE_MH or model_name == POLAR:
        from pes_net_periodic import predict_mh_batch

        if model_name == POLAR:
            from pes_net_periodic import predict_polar_batch

            values = predict_polar_batch(calc, structures, model_name, torch, details=details)
            return [(energy, gradient, dict(details, electronicStateMode='charge-multiplicity',
                                            charge=row.packet['charge'], multiplicity=row.packet['multiplicity']))
                    for row, (energy, gradient) in zip(sessions, values, strict=True)]
        else:
            values = predict_mh_batch(calc, structures, model_name, torch, details=details)
        return [(energy, gradient, details) for energy, gradient in values]
    if device == 'cuda' and model_name == 'orb-v3-omat':
        from pes_net_accelerator_orb import predict_orb_batch

        try:
            values = predict_orb_batch(calc, structures, model_name, torch, details=details)
        except NotImplementedError as error:
            raise_if_cuda_context_lost(error)
            # Preserve the established same-precision ORB batch route.
        else:
            return [(energy, gradient, details) for energy, gradient in values]
    if family == 'aimnet':
        size = len(sessions)
        coord_arr = np.stack([row.positions for row in sessions])
        coord_dtype = torch.float32 if str(device) == 'mps' else None
        if coord_dtype is not None:
            coord_arr = np.asarray(coord_arr, dtype=np.float32)
        inputs = dict(
            numbers=torch.as_tensor(first.atoms.numbers, device=device).expand(size, -1).contiguous(),
            charge=torch.tensor([row.packet['charge'] for row in sessions], device=device),
            mult=torch.tensor([row.packet['multiplicity'] for row in sessions], device=device),
            coord=torch.as_tensor(coord_arr, dtype=coord_dtype, device=device),
        )
        result = accelerator(inputs) if accelerator is not None else None
        if result is None:
            result = calc(inputs, forces=True)
        forces = result['forces']
    else:
        from orb_models.common.atoms.batch.graph_batch import AtomGraphs
        from pes_net_accelerator_orb import with_orb_neighbor_fallback
        from pes_net_periodic import orb_precision

        precision = orb_precision() if first.packet['model'] == 'orb-v3-omat' else nullcontext()
        with precision:
            # Build each geometry's neighbors with the existing adapter. The
            # native batched graph builder needs Triton, absent on Windows.
            def graphs_for_rows():
                return [calc.adapter.from_ase_atoms(atoms=row.atoms, max_num_neighbors=calc.max_num_neighbors,
                        edge_method=calc.edge_method, half_supercell=calc.half_supercell,
                        device=calc.device) for row in sessions]

            graphs = with_orb_neighbor_fallback(calc, graphs_for_rows)
            if calc.edge_method == 'knn_brute_force':
                details['netNeighborMode'] = calc.edge_method
            batch = AtomGraphs.batch(graphs)
            result = calc.model.predict(batch.to(calc.device))
            model = getattr(calc.model, 'xc_model', calc.model)
            forces = result[model.grad_forces_name]
    energies = result['energy'].detach().cpu().numpy().astype(float).reshape(len(sessions))
    gradients = -forces.detach().cpu().numpy().astype(float).reshape(len(sessions), *first.positions.shape)
    return [(energy, gradient, details) for energy, gradient in zip(energies, gradients, strict=True)]


def out_of_memory(error, torch):
    return isinstance(error, getattr(torch, 'OutOfMemoryError', ())) or (
        isinstance(error, RuntimeError) and 'cuda out of memory' in str(error).lower())


def with_batch_timing(identity, width, seconds, free, peak, memory_limited=False, *, headroom=None, telemetry=None):
    metadata = dict(size=width, seconds=seconds, mode=identity.get('energyGradientMode', 'individual'))
    if free is not None:
        metadata.update(freeBytesBefore=free, peakBytes=peak)
    if headroom is not None:
        metadata['guardedHeadroomBytesBefore'] = headroom
    if telemetry is not None:
        metadata['deviceMemory'] = telemetry
    if memory_limited:
        metadata['memoryLimited'] = True
    return {**identity, 'microbatch': metadata}


def cuda_memory(torch):
    free, _ = torch.cuda.mem_get_info()
    before = torch.cuda.memory_allocated()
    torch.cuda.reset_peak_memory_stats()
    return free, before


@dataclass(frozen=True)
class BatchMemory:
    free: int | None
    available: int | None
    allocated: int
    maximum: int
    can_capture: bool = False
    idle_reserved: int = 0
    telemetry: dict | None = None


class GradientBatches:
    def __init__(self, broker):
        self.broker = broker
        self.profiles = {}
        self.graphs = OrderedDict()
        self.session_keys = {}
        self.graph_consumers = Counter()

    def memory(self):
        if self.broker.device != 'cuda':
            return BatchMemory(None, None, 0, BASE_WIDTHS[-1])
        torch = self.broker.torch
        budget = getattr(self.broker, 'device_budget', None)
        if budget is None:
            free, allocated = cuda_memory(torch)
            total = torch.cuda.mem_get_info()[1]
            available = max(0, free - total // 10)
            return BatchMemory(free, available, allocated, BASE_WIDTHS[-1])
        sample = budget.sample()
        if sample.cuda_total is None or sample.torch_allocated is None:
            return BatchMemory(sample.cuda_free, 0, 0, 1)
        torch.cuda.reset_peak_memory_stats()
        # Leave a share of real device capacity available to WDDM, other
        # consumers and the allocator while estimating prospective growth.
        available = sample.headroom(sample.cuda_total // 10)
        reliable = sample.wddm is not None or os.name != 'nt'
        telemetry = dict(source=sample.source, cudaTotalBytes=sample.cuda_total)
        if sample.wddm is not None:
            local = sample.wddm.local
            telemetry.update(wddmLocalBudgetBytes=local.budget, wddmLocalUsageBytes=local.current_usage,
                             wddmLocalHeadroomBytes=local.headroom, deviceLuid=sample.wddm.luid)
        return BatchMemory(sample.cuda_free, available, sample.torch_allocated,
                           MAX_BATCH_EG if reliable else BASE_WIDTHS[-1], reliable,
                           sample.torch_idle_reserved or 0, telemetry)

    def retire_graph(self, key):
        graph = self.graphs.pop(key, None)
        retire = getattr(graph, 'retire', None)
        if callable(retire):
            retire()
        profile = self.profiles.get(key[0])
        if profile is not None and profile.graph_width == key[1]:
            profile.graph_width = None
            profile.graph_warmed = False

    def retire_idle_graphs(self):
        released = any(graph is not None for graph in self.graphs.values())
        for key in tuple(self.graphs):
            self.retire_graph(key)
        return released

    def retain_sessions(self, key, rows):
        for row in rows:
            owner = row.scalar_session or row.session
            if owner not in self.session_keys:
                self.session_keys[owner] = key
                self.graph_consumers[key] += 1

    def release_session(self, session):
        key = self.session_keys.pop(session, None)
        if key is None:
            return
        self.graph_consumers[key] -= 1
        if self.graph_consumers[key]:
            return
        del self.graph_consumers[key]
        for graph_key in tuple(self.graphs):
            if graph_key[0] == key:
                self.retire_graph(graph_key)
        profile = self.profiles[key]
        profile.graph_width = None
        profile.graph_warmed = False

    def accepts(self, session, *, explicit=False):
        limit = session.packet.get('netGpuBatchLimit', 'auto')
        models = GPU_MODELS if self.broker.device == 'cuda' else CPU_MODELS
        model = session.packet.get('model')
        return (getattr(session, 'mace_recompute', None) is None
                and (model in models or explicit and model in SAME_REQUEST_MODELS.get(self.broker.device, set()))
                and (limit == 'auto' or type(limit) is int and limit in BASE_WIDTHS and limit > 1))

    @staticmethod
    def single(row, broker):
        start = time.perf_counter()
        try:
            session = row.scalar_session or row.session
            if session is not row.session:
                session.positions[:] = row.session.positions
            outcome = broker.evaluate(session, 1, row.check, row.mark_start)
        except Exception as error:
            outcome = error
        return outcome, time.perf_counter() - start

    def context_lost(self, error):
        return is_cuda_context_lost(error, getattr(self.broker, 'device', None))

    def fatal_result(self, results):
        return next((value for value, _ in results if self.context_lost(value)), None)

    def scalar_results(self, rows):
        results = []
        for index, row in enumerate(rows):
            value, seconds = self.single(row, self.broker)
            results.append((value, seconds))
            if self.context_lost(value):
                results.extend([(value, 0.)] * (len(rows) - index - 1))
                break
        return results

    def evaluate(self, rows):
        explicit_owner = rows[0].scalar_session
        if not self.accepts(explicit_owner or rows[0].session, explicit=explicit_owner is not None):
            return self.scalar_results(rows)
        key = signature(rows[0].session)
        profile = self.profiles.setdefault(key, BatchProfile())
        if (self.broker.device == 'cuda' and key[0] == PET and key[-1] == 'auto'
                and explicit_owner is not None and explicit_owner.packet.get('cell') is None):
            profile = _pet_difference_profile(rows, profile)
        if self.broker.device == 'cuda' and key[0] in AIMNET_GRAPHS:
            self.retain_sessions(key, rows)
        if len(rows) == 1:
            warmed = rows[0].session.eg_eager_complete
            result, seconds = self.single(rows[0], self.broker)
            if warmed and not isinstance(result, Exception):
                profile.measured(1, seconds, 0)
            self.count_results(profile, rows, [(result, seconds)])
            return [(result, seconds)]
        # Do not recompute future grouping as this dispatch's tail shrinks.
        queued = len(rows)
        future_groups = max(0, remaining_gradient_rows(rows) - queued) // queued
        if key[-1] == 'auto':
            wider = profile.available_widths(queued, None)[1:]
            if (not any(profile.can_probe(width, queued, future_groups) for width in wider)
                    and profile.choose(queued, None, future_groups=future_groups) == 1):
                results = self.scalar_results(rows)
                self.count_results(profile, rows, results)
                return results
        try:
            calc = self.broker.calculator(*key[:2])
        except Exception as error:
            return [(error, 0.)] * len(rows)
        threads = rows[0].session.packet['threads']
        torch = self.broker.torch
        if type(threads) is not int or threads < 1:
            return self.scalar_results(rows)
        if threads != torch.get_num_threads():
            torch.set_num_threads(threads)
        results = []
        while rows:
            if any(getattr(row.scalar_session or row.session, 'mace_recompute', None) is not None for row in rows):
                results.extend(self.scalar_results(rows))
                break
            try:
                memory = self.memory()
            except (AttributeError, RuntimeError) as error:
                if self.context_lost(error):
                    results.extend([(error, 0.)] * len(rows))
                else:
                    results.extend(self.scalar_results(rows))
                break
            requested = profile.choose(len(rows), float('inf') if memory.free is not None else None, key[-1],
                                       maximum=MAX_BATCH_EG if memory.free is not None else BASE_WIDTHS[-1],
                                       future_groups=future_groups)
            feasible = profile.available_widths(max(len(rows), profile.graph_width or 0), memory.available,
                                               key[-1], maximum=memory.maximum)
            if (memory.available == 0 or profile.graph_width and
                    (not memory.can_capture or profile.graph_width not in feasible)):
                if (self.retire_idle_graphs() or memory.idle_reserved > (memory.available or 0)) and self.broker.device == 'cuda':
                    torch.cuda.empty_cache()
                    memory = self.memory()
            width = None
            if memory.can_capture and memory.available and key[0] in AIMNET_GRAPHS:
                # Capture can retain a private pool in addition to eager
                # staging. Give it its own share of the usable headroom.
                width = profile.graph_trial(rows, memory.available // 2, key[-1], maximum=memory.maximum)
            if width is None:
                width = profile.choose(len(rows), memory.available, key[-1], maximum=memory.maximum,
                                       future_groups=future_groups)
            if not memory.can_capture:
                graph_key = key, profile.graph_width
                if graph_key in self.graphs:
                    self.retire_graph(graph_key)
            group, rows = rows[:width], rows[width:]
            evaluated = self.run(group, calc, profile, memory.free, memory.allocated,
                                 headroom=memory.available, memory_limited=memory.available == 0 or width < requested,
                                 allow_graph=memory.can_capture, telemetry=memory.telemetry)
            self.count_results(profile, group, evaluated)
            results.extend(evaluated)
            failure = self.fatal_result(evaluated)
            if failure is not None:
                results.extend([(failure, 0.)] * len(rows))
                break
        return results

    @staticmethod
    def count_results(profile, rows, evaluated):
        for row, (value, _) in zip(rows, evaluated):
            if not isinstance(value, Exception):
                profile.completed_rows += 1
                owner = row.scalar_session or row.session
                owner.completed_gradients += 1

    def aimnet_accelerator(self, calc, sessions):
        packet = sessions[0].packet
        torch = self.broker.torch
        model = packet['model']
        if self.broker.device != 'cuda' or model not in AIMNET_GRAPHS or torch.__version__ != '2.10.0+cu128':
            return None
        from pes_net_accelerator_aimnet import make_prepared_batch_graph, native_graph, numeric_context

        key = signature(sessions[0]), len(sessions)
        if self.profiles[key[0]].graph_width != key[1]:
            return None
        if key not in self.graphs:
            from importlib.metadata import version

            graph = None
            try:
                if model != 'aimnet2':
                    graph = make_prepared_batch_graph(calc, model=model, weight_sha256=packet['weightSha256'], torch=torch)
                elif version('aimnet') == '0.2.6':
                    graph = native_graph(calc, torch)
            except Exception as error:
                raise_if_cuda_context_lost(error)
                if out_of_memory(error, torch):
                    raise
            self.graphs[key] = graph
        self.graphs.move_to_end(key)
        while len(self.graphs) > len(WIDTHS):
            self.retire_graph(next(iter(self.graphs)))
        graph = self.graphs[key]
        if graph is None:
            return None

        def evaluate(inputs):
            evaluate.replayed = evaluate.captured = False
            try:
                if model != 'aimnet2':
                    value = graph(inputs)
                    evaluate.replayed = graph.replayed
                    evaluate.captured = graph.captured
                    return value
                if graph.context is None or numeric_context(torch) != graph.context:
                    return None
                graph.cache.used_reference = False
                with torch.cuda.stream(torch.cuda.current_stream(inputs['coord'].device)):
                    value = graph.cache.eval(inputs, forces=True, validate_species=True)
                evaluate.replayed = value is not None and not graph.cache.used_reference
                return value
            except Exception as error:
                raise_if_cuda_context_lost(error)
                self.retire_graph(key)
                self.graphs[key] = None
                if out_of_memory(error, torch):
                    raise
                return None  # Keep the same batch and weights using eager forward.

        evaluate.mode = graph.mode
        return evaluate

    def run(self, group, calc, profile, free, allocated, *, headroom=None, memory_limited=False, allow_graph=True,
            telemetry=None):
        width = len(group)
        actual_width = width
        torch = self.broker.torch
        start = time.perf_counter()
        if width == 1:
            outcomes = [self.single(group[0], self.broker)[0]]
        else:
            retry_smaller = False
            try:
                if not allow_graph and profile.graph_width == width:
                    profile.graph_width = None
                outcomes, actual_width = self.broker.predict_gradients(calc, group)
            except Exception as error:
                if self.context_lost(error):
                    return [(error, 0.)] * width
                if free is not None and out_of_memory(error, torch):
                    profile.oom_at[width] = headroom if headroom is not None else free
                    retry_smaller = True
                elif isinstance(error, NotImplementedError):
                    profile.unavailable_widths.add(width)
                    return self.scalar_results(group)
                else:
                    return [(error, (time.perf_counter() - start) / width)] * width
            if retry_smaller:
                self.retire_idle_graphs()
                torch.cuda.empty_cache()
                half = width // 2
                results = []
                offset = 0
                while offset < width:
                    ready = min(half, width - offset)
                    if getattr(self.broker, 'device_budget', None) is not None:
                        memory = self.memory()
                        retry_width = profile.available_widths(ready, memory.available, ready,
                                                              maximum=memory.maximum)[-1]
                    else:
                        fresh, before = cuda_memory(torch)
                        memory = BatchMemory(fresh, None, before, half)
                        retry_width = ready
                    chunk = self.run(group[offset:offset + retry_width], calc, profile,
                        memory.free, memory.allocated, headroom=memory.available,
                        memory_limited=True, allow_graph=False, telemetry=memory.telemetry)
                    results.extend(chunk)
                    offset += retry_width
                    failure = self.fatal_result(chunk)
                    if failure is not None:
                        results.extend([(failure, 0.)] * (width - offset))
                        return results
                reliable = max((value[1].get('microbatch', {}).get('size', 1) for value, _ in results
                                if not isinstance(value, Exception)), default=1)
                unavailable = reliable + 1
                previous_budget = headroom if headroom is not None else free
                profile.oom_at[unavailable] = max(previous_budget, profile.oom_at.get(unavailable, 0))
                return results
        seconds = time.perf_counter() - start
        peak = max(0, torch.cuda.max_memory_allocated() - allocated) if free is not None else 0
        if all(not isinstance(result, Exception) for result in outcomes):
            if width == profile.graph_width and not profile.graph_warmed:
                profile.graph_warmed = True  # The one-time graph capture is not steady-state throughput.
            else:
                profile.measured(width, seconds, peak)
        records = []
        for outcome in outcomes:
            if not isinstance(outcome, Exception):
                energy, identity, gradient, hessian = outcome
                outcome = (energy, with_batch_timing(identity, actual_width, seconds, free, peak, memory_limited,
                                                    headroom=headroom, telemetry=telemetry),
                           gradient, hessian)
            records.append((outcome, seconds / width))
        return records
