"""Cartesian CI-NEB with stable physical nodes and observed force criteria.

The caller owns S-IDPP preparation and whole-round persistence. Each calculator
owns one stable electronic node; geometry optimizers update the coupled band.
"""
from __future__ import annotations

import math

import numpy as np
from ase import Atoms, __version__ as ase_version
from ase.calculators.calculator import Calculator, all_changes
from ase.data import covalent_radii
from ase.mep import NEB
from ase.mep.neb import ImprovedTangentMethod
from ase.optimize import FIRE, LBFGS
from ase.optimize.fire2 import FIRE2

from pes_coordinates import CoordinateError
from pes_core import BOHR_ANGSTROM, HARTREE_EV, NET_METHODS, PesCancelled, PesError, path_energy_components


EV_PER_ANGSTROM = HARTREE_EV / BOHR_ANGSTROM
KCAL_PER_HARTREE = 627.5094740631
OCI_HANDOFF_CURVATURE = -.002
ZOOM_MIN_SPACING = .08
ZOOM_FORCE_LIMITS = {'loose': .020, 'medium': .0125, 'normal': .0125, 'tight': .005}
PRESETS = {
    'loose': (.020, .010, .002, .001),
    'medium': (.005, .0025, .0005, .00025),
    'normal': (.005, .0025, .0005, .00025),
    'tight': (.001, .0005, .0001, .00005),
}


class NebInputError(PesError):
    pass


def _positive(options, name, default):
    value = options.get(name, default)
    if isinstance(value, bool) or not isinstance(value, (float, int)) or not math.isfinite(value) or value <= 0:
        raise NebInputError(f'{name} requires a positive finite value')
    return float(value)


def neb_settings(options):
    """New profiles use four independent criteria; old explicit scales survive."""
    profile = options.get('executionProfile')
    if profile not in (None, 'pes-v222'):
        raise NebInputError('Unsupported CI-NEB execution profile')
    modern = profile == 'pes-v222'
    unified = options.get('policyVersion') == 'v212'
    # New drafts send L-BFGS explicitly. Missing values on historical
    # requests retain the optimizer implied by their original profile.
    optimizer = options.get('nebOptimizer', 'fire2' if modern else 'fire')
    if not isinstance(optimizer, str) or optimizer.lower() not in ('fire', 'fire2', 'lbfgs', 'sqnm'):
        raise NebInputError('Unsupported CI-NEB geometry optimizer')
    if options.get('coordinateSystem', 'xyz') != 'xyz':
        raise NebInputError('CI-NEB requires Cartesian XYZ coordinates')
    maximum = options.get('nebIterations', 1000)
    if type(maximum) is not int or maximum < 1:
        raise NebInputError('nebIterations requires a positive integer')
    preset = options.get('nebConvergencePreset', 'loose' if modern else 'legacy-explicit')
    if modern and preset not in (*PRESETS, 'custom'):
        raise NebInputError('Unknown CI-NEB convergence preset')
    defaults = PRESETS.get(preset, PRESETS['loose']) if modern else (.001, .0005, .0005, .00025)
    fields = ('nebMaxForce', 'nebRmsForce', 'ciMaxForce', 'ciRmsForce')
    if modern and preset == 'custom' and any(key not in options for key in fields):
        raise NebInputError('Custom CI-NEB convergence requires all four force thresholds')
    normal_max, normal_rms, ci_max, ci_rms = (defaults if unified and preset != 'custom' else
        [_positive(options, key, default) for key, default in zip(fields, defaults)])
    scale = _positive(options, 'ciToleranceScale', 10.) if not modern else None
    return dict(profile=profile, modern=modern, optimizer=optimizer.lower(), preset=preset,
                maximum=maximum, normal_max=normal_max, normal_rms=normal_rms,
                ci_max=ci_max, ci_rms=ci_rms, scale=scale,
                final_normal_max=normal_max if modern else ci_max * scale,
                final_normal_rms=normal_rms if modern else ci_rms * scale,
                trigger=_positive(options, 'ciTriggerForce', .2),
                spring=_positive(options, 'springConstantEvAngstrom2', .1),
                step=_positive(options, 'nebComponentStepAngstrom', .1))


def _bounded_project(space, base, displacement, limit):
    proposed = float(np.max(np.abs(displacement)))
    fraction = min(1., limit / proposed) if proposed else 1.
    while fraction >= np.finfo(float).eps:
        try:
            trial = space.project(base + fraction * displacement)
        except CoordinateError:
            fraction *= .5
            continue
        if np.max(np.abs(trial - base)) <= limit + 1e-12:
            return trial
        fraction *= .5
    raise NebInputError('Could not retract the NEB step inside its Cartesian component bounds')


class PhysicalNodeCalculator(Calculator):
    implemented_properties = ['energy', 'forces']

    def __init__(self, ctx, node_id):
        super().__init__()
        self.ctx, self.node_id = ctx, node_id
        self.energy_hartree = None
        self.evaluated_positions = None
        self.active_dofs = None
        self.energy_components = {}

    def calculate(self, atoms=None, properties=('energy', 'forces'), system_changes=all_changes):
        # A failed native evaluation cannot re-sign the previous energy with
        # Calculator.calculate()'s newly assigned atoms/positions.
        self.energy_hartree = self.evaluated_positions = self.active_dofs = None
        self.energy_components = {}
        xyz = atoms.get_positions()
        value = self.ctx.evaluate(xyz, node_id=self.node_id)
        self.accept(atoms, value)

    def accept(self, atoms, value):
        super().calculate(atoms)
        xyz = atoms.get_positions()
        force = -np.asarray(value['gradientHartreePerBohr']) * EV_PER_ANGSTROM
        force, self.active_dofs = self.ctx.constraints.project_vector(xyz, force, return_dof=True)
        self.results = {'energy': value['energyHartree'] * HARTREE_EV,
                        'forces': force}
        self.energy_hartree = value['energyHartree']
        self.evaluated_positions = xyz.copy()
        self.energy_components = path_energy_components(value)


class ConstrainedTangent(ImprovedTangentMethod):
    def __init__(self, neb, space):
        super().__init__(neb)
        self.space, self.tangents = space, {}
        self.mode = None

    def get_tangent(self, state, spring1, spring2, i):
        tangent = super().get_tangent(state, spring1, spring2, i)
        if np.linalg.norm(tangent) <= 1e-12:
            tangent = spring1.t + spring2.t
        tangent = self.space.project_vector(state.images[i].positions, tangent)
        length = float(np.linalg.norm(tangent))
        if not math.isfinite(length) or length <= 1e-12:
            raise NebInputError('NEB tangent vanished in the allowed Cartesian space')
        tangent = tangent / length
        if self.mode is not None and self.neb.climb and i == state.imax:
            mode = self.space.project_vector(state.images[i].positions,self.mode)
            norm = np.linalg.norm(mode)
            if norm > 1e-12:
                mode = mode/norm
                tangent = .35*tangent+.65*mode*(1. if np.vdot(mode,tangent)>=0. else -1.)
                tangent /= np.linalg.norm(tangent)
        self.tangents[i] = tangent
        return self.tangents[i]


class BoundedBand(NEB):
    def __init__(self, images, space, spring=.1, component_step=.1):
        super().__init__(images, k=spring, climb=False, method='improvedtangent', parallel=False)
        self.neb_method = ConstrainedTangent(self, space)
        self.space, self.component_step = space, component_step
        self.largest_step, self.last_effective, self.step_origin = 0., None, None
        self.trial_energy = None
        if images[0].calc.ctx.request.get('method') in NET_METHODS:
            left, right = np.triu_indices(self.natoms, 1)
            mobile = ~(space.frozen[left] & space.frozen[right])
            left, right = left[mobile], right[mobile]
            radii = covalent_radii[images[0].numbers]
            self.collision_pairs = (left, right, (.55 * (radii[left] + radii[right])) ** 2)
        else:
            self.collision_pairs = None

    def begin_step(self):
        # FIRE2 may backtrack and evaluate more than once in one update. All
        # proposals are bounded against this same accepted outer-step origin.
        self.step_origin = self.get_positions().reshape(-1, self.natoms, 3).copy()
        if self.collision_pairs is not None:
            self.trial_energy = [image.calc.energy_hartree for image in self.images[1:-1]]

    def finish_step(self):
        displacement = self.get_positions().reshape(-1, self.natoms, 3) - self.step_origin
        self.largest_step = max(self.largest_step, float(np.max(np.abs(displacement))))
        self.step_origin = self.trial_energy = None

    def rollback_step(self, calculators):
        for image, xyz, state in zip(self.images[1:-1], self.step_origin, calculators):
            image.positions[:] = xyz
            image.calc.__dict__.update(state)
        self.step_origin = self.trial_energy = self.last_effective = None
        self.neb_method.tangents.clear()

    def set_positions(self, positions, adjust_positions=True):
        proposals = np.asarray(positions).reshape(-1, self.natoms, 3)
        bases = self.step_origin if self.step_origin is not None else [image.positions for image in self.images[1:-1]]
        updates = [_bounded_project(self.space, base, proposal - base, self.component_step)
                   for base, proposal in zip(bases, proposals)]
        # The bundled ASE NEB derives through DyNEB, whose public setter does
        # not expose BaseNEB's adjust_positions keyword.
        super().set_positions(np.concatenate(updates))
        self.last_effective = None

    def get_forces(self):
        if self.last_effective is None:
            if self.trial_energy is not None:
                from pes_path_enm import pair_vectors
                left, right, limit = self.collision_pairs
                for image, start in zip(self.images[1:-1], self.step_origin):
                    if np.array_equal(image.positions, start):
                        continue
                    vectors = pair_vectors(self.space, image.positions, left, right)
                    if np.any(np.einsum('ij,ij->i', vectors, vectors) < limit):
                        raise PesError('NET band trial contains an atomic collision', 'PES_NET_GEOMETRY')
            self.evaluate_images()
            forces = super().get_forces().reshape(-1, self.natoms, 3)
            if self.trial_energy is not None:
                for image, old in zip(self.images[1:-1], self.trial_energy):
                    if old is not None and (image.calc.energy_hartree - old) * KCAL_PER_HARTREE > 80.:
                        raise PesError('NET band trial raised a bead by more than 80 kcal/mol', 'PES_NET_ENERGY_SPIKE')
            self.last_effective = np.concatenate([self.space.project_vector(image.positions, force)
                                                for image, force in zip(self.images[1:-1], forces)])
        return self.last_effective.copy()

    def evaluate_images(self):
        context = self.images[0].calc.ctx
        if not getattr(context, 'supports_evaluation_batch', False):
            return
        images = [image for image in self.images if image.calc.evaluated_positions is None
                  or not np.array_equal(image.positions, image.calc.evaluated_positions)]
        if not images:
            return  # Fixed endpoints and a force-only CI reproject are cache hits.
        results = context.evaluate_many([(image.calc.node_id, image.positions) for image in images])
        if len(results) != len(images):
            raise NebInputError('Physical band evaluation did not return every requested bead status')
        failure = None
        for image, value in zip(images, results):
            try:
                if isinstance(value, Exception):
                    raise value
                image.calc.accept(image, value)
            except Exception as error:
                failure = failure or error
        if failure is not None:
            raise failure

    def activate_climbing(self):
        self.climb, self.last_effective, self.step_origin = True, None, None


class BandLBFGS(LBFGS):
    """ASE L-BFGS on the coupled NEB force field, with safe curvature resets."""

    def update(self, pos, forces, r0, f0):
        if self.iteration > 0:
            step, delta = pos - r0, f0 - forces
            curvature = float(np.dot(step, delta))
            if not math.isfinite(curvature) or curvature <= 1e-12 * np.linalg.norm(step) * np.linalg.norm(delta):
                # A stationary or nonpositive secant carries no usable
                # inverse-curvature information for this projected force field.
                self.initialize()
        super().update(pos, forces, r0, f0)

    def determine_step(self, displacement):
        band = self.atoms
        blocks = np.asarray(displacement).reshape(-1, band.natoms, 3)
        projected = np.concatenate([band.space.project_vector(image.positions, block)
                                    for image, block in zip(band.images[1:-1], blocks)]).ravel()
        extent = float(np.max(np.abs(projected)))
        return projected * (band.component_step / extent) if extent > band.component_step else projected


class BandSQNM:
    """Significant-subspace inverse curvature for the coupled, nonconservative band force."""
    def __init__(self, band):
        self.band = band
        self.initialize()

    def initialize(self):
        self.history = []
        self.previous = None
        self.alpha = 1. / 70.  # Angstrom squared / eV

    def step(self):
        from pes_second_order import significant_subspace
        x = self.band.get_positions().ravel()
        f = self.band.get_forces().ravel()
        if self.previous is not None:
            old_x, old_f = self.previous
            displacement, change = x - old_x, old_f - f
            if np.linalg.norm(displacement) > 1e-10:
                self.history.append((displacement, change))
                self.history = self.history[-12:]
                alignment = np.dot(f, old_f)
                scale = np.linalg.norm(f) * np.linalg.norm(old_f)
                if alignment > .8 * scale:
                    self.alpha *= 1.1
                elif alignment < .2 * scale:
                    self.alpha *= .65
        direction = self.alpha * f
        if self.history:
            steps, changes = zip(*self.history)
            modes, curvature = significant_subspace(steps, changes)
            direction += modes @ ((1. / curvature - self.alpha) * (modes.T @ f))
        self.previous = x.copy(), f.copy()
        self.band.set_positions((x + direction).reshape(-1, 3))

    def close(self):
        self.initialize()


def force_stats(force, dofs):
    values = np.asarray(force)
    if not values.size:
        return dict(maxHartreePerBohr=0., rmsHartreePerBohr=0., activeDofs=0)
    if dofs <= 0:
        raise NebInputError('NEB has no active Cartesian coordinates')
    return dict(maxHartreePerBohr=float(np.max(np.abs(values))) / EV_PER_ANGSTROM,
                rmsHartreePerBohr=float(np.linalg.norm(values)) / (EV_PER_ANGSTROM * math.sqrt(dofs)),
                activeDofs=int(dofs))


def neb_state(band):
    effective = band.get_forces().reshape(-1, band.natoms, 3)
    statistics, perpendiculars, dofs = {}, {}, {}
    for i, image in enumerate(band.images[1:-1], 1):
        physical, tangent = band.real_forces[i], band.neb_method.tangents[i]
        perpendicular = physical - np.vdot(physical, tangent) * tangent
        dofs[i] = getattr(image.calc, 'active_dofs', None)
        if dofs[i] is None:
            _, dofs[i] = band.space.project_vector(image.positions, physical, return_dof=True)
        perpendiculars[i] = perpendicular
        statistics[i] = dict(physicalForce=force_stats(physical, dofs[i]),
                             perpendicularForce=force_stats(perpendicular, dofs[i]),
                             effectiveForce=force_stats(effective[i - 1], dofs[i]))
    normal = [i for i in statistics if not band.climb or i != band.imax]
    pool = force_stats([perpendiculars[i] for i in normal], sum(dofs[i] for i in normal))
    trigger = max(row['perpendicularForce']['maxHartreePerBohr'] for row in statistics.values())
    return statistics, pool, trigger


def _within(stats, maximum, rms):
    return stats['maxHartreePerBohr'] <= maximum and stats['rmsHartreePerBohr'] <= rms


def make_optimizer(name, band):
    if name == 'sqnm':
        return BandSQNM(band)
    optimizer = {'fire': FIRE, 'fire2': FIRE2, 'lbfgs': BandLBFGS}[name]
    if name == 'lbfgs':
        # NEB forces include perpendicular and spring terms. A line search
        # on the physical image energies would optimize the wrong objective.
        return optimizer(band, logfile=None, use_line_search=False)
    limit = band.component_step * math.sqrt(3 * band.natoms * (band.nimages - 2))
    return optimizer(band, logfile=None, maxstep=limit)


class BandStepper:
    def __init__(self, band, name):
        self.band, self.name = band, name
        self.active = name
        self.optimizer = make_optimizer(name, band)
        self.failures = self.damping = 0

    def reset(self, name):
        self.optimizer.close()
        self.active = name
        self.optimizer = make_optimizer(name, self.band)

    def step(self, reset_guesses, record_recovery):
        from pes_scan_ts import recoverable_geometry_error

        band = self.band
        band.begin_step()
        calculators = [image.calc.__dict__.copy() for image in band.images[1:-1]]
        try:
            self.optimizer.step()
            band.get_forces()
        except (CoordinateError, PesError) as error:
            code = getattr(error, 'code', 'coordinate-error')
            if not recoverable_geometry_error(error) and code != 'PES_NET_ENERGY_SPIKE':
                raise
            band.rollback_step(calculators)
            if self.failures >= 3:
                raise
            reset_guesses()
            self.failures += 1
            band.component_step *= .5
            recovering = self.name == 'lbfgs' and self.failures >= 2
            if recovering:
                self.damping = 5
            self.reset('fire2' if recovering else self.active)
            record_recovery(code, self.active, band.component_step)
            return False
        band.finish_step()
        self.failures = 0
        if self.damping:
            self.damping -= 1
            if not self.damping:
                self.reset(self.name)
        return True

    def close(self):
        self.optimizer.close()


def reset_trial_guesses(ctx, images, node_ids):
    nodes = [image.calc.node_id for image in images]
    release = getattr(ctx, 'release_nodes', None)
    if release is not None:
        release(nodes)
    elif hasattr(ctx, 'release_node'):
        for node in nodes:
            ctx.release_node(node)
    pin = getattr(ctx, 'pin_node', None)
    if pin is not None:
        for node in nodes:
            pin(node, node_ids.index(node))


def effective_endpoint_energies(energies):
    def endpoint(end, neighbor):
        return neighbor if (end - neighbor) * KCAL_PER_HARTREE > .5 else end

    return endpoint(energies[0], energies[1]), endpoint(energies[-1], energies[-2])


def run_ci_neb(reference, symbols, ctx, options, result):
    settings = neb_settings(options)
    metadata = result.provenance
    label = settings['optimizer'].upper()
    metadata.update(driver=f'ASE NEB/{label}', optimizer=label, aseVersion=ase_version,
                    tangent='improvedtangent', coordinateSystem='xyz',
                    executionProfile=settings['profile'], convergencePreset=settings['preset'],
                    forceUnit='hartree/bohr', maximumIterations=settings['maximum'],
                    springConstantEvAngstrom2=settings['spring'], maximumComponentStepAngstrom=settings['step'],
                    thresholdsHartreePerBohr=dict(normalMax=settings['normal_max'], normalRms=settings['normal_rms'],
                                                 climbMax=settings['ci_max'], climbRms=settings['ci_rms'],
                                                 climbNormalMax=settings['final_normal_max'], climbNormalRms=settings['final_normal_rms'],
                                                 climbTrigger=settings['trigger']),
                    normalForceScope='all-non-climbing-internal-components' if settings['modern'] else 'per-image-legacy',
                    ordinaryIterations=0, climbingIterations=0, totalIterations=0,
                    optimizerResets=0, largestAcceptedComponentStepAngstrom=0.)
    if settings['scale'] is not None:
        metadata['thresholdsHartreePerBohr']['climbNormalNodeScale'] = settings['scale']
    # The band uses continuous anchored Cartesian images for its springs.
    # Each physical calculator still evaluates the request's fixed cell.
    images = [Atoms(symbols, positions=xyz, pbc=False) for xyz in reference]
    node_ids = [f'ci-neb:bead:{i}' for i in range(len(images))]
    pin_node = getattr(ctx, 'pin_node', None)
    for index, (image, node_id) in enumerate(zip(images, node_ids)):
        if pin_node is not None:
            pin_node(node_id, index)
        image.calc = PhysicalNodeCalculator(ctx, node_id)
    metadata['physicalNodeIds'] = node_ids
    band = BoundedBand(images, ctx.constraints, settings['spring'], settings['step'])
    stepper, completed = BandStepper(band, settings['optimizer']), 0
    metadata['bandRecoveries'] = []
    lbfgs_climbing_bead = None

    def remember_interrupted(step):
        # E/G proven for these exact coordinates survives a dependent error.
        partial = {}
        for i, image in enumerate(images):
            calculator = image.calc
            if (calculator.energy_hartree is not None and calculator.evaluated_positions is not None
                    and np.array_equal(calculator.evaluated_positions, image.positions)):
                partial[i] = (image.positions.copy(), calculator.energy_hartree, step, calculator.energy_components)
        phase = 'ci-neb-climb' if band.climb else 'ci-neb-ordinary'
        result.remember_partial(partial, phase + '-interrupted')

    try:
        while True:
            ctx.check_cancelled()
            try:
                statistics, pool, trigger = neb_state(band)
            except Exception:
                remember_interrupted(completed)
                raise
            energies = [image.calc.energy_hartree for image in images]
            endpoints = effective_endpoint_energies(energies)
            metadata['endpointBarrierReference'] = dict(actualHartree=[energies[0], energies[-1]], effectiveHartree=endpoints)
            internal_barrier = bool(band.emax / HARTREE_EV > max(endpoints))
            if not band.climb:
                ordinary_ready = (_within(pool, settings['normal_max'], settings['normal_rms']) if settings['modern'] else
                                  all(_within(row['perpendicularForce'], settings['normal_max'], settings['normal_rms'])
                                      for row in statistics.values()))
                metadata['ordinaryCriteriaMetAtLastCheck'] = ordinary_ready
                if trigger < settings['trigger'] and internal_barrier:
                    metadata['climbActivation'] = dict(iteration=completed, nextUpdateIteration=completed + 1,
                                                       maximumPerpendicularForceHartreePerBohr=trigger,
                                                       bead=int(band.imax) + 1, nodeId=node_ids[band.imax])
                    band.activate_climbing()
                    stepper.reset(stepper.active)
                    metadata['optimizerResets'] += 1
                    # Reproject cached physical E/G into CI forces at the same
                    # geometry. Record this physical round once, not twice.
                    continue
            phase = 'ci-neb-climb' if band.climb else 'ci-neb-ordinary'
            if band.climb and settings['optimizer'] in ('lbfgs','sqnm'):
                if lbfgs_climbing_bead is not None and band.imax != lbfgs_climbing_bead:
                    stepper.optimizer.initialize()
                    metadata['optimizerResets'] += 1
                lbfgs_climbing_bead = band.imax
            state = {i: (image.positions.copy(), image.calc.energy_hartree, completed,
                         {**image.calc.energy_components, **statistics.get(i, {}),
                          **({'climbingImage': True} if band.climb and i == band.imax else {})})
                     for i, image in enumerate(images)}
            result.remember_band(state, phase)
            metadata['lastNormalPerpendicularForce'] = pool
            metadata['largestAcceptedComponentStepAngstrom'] = band.largest_step
            metadata['hasInternalBarrier'] = internal_barrier
            if band.climb:
                ci_ready = _within(statistics[band.imax]['physicalForce'], settings['ci_max'], settings['ci_rms'])
                normal_ready = (_within(pool, settings['final_normal_max'], settings['final_normal_rms']) if settings['modern'] else
                                all(_within(row['perpendicularForce'], settings['final_normal_max'], settings['final_normal_rms'])
                                    for i, row in statistics.items() if i != band.imax))
                if ci_ready and normal_ready:
                    metadata['completionReason'] = 'climbing-image-and-normal-forces-converged'
                    return 'completed'
            elif not internal_barrier and ordinary_ready:
                metadata['completionReason'] = 'ordinary-path-converged-without-internal-barrier'
                return 'completed'
            if completed >= settings['maximum']:
                return 'not-converged'
            ctx.emit('progress', dict(phase=phase, completed=completed))
            ctx.check_cancelled()
            try:
                if settings['optimizer'] == 'lbfgs':
                    if not stepper.step(lambda: reset_trial_guesses(ctx, images[1:-1], node_ids),
                            lambda code, optimizer, limit: metadata['bandRecoveries'].append(
                                dict(step=completed, phase=phase, code=code, optimizer=optimizer, componentStepAngstrom=limit))):
                        continue
                else:
                    band.begin_step()
                    stepper.optimizer.step()
                    band.finish_step()
            except Exception:
                if band.step_origin is not None and not np.array_equal(band.get_positions().reshape(band.step_origin.shape), band.step_origin):
                    remember_interrupted(completed + 1)
                raise
            completed += 1
            metadata['climbingIterations' if band.climb else 'ordinaryIterations'] += 1
            metadata['totalIterations'] = completed
    finally:
        stepper.close()
        if getattr(ctx, 'release_nodes', None) is not None:
            ctx.release_nodes(node_ids)
        elif getattr(ctx, 'release_node', None) is not None:
            for node_id in node_ids:
                ctx.release_node(node_id)


# The experimental backend contract is opt-in. Historical requests still go
# through run_ci_neb and reproduce their explicit initializers and schedules.


def energy_weighted_springs(energies):
    """Return one bounded stiffness per connection, in eV/angstrom squared."""
    energies = np.asarray(energies, dtype=float)
    baseline, top = max(energies[0], energies[-1]), np.max(energies)
    if top <= baseline:
        return np.full(len(energies)-1, .05)
    peak = np.maximum(energies[:-1], energies[1:])
    return .05 + .20*np.clip((peak-baseline)/(top-baseline), 0., 1.)


class EnergyWeightedBand(BoundedBand):
    def get_forces(self):
        if self.last_effective is None:
            self.evaluate_images()
            energies = [image.get_potential_energy() for image in self.images]
            self.k = energy_weighted_springs(energies).tolist()
        return super().get_forces()


def resample_peak(positions, count=7):
    """Arc-length spline with unmodified window endpoints and no physical calls."""
    from scipy.interpolate import PchipInterpolator

    positions = np.asarray(positions)
    steps = np.linalg.norm(np.diff(positions, axis=0).reshape(len(positions)-1,-1), axis=1)
    distance = np.r_[0., np.cumsum(steps)]
    keep = np.r_[True, np.diff(distance) > 1e-10]
    if not keep[-1]:
        keep[-1] = True
        keep[np.flatnonzero(keep)[-2]] = False
    if np.count_nonzero(keep) < 2 or not distance[-1] > 1e-10:
        return None
    return PchipInterpolator(distance[keep], positions[keep], axis=0)(
        np.linspace(0., distance[-1], count+2))[1:-1]


def zoom_bounds(count, peak, protected=()):
    width = 2 if count <= 16 else 3 if count <= 28 else 4
    left = max((i for i in protected if i < peak), default=0)
    right = min((i for i in protected if i > peak), default=count-1)
    return max(left, peak-width), min(right, peak+width)


def zoom_insertions(positions, peak, project):
    """Densify only the two measured arc-length intervals at the peak."""
    inserted = {}
    for edge in (peak-1, peak):
        before, after = positions[edge:edge+2]
        if np.linalg.norm(after-before) < 2*ZOOM_MIN_SPACING:
            continue
        trial = project(.5*(before+after))
        if min(np.linalg.norm(trial-before),np.linalg.norm(after-trial)) >= ZOOM_MIN_SPACING:
            inserted[edge] = trial
    return inserted


class DipTracker:
    """Demand a real interior minimum and two distinct interior barriers."""
    def __init__(self, periodic=False):
        self.periodic = periodic
        self.previous = None
        self.repeats = 0
        self.last_iteration = None
        self.tried = set()

    def limits(self, energies):
        if not self.periodic or len(energies) < 3:
            return 2.5, 1.5
        span = (max(energies[1:-1]) - min(effective_endpoint_energies(energies))) * KCAL_PER_HARTREE
        return min(2.5, max(1.0, .45 * span)), min(1.5, max(.8, .35 * span))

    def candidates(self, energies, minimum_kcal):
        endpoints = effective_endpoint_energies(energies)
        for i in range(2, len(energies)-2):
            if i in self.tried or energies[i] >= min(energies[i-1], energies[i+1]):
                continue
            left = 1+int(np.argmax(energies[1:i]))
            right = i+1+int(np.argmax(energies[i+1:-1]))
            if (energies[left] <= endpoints[0] or energies[right] <= endpoints[1]
                    or min(energies[left], energies[right])-energies[i] < minimum_kcal/KCAL_PER_HARTREE):
                continue
            yield i, left, right

    def surveying(self, energies, iteration, normal_force):
        threshold = 1.0 if iteration < 12 or normal_force > .025 else self.limits(energies)[0]
        return next(self.candidates(energies, threshold), None) is not None

    def observe(self, energies, iteration, normal_force):
        if iteration == self.last_iteration:
            return None
        self.last_iteration = iteration
        if iteration < 10 or (normal_force > .08 and iteration < 15):
            self.previous, self.repeats = None, 0
            return None
        chosen = min(self.candidates(energies, self.limits(energies)[0]),
                     key=lambda dip: energies[dip[0]], default=None)
        identity = chosen[0] if chosen else None
        self.repeats = self.repeats+1 if identity is not None and identity == self.previous else 1
        self.previous = identity
        if chosen and self.repeats >= 3:
            self.tried.add(identity)
            return chosen


def endpoint_displacements(space, a, b):
    movable = ~space.frozen
    if not movable.any():
        return np.zeros(1)
    if space.geometry is not None:
        delta = space.geometry.minimum_image(a[movable] - b[movable])[0]
    else:
        x, y = a[movable], b[movable]
        x, y = x-x.mean(axis=0), y-y.mean(axis=0)
        u, _, vt = np.linalg.svd(x.T@ y)
        u[:, -1] *= np.linalg.det(u @ vt)
        delta = x @ u @ vt - y
    return np.linalg.norm(delta, axis=1)


def endpoint_rmsd(space, a, b):
    return float(np.sqrt(np.mean(endpoint_displacements(space, a, b)**2)))


def endpoint_max_displacement(space, a, b):
    return float(endpoint_displacements(space, a, b).max())


class StationaryContext:
    """Re-use the same potential and cancellation without publishing a child trajectory."""
    def __init__(self, base, request, xyz):
        self.base, self.request, self.initial = base, request, np.asarray(xyz)
        self.last_hessian = None

    def __getattr__(self, name):
        return getattr(self.base, name)

    def emit(self, kind, value):
        if kind == 'progress':
            self.base.emit(kind, value)


class NebV2:
    def __init__(self, symbols, ctx, options, result):
        self.symbols, self.ctx, self.options, self.result = symbols, ctx, options, result
        self.base = getattr(ctx, 'base', ctx)
        self.settings = neb_settings(options)
        self.meta = result.provenance
        self.meta.update(driver='CI-NEB 2.0', optimizer=self.settings['optimizer'],
                         nebV2=True, energyWeightedSprings=options.get('energyWeightedSprings',True),
                         tangent='improvedtangent', aseVersion=ase_version, zoomWindows=[], ociCalibrations=[], ociHandoffs=[],
                         asnebTrials=[], stationaryPoints=[], segmentBarriers=[], bandRecoveries=[], postOciSmoothing=[])
        for name in ('energyWeightedSprings', 'zoomNeb', 'ociNeb', 'ociFinalFrequency', 'asneb'):
            if name in options and type(options[name]) is not bool:
                raise NebInputError(f'{name} requires a boolean')
        self.budget = 2
        self.step = 0
        self.nodes = []

    def images(self, reference):
        pin = getattr(self.ctx, 'pin_node', None)
        result = []
        for xyz in reference:
            index = len(self.nodes)
            node = self.ctx.new_node_id('neb-v2')
            self.nodes.append(node)
            if pin is not None:
                pin(node,index)
            image = Atoms(self.symbols, positions=xyz, pbc=False)
            image.calc = PhysicalNodeCalculator(self.ctx, node)
            result.append(image)
        return result

    def band(self, images, climbing=False):
        model = EnergyWeightedBand if self.options.get('energyWeightedSprings',True) else BoundedBand
        band = model(images,self.ctx.constraints,self.settings['spring'],self.settings['step'])
        if climbing:
            band.activate_climbing()
        return band

    def rows(self, images, active, band, stats, window):
        active_index = {id(im):i for i, im in enumerate(active)}
        return [(im.positions.copy(), im.calc.energy_hartree, self.step,
                 {**im.calc.energy_components, **stats.get(active_index.get(id(im)),{}),
                  **({'zoomWindow':window} if window is not None and id(im) in active_index else {}),
                  **({'climbingImage':True} if band.climb and im is active[band.imax] else {})})
                for im in images]

    def publish(self, rows, phase):
        self.result.remember_band(dict(enumerate(rows)), phase)

    def curvature(self, xyz, tangent, point, seed):
        from pes_ts_core import Curvature, projector, ritz
        raw = point.start(xyz)
        projection, _ = projector(self.ctx.constraints, xyz)
        generator = np.random.default_rng(3541)
        eig, mode, residual = ritz(Curvature(self.base,point,xyz,raw,projection,{}), projection,
                                   [tangent.ravel() if seed is None else seed,
                                    generator.normal(size=xyz.size)], 1, 4, rng=generator)
        return float(eig[0]), mode[:,0], float(residual[0])

    def handoff(self, xyz, point, curvature, mode, residual):
        from pes_ts_core import default_ts, run

        p = {**self.options, 'fullFrequencyVerification': self.options.get('ociFinalFrequency',True),
             'maxSteps':self.options.get('ociMaxSteps',100), 'convergencePreset':'normal',
             'hessianStrategy':'lanczos'}
        request = {**self.ctx.request,'operation':'ts','parameters':p}
        request['algorithm'] = default_ts(request, xyz)
        nested = run(request, StationaryContext(self.base,request,xyz), warm_point=point,
                     warm_mode=mode, warm_curvature=curvature, warm_residual=residual)
        hessian = nested.get('hessian') or {}
        modes = nested.get('frequencies') or []
        provenance = nested.get('provenance',{})
        final = nested['frames'][-1] if nested['frames'] else None
        evidence = dict(step=self.step, initialCurvatureHartreePerBohr2=curvature, initialCurvatureResidual=residual,
                        status=nested['status'], algorithm=request['algorithm'],
                        stationaryPoint=nested.get('stationaryPoint'), imaginaryCount=hessian.get('imaginaryCount'),
                        verificationMode=provenance.get('verificationMode'),
                        finalFrequencyPhysicalEvaluations=provenance.get('finalFrequencyPhysicalEvaluations'),
                        hessianEvents=provenance.get('hessianEvents',[]),
                        frequenciesCm1=[mode['wavenumberCm1'] for mode in modes],
                        error=nested.get('error'))
        if final is not None:
            evidence.update(positions=final['positions'],energyHartree=final['energyHartree'],tsSteps=final['step'],
                negativeCurvatureVerification=final.get('convergence',{}).get('negativeCurvatureVerification'),
                terminalConvergence=final.get('convergence'),solverTimes=provenance.get('solverTimes'))
        self.meta['ociHandoffs'].append(evidence)
        if nested['status']=='completed' and final and (
                nested.get('stationaryPoint')=='first-order-saddle' or not p['fullFrequencyVerification']):
            if hessian.get('matrixHartreePerBohr2') is not None and hessian.get('frameId') == final['id']:
                self.result.oci_vibrations[len(self.meta['ociHandoffs'])-1] = dict(
                    hessian=hessian, frequencies=modes, algorithm=request['algorithm'], provenance=provenance,
                    convergence=final.get('convergence'))
            return np.asarray(final['positions']), final['energyHartree'], self.step, dict(
                offPathRefined=True, stationaryPoint=nested.get('stationaryPoint'),
                ociHandoffIndex=len(self.meta['ociHandoffs'])-1)

    def smooth_around_saddle(self, images, band, values, index, refined, window, protected, point, seed_mode):
        from pes_path_enm import build_elastic_path

        evidence = dict(step=self.step, accepted=False, previousAdjacentHartree=[values[index-1][1], values[index+1][1]])
        self.meta['postOciSmoothing'].append(evidence)
        values[index] = refined
        space = self.ctx.constraints
        first = next(i for i, image in enumerate(images) if image is band.images[0])
        last = first + len(band.images) - 1
        left, right = (first,last) if window is not None else (max(first,index-4),min(last,index+4))
        left = max((i for i in protected if left <= i < index), default=left)
        right = min((i for i in protected if index < i <= right), default=right)
        if not left < index < right or index in protected:
            evidence['reason'] = 'fixed-path-anchor'
            return values
        # The coarse zoom boundary can itself sit above the refined saddle.
        # Extend to the first lower anchor without crossing a user keyframe.
        while left > 0 and left not in protected and values[left][1] >= refined[1]:
            left -= 1
        while right < len(images)-1 and right not in protected and values[right][1] >= refined[1]:
            right += 1
        evidence['anchors'] = [left+1,right+1]
        # Keep the same verified saddle in both half-bands. Its constrained
        # E/G is reused and the published Hessian geometry is untouched.
        saddle = self.images([refined[0]])[0]
        try:
            saddle.calc.accept(saddle, point.start(refined[0]))

            def smooth_half(anchor):
                points, _ = build_elastic_path(anchor.positions, saddle.positions, 5, space, saddle.numbers,
                                               max_iterations=20, check_cancelled=self.ctx.check_cancelled)
                half_images = [anchor, *self.images(points[1:-1]), saddle]
                half = self.band(half_images)
                half.component_step = min(.04, half.component_step)
                stepper = BandStepper(half, 'fire2')
                best, best_score = None, None
                try:
                    for iteration in range(11):
                        self.ctx.check_cancelled()
                        stats, pool, _ = neb_state(half)
                        rows = self.rows(half_images, half_images, half, stats, window)[1:-1]
                        energy = [image.calc.energy_hartree for image in half_images]
                        rises = np.diff(energy)
                        highest = max(energy[1:-1]) - refined[1]
                        flat = pool['maxHartreePerBohr']
                        score = (highest >= 0., max(0., highest), float(np.maximum(-rises, 0.).sum()), flat)
                        if best_score is None or score < best_score:
                            best_score, best = score, rows
                        if iteration == 10 or (highest < 0. and np.all(rises >= -1e-7) and flat <= .020):
                            return best, best_score, iteration
                        stepper.step(lambda: reset_trial_guesses(self.ctx, half_images[1:-1], self.nodes),
                                     lambda code, optimizer, limit: self.meta['bandRecoveries'].append(
                                         dict(step=self.step, phase='post-oci', code=code, optimizer=optimizer,
                                              componentStepAngstrom=limit)))
                finally:
                    stepper.close()

            before, a, left_iterations = smooth_half(images[left])
            after, b, right_iterations = smooth_half(images[right])
            evidence.update(iterations=[left_iterations,right_iterations], aboveSaddle=[bool(a[0]),bool(b[0])],
                            maximumPerpendicularForceHartreePerBohr=[a[3],b[3]])
            if a[0] or b[0]:
                retained = self.result.oci_vibrations.get(refined[3]['ociHandoffIndex'], {})
                mode = next((np.asarray(row['displacements']) for row in retained.get('frequencies',())
                             if row['imaginary']), seed_mode.reshape(saddle.positions.shape))
                mode = space.project_vector(saddle.positions, mode)
                scale = np.linalg.norm(mode,axis=1).max()
                if scale <= 1e-12:
                    evidence['reason'] = 'no-projected-negative-mode'
                    return values
                mode /= scale
                across = images[right].positions-images[left].positions
                if space.geometry is not None:
                    across = space.geometry.minimum_image(across)[0]
                if np.vdot(across,mode) < 0.:
                    mode = -mode
                hessian = retained.get('hessian', {})
                positive = None
                active = hessian.get('space',{}).get('activeDofs',range(mode.size))
                if hessian:
                    eigenvalues, vectors = np.linalg.eigh(hessian['matrixHartreePerBohr2'])
                    stable = eigenvalues > 1e-4
                    positive = (vectors[:,stable],np.maximum(eigenvalues[stable],.003))
                normal = mode.ravel()/np.linalg.norm(mode)

                def mode_half(direction):
                    # A flat CFB network can enter the saddle from a stable
                    # direction. Test the two actual downhill branches of
                    # the verified imaginary mode, keeping the saddle fixed.
                    steps = (.015,.03,.06,.09,.12,.16,.20,.26,.34,.45,.60,.80)
                    coordinates = [space.project(saddle.positions+step*direction) for step in steps]
                    branch = self.images(coordinates)
                    found, energy = [], refined[1]
                    probes = []
                    evidence.setdefault('negativeModeProbes',[]).append(probes)
                    for step, image in zip(steps, branch):
                        self.ctx.check_cancelled()
                        image.get_potential_energy()
                        # Near a soft saddle the finite terminal residual can
                        # make the unrelaxed branch appear uphill. Relax the
                        # positive subspace without changing its mode offset.
                        if positive is not None and image.calc.energy_hartree >= energy-1e-8:
                            vectors, stiffness = positive
                            for _ in range(3):
                                force = image.get_forces().ravel()/EV_PER_ANGSTROM
                                delta = np.zeros_like(force)
                                delta[active] = BOHR_ANGSTROM * (vectors @ ((vectors.T@force[active])/stiffness))
                                delta -= normal*np.dot(delta,normal)
                                start, old = image.positions.copy(),image.calc.energy_hartree
                                proposed = _bounded_project(space,start,delta.reshape(start.shape),.05)
                                image.positions[:] = proposed
                                if image.get_potential_energy()/HARTREE_EV >= old:
                                    image.positions[:] = start
                                    image.get_potential_energy()
                                    break
                                if image.calc.energy_hartree < energy-1e-8:
                                    break
                        probes.append([step,(image.calc.energy_hartree-refined[1])*KCAL_PER_HARTREE])
                        if image.calc.energy_hartree < energy-1e-8:
                            energy = image.calc.energy_hartree
                            found.append((image.positions.copy(),energy,self.step,
                                          {**image.calc.energy_components, **({'zoomWindow':window} if window is not None else {})}))
                        if len(found) == 3:
                            return list(reversed(found))
                    return None

                if a[0]:
                    before = mode_half(-mode)
                if b[0]:
                    after = mode_half(mode)
                evidence['negativeModeSeededSides'] = [bool(a[0]),bool(b[0])]
                if not before or not after:
                    evidence['reason'] = 'neighbors-still-above-saddle'
                    return values
            # A superseded shoulder can survive just outside the reinserted
            # interval. Trim only its coarse beads, keeping endpoints/keyframes.
            while left > 0 and left not in protected and values[left][1] > before[0][1]+1e-7:
                left -= 1
            while right < len(images)-1 and right not in protected and values[right][1] > after[0][1]+1e-7:
                right += 1
            halves = ([values[left][1],*[row[1] for row in before],refined[1]],
                      [values[right][1],*[row[1] for row in after],refined[1]])
            evidence.update(retainedBoundaries=[left+1,right+1],
                            monotonicEnergy=all(np.min(np.diff(energy)) >= -1e-7 for energy in halves))
            evidence.update(accepted=True, adjacentHartree=[before[-1][1],after[-1][1]])
            smoothed = [*values[:left+1], *before, refined, *reversed(after), *values[right:]]
            if window is not None:
                for position in (left,left+8):
                    row = smoothed[position]
                    smoothed[position] = (*row[:3],{**row[3],'zoomWindow':window})
                zoom = self.meta['zoomWindows'][window]
                zoom.update(afterZoomBeads=zoom['afterBeads'],afterBeads=len(smoothed))
            return smoothed
        except PesCancelled:
            raise
        except (PesError, CoordinateError, np.linalg.LinAlgError) as error:
            evidence['reason'] = str(error)
            return values

    def try_intermediate(self, image, endpoints, endpoint_energies, peaks, confirm_min):
        from pes_opt import default_geometry_optimizer, run as optimize
        from pes_opt_state import OptimizationPoint
        xyz = image.positions
        options = {**self.options, 'batchFinalOnly':True,'rebuildBonds':False,
                   'convergencePreset':'normal','convergenceModel':'four',
                   'maxSteps':self.options.get('asnebOptSteps',100)}
        request = {**self.ctx.request,'operation':'opt','parameters':options}
        request['algorithm'] = default_geometry_optimizer(request, xyz)
        nested = optimize(request,StationaryContext(self.base,request,xyz),initial=xyz)
        final = nested['frames'][-1] if nested['frames'] else None
        evidence = dict(step=self.step, accepted=False, status=nested['status'],
                        algorithm=request['algorithm'])
        self.meta['asnebTrials'].append(evidence)
        if not final or nested['status']!='completed':
            return None
        optimized = np.asarray(final['positions'])
        energy = final['energyHartree']
        displacements = [endpoint_displacements(self.ctx.constraints,optimized,endpoint) for endpoint in endpoints]
        distances = [float(np.sqrt(np.mean(delta**2))) for delta in displacements]
        extremes = [float(delta.max()) for delta in displacements]
        depth = min(peaks)-energy
        barriers = [peak-max(energy,end) for peak,end in zip(peaks,endpoint_energies)]
        evidence.update(energyHartree=energy, depthKcalMol=depth*KCAL_PER_HARTREE,
                        confirmationThresholdKcalMol=confirm_min, endpointRmsdAngstrom=distances,
                        endpointMaxDisplacementAngstrom=extremes,
                        minimumSideBarriersKcalMol=[value*KCAL_PER_HARTREE for value in barriers])
        if (depth < confirm_min/KCAL_PER_HARTREE or min(barriers) <= 0. or
                any(rms <= .25 and maximum <= .50 for rms,maximum in zip(distances,extremes))):
            return None
        from pes_ts_core import lowest_modes
        try:
            with OptimizationPoint(self.base) as point:
                raw = point.start(optimized)
                mode = lowest_modes(self.base,point,optimized,raw,count=1)
        except PesCancelled:
            raise
        except (PesError, CoordinateError, np.linalg.LinAlgError) as error:
            evidence['minimumProbeError'] = str(error)
            return None
        evidence['minimumProbe'] = mode
        if mode['eigenvalues'][0] < 0.:
            return None
        evidence.update(accepted=True,positions=optimized.tolist())
        self.budget -= 1
        return optimized

    def segment(self, reference, depth=0, protected=()):
        from pes_opt_state import OptimizationPoint

        all_images = self.images(reference)
        band = self.band(all_images)
        stepper = BandStepper(band, self.settings['optimizer'])
        counter, peak, stable, last_hvp, anchor, handed = 0, None, 0, -5, None, False
        observed_round = None
        checked_tight = False
        zoomed = False
        window = None
        tracked = DipTracker(self.ctx.constraints.geometry is not None)
        coarse_limit = max(20,min(60,2*len(reference)))
        zoom_force = ZOOM_FORCE_LIMITS.get(self.settings['preset'],self.settings['normal_max'])
        largest = 0.
        try:
            with OptimizationPoint(self.base) as point:
                while True:
                    self.ctx.check_cancelled()
                    stats,pool,trigger = neb_state(band)
                    absolute = next(i for i, image in enumerate(all_images) if image is band.images[band.imax])
                    all_images[0].get_potential_energy()
                    all_images[-1].get_potential_energy()
                    endpoints = effective_endpoint_energies([image.calc.energy_hartree for image in all_images])
                    barrier = band.emax / HARTREE_EV > max(endpoints)
                    if counter != observed_round:
                        stable = stable+1 if peak == absolute else 1
                        observed_round = counter
                    if peak != absolute:
                        if band.climb:
                            stepper.optimizer.initialize()
                            band.neb_method.mode = None
                        anchor, last_hvp = None, counter-5
                        checked_tight = False
                    peak = absolute
                    if not band.climb and barrier and trigger < self.settings['trigger']:
                        band.activate_climbing()
                        stepper.optimizer.initialize()
                        continue
                    values = self.rows(all_images,band.images,band,stats,window)
                    phase = 'ci-neb-climb' if band.climb else 'ci-neb-ordinary'
                    self.publish(values,phase)
                    self.meta['lastNormalPerpendicularForce'] = pool
                    self.meta['largestAcceptedComponentStepAngstrom'] = max(
                        self.meta.get('largestAcceptedComponentStepAngstrom',0.),largest)
                    self.meta['totalIterations'] = self.step
                    ci = stats[band.imax]['physicalForce'] if band.climb else None
                    ready = _within(pool,self.settings['normal_max'],self.settings['normal_rms'])
                    if ci:
                        ready = ready and _within(ci,self.settings['ci_max'],self.settings['ci_rms'])
                    elif barrier:
                        ready = False
                    scan_dips = (self.options.get('asneb',False) and self.budget and depth < 2
                                 and not zoomed)
                    surveying = False
                    if scan_dips:
                        self.meta['asnebSurvey'] = True
                        energies = [row[1] for row in values]
                        normal_force = pool['maxHartreePerBohr']
                        proposal = tracked.observe(energies,counter,normal_force)
                        if proposal:
                            i,l,r = proposal
                            center = self.try_intermediate(all_images[i],(reference[0],reference[-1]),
                                                           endpoints,(energies[l],energies[r]),
                                                           tracked.limits(energies)[1])
                            if center is not None:
                                from pes_core import atom_numbers
                                from pes_path_enm import build_elastic_path
                                images = []
                                for chain in ([*values[:i],(center,)], [(center,),*values[i+1:]]):
                                    coordinates = [row[0] for row in chain]
                                    guided = resample_peak(coordinates,len(reference)-2) if protected else None
                                    if guided is not None:
                                        images.append([coordinates[0],*[self.ctx.constraints.project(x) for x in guided],coordinates[-1]])
                                    else:
                                        images.append(build_elastic_path(coordinates[0],coordinates[-1],len(reference),
                                            self.ctx.constraints,atom_numbers(self.ctx.request),check_cancelled=self.ctx.check_cancelled)[0])
                                left, ls, lp = self.segment(images[0],depth+1)
                                right, rs, rp = self.segment(images[1],depth+1)
                                joined = left+right[1:]
                                return joined, 'completed' if ls==rs=='completed' else 'not-converged', lp+[len(left)-1]+[len(left)-1+j for j in rp]
                        surveying = (depth==0 and counter < min(12,self.settings['maximum'])) or (
                            counter < coarse_limit and tracked.surveying(energies,counter,normal_force))
                    normal_ready = pool['maxHartreePerBohr'] <= zoom_force
                    zoom_pending = (barrier and not zoomed and len(all_images)>=5 and absolute not in protected
                                    and counter <= coarse_limit and self.options.get('zoomNeb',True))
                    if zoom_pending and not surveying and normal_ready and (ready or stable >= 3):
                        l,r = zoom_bounds(len(all_images),absolute,protected)
                        zoomed = True
                        if absolute not in protected and l < absolute < r:
                            proposed = zoom_insertions([im.positions for im in all_images],absolute,self.ctx.constraints.project)
                            insertions = dict(zip(proposed,self.images(proposed.values())))
                            active = []
                            for i in range(l,r+1):
                                active.append(all_images[i])
                                if i in insertions:
                                    active.append(insertions[i])
                            window = len(self.meta['zoomWindows'])
                            self.meta['zoomWindows'].append(dict(step=self.step,left=l+1,right=r+1,
                                beforeBeads=len(all_images),afterBeads=len(all_images)+len(insertions),
                                insertedBeads=len(insertions),minimumSpacingAngstrom=ZOOM_MIN_SPACING,
                                coarseForceLimitHartreePerBohr=zoom_force,coarseStepLimit=coarse_limit,
                                activeBeads=len(active)-2,outsideFixedBeads=l+len(all_images)-1-r,
                                componentStepAngstrom=min(band.component_step,.05)))
                            all_images = all_images[:l]+active+all_images[r+1:]
                            limit = min(band.component_step,.05)
                            band = self.band(active,True)
                            band.component_step = limit
                            stepper.band = band
                            stepper.reset(stepper.active)
                            protected = tuple(i+sum(edge<i for edge in insertions) for i in protected)
                            peak,stable,anchor,last_hvp = None,0,None,counter-5
                            observed_round = None
                            checked_tight = False
                            continue
                    tight = ci and (normal_ready or ready) and ci['maxHartreePerBohr']<=.015
                    require_final_oci = tight and ready and not handed and not surveying
                    if (ci and not zoom_pending and not surveying and self.options.get('ociNeb',False) and ci['maxHartreePerBohr']<=.030
                            and (counter-last_hvp>=5 or tight and not checked_tight or require_final_oci)):
                        xyz = band.images[band.imax].positions
                        last_hvp = counter
                        checked_tight = bool(tight)
                        evidence = dict(step=self.step,bead=absolute+1)
                        self.meta['ociCalibrations'].append(evidence)
                        lam = None
                        try:
                            lam,mode,residual = self.curvature(xyz,band.neb_method.tangents[band.imax],point,anchor)
                            evidence.update(curvatureHartreePerBohr2=lam,residual=residual,
                                            handoffEligible=lam <= OCI_HANDOFF_CURVATURE)
                        except PesCancelled:
                            raise
                        except (PesError, CoordinateError, np.linalg.LinAlgError) as error:
                            evidence['error'] = str(error)
                        if lam is not None and lam < 0.:
                            anchor = mode
                            band.neb_method.mode = mode.reshape(xyz.shape)
                            band.last_effective = None
                            if lam <= OCI_HANDOFF_CURVATURE and not handed and tight:
                                handed = True
                                refined = self.handoff(xyz,point,lam,mode,residual)
                                if refined is not None:
                                    if window is not None:
                                        refined[3]['zoomWindow'] = window
                                    return self.smooth_around_saddle(all_images,band,values,absolute,refined,
                                                                   window,protected,point,mode),'completed',[]
                    if ready and not surveying:
                        return values,'completed',[]
                    if counter >= self.settings['maximum']:
                        return values,'not-converged',[]
                    self.ctx.emit('progress',dict(phase=phase,completed=self.step))
                    if not stepper.step(lambda: reset_trial_guesses(self.ctx, band.images[1:-1], self.nodes),
                            lambda code, optimizer, limit: self.meta['bandRecoveries'].append(dict(
                                step=self.step, depth=depth, phase=phase, code=code, optimizer=optimizer,
                                componentStepAngstrom=limit))):
                        continue
                    largest = max(largest,band.largest_step)
                    counter += 1
                    self.step += 1
        finally:
            stepper.close()


def run_ci_neb_v2(reference, symbols, ctx, options, result, *, protected=()):
    driver = NebV2(symbols, ctx, options, result)
    try:
        final,status,intermediates = driver.segment(reference,protected=protected)
        for i, row in enumerate(final,1):
            window = row[3].get('zoomWindow')
            if window is not None:
                evidence = driver.meta['zoomWindows'][window]
                evidence.setdefault('finalFirstBead',i)
                evidence['finalLastBead'] = i
        landmarks = [0,*intermediates,len(final)-1]
        energies = [row[1] for row in final]
        endpoints = effective_endpoint_energies(energies)
        driver.meta['endpointBarrierReference'] = dict(actualHartree=[energies[0],energies[-1]], effectiveHartree=endpoints)
        for index,(a,b) in enumerate(zip(landmarks,landmarks[1:]),1):
            interior = range(a+1,b)
            geometric_peak = max(interior,key=lambda i:final[i][1]) if b-a>1 else None
            refined = [i for i in interior if final[i][3].get('offPathRefined')]
            climbing = [i for i in interior if final[i][3].get('climbingImage')]
            peak = max(refined or climbing,key=lambda i:final[i][1]) if refined or climbing else geometric_peak
            ea, eb = effective_endpoint_energies(energies[a:b+1])
            if peak is not None and (refined or final[peak][1]>max(ea,eb)):
                label = f'TS{index}' if final[peak][3].get('offPathRefined') else f'peak{index}'
                stationary = dict(label=label,bead=peak+1,energyHartree=final[peak][1],
                                  climbingImage=final[peak][3].get('climbingImage',False))
                if refined:
                    handoff = driver.meta['ociHandoffs'][final[peak][3]['ociHandoffIndex']] if 'ociHandoffIndex' in final[peak][3] else {}
                    frequencies = handoff.get('frequenciesCm1',())
                    stationary.update(verificationMode=handoff.get('verificationMode'),imaginaryCount=handoff.get('imaginaryCount'),
                                      principalImaginaryCm1=min((f for f in frequencies if f<0),default=None))
                driver.meta['stationaryPoints'].append(stationary)
                driver.meta['segmentBarriers'].append(dict(segment=index,peakBead=peak+1,
                    geometricPeakBead=geometric_peak+1,
                    forwardKcalMol=(final[peak][1]-ea)*KCAL_PER_HARTREE,
                    reverseKcalMol=(final[peak][1]-eb)*KCAL_PER_HARTREE))
            if b in intermediates:
                driver.meta['stationaryPoints'].append(dict(label=f'Int{index}',bead=b+1,energyHartree=final[b][1]))
        driver.publish(final,'ci-neb-v2-final')
        return status
    finally:
        if getattr(ctx,'release_nodes',None) is not None:
            ctx.release_nodes(driver.nodes)
        else:
            for node in driver.nodes:
                ctx.release_node(node)
