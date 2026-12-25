"""In-process geometry, curvature, and accepted electronic state for OPT."""

from dataclasses import dataclass
import json

import numpy as np

from pes_core import require
from pes_scan_ts import prepare_scan_start


def prepare_opt_geometry(ctx, previous, space, maximum, *, previous_previous=None, scan_targets=()):
    """Predict the next geometry on its exact manifold without a physical call."""
    if scan_targets:
        expressions, targets = zip(*scan_targets)
        seed, _ = prepare_scan_start(ctx, previous, expressions, targets, maximum)
    else:
        seed = previous
        if previous_previous is not None:
            step = space.project_vector(previous, previous - previous_previous)
            length = np.linalg.norm(step, axis=1).max()
            if length:
                seed = previous + min(1., maximum / length) * step
    return space.project(seed)


@dataclass(frozen=True)
class CurvatureState:
    algorithm: str
    atom_ids: tuple
    pairs: tuple
    potential: str


def potential_identity(request):
    """A curvature seed can follow a new target on the same physical surface."""
    structure = request['structure']
    state = {key: request.get(key) for key in ('method', 'charge', 'uhf', 'solvation', 'dispersion',
                                               'ffModel', 'expectedNetModel')}
    state['elements'] = [(atom['id'], atom['element']) for atom in structure['atoms']]
    cell = structure.get('cell') or {}
    state['cell'] = (cell.get('vectors'), cell.get('pbc')) if any(cell.get('pbc', ())) else None
    params = request.get('parameters', {})
    state['electronicTemperatureK'] = params.get('electronicTemperatureK', 300.)
    return json.dumps(state, sort_keys=True, separators=(',', ':'))


def transport_pair(space, positions, step, change):
    return (space.project_vector(positions, step), space.project_vector(positions, change))


def positive_curvature(step, change):
    return np.vdot(step, change) > 1e-12 * np.linalg.norm(step) * np.linalg.norm(change)


class OptimizationPoint:
    """A stable accepted node and a scratch node for retracted proposals."""

    def __init__(self, ctx):
        self.ctx = ctx
        self.node_id = ctx.new_node_id('opt-accepted')
        self.trial_id = ctx.new_node_id('opt-trial')
        self.positions = self.proposal = None
        self.raw = self.trial = None
        self.seeded_trials = self.accepted_trials = self.rejected_trials = 0
        self._displacement_ids = None

    def displacement_slots(self):
        if self._displacement_ids is None:
            self._displacement_ids = tuple(
                self.ctx.new_node_id('curvature-' + side) for side in ('plus', 'minus')
            )
        return self._displacement_ids

    def __enter__(self):
        return self

    def __exit__(self, *exception):
        try:
            for identity in self._displacement_ids or ():
                self.ctx.release_node(identity)
        finally:
            try:
                self.ctx.release_node(self.trial_id)
            finally:
                self.ctx.release_node(self.node_id)

    def start(self, positions):
        if self.positions is not None and not np.array_equal(positions, self.positions):
            value = self.evaluate(positions)
            self.accept(positions, value)
        else:
            self.raw = self.ctx.evaluate(positions, node_id=self.node_id)
            self.positions = positions.copy()
        return self.raw

    def evaluate_guarded_trial(self, positions):
        """Continue the trial's private electronic state without moving the anchor."""
        return self.evaluate(positions, midpoint=True)

    def evaluate(self, positions, *, midpoint=False):
        if np.array_equal(self.positions, positions):
            return self.raw
        if np.array_equal(self.proposal, positions):
            return self.trial
        self.reject()
        seeded = self.ctx.seed_optimization_trial(self.node_id, self.trial_id)
        self.seeded_trials += int(seeded)
        try:
            if midpoint:
                require(seeded, 'A guarded xTB trial requires an independent electronic seed')
                self.ctx.evaluate(self.positions + (positions - self.positions) * 0.5, node_id=self.trial_id)
                self.ctx.check_cancelled()
            self.trial = self.ctx.evaluate(positions, node_id=self.trial_id)
        except BaseException:
            self.rejected_trials += 1
            raise
        self.proposal = positions.copy()
        return self.trial

    def reject(self):
        if self.proposal is not None:
            self.rejected_trials += 1
            self.proposal = self.trial = None

    def accept(self, positions, raw):
        if np.array_equal(self.positions, positions):
            return
        require(np.array_equal(self.proposal, positions), 'OPT acceptance requires its evaluated trial')
        self.ctx.promote_optimization_trial(self.node_id, self.trial_id)
        self.positions, self.raw = self.proposal, raw
        self.proposal = self.trial = None
        self.accepted_trials += 1

    def bond_orders(self, positions, *, need_bond_orders):
        return self.ctx.evaluate(positions, node_id=self.node_id, need_bond_orders=need_bond_orders)

    def evidence(self):
        return dict(seededTrials=self.seeded_trials, promotedTrials=self.accepted_trials,
                    rejectedTrials=self.rejected_trials)
