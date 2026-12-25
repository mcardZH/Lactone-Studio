"""Budgeted, in-process OPT and TS relay for the experimental PES profile."""

from collections import deque
from contextlib import ExitStack
from dataclasses import dataclass
from time import perf_counter

import numpy as np

from pes_core import BOHR_ANGSTROM, NET_METHODS, PesCancelled, PesError
from pes_opt_state import OptimizationPoint
from pes_relay_frames import RelayTail


@dataclass(frozen=True)
class RelayPolicy:
    total_seconds: float = 120.0
    first_leg_seconds: float = 55.0
    second_leg_seconds: float = 45.0
    calcfc_max_seconds: float = 40.0
    max_legs: int = 4
    early_stops: bool = True
    cache_start: bool = True
    partial_atoms: int = 0
    escape_tail: bool = True

    def ts_legs(self, periodic, mobile, estimate):
        prfo = 'exp-prfo' if periodic else 'tric-prfo'
        if mobile > 120 or (estimate is not None and estimate > self.calcfc_max_seconds):
            first = (prfo, 'lanczos', self.partial_atoms)
            rest = [('prfo', 'auto', 0), ('lanczos-minmode', 'lanczos', 0)] if not periodic else [
                ('lanczos-minmode', 'lanczos', 0)]
            if self.partial_atoms:
                rest.append((prfo, 'lanczos', 0))
            return [first, *rest][:self.max_legs]
        return [('prfo', 'calcfc', 0), (prfo, 'calcfc', 0),
                ('lanczos-minmode', 'lanczos', 0), (prfo, 'lanczos', 0)][:self.max_legs]


class InitialHessian:
    """One immutable physical Hessian scoped to this evaluator and exact start."""

    def __init__(self, origin):
        self._origin = origin.copy()
        self._value = None

    def remember(self, xyz, matrix, asymmetry, evidence):
        if np.array_equal(xyz, self._origin) and self._value is None:
            saved = matrix.copy()
            saved.flags.writeable = False
            self._value = saved, asymmetry, dict(evidence)

    def at(self, xyz):
        return self._value if np.array_equal(xyz, self._origin) else None


class StopSignals:
    def __init__(self, trust_streak=30):
        self.floor = deque(maxlen=trust_streak)
        self.small_positive = self.unknown_positive = 0

    def observe(self, item, distance):
        if item.get('converged'):
            return None
        c = item.get('convergence', {})
        force, radius = c.get('maxForceHartreePerBohr'), c.get('trustRadiusAngstrom')
        curvature = c.get('lowestCurvatureHartreePerBohr2')
        if item['step'] >= 15 and distance > 3.2:
            return 'rmsd_runaway'
        positive = (c.get('negativeCurvatureVerification') and curvature is not None and curvature > .0002
                    and force is not None and force < .00045)
        self.small_positive = self.small_positive + 1 if positive and radius is not None and radius <= .002 else 0
        self.unknown_positive = self.unknown_positive + 1 if positive and radius is None else 0
        if self.small_positive >= 5 or self.unknown_positive >= 15:
            return 'stuck_at_minimum'
        limit = max(.0006, 1.25 * c.get('trustRadiusFloorAngstrom', 0.))
        if radius is None or radius > limit or force is None:
            self.floor.clear()
        else:
            self.floor.append(force)
            if len(self.floor) == self.floor.maxlen:
                values = list(self.floor)
                half = len(values)//2
                if min(values[-half:]) >= .8 * min(values[:-half]):
                    return 'tr_floor_lock'
        return None


def rmsd(ctx, xyz, origin):
    mobile = ~ctx.constraints.frozen
    left, right = np.asarray(xyz)[mobile], np.asarray(origin)[mobile]
    if ctx.geometry is not None:
        delta = ctx.geometry.minimum_image(left - right)[0]
    elif ctx.constraints.frozen.any():
        delta = left - right
    else:
        x, y = left - left.mean(0), right - right.mean(0)
        u, _, vt = np.linalg.svd(x.T @ y)
        u[:, -1] *= np.linalg.det(u @ vt)
        delta = x @ u @ vt - y
    return float(np.sqrt(np.mean(np.sum(delta * delta, axis=1))))


def scientific_status(ctx, result, origin):
    if result.get('status') != 'completed' or not result.get('converged'):
        return 'geometry-unconverged'
    hessian = result.get('hessian') or {}
    count = hessian.get('imaginaryCount')
    if count != 1:
        return 'frequency-incomplete' if count is None else 'higher-order-saddle' if count > 1 else 'minimum'
    values = [m['wavenumberCm1'] for m in result.get('frequencies', ()) if m.get('imaginary')]
    if len(values) != 1 or values[0] > -30.:
        return 'weak-imaginary'
    if rmsd(ctx, result['frames'][-1]['positions'], origin) > 2.5:
        return 'rmsd_over_limit'
    return 'strict-saddle'


def max_atom_displacement(vector):
    return float(np.linalg.norm(vector, axis=1).max(initial=0.))


def escape_start(ctx, result, origin, resources):
    """Follow the lower side of the second mode through its curvature sign change."""
    from pes_coordinates import CoordinateError

    modes = sorted((m for m in result.get('frequencies', ()) if m.get('imaginary')),
                   key=lambda m: m['wavenumberCm1'])
    if len(modes) < 2:
        return None, None
    saddle = np.asarray(result['frames'][-1]['positions'])
    space = ctx.constraints
    v1 = np.asarray(modes[0]['displacements'])
    v2 = space.project_vector(saddle, np.asarray(modes[1]['displacements']))
    length = max_atom_displacement(v2)
    if not np.isfinite(length) or length <= 1.e-12:
        return None, None
    step = .15 * v2 / length
    trials = []
    for sign in (-1., 1.):
        ctx.check_cancelled()
        point = resources.enter_context(OptimizationPoint(ctx))
        try:
            xyz = space.project(saddle + sign * step)
            if 1.e-8 < max_atom_displacement(xyz - saddle) <= .60 and rmsd(ctx, xyz, origin) <= 2.2:
                value = point.start(xyz)
                trials.append((value['energyHartree'], sign, point))
        except PesCancelled:
            raise
        except (PesError, CoordinateError):
            continue
    if not trials:
        return None, None
    _, sign, point = min(trials, key=lambda item: item[0])
    axis = sign * v2 / np.linalg.norm(v2)
    for multiple in range(2, 5):
        ctx.check_cancelled()
        xyz, raw = point.positions, point.raw
        try:
            trial = space.project(saddle + (sign * multiple) * step)
            ds_bohr = np.vdot(trial - xyz, axis) / BOHR_ANGSTROM
            if (ds_bohr <= 1.e-8 or max_atom_displacement(trial - saddle) > .60 + 1.e-8
                    or rmsd(ctx, trial, origin) > 2.2):
                break
            value = point.evaluate(trial)
            if value['energyHartree'] > raw['energyHartree']:
                point.reject()
                break
            curvature = np.vdot(value['gradientHartreePerBohr'] - raw['gradientHartreePerBohr'], axis) / ds_bohr
            point.accept(trial, value)
            if curvature > 1.e-4:
                break
        except PesCancelled:
            raise
        except (PesError, CoordinateError):
            point.reject()
            break
    return point, space.project_vector(point.positions, v1)


def leg_request(request, algorithm, strategy=None, block_atoms=0):
    parameters = dict(request['parameters'], adaptiveRelay=False)
    if strategy is not None:
        parameters.update(hessianStrategy=strategy, partialBlockAtoms=block_atoms)
    return dict(request, algorithm=algorithm, parameters=parameters)


def estimate_initial_hessian(ctx, origin, parameters, policy):
    """Time real E/G calls on this calculator. A NET cold load is paid only once."""
    explicit = parameters.get('relayHessianEstimateSeconds')
    if explicit is not None:
        return explicit, {'source': 'request'}
    columns = 2 * len(ctx.constraints.free)
    hot = getattr(ctx, 'measured_hot_eg_seconds', None)
    if hot is not None:
        return columns * hot, {'source': 'measured', 'secondsPerEG': hot}
    if columns > 6 * 120:
        return None, {'source': 'large-system'}
    started = perf_counter()
    ctx.evaluate(origin)
    first = perf_counter() - started
    if ctx.request['method'] not in NET_METHODS:
        return columns * first, {'source': 'initial-eg', 'secondsPerEG': first}

    samples = []
    for _ in range(3):
        # A second call on the default node would time a geometry cache hit.
        probe = ctx.new_node_id('relay-hot-eg')
        try:
            started = perf_counter()
            ctx.evaluate(origin, node_id=probe)
            samples.append(perf_counter() - started)
        finally:
            ctx.release_node(probe)
        if len(samples) == 2 and min(samples) * columns > policy.calcfc_max_seconds:
            break
    hot = float(np.median(samples))
    return columns * hot, dict(source='net-hot-eg', firstSeconds=first, secondsPerEG=hot,
                               samplesSeconds=samples)


def escape_hessian_cost(request, terminal, estimate):
    """Prefer a complete same-leg PET measurement over serial extrapolation."""
    if request.get('method') == 'pet-mad-1.6-xs' and request['parameters'].get('relayHessianEstimateSeconds') is None:
        hessian = terminal['hessian']
        seconds = hessian.get('gradientBatchSeconds')
        if (isinstance(seconds, (float, int)) and 0 < seconds < float('inf')
                and hessian.get('frameId') == terminal['frames'][-1]['id']):
            return seconds, 'measured-final-hessian'
    return estimate, 'initial-estimate'


def ordered_retry(ctx, index, request, legs, remaining):
    """An unproductive first search can leave a reduction-sensitive H0."""
    if (index != 2 or not legs or request.get('method') != 'gfn2' or request.get('threads') != 2
            or request['algorithm'] != 'tric-prfo' or request['parameters']['hessianStrategy'] != 'calcfc'):
        return None
    # A high-order first leg with no feasible escape still leaves the next
    # search at the original geometry, with the same sensitive native H0.
    no_escape = (legs[0]['stop'] == 'higher-order-saddle' and legs[-1].get('kind') == 'bonus'
                 and legs[-1]['stop'] == 'v2-projection-unavailable')
    if not no_escape and legs[0]['stop'] not in (
            'geometry-unconverged', 'rmsd_over_limit', 'leg_wall_cap', 'tr_floor_lock', 'stuck_at_minimum'):
        return None
    evaluator = getattr(ctx, '_evaluator', None)
    native = getattr(evaluator, 'native', None)
    previous = getattr(native, 'last_hessian', None) or {}
    cache = getattr(ctx, '_relay_start_hessian', None)
    cached = cache.at(ctx.initial) if cache is not None else None
    # Keep the original cache on constrained, non-native or expensive requests.
    # The ordered CLI can cost twice the parallel run. Leave half the leg for search.
    if (cached is None or cached[2].get('nativeHessianCalls') != 1
            or not 0. < previous.get('processSeconds', 0.) < remaining / 4):
        return None
    return getattr(evaluator, 'ordered_ts_retry', None)


def run_ts_relay(request, ctx, driver):
    p = request['parameters']
    experiment = p.get('relayExperiment', '')
    mobile = len(ctx.constraints.free)//3
    periodic = ctx.geometry is not None
    partial_enabled = (request['method'] == 'pet-mad-1.6-xs' and periodic and mobile > 120
                       and experiment != 'relay-no-partial')
    policy = RelayPolicy(max_legs=3 if experiment == 'relay-three' else 4,
                         early_stops=experiment != 'relay-no-early',
                         cache_start=experiment != 'relay-no-cache',
                         partial_atoms=int(p.get('relayPartialAtoms', 10)) if partial_enabled else 0,
                         escape_tail=bool(p.get('relayUseEscapeTail', True))
                         and experiment not in ('relay-no-escape', 'fix-no-v2'),
                         calcfc_max_seconds=float(p.get('relayCalcfcThresholdSeconds', 40.)))
    total_deadline = perf_counter() + policy.total_seconds
    origin = ctx.constraints.project(ctx.initial)
    original_initial, original_emit, original_cancel = ctx.initial, ctx._emit, ctx._cancelled
    ctx._cancelled = lambda: original_cancel() or perf_counter() >= total_deadline
    try:
        estimate, estimate_evidence = estimate_initial_hessian(ctx, origin, p, policy)
    finally:
        ctx._cancelled = original_cancel
    routes = policy.ts_legs(periodic, mobile, estimate)
    prior_cache = getattr(ctx, '_relay_start_hessian', None)
    ctx._relay_start_hessian = InitialHessian(origin) if policy.cache_start else None
    legs = []
    escape_count = 0
    escape_from_order = None
    best = None
    winner = last_result = None

    def attempt(index, q, deadline, *, high_order=None):
        leg_start, before = perf_counter(), ctx.evaluations
        reason = None
        signal = StopSignals(25 if index == 2 else 30)
        probe_eg = 0
        tail = None
        def observe(kind, payload):
            nonlocal reason
            if kind == 'frame' and policy.early_stops and not reason:
                distance = rmsd(ctx, payload['positions'], origin) if payload['step'] >= 15 else 0.
                reason = signal.observe(payload, distance)
            if tail is None:
                original_emit(kind, payload)
            else:
                tail.observe(kind, payload)

        def cancelled():
            nonlocal reason
            if original_cancel():
                return True
            if perf_counter() >= deadline and reason is None:
                reason = 'v2_wall_cap' if high_order is not None else (
                    'leg_wall_cap' if deadline < total_deadline else 'total_wall_cap')
            return reason is not None

        ctx.initial = origin
        ctx._emit, ctx._cancelled = observe, cancelled
        terminal = reduction = None
        try:
            if high_order is None:
                ordered = ordered_retry(ctx, index, q, legs, deadline - perf_counter())
                if ordered is None:
                    terminal = driver(q, ctx)
                else:
                    with ordered() as reduction:
                        terminal = driver(q, ctx)
            else:
                with ExitStack() as resources:
                    point, mode = escape_start(ctx, high_order, origin, resources)
                    probe_eg = ctx.evaluations - before
                    if point is not None and not cancelled():
                        tail = RelayTail(request, high_order['frames'], original_emit)
                        ctx.initial = point.positions
                        if q['algorithm'] == 'prfo':
                            terminal = driver(q, ctx)
                        else:
                            from pes_ts_core import run
                            terminal = run(q, ctx, warm_point=point, warm_mode=mode)
        except PesCancelled:
            if high_order is None:
                raise
            probe_eg = ctx.evaluations - before
        finally:
            ctx.initial = origin
            ctx._emit, ctx._cancelled = original_emit, original_cancel
        finished = perf_counter()
        if finished > deadline and reason is None:
            reason = 'v2_wall_cap' if high_order is not None else (
                'leg_wall_cap' if deadline < total_deadline else 'total_wall_cap')
        if terminal is not None and finished > deadline:
            terminal = dict(terminal, status='stopped', converged=False)
        outcome = scientific_status(ctx, terminal, origin) if terminal is not None else 'v2-projection-unavailable'
        events = (terminal or {}).get('provenance', {}).get('hessianEvents', ())
        reused = any(x.get('source') == 'relay-initial-hessian-reuse' for x in events)
        frames = (terminal or {}).get('frames') or []
        legs.append(dict(index=index, kind='bonus' if high_order is not None else 'main',
                         algorithm=q['algorithm'], strategy=q['parameters']['hessianStrategy'],
                         blockAtoms=q['parameters']['partialBlockAtoms'], seconds=finished-leg_start,
                         physicalEG=ctx.evaluations-before, cacheHit=reused, extraHessianEG=0 if reused else None,
                         acceptedSteps=frames[-1]['step'] if frames else None,
                         start='v2-tail' if high_order is not None else 'original', escapeEG=probe_eg,
                         escapeFromImaginaryCount=high_order['hessian']['imaginaryCount'] if high_order else None,
                         stop=reason or outcome, imaginaryCount=((terminal or {}).get('hessian') or {}).get('imaginaryCount'),
                         error=(terminal or {}).get('error')))
        if reduction is not None:
            legs[-1]['orderedReduction'] = reduction
        if terminal is not None and tail is not None:
            terminal = tail.merge(terminal)
        return terminal, outcome if reason is None else reason

    try:
        for index, (algorithm, strategy, block_atoms) in enumerate(routes, 1):
            now = perf_counter()
            if original_cancel() or now >= total_deadline:
                break
            deadline = total_deadline
            if index == 1:
                deadline = min(deadline, now + policy.first_leg_seconds)
            elif index == 2:
                deadline = min(deadline, now + policy.second_leg_seconds)
            if index > 1:
                original_emit('relay-reset', {'keepThroughFrameId': None})
            terminal, outcome = attempt(index, leg_request(request, algorithm, strategy, block_atoms), deadline)
            last_result = terminal
            if best is None or outcome in ('strict-saddle', 'higher-order-saddle', 'weak-imaginary'):
                best = terminal
                winner = legs[-1] if terminal is not None else None
            if outcome == 'strict-saddle':
                break
            now = perf_counter()
            order = terminal['hessian']['imaginaryCount'] if outcome == 'higher-order-saddle' else None
            if (policy.escape_tail and escape_count < 2 and order is not None
                    and (escape_from_order is None or order < escape_from_order)
                    and total_deadline - now >= 20. and not original_cancel()):
                escape_count += 1
                escape_from_order = order
                cost, source = escape_hessian_cost(request, terminal, estimate)
                if cost is not None and cost <= 8.:
                    bonus = leg_request(request, 'prfo', 'calcfc')
                else:
                    bonus = leg_request(request, 'exp-prfo' if periodic else 'tric-prfo', 'lanczos')
                bonus['parameters']['maxSteps'] = min(120, int(p.get('maxSteps', 500)))
                recovered, outcome = attempt(index, bonus, min(total_deadline, now + 18.), high_order=terminal)
                if request.get('method') == 'pet-mad-1.6-xs':
                    legs[-1].update(hessianCostSeconds=cost, hessianCostSource=source)
                last_result = recovered
                if outcome == 'strict-saddle':
                    best = recovered
                    winner = legs[-1]
                    break
    finally:
        ctx.initial, ctx._emit, ctx._cancelled = original_initial, original_emit, original_cancel
        if prior_cache is None:
            del ctx._relay_start_hessian
        else:
            ctx._relay_start_hessian = prior_cache
    if best is not last_result or best is None:
        original_emit('relay-reset', {'keepThroughFrameId': None})
    if best is None:
        best = dict(status='stopped', converged=False, frames=[], series=[], provenance={})
    if winner is not None and winner['stop'] == 'strict-saddle':
        best.pop('error', None)
    best['provenance'].update(algorithm=request['algorithm'], relay=dict(
        enabled=True, winningAlgorithm=winner['algorithm'] if winner else None,
        winningStrategy=winner['strategy'] if winner else None,
        winningLegIndex=winner['index'] if winner else None, handoffCount=max(0, len(legs)-1),
        legs=legs, estimate=estimate, hessianTiming=estimate_evidence,
        maxWallSeconds=policy.total_seconds, physicalEvaluations=ctx.evaluations,
        originalRmsd=rmsd(ctx,best['frames'][-1]['positions'],origin) if best['frames'] else None))
    return best


def run_opt_relay(request, ctx, driver):
    """Give an unconverged first optimizer's accepted geometry to FIRE2."""
    from pes_scan_ts import error_details

    original_cancel, original_emit = ctx._cancelled, ctx._emit
    start = perf_counter()
    q = leg_request(request, request['algorithm'])
    first_frames = []
    start_evaluations = ctx.evaluations

    def observe(kind, payload):
        if kind == 'frame':
            first_frames.append(payload)
        original_emit(kind, payload)

    with OptimizationPoint(ctx) as point:
        ctx._emit = observe
        ctx._cancelled = lambda: original_cancel() or perf_counter() - start >= 45.
        try:
            first = driver(q, ctx, warm_point=point)
        except (PesError, RuntimeError, np.linalg.LinAlgError) as error:
            if isinstance(error, PesCancelled) and original_cancel():
                raise
            first = {'status':'partial' if first_frames else 'failed', 'frames':first_frames,
                     'series':[], 'provenance':{}, 'error':error_details(error)}
        finally:
            ctx._emit, ctx._cancelled = original_emit, original_cancel
        elapsed = perf_counter() - start
        optimizer = first.get('provenance', {}).get('optimizer', {})
        first_record = dict(index=1, algorithm=q['algorithm'], seconds=elapsed,
                            stop=optimizer.get('terminationReason', first['status']),
                            physicalEG=ctx.evaluations-start_evaluations)
        def finish(result, winner, legs, **extra):
            if result['status'] == 'completed':
                result.pop('error', None)
            result['provenance'].update(algorithm=request['algorithm'], relay=dict(
                enabled=True, winningAlgorithm=winner, winningLegIndex=len(legs),
                winningStrategy=None, handoffCount=len(legs)-1, maxWallSeconds=120.,
                physicalEvaluations=ctx.evaluations, legs=legs, **extra))
            return result
        if first['status'] == 'completed' or not first_frames or original_cancel():
            return finish(first, q['algorithm'], [first_record])
        feasible = [f for f in first_frames if f.get('convergence', {}).get('constraintsSatisfied')]
        if not feasible:
            return finish(first, q['algorithm'], [first_record])
        seed = min(feasible, key=lambda f: (f['energyHartree'],
                    f['convergence'].get('maxForceHartreePerBohr', float('inf'))))
        fire = leg_request(request, 'fire2')
        fire['parameters']['maxStepAngstrom'] = min(.05, float(fire['parameters'].get('maxStepAngstrom', .10)))
        # Rolling the visible trajectory back to an earlier minimum does
        # not refund steps spent after that point.
        spent = first_frames[-1]['step']
        default_limit = max(500, 2 * len(seed['positions']))
        limit = int(fire['parameters'].get('maxSteps', default_limit))
        if spent >= limit:
            return finish(first, q['algorithm'], [first_record])
        fire['parameters']['maxSteps'] = limit - spent
        before = ctx.evaluations
        prefix = first_frames[:first_frames.index(seed)+1]
        tail = RelayTail(request, prefix, original_emit, repeats_seed=True)
        original_emit('relay-reset', {'keepThroughFrameId': seed['id']})
        ctx._emit = tail.observe
        ctx._cancelled = lambda: original_cancel() or perf_counter() - start >= 120.
        try:
            second = driver(fire, ctx, warm_point=point, initial=np.asarray(seed['positions']))
        except PesCancelled:
            if original_cancel():
                raise
            original_emit('relay-reset', {'keepThroughFrameId': None})
            return finish(first, q['algorithm'], [first_record])
        finally:
            ctx._emit, ctx._cancelled = original_emit, original_cancel
        fire_eg = ctx.evaluations-before
        fire_record = dict(index=2, algorithm='fire2', seconds=perf_counter()-start-elapsed,
                           stop=second['status'], physicalEG=fire_eg)
        result = tail.merge(second)
        final_step = result['frames'][-1]['step']
        provenance = result['provenance']
        provenance['acceptedSteps'] = final_step
        final_id = result['frames'][-1]['id']
        if 'netEnergyFrameId' in provenance:
            provenance['netEnergyFrameId'] = final_id
        if 'finalBondOrders' in provenance:
            provenance['finalBondOrders']['frameId'] = final_id
        fire_record.update(acceptedSteps=final_step - seed['step'])
        if first_record['stop'] == 'force-converged-large-steps':
            first_record.update(
                maxAtomDriftAngstrom=max_atom_displacement(np.asarray(seed['positions']) - ctx.initial),
                seedEnergyDifferenceHartree=seed['convergence'].get('energyDifferenceHartree'),
                seedMaxDisplacementBohr=seed['convergence']['maxDisplacementBohr'],
            )
        return finish(result, 'fire2', [first_record, fire_record],
                      firstAlgorithm=q['algorithm'], nextAlgorithm='fire2', seedFrame=seed['id'],
                      seedStep=seed['step'], firstSeconds=elapsed, firstStop=first_record['stop'],
                      firePhysicalEvaluations=fire_eg)
