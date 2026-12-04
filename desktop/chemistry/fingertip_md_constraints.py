"""Moving Cartesian centroid equations for the common ASE RATTLE driver."""

import numpy as np
from ase import units
from ase.md.bussi import Bussi

from ase_md import (CompoundRattle, POSITION_TOLERANCE, RattleBlock, ReplicaCoordinate,
                    VELOCITY_TOLERANCE, connected_constraints, require)
from pes_coordinates import ConstraintSpace


class WeightedComponent:
    periodic = False

    def __init__(self, rows, weights, offsets, axis, size):
        self.axis = axis
        self.rows = rows
        self.weights = weights
        self.offset = float(weights @ offsets[:, axis])
        self.derivative = np.zeros((size, 3))
        self.derivative[rows, axis] = weights

    def value_gradient(self, positions):
        return float(self.weights @ positions[self.rows, self.axis]) + self.offset, self.derivative


class DrivenBlock(RattleBlock):
    def __init__(self, rows, ids, indices, reference, frozen, inverse_masses, geometry, driven):
        members = sorted({indices[identity] for row in rows for identity in row['atomIds']})
        self.indices = np.array(members)
        local_ids = [ids[index] for index in members]
        local = {index: i for i, index in enumerate(members)}
        static, equations, components = [], [], []
        active_ids = {row['id'] for row in rows if 'drive' not in row}
        tolerances = {}
        for row in rows:
            if 'drive' not in row:
                if len(set(row['atomIds'])) == len(row['atomIds']):
                    static.append(row)
                else:
                    expression = ReplicaCoordinate(row, [local[indices[a]] for a in row['atomIds']], geometry)
                    equations.append((row['id'], expression, row['value']))
                tolerances[row['id']] = (POSITION_TOLERANCE[row['type']], VELOCITY_TOLERANCE[row['type']])
                continue
            drive = driven[row['drive']]
            where = [local[index] for index in drive.indices]
            names = []
            for axis in range(3):
                name = f"fingertip-centroid:{drive.id}:{axis}"
                while name in active_ids:
                    name += '_'
                names.append(name)
                active_ids.add(name)
                expression = WeightedComponent(where, drive.weights, drive.offsets, axis, len(members))
                equations.append((name, expression, 0.))
                tolerances[name] = (POSITION_TOLERANCE['B'], VELOCITY_TOLERANCE['B'])
            components.append((drive, names))
        self.space = ConstraintSpace(reference[self.indices], local_ids,
                                     dict(frozenAtomIds=frozen.intersection(local_ids), coordinates=static),
                                     equations=equations, geometry=geometry)
        row_index = {identity: index for index, identity in enumerate(self.space.definition_ids)}
        self.driven = [(drive, np.array([row_index[name] for name in names]))
                       for drive, names in components]
        self.targets = np.zeros(len(row_index))
        self.rates = np.zeros(len(row_index))
        resolved_tolerances = [tolerances[key] for key in self.space.definition_ids]
        self.position_tolerance = np.array([item[0] for item in resolved_tolerances])
        self.velocity_tolerance = np.array([item[1] for item in resolved_tolerances])
        self.inverse_mass = np.repeat(inverse_masses[self.indices], 3)[self.space.free]
        self.sqrt_inverse = np.sqrt(self.inverse_mass)
        self.position_impulse = self.velocity_impulse = None
        self.rank, self.record = None, {}

    def set_time(self, time_ps):
        for drive, indices in self.driven:
            self.targets[indices], self.rates[indices] = drive.setpoint(time_ps)

    def equations(self, positions):
        values, gradient = super().equations(positions)
        return values - self.targets, gradient

    def positions(self, original, trial):
        proposal = trial[self.indices].copy()
        super().positions(original, trial)
        _, jacobian = self.equations(original[self.indices])
        change = (trial[self.indices] - proposal).ravel()[self.space.free] / self.sqrt_inverse
        self.position_impulse = self.multipliers(jacobian, change)

    def multipliers(self, jacobian, mass_weighted_change):
        """Row coefficients of the actual Cartesian correction when identifiable."""
        weighted = jacobian * self.sqrt_inverse
        norms = np.linalg.norm(weighted, axis=1)
        valid = norms > np.finfo(float).tiny
        scaled = weighted[valid] / norms[valid, None]
        values = np.full(len(norms), np.nan)
        if scaled.size:
            left, singular, _ = np.linalg.svd(scaled, full_matrices=False)
            rank = self.space._rank(scaled, singular)
            unique = np.sum(left[:, :rank]**2, axis=1) >= 1. - 1e-10
            fitted = np.linalg.lstsq(scaled.T, mass_weighted_change, rcond=None)[0] / norms[valid]
            values[valid] = np.where(unique, fitted, np.nan)
        return values

    def project_momentum(self, positions, momenta, *, record=True):
        residual, jacobian = self.equations(positions[self.indices])
        weighted = jacobian * self.sqrt_inverse
        norms = np.linalg.norm(weighted, axis=1)
        valid = norms > np.finfo(float).tiny
        local = momenta[self.indices]
        free = self.space.free
        base = local.ravel()[free] * self.sqrt_inverse
        normalized = weighted[valid] / norms[valid, None]
        rank = 0
        if normalized.size:
            demand = (self.rates[valid] / units.fs - weighted[valid] @ base) / norms[valid]
            correction, _, rank, _ = np.linalg.lstsq(normalized, demand, rcond=None)
            local.ravel()[free] = (base + correction) / self.sqrt_inverse
            if record:
                self.velocity_impulse = self.multipliers(jacobian, correction)
        elif record:
            self.velocity_impulse = None
        speed = units.fs * (jacobian @ (local.ravel()[free] * self.inverse_mass)) - self.rates
        require(np.all(np.abs(residual) <= self.position_tolerance),
                f'Actual MD positions violate the coupled constraints {self.space.definition_ids}.', 'md-rattle-position')
        require(np.all(np.abs(speed) <= self.velocity_tolerance),
                f'Moving centroid rates conflict with frozen atoms or constraints {self.space.definition_ids}.', 'md-rattle-momenta')
        if record:
            if self.rank is None:
                self.rank = rank
            require(rank == self.rank, 'The active RATTLE constraint rank changed.', 'md-rattle-degrees-of-freedom')
            self.record = dict(zip(self.space.definition_ids, zip(map(float, residual), map(float, speed))))
        momenta[self.indices] = local

    def momenta(self, positions, momenta):
        self.project_momentum(positions, momenta)

    def reaction_forces(self, dt):
        if self.position_impulse is None or self.velocity_impulse is None:
            return {}
        coefficients = (self.position_impulse / dt + self.velocity_impulse) / dt
        return {drive.id: coefficients[where] for drive, where in self.driven
                if np.isfinite(coefficients[where]).all()}


class MovingRattle(CompoundRattle):
    """Join every moving centroid with overlapping exact bond/angle/SHAKE rows."""

    def __init__(self, reference, masses, ids, frozen_ids, rows, shake_rows, geometry, driven):
        self.reference = reference.copy()
        frozen = set(frozen_ids)
        self.frozen = np.array([identity in frozen for identity in ids], dtype=bool)
        self.rows, self.shake_rows = rows, shake_rows
        indices = {identity: index for index, identity in enumerate(ids)}
        active = [*rows, *(row for row in shake_rows if not row['constant'])]
        active.extend(dict(atomIds=[ids[i] for i in load.indices], drive=ordinal)
                      for ordinal, load in enumerate(driven))
        inverse_mass = 1. / masses
        self.blocks = []
        self.driven = []
        for group in connected_constraints(active, frozen):
            if any('drive' in row for row in group):
                block = DrivenBlock(group, ids, indices, reference, frozen, inverse_mass, geometry, driven)
                self.driven.append(block)
            else:
                block = RattleBlock(group, ids, indices, reference, frozen, inverse_mass, geometry)
            self.blocks.append(block)
        self.set_time(0.)

    def set_time(self, time_ps):
        for block in self.driven:
            block.set_time(time_ps)

    def drift_momenta(self, atoms):
        momenta = np.zeros_like(atoms.positions)
        for block in self.driven:
            block.project_momentum(atoms.positions, momenta, record=False)
        return momenta

    def reaction_forces(self, dt):
        return {key: value for block in self.driven for key, value in block.reaction_forces(dt).items()}

    def thermal_energy(self, atoms):
        drift = self.drift_momenta(atoms)
        thermal = atoms.get_momenta() - drift
        return float(.5 * np.sum(thermal**2 / atoms.get_masses()[:, None]))


class MovingBussi(Bussi):
    """Thermostat fluctuations in the tangent space about the prescribed flow."""

    def __init__(self, *args, rattle, **kwargs):
        self.rattle = rattle
        super().__init__(*args, **kwargs)

    def scale_velocities(self):
        drift = self.rattle.drift_momenta(self.atoms)
        thermal = self.atoms.get_momenta() - drift
        kinetic = float(.5 * np.sum(thermal**2 / self._masses))
        require(kinetic > 0., 'Moving-constraint thermostat needs nonzero thermal kinetic energy.')
        alpha = self.calculate_alpha(kinetic)
        self.atoms.set_momenta(drift + alpha * thermal)
        self.transferred_energy += (alpha**2 - 1.) * kinetic
