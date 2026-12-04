"""External loads and fixed-cell soft walls for controlled deformation."""

import math

import numpy as np
from pes_coordinates import CoordinateSet, primitive, wrap_degrees
from pes_core import BOHR_ANGSTROM, HARTREE_EV, require


EV_PER_ANGSTROM_TO_PN = 1602.176634
STAGED_SCHEDULE = 'staged-v1'


def force_summary(physical, external, combined=None):
    factor = EV_PER_ANGSTROM_TO_PN
    total = physical + external if combined is None else combined
    return dict(
        maxPhysicalForcePN=float(np.linalg.norm(physical, axis=1).max()) * factor,
        maxExternalForcePN=float(np.linalg.norm(external, axis=1).max()) * factor,
        maxCombinedForcePN=float(np.linalg.norm(total, axis=1).max()) * factor,
    )


def force_measures(physical, external_ev_angstrom):
    physical_ev_angstrom = -physical['gradientHartreePerBohr'] * (HARTREE_EV / BOHR_ANGSTROM)
    return force_summary(physical_ev_angstrom, external_ev_angstrom)


def scalar(value, label, *, minimum=None):
    require(type(value) in (int, float) and math.isfinite(value)
            and (minimum is None or value >= minimum), f'Invalid {label}')
    return float(value)


def vector(value, label):
    result = np.asarray(value, dtype=float)
    require(result.shape == (3,) and np.isfinite(result).all(), f'Invalid {label}')
    return result


def unit(value, label):
    result = vector(value, label)
    length = np.linalg.norm(result)
    require(length > 0., f'Zero {label}')
    return result / length


def site_selection(atom_ids, images, identities, reference, geometry, *, anchor=None):
    index = {atom_id: i for i, atom_id in enumerate(identities)}
    require(atom_ids and len(set(atom_ids)) == len(atom_ids) and all(atom_id in index for atom_id in atom_ids),
            'External field needs distinct, resolved source atom IDs')
    indices = np.array([index[atom_id] for atom_id in atom_ids], dtype=int)
    points = reference[indices]
    if images is not None:
        slots = np.asarray(images)
        require(slots.shape == points.shape and slots.dtype.kind in 'iu', 'Invalid atom lattice images')
        if geometry is not None:
            return indices, geometry.cartesian_offsets(slots, len(indices))
        require(not np.any(slots), 'Atom lattice images require a periodic cell')
    if geometry is None:
        return indices, np.zeros_like(points)
    # A local selection keeps the reference branch throughout the run.
    _, shifts = geometry.minimum_image(points - (points[0] if anchor is None else anchor))
    return indices, shifts @ geometry.vectors


def opposite_normals(first, second):
    return np.linalg.norm(first + second) <= 1e-6


def opposed_load_peers(loads):
    return {identity: [other for other, (other_group, normal) in loads.items()
                       if group != other_group and opposite_normals(direction, normal)]
            for identity, (group, direction) in loads.items()}


class Load:
    def __init__(self, definition, indices, offsets, weights, reference, *, timed_constant=True, staged=False):
        self.id = definition['id']
        self.indices, self.offsets, self.weights = indices, offsets, weights
        self.normal = unit(definition['direction'], 'load direction')
        self.kind = definition['kind']
        self.group = definition['group']
        require(self.kind in ('constant', 'target', 'displacement') or staged and self.kind == 'spring', 'Unknown load kind')
        self.maximum = (0. if self.kind in ('displacement', 'spring') else
                        scalar(definition['force'], 'group force', minimum=0.) / EV_PER_ANGSTROM_TO_PN)
        self.stiffness = (scalar(definition.get('stiffness'), 'load stiffness', minimum=0.)
                          if self.kind == 'spring' else 0.)
        self.target = scalar(definition['target'], 'target displacement') if self.kind != 'constant' else 0.
        timed = timed_constant if self.kind == 'constant' else (
            self.kind == 'target' or self.kind == 'displacement' and not staged)
        self.ramp = scalar(definition.get('ramp', 0.), 'load duration', minimum=0.) if timed else 0.
        require(self.kind != 'displacement' or staged or self.ramp > 0. or self.target == 0.,
                f'Moving load {self.id} needs a positive duration')
        self.origin = self.centroid(reference)
        self.fraction = 0. if staged else None
        self.work = 0.

    def centroid(self, positions):
        return self.weights @ (positions[self.indices] + self.offsets)

    def setpoint(self, time_ps):
        direction = self.target * self.normal
        if self.fraction is not None:
            return self.origin + self.fraction * direction, np.zeros(3)
        active = time_ps < self.ramp and not math.isclose(time_ps, self.ramp, rel_tol=1e-12, abs_tol=0.)
        fraction = time_ps / self.ramp if active else 1.
        rate = direction / (1000. * self.ramp) if active else np.zeros(3)
        return self.origin + fraction * direction, rate

    def coordinate(self, positions):
        return float(self.centroid(positions) @ self.normal)

    def constant_force(self, time_ps):
        return self.maximum if not self.ramp or time_ps < self.ramp and not math.isclose(
            time_ps, self.ramp, rel_tol=1e-12, abs_tol=0.) else 0.

    def observe(self, positions, time_ps):
        displacement = float((self.centroid(positions) - self.origin) @ self.normal)
        if self.kind == 'displacement':
            target, _ = self.setpoint(time_ps)
            return 0., None, displacement, float((target - self.origin) @ self.normal)
        if self.kind == 'constant':
            force = self.constant_force(time_ps)
            return -force * displacement, force, displacement, None
        if self.kind == 'spring':
            target = self.fraction * self.target
            error = target - displacement
            return .5 * self.stiffness * error**2, self.stiffness * error, displacement, target
        if self.fraction is not None:
            target = self.fraction * self.target
        else:
            target = self.target if self.ramp == 0. else self.target * min(1., time_ps / self.ramp)
        error = target - displacement
        if self.target == 0.:
            return 0., 0., displacement, target
        # Linear response near the target with continuous saturation at the
        # declared force limit, and the matching integrated potential.
        width = abs(self.target)
        scale = min(abs(error), width)
        force = math.copysign(self.maximum * scale / width, error)
        energy = .5 * self.maximum * scale * scale / width
        energy += self.maximum * (abs(error) - scale)
        return energy, force, displacement, target

    def force_measures(self, applied):
        axial = float(applied @ self.normal)
        values = dict(forcePN=axial * EV_PER_ANGSTROM_TO_PN, forceEVPerAngstrom=axial)
        if self.kind == 'displacement':
            values['constraintDrivingForceEVPerAngstrom'] = axial
        values.update((f'force{axis}PN', float(value * EV_PER_ANGSTROM_TO_PN)) for axis, value in zip('XYZ', applied))
        return values

    def evaluate(self, positions, time_ps, forces, measures, objects=None, reaction=None):
        energy, force, displacement, target = self.observe(positions, time_ps)
        if force is not None:
            applied = force * self.normal
            forces[self.indices] += self.weights[:, None] * applied
        else:
            applied = reaction
        if measures is not None:
            values = {'displacementAngstrom': displacement}
            if target is not None:
                values['targetAngstrom'] = target
            if applied is not None:
                values.update(self.force_measures(applied))
            measures.update((f'load:{self.id}:{key}', value) for key, value in values.items())
            if objects is not None:
                objects[self.id] = dict(centroid=self.centroid(positions), direction=self.normal, metrics=values)
        return energy


class Wall:
    def __init__(self, row, identities, reference, geometry, *, staged=False):
        self.id, self.shape, self.mode, self.repeat = (row[key] for key in ('id', 'shape', 'mode', 'repeat'))
        require(self.shape in ('plane', 'sphere', 'cylinder') and self.mode in ('speed', 'force', 'distance', 'static')
                and self.repeat in ('local', 'lattice'), 'Unknown wall geometry or controller')
        self.center = vector(row['center'], 'wall center').copy()
        image = np.asarray(row['image'])
        require(image.shape == (3,) and image.dtype.kind in 'iu', 'Invalid wall reference lattice image')
        if geometry is not None:
            self.center += geometry.cartesian_offsets(image[None, :], 1)[0]
        else:
            require(not np.any(image), 'Wall lattice image requires a periodic cell')
        self.normal = (unit(row['direction'], 'wall direction') if self.shape != 'sphere' else None)
        self.position = scalar(row['position'], 'wall position') if self.shape == 'plane' else 0.
        self.speed = scalar(row.get('speed', 0.), 'wall speed', minimum=0.)
        self.travel = scalar(row.get('travel', 0.), 'wall travel', minimum=0.)
        self.duration = (scalar(row['duration'], 'wall duration', minimum=0.) if 'duration' in row else None)
        self.load = scalar(row.get('force', 0.), 'wall force', minimum=0.) / EV_PER_ANGSTROM_TO_PN
        require(self.mode != 'force' or self.load > 0., 'Force-controlled wall needs a positive contact force')
        self.stiffness = scalar(row['stiffness'], 'wall stiffness', minimum=0.)
        self.radius = scalar(row['radius'], 'wall radius', minimum=0.) if self.shape != 'plane' else None
        self.target_radius = None
        if self.radius is not None and self.mode == 'distance' and row.get('targetRadius') is not None:
            target_radius = scalar(row['targetRadius'], 'target wall radius', minimum=0.)
            require(0. < target_radius <= self.radius, 'Target radius must be positive and within the initial sphere')
            self.target_radius = target_radius
            self.travel = self.radius - target_radius
        if self.radius is not None and self.mode != 'static' and not (self.mode == 'force' and self.duration is not None):
            require(self.radius > self.travel, 'Wall travel must leave a positive radius')
        if self.radius is not None:
            require(self.radius > 0., 'Wall radius must be positive')
        require(staged or self.mode != 'distance' or not self.travel or self.duration is not None and self.duration > 0.,
                f'Moving boundary {self.id} needs a positive duration')
        self.spacing = None
        if self.repeat == 'lattice':
            require(self.shape == 'plane' and geometry is not None, 'Lattice repetition needs a periodic plane')
            miller = np.asarray(row['miller'])
            require(miller.shape == (3,) and miller.dtype.kind in 'iu' and np.any(miller),
                    'Periodic plane needs nonzero integer Miller indices')
            reciprocal = miller @ np.linalg.inv(geometry.vectors).T
            inverse_spacing = np.linalg.norm(reciprocal)
            require(np.linalg.norm(np.cross(reciprocal / inverse_spacing, self.normal)) < 1e-6,
                    'Wall normal differs from its Miller plane')
            periods = math.gcd(*map(int, miller[geometry.pbc]))
            self.spacing = periods / inverse_spacing if periods else None
        self.indices, self.offsets = site_selection(row['atoms'] or identities, row.get('images'), identities, reference, geometry,
                                                   anchor=self.center)
        self.advance = 0.
        self.velocity = 0.

    def points(self, positions):
        return positions[self.indices] + self.offsets

    @property
    def current_radius(self):
        if self.target_radius is not None and self.advance == self.travel:
            return self.target_radius
        return self.radius - self.advance

    def contact(self, points):
        relative = points - self.center
        farthest = None
        if self.shape == 'plane':
            signed = relative @ self.normal - self.position - self.advance
            if self.spacing is not None:
                half = .5 * self.spacing
                signed = (signed + half) % self.spacing - half
            penetration = np.maximum(-signed, 0.)
            direction = self.normal
        else:
            if self.shape == 'cylinder':
                relative -= np.outer(relative @ self.normal, self.normal)
            distance = np.linalg.norm(relative, axis=1)
            farthest = float(distance.max(initial=0.))
            penetration = np.maximum(distance - self.current_radius, 0.)
            direction = np.divide(-relative, distance[:, None], out=np.zeros_like(relative), where=distance[:, None] > 0.)
        if self.spacing is None:
            energy = .5 * self.stiffness * (penetration @ penetration)
            reaction = self.stiffness * penetration
        else:
            # Compact support within a half period. The restoring field and
            # potential are continuous at the nearest-image seam. Close to
            # contact this reduces to the local unilateral harmonic wall.
            ratio = penetration / (.5 * self.spacing)
            effective = penetration * (1. - ratio)
            energy = .5 * self.stiffness * (effective @ effective)
            reaction = self.stiffness * effective * (1. - 2. * ratio)
        force = reaction[:, None] * direction
        return (float(energy), force, float(reaction.sum()), float(penetration.max(initial=0.)),
                int(np.count_nonzero(penetration)), farthest)

    def observe(self, positions):
        return self.contact(self.points(positions))[:4]

    def update(self, positions, delta_ps, reaction=None, *, time_ps=0.):
        if self.mode == 'static':
            new = self.advance
        elif self.mode == 'distance':
            end = time_ps + delta_ps
            active = self.duration and end < self.duration and not math.isclose(end, self.duration, rel_tol=1e-12)
            new = self.travel * (end / self.duration if active else 1.)
        else:
            if reaction is None:
                _, _, reaction, _ = self.observe(positions)
            drive = float(np.clip((self.load - reaction) / self.load, -1., 1.)) if self.mode == 'force' else float(
                self.load == 0. or reaction < self.load)
            if self.mode == 'force' and self.duration is not None:
                active = min(delta_ps, max(0., self.duration - time_ps))
                upper = math.inf if self.radius is None else np.nextafter(self.radius, 0.)
                new = float(min(upper, self.advance + self.speed * drive * active))
            else:
                new = float(np.clip(self.advance + self.speed * drive * delta_ps, 0., self.travel))
        self.velocity = (new - self.advance) / delta_ps
        self.advance = new
        return self.velocity != 0.

    def set_fraction(self, fraction):
        if self.mode != 'distance':
            return False
        new = self.travel * fraction
        changed = new != self.advance
        self.advance = new
        return changed

    def evaluate(self, points, forces, measures, objects=None, masses=None, *, plane_range=None):
        energy, force, reaction, penetration, count, farthest = self.contact(points)
        forces[self.indices] += force
        if measures is not None:
            values = dict(contactForcePN=reaction * EV_PER_ANGSTROM_TO_PN, contactForceEVPerAngstrom=reaction,
                          penetrationAngstrom=penetration, travelAngstrom=self.advance,
                          speedAngstromPerPs=self.velocity, contactCount=count)
            pose = dict(center=self.center, metrics=values)
            if self.shape == 'plane':
                pose.update(position=self.position + self.advance, direction=self.normal)
                values['positionAngstrom'] = pose['position']
                values['thicknessAngstrom'] = float(np.ptp(points @ self.normal) if plane_range is None
                                                     else plane_range[1] - plane_range[0])
            else:
                pose['radius'] = self.current_radius
                if self.shape == 'cylinder':
                    pose['direction'] = self.normal
                values.update(radiusAngstrom=pose['radius'], farthestDistanceAngstrom=farthest)
            if masses is not None:
                values.update(gyration(points, masses[self.indices]))
            measures.update((f'wall:{self.id}:{key}', value) for key, value in values.items())
            if objects is not None:
                objects[self.id] = pose
        return energy, reaction


def gyration(points, masses):
    weights = masses / masses.sum()
    centered = points - weights @ points
    components = weights @ np.square(centered)
    values = {'radiusOfGyrationAngstrom': float(np.sqrt(components.sum()))}
    values.update((f'radiusOfGyration{axis}Angstrom', float(np.sqrt(value)))
                  for axis, value in zip('XYZ', components))
    return values


class Spring:
    """Restrain the physical-mass centroid or independent sites on the fixed cell."""

    def __init__(self, row, identities, reference, masses, geometry):
        self.id = row['id']
        self.mode = row.get('mode', 'centroid')
        require(self.mode in ('centroid', 'per-atom'), 'Unknown spring restraint mode')
        self.geometry = geometry
        self.anchor = vector(row['anchor'], 'spring anchor').copy() if self.mode == 'centroid' else None
        self.indices, self.offsets = site_selection(row['atoms'], row.get('images'), identities, reference, geometry,
                                                   anchor=self.anchor)
        if self.mode == 'per-atom':
            self.references = np.asarray(row.get('referencePositions', reference[self.indices]), dtype=float).copy()
            require(self.references.shape == (len(self.indices), 3) and np.isfinite(self.references).all(),
                    'Per-atom spring needs one finite Cartesian reference per atom')
        else:
            self.weights = masses[self.indices] / masses[self.indices].sum()
        self.stiffness = scalar(row['stiffness'], 'spring stiffness', minimum=0.)

    def evaluate(self, positions, forces, measures, objects=None):
        if self.mode == 'per-atom':
            delta = positions[self.indices] - self.references
            if self.geometry is not None:
                delta, _ = self.geometry.minimum_image(delta)
            restoring = -self.stiffness * delta
            forces[self.indices] += restoring
            squared = np.einsum('ij,ij->i', delta, delta)
            if measures is not None:
                maximum = float(np.sqrt(squared.max()))
                metrics = dict(maxDisplacementAngstrom=maximum, rmsDisplacementAngstrom=float(np.sqrt(squared.mean())),
                               maxRestoringForceEVPerAngstrom=self.stiffness * maximum,
                               totalRestoringForceEVPerAngstrom=float(self.stiffness * np.sqrt(squared).sum()))
                measures.update((f'spring:{self.id}:{key}', value) for key, value in metrics.items())
                if objects is not None:
                    objects[self.id] = dict(metrics=metrics)
            return float(.5 * self.stiffness * squared.sum())
        centroid = self.weights @ (positions[self.indices] + self.offsets)
        delta = centroid - self.anchor
        force = -self.stiffness * delta
        forces[self.indices] += self.weights[:, None] * force
        if measures is not None:
            metrics = dict(distanceAngstrom=float(np.linalg.norm(delta)), forceEVPerAngstrom=float(np.linalg.norm(force)))
            metrics['forcePN'] = metrics['forceEVPerAngstrom'] * EV_PER_ANGSTROM_TO_PN
            measures.update((f'spring:{self.id}:{key}', value) for key, value in metrics.items())
            if objects is not None:
                objects[self.id] = dict(center=self.anchor, centroid=centroid, metrics=metrics)
        return float(.5 * self.stiffness * (delta @ delta))


class Restraint:
    """An internal harmonic bias with angular stiffness expressed per radian squared."""

    def __init__(self, row, identities, reference, geometry):
        self.id, self.kind = row['id'], row['type']
        require(self.kind in ('B', 'A', 'D'), 'Unknown internal restraint')
        coordinates = CoordinateSet(identities, geometry=geometry)
        self.indices, self.offsets = coordinates.resolve_endpoints(row)
        if geometry is not None and self.offsets is None:
            images = geometry.coordinate_images(reference[list(self.indices)])
            self.indices, self.offsets = coordinates.resolve_endpoints(dict(row, images=images.tolist()))
        self.target = scalar(row['value'], 'internal restraint target')
        self.stiffness = scalar(row['stiffness'], 'internal restraint stiffness', minimum=0.)
        require(self.kind != 'B' or self.target > 0., 'Distance restraint target must be positive')
        require(self.kind != 'A' or 0. <= self.target <= 180., 'Angle restraint target is outside [0, 180] degrees')

    def evaluate(self, positions, forces, measures, objects=None):
        value, gradient = primitive(positions, self.kind, self.indices, self.offsets)
        delta = value - self.target
        if self.kind == 'D':
            delta = wrap_degrees(delta)
        conversion = 1. if self.kind == 'B' else math.pi / 180.
        forces -= self.stiffness * delta * conversion**2 * gradient
        if measures is not None:
            metrics = dict(actual=float(value), target=self.target, residual=float(delta))
            measures.update((f'restraint:{self.id}:{key}', number) for key, number in metrics.items())
            if objects is not None:
                objects[self.id] = dict(metrics=metrics)
        return float(.5 * self.stiffness * (delta * conversion)**2)


class ExternalFields:
    """Forces and potential at a prescribed control state."""

    def __init__(self, card, identities, reference, masses, geometry, *, combine_drives=False):
        self.staged = card.get('loadingSchedule') == STAGED_SCHEDULE
        self.time_ps = 0.
        self.stage = 0
        self.loads, self.walls = [], []
        self.groups, self.masses = {}, masses
        identities_by_kind = [row['id'] for kind in ('groups', 'loads', 'walls', 'springs', 'restraints')
                              for row in card.get(kind, ())]
        require(len(set(identities_by_kind)) == len(identities_by_kind), 'Deformation objects must have distinct identities')
        for group in card.get('groups', ()):
            indices, offsets = site_selection(group['atoms'], group.get('images'), identities, reference, geometry)
            weights = masses[indices] / masses[indices].sum()
            self.groups[group['id']] = indices, offsets, weights
        for row in card.get('loads', ()):
            require(row['group'] in self.groups, 'Load group is missing from the submitted card')
            self.loads.append(Load(row, *self.groups[row['group']], reference,
                                   timed_constant=self.staged or card.get('mode') == 'md', staged=self.staged))
        self.driven = [load for load in self.loads if load.kind == 'displacement']
        require(combine_drives or len({load.group for load in self.driven}) == len(self.driven),
                'A moving group may have only one prescribed displacement')
        self.walls = [Wall(row, identities, reference, geometry, staged=self.staged) for row in card.get('walls', ())]
        require(not self.staged or all(wall.mode in ('distance', 'static') for wall in self.walls),
                'Staged soft walls need distance or static control')
        planes = [wall for wall in self.walls if wall.shape == 'plane']
        self.wall_peers = {wall: [(other, (other.center - wall.center) @ wall.normal - other.position)
                                 for other in planes if other is not wall and opposite_normals(wall.normal, other.normal)]
                           for wall in planes}
        self.wall_peers = {wall: peers for wall, peers in self.wall_peers.items() if peers}
        self.load_peers = opposed_load_peers({load.id: (load.group, load.normal) for load in self.loads})
        self.constants = [load for load in self.loads if load.kind == 'constant' and load.maximum]
        self.springs = [Spring(row, identities, reference, masses, geometry) for row in card.get('springs', ())]
        self.restraints = [Restraint(row, identities, reference, geometry) for row in card.get('restraints', ())]
        self.ramp_end = max((load.ramp for load in self.loads if load.maximum and
                             (load.kind == 'constant' or load.target)), default=0.)
        self.biased = bool(any(load.kind != 'displacement' for load in self.loads)
                           or self.walls or self.springs or self.restraints)

    def observe_driving_forces(self, reactions, measures, objects):
        for load in self.driven:
            applied = reactions.get(load.id)
            if applied is not None:
                values = load.force_measures(applied)
                objects[load.id]['metrics'].update(values)
                measures.update((f'load:{load.id}:{key}', value) for key, value in values.items())

    def observations(self, positions, measures, objects, wall_points, wall_ranges):
        measures.update(gyration(positions, self.masses))
        for identity, (indices, offsets, weights) in self.groups.items():
            points = positions[indices] + offsets
            objects[identity] = dict(centroid=weights @ points, metrics=gyration(points, self.masses[indices]))
        for wall, peers in self.wall_peers.items():
            normal = tuple(wall.normal)
            wall_min, wall_max = wall_ranges[wall, normal]
            for other, base_gap in peers:
                values = objects[wall.id]['metrics']
                gap = float(base_gap - other.advance - wall.position - wall.advance)
                key = other, normal
                if key not in wall_ranges:
                    projected = wall_points[other] @ wall.normal
                    wall_ranges[key] = projected.min(), projected.max()
                other_min, other_max = wall_ranges[key]
                thickness = float(max(wall_max, other_max) - min(wall_min, other_min))
                prefix = f'wall:{wall.id}:'
                measures[prefix + f'paired:{other.id}:gapAngstrom'] = gap
                measures[prefix + f'paired:{other.id}:thicknessAngstrom'] = thickness
                if len(peers) == 1:
                    values.update(gapAngstrom=gap, thicknessAngstrom=thickness)
                    measures[prefix + 'gapAngstrom'] = gap
                    measures[prefix + 'thicknessAngstrom'] = thickness
        for identity, peers in self.load_peers.items():
            values = objects[identity]['metrics']
            for other in peers:
                stretch = values['displacementAngstrom'] + objects[other]['metrics']['displacementAngstrom']
                measures[f'load:{identity}:paired:{other}:totalStretchAngstrom'] = stretch
                if len(peers) == 1:
                    values['totalStretchAngstrom'] = stretch
                    measures[f'load:{identity}:totalStretchAngstrom'] = stretch

    def advance(self, positions, delta_ps, reactions=None):
        changed = self.time_ps < self.ramp_end
        for index, wall in enumerate(self.walls):
            reaction = None if reactions is None else reactions[index]
            changed = wall.update(positions, delta_ps, reaction, time_ps=self.time_ps) or changed
        self.time_ps += delta_ps
        return changed

    def set_stage(self, stage, stages, time_ps=0.):
        fraction = stage / stages
        changed = False
        for load in self.loads:
            if load.kind in ('spring', 'target') and (load.stiffness or load.maximum) and load.target and load.fraction != fraction:
                changed = True
            if load.kind == 'constant' and load.constant_force(self.time_ps) != load.constant_force(time_ps):
                changed = True
            load.fraction = fraction
        for wall in self.walls:
            changed = wall.set_fraction(fraction) or changed
        self.stage, self.time_ps = stage, time_ps
        return changed

    def constant_work_start(self, positions):
        return [(load, force, load.coordinate(positions)) for load in self.constants
                if (force := load.constant_force(self.time_ps))]

    def record_constant_work(self, start, positions):
        for load, force, before in start:
            load.work += force * (load.coordinate(positions) - before) / HARTREE_EV

    def observe_constant_work(self, measures, objects):
        for load in self.constants:
            metrics = dict(workHartree=load.work, constantForceActive=int(bool(load.constant_force(self.time_ps))))
            objects[load.id]['metrics'].update(metrics)
            measures.update((f'load:{load.id}:{key}', value) for key, value in metrics.items())

    def observe(self, positions, *, details=True, reactions=None, out=None, objects=None, driving_forces=None):
        forces = np.zeros_like(positions) if out is None else out
        if out is not None:
            forces.fill(0.)
        measures = {} if details else None
        energy = sum(load.evaluate(positions, self.time_ps, forces, measures, objects,
                                   (driving_forces or {}).get(load.id)) for load in self.loads)
        wall_points, wall_ranges = {}, {}
        for index, wall in enumerate(self.walls):
            points = wall.points(positions)
            plane_range = None
            if details and objects is not None and wall in self.wall_peers:
                projected = points @ wall.normal
                plane_range = projected.min(), projected.max()
                wall_ranges[wall, tuple(wall.normal)] = plane_range
                wall_points[wall] = points
            contribution, reaction = wall.evaluate(points, forces, measures, objects, self.masses, plane_range=plane_range)
            energy += contribution
            if reactions is not None:
                reactions[index] = reaction
        energy += sum(bias.evaluate(positions, forces, measures, objects) for bias in [*self.springs, *self.restraints])
        if details and objects is not None:
            self.observations(positions, measures, objects, wall_points, wall_ranges)
        require(np.isfinite(energy) and np.isfinite(forces).all(), 'External field returned invalid energy or forces')
        return energy, forces, measures
