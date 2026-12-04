"""Fixed-cell driven ASE MD with separate physical and external observations."""

from contextlib import ExitStack
from hashlib import sha256
from itertools import chain, count
import json
import math

import numpy as np
from ase import units
from ase.calculators.calculator import Calculator
from ase.md.bussi import Bussi
from ase.md.velocitydistribution import MaxwellBoltzmannDistribution
from ase.md.verlet import VelocityVerlet

from ase_md import CompoundRattle, DT_FS, TAUT_FS, hydrogen_rows
from fingertip_fields import ExternalFields, STAGED_SCHEDULE, force_summary, scalar
from pes_core import BOHR_ANGSTROM, HARTREE_EV, require
from pes_scan_ts import ase_atoms, constraint_valid


def sampling_windows(duration_fs, interval_fs):
    """Historical r03 observation-aligned subdivision with a 1 fs ceiling."""
    interval_fs = min(duration_fs, interval_fs)
    full_steps = math.ceil(interval_fs)
    full_dt = interval_fs / full_steps
    index = 1
    while True:
        time_fs = index * interval_fs
        remainder = duration_fs - time_fs
        if remainder <= 4. * math.ulp(duration_fs):
            span = duration_fs - (index - 1) * interval_fs
            if abs(remainder) <= 4. * math.ulp(duration_fs):
                yield duration_fs, full_steps, full_dt
            else:
                steps = math.ceil(span)
                yield duration_fs, steps, span / steps
            return
        yield time_fs, full_steps, full_dt
        index += 1


def fixed_steps(duration_fs, interval_fs, step_fs):
    """Only sample accepted integration endpoints and shorten the final step."""
    tolerance = 4. * math.ulp(duration_fs)
    next_sample = interval_fs
    for index in count(1):
        endpoint = index * step_fs
        remaining = duration_fs - endpoint
        if remaining <= tolerance:
            actual = step_fs if abs(remaining) <= tolerance else duration_fs - (index - 1) * step_fs
            yield duration_fs, actual, True
            return
        sample = endpoint + tolerance >= next_sample
        if sample:
            next_sample = (math.floor((endpoint + tolerance) / interval_fs) + 1) * interval_fs
        yield endpoint, step_fs, sample


def scheduled_steps(duration_fs, interval_fs, step_fs, legacy):
    if not legacy:
        yield from fixed_steps(duration_fs, max(interval_fs, step_fs), step_fs)
        return
    for time_fs, steps, actual in sampling_windows(duration_fs, interval_fs):
        for ordinal in range(steps):
            yield time_fs if ordinal == steps - 1 else None, actual, ordinal == steps - 1


def staged_steps(duration_fs, interval_fs, step_fs, stages, expiries=()):
    """Split the nominal Verlet grid at stage boundaries and load expiry times."""
    expiries = iter(sorted({time for time in expiries if 0. < time < duration_fs}))
    expiry = next(expiries, math.inf)
    nominal, stage, next_sample = 1, 1, interval_fs
    previous, previous_on_grid = 0., True
    while stage <= stages:
        stage_end = duration_fs * (stage / stages)
        grid_end = nominal * step_fs
        end = min(stage_end, grid_end, expiry)
        tolerance = 4. * math.ulp(end)
        at_stage = stage_end - end <= tolerance
        on_grid = grid_end - end <= tolerance
        at_expiry = expiry - end <= tolerance
        if at_stage:
            end = stage_end
        elif at_expiry:
            end = expiry
        elapsed = step_fs if on_grid and previous_on_grid else end - previous
        require(end > previous and elapsed > 0., 'Loading stages cannot be represented at this time resolution')
        sample = end + tolerance >= next_sample or end == duration_fs
        if sample:
            next_sample = (math.floor((end + tolerance) / interval_fs) + 1) * interval_fs
        yield end, elapsed, sample, stage, previous
        if at_stage:
            stage += 1
        if on_grid:
            nominal += 1
        if at_expiry:
            expiry = next(expiries, math.inf)
        previous, previous_on_grid = end, on_grid


def center_initial_momenta(atoms, frozen):
    """Remove a free model's common velocity once, preserving sampled kinetic energy."""
    if len(atoms) < 2 or np.any(frozen) or atoms.get_number_of_degrees_of_freedom() <= 3:
        return False
    masses = atoms.get_masses()
    raw = atoms.get_momenta()
    kinetic = atoms.get_kinetic_energy()
    centered = raw - masses[:, None] * (raw.sum(axis=0) / masses.sum())
    relative_kinetic = .5 * float(np.sum(centered**2 / masses[:, None]))
    if relative_kinetic <= 1e-12:
        return False
    atoms.set_momenta(centered * math.sqrt(kinetic / relative_kinetic))
    return True


def com_speed_angstrom_per_fs(atoms):
    return float(np.linalg.norm(atoms.get_momenta().sum(axis=0)) / atoms.get_masses().sum()) * units.fs


class DrivenCalculator(Calculator):
    """Receive one new E/G from Velocity Verlet at each advanced geometry."""

    def __init__(self, ctx, fields):
        super().__init__()
        self.ctx, self.fields = ctx, fields
        self.physical = np.empty_like(ctx.initial)
        self.external = np.zeros_like(ctx.initial)
        self.total = np.empty_like(ctx.initial)
        self.reactions = [0.] * len(fields.walls)
        self.biased = fields.biased
        self.sample = True
        self.energies = None
        self.model_energy = None
        self.last_positions = np.empty_like(ctx.initial) if fields.staged else None
        self.measures = {}
        self.objects = {}

    def apply_fields(self, positions, *, sample):
        if not self.biased and not sample:
            return self.physical
        objects = {} if sample else None
        energy, _, measures = self.fields.observe(positions, details=sample,
                                                  reactions=self.reactions, out=self.external, objects=objects)
        if self.biased:
            np.add(self.physical, self.external, out=self.total)
        if sample:
            self.energies = self.energies[0], energy
            self.measures = measures
            self.objects = objects
        return self.total if self.biased else self.physical

    def get_forces(self, atoms):
        positions = atoms.positions
        if self.last_positions is None or self.model_energy is None or not np.array_equal(self.last_positions, positions):
            observation = self.ctx.evaluate(positions)
            np.multiply(observation['gradientHartreePerBohr'], -HARTREE_EV, out=self.physical)
            np.divide(self.physical, BOHR_ANGSTROM, out=self.physical)
            self.model_energy = observation['energyHartree']
            if self.last_positions is not None:
                np.copyto(self.last_positions, positions)
        else:
            self.ctx.driver_evidence['sameGeometryPhysicalReuse'] += 1
        if self.sample:
            self.energies = self.model_energy, 0.
        return self.apply_fields(positions, sample=self.sample)

    def begin_step(self, positions, dt_fs, *, endpoint_forces=False):
        if self.fields.advance(positions, dt_fs / 1000., self.reactions) and endpoint_forces:
            return self.apply_fields(positions, sample=False)
        return self.total if self.biased else self.physical

    def begin_stage(self, positions, stage, stages, time_ps):
        if self.fields.set_stage(stage, stages, time_ps):
            return self.apply_fields(positions, sample=False)
        return self.total if self.biased else self.physical


def identity_hash(value):
    return sha256(json.dumps(value, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def position_hash(positions):
    return sha256(np.asarray(np.where(positions == 0., 0., positions), dtype='<f8', order='C')).hexdigest()


def wall_identity(row):
    return identity_hash({key: row.get(key) for key in ('shape', 'center', 'image', 'direction', 'repeat', 'miller',
                                                       'atoms', 'images')})


def checkpoint_poses(wall_identities, fields):
    result = {}
    for identity, wall in zip(wall_identities, fields.walls):
        coordinate = wall.position + wall.advance if wall.shape == 'plane' else wall.current_radius
        result[wall.id] = dict(identity=identity, coordinate=coordinate)
    return result


def restart_boundaries(card, state):
    poses = state.get('wallPoses', {})
    if not isinstance(poses, dict) or not poses:
        return card
    walls = []
    for source in card.get('walls', ()):
        prior = poses.get(source['id'])
        if isinstance(prior, dict) and prior.get('identity') == wall_identity(source):
            coordinate = prior.get('coordinate')
            if type(coordinate) in (int, float) and math.isfinite(coordinate):
                source = dict(source)
                if source['shape'] == 'plane':
                    source['position'] = coordinate
                elif coordinate > 0.:
                    source['radius'] = coordinate
        walls.append(source)
    return dict(card, walls=walls)


def checkpoint_rng(rng):
    if rng is None:
        return None
    state = rng.bit_generator.state
    return dict(state=format(state['state']['state'], 'x'), inc=format(state['state']['inc'], 'x'),
                hasUint32=state['has_uint32'], uinteger=state['uinteger'])


def checkpoint_identities(identity, calculation, runtime):
    net = runtime.get('net')
    if net is None:
        return identity_hash(identity), None
    resolved = dict(engine=net['model'], weightSha256=net['weightSha256'], head=net.get('head'))
    dispersion, medium = calculation.get('dispersion'), calculation.get('solvation')
    legacy = None
    if medium is None and calculation.get('expectedNetModel') == resolved:
        # Pre-solvation records can continue if the native host has matched the sealed model.
        previous = identity if dispersion is None else dict(identity, netPotential={
            **resolved, 'method': 'pbe-d3-bj', **dispersion,
        })
        legacy = identity_hash(previous)
    potential = dict(resolved, device=net['device'], version=net['version'], dispersion=dispersion, solvation=medium)
    if medium is not None:
        if medium['model'] == 'anysolv':
            from pes_net_anysolv import COMPACT_SHA256, COMPACT_VERSION

            potential.update(solvationWeightSha256=COMPACT_SHA256, solvationVersion=COMPACT_VERSION)
        else:
            potential['libxtbManifestSha256'] = runtime['libxtbManifestSha256']
    return identity_hash(dict(identity, netPotential=potential)), legacy


def read_restart(packet, compatibility, positions, thermostat, legacy_compatibility=None):
    if not isinstance(packet, dict) or packet.get('schemaVersion') != 1:
        return None
    state = packet.get('integratorState')
    compatibles = (compatibility,) if legacy_compatibility is None else (compatibility, legacy_compatibility)
    if not isinstance(state, dict) or state.get('compatibility') not in compatibles or state.get('positions') != position_hash(positions):
        return None
    try:
        velocity = np.asarray(packet['velocitiesAngstromPerFs'], dtype=float)
        if velocity.shape != positions.shape or not np.isfinite(velocity).all():
            return None
        rng = None
        if thermostat and state.get('pcg64') is not None:
            saved = state['pcg64']
            seed = state['seed']
            if type(seed) is not int or not 0 <= seed < 2**32:
                return None
            if not all(isinstance(saved[key], str) and 0 < len(saved[key]) <= 32 for key in ('state', 'inc')):
                return None
            has_uint32, uinteger = saved['hasUint32'], saved['uinteger']
            if type(has_uint32) is not int or has_uint32 not in (0, 1) or type(uinteger) is not int or not 0 <= uinteger < 2**32:
                return None
            rng = np.random.default_rng(seed)
            rng.bit_generator.state = dict(
                bit_generator='PCG64', state={key: int(saved[key], 16) for key in ('state', 'inc')},
                has_uint32=has_uint32, uinteger=uinteger)
        return velocity, rng, state
    except (TypeError, ValueError, KeyError, OverflowError):
        return None


def run_md(request, ctx, emit):
    card = request['card']
    staged = card.get('loadingSchedule') == STAGED_SCHEDULE
    duration_fs = 1000. * scalar(card['duration'], 'MD duration', minimum=0.)
    interval_fs = scalar(card['intervalFs'], 'frame interval', minimum=0.)
    temperature = scalar(card.get('temperature', 300.) if staged else card['temperature'], 'MD temperature', minimum=0.)
    require(math.isfinite(duration_fs) and duration_fs > 0. and interval_fs > 0.,
            'MD duration and frame interval must be finite and positive')
    legacy = not staged and card.get('legacyOutputAligned') is True
    requested_stages = card.get('steps') if staged else None
    requested_thermostat = card.get('thermostat', 'v-rescale') if staged else 'v-rescale'
    require(requested_thermostat in ('v-rescale', 'off'), 'Unknown driven MD thermostat')
    require(not staged or requested_thermostat == 'off' or temperature > 0.,
            'V-rescale requires a positive target temperature; use thermostat off for 0 K')
    taut_fs = scalar(card.get('thermostatTimeConstantFs', TAUT_FS), 'MD thermostat time', minimum=0.) if staged else TAUT_FS
    require(taut_fs > 0., 'MD thermostat time must be positive')
    requested_seed = card.get('seed') if staged else None
    if staged:
        require(type(requested_stages) is int and 0 < requested_stages <= 2**53 - 1,
                'Staged MD requires a positive shared step count')
        require(requested_seed is None or type(requested_seed) is int and 0 <= requested_seed < 2**32,
                'MD random seed must be an unsigned 32-bit integer')
    step_fs = scalar(card.get('integrationStepFs', 1. if legacy else DT_FS), 'MD timestep', minimum=0.)
    require(step_fs > 0., 'Driven MD timestep must be positive')
    require(not legacy or step_fs == 1., 'The saved output-aligned schedule uses a 1 fs upper step')
    requested_treatment = card.get('hydrogenTreatment', 'natural' if legacy else 'mass-4')
    require(requested_treatment in ('mass-4', 'shake-xh', 'natural'), 'Unknown hydrogen dynamics treatment')
    # Match the common MD method selector while retaining the user's card preference.
    treatment = 'mass-4' if ctx.request['method'] == 'gfnff' and requested_treatment == 'shake-xh' else requested_treatment
    shake = treatment == 'shake-xh'
    definitions = ctx.request.get('constraints') or {}
    frozen = definitions.get('frozenAtomIds', [])
    initial = ctx.constraints.project(ctx.initial, tolerance=1e-10)
    require(constraint_valid(ctx.constraints, initial), 'Initial MD geometry is incompatible with its exact constraints')
    atoms = ase_atoms(ctx, initial)
    physical_masses = atoms.get_masses()
    masses = physical_masses.copy()
    is_hydrogen = atoms.numbers == 1
    hydrogen_mass = {'mass-4': 4., 'shake-xh': 1., 'natural': None}[treatment]
    if hydrogen_mass is not None and is_hydrogen.any():
        masses[is_hydrogen] = hydrogen_mass
        atoms.set_masses(masses)
    # The same normalized PES rows drive the initial projection and RATTLE.
    rows = definitions.get('coordinates', [])
    xh_rows = hydrogen_rows(dict(structure=ctx.request['structure'], shakeHydrogenBonds=shake),
                           ctx.atom_ids, initial, ctx.geometry, {row['id'] for row in rows})
    structure = ctx.request.get('structure', {})
    driven_groups = {row['group'] for row in card.get('loads', ()) if row['kind'] == 'displacement'}
    restart_identity = dict(version=1, ids=tuple(ctx.atom_ids), masses=masses.tolist(),
        cell=structure.get('cell'), level=request.get('level', ctx.request.get('method')),
        charge=ctx.request.get('charge'), uhf=ctx.request.get('uhf'), positionsFrozen=sorted(frozen),
        constraints=request.get('constraints', rows), stepFs=step_fs, temperature=temperature,
        treatment=treatment, legacy=legacy,
        drivenGroups=[{key: group.get(key) for key in ('id', 'atoms', 'images')}
                      for group in card.get('groups', ()) if group['id'] in driven_groups])
    if staged:
        restart_identity.update(loadingSchedule=STAGED_SCHEDULE, thermostat=requested_thermostat, seed=requested_seed)
        if requested_thermostat == 'v-rescale':
            restart_identity['thermostatTimeConstantFs'] = taut_fs
    compatibility, legacy_compatibility = checkpoint_identities(restart_identity, ctx.request, getattr(ctx, 'runtime', {}))
    wants_bath = temperature > 0. and requested_thermostat == 'v-rescale'
    restart = read_restart(request.get('restart'), compatibility, ctx.initial, wants_bath, legacy_compatibility)
    if restart is not None:
        card = restart_boundaries(card, restart[2])
    fields = ExternalFields(card, ctx.atom_ids, initial, physical_masses, ctx.geometry)
    wall_identities = [wall_identity(row) for row in card.get('walls', ())]
    if staged:
        require(not fields.driven, 'Staged MD uses spring or constant-force loads; prescribed displacement is a legacy MD load')
        moving_reference = (any(load.kind in ('spring', 'target') and load.target for load in fields.loads)
                            or any(wall.mode == 'distance' and wall.travel for wall in fields.walls))
        stages = requested_stages if moving_reference else 1
        schedule = staged_steps(duration_fs, interval_fs, step_fs, stages, (load.ramp * 1000. for load in fields.constants))
    else:
        stages = None
        schedule = ((end, dt, sample, None, None)
                    for end, dt, sample in scheduled_steps(duration_fs, interval_fs, step_fs, legacy))
    first = next(schedule)
    dt_fs = first[1]
    moving = bool(fields.driven)
    endpoint_forces = (not moving and not card.get('mode') and
                       not any(row['mode'] == 'distance' or row['mode'] == 'force' and 'duration' in row
                               for row in card.get('walls', ())))
    if moving:
        from fingertip_md_constraints import MovingBussi, MovingRattle
        rattle = MovingRattle(initial, masses, ctx.atom_ids, frozen, rows, xh_rows, ctx.geometry, fields.driven)
    else:
        rattle = CompoundRattle(initial, masses, ctx.atom_ids, frozen, rows, xh_rows, ctx.geometry)
    calculator = DrivenCalculator(ctx, fields)
    atoms.calc = calculator
    atoms.set_constraint(rattle)
    atoms.set_momenta(np.zeros_like(initial))
    ndof = atoms.get_number_of_degrees_of_freedom()
    # A fully constrained geometry can still have a defined time-dependent
    # reaction or external potential. There are no thermal fluctuations to draw.
    require(ndof >= 0, 'Joint MD constraints returned invalid degrees of freedom')
    rng = seed = None
    centered = False
    velocity_initialization = 'coordinates-initialized'
    use_bath = wants_bath and ndof > 0
    if restart is not None and use_bath and restart[1] is None:
        restart = None
    if restart is not None:
        velocity, rng, state = restart
        initial_momenta = velocity * masses[:, None] / units.fs
        atoms.set_momenta(initial_momenta)
        projected_velocity = atoms.get_velocities() * units.fs
        velocity_initialization = ('restored' if np.allclose(projected_velocity, velocity, atol=1e-12, rtol=0.)
                                   else 'restored-projected')
        seed = state.get('seed')
    if temperature > 0. and ndof > 0:
        if restart is None:
            seed = requested_seed if requested_seed is not None else int(np.random.SeedSequence().generate_state(1)[0])
            rng = np.random.default_rng(seed)
            MaxwellBoltzmannDistribution(atoms, temperature_K=temperature, rng=rng)
            if not moving:
                centered = center_initial_momenta(atoms, rattle.frozen)
    else:
        rng = seed = None

    def integrator(timestep_fs):
        if not use_bath:
            return VelocityVerlet(atoms, timestep_fs * units.fs)
        if moving:
            return MovingBussi(atoms, timestep_fs * units.fs, temperature_K=temperature,
                               taut=taut_fs * units.fs, rng=rng, rattle=rattle)
        return Bussi(atoms, timestep_fs * units.fs, temperature_K=temperature, taut=taut_fs * units.fs, rng=rng)

    driver = ('ASE V-rescale' if staged else 'ASE Bussi') if use_bath else 'ASE velocity Verlet'
    ctx.driver_evidence = dict(driver=driver,
                               timestepFs=dt_fs, requestedIntegrationStepFs=1. if legacy else step_fs,
                               requestedFrameIntervalFs=interval_fs, targetTemperatureK=temperature,
                               observationSchedule='legacy-output-aligned' if legacy else 'accepted-integration-endpoints',
                               requestedHydrogenTreatment=requested_treatment, effectiveHydrogenTreatment=treatment,
                               hydrogenAtoms=int(np.count_nonzero(is_hydrogen)),
                               shakeHydrogenBonds=shake, shakeHydrogenBondCount=len(xh_rows),
                               thermalDegreesOfFreedom=ndof,
                               initialCenterOfMassMotionRemoved=centered,
                               initialCenterOfMassSpeedAngstromPerFs=com_speed_angstrom_per_fs(atoms),
                               velocityInitialization=velocity_initialization)
    if staged:
        ctx.driver_evidence.update(loadingSchedule=STAGED_SCHEDULE, loadingStages=stages, shortenedIntegrationSteps=0,
                                   thermostat=requested_thermostat, thermostatActive=use_bath,
                                   initialTemperatureK=temperature, sameGeometryPhysicalReuse=0,
                                   requestedLoadingStages=requested_stages)
        if wants_bath and not use_bath:
            ctx.driver_evidence['thermostatInactiveReason'] = 'no-thermal-degrees-of-freedom'
    if is_hydrogen.any():
        ctx.driver_evidence['hydrogenMassAmu'] = float(masses[is_hydrogen][0])
    if seed is not None:
        ctx.driver_evidence['effectiveSeed'] = seed
    if use_bath:
        ctx.driver_evidence['thermostatTimeConstantFs'] = taut_fs
    if any(wall.spacing is not None for wall in fields.walls):
        ctx.driver_evidence['periodicWallPotential'] = 'smooth nearest-plane one-sided barrier'

    def publish(index, time_fs):
        model_energy, external_energy = calculator.energies
        measures = dict(calculator.measures)
        objects = calculator.objects
        if staged:
            measures['loadingStage'] = fields.stage
            fields.observe_constant_work(measures, objects)
        # Frozen momenta must be exactly zero, independently of the chosen mass.
        momentum = atoms.arrays['momenta']
        fixed = float(np.abs(atoms.positions[rattle.frozen] - initial[rattle.frozen]).max(initial=0.))
        frozen_speed = float(np.abs(momentum[rattle.frozen] / masses[rattle.frozen, None]).max(initial=0.)) * units.fs
        require(fixed == frozen_speed == 0., 'Driven MD violated exact frozen positions or velocities')
        kinetic = float(atoms.get_kinetic_energy())
        measures.update(force_summary(calculator.physical, calculator.external,
                                      calculator.total if calculator.biased else calculator.physical),
                        kineticEnergyHartree=kinetic / HARTREE_EV,
                        fixedPositionResidualAngstrom=fixed, fixedVelocityResidualAngstromPerFs=frozen_speed,
                        centerOfMassSpeedAngstromPerFs=float(np.linalg.norm(momentum.sum(axis=0)) / masses.sum()) * units.fs,
                        timestepFs=dt_fs)
        if ndof:
            thermal = rattle.thermal_energy(atoms) if moving else kinetic
            measures['temperatureK'] = 2. * thermal / (units.kB * ndof)
        if moving and step:
            fields.observe_driving_forces(rattle.reaction_forces(dt_fs * units.fs), measures, objects)
        if shake:
            actual = rattle.evidence(atoms, True)['shake']
            for key in ('maxBondResidualAngstrom', 'maxBondVelocityResidualAngstromPerFs'):
                measures[key] = actual[key]
                observed_key = f'maxObservedShake{key[3:]}'
                ctx.driver_evidence[observed_key] = max(ctx.driver_evidence.get(observed_key, 0.), actual[key])
        if seed is not None:
            measures['effectiveSeed'] = seed
        if not legacy and time_fs == duration_fs and step and dt_fs < step_fs:
            measures['finalShortStep'] = 1
            ctx.driver_evidence['lastTimestepFs'] = dt_fs
        emit('frame', frame=dict(index=index, coordinates=atoms.positions, timeFs=time_fs, abscissa=time_fs,
            abscissaUnit='fs', energyHartree=model_energy, externalEnergyHartree=external_energy / HARTREE_EV,
            energyDefinition='model-potential; separate instantaneous external-potential', steps=step,
            measures=measures, objects=objects))
        ctx.restart = dict(schemaVersion=1, steps=step, timeFs=time_fs,
                           velocitiesAngstromPerFs=atoms.get_velocities() * units.fs,
                           integratorState=dict(compatibility=compatibility, positions=position_hash(atoms.positions),
                                                pcg64=checkpoint_rng(rng), seed=seed,
                                                wallPoses=checkpoint_poses(wall_identities, fields)))

    step = 0
    index = 0
    with ExitStack() as resources:
        dynamics = resources.enter_context(integrator(dt_fs))
        atoms.get_forces(md=True)
        publish(0, 0.)
        for time_fs, interval_dt, sample, stage, start_fs in chain((first,), schedule):
            ctx.check_cancelled()
            if interval_dt != dt_fs:
                resources.close()
                dt_fs = interval_dt
                dynamics = resources.enter_context(integrator(dt_fs))
                ctx.driver_evidence['lastTimestepFs'] = dt_fs
            calculator.sample = sample
            if staged:
                forces = calculator.begin_stage(atoms.positions, stage, stages, start_fs / 1000.)
                work_start = fields.constant_work_start(atoms.positions)
                if dt_fs < step_fs:
                    ctx.driver_evidence['shortenedIntegrationSteps'] += 1
            else:
                forces = calculator.begin_step(atoms.positions, dt_fs, endpoint_forces=endpoint_forces)
            if moving:
                if use_bath:
                    dynamics.scale_velocities()
                rattle.set_time(fields.time_ps)
                VelocityVerlet.step(dynamics, forces)
            else:
                dynamics.step(forces)
            require(np.isfinite(atoms.positions).all() and np.isfinite(atoms.arrays['momenta']).all(),
                    'Driven MD integration returned a nonfinite state')
            if staged:
                fields.record_constant_work(work_start, atoms.positions)
            step += 1
            if sample:
                index += 1
                publish(index, time_fs)
