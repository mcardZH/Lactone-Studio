"""Second-order minimum searches in the feasible Cartesian tangent."""

from contextlib import nullcontext

import numpy as np
from scipy.linalg import eigh
from scipy.optimize import brentq
from scipy import sparse
from scipy.sparse.linalg import splu

from pes_coordinates import CoordinateError
from pes_core import BOHR_ANGSTROM, HARTREE_EV, PesError, atom_numbers, require
from pes_opt_state import CurvatureState, positive_curvature, potential_identity, transport_pair
from pes_scan_ts import bounded_move, recoverable_geometry_error
from pes_tric import SparseTric, TricChart, TricTopology


FULL_BFGS_FREE_LIMIT = 1500
_INITIAL_INVERSE = HARTREE_EV * BOHR_ANGSTROM / 70.  # Å²/Eh


def atom_radius(step):
    atoms = step.reshape(-1, 3)
    return float(np.sqrt(np.einsum('ij,ij->i', atoms, atoms).max(initial=0.)))


def restricted_rational_step(solve, gradient, radius):
    """Lowest augmented root for a positive tangent Hessian and atomic trust bound."""
    norm = np.linalg.norm(gradient)
    shift = 0.
    step = solve(shift)
    length = atom_radius(step)
    if length > radius:
        # 1/||s|| is nearly affine in the shift along a dominant mode.
        # Retain the feasible endpoint of the bracket, including at an
        # atomic maximum switch. No post-hoc Cartesian scaling is needed.
        lo, upper = 0., norm / radius
        inside = solve(upper)
        r_in = atom_radius(inside)
        for _ in range(16):
            if radius-r_in <= 1e-6 * radius:
                break
            fraction = (1./radius - 1./length) / (1./r_in - 1./length)
            trial = lo + fraction * (upper-lo)
            if not lo < trial < upper:
                trial = .5 * (lo+upper)
            value = solve(trial)
            size = atom_radius(value)
            if size > radius:
                lo, length = trial, size
            else:
                upper, inside, r_in = trial, value, size
            if abs(size-radius) <= 1e-6*radius and size > radius:
                # An upper shift from a secant slope avoids repeated solves
                # for a point infinitesimally outside the trust boundary.
                trial = min(upper, np.nextafter(trial + 1.01*(size-radius)*(upper-trial)/(size-r_in), np.inf))
                value = solve(trial)
                if atom_radius(value) <= radius:
                    upper, inside = trial, value
                    break
        shift, step = upper, inside
        if shift >= gradient @ step:
            return -step, shift
    for _ in range(10):
        error = shift - gradient @ step
        if abs(error) <= 1e-13 * max(1., norm):
            break
        shift -= error / (1. + step @ step)
        step = solve(shift)
    else:
        shift = brentq(lambda v: v - gradient @ solve(v), 0., norm, xtol=1e-13)
        step = solve(shift)
    return -step, shift


def gediis_step(samples, positions, gradient, inverse):
    """Minimize the convex-coefficient energy interpolation of Li and Frisch."""
    xyz, energies, gradients = zip(*samples)
    dx = np.stack([x.ravel() for x in xyz]) - positions.ravel()
    dg = np.stack([g.ravel() for g in gradients])
    products = dx @ dg.T
    diagonal = products.diagonal()
    correction = -.25 * (diagonal[:, None] + diagonal - products - products.T)
    energy = np.asarray(energies) - energies[-1]
    scale = max(np.max(np.abs(energy)), np.max(np.abs(correction)), 1e-14)
    energy, correction = energy / scale, correction / scale
    guess = np.zeros(len(samples))
    guess[-1] = 1.
    slope = energy + 2. * correction[:, -1]
    if np.all(slope >= slope[-1]):
        return None
    # Start on the full simplex face. Negative barycentric coordinates
    # identify vertices outside the interpolating face. An indefinite or
    # singular model may decline to extrapolate and leave RFO in control.
    active = np.arange(len(guess))
    coeff = np.zeros_like(guess)
    while len(active) > 1:
        kkt = np.ones((len(active)+1, len(active)+1))
        kkt[:-1, :-1] = 2. * correction[np.ix_(active, active)]
        kkt[-1, -1] = 0.
        try:
            weights = np.linalg.solve(kkt, np.r_[-energy[active], 1.])[:-1]
        except np.linalg.LinAlgError:
            return None
        worst = int(np.argmin(weights))
        if weights[worst] < -1e-12:
            active = np.delete(active, worst)
            continue
        coeff[active] = np.maximum(weights, 0.)
        coeff /= coeff.sum()
        break
    else:
        return None
    if coeff @ (energy + correction @ coeff) >= energy[-1]:
        return None
    if np.linalg.norm(coeff - guess) < 1e-4:
        return None
    return (coeff @ dx).reshape(positions.shape) - inverse((coeff @ dg).reshape(gradient.shape))


class TangentSearch:
    max_history = None

    def __init__(self, algorithm, point, space, maximum, timing=None):
        self.algorithm, self.point, self.space = algorithm, point, space
        self.maximum = self.radius = maximum
        self.history = []
        self.timing = timing
        self.rejections = self.noise_accepts = 0
        self.stagnant_steps = 0

    def clock(self, name):
        return self.timing(name) if self.timing is not None else nullcontext()

    def export_curvature_state(self):
        return CurvatureState(self.algorithm, self.space.atom_ids,
                              tuple((step.copy(), change.copy()) for step, change in self.history),
                              potential_identity(self.point.ctx.request))

    def import_curvature_state(self, state, positions):
        require(state.algorithm == self.algorithm and state.atom_ids == self.space.atom_ids,
                'OPT curvature belongs to a different algorithm or atom sequence')
        require(state.potential == potential_identity(self.point.ctx.request),
                'OPT curvature belongs to a different physical potential')
        self.history = []
        for step, change in state.pairs:
            step, change = transport_pair(self.space, positions, step, change)
            if positive_curvature(step, change):
                self.store_pair(step, change)
        return len(self.history)

    def store_pair(self, step, change):
        self.history.append((step, change))
        if self.max_history is not None and len(self.history) > self.max_history:
            self.history.pop(0)

    def step(self, positions, raw):
        ctx, space = self.point.ctx, self.space
        gradient = space.project_vector(positions, raw['gradientHartreePerBohr']) / BOHR_ANGSTROM
        if not np.any(gradient):
            return positions, raw
        with self.clock('metric'):
            self.prepare(positions, raw, gradient)
        self.unresolved_trials = 0
        for strike in range(25):
            ctx.check_cancelled()
            try:
                with self.clock('stepSolve'):
                    direction, strategy = self.direction(positions, gradient, strike)
                with self.clock('retraction'):
                    trial = self.retract(space, positions, positions + direction, self.radius)
                    move = trial - positions
                    descent = float(np.vdot(gradient, move))
                    if descent >= 0.:
                        raise CoordinateError('The retracted OPT proposal is not descending')
                predicted = self.prediction(positions, gradient, move, descent)
                evaluated = self.point.evaluate(trial)
            except (CoordinateError, PesError) as error:
                if not recoverable_geometry_error(error):
                    raise
                self.last_trial_error = str(error)
                self.reject(strategy if 'strategy' in locals() else None)
                continue
            actual = raw['energyHartree'] - evaluated['energyHartree']
            new_gradient = space.project_vector(trial, evaluated['gradientHartreePerBohr']) / BOHR_ANGSTROM
            resolution = max(raw.get('energyResolutionHartree', 0.), evaluated.get('energyResolutionHartree', 0.))
            noise_band = 0. < predicted <= resolution and abs(actual) <= resolution
            self.unresolved_trials += int(abs(actual) <= max(resolution, 8*np.spacing(abs(raw['energyHartree']))))
            norm_fell = np.vdot(new_gradient, new_gradient) < (1. - 16.*np.finfo(float).eps) * np.vdot(gradient, gradient)
            no_overshoot = np.vdot(new_gradient, move) <= 16. * np.finfo(float).eps * abs(descent)
            ratio = actual / predicted
            if strategy == 'gediis':
                accepted = actual > resolution
            else:
                accepted = norm_fell and no_overshoot if noise_band else ratio >= .1
            if accepted:
                old_gradient = space.project_vector(trial, gradient)
                step = space.project_vector(trial, move)
                self.update(step, new_gradient - old_gradient)
                stalled = resolution > 0 and abs(actual) <= resolution and np.linalg.norm(new_gradient) >= .99 * np.linalg.norm(gradient)
                self.stagnant_steps = self.stagnant_steps + 1 if stalled else 0
                self.point.accept(trial, evaluated)
                if noise_band:
                    self.noise_accepts += 1
                if noise_band and strategy.startswith('sqnm'):
                    self.adapt_force_feedback(gradient, new_gradient)
                elif strategy != 'gediis' and not noise_band:
                    self.adapt(ratio, atom_radius(move))
                return trial, evaluated
            self.reject(strategy)
        raise PesError('The tangent optimizer could not accept a feasible descending step', 'PES_OPT_LINE_SEARCH')

    def retract(self, space, before, proposal, maximum):
        return bounded_move(space, before, proposal, maximum)

    def reject(self, strategy):
        self.rejections += 1
        self.point.reject()
        if strategy != 'gediis':
            self.radius *= .5

    def adapt(self, ratio, length):
        if ratio < .25:
            self.radius *= .5
        elif ratio > .75 and length > .8 * self.radius:
            self.radius = min(self.maximum, self.radius * 2.)

    def evidence(self):
        result = dict(rejectedProposals=self.rejections, gradientAcceptedSteps=self.noise_accepts)
        if hasattr(self, 'last_trial_error'):
            result['lastTrialError'] = self.last_trial_error
        return result


class FullBFGS(TangentSearch):
    def __init__(self, point, space, maximum, exp, timing=None, *, inverse_diagonal_limit=None):
        super().__init__('bfgs', point, space, maximum, timing)
        require(len(space.free) <= FULL_BFGS_FREE_LIMIT, 'Full BFGS supports at most 1500 movable Cartesian components',
                'PES_OPT_BFGS_SIZE')
        self.exp, self.inverse = exp, None
        self.prepared_basis = None
        self.inverse_diagonal_limit = inverse_diagonal_limit

    def rebind_frame(self, space, positions):
        """Transport the approximation from its actual last prepared tangent."""
        old = self.prepared_basis
        normals = space._projection_basis(positions) if space.equations else np.empty((0,len(space.free)))
        if old is not None and old.shape == normals.shape and (not len(old) or
                np.allclose(np.linalg.svd(old @ normals.T,compute_uv=False),1.,rtol=0.,atol=1e-10)):
            return
        self.inverse = None
        pairs = (transport_pair(space,positions,step,change) for step,change in self.history)
        self.history = [(s,y) for s,y in pairs if positive_curvature(s,y)]

    def import_curvature_state(self, state, positions):
        self.inverse = None
        return super().import_curvature_state(state, positions)

    def prepare(self, positions, raw, gradient):
        if self.inverse is None:
            self.inverse = self.exp.matrix(positions, self.space.frozen) * BOHR_ANGSTROM
            if self.inverse_diagonal_limit is not None:
                # Short grip frames need a conservative initial scale when the
                # fixed anchors rotate. Preserve Exp's relative couplings.
                diagonal = np.median(np.diag(self.inverse))
                if diagonal > self.inverse_diagonal_limit:
                    self.inverse *= self.inverse_diagonal_limit / diagonal
            for step, change in self.history:
                self.update_matrix(step, change)
        if self.space.equations and self.space.free.size:
            # Apply P H P through the small row space, retaining all couplings.
            basis = self.space._projection_basis(positions)
            self.prepared_basis = basis.copy()
            normal = basis @ self.inverse
            mixed = basis.T @ normal
            self.inverse += (basis.T @ (normal @ basis.T)) @ basis - mixed - mixed.T
        else:
            self.prepared_basis = np.empty((0,len(self.space.free)))

    def update_matrix(self, step, change):
        step, change = (vector.ravel()[self.space.free] for vector in (step, change))
        scaled_step = step / np.dot(step, change)
        h_change = self.inverse @ change
        self.inverse += (np.outer(scaled_step, step) * (1. + np.dot(change, h_change) / np.dot(step, change))
                         - np.outer(scaled_step, h_change) - np.outer(h_change, scaled_step))

    def update(self, step, change):
        if positive_curvature(step, change):
            self.update_matrix(step, change)
            self.store_pair(step, change)

    def direction(self, positions, gradient, strike):
        result = np.zeros_like(positions)
        result.ravel()[self.space.free] = -(self.inverse @ gradient.ravel()[self.space.free])
        if np.vdot(result, gradient) >= 0.:
            result = -_INITIAL_INVERSE * gradient
        return result, 'bfgs'

    def prediction(self, positions, gradient, move, descent):
        return -.5 * descent


def significant_subspace(steps, changes, normalized=False):
    if not normalized:
        lengths = [np.linalg.norm(step) for step in steps]
        steps = [step / length for step, length in zip(steps, lengths)]
        changes = [change / length for change, length in zip(changes, lengths)]
    steps, changes = np.stack(steps, axis=1), np.stack(changes, axis=1)
    values, vectors = eigh(steps.T @ steps)
    keep = values > 1e-4 * values[-1]
    transform = vectors[:, keep] / np.sqrt(values[keep])
    basis, action = steps @ transform, changes @ transform
    reduced = basis.T @ action
    values, vectors = eigh(.5 * (reduced + reduced.T))
    modes = basis @ vectors
    residual = action @ vectors - modes * values
    curvature = np.maximum(np.hypot(values, np.linalg.norm(residual, axis=0)), 1e-8)
    return modes, curvature


class SQNM(TangentSearch):
    """Schaefer et al. (2015), Eqs. 4–20, with the 2023 gain-ratio rule."""
    max_history = 12

    def __init__(self, point, space, maximum, timing=None):
        super().__init__('sqnm', point, space, maximum, timing)
        self.alpha = _INITIAL_INVERSE
        self.modes, self.curvature = None, None
        self.rank = self.max_rank = 0

    def prepare(self, positions, raw, gradient):
        steps, changes = [], []
        for step, change in self.history:
            step, change = transport_pair(self.space, positions, step, change)
            distance = np.linalg.norm(step)
            if distance > 1e-10:
                steps.append(step.ravel() / distance)
                changes.append(change.ravel() / distance)
        self.rank = 0
        if not steps:
            return
        self.modes, self.curvature = significant_subspace(steps, changes, normalized=True)
        self.rank = len(self.curvature)
        self.max_rank = max(self.rank, self.max_rank)

    def direction(self, positions, gradient, strike):
        if strike >= 4:
            # Try the complement scale without erasing the accepted secants:
            # the next point can use them on its newly projected tangent.
            return (-self.alpha * .5**(strike-4) * gradient), 'sqnm-gradient'
        step = -self.alpha * gradient.ravel()
        if self.rank:
            step += self.modes @ ((self.alpha - 1. / self.curvature) * (self.modes.T @ gradient.ravel()))
        # Backtrack the whole proposal, including resolved subspace modes,
        # for this trial only. The next accepted point starts at full scale.
        return (step * (.5**strike)).reshape(positions.shape), 'sqnm'

    def prediction(self, positions, gradient, move, descent):
        vector = move.ravel()
        quadratic = np.dot(vector, vector) / self.alpha
        if self.rank:
            quadratic += (self.curvature - 1. / self.alpha) @ (self.modes.T @ vector)**2
        return max(-descent - .5 * quadratic, -.05 * descent)

    def adapt(self, ratio, length):
        if ratio > 1.:
            self.alpha *= 1.1
        elif ratio < .5:
            self.alpha *= .65

    def adapt_force_feedback(self, old, new):
        # Energy is unresolved here. The tangent gradient alignment is
        # still measured and supplies step-size feedback on accepted steps.
        overlap = np.vdot(old, new)
        scale = np.linalg.norm(old) * np.linalg.norm(new)
        if overlap > .8 * scale:
            self.alpha *= 1.1
        elif overlap < .2 * scale:
            self.alpha *= .65

    def reject(self, strategy):
        self.rejections += 1
        self.point.reject()

    def update(self, step, change):
        self.store_pair(step, change)

    def evidence(self):
        return {**super().evidence(), 'significantSubspaceRank': self.rank, 'maximumSubspaceRank': self.max_rank}


class ShiftedBFGS:
    """Solve (B0 + U W U.T + shift I) on the current constrained tangent."""

    def __init__(self, chart):
        self.chart = chart
        self.base = None
        if chart.solver == 'dense':
            # DSYRK/Cholesky has already verified the positive base metric.
            lower = np.tril(chart.factor[0])
            self.base = lower @ lower.T / HARTREE_EV
            self.values, self.axes = eigh(self.base, check_finite=False)
        else:
            self.axes = None
            self.local = (chart.local.T @ chart.local + sparse.eye(len(chart.free)) * chart.damping) / HARTREE_EV
            self.rigid = chart.rigid / np.sqrt(HARTREE_EV)

    def prepare(self, gradient, updates, signs, normals, reuse=0):
        columns = updates.T
        if len(normals):
            columns = np.column_stack((columns, normals.T))
        self.diagonal = np.r_[signs, np.zeros(len(normals))] if len(normals) else signs
        if self.axes is None:
            self.rhs = np.column_stack((gradient, columns))
        else:
            width = 1 + columns.shape[1]
            if not hasattr(self, 'basis_rhs') or self.basis_rhs.shape[1] < width:
                self.basis_rhs = np.empty((len(gradient), width), order='F')
                if reuse:
                    self.basis_rhs[:, 1:1+reuse] = self.rhs[:, 1:1+reuse]
            basis_rhs = self.basis_rhs[:, :width]
            np.matmul(self.axes.T, gradient, out=basis_rhs[:, 0])
            if columns.shape[1] > reuse:
                np.matmul(self.axes.T, columns[:, reuse:], out=basis_rhs[:, 1+reuse:])
            self.rhs = basis_rhs
        self.zero_step = None

    def solve(self, shift):
        if shift == 0. and self.zero_step is not None:
            return self.zero_step
        if self.axes is None:
            n, m = self.rigid.shape[1], self.rigid.shape[0]
            block = sparse.bmat(((self.local + shift * sparse.eye(n), self.rigid.T),
                                 (self.rigid, -sparse.eye(m))), format='csc')
            rhs = np.vstack((self.rhs, np.zeros((m, self.rhs.shape[1]))))
            solved = splu(block, permc_spec='MMD_AT_PLUS_A').solve(rhs)[:n]
        else:
            solved = self.rhs * np.reciprocal(self.values + shift)[:, None]
        vector = solved[:, 0]
        if len(self.diagonal):
            columns = self.rhs[:, 1:]
            small = columns.T @ solved[:, 1:]
            small.flat[::len(small)+1] += self.diagonal
            vector = vector - solved[:, 1:] @ np.linalg.solve(small, columns.T @ vector)
        result = vector if self.axes is None else self.axes @ vector
        if shift == 0.:
            self.zero_step = result
        return result


class TricRFO(TangentSearch):
    max_history = 12

    def __init__(self, point, space, maximum, positions, timing=None, *, topology=None):
        if space.equations:
            # Newton's accepted retraction and the following projection use
            # the very same float64 geometry. Reuse its exact Wilson rows.
            space = space.with_equations((), reuse_point_geometry=True)
        super().__init__('tric-rfo', point, space, maximum, timing)
        request = point.ctx.request
        self.metric = SparseTric(topology or TricTopology(positions, atom_numbers(request), request['structure'].get('bonds')), space)
        self.retract = self.metric.retract
        self.samples = []
        self.update_columns = np.empty((len(space.free), 2 * self.max_history), order='F')
        self.update_signs = np.tile((-1., 1.), self.max_history)
        self.gediis_accepted = self.gediis_attempts = self.bfgs_updates = self.damped_updates = 0
        self.dense_charts = self.sparse_charts = 0

    def project(self, vector):
        if not len(self.normals) and len(self.space.free) == vector.size:
            return vector.ravel()
        flat = vector.ravel()[self.space.free]
        if len(self.normals):
            flat -= self.normals.T @ (self.normals @ flat)
        return flat

    def expand(self, vector):
        xyz = np.zeros_like(self.positions)
        xyz.ravel()[self.space.free] = vector
        return xyz

    def initial_inverse(self, vector):
        free = self.metric.chart.solve(self.project(vector)) * HARTREE_EV
        if len(self.normals):
            free -= self.normals.T @ (self.normals @ free)
        return self.expand(free)

    def hessian(self, vector):
        action = self.solver.base @ vector if self.solver.base is not None else self.metric.chart.multiply(vector) / HARTREE_EV
        if len(self.signs):
            action += self.columns @ (self.signs * (self.columns.T @ vector))
        if len(self.normals):
            action -= self.normals.T @ (self.normals @ action)
        return action

    def prepare(self, positions, raw, gradient):
        self.positions = positions
        self.normals = self.space._projection_basis(positions) if self.space.equations else ()
        topology = self.metric.topology
        chart = self.metric.chart
        self.metric.reused = chart is not None and atom_radius(positions-chart.reference) < .35
        if self.metric.reused:
            relative = topology.lengths(positions) / self.base_lengths
            self.metric.reused = np.max(np.abs(relative-1.), initial=0.) < .25
        if not self.metric.reused:
            chart = self.metric.chart = TricChart(positions, topology.primitives, self.space.free,
                                                  topology.lindh_weights(positions), lindh=True)
            self.base_lengths = topology.lengths(positions)
            self.solver = ShiftedBFGS(chart)
            self.dense_charts += int(chart.solver == 'dense')
            self.sparse_charts += int(chart.solver == 'sparse')
        self.samples = [*self.samples[-4:], (positions, raw['energyHartree'], gradient)]
        self.resolution = raw.get('energyResolutionHartree', 0.)
        incremental = (self.metric.reused and len(self.history) >= 2
                       and getattr(self, '_last_pair', None) is self.history[-2]
                       and len(self.signs) < 2 * self.max_history)
        pairs = self.history[-1:] if incremental else self.history
        if self.metric.reused and not incremental and not len(self.normals):
            pairs = pairs[-max(1, self.max_history//2):]
        used = len(self.signs) if incremental else 0
        reuse = used
        columns, signs = self.update_columns, self.update_signs
        if pairs:
            if len(pairs) == 1:
                steps, changes = (v.ravel()[self.space.free, None] for v in pairs[0])
            else:
                steps = np.stack([p[0].ravel()[self.space.free] for p in pairs], axis=1)
                changes = np.stack([p[1].ravel()[self.space.free] for p in pairs], axis=1)
            if len(self.normals):
                steps -= self.normals.T @ (self.normals @ steps)
                changes -= self.normals.T @ (self.normals @ changes)
            actions = (self.solver.base @ steps if self.solver.base is not None
                       else chart.multiply(steps) / HARTREE_EV)
            # Keep a positive ambient B. Each observed pair is tangent at
            # insertion; KKT restriction transports the compact model to
            # the current tangent without replaying all accepted updates.
            for step, change, action in zip(steps.T, changes.T, actions.T):
                if used:
                    previous = columns[:, :used]
                    action = action + previous @ (signs[:used] * (previous.T @ step))
                model, observed = action @ step, change @ step
                if model <= np.finfo(float).tiny:
                    continue
                if observed < .2 * model:
                    theta = .8 * model / (model - observed)
                    change = theta * change + (1. - theta) * action
                    observed = change @ step
                    self.damped_updates += 1
                columns[:, used] = action / np.sqrt(model)
                columns[:, used + 1] = change / np.sqrt(observed)
                used += 2
                self.bfgs_updates += 1
        self._last_pair = self.history[-1] if self.history else None
        self.columns, self.signs = columns[:, :used], signs[:used]
        self.solver.prepare(self.project(gradient), self.columns.T, self.signs, self.normals, reuse)

    def direction(self, positions, gradient, strike):
        if strike == 0 and len(self.samples) >= 3 and atom_radius(gradient) < .06:
            choice = gediis_step(self.samples, positions, gradient, self.initial_inverse)
            if choice is not None:
                direction = self.expand(self.project(choice))
                descent = np.vdot(direction, gradient)
                if descent < -self.resolution and atom_radius(direction) <= self.radius:
                    self.gediis_attempts += 1
                    return direction, 'gediis'
        g = self.project(gradient)
        step, _ = restricted_rational_step(self.solver.solve, g, self.radius)
        return self.expand(step), 'rs-rfo'

    def prediction(self, positions, gradient, move, descent):
        step = self.project(move)
        return max(-(descent + .5 * step @ self.hessian(step))/(1. + step @ step), -.05 * descent)

    def update(self, step, change):
        self.store_pair(step, change)
        self.gediis_accepted = self.gediis_attempts - getattr(self, 'gediis_rejected', 0)

    def reject(self, strategy):
        super().reject(strategy)
        self.gediis_rejected = getattr(self, 'gediis_rejected', 0) + int(strategy == 'gediis')

    def evidence(self):
        return {**super().evidence(), 'denseCholeskyCharts': self.dense_charts, 'sparseCharts': self.sparse_charts,
                'gediisAttempts': self.gediis_attempts, 'gediisAccepted': self.gediis_accepted,
                'bfgsSecantUpdates': self.bfgs_updates, 'powellDampedUpdates': self.damped_updates}
