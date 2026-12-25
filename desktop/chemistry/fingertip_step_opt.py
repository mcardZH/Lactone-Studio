"""Synchronized deformation endpoints with exact equalities and hard boundaries."""

import math

import numpy as np
from ase.data import atomic_masses
from scipy.linalg import qr
from scipy.optimize import least_squares, minimize, nnls

from fingertip_fields import EV_PER_ANGSTROM_TO_PN, opposed_load_peers, scalar, site_selection, unit, vector
from pes_coordinates import CoordinateError
from pes_core import BOHR_ANGSTROM, HARTREE_EV, PesCancelled, PesError, atom_numbers, require
from pes_opt import ProjectedLBFGS
from pes_scan_ts import ATOM_FORCE_PRESETS, constraint_valid, recoverable_geometry_error, relax_projected


CONTACT_TOLERANCE = 1e-7  # same accepted geometry scale as PES constraint_valid
PROJECT_TOLERANCE = 1e-9
RELAX_THRESHOLD = ATOM_FORCE_PRESETS['loose']
REACTION_UNITS = HARTREE_EV / BOHR_ANGSTROM * EV_PER_ANGSTROM_TO_PN
MAX_RELAX_STEP = .1
DEFAULT_RELAX_STEPS = 100
TRUST_WINDOW_STEPS = 12


class WeightedCenter:
    periodic = False

    def __init__(self, indices, offsets, weights):
        self.indices, self.offsets = indices, offsets
        self.weights = weights

    def at(self, positions):
        return self.weights @ (positions[self.indices] + self.offsets)

    def equations(self, identity, target):
        return [(f'{identity}:{axis}', CenterComponent(self, axis), float(target[axis])) for axis in range(3)]


class CenterComponent:
    periodic = False

    def __init__(self, center, component):
        self.center, self.component = center, component

    def value_gradient(self, positions):
        gradient = np.zeros_like(positions)
        gradient[self.center.indices, self.component] = self.center.weights
        return float(self.center.at(positions)[self.component]), gradient


class HardWall:
    def __init__(self, row, ctx):
        self.id, self.shape = row['id'], row['shape']
        require(self.shape in ('plane', 'sphere'), f'Hard boundary {self.id} must be a plane or sphere')
        mode = row['mode']
        require(mode in ('distance', 'static'), f'Hard boundary {self.id} requires distance or static control')
        self.center = vector(row['center'], 'hard boundary center').copy()
        image = np.asarray(row.get('image', [0, 0, 0]))
        require(image.shape == (3,) and image.dtype.kind in 'iu', f'Invalid image for boundary {self.id}')
        if ctx.geometry is not None:
            self.center += ctx.geometry.cartesian_offsets(image[None], 1)[0]
        else:
            require(not np.any(image), f'Boundary {self.id} has no source crystal image')
        self.indices, self.offsets = site_selection(row.get('atoms') or list(ctx.atom_ids), row.get('images'),
                                                    ctx.atom_ids, ctx.initial, ctx.geometry, anchor=self.center)
        self.reference = (scalar(row['position'], 'hard wall position') if self.shape == 'plane'
                          else scalar(row['radius'], 'hard sphere radius', minimum=0.))
        self.normal = unit(row['direction'], 'hard plane normal') if self.shape == 'plane' else None
        if mode == 'static':
            self.delta = 0.
        elif self.shape == 'plane':
            self.delta = scalar(row['travel'], 'hard wall travel')
        else:
            self.delta = scalar(row['targetRadius'], 'target sphere radius', minimum=0.) - self.reference
        if self.shape == 'sphere':
            require(min(self.reference, self.reference + self.delta) > 0., f'Invalid radius of sphere {self.id}')
        self.period = None
        self.shifts = np.zeros(len(self.indices))
        if row.get('repeat', 'local') == 'lattice':
            require(self.shape == 'plane' and ctx.geometry is not None, f'Repeated boundary {self.id} must be a periodic plane')
            miller = np.asarray(row['miller'])
            require(miller.shape == (3,) and miller.dtype.kind in 'iu' and np.any(miller),
                    f'Invalid Miller plane for boundary {self.id}')
            reciprocal = miller @ np.linalg.inv(ctx.geometry.vectors).T
            length = np.linalg.norm(reciprocal)
            require(np.linalg.norm(np.cross(reciprocal / length, self.normal)) < 1e-6,
                    f'Boundary {self.id} normal differs from its Miller plane')
            periods = math.gcd(*map(int, miller[ctx.geometry.pbc]))
            self.period = periods / length if periods else None

    def values(self, positions, fraction):
        relative = positions[self.indices] + self.offsets - self.center
        level = self.reference + fraction * self.delta
        if self.shape == 'plane':
            gaps = relative @ self.normal - level - self.shifts
            direction = np.broadcast_to(self.normal, relative.shape)
        else:
            distance = np.linalg.norm(relative, axis=1)
            gaps = level - distance
            direction = np.divide(-relative, distance[:, None], out=np.zeros_like(relative), where=distance[:, None] > 0.)
        return gaps, direction

    def output(self, positions, fraction):
        gaps, _ = self.values(positions, fraction)
        level = self.reference + fraction * self.delta
        metrics = dict(contactCount=int(np.count_nonzero(gaps <= CONTACT_TOLERANCE)),
                       maxPenetrationAngstrom=float(np.maximum(-gaps, 0.).max(initial=0.)))
        if self.shape == 'plane':
            metrics.update(positionAngstrom=level, travelAngstrom=fraction*self.delta)
            return dict(position=level, center=self.center, direction=self.normal, metrics=metrics)
        metrics.update(radiusAngstrom=level, farthestDistanceAngstrom=float(level - gaps.min()), shrinkAngstrom=-fraction*self.delta)
        return dict(radius=level, center=self.center, metrics=metrics)


def bind_periodic_pairs(walls, reference):
    """Lift each repeated interval once into the same continuous atomic chart."""
    remaining = [wall for wall in walls if wall.period is not None]
    while remaining:
        lower = remaining.pop(0)
        a = float(lower.center @ lower.normal + lower.reference)
        choices = []
        for upper in remaining:
            if (math.isclose(upper.period, lower.period, rel_tol=1e-8)
                    and np.allclose(upper.normal, -lower.normal, atol=1e-7, rtol=0.)
                    and set(upper.indices) == set(lower.indices)):
                b = float(upper.center @ lower.normal - upper.reference)
                width = b - a
                if width < 0. or width > lower.period:
                    width %= lower.period
                choices.append((width, b, upper))
        require(bool(choices), f'Repeated hard plane {lower.id} needs an opposing plane on the same atoms')
        width, b, upper = min(choices, key=lambda item: item[0])
        remaining.remove(upper)
        indices = {index: i for i, index in enumerate(lower.indices)}
        order = [indices[index] for index in upper.indices]
        upper.offsets = lower.offsets[order]
        probe = (reference[lower.indices] + lower.offsets) @ lower.normal
        branch = np.floor((probe - a) / lower.period)
        remainder = probe - a - branch*lower.period
        branch += (remainder > width) & (lower.period - remainder < remainder - width)
        lower.shifts = branch*lower.period
        upper.shifts = b - a - width - lower.shifts[order]


class HardBoundaries:
    def __init__(self, definitions, ctx):
        self.walls = [HardWall(row, ctx) for row in definitions]
        bind_periodic_pairs(self.walls, ctx.initial)

    def observations(self, positions, fraction):
        objects = {wall.id: wall.output(positions, fraction) for wall in self.walls}
        for i, left in enumerate(self.walls):
            if left.shape != 'plane':
                continue
            for right in self.walls[i+1:]:
                if right.shape != 'plane' or not np.allclose(left.normal, -right.normal, atol=1e-7, rtol=0.):
                    continue
                lmap = {index: offset for offset,index in enumerate(left.indices)}
                rmap = {index: offset for offset,index in enumerate(right.indices)}
                indices = sorted(lmap.keys() & rmap.keys())
                if not indices:
                    continue
                li = [lmap[index] for index in indices]
                ri = [rmap[index] for index in indices]
                gap = left.values(positions, fraction)[0][li] + right.values(positions, fraction)[0][ri]
                # A scalar pair separation is only defined in a common interval.
                if np.ptp(gap) > CONTACT_TOLERANCE:
                    continue
                points = (positions[indices] + left.offsets[li]) @ left.normal
                for wall in (left, right):
                    metrics = objects[wall.id]['metrics']
                    if 'wallGapAngstrom' not in metrics:
                        metrics.update(wallGapAngstrom=float(gap[0]), thicknessAngstrom=float(np.ptp(points)))
                break
        return objects


class HardSpace:
    """The current PES equality space and its joint one-sided constraints."""

    def __init__(self, space, boundaries, fraction, source):
        self.space, self.fraction = space, fraction
        self.walls, self.source = boundaries.walls, source
        self.free = space.free
        self.rows = [(wall, index) for wall in self.walls for index in wall.indices]
        self.is_mobile = np.array([not space.frozen[index] for _, index in self.rows], dtype=bool)
        columns = np.full(space.reference.size, -1)
        columns[self.free] = np.arange(len(self.free))
        self.mobile_rows = np.flatnonzero(self.is_mobile)
        atoms = [self.rows[i][1] for i in self.mobile_rows]
        self.mobile_columns = columns.reshape(-1, 3)[atoms]
        self._previous = self._cache = None

    def inequalities(self, positions):
        pairs = [wall.values(positions, self.fraction) for wall in self.walls]
        gaps = np.concatenate([pair[0] for pair in pairs])
        gradients = np.zeros((len(self.rows), len(self.free)))
        gradients[self.mobile_rows[:, None], self.mobile_columns] = np.concatenate([pair[1] for pair in pairs])[self.mobile_rows]
        return gaps, gradients

    def query(self, trial):
        if self._previous is None or not np.array_equal(self._previous, trial):
            self._previous = np.array(trial, copy=True)
            positions = self.space.expand(trial)
            residual, eq = self.space.equations_at(positions)
            gaps, iq = self.inequalities(positions)
            self._cache = positions, residual, eq[:, self.free], gaps, iq
        return self._cache

    def explain(self, positions):
        gaps, _ = self.inequalities(positions)
        violated = np.flatnonzero(gaps < -CONTACT_TOLERANCE)
        names = ', '.join(f'{self.rows[i][0].id}/{self.source.atom_ids[self.rows[i][1]]}' for i in violated[:8])
        equalities = ', '.join(key for key,value in self.space.residuals(positions).items()
                               if abs(value)>CONTACT_TOLERANCE)
        if not names:
            names = ', '.join(wall.id for wall in self.walls)
        return f'No jointly feasible geometry for hard boundaries ({names})' + (f' and constraints ({equalities})' if equalities else '')

    def initial(self, guess):
        positions = self.space.expand(guess.ravel()[self.free])
        gaps, _ = self.inequalities(positions)
        frozen_violations = np.flatnonzero((gaps < -CONTACT_TOLERANCE) & ~self.is_mobile)
        if len(frozen_violations):
            wall, index = self.rows[frozen_violations[0]]
            raise PesError(f'Frozen atom {self.source.atom_ids[index]} cannot satisfy hard boundary {wall.id}',
                           'FINGERTIP_BOUNDARY_CONFLICT')
        # Restore the allowed side for the local initial guess only.
        for wall in self.walls:
            gaps, inward = wall.values(positions, self.fraction)
            positions[wall.indices] -= np.minimum(gaps, 0.)[:, None]*inward
        try:
            positions = self.space.project(positions, tolerance=PROJECT_TOLERANCE)
        except CoordinateError:
            positions = self.space.expand(positions.ravel()[self.free])
        x = positions.ravel()[self.free]
        if self.valid(x, PROJECT_TOLERANCE):
            return x
        if len(x):
            def residual(trial):
                self.source.check_cancelled()
                _, eq, _, gap, _ = self.query(trial)
                return np.r_[eq, np.minimum(gap[self.is_mobile], 0.)]

            def jacobian(trial):
                _, _, eq, gap, iq = self.query(trial)
                return np.vstack((eq, iq[self.is_mobile]*(gap[self.is_mobile] < 0.)[:, None]))

            fit = least_squares(residual, x, jac=jacobian, ftol=1e-11, xtol=1e-11, gtol=1e-11)
            x = fit.x
            if self.valid(x):
                return x
        raise PesError(self.explain(self.query(x)[0]), 'FINGERTIP_BOUNDARY_CONFLICT')

    def valid(self, trial, tolerance=CONTACT_TOLERANCE):
        _, residuals, _, gaps, _ = self.query(trial)
        return (np.abs(residuals).max(initial=0.) <= tolerance and gaps.min(initial=0.) >= -tolerance)


def constraint_forces(position, raw, space, hard=None, *, threshold=RELAX_THRESHOLD):
    """Projected KKT residual and resolved constraint forces in Cartesian space."""
    _, equality = space.equations_at(position)
    gradient = raw['gradientHartreePerBohr'].ravel()[space.free]
    rows = equality[:, space.free]
    free_gradient = space.project_vector(position, raw['gradientHartreePerBohr']).ravel()[space.free]
    active = np.empty(0, dtype=int)
    if hard is not None:
        gaps, iq = hard.inequalities(position)
        active = np.flatnonzero((gaps <= CONTACT_TOLERANCE) & hard.is_mobile)
        if len(active) and len(space.free):
            projected = iq[active].copy()
            if space.equations:
                basis = space._projection_basis(position)
                projected -= (projected @ basis.T) @ basis
            try:
                wall_forces, _ = nnls(projected.T, free_gradient)
            except (RuntimeError, np.linalg.LinAlgError):
                wall_forces = np.zeros(len(active))
            free_gradient = free_gradient - projected.T @ wall_forces
            rows = np.vstack((rows, iq[active]))
    norm = np.zeros(position.size)
    norm[space.free] = free_gradient
    force = float(np.linalg.norm(norm.reshape(-1,3), axis=1).max())
    if not rows.size or force > threshold or np.linalg.matrix_rank(rows) != len(rows):
        return force, {}, {}
    coeff = np.linalg.lstsq(rows.T, gradient, rcond=None)[0]
    if len(active) and np.any(coeff[-len(active):] < -1e-10):
        return force, {}, {}
    equality_forces = dict(zip(space.definition_ids, coeff * REACTION_UNITS))
    wall_reactions = {}
    if hard is not None:
        for i, value in zip(active, coeff[len(equality):]):
            wall = hard.rows[i][0].id
            wall_reactions[wall] = wall_reactions.get(wall, 0.) + max(0., float(value*REACTION_UNITS))
    return force, equality_forces, wall_reactions


def hard_relax(guess, objective, equality, boundaries, fraction, max_steps, ctx, *,
               threshold=RELAX_THRESHOLD, maximum=MAX_RELAX_STEP):
    """Use analytic SLSQP inequalities and the caller's local geometry criteria."""
    hard = HardSpace(equality, boundaries, fraction, ctx)
    start = hard.initial(guess)
    x0, _, jacobian, _, _ = hard.query(start)
    scale = np.linalg.norm(jacobian, axis=1)
    rows = np.flatnonzero(scale > 1e-12)
    if len(rows):
        normalized = jacobian[rows] / scale[rows, None]
        _, _, pivots = qr(normalized.T, pivoting=True)
        rows = rows[pivots[:np.linalg.matrix_rank(normalized)]]
    constraints = []
    if len(rows):
        constraints.append(dict(type='eq',
            fun=lambda x: hard.query(x)[1][rows]/scale[rows],
            jac=lambda x: hard.query(x)[2][rows]/scale[rows,None]))
    if hard.is_mobile.any():
        constraints.append(dict(type='ineq', fun=lambda x:hard.query(x)[3][hard.is_mobile],
                                jac=lambda x:hard.query(x)[4][hard.is_mobile]))
    initial = objective.evaluate(x0)
    initial_force = constraint_forces(x0, initial, equality, hard, threshold=threshold)[0]
    accepted = [x0, initial, 0]
    iterations = 0

    class ReachedThreshold(Exception):
        pass

    def evaluate(x):
        raw = objective.evaluate(hard.query(x)[0])
        return raw['energyHartree'], raw['gradientHartreePerBohr'].ravel()[hard.free]/BOHR_ANGSTROM

    def observe(x):
        nonlocal iterations
        iterations += 1
        ctx.check_cancelled()
        if hard.valid(x):
            point = hard.query(x)[0]
            raw = objective.evaluate(point)
            accepted[:] = point, raw, iterations
            if constraint_forces(point, raw, equality, hard, threshold=threshold)[0] <= threshold:
                raise ReachedThreshold

    reason = 'force-threshold' if initial_force <= threshold else 'step-limit'
    if len(start) and max_steps and initial_force > threshold:
        # A hard constraint set does not limit a trial's motion along its
        # walls. Keep every trial within one PES ionic step from the accepted
        # starting point of this search box, then recenter if needed.
        radius = maximum / math.sqrt(3.)
        try:
            while iterations < max_steps:
                current = accepted[0].ravel()[hard.free]
                consumed = iterations
                box = list(zip(current-radius, current+radius))
                outcome = minimize(evaluate, current, method='SLSQP', jac=True, bounds=box,
                                   constraints=constraints, callback=observe,
                                   options=dict(maxiter=min(max_steps-consumed, TRUST_WINDOW_STEPS), ftol=1e-11))
                iterations = max(iterations, consumed + max(1,int(outcome.nit)))
                if hard.valid(outcome.x):
                    point = hard.query(outcome.x)[0]
                    accepted[:] = point, objective.evaluate(point), iterations
                force = constraint_forces(accepted[0], accepted[1], equality, hard, threshold=threshold)[0]
                if force <= threshold:
                    reason = 'force-threshold'
                    break
                movement = accepted[0].ravel()[hard.free] - current
                if not np.any(np.abs(movement) > PROJECT_TOLERANCE):
                    reason = str(outcome.message)
                    break
        except ReachedThreshold:
            reason = 'force-threshold'
        except (CoordinateError, PesError) as error:
            if isinstance(error, PesCancelled) or not recoverable_geometry_error(error):
                raise
            reason = str(error)
    final, raw, accepted_steps = accepted
    force, eq_forces, wall_forces = constraint_forces(final, raw, equality, hard, threshold=threshold)
    return dict(positions=final, raw=raw, converged=force <= threshold,
                convergence=dict(maxAtomForceHartreePerBohr=force), stopped=False, failed=False,
                optimizer=dict(steps=accepted_steps, terminationReason=reason),
                equalityForces=eq_forces, wallForces=wall_forces)


class BiasedObjective:
    def __init__(self, ctx, definitions, masses, fields=None):
        self.ctx = ctx
        self.request = ctx.request
        self.accepted = None
        self.accepted_hits = 0
        self.fields = fields
        self.terms = []
        if fields is None and definitions.get('springs'):
            from fingertip_fields import Spring
            self.terms.extend(Spring(row, ctx.atom_ids, ctx.initial, masses, ctx.geometry) for row in definitions['springs'])
        if fields is None and definitions.get('restraints'):
            from fingertip_fields import Restraint
            self.terms.extend(Restraint(row, ctx.atom_ids, ctx.initial, ctx.geometry) for row in definitions['restraints'])
        self.evaluation = None
        self.bias_current = True

    def check_cancelled(self):
        self.ctx.check_cancelled()

    def bias(self, positions, objects=None):
        if self.fields is not None:
            energy, forces, _ = self.fields.observe(positions, details=objects is not None, objects=objects)
            return energy, forces
        forces, measures = np.zeros_like(positions), {}
        energy = sum(term.evaluate(positions, forces, measures, objects) for term in self.terms)
        return energy, forces

    def evaluate(self, positions):
        self.check_cancelled()
        if self.evaluation is not None and np.array_equal(self.evaluation[0], positions):
            if self.bias_current:
                return self.evaluation[1]
            raw = self.evaluation[1]['physicalRaw']
        else:
            raw = self.ctx.evaluate(positions)
        return self.with_bias(positions, raw)

    def with_bias(self, positions, raw):
        energy, force = self.bias(positions)
        data = dict(raw, energyHartree=raw['energyHartree'] + energy/HARTREE_EV,
                    gradientHartreePerBohr=raw['gradientHartreePerBohr'] - force*BOHR_ANGSTROM/HARTREE_EV,
                    physicalRaw=raw)
        self.evaluation = positions.copy(), data
        self.bias_current = True
        return data


def run_optimize(request, ctx, emit):
    from fingertip_fields import ExternalFields, STAGED_SCHEDULE

    card = request['card']
    staged = card.get('loadingSchedule') == STAGED_SCHEDULE
    count = card['steps']
    algorithm = card.get('optimizer', 'lbfgs')
    budget = card.get('relax', DEFAULT_RELAX_STEPS)
    require(algorithm in ('lbfgs','fire2','tric-rfo','tric','sqnm','bfgs','precon-exp') and type(budget) is int and budget > 0,
            'Invalid synchronized relaxation settings')
    require(ctx.geometry is None or algorithm not in ('tric','tric-rfo'), 'TRIC requires molecular geometry')
    require(type(count) is int and count > 0, 'Synchronized optimization requires a positive shared step count')
    masses = atomic_masses[atom_numbers(ctx.request)]
    fields = ExternalFields(card, ctx.atom_ids, ctx.initial, masses, ctx.geometry, combine_drives=True) if staged else None
    if fields is not None:
        groups = {identity: WeightedCenter(*selection) for identity, selection in fields.groups.items()}
    else:
        groups = {}
        for row in card.get('groups', []):
            sites, offsets = site_selection(row['atoms'], row.get('images'), ctx.atom_ids, ctx.initial, ctx.geometry)
            groups[row['id']] = WeightedCenter(sites, offsets, masses[sites] / masses[sites].sum())
    arrows, displacement = {}, {}
    for load in card.get('loads', []):
        kind = load['kind']
        require((kind == 'displacement' or staged and kind == 'spring') and load['group'] in groups,
                'A step load needs a defined group and a displacement or an axial spring')
        direction = unit(load['direction'], 'step load direction')
        target = scalar(load['target'], 'step load displacement')
        arrows[load['id']] = load['group'], direction, target
        if kind == 'displacement':
            total = displacement.setdefault(load['group'], np.zeros(3))
            total += direction*target
    origins = {key:group.at(ctx.initial) for key,group in groups.items()}
    boundaries = HardBoundaries([] if staged else card.get('walls', []), ctx)
    load_peers = fields.load_peers if fields is not None else opposed_load_peers({
        key: (group, direction) for key, (group, direction, _) in arrows.items()})
    objective = BiasedObjective(ctx, card, masses, fields)
    positions = ctx.initial.copy()
    ctx.driver_evidence = dict(driver='synchronized constrained optimization', sharedSteps=count,
                               relaxationDriver='SLSQP' if boundaries.walls else ('projected L-BFGS' if algorithm=='lbfgs' else algorithm),
                               topologyBuilds=0, retainedCurvatureSteps=0, curvatureResets={},
                               fmaxHartreePerBohr=RELAX_THRESHOLD, constraintReaction='stationary Cartesian multipliers')
    if staged:
        ctx.driver_evidence.update(loadingSchedule=STAGED_SCHEDULE, loadingStages=count, boundaryTreatment='soft')

    def publish(index, pos, raw, result=None):
        fraction = index / count
        objects = boundaries.observations(pos, fraction)
        bias, _ = objective.bias(pos, objects)
        eq_forces = result.get('equalityForces', {}) if result is not None else {}
        wall_forces = result.get('wallForces', {}) if result is not None else {}
        for identity, contact_force in wall_forces.items():
            objects[identity]['metrics'].update(contactForcePN=contact_force,
                                                contactForceEVPerAngstrom=contact_force/EV_PER_ANGSTROM_TO_PN)
        if fields is None:
            for key, group in groups.items():
                objects[key] = dict(centroid=group.at(pos))
        for key,(identity,direction,target) in arrows.items():
            center = objects[identity]['centroid']
            observed = objects.get(key)
            if observed is not None and 'forceEVPerAngstrom' in observed.get('metrics', {}):
                observed['metrics']['targetDisplacementAngstrom'] = fraction*target
                continue
            metrics = dict(targetDisplacementAngstrom=fraction*target, displacementAngstrom=float((center-origins[identity]) @ direction))
            if staged:
                metrics['targetAngstrom'] = metrics['targetDisplacementAngstrom']
            components = [eq_forces.get(f'group:{identity}:{axis}') for axis in range(3)]
            if all(value is not None for value in components):
                force = float(np.asarray(components) @ direction)
                metrics.update(forcePN=force, forceEVPerAngstrom=force/EV_PER_ANGSTROM_TO_PN,
                               constraintDrivingForceEVPerAngstrom=force/EV_PER_ANGSTROM_TO_PN)
            objects[key] = dict(centroid=center, direction=direction, metrics=metrics)
        for key, peers in load_peers.items():
            if len(peers) == 1:
                metrics = objects[key]['metrics']
                metrics['totalStretchAngstrom'] = metrics['displacementAngstrom'] + objects[peers[0]]['metrics']['displacementAngstrom']
        frame = dict(index=index, coordinates=pos, energyHartree=raw['physicalRaw']['energyHartree'],
                     externalEnergyHartree=bias/HARTREE_EV, energyDefinition='model-potential; separate instantaneous external-potential',
                     abscissa=index, abscissaUnit='step', objects=objects)
        if result is not None:
            frame.update(converged=result['converged'], steps=result['optimizer']['steps'],
                         measures=dict(maxProjectedForceHartreePerBohr=result['convergence']['maxAtomForceHartreePerBohr']))
            if result.get('failed'):
                frame['measures']['relaxationEvaluationFailed']=1.
        if staged:
            frame.setdefault('measures', {})['loadingStage'] = index
            objective.evaluation = pos, raw
            objective.bias_current = True
        emit('frame', frame=frame)

    publish(0, positions, objective.evaluate(positions))
    # Only staged soft-wall loading has a controlled sequence of adjacent
    # relaxations. ProjectedLBFGS transports its secants to the new tangent in
    # direction() and still line-searches the current stage's physical objective.
    optimizer = (ProjectedLBFGS(objective, ctx.constraints, MAX_RELAX_STEP)
                 if staged and card.get('walls') and algorithm=='lbfgs' else None)
    from fingertip_grab import ReleasePoint, curvature_change
    from pes_scan_ts import relaxation_normals
    topology = None
    if algorithm in ('tric','tric-rfo') and not boundaries.walls:
        from pes_tric import TricTopology
        topology = TricTopology(positions,atom_numbers(ctx.request),ctx.request['structure'].get('bonds'))
        ctx.driver_evidence['topologyBuilds'] = 1
    frame_state, geometry_state = {}, None
    point = None
    if algorithm in ('tric-rfo','tric','sqnm','bfgs','precon-exp') and not boundaries.walls:
        point = ReleasePoint(objective,ctx.optimization_point() if hasattr(ctx,'optimization_point') else None)
    def signature_at(space, pos):
        active = () if fields is None else tuple(
            np.any(wall.observe(pos)[1] != 0.,axis=1).tobytes() for wall in fields.walls)
        return tuple(sorted(displacement)), space.frozen.tobytes(), active

    for index in range(1, count + 1):
        ctx.check_cancelled()
        fraction = index / count
        equations, guess = [], positions.copy()
        if fields is not None and fields.set_stage(index, count):
            objective.bias_current = False
        for key in displacement:
            group = groups[key]
            target = origins[key] + fraction*displacement[key]
            guess[group.indices] += target - group.at(positions)
            equations.extend(group.equations(f'group:{key}', target))
        equality = ctx.constraints.with_equations(equations, reuse_point_geometry=True)
        if boundaries.walls:
            result = hard_relax(guess, objective, equality, boundaries, fraction, DEFAULT_RELAX_STEPS, ctx)
        else:
            movement = guess-positions
            signature = signature_at(equality,guess)
            normals = relaxation_normals(equality,guess)
            if frame_state.get('solver') is not None:
                reason = curvature_change(geometry_state,signature,movement,normals,positions,guess)
                if reason:
                    frame_state.clear()
                    resets=ctx.driver_evidence['curvatureResets']
                    resets[reason]=resets.get(reason,0)+1
                else:
                    ctx.driver_evidence['retainedCurvatureSteps']+=1
            try:
                deadline = None
                if card.get('adaptiveBudget'):
                    from time import monotonic
                    requests = getattr(ctx, 'eg_requests', 0) - getattr(ctx, 'exact_geometry_hits', 0)
                    eg_cost = getattr(ctx, 'eg_seconds', 0.) / max(1, requests)
                    deadline = monotonic() + max(.040, eg_cost * (2 * budget + 1))
                result = relax_projected(guess, objective, equality, budget,
                    RELAX_THRESHOLD, MAX_RELAX_STEP, None, algorithm, optimizer=optimizer, return_raw=True,
                    point=point,tric_topology=topology,frame_state=frame_state if point else None,deadline=deadline)
                if result['optimizer']['terminationReason'] in ('evaluation-failed','no-feasible-step','stopped'):
                    frame_state.clear()
                    geometry_state = None
                    if optimizer is not None:
                        optimizer.history.clear()
                    ctx.driver_evidence['curvatureResets']['unusable-step'] = ctx.driver_evidence['curvatureResets'].get('unusable-step',0)+1
                else:
                    geometry_state = signature_at(equality,result['positions']), movement, relaxation_normals(equality,result['positions'])
            except CoordinateError as error:
                ids = ', '.join(row[0] for row in equations)
                raise PesError(f'No feasible shared step {index} for {ids}: {error}', 'FINGERTIP_CENTROID_CONFLICT') from error
            if not result['stopped']:
                _, result['equalityForces'], _ = constraint_forces(result['positions'], result['raw'], equality)
        ctx.check_cancelled()
        positions = result['positions']
        if not constraint_valid(equality, positions):
            raise PesError(f'Joint constraints not satisfied at shared step {index}', 'FINGERTIP_BOUNDARY_CONFLICT')
        publish(index, positions, result['raw'], result)
