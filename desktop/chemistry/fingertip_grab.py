"""One drag increment followed by constrained relaxation on the owned E/G context."""

import numpy as np
from ase.data import atomic_masses
from time import perf_counter

from fingertip_fields import EV_PER_ANGSTROM_TO_PN, ExternalFields, STAGED_SCHEDULE, force_measures, scalar, site_selection, unit, vector
from pes_coordinates import ConstraintSpace, CoordinateSet, primitive, wrap_degrees
from pes_core import BOHR_ANGSTROM, HARTREE_EV, atom_numbers, require
from pes_opt import ProjectedLBFGS
from pes_scan_ts import ATOM_FORCE_PRESETS, atom_force_convergence, constraint_valid, relax_projected, relaxation_normals


MAX_RELAX_STEP = .1
ROTATION_INVERSE_DIAGONAL_LIMIT = .75  # Å²/Eh, before fitting the first accepted secant.
DEFAULT_RELAX_STEPS = 20
DEFAULT_RELEASE_RELAX_STEPS = 500
# Curvature is a local approximation. Reset it when a new control step
# travels beyond two optimizer radii, reverses/turns sharply, or changes
# the equality normal space by more than 15 degrees.
MIN_CONTROL_ALIGNMENT = .5
MIN_CONSTRAINT_ALIGNMENT = np.cos(np.deg2rad(15.))


def open_chain_guess(positions, structure, grip, target, frozen, geometry):
    """Fit the terminal atom of a bonded open chain using CCD about its bonds."""
    from scipy.spatial.transform import Rotation

    if len(grip) != 1 or not structure.get('bonds'):
        return positions, False
    tip = grip[0]
    graph = [set() for _ in positions]
    edges = {}
    for bond in structure['bonds']:
        left, right = bond['a'], bond['b']
        if left != right:
            if (left, right) in edges:
                return positions, False
            graph[left].add(right)
            graph[right].add(left)
            image = np.asarray(bond['image']) if 'image' in bond else None
            rotatable = (bond['order'] == 1 and not bond.get('aromatic') and not bond.get('fractional')
                         and bond.get('kind') != 'coordination' and bond.get('orderKnown', True))
            edges[left, right] = rotatable, image
            edges[right, left] = rotatable, -image if image is not None else None
    elements = [atom['element'] for atom in structure['atoms']]
    skeleton = [{neighbor for neighbor in adjacent if elements[neighbor] != 'H' or neighbor == tip}
                for adjacent in graph]
    chain = [tip]
    while True:
        neighbors = skeleton[chain[-1]].difference(chain[-2:-1])
        if not neighbors:
            break
        if len(neighbors) != 1 or next(iter(neighbors)) in chain:
            return positions, False
        chain.append(next(iter(neighbors)))
    if len(chain) < 3:
        return positions, False
    chain.reverse()
    members = [sorted({site, *(neighbor for neighbor in graph[site]
                             if elements[neighbor] == 'H' and neighbor != tip and len(graph[neighbor]) == 1)})
               for site in chain]
    unfolded = positions.copy()
    if geometry is not None:
        # Anchor at the tip, so the requested base-chart target retains its
        # absolute branch after every local torsion.
        for former, latter in zip(reversed(chain[1:]), reversed(chain[:-1])):
            displacement = positions[latter] - positions[former]
            image = edges[former, latter][1]
            if image is None:
                displacement, _ = geometry.minimum_image(displacement)
            else:
                displacement += geometry.cartesian_offsets(image[None, :], 1)[0]
            unfolded[latter] = unfolded[former] + displacement
        for site, attached in zip(chain, members):
            for atom in attached:
                if atom == site:
                    continue
                displacement = positions[atom] - positions[site]
                image = edges[site, atom][1]
                if image is None:
                    displacement, _ = geometry.minimum_image(displacement)
                else:
                    displacement += geometry.cartesian_offsets(image[None, :], 1)[0]
                unfolded[atom] = unfolded[site] + displacement
    shifts = unfolded - positions
    changed = False
    # A short coordinate-descent initialization, followed by scientific
    # relaxation. CCD has no acceptance criterion for the physical result.
    for _ in range(4):
        for index in range(len(chain) - 3, -1, -1):
            moving = np.array([site for group in members[index + 2:] for site in group])
            if not edges[chain[index], chain[index + 1]][0] or np.any(frozen[moving]):
                continue
            pivot = unfolded[chain[index + 1]]
            axis = pivot - unfolded[chain[index]]
            norm = np.linalg.norm(axis)
            if norm == 0.:
                continue
            axis /= norm
            left, right = unfolded[tip] - pivot, target - pivot
            left -= (left @ axis) * axis
            right -= (right @ axis) * axis
            angle = np.arctan2(np.cross(left, right) @ axis, left @ right)
            if angle:
                rotation = Rotation.from_rotvec(angle * axis)
                unfolded[moving] = pivot + rotation.apply(unfolded[moving] - pivot)
                changed = True
    result = unfolded - shifts
    result[frozen] = positions[frozen]
    return result, changed


class GrabObjective:
    def __init__(self, physical, accepted=None, spring=None, fixed_bias=None):
        self.physical, self.accepted, self.spring = physical, accepted, spring
        self.request = physical.request
        self.fixed_bias = fixed_bias
        self.accepted_hits = 0
        self.evaluation = None
        self.budget = None

    def check_cancelled(self):
        self.physical.check_cancelled()
        if self.budget is not None:
            self.budget.check()

    def bias(self, positions, objects=None):
        energy, forces = self.fixed_bias.bias(positions, objects) if self.fixed_bias else (0., np.zeros_like(positions))
        if self.spring is None:
            return energy, forces
        indices, targets, stiffness = self.spring[:3]
        weights = self.spring[3] if len(self.spring) == 4 else np.full(len(indices), 1./len(indices))
        delta = weights @ (positions[indices] - targets)
        forces[indices] -= weights[:, None] * (stiffness * delta)
        energy += .5 * stiffness * float(np.vdot(delta, delta))
        return energy, forces

    def evaluate(self, positions):
        self.check_cancelled()
        if self.evaluation is not None and np.array_equal(positions, self.evaluation[0]):
            if self.budget is not None and self.budget.accepted is None:
                self.budget.accepted = self.evaluation
            return self.evaluation[1]
        if self.accepted is not None and np.array_equal(positions, self.accepted[0]):
            raw = self.accepted[1]
            self.accepted_hits += 1
        else:
            raw = self.physical.evaluate(positions)
        return self.with_bias(positions, raw)

    def with_bias(self, positions, raw):
        state = raw
        if self.spring is not None or self.fixed_bias is not None:
            energy, force = self.bias(positions)
            state = dict(raw, energyHartree=raw['energyHartree'] + energy / HARTREE_EV,
                         gradientHartreePerBohr=raw['gradientHartreePerBohr'] - force * BOHR_ANGSTROM / HARTREE_EV,
                         physicalRaw=raw)
        self.evaluation = positions.copy(), state
        if self.budget is not None and self.budget.accepted is None:
            # The projected start is the first successful E/G for this target.
            self.budget.accepted = self.evaluation
        return state


class ReleasePoint:
    """Keep guide forces outside the accepted/trial electronic wavefunctions."""
    def __init__(self, objective, physical_point):
        self.ctx = objective
        self.physical = physical_point
        self.pending_seed = None

    def start(self, positions):
        if self.physical is None:
            return self.ctx.evaluate(positions)
        cached = self.ctx.accepted
        if cached is not None and np.array_equal(positions, cached[0]):
            self.pending_seed = positions.copy()
            self.ctx.accepted_hits += 1
            return self.ctx.with_bias(positions, cached[1])
        return self.ctx.with_bias(positions, self.physical.start(positions))

    def evaluate(self, positions):
        self.ctx.check_cancelled()
        if self.physical is None:
            return self.ctx.evaluate(positions)
        if self.pending_seed is not None:
            if np.array_equal(positions, self.pending_seed):
                return self.ctx.with_bias(positions, self.ctx.accepted[1])
            self.physical.start(self.pending_seed)
            self.pending_seed = None
        raw = self.physical.evaluate(positions)
        try:
            self.ctx.check_cancelled()
        except BaseException:
            self.physical.reject()
            raise
        return self.ctx.with_bias(positions, raw)

    def accept(self, positions, raw):
        if self.physical is not None:
            self.physical.accept(positions, raw.get('physicalRaw', raw))

    def reject(self):
        if self.physical is not None:
            self.physical.reject()


class InteractiveBudgetReached(Exception):
    pass


class AcceptedRelaxationBudget:
    """Keep only the feasible start or an optimizer-accepted E/G pair."""

    minimum_pointer_steps = 2

    def __init__(self, seconds, pending):
        self.deadline = None if seconds is None else perf_counter() + seconds
        self.pending = pending
        self.steps = 0
        self.accepted = None
        self.displacement = None
        self.initial_energy = None
        self.safe_descent = False

    def check(self):
        if self.accepted is None:
            return
        if self.pending is not None and self.pending():
            # A newer target may interrupt a real descent only after two
            # accepted geometry/E/G pairs. A clock cannot skip this floor.
            if self.steps >= self.minimum_pointer_steps and self.safe_descent:
                raise InteractiveBudgetReached('pointer-pending')
        elif self.deadline is not None and perf_counter() >= self.deadline:
            raise InteractiveBudgetReached('interactive-budget')

    def observe(self, positions, raw):
        previous, previous_raw = self.accepted
        self.displacement = positions - previous
        self.accepted = (positions.copy(), raw)
        self.steps += 1
        if self.initial_energy is None:
            self.initial_energy = previous_raw['energyHartree']
        energy = raw['energyHartree']
        physical = raw.get('physicalRaw', raw)
        self.safe_descent = (np.isfinite(positions).all() and np.isfinite(physical['energyHartree'])
                             and np.isfinite(physical['gradientHartreePerBohr']).all()
                             and np.isfinite(energy) and energy <= self.initial_energy
                             and energy <= previous_raw['energyHartree'])

    def result(self, space, threshold, algorithm, reason):
        positions, raw = self.accepted
        metrics, converged = atom_force_convergence(positions, raw, space, threshold, self.displacement)
        return dict(positions=positions, raw=raw, energyHartree=raw['energyHartree'], convergence=metrics,
                    converged=converged, stopped=False, failed=False, warning=None,
                    optimizer=dict(name=algorithm, coordinateSystem='xyz', steps=self.steps,
                                   terminationReason='converged' if converged else reason))


def curvature_change(previous, signature, movement, normals, before, start, maximum=MAX_RELAX_STEP):
    if previous is None or previous[0] != signature:
        return 'control-definition'
    _, old_movement, old_normals = previous
    if np.linalg.norm(start - before, axis=1).max() > 2. * maximum * (1. + 1e-10):
        return 'geometry-displacement'
    if old_normals is None or old_normals.shape != normals.shape:
        return 'tangent-rank'
    if len(normals):
        alignment = np.linalg.svd(old_normals @ normals.T, compute_uv=False).min()
        if alignment < MIN_CONSTRAINT_ALIGNMENT:
            return 'tangent-rotation'
    product = np.linalg.norm(old_movement) * np.linalg.norm(movement)
    if product > 1e-20 and np.vdot(old_movement, movement) < MIN_CONTROL_ALIGNMENT * product:
        return 'control-direction'
    return None


def matching_rotation(source, destination, weights):
    left, _, right = np.linalg.svd(source.T @ (weights[:, None] * destination))
    return (left * [1., 1., np.linalg.det(left @ right)]) @ right


def motion_targets(step, settings, positions, indices, offsets, weights):
    aims = np.asarray(step['targets'], dtype=float)
    require(aims.shape == (len(indices), 3) and np.isfinite(aims).all(), 'Invalid drag targets')
    if settings['follow'] == 'spring':
        # A loaded spring can lag its pointer. Use the advance of the
        # virtual target, allowing its cumulative extension to grow.
        return aims
    points = positions[indices]
    axis = np.eye(3)['xyz'.index(settings['axis'])]
    if step['axis'] == 'distance':
        displacement = weights @ (aims - points)
        if settings['guide'] == 'axis':
            displacement = (displacement @ axis) * axis
        elif settings['guide'] == 'plane':
            displacement -= (displacement @ axis) * axis
        extent = np.linalg.norm(displacement)
        if extent > settings['step']:
            displacement *= settings['step'] / extent
        return points + displacement
    angle = min(abs(step['increment']), settings['angle'])
    if step.get('pivot') is not None and step.get('rotationAxis') is not None:
        from scipy.spatial.transform import Rotation

        pivot = vector(step['pivot'], 'rotation pivot')
        direction = unit(step['rotationAxis'], 'rotation axis')
        relative = points + offsets - pivot
        plus = Rotation.from_rotvec(np.deg2rad(angle) * direction).apply(relative)
        minus = Rotation.from_rotvec(-np.deg2rad(angle) * direction).apply(relative)
        # The observable destination chooses the sign even when the client
        # supplies an unsigned step size.
        intended = aims + offsets - pivot
        rotated = plus if np.linalg.norm(plus - intended) <= np.linalg.norm(minus - intended) else minus
        return rotated + pivot - offsets
    # Older/direct clients can provide already-rotated Cartesian targets.
    source = points + offsets
    destination = aims + offsets
    if len(indices) > 1:
        source -= weights @ source
        destination -= weights @ destination
        fit = matching_rotation(source, destination, weights)
        require(np.allclose(source @ fit, destination, atol=1e-7, rtol=1e-7),
                'Rotation targets change the rigid grip geometry')
    require(abs(step['increment']) <= settings['angle'] + 1e-7, 'Rotation step exceeds the configured angle')
    return aims


def swept_angle(step, before, after, offsets, weights):
    left, right = before + offsets, after + offsets
    axis, pivot = step.get('rotationAxis'), step.get('pivot')
    if axis is None or pivot is None:
        left -= weights @ left
        right -= weights @ right
        if min(np.linalg.norm(left), np.linalg.norm(right)) <= 1e-12:
            return None
        # Recover the smallest rigid reorientation supported by the sites
        # when an explicit pivot/axis was omitted.
        if min(np.linalg.matrix_rank(left), np.linalg.matrix_rank(right)) < 2:
            anchor = int(np.argmax(np.linalg.norm(left, axis=1)))
            a, b = left[anchor], right[anchor]
            return float(np.degrees(np.arctan2(np.linalg.norm(np.cross(a, b)), a @ b)))
        from scipy.spatial.transform import Rotation

        rotation = matching_rotation(left, right, weights)
        return float(np.degrees(Rotation.from_matrix(rotation).magnitude()))
    direction = unit(axis, 'rotation axis')
    pivot = vector(pivot, 'rotation pivot')
    left -= pivot
    right -= pivot
    left -= np.outer(left @ direction, direction)
    right -= np.outer(right @ direction, direction)
    sine = (weights @ np.cross(left, right)) @ direction
    cosine = weights @ np.einsum('ij,ij->i', left, right)
    return float(np.degrees(np.arctan2(sine, cosine)))


class GrabSession:
    def __init__(self, request, ctx):
        self.ctx = ctx
        self.settings = request['finger']
        settings = self.settings
        require(settings['follow'] in ('fixed', 'spring', 'internal') and settings['motion'] in ('move', 'turn')
                and settings['guide'] in ('free', 'axis', 'plane') and settings['axis'] in ('x', 'y', 'z'),
                'Unknown fingertip follow or motion')
        for key in ('step', 'angle', 'stiffness'):
            scalar(settings[key], f'fingertip {key}', minimum=0.)
        self.interactive_steps = settings.get('relax', DEFAULT_RELAX_STEPS)
        budget_ms = settings.get('interactiveBudgetMs')
        require(budget_ms is None or type(budget_ms) in (int,float) and np.isfinite(budget_ms) and budget_ms > 0,
                'The interactive budget must be positive and finite')
        self.interactive_seconds = None if budget_ms is None else budget_ms / 1000.
        self.adaptive_budget = settings.get('adaptiveBudget',False)
        require(type(self.adaptive_budget) is bool, 'Invalid adaptive interaction budget')
        self.seconds_per_step = None
        self.release_steps = settings.get('finalRelax', DEFAULT_RELEASE_RELAX_STEPS)
        require(type(self.interactive_steps) is int and 0 <= self.interactive_steps <= 2**53 - 1,
                'Invalid fingertip relaxation step count')
        require(type(self.release_steps) is int and 0 < self.release_steps <= 2**53 - 1,
                'Invalid fingertip release relaxation step count')
        self.algorithm = settings.get('optimizer', 'lbfgs')
        require(self.algorithm in ('lbfgs','fire2','tric','tric-rfo','sqnm','bfgs','precon-exp'), 'Unknown fingertip relaxation optimizer')
        require(ctx.geometry is None or self.algorithm not in ('tric','tric-rfo'), 'TRIC requires a molecular geometry')
        self.frame_state = {}
        self.topology = None
        self.electronic_point = None
        preset = settings.get('convergencePreset', 'loose')
        level = 'normal' if preset == 'medium' else preset
        require(level in ATOM_FORCE_PRESETS or level == 'custom', 'Unknown fingertip convergence preset')
        self.threshold = (scalar(settings.get('fmaxHartreePerBohr'), 'fingertip convergence threshold', minimum=0.)
                          if level == 'custom' else ATOM_FORCE_PRESETS[level])
        self.maximum = scalar(settings.get('maxOptimizerStep', MAX_RELAX_STEP), 'fingertip optimizer step', minimum=0.)
        require(self.threshold > 0. and self.maximum > 0., 'Fingertip convergence and optimizer step must be positive')
        self.positions = ctx.constraints.project(ctx.initial)
        self.masses = atomic_masses[atom_numbers(ctx.request)]
        self.coordinate_set = CoordinateSet(ctx.atom_ids, geometry=ctx.geometry) if settings['follow'] == 'internal' else None
        self.mobile_selection = None
        self.boundaries = self.fixed_bias = None
        staged = request.get('loadingSchedule') == STAGED_SCHEDULE
        if any(request.get(key) for key in ('walls', 'springs', 'restraints')):
            from fingertip_step_opt import BiasedObjective, HardBoundaries
            if request.get('walls'):
                require(all(wall['mode'] == 'static' for wall in request['walls']),
                        'A fingertip gesture only accepts static boundaries')
                if not staged:
                    self.boundaries = HardBoundaries(request['walls'], ctx)
            if staged or request.get('springs') or request.get('restraints'):
                fields = ExternalFields(request, ctx.atom_ids, ctx.initial, self.masses, ctx.geometry) if staged else None
                self.fixed_bias = BiasedObjective(ctx, request, self.masses, fields)
        driver = {'fire2':'ASE FIRE2','lbfgs':'projected L-BFGS'}.get(self.algorithm,self.algorithm)
        if self.boundaries is not None:
            driver = 'SLSQP with static hard boundaries'
        ctx.driver_evidence = dict(driver=driver, requestedOptimizer=self.algorithm, convergencePreset=preset,
                                   maximumRelaxationSteps=self.interactive_steps,
                                   maximumReleaseRelaxationSteps=self.release_steps, releaseRelaxationSteps=0,
                                   maximumOptimizerStepAngstrom=self.maximum, fmaxHartreePerBohr=self.threshold,
                                   retainedCurvatureSteps=0, curvatureResets={}, topologyBuilds=0,
                                   reusedAcceptedGeometryEvaluations=0, acceptedFrameObservations=0)
        if staged:
            ctx.driver_evidence.update(loadingSchedule=STAGED_SCHEDULE, boundaryTreatment='soft')
        self.optimizer = (ProjectedLBFGS(ctx, ctx.constraints, self.maximum)
                          if self.algorithm == 'lbfgs' and self.boundaries is None else None)
        self.curvature = None
        self.spring_targets = None
        self.accepted_evaluation = None
        self.accepted_control = None
        self.index, self.sequence, self.abscissa = 0, 0, 0.
        self.abscissa_unit = ('angstrom' if settings.get('coordinate') == 'B' else 'degree') if (
            settings['follow'] == 'internal') else ('degree' if settings['motion'] == 'turn' else 'angstrom')

    def first_frame(self):
        raw = self.ctx.evaluate(self.positions)
        self.accepted_evaluation = self.positions, raw
        self.ctx.driver_evidence['acceptedFrameObservations'] += 1
        objects = self.boundaries.observations(self.positions, 0.) if self.boundaries is not None else {}
        external = self.fixed_bias.bias(self.positions, objects)[0] if self.fixed_bias else 0.
        return self.frame(raw, external, {}, **({'objects': objects} if objects else {}))

    def frame(self, raw, external, measures, **extra):
        return dict(index=self.index, coordinates=self.positions, abscissa=self.abscissa,
            abscissaUnit=self.abscissa_unit, energyHartree=raw['energyHartree'], externalEnergyHartree=external / HARTREE_EV,
            energyDefinition='model-potential; separate instantaneous external-potential', measures=measures, **extra)

    def reset_curvature(self, reason):
        if self.optimizer is not None:
            self.optimizer.history.clear()
        if self.frame_state:
            self.frame_state.clear()
            self.optimizer = None
        resets = self.ctx.driver_evidence['curvatureResets']
        resets[reason] = resets.get(reason, 0) + 1

    def relax(self, start, space, objective, signature, movement, budget, seconds=None, pending=None):
        if self.boundaries is not None:
            from fingertip_step_opt import hard_relax
            result = hard_relax(start, objective, space, self.boundaries, 0., budget, self.ctx,
                                threshold=self.threshold, maximum=self.maximum)
            self.ctx.driver_evidence['reusedAcceptedGeometryEvaluations'] += objective.accepted_hits
            return result, 0
        # The SCAN point cache shares exact residual/normal evaluation between
        # convergence, retraction and projected two-loop recursion.
        initial_projected = bool(space.equations)
        if initial_projected:
            space = space.with_equations((), reuse_point_geometry=True)
            start = space.project(start)
        fixed_cell_rotation = (self.algorithm == 'bfgs' and space.geometry is not None
                               and signature[:2] == ('fixed', 'angle'))
        if self.optimizer is not None and self.optimizer.history:
            reason = curvature_change(self.curvature, signature, movement, relaxation_normals(space, start),
                                      self.positions, start, self.maximum)
            if reason is None and fixed_cell_rotation and np.any(movement):
                # Rotating the held atoms changes the potential seen by the
                # mobile atoms even when the literal free-coordinate mask is fixed.
                reason = 'rotated-periodic-anchor'
            if (reason is None and objective.spring is not None
                    and np.linalg.norm(movement, axis=1).max() > 2. * self.maximum * (1. + 1e-10)):
                reason = 'spring-target-displacement'
            if reason:
                self.reset_curvature(reason)

        carried = len(self.optimizer.history) if self.optimizer is not None else 0
        modern = self.algorithm in ('tric','tric-rfo','sqnm','bfgs','precon-exp')
        if modern and self.algorithm.startswith('tric') and self.topology is None:
            from pes_tric import TricTopology
            self.topology = TricTopology(self.positions, atom_numbers(self.ctx.request), self.ctx.request['structure'].get('bonds'))
            self.ctx.driver_evidence['topologyBuilds'] += 1
        if modern and self.electronic_point is None and hasattr(self.ctx,'optimization_point'):
            self.electronic_point = self.ctx.optimization_point()
        if carried:
            self.ctx.driver_evidence['retainedCurvatureSteps'] += 1

        limit = AcceptedRelaxationBudget(seconds, pending) if seconds is not None or pending is not None else None

        def run():
            if limit is not None:
                objective.budget = limit
            try:
                return relax_projected(start, objective, space, budget, self.threshold,
                                       self.maximum, limit.observe if limit is not None else None, self.algorithm,
                                       optimizer=None if modern else self.optimizer, return_raw=True, initial_projected=initial_projected,
                                       tric_topology=self.topology, point=ReleasePoint(objective,self.electronic_point) if modern else None,
                                       frame_state=self.frame_state if modern else None,
                                       bfgs_inverse_diagonal_limit=ROTATION_INVERSE_DIAGONAL_LIMIT
                                       if fixed_cell_rotation else None)
            except InteractiveBudgetReached as error:
                return limit.result(space, self.threshold, self.algorithm, str(error))
            finally:
                objective.budget = None
                if modern:
                    self.optimizer = self.frame_state.get('solver')

        result = run()
        if carried and result['optimizer']['terminationReason'] == 'no-feasible-step' and result['optimizer']['steps'] == 0:
            # Recover the original cold-start trajectory if transported pairs
            # could not produce any accepted move. The ionic step budget stays exact.
            self.reset_curvature('warm-no-feasible-step')
            raw = result['raw']
            objective.accepted = result['positions'], raw.get('physicalRaw', raw)
            result = run()

        self.ctx.check_cancelled()
        final = result['positions']
        require(constraint_valid(space, final), 'Relaxed step did not satisfy its exact constraints')
        history = self.optimizer is not None and self.optimizer.history
        if result['optimizer']['terminationReason'] in ('no-feasible-step', 'evaluation-failed') and history:
            self.reset_curvature(result['optimizer']['terminationReason'])
        self.curvature = signature, movement, relaxation_normals(space, final) if history else None
        self.ctx.driver_evidence['reusedAcceptedGeometryEvaluations'] += objective.accepted_hits
        return result, carried

    def step(self, step):
        self.ctx.check_cancelled()
        require(type(step['sequence']) is int and step['sequence'] > self.sequence, 'Drag step identity is out of order')
        settings, ctx = self.settings, self.ctx
        axis = step['axis']
        followed_axis = 'internal' if settings['follow'] == 'internal' else 'angle' if settings['motion'] == 'turn' else 'distance'
        require(axis == followed_axis, 'Fingertip step differs from the saved motion')
        scalar(step['increment'], 'step increment')
        geometry, identities = ctx.geometry, ctx.atom_ids
        before = self.positions
        spring = None
        internal = None
        definitions = {'frozenAtomIds': (ctx.request.get('constraints') or {}).get('frozenAtomIds', ())}
        frozen = ctx.constraints.frozen
        measures = {}
        if axis == 'internal':
            row = dict(step['coordinate'], id=f'fingertip:{step["sequence"]}')
            kind = row['type']
            require(kind == settings['coordinate'], 'Step internal-coordinate type differs from the saved motion')
            coordinates = self.coordinate_set
            indices, offsets = coordinates.resolve_endpoints(row)
            if geometry is not None and offsets is None:
                row['images'] = geometry.coordinate_images(before[list(indices)]).tolist()
                indices, offsets = coordinates.resolve_endpoints(row)
            actual, _ = primitive(before, kind, indices, offsets)
            target = scalar(row['value'], 'internal target')
            delta = wrap_degrees(target - actual) if kind == 'D' else target - actual
            bound = settings['step'] if kind == 'B' else settings['angle']
            row['value'] = actual + float(np.clip(delta, -bound, bound))
            start = before
            signature = 'internal', kind, tuple(indices), None if offsets is None else offsets.tobytes()
            movement = np.asarray([row['value'] - actual])
            internal = kind, indices, offsets, row['value']
            definitions['coordinates'] = [row]
        else:
            atom_ids, images = step['atomIds'], step.get('images')
            fixed_images = geometry is None or images is not None
            selection_key = (tuple(atom_ids), None if images is None else tuple(map(tuple, images))) if fixed_images else None
            if self.mobile_selection is not None and self.mobile_selection[0] == selection_key:
                _, indices, offsets, weights = self.mobile_selection
            else:
                indices, offsets = site_selection(atom_ids, images, identities, before, geometry)
                weights = self.masses[indices] / self.masses[indices].sum()
                if selection_key is not None:
                    self.mobile_selection = selection_key, indices, offsets, weights
            targets = motion_targets(step, settings, before, indices, offsets, weights)
            nonfixed = ~frozen[indices]
            if settings['follow'] != 'spring':
                require(np.allclose(targets[~nonfixed], before[indices[~nonfixed]], atol=1e-9, rtol=0.),
                        'Finger targets move an atom already frozen in the source')
            start = before.copy()
            signature = settings['follow'], axis, tuple(indices), offsets.tobytes()
            movement = targets - before[indices]
            if settings['ccd'] and axis == 'distance':
                start, applied = open_chain_guess(start, ctx.request['structure'], indices, targets[0], frozen, geometry)
                measures['ccdApplied'] = int(applied)
            if settings['follow'] == 'spring':
                signature = (*signature, settings['stiffness'])
                if self.spring_targets is not None and self.spring_targets[0] == signature:
                    movement = targets - self.spring_targets[1]
                spring = indices, targets, settings['stiffness'], weights
            else:
                start[indices[nonfixed]] = targets[nonfixed]
                definitions['frozenAtomIds'] = list(dict.fromkeys(
                    [*definitions['frozenAtomIds'], *(identities[i] for i in indices)]))
        space = ConstraintSpace(start, identities, definitions, equations=ctx.constraints.equations, geometry=geometry)
        walls = self.fixed_bias.fields.walls if self.fixed_bias is not None and self.fixed_bias.fields is not None else ()
        supports = tuple(np.any(wall.observe(start)[1] != 0.,axis=1).tobytes() for wall in walls)
        full_signature = (*signature, space.frozen.tobytes(), supports)
        objective = GrabObjective(ctx, self.accepted_evaluation, spring, self.fixed_bias)
        pending = getattr(ctx, 'has_pending_pointer', None)
        seconds = self.interactive_seconds
        if self.adaptive_budget and self.interactive_steps:
            # The first accepted source E/G gives a hardware- and method-specific
            # estimate until an actual gesture frame supplies a per-step cost.
            requests = getattr(ctx, 'eg_requests', 0) - getattr(ctx, 'exact_geometry_hits', 0)
            eg_cost = getattr(ctx, 'eg_seconds', 0.) / max(1, requests)
            cost = eg_cost if self.seconds_per_step is None else self.seconds_per_step
            # Budget one additional physical trial per step for backtracking.
            # A new pointer can still interrupt immediately after safe descent.
            seconds = max(seconds or 0., cost * (self.interactive_steps + 1) + eg_cost * self.interactive_steps)
            if seconds <= 0.:
                seconds = None
        started = perf_counter() if self.adaptive_budget else None
        result, carried = self.relax(start, space, objective, full_signature, movement,
                                     self.interactive_steps, seconds, pending)
        if started is not None:
            elapsed = perf_counter() - started
            completed = result['optimizer']['steps']
            if completed > 0:
                observed = elapsed / completed
                self.seconds_per_step = observed if self.seconds_per_step is None else .5*(observed+self.seconds_per_step)
            if seconds is not None:
                measures['interactiveBudgetMs'] = seconds * 1000.
        final = result['positions']
        if axis == 'internal':
            value, _ = primitive(final, kind, indices, offsets)
            difference = wrap_degrees(value - actual) if kind == 'D' else value - actual
            measures.update(internalValue=value, internalTarget=row['value'])
        else:
            translation = float(np.linalg.norm(weights @ (final[indices] - before[indices])))
            measures['displacementAngstrom'] = translation
            difference = swept_angle(step, before[indices], final[indices], offsets, weights) if axis == 'angle' else translation
            if axis == 'angle':
                measures['requestedRotationDegrees'] = step['increment']
                if difference is not None:
                    measures['rotationDegrees'] = difference
                else:
                    difference = 0.
        frame = self.accept_observation(result, objective, carried, measures, sequence=step['sequence'],
                                        abscissa=self.abscissa + abs(difference))
        self.accepted_control = space, spring, full_signature, np.zeros_like(movement), internal
        self.spring_targets = (signature, targets) if spring is not None else None
        return frame

    def accept_observation(self, result, objective, carried, measures, *, sequence, abscissa, **extra):
        final, state = result['positions'], result['raw']
        raw = state.get('physicalRaw', state)
        objects = self.boundaries.observations(final, 0.) if self.boundaries is not None else {}
        for identity, reaction in result.get('wallForces', {}).items():
            objects[identity]['metrics'].update(contactForcePN=reaction,
                                                contactForceEVPerAngstrom=reaction/EV_PER_ANGSTROM_TO_PN)
        external, external_forces = objective.bias(final, objects)
        measures.update(force_measures(raw, external_forces),
                        maxProjectedForceHartreePerBohr=result['convergence']['maxAtomForceHartreePerBohr'],
                        retainedCurvaturePairs=carried)
        ctx = self.ctx
        ctx.check_cancelled()
        self.positions, self.sequence, self.abscissa = final, sequence, abscissa
        self.index += 1
        self.accepted_evaluation = final, raw
        if result['failed']:
            measures['relaxationEvaluationFailed'] = 1.
        reason = result['optimizer']['terminationReason']
        if reason == 'interactive-budget':
            measures['interactiveBudgetReached'] = 1.
            ctx.driver_evidence['interactiveBudgetYields'] = ctx.driver_evidence.get('interactiveBudgetYields', 0) + 1
        elif reason == 'pointer-pending':
            measures['pointerPendingYield'] = 1.
            ctx.driver_evidence['pointerPendingYields'] = ctx.driver_evidence.get('pointerPendingYields', 0) + 1
        if objects:
            extra['objects'] = objects
        ctx.driver_evidence['acceptedFrameObservations'] += 1
        return self.frame(raw, external, measures, converged=result['converged'], steps=result['optimizer']['steps'],
                          stepSequence=self.sequence, **extra)

    def release(self):
        self.ctx.check_cancelled()
        if self.accepted_control is None:
            return None
        space, spring, signature, movement, internal = self.accepted_control
        self.accepted_control = None
        objective = GrabObjective(self.ctx, self.accepted_evaluation, spring, self.fixed_bias)
        if self.boundaries is not None:
            # The contact solver also enforces hard wall inequalities.
            result, carried = self.relax(self.positions, space, objective, signature, movement, self.release_steps)
        else:
            from contextlib import nullcontext
            from pes_opt import default_geometry_optimizer
            from pes_opt_state import OptimizationPoint
            from pes_core import atom_numbers
            from pes_tric import TricTopology
            algorithm = self.settings.get('releaseOptimizer') or default_geometry_optimizer(self.ctx.request, self.positions, mobile=int(np.count_nonzero(~space.frozen)))
            require(algorithm in (('bfgs','sqnm','lbfgs','fire2','precon-exp') if space.geometry is not None else ('tric-rfo','tric','sqnm','lbfgs','fire2','bfgs')), 'Unsupported release optimizer for this geometry')
            physical = getattr(self.ctx, 'physical', None)
            topology = self.topology if algorithm in ('tric','tric-rfo') else None
            if algorithm in ('tric','tric-rfo') and topology is None:
                topology = TricTopology(self.positions, atom_numbers(self.ctx.request), self.ctx.request['structure'].get('bonds'))
            with OptimizationPoint(self.ctx) if physical is not None else nullcontext() as owned:
                result = relax_projected(self.positions, objective, space, self.release_steps,
                    self.threshold, self.maximum, None, algorithm, return_raw=True,
                    tric_topology=topology, point=ReleasePoint(objective, owned))
            carried = 0
            self.ctx.driver_evidence['reusedAcceptedGeometryEvaluations'] += objective.accepted_hits
            self.ctx.driver_evidence['releaseOptimizer'] = result['optimizer']
        self.ctx.check_cancelled()
        final = result['positions']
        measures = dict(relaxationDisplacementAngstrom=float(np.linalg.norm(final - self.positions, axis=1).max()))
        if internal is not None:
            kind, indices, offsets, target = internal
            value, _ = primitive(final, kind, indices, offsets)
            measures.update(internalValue=value, internalTarget=target)
        frame = self.accept_observation(result, objective, carried, measures, sequence=self.sequence, abscissa=self.abscissa,
                                        relaxationStage='release')
        self.ctx.driver_evidence.update(releaseRelaxationSteps=result['optimizer']['steps'],
                                        releaseConverged=result['converged'],
                                        releaseTerminationReason=result['optimizer']['terminationReason'])
        return frame
