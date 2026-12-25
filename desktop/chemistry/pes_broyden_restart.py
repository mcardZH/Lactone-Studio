"""Verify a manual TS restart against the last accepted electronic branch."""

import numpy as np

from pes_core import PesCancelled, PesError, require


def _check_reference(space, xyz, raw, anchor):
    from pes_scan_ts import convergence

    delta = abs(raw['energyHartree'] - anchor['energyHartree'])
    evidence = dict(energyDifferenceHartree=float(delta))
    ok = delta <= 1.e-7
    metrics = convergence(xyz, raw['gradientHartreePerBohr'], space)
    for name in ('maxForceHartreePerBohr', 'rmsForceHartreePerBohr'):
        if name not in anchor:
            continue
        force_error = abs(metrics[name] - anchor[name])
        evidence[name + 'Difference'] = float(force_error)
        ok = ok and force_error <= 1.e-6
    return ok, evidence


def restart_point(ctx, point, xyz, anchor):
    """Try ordinary cold restart first. Never adopt a different SCC solution."""
    origin = np.asarray(anchor['origin'], dtype=float)
    require(origin.shape == xyz.shape and np.isfinite(origin).all()
            and np.isfinite(anchor['energyHartree']), 'Invalid xTB recovery anchor')
    start = ctx.evaluation_attempts
    attempts = []
    for strategy in ('cold', 'continuation'):
        ctx.check_cancelled()
        if strategy == 'continuation':
            if np.array_equal(origin, xyz) or not getattr(ctx._evaluator, 'can_fork_displacement_seed', False):
                break
            # Seed only the electronic state. No interpolation point is an
            # optimizer step, a displayed geometry or a curvature sample.
            ctx.release_node(point.node_id)
            point.positions = point.raw = None
        evidence = dict(strategy=strategy)
        attempts.append(evidence)
        try:
            if strategy == 'continuation':
                point.start(origin)
                for i in (1, 2):
                    point.start(origin + (xyz - origin) * (i / 3))
            raw = point.start(xyz)
        except PesCancelled:
            raise
        except PesError as exc:
            if exc.code != 'PES_XTB_SCC':
                raise
            evidence['error'] = exc.code
            continue
        matched, check = _check_reference(ctx.constraints, xyz, raw, anchor)
        evidence.update(check)
        if matched:
            return raw, dict(attempts=attempts, strategy=strategy,
                             evaluationAttempts=ctx.evaluation_attempts - start)
    raise PesError('恢复时无法复现最后接受帧的电子态，已保留原有轨迹。', 'PES_XTB_SCC',
                   diagnostics=dict(restartChecks=attempts))


def eligible_origin_retry(ctx, step):
    """Only a verified, still active manual recovery may start a separate segment."""
    from time import perf_counter

    q = ctx.request
    p = q['parameters']
    return (getattr(ctx, 'broyden_restart', None) is not None and getattr(ctx, 'broyden_check', None)
            and q['method'] == 'gfn2' and q['algorithm'] == 'lanczos-minmode'
            and not p.get('adaptiveRelay') and p.get('fullFrequencyVerification') is not False
            and ctx.geometry is None and not ctx.constraints.equations and not ctx.constraints.frozen.any()
            and int(p.get('maxSteps', 500)) > step + 1
            and perf_counter() < getattr(ctx, '_broyden_deadline', 0.)
            and not ctx.cancelled()
            and not np.array_equal(ctx.broyden_restart['origin'], ctx.initial))


def retry_original_input(request, ctx, partial, search):
    """Separate attempt after a verified anchor reaches a broken SCC branch."""
    from time import perf_counter

    anchor = ctx.broyden_restart
    prefix = partial['frames']
    failure = getattr(ctx._evaluator, 'last_failure', None) or {}
    p = request['parameters']
    if (partial['converged'] or not prefix or not eligible_origin_retry(ctx, prefix[-1]['step'])
            or not str(failure.get('nodeId')).startswith(('owned:curvature-plus:', 'owned:curvature-minus:'))):
        return partial

    offset = prefix[-1]['step'] + 1
    remaining = int(p.get('maxSteps', 500)) - offset
    deadline = ctx._broyden_deadline
    origin = np.asarray(anchor['origin'], dtype=float)
    atoms = [dict(atom, x=float(x), y=float(y), z=float(z))
             for atom, (x, y, z) in zip(request['structure']['atoms'], origin)]
    fresh = dict(request, parameters=dict(p, maxSteps=remaining),
                 structure=dict(request['structure'], atoms=atoms))
    old_xyz, old_emit, old_cancel = ctx.initial, ctx._emit, ctx._cancelled
    run_id = request['runIdentity']['runId']
    def remap(frame):
        step = offset + frame['step']
        return dict(frame, seriesId='ts-origin', step=step, id=f'{run_id}:ts-origin:{step}')

    def emit(kind, data):
        old_emit(kind, remap(data) if kind == 'frame' else data)

    # _search exited its OptimizationPoint context before we got here. The
    # new point owns fresh electronic nodes, no old pairs, Hessian or mode.
    before = ctx.evaluations
    ctx.initial, ctx._emit = origin, emit
    ctx._cancelled = lambda: old_cancel() or perf_counter() >= deadline
    ctx.broyden_restart = None
    try:
        result = search(fresh, ctx)
    finally:
        ctx.initial, ctx._emit, ctx._cancelled = old_xyz, old_emit, old_cancel
        ctx.broyden_restart = anchor

    if not result['frames']:
        partial['provenance']['originRetryFailure'] = result.get('error') or {'status': result['status']}
        if result['status'] == 'stopped':
            partial.pop('error', None)
            partial['status'] = 'stopped'
        return partial
    if result.get('hessian') is not None:
        require(result['hessian']['frameId'] == result['frames'][-1]['id'],
                'Independent TS Hessian does not match the final frame')
    tail = [remap(frame) for frame in result['frames']]
    result['frames'] = [*prefix, *tail]
    result['series'] = [*partial['series'], dict(id='ts-origin', label='TS 原始输入重求',
                                                frameIds=[frame['id'] for frame in tail])]
    if result.get('hessian') is not None:
        result['hessian']['frameId'] = tail[-1]['id']
    result['provenance']['originRetry'] = dict(
        reason='PES_XTB_SCC', separateSeries='ts-origin', retainedSteps=offset - 1,
        remainingSteps=remaining, priorEvaluations=before,
        retryEvaluations=ctx.evaluations - before, failedNode=failure['nodeId'])
    return result
