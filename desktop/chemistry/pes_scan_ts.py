"""Relaxed scans, transition-state optimization and physical finite-difference Hessians."""

from contextlib import ExitStack, closing
from importlib.metadata import version
from importlib.machinery import PathFinder, NamespaceLoader
import sys
from itertools import islice
import math
import re

import pes_convergence as four
from time import monotonic
import numpy as np

from pes_coordinates import CentroidComponent, CoordinateError, wrap_degrees
from pes_core import (BOHR_ANGSTROM, HARTREE_EV, NET_METHODS, PesCancelled, PesError, atom_numbers,
                      electronic_accuracy, frame, require)


CONSTRAINT_TOLERANCE = 1e-7
DIFFERENCE_STEP_BOHR = .002
SELLA_PROFILE = 'pes-v222'
SELLA_CMAX = 1e-5
ATOM_FORCE_PRESETS = dict(loose=.002500, normal=.000450, tight=.000015)


def positive(parameters, key, default, integer=False):
    value = parameters.get(key, default)
    types = (int,) if integer else (float, int)
    require(type(value) in types and math.isfinite(value) and value > 0, f'{key} must be positive')
    return value


def atom_force_threshold(parameters, preset_default):
    preset = parameters.get('convergencePreset', preset_default)
    preset = 'normal' if preset == 'medium' else preset
    require(preset in ATOM_FORCE_PRESETS or preset == 'custom', 'Unknown geometry convergence preset')
    return positive(parameters, 'fmaxHartreePerBohr', ATOM_FORCE_PRESETS.get(preset, ATOM_FORCE_PRESETS[preset_default]))


def error_details(error):
    return dict(code=getattr(error, 'code', 'PES_OPTIMIZATION_FAILED'), message=str(error),
                **({'diagnostics': error.diagnostics} if getattr(error, 'diagnostics', None) else {}))


def recoverable_geometry_error(error):
    return (isinstance(error, CoordinateError)
            or isinstance(error, PesError)
            and error.code in ('PES_XTB_SCC', 'PES_XTB_GEOMETRY', 'PES_NET_GEOMETRY'))


def constraint_valid(space, positions):
    return (np.array_equal(positions[space.frozen], space.reference[space.frozen])
            and all(abs(value) <= CONSTRAINT_TOLERANCE for value in space.residuals(positions).values()))


def force_metrics(positions, gradient, space):
    projected, dof = space.project_vector(positions, gradient, return_dof=True)
    gradient_norm = float(np.linalg.norm(projected))
    return dict(
        maxForceHartreePerBohr=float(np.max(np.abs(projected))),
        rmsForceHartreePerBohr=gradient_norm / math.sqrt(dof) if dof else 0.0,
        maxAtomForceHartreePerBohr=float(np.linalg.norm(projected, axis=1).max()),
        gradientNormHartreePerBohr=gradient_norm,
        effectiveDegreesOfFreedom=dof,
    )


def convergence(positions, gradient, space, displacement=None):
    result = force_metrics(positions, gradient, space)
    result['constraintResiduals'] = space.residuals(positions)
    result['constraintsSatisfied'] = constraint_valid(space, positions)
    if displacement is not None:
        move = np.asarray(displacement) / BOHR_ANGSTROM
        dof = result['effectiveDegreesOfFreedom']
        result.update(
            maxDisplacementBohr=float(np.max(np.abs(move))),
            rmsDisplacementBohr=float(np.linalg.norm(move) / math.sqrt(dof)) if dof else 0.0,
            maxAtomDisplacementBohr=float(np.linalg.norm(move, axis=1).max()),
        )
    return result


def atom_force_convergence(positions, raw, space, threshold, displacement=None):
    metrics = convergence(positions, raw['gradientHartreePerBohr'], space, displacement)
    metrics['fmaxHartreePerBohr'] = threshold
    return metrics, metrics['constraintsSatisfied'] and metrics['maxAtomForceHartreePerBohr'] <= threshold


def bounded_move(space, before, trial, maximum):
    step = trial - before
    length = np.linalg.norm(step, axis=1).max()
    if length == 0.0:
        return before.copy()
    factor = min(1., maximum / length)
    for _ in range(30):
        try:
            after = space.project(before + factor * step)
            if np.linalg.norm(after - before, axis=1).max() <= maximum * (1 + 1e-10):
                return after
        except CoordinateError:
            pass
        factor *= .5
    raise CoordinateError('Could not retract the trial step within the maximum atomic displacement')


def relax(positions, ctx, space, max_steps, threshold=ATOM_FORCE_PRESETS['loose'], observe=None, *, geometry_limits=None):
    """Run SLSQP on movable XYZ variables, preserving the last feasible E/G."""
    from scipy.linalg import qr
    from scipy.optimize import minimize

    start = space.project(positions)
    initial = ctx.evaluate(start)
    best = [start, initial]
    iterations = 0
    last_metrics = (four.check_point(ctx,space,start,initial,None,geometry_limits,0) if geometry_limits else
                    atom_force_convergence(start,initial,space,threshold))

    def accept(candidate,raw):
        nonlocal last_metrics
        if not np.array_equal(candidate,best[0]):
            last_metrics = (four.check_point(ctx,space,candidate,raw,candidate-best[0],geometry_limits,
                                             max(iterations,1),best[1]['energyHartree'])
                            if geometry_limits else atom_force_convergence(candidate,raw,space,threshold))
        best[:] = candidate,raw


    class PointConverged(Exception):
        pass

    def observe_candidate(x):
        nonlocal iterations
        iterations += 1
        ctx.check_cancelled()
        candidate = space.expand(x)
        if constraint_valid(space, candidate):
            raw = ctx.evaluate(candidate)
            accept(candidate,raw)
            if observe:
                observe(candidate, raw)
            if last_metrics[1]:
                raise PointConverged

    _, jacobian = space.equations_at(start)
    jacobian = jacobian[:, space.free]
    row_norms = np.linalg.norm(jacobian, axis=1)
    active = np.flatnonzero(row_norms > 1e-12)
    if len(active):
        _, _, pivots = qr((jacobian[active] / row_norms[active, None]).T, pivoting=True)
        rank = np.linalg.matrix_rank(jacobian[active] / row_norms[active, None])
        selected = active[pivots[:rank]]
    else:
        selected = np.empty(0, dtype=int)

    def objective(x):
        raw = ctx.evaluate(space.expand(x))
        return raw['energyHartree'], raw['gradientHartreePerBohr'].ravel()[space.free] / BOHR_ANGSTROM

    def equalities(x):
        return space.equations_at(space.expand(x))[0][selected] / row_norms[selected]

    def equalities_jacobian(x):
        return space.equations_at(space.expand(x))[1][selected][:, space.free] / row_norms[selected, None]

    def pack(final, raw, optimizer):
        metrics, converged = last_metrics
        return dict(positions=final, energyHartree=raw['energyHartree'], convergence=metrics,
                    converged=converged, optimizer=optimizer)

    if last_metrics[1]:
        return pack(start, initial, dict(steps=0, success=True, message='Initial geometry satisfies the thresholds'))
    try:
        constraints = [dict(type='eq', fun=equalities, jac=equalities_jacobian)] if len(selected) else []
        target_accuracy = min(1e-11, (threshold / BOHR_ANGSTROM)**2 * .001)
        optimization = minimize(objective, start.ravel()[space.free], jac=True, constraints=constraints,
                                method='SLSQP', callback=observe_candidate,
                                options=dict(maxiter=max_steps, ftol=target_accuracy))
        final = space.project(space.expand(optimization.x))
        accept(final,ctx.evaluate(final))
    except PointConverged:
        return pack(*best, dict(steps=iterations, success=True, message='Projected force threshold reached'))
    except (CoordinateError, PesError) as error:
        if isinstance(error, PesCancelled):
            return dict(pack(*best, dict(steps=None, success=False, message=str(error))),
                        converged=False, stopped=True)
        if isinstance(error, PesError) and not recoverable_geometry_error(error):
            raise
        return dict(pack(*best, dict(steps=None, success=False, message=str(error))),
                    converged=False, warning=error_details(error))
    metadata = dict(steps=int(optimization.nit), success=bool(optimization.success), message=str(optimization.message))
    return pack(*best, metadata)


def relaxation_normals(space, positions):
    """Normal rows used to transport L-BFGS corrections between relaxation points."""
    if not space.equations or not len(space.free):
        return np.empty((0, len(space.free)))
    return space._projection_basis(positions)


def relax_projected(positions, ctx, space, max_steps, threshold, maximum, observe, algorithm, *,
                    optimizer=None, return_raw=False, initial_projected=False, tric_topology=None, point=None, curvature=None, frame_state=None, deadline=None, geometry_limits=None, bfgs_inverse_diagonal_limit=None):
    """Relax one point. A caller owning adjacent points may supply compatible L-BFGS history."""
    if optimizer is not None:
        require(algorithm == 'lbfgs', 'Only projected L-BFGS accepts a retained optimizer')
        optimizer.ctx, optimizer.space, optimizer.maximum = ctx, space, maximum
    if not initial_projected:
        positions = space.project(positions)
    raw = point.start(positions) if point is not None else ctx.evaluate(positions)
    displacement = np.zeros_like(positions)
    completed, reason, warning = 0, 'step-limit', None
    coordinate_system = 'tric' if tric_topology is not None else 'xyz'
    metadata = dict(name=algorithm, coordinateSystem=coordinate_system)
    verify_stationary_stop = geometry_limits is not None and ctx.request.get('operation') == 'scan'
    metric = None
    with ExitStack() as resources:
        def fire_stepper():
            from ase.optimize import FIRE2
            evaluate = point.evaluate if point is not None else ctx.evaluate
            atoms = ase_atoms(ctx, positions, evaluate=evaluate)
            attach_constraints(atoms, space, maximum)
            fire = resources.enter_context(FIRE2(atoms, logfile=None, maxstep=maximum))
            metadata['version'] = version('ase')
            def advance():
                fire.step()
                trial = atoms.positions.copy()
                if not np.isfinite(trial).all() or not constraint_valid(space, trial):
                    raise CoordinateError('FIRE2 proposal violated its exact constraints')
                evaluated = evaluate(trial)
                if point is not None:
                    point.accept(trial, evaluated)
                fire.nsteps += 1
                return trial, evaluated
            return advance

        second = algorithm in ('tric-rfo', 'sqnm', 'bfgs')
        if second:
            from pes_second_order import SQNM, FullBFGS, TricRFO
            from pes_opt import exp_inverse
            retained = frame_state.get('solver') if frame_state is not None else None
            if retained is not None:
                require(retained.algorithm == algorithm and np.array_equal(retained.space.free, space.free),
                        'Retained optimizer requires the same free coordinates')
                optimizer = retained
                if algorithm == 'bfgs':
                    optimizer.rebind_frame(space,positions)
                optimizer.point, optimizer.space, optimizer.maximum = point, space, maximum
                optimizer.stagnant_steps = 0
                if algorithm == 'tric-rfo':
                    optimizer.metric.space = space
                    optimizer.samples.clear()  # Prior bias energies belong to a different target.
                    optimizer._last_pair = None
                    metadata['coordinateSystem'] = 'tric'
            elif algorithm == 'tric-rfo':
                optimizer = TricRFO(point, space, maximum, positions, topology=tric_topology)
                metadata['coordinateSystem'] = 'tric'
            elif algorithm == 'bfgs':
                optimizer = FullBFGS(point, space, maximum, exp_inverse(ase_atoms(ctx, positions), space),
                                     inverse_diagonal_limit=bfgs_inverse_diagonal_limit)
            else:
                optimizer = SQNM(point, space, maximum)
            if frame_state is not None:
                frame_state['solver'] = optimizer
            if curvature and curvature.get('state') is not None:
                metadata['importedSecants'] = optimizer.import_curvature_state(curvature['state'], positions)
            def step():
                return optimizer.step(positions, raw)
        elif algorithm == 'fire2':
            step = fire_stepper()
        else:
            from pes_opt import ProjectedLBFGS

            if tric_topology is not None:
                from pes_tric import SparseTric

                if frame_state is not None and frame_state.get('solver') is not None:
                    optimizer, metric = frame_state['solver'], frame_state['metric']
                    optimizer.ctx, optimizer.space, optimizer.trials = ctx, space, point
                    metric.space = space
                else:
                    metric = SparseTric(tric_topology, space)
                    optimizer = ProjectedLBFGS(ctx, space, maximum, initial_inverse=metric.inverse,
                                               retract=metric.retract, prepare_inverse=metric.prepare, trial_evaluator=point)
                    if frame_state is not None:
                        frame_state.update(solver=optimizer, metric=metric)
            elif optimizer is None:
                inverse = None
                if algorithm == 'precon-exp':
                    from pes_opt import exp_inverse
                    require(space.geometry is not None, 'Exp preconditioning requires a periodic geometry')
                    inverse = exp_inverse(ase_atoms(ctx, positions), space)
                    metadata['preconditioner'] = dict(name='Exp', A=3., mu=1.)
                optimizer = ProjectedLBFGS(ctx, space, maximum, initial_inverse=inverse, trial_evaluator=point)
            if curvature and curvature.get('pairs'):
                from pes_opt_state import positive_curvature, transport_pair
                pairs = [transport_pair(space, positions, s, y) for s, y in curvature['pairs']]
                optimizer.history = [(s,y) for s,y in pairs if positive_curvature(s,y)]
                metadata['importedSecants'] = len(optimizer.history)

            def step():
                return optimizer.step_with_fallback(positions, raw, metadata, completed,
                                                    fallback='lbfgs-scan', allow_line_search=tric_topology is not None)

        previous_energy = None
        for index in range(max_steps + 1):
            if geometry_limits is None:
                metrics, converged = atom_force_convergence(positions, raw, space, threshold, displacement)
            else:
                metrics, converged = four.check_point(ctx, space, positions, raw, displacement, geometry_limits, index, previous_energy)
            previous_energy = raw['energyHartree']
            if converged:
                reason = 'converged'
                break
            if deadline is not None and completed and monotonic() >= deadline:
                reason = 'interactive-budget'
                break
            if index == max_steps:
                break
            try:
                ctx.check_cancelled()
                if second and space.geometry is not None and optimizer.stagnant_steps >= 3 and 'handoffStep' not in metadata:
                    metadata.update(effectiveAlgorithm='fire2', handoffStep=completed, handoffReason='flat-energy-and-force')
                    step = fire_stepper()
                next_positions, next_raw = step()
            except PesCancelled:
                reason = 'stopped'
                break
            except (CoordinateError, PesError) as error:
                line_search = getattr(error, 'code', None) == 'PES_OPT_LINE_SEARCH'
                if not line_search and not recoverable_geometry_error(error):
                    raise
                if line_search and second and space.geometry is not None and 'handoffStep' not in metadata:
                    point.reject()
                    metadata.update(effectiveAlgorithm='fire2', handoffStep=completed, handoffReason=('unresolved-energy-stagnation' if optimizer.unresolved_trials else 'line-search-stagnation'))
                    step = fire_stepper()
                    next_positions, next_raw = step()
                else:
                    warning = error_details(error)
                    reason = 'no-feasible-step' if line_search else 'evaluation-failed'
                    break
            displacement = next_positions - positions
            if not np.any(displacement):
                reason = 'no-feasible-step'
                if verify_stationary_stop and completed:
                    # A zero proposal can follow a large accepted step straight to a minimum.
                    # Verify the constrained geometry independently before reporting convergence.
                    try:
                        checked, converged = four.check_point(ctx, space, positions, raw, None, geometry_limits, 0)
                    except PesCancelled:
                        reason = 'stopped'
                    except (CoordinateError, PesError) as error:
                        if not recoverable_geometry_error(error):
                            raise
                        reason, warning = 'evaluation-failed', error_details(error)
                    else:
                        if checked.get('stationaryVerificationSameGeometry'):
                            metrics = checked
                        if converged:
                            reason = 'converged'
                break
            positions, raw = next_positions, next_raw
            if point is not None:
                point.accept(positions, raw)
            completed += 1
            if observe:
                observe(positions, raw)
    if curvature is not None and algorithm in ('lbfgs','tric','precon-exp'):
        curvature['pairs'] = list(optimizer.history)
    if second:
        metadata.update(optimizer.evidence())
        if curvature is not None:
            curvature['state'] = optimizer.export_curvature_state()
    if metric is not None:
        metadata['tricMetric'] = metric.evidence()
    result = dict(positions=positions, energyHartree=raw['energyHartree'], convergence=metrics,
                  converged=reason == 'converged', stopped=reason == 'stopped',
                  failed=reason == 'evaluation-failed', warning=warning,
                  optimizer=dict(metadata, steps=completed, terminationReason=reason))
    if return_raw:
        result['raw'] = raw
    return result


def scan_sequence(axes):
    if len(axes) == 1:
        yield from ((i,) for i in range(len(axes[0])))
    else:
        for i in range(len(axes[0])):
            second = range(len(axes[1]))
            yield from ((i, j) for j in (reversed(second) if i % 2 else second))


def coordinate_parameter(parameters, coordinates, positions):
    expression = parameters.get('expression') or parameters.get('coordinateId')
    return coordinates.compile(expression, reference=positions)


def _scan_torsion_branch(expression, bonds, space):
    """Find the movable side of a non-ring central bond."""
    if not expression.periodic or not bonds:
        return None
    _, (a, b, c, d) = expression.definitions[expression.root[1]]
    neighbours = [[] for _ in space.atom_ids]
    for bond in bonds:
        i, j = bond['a'], bond['b']
        if (i, j) not in ((b, c), (c, b)):
            neighbours[i].append(j)
            neighbours[j].append(i)
    branches = []
    for pivot, other, end in ((b, c, a), (c, b, d)):
        group, todo = {pivot}, [pivot]
        while todo:
            for index in neighbours[todo.pop()]:
                if index not in group:
                    group.add(index)
                    todo.append(index)
        if other in group:
            return None
        moving = np.array(sorted(group - {pivot}), dtype=np.intp)
        if end in group and not space.frozen[moving].any():
            branches.append(moving)
    return (b, c, min(branches, key=len)) if branches else None


def prepare_scan_start(ctx, positions, expressions, targets, maximum):
    """Approach a distant first target without introducing extra sampled points."""
    base = ctx.constraints
    values = np.asarray([expr.value(positions) for expr in expressions])
    changes = np.asarray([wrap_degrees(delta) if expr.periodic else delta
                          for expr, delta in zip(expressions, np.asarray(targets) - values, strict=True)])
    spans = []
    for expr, delta in zip(expressions, changes, strict=True):
        unit_span = {'degree': 24., 'angstrom': max(.24, 2. * maximum)}.get(expr.unit)
        if unit_span is None:
            sensitivity = np.linalg.norm(base.project_vector(positions, expr.gradient(positions)))
            unit_span = max(1e-10, 2. * maximum * sensitivity)
        spans.append(abs(delta) / unit_span)
    if max(spans) <= 1.:
        return positions, None
    branch = _scan_torsion_branch(expressions[0], ctx.request['structure'].get('bonds'), base) if len(expressions) == 1 else None
    nominal = .5 / max(spans)
    step = nominal
    fraction, accepted, attempts, largest = 0., 0, 0, 0.
    while fraction < 1. and accepted < 256:
        ctx.check_cancelled()
        prospective = min(1., fraction + step)
        local_targets = values + prospective * changes
        equations = [(f'scan-axis-{i + 1}', expr, target)
                     for i, (expr, target) in enumerate(zip(expressions, local_targets, strict=True))]
        space = base.with_equations(equations)
        seed = positions
        if branch is not None:
            from scipy.spatial.transform import Rotation

            i, j, moving = branch
            axis = positions[j] - positions[i]
            axis /= np.linalg.norm(axis)
            relative = positions[moving] - positions[i]
            slope = float(np.vdot(expressions[0].gradient(positions)[moving], np.cross(axis, relative)))
            if abs(slope) > 1.:
                turn = (prospective - fraction) * changes[0] / slope
                seed = positions.copy()
                seed[moving] = Rotation.from_rotvec(turn * axis).apply(relative) + positions[i]
        attempts += 1
        try:
            trial = space.project(seed)
            displacement = float(np.linalg.norm(trial - positions, axis=1).max())
        except CoordinateError:
            displacement = math.inf
        if displacement <= maximum * (1. + 1e-10):
            positions, fraction = trial, prospective
            accepted += 1
            largest = max(largest, displacement)
            step = min(nominal, 1.4 * step)
        else:
            step *= .5
            if step <= 1e-7:
                break
    # The usual exact first-point relaxation remains available at the last
    # valid seed if this optional preparation could only approach the target.
    return positions, dict(method='bond-axis-rotation' if branch is not None else 'segmented-projection',
                           substeps=accepted, attempts=attempts, completed=fraction == 1.,
                           maximumAtomicDisplacementAngstrom=largest)


def run_scan(request, ctx):
    if request['algorithm'] in ('tric-rfo-scan', 'sqnm-scan', 'bfgs-scan', 'precon-exp-scan') or (request.get('parameters', {}).get('scanWarmStart') is True and request['algorithm'] in ('tric-scan','lbfgs-scan','fire2-scan')):
        from pes_opt_state import OptimizationPoint
        with OptimizationPoint(ctx) as point:
            return _run_scan(request, ctx, point)
    return _run_scan(request, ctx, None)


def _run_scan(request, ctx, warm_point):
    parameters = request['parameters']
    algorithm = request['algorithm']
    require(algorithm != 'sella-scan', 'Sella scan is available for historical result inspection only')
    sella = algorithm == 'sella-scan'
    tric = algorithm == 'tric-scan'
    projected = warm_point is not None or algorithm in ('lbfgs-scan', 'fire2-scan', 'tric-scan')
    require(sella or projected or algorithm == 'slsqp', 'Unsupported SCAN optimizer')
    require(ctx.constraints.geometry is None or algorithm in ('lbfgs-scan', 'fire2-scan', 'sqnm-scan', 'bfgs-scan', 'precon-exp-scan'),
            'Unsupported fixed-cell SCAN optimizer')
    if sella:
        require(parameters.get('executionProfile') == SELLA_PROFILE, 'Sella SCAN requires the pes-v222 execution profile')
    coordinate_system = parameters.get('coordinateSystem', 'ric') if sella else 'xyz'
    require(coordinate_system in ('xyz', 'ric'), 'Unsupported Sella coordinate system')
    definitions = parameters.get('axes', ())
    require(len(definitions) in (1, 2), 'SCAN requires one or two axes')
    steps = positive(parameters, 'maxSteps', 200 if algorithm == 'slsqp' else 500, integer=True)
    maximum = positive(parameters, 'maxStepAngstrom', .1) if projected else None
    threshold = atom_force_threshold(parameters, 'loose')
    previous = ctx.constraints.project(ctx.initial)
    tric_topology = None
    if tric:
        from pes_core import atom_numbers
        from pes_tric import TricTopology

        tric_topology = TricTopology(previous, atom_numbers(request), request['structure'].get('bonds'), scan=True)
    expressions = [coordinate_parameter(axis, ctx.coordinates, previous) for axis in definitions]
    axes = []
    for axis, expression in zip(definitions, expressions):
        ctx.constraints.require_variable(expression, previous)
        start, end = axis.get('start', expression.value(previous)), axis.get('end')
        require(type(start) in (float, int) and type(end) in (float, int)
                and math.isfinite(start) and math.isfinite(end), 'SCAN requires finite endpoints')
        points = positive(axis, 'points', 11, integer=True)
        require(points >= 2, 'SCAN axes require at least two endpoint-inclusive points')
        require(start != end, 'SCAN axis endpoints must differ')
        require(not expression.periodic or abs(end - start) / (points - 1) < 180,
                'A dihedral scan needs adjacent targets separated by less than 180 degrees')
        axes.append(np.linspace(start, end, points))
    if len(axes) == 2:
        jacobian = np.array([ctx.constraints.project_vector(previous, expression.gradient(previous)).ravel()
                             for expression in expressions])
        require(np.linalg.matrix_rank(jacobian / np.linalg.norm(jacobian, axis=1)[:, None]) == 2,
                'SCAN axes must be independent in the available constraint space')

    frames, records = [], []
    curvature = {}
    prior = None
    def keep_point(record):
        records.append(record)
        ctx.emit('scan-point', record)
    terminal, failure, starting_preparation = 'completed', None, None
    total = math.prod(len(axis) for axis in axes)
    ctx.emit('progress', dict(phase='scan', completed=0, total=total))
    for step, indices in enumerate(scan_sequence(axes)):
        targets = [float(axis[index]) for axis, index in zip(axes, indices)]
        record = dict(pointIndex=step, indices=list(indices), targets=targets, energyHartree=None, status='failed')
        try:
            ctx.check_cancelled()
            expressions = [expression.rebase(previous) for expression in expressions]
            equations = [(f'scan-axis-{i + 1}', expression, target)
                         for i, (expression, target) in enumerate(zip(expressions, targets))]
            space = ctx.constraints.with_equations(equations, reuse_point_geometry=True)
            def observe(_, __):
                ctx.emit('progress', dict(phase='scan', completed=step, total=total, pointIndex=step))
            if projected:
                seed = previous
                if warm_point is not None:
                    from pes_opt_state import prepare_opt_geometry
                    seed = prepare_opt_geometry(ctx, previous, space, maximum, previous_previous=prior,
                        scan_targets=list(zip(expressions, targets)) if ctx.constraints.geometry is None else ())
                elif step == 0 and ctx.constraints.geometry is None and algorithm in ('lbfgs-scan', 'tric-scan'):
                    seed, starting_preparation = prepare_scan_start(ctx, previous, expressions, targets, maximum)
                result = relax_projected(seed, ctx, space, steps, threshold, maximum, observe,
                                         algorithm.removesuffix('-scan'), tric_topology=tric_topology, point=warm_point, curvature=curvature,
                                         initial_projected=warm_point is not None, geometry_limits=four.thresholds(parameters, 'loose'))
            elif sella:
                result = relax_sella(previous, ctx, space, steps, threshold, observe,
                                     coordinate_system=coordinate_system)
            else:
                result = relax(previous, ctx, space, steps, threshold, observe, geometry_limits=four.thresholds(parameters, 'loose'))
            prior, previous = previous, result['positions']
            status = ('stopped' if result.get('stopped') else 'failed' if result.get('failed') else
                      'converged' if result['converged'] else 'unconverged')
            values = []
            for expression, target in zip(expressions, targets):
                value = expression.value(previous)
                if expression.periodic:
                    value = target + ((value - target + 180.) % 360. - 180.)
                values.append(value)
            point = frame(request, previous, result['energyHartree'], step, 'scan', 'scan', status,
                          converged=result['converged'], cv=values, cvTargets=targets, gridIndices=list(indices),
                          convergence=result['convergence'], optimizer=result['optimizer'])
            record.update(status=status, energyHartree=point['energyHartree'], actual=values, frameId=point['id'])
            if result.get('warning'):
                record['error' if result.get('failed') else 'warning'] = result['warning']
            if sella or projected:
                record['terminationReason'] = result['optimizer']['terminationReason']
                record['optimizer'] = result['optimizer']
            frames.append(point)
            ctx.emit('frame', point)
            if result.get('stopped'):
                keep_point(record)
                terminal = 'stopped'
                break
        except PesCancelled:
            keep_point(dict(record, status='stopped'))
            terminal = 'stopped'
            break
        except CoordinateError as error:
            record['error'] = error_details(error)
        except PesError as error:
            record['error'] = error_details(error)
            if not recoverable_geometry_error(error):
                failure = record['error']
                keep_point(record)
                terminal = 'partial' if frames else 'failed'
                break
        keep_point(record)
        ctx.emit('progress', dict(phase='scan', completed=len(records), total=total))

    processed_records = list(records)
    for step, indices in enumerate(scan_sequence(axes)):
        if step >= len(records):
            keep_point(dict(pointIndex=step, indices=list(indices),
                            targets=[float(axis[index]) for axis, index in zip(axes, indices)],
                            energyHartree=None, status='missing'))
    if terminal == 'completed' and any(record['status'] != 'converged' for record in records):
        terminal = 'partial' if frames else 'failed'
    provenance = dict(ctx.provenance(), optimizer=algorithm.removesuffix('-scan') if algorithm != 'slsqp' else 'scipy-slsqp',
                      traversal='ascending-first-axis-and-serpentine-second-axis',
                      continuation='last-feasible-geometry', pointCount=total,
                      forceThresholds={'fmaxHartreePerBohr': threshold},
                      coordinateUnits=[expression.unit for expression in expressions],
                      coordinateSystem='tric' if tric else coordinate_system, maxStepsPerPoint=steps,
                      convergencePreset=parameters.get('convergencePreset', 'loose'),
                      convergenceCriterion=('sella-max-atom-projected-force-and-exact-equalities' if sella else
                                            'max-atom-projected-force-and-exact-equalities'))
    if projected or algorithm == 'slsqp':
        provenance.update(convergenceThresholds=four.thresholds(parameters, 'loose'), convergenceCriterion=four.CRITERION)
        if frames and frames[-1].get('convergence', {}).get('convergenceChannel'):
            provenance['convergenceChannel'] = frames[-1]['convergence']['convergenceChannel']
    if warm_point is not None:
        provenance.update(continuation='projected-geometry-curvature-and-accepted-electronic-state',
                          prePullEvaluations=0, electronicTrialOwnership=warm_point.evidence())
        if algorithm == 'tric-rfo-scan':
            provenance['coordinateSystem'] = 'tric'
    if starting_preparation is not None:
        provenance['firstPointPreparation'] = starting_preparation
    if sella:
        used = any(record.get('optimizer', {}).get('initialized', False) for record in processed_records)
        provenance['optimizer'] = 'sella' if used else 'none'
        provenance.update(executionProfile=SELLA_PROFILE, optimizerVersion=version('sella'), order=0,
                          requestedOptimizer='sella', optimizerInitialized=used,
                          optimizerStepCount=sum(record.get('optimizer', {}).get('steps', 0) for record in processed_records),
                          nativeConstraintNormTolerance=SELLA_CMAX, nativeConstraintNormRole='diagnostic',
                          formalConstraintTolerance=CONSTRAINT_TOLERANCE,
                          constraintNormalization='one source unit per equation; fixed XYZ in angstrom')
    elif tric:
        provenance['optimizerVersion'] = version('scipy')
        provenance['fallbackPoints'] = sum(record.get('optimizer', {}).get('effectiveAlgorithm') == 'lbfgs-scan'
                                          for record in processed_records)
    elif algorithm == 'fire2-scan':
        provenance['optimizerVersion'] = version('ase')
    elif algorithm == 'slsqp':
        provenance['scipyVersion'] = version('scipy')
    return dict(frames=frames, series=[dict(id='scan', label='SCAN', frameIds=[row['id'] for row in frames])],
                points=processed_records, scanPoints=records, status=terminal, provenance=provenance,
                **({'error': failure} if failure else {}))


def _hessian_probe_values(geometry, columns, delta, ctx, *, batch_net):
    def displacements():
        for column in columns:
            for sign in (1., -1.):
                displaced = geometry.copy()
                displaced.flat[column] += sign * delta
                yield displaced

    pending = displacements()
    if not batch_net:
        for displaced in pending:
            yield ctx.evaluate(displaced)
        return

    from pes_net_protocol import MAX_BATCH_EG

    slots = []
    try:
        while batch := list(islice(pending, MAX_BATCH_EG)):
            ctx.check_cancelled()
            while len(slots) < len(batch):
                slots.append(ctx.new_node_id('hessian-probe'))
            outcomes = ctx.evaluate_many(list(zip(slots[:len(batch)], batch, strict=True)))
            require(len(outcomes) == len(batch), 'NET Hessian batch did not return every displaced gradient',
                    'PES_NET_HESSIAN')
            for outcome in outcomes:
                ctx.check_cancelled()
                if isinstance(outcome, Exception):
                    raise outcome
                yield outcome
    finally:
        for node_id in slots:
            ctx.release_node(node_id)


def _hessian_probe_jobs(columns):
    return [(f'hessian-column-{column}', int(column)) for column in columns]


def _pooled_hessian_probes(ctx, geometry, columns, delta, phase):
    pool = getattr(ctx, 'hessian_probe_pool', None)
    if pool is None or not len(columns):
        return None
    jobs = _hessian_probe_jobs(columns)

    def progress(completed_pairs, total_pairs):
        ctx.emit('progress', dict(phase=phase, completed=2 * completed_pairs, total=2 * total_pairs))

    progress(0, len(jobs))
    outcomes = pool.evaluate_displacements(geometry, jobs, delta, on_progress=progress)
    require(len(outcomes) == len(jobs), 'Hessian pool did not return all displacement pairs', 'PES_PATH_LANE')
    unavailable = False
    for outcome in outcomes:
        if isinstance(outcome, PesError) and outcome.code == 'PES_HESSIAN_SEED_UNAVAILABLE':
            unavailable = True
        elif isinstance(outcome, Exception):
            raise outcome
        else:
            require(isinstance(outcome, (tuple, list)) and len(outcome) == 2,
                    'Hessian pool returned an incomplete displacement pair', 'PES_PATH_LANE')
    if unavailable:
        ctx.hessian_probe_pool = None
        ctx.hessian_probe_unavailable = True
        return None
    require(pool.last_displacement_policy == ctx.displacement_probe_policy,
            'Hessian pool reported a different native displacement policy', 'PES_PATH_LANE')
    ctx.last_hessian.update(displacementSeedPolicy=pool.last_displacement_policy, displacementExecution='child-pool')
    return (value for pair in outcomes for value in pair)


def _local_hessian_probes(ctx, geometry, columns, delta, phase):
    from itertools import chain

    from pes_path_pool import _DISPLACEMENT_COUNTS, local_displacement_pairs

    counts = dict.fromkeys(_DISPLACEMENT_COUNTS, 0)
    pairs = local_displacement_pairs(ctx, geometry, _hessian_probe_jobs(columns), delta, counts)
    ctx.emit('progress', dict(phase=phase, completed=0, total=2 * len(columns)))
    try:
        first = next(pairs)
    except PesError as error:
        pairs.close()
        if error.code != 'PES_HESSIAN_SEED_UNAVAILABLE':
            raise
        ctx.local_hessian_probe = False
        ctx.hessian_probe_unavailable = True
        return None

    ctx.last_hessian.update(displacementSeedPolicy=ctx.displacement_probe_policy, displacementExecution='local-serial')

    def probes():
        with closing(pairs):
            try:
                for completed, pair in enumerate(chain((first,), pairs), start=1):
                    ctx.emit('progress', dict(phase=phase, completed=2 * completed, total=2 * len(columns)))
                    yield from pair
            finally:
                ctx.last_hessian.update(counts)

    return probes()


def prefers_native_hessian(ctx):
    space = getattr(ctx, 'constraints', None)
    return (ctx.request.get('method') == 'gfn2' and space is not None and space.geometry is None
            and len(space.free) == space.reference.size)


def physical_hessian(positions, ctx, phase, step=None):
    """Physical Cartesian Hessian in Eh/Bohr² on the requested Cartesian axes."""
    request = getattr(ctx, 'request', {})
    method = request.get('method')
    space = getattr(ctx, 'constraints', None)
    periodic = getattr(space, 'geometry', None) is not None
    needs_gradient_difference = (request.get('dispersion') is not None or
                                 (request.get('solvation') or {}).get('model') in ('delta-alpb', 'anysolv'))
    net_autograd = (method in NET_METHODS and not periodic and method not in ('pet-mad-1.6-xs', 'pet-mad-1.6-s', 'pet-omol-s')
                    and not needs_gradient_difference)
    if step is None:
        step = (DIFFERENCE_STEP_BOHR if net_autograd else
                positive(request.get('parameters', {}), 'hessianStepBohr', DIFFERENCE_STEP_BOHR))
    geometry = np.asarray(positions, dtype=float)
    columns = space.free if space is not None else np.arange(geometry.size)
    dimensions = len(columns)
    ctx.last_hessian = dict(derivativeMethod='central-unprojected-physical-gradient-difference',
                            displacementBohr=step, derivativeEvaluations=2 * dimensions,
                            nativeHessianCalls=0)
    provider = getattr(ctx, 'physical_hessian', None)
    native_first = provider is not None and prefers_native_hessian(ctx)
    if native_first:
        ctx.emit('progress', dict(phase=phase))
        result = provider(geometry, step)
        if result is not None:
            return result

    delta = step * BOHR_ANGSTROM
    pooled = _pooled_hessian_probes(ctx, geometry, columns, delta, phase)
    if getattr(ctx, 'local_hessian_probe', False) and dimensions:
        pooled = _local_hessian_probes(ctx, geometry, columns, delta, phase)
    seed_fallback = dimensions and getattr(ctx, 'hessian_probe_unavailable', False)
    if pooled is None and dimensions and provider is not None and not periodic and not native_first:
        ctx.emit('progress', dict(phase=phase))
        result = provider(geometry, step)
        if result is not None:
            matrix, asymmetry = result
            if dimensions < geometry.size and matrix.shape == (geometry.size, geometry.size):
                matrix = matrix[np.ix_(columns, columns)]
            require(matrix.shape == (dimensions, dimensions), 'Hessian does not match the selected Cartesian axes')
            if seed_fallback:
                ctx.last_hessian['displacementSeedFallback'] = 'PES_HESSIAN_SEED_UNAVAILABLE'
            return matrix, asymmetry
    hessian = np.empty((dimensions, dimensions))
    if pooled is None:
        if seed_fallback:
            ctx.last_hessian['displacementSeedFallback'] = 'PES_HESSIAN_SEED_UNAVAILABLE'
        ctx.emit('progress', dict(phase=phase, completed=0, total=2 * dimensions))
    batch_net = method in NET_METHODS and getattr(ctx, 'supports_evaluation_batch', False)
    # The paired displacement batch, unlike the initial single E/G probe,
    # measures the actual cost of the next PET curvature calculation.
    measure = (phase == 'final-frequency' and method == 'pet-mad-1.6-xs' and not periodic
               and batch_net and pooled is None and request.get('parameters', {}).get('adaptiveRelay'))
    if measure:
        batch_start = monotonic()
    probes = pooled if pooled is not None else _hessian_probe_values(geometry, columns, delta, ctx, batch_net=batch_net)
    with closing(probes):
        completed = 0
        for index in range(dimensions):
            gradients = []
            for _ in range(2):
                gradients.append(next(probes)['gradientHartreePerBohr'].ravel()[columns])
                completed += 1
                if pooled is None:
                    ctx.emit('progress', dict(phase=phase, completed=completed, total=2 * dimensions))
            ctx.check_cancelled()
            hessian[:, index] = (gradients[0] - gradients[1]) / (2 * step)
    asymmetry = float(np.max(np.abs(hessian - hessian.T), initial=0.))
    ctx.last_hessian['maximumRawAntisymmetryHartreePerBohr2'] = asymmetry
    if measure:
        ctx.last_hessian['gradientBatchSeconds'] = monotonic() - batch_start
    return .5 * (hessian + hessian.T), asymmetry


def hessian_for_optimizer(matrix, space):
    """Sella takes a full XYZ matrix. Frozen rows get no movable coupling."""
    dimensions = space.reference.size
    if matrix.shape == (dimensions, dimensions):
        return matrix
    require(matrix.shape == (len(space.free),) * 2, 'Hessian does not match the current Cartesian freedoms')
    full = np.zeros((dimensions, dimensions))
    full[np.ix_(space.free, space.free)] = matrix
    return full


def lagrangian_hessian(hessian, positions, gradient, space, *, active_only=False):
    """Remove the equality curvature from the physical Hessian before projection."""
    if not space.equations:
        return hessian
    _, jacobian = space.equations_at(positions)
    jacobian = jacobian[:, space.free] * BOHR_ANGSTROM
    multipliers = np.linalg.lstsq(jacobian.T, gradient.ravel()[space.free], rcond=None)[0]
    curvature = np.zeros_like(hessian)
    delta = DIFFERENCE_STEP_BOHR * BOHR_ANGSTROM
    for index, column in enumerate(space.free):
        plus, minus = positions.copy(), positions.copy()
        plus.flat[column] += delta
        minus.flat[column] -= delta
        derivative = space.equations_at(plus)[1] - space.equations_at(minus)[1]
        if active_only:
            derivative = derivative[:, space.free]
        curvature[:, index if active_only else column] = multipliers @ derivative * BOHR_ANGSTROM / (2 * DIFFERENCE_STEP_BOHR)
    return hessian - .5 * (curvature + curvature.T)


def vibrational_space(positions, masses, tangent, *, periodic=False):
    """Mass-weighted free tangent, with only allowed rigid motions removed."""
    from scipy.linalg import null_space, orth

    mass_sqrt = np.repeat(np.sqrt(masses), 3)
    free = orth(mass_sqrt[:, None] * tangent)
    motions = [np.broadcast_to(axis, positions.shape).ravel() for axis in np.eye(3)]
    if not periodic:
        center = np.average(positions, axis=0, weights=masses)
        relative = positions - center
        motions.extend(np.cross(axis, relative).ravel() for axis in np.eye(3))
    rigid = orth(mass_sqrt[:, None] * np.array(motions).T)
    residual = rigid - free @ (free.T @ rigid)
    _, singular_values, vt = np.linalg.svd(residual, full_matrices=False)
    permitted = rigid @ vt[singular_values < 1e-9].T
    vibration = free @ null_space(permitted.T @ free, rcond=1e-9) if permitted.shape[1] else free
    return vibration / mass_sqrt[:, None], permitted.shape[1]


def xtb_curvature_recipe(ctx, *, native_hessian=False, prospective=False):
    method = ctx.request['method']
    if method not in ('gfn0', 'gfn1', 'gfn2', 'gfnff'):
        return None
    evidence = ctx.provenance()
    if native_hessian:
        evidence = evidence.get('nativeAuxiliaryProvider') or evidence
        if evidence.get('engine') != 'native-xtb':
            return None
    provider = evidence.get('engine')
    required_digests = {
        'libxtb': ('librarySha256', 'manifestSha256'),
        'tblite': ('librarySha256',),
        'native-xtb': ('executableSha256', 'parameterDigest'),
    }.get(provider)
    identity = evidence.get('engineIdentity')
    if (not required_digests or not isinstance(identity, dict) or any(
            not isinstance(identity.get(key), str) or not re.fullmatch(r'[0-9a-f]{64}', identity[key])
            for key in required_digests)):
        return None
    settings_key = 'requestedElectronicSettings' if provider == 'native-xtb' else 'providerSettings'
    settings = evidence.get(settings_key) or {}
    if prospective and native_hessian:
        settings = dict(accuracy=electronic_accuracy(ctx.request, hessian=True),
                        electronicTemperatureK=ctx.request.get('parameters', {}).get('electronicTemperatureK', 300.))
    accuracy = settings.get('accuracy')
    if type(accuracy) not in (int, float) or not math.isfinite(accuracy) or accuracy <= 0.:
        return None
    temperature = settings.get('electronicTemperatureK')
    if method in ('gfn1', 'gfn2') and (
            type(temperature) not in (int, float) or not math.isfinite(temperature) or temperature < 0.):
        return None
    return dict(provider=provider, engineIdentity={key: identity[key] for key in required_digests},
                accuracy=accuracy, electronicTemperatureK=temperature)


def harmonic_result(positions, raw, hessian, asymmetry, ctx, frame_id):
    from ase.data import atomic_masses
    from scipy.constants import physical_constants, speed_of_light

    space = ctx.constraints
    periodic = space.geometry is not None
    active_only = hessian.shape != (positions.size,) * 2
    require(not active_only or hessian.shape == (len(space.free),) * 2,
            'Hessian does not match the current Cartesian freedoms')
    tangent = space.tangent(positions)
    lagrangian = lagrangian_hessian(hessian, positions, raw['gradientHartreePerBohr'], space, active_only=active_only)
    mass_basis, rigid_modes = vibrational_space(positions, atomic_masses[atom_numbers(ctx.request)], tangent,
                                                periodic=periodic)
    active_basis = mass_basis[space.free] if active_only else mass_basis
    active_tangent = tangent[space.free] if active_only else tangent
    weighted = active_basis.T @ lagrangian @ active_basis
    eigenvalues, eigenvectors = np.linalg.eigh(weighted)
    eh = physical_constants['Hartree energy'][0]
    bohr = physical_constants['Bohr radius'][0]
    amu = physical_constants['atomic mass constant'][0]
    cm_factor = np.sqrt(eh / (amu * bohr**2)) / (2 * np.pi * speed_of_light * 100)
    frequencies = []
    for index, eigenvalue in enumerate(eigenvalues):
        displacements = (mass_basis @ eigenvectors[:, index]).reshape(-1, 3)
        norm = np.linalg.norm(displacements)
        frequencies.append(dict(mode=index + 1, wavenumberCm1=float(np.sign(eigenvalue) * np.sqrt(abs(eigenvalue)) * cm_factor),
                                imaginary=bool(eigenvalue < 0), displacements=(displacements / norm).tolist()))
    evidence = dict(
        atomIds=list(ctx.atom_ids),
        frameId=frame_id,
        geometryAngstrom=positions.tolist(),
        matrixHartreePerBohr2=hessian.tolist(),
        projectedMatrixHartreePerBohr2=(active_tangent.T @ lagrangian @ active_tangent).tolist(),
        projectedDegreesOfFreedom=tangent.shape[1],
        vibrationalDegreesOfFreedom=len(frequencies),
        removedRigidModes=rigid_modes,
        imaginaryCount=sum(mode['imaginary'] for mode in frequencies),
        constraintCurvatureApplied=bool(space.equations),
        constraints=space.residuals(positions),
        frozenAtomIds=[atom_id for atom_id, fixed in zip(ctx.atom_ids, space.frozen) if fixed],
    )
    if active_only:
        evidence['space'] = dict(kind='cartesian-active', activeDofs=space.free.tolist())
    elif periodic:
        evidence['space'] = dict(kind='cartesian-full')
    if periodic:
        evidence['cell'] = ctx.request['structure']['cell']
    evidence.update(getattr(ctx, 'last_hessian', None) or dict(
        derivativeMethod='central-unprojected-physical-gradient-difference',
        displacementBohr=DIFFERENCE_STEP_BOHR, maximumRawAntisymmetryHartreePerBohr2=asymmetry))
    recipe = xtb_curvature_recipe(ctx, native_hessian=evidence['derivativeMethod'] == 'native-xtb-unprojected-hessian.out')
    if recipe is not None:
        evidence['xtbCurvature'] = recipe
    return evidence, frequencies


def run_hessian(request, ctx):
    positions = ctx.initial.copy()
    require(constraint_valid(ctx.constraints, positions), 'Selected Hessian frame does not satisfy the global constraints')
    frames = []
    try:
        raw = ctx.evaluate(positions)
        item = frame(request, positions, raw['energyHartree'], 0, 'hessian', 'hessian', 'evaluated',
                     convergence=convergence(positions, raw['gradientHartreePerBohr'], ctx.constraints))
        frames.append(item)
        ctx.emit('frame', item)
        matrix, asymmetry = physical_hessian(positions, ctx, 'hessian')
        hessian, frequencies = harmonic_result(positions, raw, matrix, asymmetry, ctx, item['id'])
        return dict(frames=frames, status='completed', hessian=hessian, frequencies=frequencies,
                    provenance=dict(ctx.provenance(), stationarity='not-inferred-from-hessian'))
    except PesCancelled:
        return dict(frames=frames, status='stopped', provenance=ctx.provenance())
    except (PesError, CoordinateError) as error:
        return dict(frames=frames, status='partial' if frames else 'failed',
                    provenance=ctx.provenance(), error=error_details(error))


def ase_atoms(ctx, positions, *, evaluate=None):
    from ase import Atoms
    from ase.calculators.calculator import Calculator, all_changes

    class PhysicalCalculator(Calculator):
        implemented_properties = ['energy', 'forces']

        def calculate(self, atoms=None, properties=None, system_changes=all_changes):
            super().calculate(atoms, properties, system_changes)
            raw = (ctx.evaluate if evaluate is None else evaluate)(self.atoms.positions)
            self.results = dict(energy=raw['energyHartree'] * HARTREE_EV,
                                forces=-raw['gradientHartreePerBohr'] * HARTREE_EV / BOHR_ANGSTROM)

    cell = ctx.request['structure'].get('cell')
    atoms = Atoms(numbers=atom_numbers(ctx.request), positions=positions,
                  **(dict(cell=cell['vectors'], pbc=cell['pbc']) if cell else {}))
    atoms.calc = PhysicalCalculator()
    return atoms


class _TorchPackageFinder:
    """Ignore data-only torch directories in the isolated solver interpreter."""

    @staticmethod
    def find_spec(fullname, path=None, target=None):
        if fullname == 'torch':
            spec = PathFinder.find_spec(fullname, path)
            if spec is not None and spec.origin is None and spec.submodule_search_locations is not None:
                raise ModuleNotFoundError('PyTorch is not installed in the solver interpreter', name='torch')
        return None


def prepare_sella_runtime():
    current = sys.modules.get('torch')
    if current is not None and isinstance(getattr(current, '__loader__', None), NamespaceLoader):
        del sys.modules['torch']
    if _TorchPackageFinder not in sys.meta_path:
        sys.meta_path.insert(0, _TorchPackageFinder)


def sella_optimizer(ctx, atoms, algorithm, strategy, maximum, *, space=None,
                    coordinate_system='xyz', order=1, modern=False):
    prepare_sella_runtime()
    from sella import Sella
    from sella.internal import Constraints
    from sella.optimize.restricted_step import BaseRestrictedStep
    space = ctx.constraints if space is None else space
    require(coordinate_system in ('xyz', 'ric'), 'Unsupported Sella coordinate system')
    constraints = Constraints(atoms)
    for index in np.flatnonzero(space.frozen):
        constraints.fix_translation(int(index))
    centroid_fixed = False
    for _, expression, target in space.equations:
        if isinstance(expression, CentroidComponent):
            centroid_fixed = True
            constraints.fix_translation(expression.indices, dim=expression.component, target=target)
            continue
        if modern or any(np.any(offsets) for offsets in expression.offsets.values()):
            expression = expression.rebase(atoms.positions)
            if expression.periodic:
                current = expression.value(atoms.positions)
                target = current + ((target - current + 180.) % 360. - 180.)
            constraints.fix_other(expression.sella_coordinate(), target=target)
            continue
        kind, indices = expression.definitions[expression.root[1]]
        constrain = {'B': constraints.fix_bond, 'A': constraints.fix_angle, 'D': constraints.fix_dihedral}[kind]
        constrain(indices, target=target, mic=False)

    class CartesianRadius(BaseRestrictedStep):
        """The same per-atom Cartesian trust metric in XYZ and RIC."""
        def cons(self, step, derivative=None):
            if self.pes.int is not None:
                inverse = self.pes._get_Binv()
                cartesian = (inverse @ step)[:atoms.positions.size].reshape(-1, 3)
                change = None if derivative is None else (inverse @ derivative)[:atoms.positions.size].reshape(-1, 3)
            else:
                cartesian = step.reshape(-1, 3)
                change = None if derivative is None else derivative.reshape(-1, 3)
            lengths = np.linalg.norm(cartesian, axis=1)
            index = int(np.argmax(lengths))
            value = float(lengths[index])
            return value if change is None else (value, float(cartesian[index] @ change[index] / max(value, 1e-14)))

    class ConstrainedSella(Sella):
        def _should_diagonalize(self):
            return strategy == 'auto' and super()._should_diagonalize()

        def step(self):
            self.delta = min(self.delta, maximum)
            proposal, magnitude = self._predict_step()
            diagonalize = self._should_diagonalize()
            self._record_diagonalization(diagonalize)
            original_set_x = self.pes.set_x
            accepted = {}

            def set_accepted_x(target):
                if self.pes.int is None:
                    before = self.pes.get_x().reshape(-1, 3)
                    corrected = bounded_move(space, before, target.reshape(-1, 3), maximum)
                    result = original_set_x(corrected.ravel())
                else:
                    origin = self.pes.get_x().copy()
                    before = atoms.positions.copy()
                    dummy = self.pes.dummies.positions.copy()
                    difference = target - origin
                    last_error = None
                    for attempt in range(30):
                        atoms.positions = before.copy()
                        self.pes.dummies.positions = dummy.copy()
                        try:
                            result = original_set_x(origin + difference * .5**attempt)
                            after = space.project(atoms.positions)
                            if not np.isfinite(after).all() or np.linalg.norm(after - before, axis=1).max() > maximum * (1 + 1e-10):
                                continue
                            if not np.array_equal(after, atoms.positions):
                                # Same secant convention as InternalPES's own
                                # exact-manifold projection: include its IC
                                # displacement, keeping native ODE transport.
                                q_before = self.pes.get_x().copy()
                                atoms.positions = after
                                correction = self.pes.wrap_dx(self.pes.get_x() - q_before, origin=q_before)
                                result = result[0], result[1] + correction, result[2]
                            break
                        except (CoordinateError, np.linalg.LinAlgError) as error:
                            last_error = error
                    else:
                        atoms.positions = before
                        self.pes.dummies.positions = dummy
                        raise CoordinateError('Could not retract the RIC step within the Cartesian displacement bound') from last_error
                accepted.update(step=np.array(result[0], copy=True), magnitude=float(np.linalg.norm(atoms.positions - before, axis=1).max()))
                return result

            self.pes.set_x = set_accepted_x
            try:
                ratio = self.pes.kick(proposal, False)
            finally:
                self.pes.set_x = original_set_x
            if diagonalize:
                self.pes.diag(**self.diagkwargs)
            if modern and self.pes.int is not None and self._maybe_rebuild_bad_internals():
                return
            self._update_trust_radius(ratio, accepted.get('step', proposal) if modern else proposal,
                                      accepted.get('magnitude', magnitude) if modern else magnitude)

    rigid_gauge = not np.any(space.frozen) and not centroid_fixed
    gauge = (dict(proj_trans=rigid_gauge, proj_rot=rigid_gauge and not np.any(atoms.pbc))
             if coordinate_system == 'xyz' else {})
    optimizer = ConstrainedSella(atoms, logfile=None, order=order, method=algorithm, constraints=constraints,
                                internal=coordinate_system == 'ric', rs='mis' if coordinate_system == 'ric' else 'ras',
                                delta0=maximum, max_cpu_threads=ctx.request.get('threads', 1), **gauge)
    if modern:
        optimizer.rs = CartesianRadius
    return optimizer


def sella_curvature_seed(optimizer, positions):
    pes = optimizer.pes
    basis = pes.get_Ufree()
    if basis.shape[1] == 0 or pes.get_H().B is None:
        return None
    axes = pes.get_HL_projected(basis).evecs
    if axes is None or not axes.shape[1]:
        return None
    direction = basis @ axes[:, 0]
    if pes.int is not None:
        direction = (pes._get_Binv() @ direction)[:positions.size]
    return direction if np.isfinite(direction).all() and np.linalg.norm(direction) > 1e-10 else None


def sella_convergence(optimizer, positions, raw, space, threshold, displacement=None, *, inclusive=False):
    """Actual Sella max-atom force plus the original per-equation contract.

    The native cmax is a norm of residuals, and is recorded as a diagnostic;
    it cannot accumulate many individually valid equalities into a stricter
    undeclared stop rule. Formal equalities keep their original Å/degree/etc.
    tolerances and fixed XYZ are checked exactly.
    """
    native = optimizer.pes.converged(threshold * HARTREE_EV / BOHR_ANGSTROM, cmax=SELLA_CMAX)
    metrics = convergence(positions, raw['gradientHartreePerBohr'], space, displacement)
    fmax = float(native[1]) * BOHR_ANGSTROM / HARTREE_EV
    metrics.update(sellaMaxAtomForceHartreePerBohr=fmax,
                   sellaNativeConstraintResidualNorm=float(native[2]),
                   sellaNativeConverged=bool(native[0]))
    metrics['fmaxHartreePerBohr'] = threshold
    within_threshold = fmax <= threshold if inclusive else fmax < threshold
    return metrics, bool(metrics['constraintsSatisfied'] and np.isfinite(fmax) and within_threshold)


def relax_sella(positions, ctx, space, max_steps, threshold, observe=None, *, coordinate_system='ric'):
    """One finite order=0 run. Its last valid E/G can seed the next point."""
    start = space.project(positions)
    if not np.isfinite(start).all() or not constraint_valid(space, start):
        raise CoordinateError('Sella SCAN initial geometry did not satisfy exact constraints')
    raw = ctx.evaluate(start)
    best = [start.copy(), raw]
    metadata = dict(name='sella', version=version('sella'), order=0, coordinateSystem=coordinate_system,
                    steps=0, success=False, terminationReason='step-limit', initialized=False)
    metrics = convergence(start, raw['gradientHartreePerBohr'], space)
    optimized = False
    try:
        atoms = ase_atoms(ctx, start)
        with sella_optimizer(ctx, atoms, 'qn', 'auto', .1, space=space,
                             coordinate_system=coordinate_system, order=0, modern=True) as optimizer:
            metadata['initialized'] = True
            for index in range(max_steps + 1):
                ctx.check_cancelled()
                current = atoms.positions.copy()
                if not np.isfinite(current).all() or not constraint_valid(space, current):
                    raise CoordinateError('Sella SCAN geometry did not satisfy exact constraints')
                raw = ctx.evaluate(current)
                metrics, optimized = sella_convergence(optimizer, current, raw, space, threshold,
                                                       inclusive=True)
                best[:] = current.copy(), raw
                metadata.update(steps=index, success=optimized)
                if optimized:
                    metadata['terminationReason'] = 'converged'
                    break
                if index == max_steps:
                    break
                optimizer.step()
                optimizer.nsteps += 1
                accepted = atoms.positions.copy()
                if np.isfinite(accepted).all() and constraint_valid(space, accepted):
                    accepted_raw = ctx.evaluate(accepted)
                    best[:] = accepted.copy(), accepted_raw
                    if observe:
                        observe(accepted, accepted_raw)
                if np.array_equal(accepted, current):
                    metadata.update(steps=index + 1, terminationReason='no-feasible-step')
                    break
    except (CoordinateError, PesError, np.linalg.LinAlgError) as error:
        metadata.update(success=False, terminationReason='user-stopped' if isinstance(error, PesCancelled) else 'local-error', message=str(error))
        if isinstance(error, PesCancelled):
            return dict(positions=best[0], energyHartree=best[1]['energyHartree'], convergence=convergence(best[0], best[1]['gradientHartreePerBohr'], space),
                        converged=False, stopped=True, optimizer=metadata)
        if isinstance(error, PesError) and not recoverable_geometry_error(error):
            raise
        return dict(positions=best[0], energyHartree=best[1]['energyHartree'], convergence=convergence(best[0], best[1]['gradientHartreePerBohr'], space),
                    converged=False, failed=True, warning=error_details(error), optimizer=metadata)
    return dict(positions=best[0], energyHartree=best[1]['energyHartree'], convergence=metrics,
                converged=optimized, optimizer=metadata)


def attach_constraints(atoms, space, maximum=None):
    from ase.constraints import FixConstraint

    class ExactProjection(FixConstraint):
        def get_removed_dof(self, atoms):
            return atoms.positions.size - space.tangent(atoms.positions).shape[1]

        def adjust_positions(self, atoms, positions):
            if maximum is None:
                positions[:] = space.project(positions)
            else:
                positions[:] = bounded_move(space, atoms.positions, positions, maximum)

        def adjust_forces(self, atoms, forces):
            forces[:] = space.project_vector(atoms.positions, forces)

        def copy(self):
            return ExactProjection()

    atoms.set_constraint(ExactProjection())


def dimer_optimizer(ctx, atoms, maximum, resources):
    from ase.mep import DimerControl, MinModeAtoms, MinModeTranslate
    space = ctx.constraints
    attach_constraints(atoms, space)
    seed = ctx.request['parameters'].get('seed', 1)
    require(type(seed) is int and 0 <= seed < 2**32, 'Dimer seed must be an unsigned 32-bit integer')
    basis = space.tangent(atoms.positions)
    modes, _ = vibrational_space(atoms.positions, atoms.get_masses(), basis,
                                 periodic=ctx.constraints.geometry is not None)
    require(modes.shape[1] > 0, 'Dimer has no movable nonrigid degree of freedom')
    mode = modes @ np.random.default_rng(seed).normal(size=modes.shape[1])
    mode = (mode / np.linalg.norm(mode)).reshape(-1, 3)
    control = resources.enter_context(DimerControl(logfile=None, eigenmode_logfile=None,
                                                    maximum_translation=maximum, max_num_rot=12))
    dimer = MinModeAtoms(atoms, control=control, eigenmodes=[mode], random_seed=seed)
    optimizer = resources.enter_context(MinModeTranslate(dimer, logfile=None))

    def step():
        before = atoms.positions.copy()
        current_mode = space.project_vector(before, dimer.get_eigenmode())
        length = np.linalg.norm(current_mode)
        require(length > 1e-14, 'Dimer mode vanished in the current constraint space')
        dimer.set_eigenmode(current_mode / length)
        optimizer.step()
        atoms.positions = bounded_move(space, before, atoms.positions, maximum)
        return dict(curvatureEvPerAngstrom2=float(dimer.get_curvature()))
    return step


def climbing_optimizer(ctx, atoms, maximum, threshold, resources):
    from ase.optimize import BFGS
    space = ctx.constraints
    expression = coordinate_parameter(ctx.request['parameters'], ctx.coordinates, atoms.positions)
    space.require_variable(expression, atoms.positions)
    target = expression.value(atoms.positions)
    climb = resources.enter_context(BFGS(atoms, logfile=None, maxstep=maximum))
    relaxer = None

    def step():
        nonlocal expression, target, relaxer
        before = atoms.positions.copy()
        expression = expression.rebase(before)
        local_space = space.with_equations([('climb', expression, target)])
        if relaxer is None:
            relaxer = BFGS(atoms, logfile=None, maxstep=maximum)
        raw = ctx.evaluate(before)
        raw_gradient = raw['gradientHartreePerBohr']
        if not atom_force_convergence(before, raw, local_space, threshold)[1]:
            attach_constraints(atoms, local_space, maximum)
            relaxer.step()
            return dict(climbStage='orthogonal-relaxation', cv=[expression.value(atoms.positions)])

        direction = space.project_vector(before, expression.gradient(before))
        size = np.linalg.norm(direction)
        require(size > 1e-12, 'Climbing coordinate is fixed at the current geometry')
        direction /= size
        climb_gradient = -float(np.sum(raw_gradient * direction)) * direction * HARTREE_EV / BOHR_ANGSTROM
        if np.linalg.norm(climb_gradient) <= 1e-14:
            return dict(climbStage='ascent', cv=[target])
        proposed, lengths = climb.prepare_step(before.ravel(), climb_gradient.ravel())
        proposed = climb.determine_step(proposed, lengths).reshape(-1, 3)
        # The uphill optimizer's accumulated inverse curvature can couple
        # Cartesian components. Its motion is restricted to the current CV.
        proposed = float(np.sum(proposed * direction)) * direction
        atoms.positions = bounded_move(space, before, before + proposed, maximum)
        expression = expression.rebase(atoms.positions)
        target = expression.value(atoms.positions)
        relaxer.close()
        relaxer = None
        return dict(climbStage='ascent', cv=[target])

    def close():
        if relaxer is not None:
            relaxer.close()
    resources.callback(close)
    return step


def run_ts(request, ctx):
    if request['parameters'].get('adaptiveRelay') is True:
        from pes_relay import run_ts_relay
        return run_ts_relay(request, ctx, run_ts)
    from pes_ts_core import ALGORITHMS, run as run_native_ts
    if request['algorithm'] in (*ALGORITHMS, 'auto-ts'):
        return run_native_ts(request,ctx)
    parameters = request['parameters']
    algorithm = request['algorithm']
    is_sella = algorithm in ('prfo', 'rfo', 'qn')
    modern = is_sella and parameters.get('executionProfile') == SELLA_PROFILE
    coordinate_system = parameters.get('coordinateSystem', 'xyz') if modern else 'xyz'
    require(coordinate_system in ('xyz', 'ric'), 'Unsupported Sella coordinate system')
    require(is_sella or algorithm in ('dimer', 'climb'), 'Unsupported transition-state algorithm')
    strategy = parameters.get('hessianStrategy', 'calcfc' if is_sella else 'auto')
    require(strategy in ('auto', 'calcfc', 'recalcfc'), 'Unsupported iterative Hessian strategy')
    require(is_sella or strategy == 'auto', 'This TS algorithm consumes automatic curvature estimates only')
    recalc = positive(parameters, 'recalcInterval', 5, integer=True) if strategy == 'recalcfc' else None
    max_steps = positive(parameters, 'maxSteps', 500, integer=True)
    maximum = positive(parameters, 'maxStepAngstrom', .10)
    threshold = atom_force_threshold(parameters, 'normal')
    positions = ctx.constraints.project(ctx.initial)
    require(ctx.constraints.tangent(positions).shape[1] > 0, 'TS has no movable coordinate')
    initial_projected = not np.array_equal(positions, ctx.initial)
    frames = []
    hessian_events = []
    hessian = frequencies = failure = None
    terminal, identification = 'partial', 'geometry-unconverged'
    optimized = False
    exact = None
    stationary_verification = None
    optimizer_name = {'dimer': 'ase-improved-dimer', 'climb': 'ase-bfgs-generalized-coordinate-climb'}.get(algorithm, 'sella')
    optimizer_version = None
    optimizer_initialized = False
    try:
        with ExitStack() as resources:
            raw = ctx.evaluate(positions)
            legacy = parameters.get('convergenceModel') == 'legacy-atom-force'
            previous_energy = None

            def four_convergence(current, evaluated, displacement, step_index):
                limits = four.thresholds(parameters)
                metrics, ready = four.check_point(
                    ctx, ctx.constraints, current, evaluated, displacement,
                    limits, step_index, previous_energy, ts=True
                )
                channel = metrics.pop('pendingTsConvergenceChannel', None)
                if channel:
                    from pes_opt_state import OptimizationPoint
                    from pes_ts_core import lowest_modes
                    seed = sella_curvature_seed(optimizer, current) if is_sella and optimizer_initialized and optimizer.initialized else None
                    with OptimizationPoint(ctx) as node:
                        node.start(current)
                        estimate = lowest_modes(ctx, node, current, evaluated, count=1, seed=seed)
                    lowest = estimate['eigenvalues'][0]
                    metrics['lowestCurvatureHartreePerBohr2'] = lowest
                    metrics['negativeCurvatureVerification'] = 'sella-seeded-lanczos' if seed is not None else 'lanczos-ritz'
                    if lowest < 0.0:
                        metrics['convergenceChannel'] = channel
                        ready = True
                return metrics, ready

            initial_metrics = convergence(positions, raw['gradientHartreePerBohr'], ctx.constraints)
            initial_ready = False
            if not legacy:
                initial_metrics, initial_ready = four_convergence(positions, raw, None, 0)
            item = frame(request, positions, raw['energyHartree'], 0, 'ts', 'ts',
                         'converged' if initial_ready else 'evaluated', convergence=initial_metrics,converged=initial_ready)
            frames.append(item)
            ctx.emit('frame', item)
            atoms = ase_atoms(ctx, positions)
            if is_sella:
                optimizer_version = version('sella')
                optimizer = resources.enter_context(sella_optimizer(ctx, atoms, algorithm, strategy, maximum,
                                                                    coordinate_system=coordinate_system, modern=modern))
                optimizer_initialized = True

                def install_hessian(step):
                    nonlocal exact
                    matrix, asymmetry = physical_hessian(atoms.positions, ctx, 'initial-hessian' if step == 0 else 'recalculate-hessian')
                    optimizer.pes.get_g()
                    installed = hessian_for_optimizer(matrix, ctx.constraints) * HARTREE_EV / BOHR_ANGSTROM**2
                    if optimizer.pes.int is not None:
                        # Sella performs B^-T (Hcart - internal curvature) B^-1
                        # and reconstructs the redundant internal subspace.
                        installed = optimizer.pes._convert_cartesian_hessian_to_internal(installed)
                    optimizer.pes.get_H().set_B(installed)
                    optimizer.pes.first_diag = False
                    optimizer.initialized = True
                    derivative = dict(ctx.last_hessian)
                    cache = getattr(ctx, '_relay_start_hessian', None)
                    if step == 0 and cache is not None:
                        cache.remember(atoms.positions, matrix, asymmetry, derivative)
                    exact = (atoms.positions.copy(), matrix, asymmetry, derivative)
                    hessian_events.append(dict(step=step, use='sella-curvature-reset',
                                               optimizerCoordinates=coordinate_system,
                                               cartesianHessianTransformed=optimizer.pes.int is not None, **derivative))

                if strategy != 'auto':
                    install_hessian(0)

                def step():
                    optimizer.step()
                    optimizer.nsteps += 1
                    return {}
            else:
                optimizer_version = version('ase')
                if algorithm == 'dimer':
                    step = dimer_optimizer(ctx, atoms, maximum, resources)
                else:
                    step = climbing_optimizer(ctx, atoms, maximum, threshold, resources)

            def current_convergence(current, evaluated, displacement=None, step_index=0):
                if not legacy:
                    return four_convergence(current, evaluated, displacement, step_index)
                if is_sella:
                    return sella_convergence(optimizer, current, evaluated, ctx.constraints, threshold, displacement)
                return atom_force_convergence(current, evaluated, ctx.constraints, threshold, displacement)

            for index in range(1, max_steps + 1):
                ctx.check_cancelled()
                before = atoms.positions.copy()
                if index == 1:
                    raw_before = ctx.evaluate(before)
                    check, ready = (current_convergence(before,raw_before) if legacy else (initial_metrics,initial_ready))
                    if ready:
                        positions, raw = before, raw_before
                        stationary_verification, optimized = check, True
                        identification = 'frequency-incomplete'
                        break
                previous_energy = raw_before['energyHartree'] if index == 1 else raw['energyHartree']
                optimizer_details = step()
                positions = atoms.positions.copy()
                require(np.isfinite(positions).all() and constraint_valid(ctx.constraints, positions),
                        'TS trial did not satisfy the frozen coordinates and internal constraints')
                raw = ctx.evaluate(positions)
                metrics, optimized = current_convergence(positions, raw, positions - before, index)
                if is_sella and (coordinate_system == 'xyz' or modern):
                    metrics['trustRadiusAngstrom'] = float(optimizer.delta)
                if optimized:
                    identification = 'frequency-incomplete'
                if np.array_equal(positions, before):
                    stationary_verification = metrics
                    if not optimized:
                        failure = dict(code='PES_TS_NO_GEOMETRY_STEP',
                                       message='The TS optimizer could not produce another feasible displacement')
                    break
                item = frame(request, positions, raw['energyHartree'], index, 'ts', 'ts',
                             'converged' if optimized else 'accepted', converged=optimized,
                             convergence=metrics, **optimizer_details)
                frames.append(item)
                ctx.emit('frame', item)
                ctx.emit('progress', dict(phase='ts', acceptedSteps=index, maximumSteps=max_steps))
                if recalc and index % recalc == 0:
                    install_hessian(index)
                if optimized:
                    break

            if optimized:
                identification = 'frequency-incomplete'
                if parameters.get('fullFrequencyVerification', True) is False:
                    from pes_opt_state import OptimizationPoint
                    from pes_ts_core import lowest_modes
                    with OptimizationPoint(ctx) as node:
                        node.start(positions)
                        quick_modes=lowest_modes(ctx,node,positions,raw)
                else:
                    if exact is not None and np.array_equal(exact[0], positions):
                        matrix, asymmetry, derivative = exact[1:]
                        ctx.last_hessian = derivative
                        hessian_events.append(dict(step=item['step'], use='final-frequency-reused-physical-hessian',
                                                   derivativeMethod=derivative['derivativeMethod'],
                                                   derivativeEvaluations=0, nativeHessianCalls=0))
                    else:
                        matrix, asymmetry = physical_hessian(positions, ctx, 'final-frequency')
                        hessian_events.append(dict(step=item['step'], use='final-frequency', **ctx.last_hessian))
                    hessian, frequencies = harmonic_result(positions, raw, matrix, asymmetry, ctx, item['id'])
                    count = hessian['imaginaryCount']
                    identification = 'minimum' if count == 0 else 'first-order-saddle' if count == 1 else 'higher-order-saddle'
                terminal = 'completed'
    except PesCancelled:
        terminal = 'stopped'
    except (PesError, CoordinateError, ImportError, RuntimeError, np.linalg.LinAlgError) as error:
        terminal = 'partial' if frames else 'failed'
        failure = error_details(error)

    result = dict(frames=frames, series=[dict(id='ts', label='TS', frameIds=[row['id'] for row in frames])],
                  status=terminal, converged=optimized, stationaryPoint=identification,
                  provenance=dict(ctx.provenance(), optimizer=optimizer_name, optimizerVersion=optimizer_version,
                                  algorithm=algorithm, hessianStrategy=strategy, recalcInterval=recalc,
                                  hessianEvents=hessian_events, inputProjectedToConstraints=initial_projected,
                                  maxSteps=max_steps, maxStepAngstrom=maximum,
                                  convergenceThresholds={'fmaxHartreePerBohr': threshold},
                                  convergencePreset=parameters.get('convergencePreset', 'normal'),
                                  convergenceCriterion=('sella-max-atom-projected-force-and-exact-equalities' if is_sella else
                                                        'max-atom-projected-force-and-exact-equalities'),
                                  convergenceCoordinates='constraint-tangent-cartesian'))
    if 'quick_modes' in locals():
        result['provenance'].update(verificationMode='lanczos-3mode-check',lowestModes=quick_modes)
    elif hessian is not None:
        result['provenance']['verificationMode']='full-hessian'
    if parameters.get('convergenceModel') != 'legacy-atom-force':
        result['provenance'].update(convergenceThresholds=four.thresholds(parameters), convergenceCriterion=four.CRITERION)
        metrics = stationary_verification or (frames[-1].get('convergence') if frames else {}) or {}
        if metrics.get('convergenceChannel'):
            result['provenance']['convergenceChannel'] = metrics['convergenceChannel']
    if modern:
        result['provenance']['optimizer'] = 'sella' if optimizer_initialized else 'none'
        result['provenance'].update(executionProfile=SELLA_PROFILE, coordinateSystem=coordinate_system, order=1,
                                    requestedOptimizer='sella', optimizerInitialized=optimizer_initialized,
                                    nativeConstraintNormTolerance=SELLA_CMAX, nativeConstraintNormRole='diagnostic',
                                    formalConstraintTolerance=CONSTRAINT_TOLERANCE,
                                    constraintNormalization='one source unit per equation; fixed XYZ in angstrom')
    if algorithm == 'dimer':
        result['provenance']['maximumDimerRotations'] = 12
    if hessian is not None:
        result.update(hessian=hessian, frequencies=frequencies)
    if stationary_verification is not None:
        result['stationaryVerification'] = dict(stationary_verification, frameId=frames[-1]['id'])
    if failure:
        result['error'] = failure
    return result


def run(request, ctx):
    operation = request['operation']
    require(operation in ('scan', 'ts', 'hessian'), 'Unexpected scan or TS operation')
    if operation == 'scan':
        return run_scan(request, ctx)
    driver = run_hessian if operation == 'hessian' else run_ts
    return run_with_hessian_probes(request, ctx, driver)


def run_with_hessian_probes(request, ctx, driver):
    lanes = request.get('parameters', {}).get('xtbBatchParallelism')
    columns = len(ctx.constraints.free)
    if request['method'] in NET_METHODS or not columns:
        return driver(request, ctx)
    # Four one-thread children beat the four-thread parent from 90 active
    # axes in the half-frozen tests, including startup and shutdown. The 60-axis
    # cold result was close; other lane counts keep their existing cutoff.
    pool_cutoff = 90 if lanes == 4 else 150
    local = lanes is None or lanes == 1 or columns < pool_cutoff
    if local and ctx.displacement_probe_policy is not None:
        ctx.local_hessian_probe = True
        ctx.hessian_probe_unavailable = False
        try:
            return driver(request, ctx)
        finally:
            del ctx.local_hessian_probe
            del ctx.hessian_probe_unavailable
    if ctx.displacement_probe_policy is None:
        if lanes is None:
            return driver(request, ctx)
        ctx.hessian_probe_unavailable = True
        try:
            return driver(request, ctx)
        finally:
            del ctx.hessian_probe_unavailable
    from pes_path_pool import PathPool

    with PathPool(request, ctx, min(lanes, columns), child_only=True) as pool:
        ctx.hessian_probe_pool = pool
        ctx.hessian_probe_unavailable = False
        try:
            result = driver(request, ctx)
        finally:
            del ctx.hessian_probe_pool
            del ctx.hessian_probe_unavailable
    if pool.remote:
        result['provenance'].update(pool.result_evidence())
    return result
