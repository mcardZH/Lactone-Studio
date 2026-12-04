"""Ordinary minimization on the shared physical E/G and exact constraint space."""

from contextlib import ExitStack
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

    def __init__(self, ctx, space, maximum, *, initial_inverse=None, retract=bounded_move, prepare_inverse=None):
        self.ctx = ctx
        self.space = space
        self.maximum = maximum
        self.history = []
        self.initial_inverse = initial_inverse
        self.retract = retract
        self.prepare_inverse = prepare_inverse
        self.noise_accepts = self.noise_restarts = self.noise_stops = 0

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
        # ASE's ordinary LBFGS uses a 70 eV/Å² initial curvature.
        scale = HARTREE_EV / (70. * BOHR_ANGSTROM)
        if pairs:
            _, delta, curvature = pairs[-1]
            scale = curvature / float(np.vdot(delta, delta))
        if self.initial_inverse is not None:
            if self.prepare_inverse is not None:
                self.prepare_inverse(gradient, scale)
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
                evaluated = self.ctx.evaluate(trial)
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


def exp_inverse(atoms, space):
    from ase.constraints import FixAtoms
    from ase.optimize.precon import Exp
    from scipy.sparse.linalg import splu

    atoms.set_constraint(FixAtoms(mask=space.frozen))
    # ASE's Cartesian Exp matrix has three identical independent blocks.
    # Keep the exact neighbor, stabilization and refresh policy, but factor
    # the atom-sized CSC once and solve the three components together.
    preconditioner = Exp(A=3., mu=1., dim=1, solver='direct', apply_cell=False)
    matrix, factor = None, None

    def apply(positions, gradient):
        nonlocal matrix, factor
        atoms.positions = positions
        preconditioner.make_precon(atoms)
        if matrix is not preconditioner.P:
            try:
                factor = splu(preconditioner.P)
            except RuntimeError as error:
                raise OptimizerMetricError('Singular sparse Exp preconditioner') from error
            matrix = preconditioner.P
        return factor.solve(gradient) * (HARTREE_EV / BOHR_ANGSTROM)

    return apply


def run(request, ctx):
    parameters = request.get('parameters', {})
    algorithm = request['algorithm']
    require(algorithm in ('lbfgs', 'precon-exp', 'tric', 'fire2', 'sella-xyz', 'sella-ric'),
            'Unsupported ordinary optimization algorithm')
    lbfgs = algorithm in ('lbfgs', 'precon-exp', 'tric')
    cell = request['structure'].get('cell')
    require(algorithm != 'tric' or not (cell and any(cell.get('pbc', ()))), 'TRIC requires a nonperiodic structure')
    max_steps = positive(parameters, 'maxSteps', 500, integer=True)
    maximum = positive(parameters, 'maxStepAngstrom', .1)
    limits = optimization_limits(parameters)
    space = ctx.constraints
    final_only = parameters.get('batchFinalOnly') is True
    positions = space.project(ctx.initial)
    raw = ctx.evaluate(positions)
    coordinate_system = {'sella-ric': 'ric', 'tric': 'tric'}.get(algorithm, 'xyz')
    metadata = dict(name=algorithm, coordinateSystem=coordinate_system, maximumSteps=max_steps,
                    maxStepAngstrom=maximum, limits=limits, terminationReason='step-limit')
    if cell:
        metadata['fixedCellAngstrom'] = cell['vectors']
    frames = []
    accepted_corrections = {}

    def create_optimizer(resources, radius):
        atoms = ase_atoms(ctx, positions)
        if algorithm == 'fire2':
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
        if lbfgs:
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
                                       prepare_inverse=prepare)
        else:
            atoms, optimizer = create_optimizer(resources, radius)
        displacement = positions - ctx.initial
        previous_energy = None
        status = 'not-converged'
        for index in range(max_steps + 1):
            ctx.check_cancelled()
            require(constraint_valid(space, positions), 'Optimization geometry violated its exact restraints')
            metrics = convergence(positions, raw['gradientHartreePerBohr'], space, displacement)
            if previous_energy is not None:
                metrics['energyDifferenceHartree'] = abs(raw['energyHartree'] - previous_energy)
            gradient_norm = metrics['gradientNormHartreePerBohr']
            energy_difference = metrics.get('energyDifferenceHartree', math.inf)
            if gradient_norm == 0. and energy_difference > limits['energyDifferenceHartree']:
                # Verify the stationary geometry without overwriting the last accepted step's energy difference.
                verified = ctx.evaluate(positions)
                energy_difference = abs(verified['energyHartree'] - raw['energyHartree'])
                metrics['stationaryEnergyVerificationHartree'] = energy_difference
            done = (metrics['constraintsSatisfied']
                    and energy_difference <= limits['energyDifferenceHartree']
                    and gradient_norm <= limits['gradientNormHartreePerBohr'])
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
            before = positions
            before_energy = raw['energyHartree']
            if lbfgs:
                try:
                    positions, raw = optimizer.step_with_fallback(
                        positions, raw, metadata, index, fallback='lbfgs', allow_line_search=algorithm == 'tric')
                except PesError as error:
                    if error.code != 'PES_OPT_LINE_SEARCH':
                        raise
                    metadata.update(terminationReason='no-feasible-step', lastTrialError=error_details(error))
                    break
            else:
                for retry in range(25):
                    ctx.check_cancelled()
                    if retry:
                        atoms, optimizer = create_optimizer(resources, radius)
                    try:
                        optimizer.step()
                        trial = atoms.positions.copy()
                        if not np.isfinite(trial).all() or not constraint_valid(space, trial):
                            raise CoordinateError('Optimization proposal violated its exact restraints')
                        evaluated = ctx.evaluate(trial)
                    except (CoordinateError, PesError) as error:
                        if not recoverable_geometry_error(error):
                            raise
                        # The step may already have mutated the integrator and
                        # geometry. Rebuild from the last valid accepted point.
                        resources.close()
                        radius *= .5
                        metadata['rejectedTrials'] = metadata.get('rejectedTrials', 0) + 1
                        metadata['lastTrialError'] = error_details(error)
                    else:
                        optimizer.nsteps += 1
                        positions, raw = trial, evaluated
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
    final = frames[-1]
    provenance = dict(optimizer=metadata, acceptedSteps=final['step'], convergence=metrics,
                      convergenceCriterion='accepted-energy-difference-and-projected-gradient-norm',
                      convergenceThresholds=limits)
    if accepted_corrections:
        provenance.update(accepted_corrections, netEnergyFrameId=final['id'])
    if parameters.get('rebuildBonds') is True and not (cell and any(cell.get('pbc', ()))) and request['method'] == 'gfn2':
        ctx.check_cancelled()
        try:
            # The accepted frame may already have been emitted. Keep its
            # numerical record intact and bind optional WBO by frame identity.
            data = ctx.evaluate(final['positions'], need_bond_orders=True)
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
