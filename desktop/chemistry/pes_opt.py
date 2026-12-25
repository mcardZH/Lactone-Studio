"""Ordinary minimization on the shared physical E/G and exact constraint space."""

import pes_convergence as four
from contextlib import ExitStack, nullcontext
from importlib.metadata import version
import math

import numpy as np

from pes_coordinates import CoordinateError
from pes_core import BOHR_ANGSTROM, HARTREE_EV, PesCancelled, PesError, frame, require
from pes_scan_ts import (ase_atoms, attach_constraints, bounded_move, constraint_valid,
                         convergence, error_details, positive,
                         recoverable_geometry_error, sella_optimizer)


OPT_PRESETS = {
    'loose': (5e-5, 4e-3),
    'normal': (5e-6, 1e-3),
    'tight': (1e-6, 8e-4),
}
SECOND_ORDER_OPTIMIZERS = ('tric-rfo', 'bfgs', 'sqnm')


def default_geometry_optimizer(request, positions, *, mobile=None):
    structure = request['structure']
    count = len(positions)
    if any((structure.get('cell') or {}).get('pbc', ())):
        if mobile is None:
            frozen = set((request.get('constraints') or {}).get('frozenAtomIds', ()))
            mobile = count - sum(atom.get('id') in frozen for atom in structure.get('atoms', ()))
        return 'bfgs' if mobile <= 500 else 'sqnm'
    if count > 500:
        return 'sqnm'
    if count >= 20:
        from pes_core import atom_numbers
        from pes_tric import topology
        if len(topology(positions, atom_numbers(request), structure.get('bonds'))[-1]) >= 20:
            return 'sqnm'
    return 'tric-rfo' if count <= 250 else 'tric'


def optimization_limits(parameters):
    preset = parameters.get('convergencePreset', 'loose')
    preset = 'normal' if preset == 'medium' else preset
    require(preset in OPT_PRESETS or preset == 'custom', 'Unknown OPT convergence preset')
    defaults = dict(zip(('energyDifferenceHartree', 'gradientNormHartreePerBohr'),
                        OPT_PRESETS['loose' if preset == 'custom' else preset]))
    if preset == 'custom':
        return {key: positive(parameters, key, value) for key, value in defaults.items()}
    return defaults


class OptimizerMetricError(RuntimeError):
    """The selected initial inverse or coordinate chart could not propose a step."""


class ProjectedLBFGS:
    """L-BFGS with secants transported to the current tangent and a retracted line search."""

    def __init__(self, ctx, space, maximum, *, initial_inverse=None, retract=bounded_move, prepare_inverse=None,
                 trial_evaluator=None, timing=None):
        self.ctx = ctx
        self.space = space
        self.maximum = maximum
        self.history = []
        self.initial_inverse = initial_inverse
        self.retract = retract
        self.prepare_inverse = prepare_inverse
        self.trials = trial_evaluator
        self.timing = timing
        self.noise_accepts = self.noise_restarts = self.noise_stops = 0

    def clock(self, name):
        return self.timing(name) if self.timing is not None else nullcontext()

    def direction(self, positions, gradient):
        full_xyz = len(self.space.free) == positions.size and not self.space.equations
        pairs = []
        for displacement, difference in self.history:
            if full_xyz:
                tangent_step, tangent_delta = displacement, difference
            else:
                tangent_step = self.space.project_vector(positions, displacement)
                tangent_delta = self.space.project_vector(positions, difference)
            curvature = float(np.vdot(tangent_step, tangent_delta))
            if curvature > 1e-12 * np.linalg.norm(tangent_step) * np.linalg.norm(tangent_delta):
                pairs.append((tangent_step, tangent_delta, curvature))
        vector = gradient.copy()
        coefficients = []
        for step, delta, curvature in reversed(pairs):
            coefficient = float(np.vdot(step, vector)) / curvature
            vector -= coefficient * delta
            coefficients.append(coefficient)
        # ASE's ordinary LBFGS uses a 70 eV/脜虏 initial curvature.
        scale = HARTREE_EV / (70. * BOHR_ANGSTROM)
        if pairs:
            _, delta, curvature = pairs[-1]
            scale = curvature / float(np.vdot(delta, delta))
        if self.initial_inverse is not None:
            if self.prepare_inverse is not None:
                self.prepare_inverse(gradient, scale)
            with self.clock('metric'):
                vector = self.initial_inverse(positions, vector)
            if not full_xyz:
                vector = self.space.project_vector(positions, vector)
        else:
            vector *= scale
        for (step, delta, curvature), coefficient in zip(pairs, reversed(coefficients)):
            vector += step * (coefficient - float(np.vdot(delta, vector)) / curvature)
        return -vector

    def step_with_fallback(self, positions, raw, evidence, accepted_steps, *, fallback, allow_line_search=False):
        try:
            return self.step(positions, raw)
        except (OptimizerMetricError, PesError) as error:
            search_failed = allow_line_search and getattr(error, 'code', None) == 'PES_OPT_LINE_SEARCH'
            if self.initial_inverse is None or not (isinstance(error, OptimizerMetricError) or search_failed):
                raise
            # Continue from the same accepted geometry and physical E/G.
            evidence.update(effectiveAlgorithm=fallback, fallbackStep=accepted_steps, fallbackReason=str(error))
            self.initial_inverse, self.prepare_inverse, self.retract = None, None, bounded_move
            self.history.clear()
            return self.step(positions, raw)
        finally:
            if self.noise_accepts or self.noise_restarts or self.noise_stops:
                evidence['precisionLineSearch'] = dict(gradientAcceptedSteps=self.noise_accepts,
                                                       steepestRestarts=self.noise_restarts,
                                                       resolutionStops=self.noise_stops)

    def step(self, positions, raw):
        gradient = self.space.project_vector(positions, raw['gradientHartreePerBohr'])
        with self.clock('stepSolve'):
            displacement = self.direction(positions, gradient)
        steepest = -gradient * (HARTREE_EV / (70. * BOHR_ANGSTROM))
        if np.vdot(gradient, displacement) >= 0.:
            self.history.clear()
            displacement = steepest.copy()
        length = float(np.linalg.norm(displacement, axis=1).max())
        if length == 0.:
            return positions, raw
        displacement *= min(1., self.maximum / length)
        factor = 1.
        energy = raw['energyHartree']
        resolution = raw.get('energyResolutionHartree', 0.)
        uncertain, restarted = 0, False
        for _ in range(25):
            self.ctx.check_cancelled()
            try:
                with self.clock('retraction'):
                    trial = self.retract(self.space, positions, positions + factor * displacement, self.maximum)
            except CoordinateError:
                factor *= .5
                continue
            step = trial - positions
            descent = float(np.vdot(gradient, step)) / BOHR_ANGSTROM
            if descent >= 0.:
                factor *= .5
                continue
            try:
                evaluated = self.ctx.evaluate(trial) if self.trials is None else self.trials.evaluate(trial)
            except PesError as error:
                if not recoverable_geometry_error(error):
                    raise
                factor *= .5
                continue
            strict = evaluated['energyHartree'] <= energy + 1e-4 * descent + 1e-13
            # Use the measured energy above its resolution. Inside that band
            # require an actual reduction of the tangent gradient and no
            # large directional overshoot before accepting a noisy energy.
            below_resolution = resolution > 0. and -descent <= resolution
            if below_resolution:
                uncertain += 1
            close_energy = below_resolution and abs(evaluated['energyHartree'] - energy) <= resolution
            gradient_accept = False
            if close_energy:
                trial_gradient = self.space.project_vector(trial, evaluated['gradientHartreePerBohr'])
                gradient_accept = (np.vdot(trial_gradient, trial_gradient) < .998 * np.vdot(gradient, gradient)
                                   and np.vdot(trial_gradient, step) / BOHR_ANGSTROM <= -.5 * descent)
            if gradient_accept or (strict and not close_energy):
                delta = self.space.project_vector(trial, evaluated['gradientHartreePerBohr'] - gradient)
                self.history.append((step, delta))
                self.history = self.history[-10:]
                self.noise_accepts += int(gradient_accept)
                return trial, evaluated
            if uncertain >= 4:
                if restarted:
                    self.noise_stops += 1
                    break
                # One useful new direction is preferable to repeatedly
                # halving a secant direction below the provider's resolution.
                length = float(np.linalg.norm(steepest, axis=1).max())
                steepest *= min(1., self.maximum / length)
                if np.array_equal(steepest, displacement):
                    self.noise_stops += 1
                    break
                self.history.clear()
                self.noise_restarts += 1
                displacement, factor, uncertain, restarted = steepest, 1., 0, True
                continue
            factor *= .5
        raise PesError('L-BFGS could not find a feasible descending step', 'PES_OPT_LINE_SEARCH')


class ExpInverse:
    # ASE's Cartesian Exp matrix has three identical independent blocks.
    # Keep the exact neighbor, stabilization and refresh policy, but factor
    # the atom-sized CSC once and solve the three components together.
    def __init__(self, atoms, space):
        from ase.constraints import FixAtoms
        from ase.optimize.precon import Exp

        self.atoms = atoms
        atoms.set_constraint(FixAtoms(mask=space.frozen))
        # Isolated structures carry no simulation cell. ASE's periodic search
        # can exhaust its cutoff before it visits even the first neighbour.
        nearest = None
        if not atoms.pbc.any() and len(atoms) > 1:
            from scipy.spatial import cKDTree
            distances, _ = cKDTree(atoms.positions).query(atoms.positions, k=2)
            nearest = float(np.max(distances[:, 1]))
        self.preconditioner = Exp(A=3., mu=1., dim=1, solver='direct', apply_cell=False, r_NN=nearest)
        self.operator = self.factor = None

    def prepare(self, positions):
        from scipy.sparse.linalg import splu

        self.atoms.positions = positions
        self.preconditioner.make_precon(self.atoms)
        if self.operator is not self.preconditioner.P:
            try:
                self.factor = splu(self.preconditioner.P)
            except RuntimeError:
                # A detached mobile component can retain translational null modes even
                # when another component is fixed. Use ASE's own diagonal stabilization.
                from scipy.sparse import eye
                matrix = self.preconditioner.P
                shift = self.preconditioner.c_stab * self.preconditioner.mu
                self.factor = splu(matrix + shift * eye(matrix.shape[0], format='csc'))
            self.operator = self.preconditioner.P

    def __call__(self, positions, gradient):
        self.prepare(positions)
        return self.factor.solve(gradient) * (HARTREE_EV / BOHR_ANGSTROM)

    def matrix(self, positions, frozen):
        self.prepare(positions)
        active = np.flatnonzero(~frozen)
        rhs = np.zeros((len(positions), len(active)))
        rhs[active, np.arange(len(active))] = 1.
        inverse = self.factor.solve(rhs)[active]
        return np.kron(inverse, np.eye(3)) * (HARTREE_EV / BOHR_ANGSTROM)


def exp_inverse(atoms, space):
    return ExpInverse(atoms, space)


def run(request, ctx, *, warm_point=None, curvature_state=None, retain_curvature=None,
        initial=None, constraint_space=None, timing=None):
    """Solve one geometry, optionally reusing the owner of a sequence point."""
    if warm_point is None and request.get('parameters', {}).get('adaptiveRelay') is True:
        from pes_relay import run_opt_relay
        from pes_fragment_diagnostics import annotate_separation
        return annotate_separation(request, run_opt_relay(request, ctx, run))
    from pes_opt_state import OptimizationPoint, potential_identity

    with OptimizationPoint(ctx) if warm_point is None else nullcontext(warm_point) as point:
        require(point.ctx is ctx, 'OPT electronic state belongs to a different evaluation context')
        if request is not ctx.request:
            require(potential_identity(request) == potential_identity(ctx.request),
                    'OPT request and evaluator describe different physical potentials')
        result = _run(request, ctx, point, curvature_state, retain_curvature, initial, constraint_space, timing)
    if warm_point is None and initial is None:
        from pes_fragment_diagnostics import annotate_separation
        return annotate_separation(request, result)
    return result


def _run(request, ctx, point, curvature_state, retain_curvature, initial, constraint_space, timing):
    parameters = request.get('parameters', {})
    algorithm = request['algorithm']
    require(algorithm in ('lbfgs', 'precon-exp', 'tric', 'fire2', *SECOND_ORDER_OPTIMIZERS),
            'Unsupported ordinary optimization algorithm')
    lbfgs = algorithm in ('lbfgs', 'precon-exp', 'tric')
    second_order = algorithm in SECOND_ORDER_OPTIMIZERS
    cell = request['structure'].get('cell')
    require(algorithm not in ('tric', 'tric-rfo') or not (cell and any(cell.get('pbc', ()))),
            'TRIC requires a nonperiodic structure')
    count = len(request['structure']['atoms'])
    require(algorithm != 'sella-ric' or count <= 500, 'Sella-RIC supports at most 500 atoms', 'PES_OPT_SELLA_RIC_SIZE')
    max_steps = positive(parameters, 'maxSteps', max(500, 2*count), integer=True)
    maximum = positive(parameters, 'maxStepAngstrom', .1)
    legacy = parameters.get('convergenceModel') == 'legacy-energy-gradient'
    limits = optimization_limits(parameters) if legacy else four.thresholds(parameters)
    space = ctx.constraints if constraint_space is None else constraint_space
    source = ctx.initial if initial is None else initial
    relay = request['operation'] == 'opt' and ctx.request.get('parameters', {}).get('adaptiveRelay') is True
    if algorithm == 'bfgs':
        from pes_second_order import FULL_BFGS_FREE_LIMIT

        require(len(space.free) <= FULL_BFGS_FREE_LIMIT, 'Full BFGS supports at most 1500 movable Cartesian components',
                'PES_OPT_BFGS_SIZE')
    final_only = parameters.get('batchFinalOnly') is True
    clock = timing if timing is not None else lambda name: nullcontext()
    with clock('retraction'):
        positions = space.project(source)
    raw = point.start(positions)
    coordinate_system = {'sella-ric': 'ric', 'tric': 'tric', 'tric-rfo': 'tric'}.get(algorithm, 'xyz')
    metadata = dict(name=algorithm, coordinateSystem=coordinate_system, maximumSteps=max_steps,
                    maxStepAngstrom=maximum, limits=limits, terminationReason='step-limit')
    if not np.array_equal(positions,source):
        metadata['inputProjectionMaxAngstrom'] = float(np.linalg.norm(positions-source,axis=1).max())
    if cell:
        metadata['fixedCellAngstrom'] = cell['vectors']
    frames = []
    accepted_corrections = {}

    def create_optimizer(resources, radius):
        atoms = ase_atoms(ctx, positions, evaluate=point.evaluate)
        if algorithm == 'fire2' or metadata.get('effectiveAlgorithm') == 'fire2':
            from ase.optimize import FIRE2
            attach_constraints(atoms, space, radius)
            optimizer = FIRE2(atoms, logfile=None, maxstep=radius)
            resources.callback(optimizer.close)
            metadata['version'] = version('ase')
        else:
            optimizer = resources.enter_context(sella_optimizer(ctx, atoms, 'qn', 'auto', radius,
                space=space, coordinate_system=coordinate_system, order=0, modern=True))
            metadata.update(version=version('sella'), order=0)
        return atoms, optimizer

    radius = maximum
    with ExitStack() as resources:
        if second_order:
            from pes_second_order import FullBFGS, SQNM, TricRFO

            with clock('metric'):
                if algorithm == 'tric-rfo':
                    topology = None
                    structure = request['structure']
                    # A valence-filtered preview may omit short contacts. Use the
                    # same geometric chart as an unbonded input in that case.
                    if (relay and structure.get('bondSource') == 'inferred'
                            and any(issue.get('kind') == 'partial' for issue in
                                    structure.get('bondPerceptionIssues') or ())):
                        from pes_core import atom_numbers
                        from pes_tric import TricTopology
                        topology = TricTopology(positions, atom_numbers(request), None)
                        metadata['topologySource'] = 'geometry-incomplete-preview'
                    optimizer = TricRFO(point, space, maximum, positions, timing, topology=topology)
                    metadata.update(driver='restricted-step-rfo', initialHessian='Lindh', version=version('scipy'))
                elif algorithm == 'bfgs':
                    optimizer = FullBFGS(point, space, maximum, exp_inverse(ase_atoms(ctx, positions), space), timing)
                    metadata.update(driver='full-inverse-bfgs', preconditioner=dict(name='Exp', A=3., mu=1.))
                else:
                    optimizer = SQNM(point, space, maximum, timing)
                    metadata['driver'] = 'stabilized-quasi-newton'
            if curvature_state is not None:
                metadata['importedSecants'] = optimizer.import_curvature_state(curvature_state, positions)
        elif lbfgs:
            inverse, prepare, metric, retract = None, None, None, bounded_move
            if algorithm == 'precon-exp':
                inverse = exp_inverse(ase_atoms(ctx, positions), space)
                metadata.update(version=version('ase'), preconditioner=dict(name='Exp', A=3., mu=1.))
            elif algorithm == 'tric':
                from pes_core import atom_numbers
                from pes_tric import SparseTric, TricTopology

                topology = TricTopology(positions, atom_numbers(request), request['structure'].get('bonds'))
                metric = SparseTric(topology, space)
                inverse, prepare, retract = metric.inverse, metric.prepare, metric.retract
                metadata.update(version=version('scipy'), driver='projected-L-BFGS',
                                fragments=len(topology.primitives[-1]))
            optimizer = ProjectedLBFGS(ctx, space, maximum, initial_inverse=inverse, retract=retract,
                                       prepare_inverse=prepare, trial_evaluator=point, timing=timing)
        else:
            atoms, optimizer = create_optimizer(resources, radius)
        quasi = optimizer if second_order else None
        displacement = positions - source
        previous_energy = None
        status = 'not-converged'
        drifting = 0
        for index in range(max_steps + 1):
            ctx.check_cancelled()
            require(constraint_valid(space, positions), 'Optimization geometry violated its exact restraints')
            if legacy:
                metrics = convergence(positions, raw['gradientHartreePerBohr'], space, displacement)
                if previous_energy is not None:
                    metrics['energyDifferenceHartree'] = abs(raw['energyHartree'] - previous_energy)
                gradient_norm = metrics['gradientNormHartreePerBohr']
                energy_difference = metrics.get('energyDifferenceHartree', math.inf)
                if gradient_norm == 0. and energy_difference > limits['energyDifferenceHartree']:
                    # Verify the stationary geometry without overwriting the last accepted step's energy difference.
                    verified = point.start(positions)
                    energy_difference = abs(verified['energyHartree'] - raw['energyHartree'])
                    metrics['stationaryEnergyVerificationHartree'] = energy_difference
                done = (metrics['constraintsSatisfied']
                        and energy_difference <= limits['energyDifferenceHartree']
                        and gradient_norm <= limits['gradientNormHartreePerBohr'])
            elif relay and initial is not None and index == 0:
                # This is a continuation, not a new stationary input. A repeated
                # seed cannot supply the missing displacement convergence.
                metrics, done = four.evaluate(space, positions, raw, displacement, limits, request['method'], 0)
            else:
                metrics, done = four.check_point(ctx, space, positions, raw, displacement, limits, index, previous_energy)
            item = frame(request, positions, raw['energyHartree'], index, 'opt', 'opt',
                         'converged' if done else 'accepted', converged=done, convergence=metrics)
            accepted_corrections = {key: raw[key] for key in ('netDispersion', 'netSolvation') if key in raw}
            if final_only:
                frames[:] = [item]
            else:
                frames.append(item)
                ctx.emit('frame', item)
                ctx.emit('progress', dict(stage='opt', completed=index, total=max_steps))
            if done:
                status = 'completed'
                metadata['terminationReason'] = 'converged'
                break
            if index == max_steps:
                break
            if relay and algorithm == 'tric-rfo' and not legacy:
                # Soft fragment motion can keep hitting the trust bound even
                # with both forces small. Leave a real step budget for FIRE2.
                force_ok = all(metrics[key] <= .5 * limits[key] for key in four.KEYS[:2])
                at_bound = metrics.get('maxAtomDisplacementBohr', 0.) * BOHR_ANGSTROM >= .95 * maximum
                drifting = drifting + 1 if at_bound else 0
                if drifting >= 3 and force_ok and max_steps - index <= min(4, max_steps // 10):
                    metadata['terminationReason'] = 'force-converged-large-steps'
                    break
            before = positions
            before_energy = raw['energyHartree']
            if second_order and space.geometry is not None and quasi.stagnant_steps >= 3:
                metadata.update(effectiveAlgorithm='fire2', handoffStep=index, handoffReason='flat-energy-and-force')
                atoms, optimizer = create_optimizer(resources, maximum)
                second_order = False
            if lbfgs or second_order:
                try:
                    if second_order:
                        positions, raw = optimizer.step(positions, raw)
                    else:
                        positions, raw = optimizer.step_with_fallback(
                            positions, raw, metadata, index, fallback='lbfgs', allow_line_search=algorithm == 'tric')
                    point.accept(positions, raw)
                except PesError as error:
                    if error.code != 'PES_OPT_LINE_SEARCH':
                        raise
                    if not (second_order and cell and any(cell.get('pbc', ()))):
                        metadata.update(terminationReason='no-feasible-step', lastTrialError=error_details(error))
                        break
                    point.reject()
                    metadata.update(effectiveAlgorithm='fire2', handoffStep=index, handoffReason=('unresolved-energy-stagnation' if quasi.unresolved_trials else 'line-search-stagnation'))
                    atoms, optimizer = create_optimizer(resources, maximum)
                    second_order = False
            if not (lbfgs or second_order):
                for retry in range(25):
                    ctx.check_cancelled()
                    if retry:
                        atoms, optimizer = create_optimizer(resources, radius)
                    try:
                        with clock('stepSolve'):
                            optimizer.step()
                        trial = atoms.positions.copy()
                        if not np.isfinite(trial).all() or not constraint_valid(space, trial):
                            raise CoordinateError('Optimization proposal violated its exact restraints')
                        evaluated = point.evaluate(trial)
                    except (CoordinateError, PesError) as error:
                        if not recoverable_geometry_error(error):
                            raise
                        # The step may already have mutated the integrator and
                        # geometry. Rebuild from the last valid accepted point.
                        point.reject()
                        resources.close()
                        radius *= .5
                        metadata['rejectedTrials'] = metadata.get('rejectedTrials', 0) + 1
                        metadata['lastTrialError'] = error_details(error)
                    else:
                        optimizer.nsteps += 1
                        positions, raw = trial, evaluated
                        point.accept(positions, raw)
                        break
                else:
                    metadata['terminationReason'] = 'no-feasible-step'
                    break
            displacement = positions - before
            if not np.any(displacement):
                metadata['terminationReason'] = 'no-feasible-step'
                break
            previous_energy = before_energy
    if lbfgs and metric is not None:
        metadata['tricMetric'] = metric.evidence()
    if quasi is not None:
        metadata.update(quasi.evidence())
        if retain_curvature is not None:
            retain_curvature(quasi.export_curvature_state())
    metadata['electronicTrialOwnership'] = point.evidence()
    final = frames[-1]
    provenance = dict(optimizer=metadata, acceptedSteps=final['step'], convergence=metrics,
                      convergenceCriterion='accepted-energy-difference-and-projected-gradient-norm' if legacy else four.CRITERION,
                      convergenceThresholds=limits)
    if metrics.get('convergenceChannel'):
        provenance['convergenceChannel'] = metrics['convergenceChannel']
    if accepted_corrections:
        provenance.update(accepted_corrections, netEnergyFrameId=final['id'])
    if parameters.get('rebuildBonds') is True and not (cell and any(cell.get('pbc', ()))) and request['method'] == 'gfn2':
        ctx.check_cancelled()
        try:
            # The accepted frame may already have been emitted. Keep its
            # numerical record intact and bind optional WBO by frame identity.
            data = point.bond_orders(final['positions'], need_bond_orders=True)
            native_version = getattr(ctx, 'runtime', {}).get('version')
            require(isinstance(native_version, str) and native_version, 'Missing xTB WBO provider version', 'PES_BOND_ORDERS_INVALID')
            atoms = request['structure']['atoms']
            orders = data['bondOrders']
            entries = [dict(atomIds=[atom['id'], atoms[j]['id']], value=float(orders[i, j]))
                       for i, atom in enumerate(atoms) for j in range(i + 1, len(atoms)) if orders[i, j] >= .1]
            provenance['finalBondOrders'] = dict(frameId=final['id'], definition='mayer-ao', sourceField='wbo',
                                                threshold=.1, entries=entries, version=native_version)
            if data.get('bondOrderSourceField'):
                provenance['finalBondOrders']['providerSourceField'] = data['bondOrderSourceField']
        except PesCancelled:
            raise
        except (ValueError, OSError) as error:
            metadata['bondOrderWarning'] = error_details(error)
    return dict(status=status, frames=frames, series=[dict(id='opt', kind='opt')], provenance=provenance)
