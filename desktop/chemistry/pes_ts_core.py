"""Single-ended saddle searches on a fixed-cell equality-constrained manifold."""

from contextlib import contextmanager, nullcontext
from time import perf_counter

import numpy as np
from scipy.linalg import eigh, null_space, qr
from scipy.optimize import brentq

from pes_core import (
    PesCancelled,
    PesError,
    BOHR_ANGSTROM as BOHR,
    HARTREE_EV,
    NET_METHODS,
    atom_numbers,
    frame,
    require,
)
from pes_opt_state import OptimizationPoint
from pes_tric import TricChart, SparseTric, TricTopology
from pes_convergence import CRITERION, check_point, thresholds

ALGORITHMS = ('tric-prfo', 'exp-prfo', 'lanczos-minmode')
SURFACE_METALS = frozenset(
    'Li Be Na Mg Al K Ca Sc Ti V Cr Mn Fe Co Ni Cu Zn Ga Rb Sr Y Zr Nb Mo Tc Ru Rh Pd Ag Cd In Sn '
    'Cs Ba La Ce Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb Lu Hf Ta W Re Os Ir Pt Au Hg Tl Pb Bi Po '
    'Fr Ra Ac Th Pa U Np Pu Am Cm Bk Cf Es Fm Md No Lr Rf Db Sg Bh Hs Mt Ds Rg Cn Nh Fl Mc Lv'.split()
)


def default_ts(request, xyz):
    space = request['constraints']
    atoms = request['structure']['atoms']
    if any((request['structure'].get('cell') or {}).get('pbc', ())):
        frozen = set(space['frozenAtomIds'])
        return 'exp-prfo' if sum(a['id'] not in frozen for a in atoms) <= 500 else 'lanczos-minmode'
    if len(atoms) > 500:
        return 'lanczos-minmode'
    topology = TricTopology(xyz, atom_numbers(request), request['structure'].get('bonds'))
    return 'tric-prfo' if len(topology.primitives[-1]) < 20 else 'lanczos-minmode'


@contextmanager
def timed(ledger, field):
    start = perf_counter()
    try:
        yield
    finally:
        ledger[field] = ledger.get(field, 0.0) + perf_counter() - start


def projector(space, xyz):
    # Only rigid motions which preserve all freezes and equalities are null modes.
    translation = np.broadcast_to(np.eye(3), (len(xyz), 3, 3))
    rigid = translation
    if space.geometry is None:
        rotations = np.cross(xyz[:, None, :] - xyz.mean(axis=0), np.eye(3)).transpose(0, 2, 1)
        rigid = np.concatenate((translation, rotations), axis=2)
    rigid = rigid.reshape(xyz.size, -1)
    projected = np.column_stack(
        [space.project_vector(xyz, v.reshape(xyz.shape)).ravel() for v in rigid.T]
    )
    unwanted = rigid - projected
    gram = unwanted.T @ unwanted
    values, vectors = np.linalg.eigh(gram)
    allowed = projected @ vectors[:, values <= max(1.0, values[-1]) * 1e-12]
    u, singular, _ = np.linalg.svd(allowed, full_matrices=False)
    rigid_basis = u[:, singular > max(1.0, singular.max(initial=0.0)) * 1.0e-9]

    def apply(vector):
        vector = space.project_vector(xyz, vector.reshape(xyz.shape)).ravel()
        return vector - rigid_basis @ (rigid_basis.T @ vector)

    return apply, rigid_basis


def bond_seed(request, xyz, project):
    from ase import Atoms
    from ase.data import covalent_radii
    from ase.geometry import find_mic
    from ase.neighborlist import neighbor_list

    numbers = atom_numbers(request)
    cell = request['structure'].get('cell') or {}
    atoms = Atoms(numbers=numbers, positions=xyz, cell=cell.get('vectors'), pbc=cell.get('pbc', False))
    params = request['parameters']
    supplied = params.get('reactionBonds') or []
    require(len(supplied) <= 3, 'At most three reaction bonds are supported')
    ids = {a['id']: i for i, a in enumerate(request['structure']['atoms'])}
    pairs = []
    if supplied:
        for row in supplied:
            pair = row['atomIds']
            require(
                len(pair) == 2 and pair[0] != pair[1] and all(k in ids for k in pair),
                'Invalid reaction bond',
            )
            pairs.append((ids[pair[0]], ids[pair[1]], -1.0 if row.get('action') == 'form' else 1.0))
    elif params.get('bondAware', True):
        i, j, d = neighbor_list('ijd', atoms, covalent_radii[numbers] * 1.65)
        ratio = d / (covalent_radii[numbers[i]] + covalent_radii[numbers[j]])
        surface = False
        metals = np.zeros(len(atoms), dtype=bool)
        if atoms.pbc.any():
            metals = np.array([symbol in SURFACE_METALS for symbol in atoms.get_chemical_symbols()])
            surface = metals.any()
        frozen = set(request.get('constraints', {}).get('frozenAtomIds', ()))
        mobile = np.array([atom['id'] not in frozen for atom in request['structure']['atoms']])
        candidates = sorted(
            (int(surface and metals[a] != metals[b]),
             abs(float(r) - (1.1 if surface and metals[a] != metals[b] else 1.4)), int(a), int(b))
            for a, b, r in zip(i, j, ratio)
            if a < b and (mobile[a] or mobile[b]) and not (surface and metals[a] and metals[b])
            and (0.85 if surface and metals[a] != metals[b] else 1.15) <= r <= 1.65
        )
        for _, _, a, b in candidates:
            if not any(x == a and y == b for x, y, _ in pairs):
                pairs.append((a, b, 1.0))
            if len(pairs) == 3:
                break
    seed = np.zeros_like(xyz)
    for a, b, sign in pairs:
        d = xyz[b] - xyz[a]
        if atoms.pbc.any():
            d = find_mic(d, atoms.cell, atoms.pbc)[0]
        if np.linalg.norm(d) > 1.0e-12:
            d = sign * d / np.linalg.norm(d)
            seed[b] += d
            seed[a] -= d
    return project(seed), pairs


class Curvature:
    def __init__(self, ctx, point, xyz, raw, project, clock):
        self.ctx, self.point, self.xyz, self.project, self.clock = ctx, point, xyz, project, clock
        space = ctx.constraints
        self.mult = None
        if space.equations:
            _, jac = space.equations_at(xyz)
            self.mult = np.linalg.lstsq(
                (jac[:, space.free] * BOHR).T,
                raw['gradientHartreePerBohr'].ravel()[space.free],
                rcond=None,
            )[0]
        self.delta = ctx.request['parameters'].get('hessianStepBohr', 0.01)
        require(np.isfinite(self.delta) and self.delta > 0.0, 'Invalid HVP displacement')

    def __call__(self, v):
        v = self.project(v)
        norm = np.linalg.norm(v)
        if norm < 1.0e-14:
            return np.zeros_like(v)
        ctx = self.ctx
        resident = getattr(ctx._evaluator, 'can_fork_displacement_seed', False)
        plus, minus = self.point.displacement_slots() if resident else (
            ctx.new_node_id('ts-hvp-plus'), ctx.new_node_id('ts-hvp-minus')
        )
        try:
            started = perf_counter()
            delta = self.delta
            for attempt in range(2):
                h = delta * BOHR * v.reshape(self.xyz.shape) / norm
                forked = ctx.fork_displacement_seed(self.xyz, self.point.node_id, plus, minus)
                from pes_libxtb import LibXtbEvaluator
                if isinstance(ctx._evaluator, LibXtbEvaluator) or resident:
                    require(forked, 'The resident xTB HVP requires two accepted-state electronic forks')
                self.clock['balancedElectronicForks'] = self.clock.get('balancedElectronicForks', 0) + int(forked)
                try:
                    gp = ctx.evaluate(self.xyz + h, node_id=plus)['gradientHartreePerBohr'].ravel()
                    gm = ctx.evaluate(self.xyz - h, node_id=minus)['gradientHartreePerBohr'].ravel()
                    break
                except PesError as error:
                    if attempt or not forked or error.code != 'PES_XTB_SCC':
                        raise
                    if getattr(ctx, 'broyden_restart', None) is not None:
                        from pes_broyden_restart import eligible_origin_retry
                        if eligible_origin_retry(ctx, ctx._broyden_step):
                            # A second hot probe in this failed electronic
                            # branch can terminate the native process.
                            raise
                    # The accepted center is untouched. Retry both signs at
                    # the same smaller displacement rather than mix gradients.
                    delta *= 0.5
                    self.clock['hvpSccRetries'] = self.clock.get('hvpSccRetries', 0) + 1
            self.clock['directionalProducts'] = self.clock.get('directionalProducts', 0) + 1
            hv = gp - gm
            if self.mult is not None:
                jp = ctx.constraints.equations_at(self.xyz + h)[1]
                jm = ctx.constraints.equations_at(self.xyz - h)[1]
                hv -= self.mult @ (jp - jm) * BOHR
            return self.project(hv) * norm / (2.0 * delta)
        finally:
            self.clock['hvpPhysicalSeconds'] = (
                self.clock.get('hvpPhysicalSeconds', 0.0) + perf_counter() - started
            )
            if not resident:
                ctx.release_node(minus)
                ctx.release_node(plus)


def ritz(action, project, seeds, count, budget, *, rng, extend_if=None, stop_on_negative=False):
    """Fully reorthogonalized block Krylov search; return actual Ritz residuals."""
    vectors, products = [], []
    queue = list(seeds)
    for iteration in range(1, budget * (2 if extend_if is not None else 1) + 1):
        while True:
            v = project(queue.pop(0) if queue else rng.normal(size=seeds[0].shape))
            for _pass in range(2):
                for q in vectors:
                    v -= q * (q @ v)
            norm = np.linalg.norm(v)
            if norm > 1.0e-10:
                break
            if not queue:
                return ritz_result(vectors, products, count)
        v /= norm
        av = action(v)
        vectors.append(v)
        products.append(av)
        queue.append(av)
        if stop_on_negative or extend_if is not None and iteration == budget:
            estimate = ritz_result(vectors, products, count)
            if stop_on_negative and estimate[0][0] < 0.:
                return estimate
            if iteration == budget and extend_if is not None and not extend_if(estimate[0][0], estimate[2][0]):
                return estimate
    return ritz_result(vectors, products, count)


def ritz_result(vectors, products, count):
    require(bool(vectors), 'No independent vibrational search direction')
    q, aq = np.column_stack(vectors), np.column_stack(products)
    h = q.T @ aq
    eig, u = np.linalg.eigh((h + h.T) * 0.5)
    eig, u = eig[:count], u[:, :count]
    modes = q @ u
    return eig, modes, np.linalg.norm(aq @ u - modes * eig, axis=0)


def unresolved_positive_ritz(previous, estimate, residual):
    """A positive Ritz bound that overlaps zero cannot erase a tracked negative mode."""
    return previous is not None and previous < 0.0 <= estimate <= residual


def bofill(h, s, y):
    """Blend symmetric Powell and rank-one secant updates, including negative curvature."""
    z = y - h @ s
    ss, zz, sz = s @ s, z @ z, s @ z
    if ss < 1.0e-18 or zz < 1.0e-24:
        return h
    psb = (np.outer(z, s) + np.outer(s, z)) / ss - sz * np.outer(s, s) / (ss * ss)
    phi = np.clip(sz * sz / (ss * zz), 0.0, 1.0)
    # phi * SR1 has a finite limit when z.s vanishes.
    return h + (1.0 - phi) * psb + sz * np.outer(z, z) / (ss * zz)


def prfo(eig, gradient, radius, *, cartesian=None):
    """Partitioned augmented-Hessian root on each side; restrict the common RFO scale."""

    def block(e, g, up, alpha):
        if not len(e):
            return g
        sign = 1.0 if up else -1.0
        edge = max(0.0, max(e)) if up else min(0.0, min(e))
        pole = np.nextafter(edge, sign * np.inf)

        def secular(mu):
            with np.errstate(over='ignore', divide='ignore', invalid='ignore'):
                return mu - np.sum(
                    np.divide(alpha * g * g, mu - e, out=np.zeros_like(g), where=g != 0.0)
                )

        far = edge + sign * (np.linalg.norm(e) + np.sqrt(alpha) * np.linalg.norm(g) + 1.0)
        if sign * secular(pole) >= 0.0:
            mu = edge
        else:
            mu = brentq(secular, *sorted((pole, far)), xtol=1.0e-14)
        return np.divide(g, mu - e, out=np.zeros_like(g), where=np.abs(mu - e) > 1.0e-14)

    def solve(alpha):
        return np.r_[
            block(eig[:1], gradient[:1], True, alpha), block(eig[1:], gradient[1:], False, alpha)
        ]

    def length(step):
        if cartesian is None:
            return np.linalg.norm(step)
        return np.linalg.norm((cartesian @ step).reshape(-1, 3), axis=1).max()

    step = solve(1.0)
    if length(step) <= radius:
        return step
    upper = 2.0
    while length(solve(upper)) > radius:
        upper *= 4.0
    return solve(brentq(lambda a: length(solve(a)) - radius, 1.0, upper))


def implant_mode(hessian, mode, eigenvalue, *, guide_ascent=False):
    """Replace the curvature and couplings along a unit Cartesian mode."""
    # This is the stepping model, not a physical negative-curvature receipt.
    # A weak or positive estimate cannot let a Lindh torsion take the ascent.
    if guide_ascent and eigenvalue >= -1e-4:
        eigenvalue = -5e-3
    coupling = hessian @ mode
    return (
        hessian
        + (eigenvalue + mode @ coupling) * np.outer(mode, mode)
        - np.outer(mode, coupling)
        - np.outer(coupling, mode)
    )


def model_agreement(space, xyz, trial, raw, value, gradient, hessian):
    step = (trial - xyz).ravel()[space.free] / BOHR
    change = hessian @ step
    predicted = float(gradient[space.free] @ step + 0.5 * step @ change)
    noise = max(raw.get('energyResolutionHartree', 0.0), value.get('energyResolutionHartree', 0.0))
    if abs(predicted) > max(1.0e-6, 5.0 * noise):
        ratio = (value['energyHartree'] - raw['energyHartree']) / predicted
        return abs(1.0 - ratio), ratio

    predicted_gradient = gradient.copy()
    predicted_gradient[space.free] += change
    actual = value['gradientHartreePerBohr']
    error = space.project_vector(trial, actual - predicted_gradient.reshape(trial.shape))
    return np.linalg.norm(error) / max(np.linalg.norm(change), 1.0e-8), None


def exact_hessian(ctx, xyz, raw, phase, point):
    from pes_scan_ts import physical_hessian

    provider = getattr(ctx, 'hessian_provider', None)
    if provider is not None:
        matrix = np.asarray(provider(xyz.copy()), dtype=float)
        require(
            matrix.shape in ((xyz.size, xyz.size), (len(ctx.constraints.free),) * 2)
            and np.isfinite(matrix).all()
            and np.allclose(matrix, matrix.T),
            'Invalid external Hessian',
        )
        ctx.last_hessian = {'derivativeMethod': 'external-hessian-provider'}
        return matrix, 0.0
    from pes_libxtb import LibXtbEvaluator

    if not isinstance(ctx._evaluator, LibXtbEvaluator) and not getattr(
        ctx._evaluator, 'can_fork_displacement_seed', False
    ):
        return physical_hessian(xyz, ctx, phase)
    # Unlike an HVP on the manifold these columns must be unprojected physical gradients.
    free = ctx.constraints.free
    delta = ctx.request['parameters'].get('hessianStepBohr', 0.01)
    require(np.isfinite(delta) and delta > 0.0, 'Invalid Hessian displacement')
    matrix = np.empty((len(free), len(free)))
    ids = point.displacement_slots()
    if phase == 'final-frequency':
        ctx.emit('progress', dict(phase=phase, completed=0, total=2 * len(free)))
    for j, k in enumerate(free):
        require(ctx.fork_displacement_seed(xyz, point.node_id, *ids), 'Missing xTB CalcFC fork')
        grads = []
        for sign, identity in zip((1.0, -1.0), ids):
            pos = xyz.copy()
            pos.flat[k] += sign * delta * BOHR
            grads.append(ctx.evaluate(pos, node_id=identity)['gradientHartreePerBohr'].ravel()[free])
        matrix[:, j] = (grads[0] - grads[1]) / (2.0 * delta)
        if phase == 'final-frequency':
            ctx.emit('progress', dict(phase=phase, completed=2 * (j + 1), total=2 * len(free)))
    asym = float(np.max(np.abs(matrix - matrix.T), initial=0.0))
    ctx.last_hessian = dict(
        derivativeMethod='central-accepted-state-forks',
        derivativeEvaluations=2 * len(free),
        displacementBohr=delta,
        maximumRawAntisymmetryHartreePerBohr2=asym,
    )
    return (matrix + matrix.T) * 0.5, asym


def dense_basis(space, xyz, rigid):
    if not space.equations and len(space.free) == xyz.size:
        if rigid.shape[1]:
            return qr(rigid, mode='full', check_finite=False)[0][:, rigid.shape[1] :]
        return np.eye(xyz.size)
    tangent = space.tangent(xyz)
    if rigid.size:
        tangent = tangent @ null_space(rigid.T @ tangent)
    return tangent


def chart_coordinates(chart, tangent, free):
    from scipy.sparse import issparse

    b = np.concatenate([m.toarray() if issparse(m) else m for m in (chart.local, chart.rigid)])
    jac = b @ tangent[free] * BOHR
    u, s, vt = np.linalg.svd(jac, full_matrices=False)
    active = s > max(1.0e-9, s.max(initial=0.0) * 1.0e-8)
    require(active.any(), 'TRIC chart has no independent internal coordinate')
    return u[:, active], tangent @ vt[active].T, s[active]


def internal_curvature(chart, xyz, mapping, primitive_gradient):
    """Contract central Wilson-row derivatives with the primitive gradient."""
    delta = 5.0e-4
    result = np.empty((mapping.shape[1], mapping.shape[1]))
    free_mapping = mapping[chart.free] * BOHR
    for i, direction in enumerate(mapping.T):
        displacement = direction.reshape(xyz.shape) * (delta * BOHR)
        plus = chart.wilson_transpose(xyz + displacement, primitive_gradient)
        minus = chart.wilson_transpose(xyz - displacement, primitive_gradient)
        result[:, i] = free_mapping.T @ ((plus - minus) / (2.0 * delta))
    return (result + result.T) * 0.5


def limited_memory_step(g, mode, lam, pairs):
    orth = g - mode * (mode @ g)
    q = orth.copy()
    alphas = []
    for s, y in reversed(pairs):
        a = (s @ q) / (s @ y)
        alphas.append(a)
        q -= a * y
    scale = (pairs[-1][0] @ pairs[-1][1]) / (pairs[-1][1] @ pairs[-1][1]) if pairs else 3.0
    z = q * np.clip(scale, 0.05, 100.0)
    for (s, y), a in zip(pairs, reversed(alphas)):
        z += s * (a - (y @ z) / (s @ y))
    return mode * (mode @ g) / max(abs(lam), 0.01) - (z - mode * (mode @ z))


def lowest_modes(ctx, point, xyz, raw, count=3, seed=None):
    project, _ = projector(ctx.constraints, xyz)
    rng = np.random.default_rng(74219)
    seeds = [rng.normal(size=xyz.size) for _ in range(max(count, 2))]
    if seed is not None:
        seeds[0] = seed
    action = Curvature(ctx, point, xyz, raw, project, {})
    if count == 1:
        eig, modes, res = ritz(action, project, seeds, count, 12, rng=rng,
                               extend_if=lambda value, residual: 0. <= value <= residual,
                               stop_on_negative=True)
    else:
        eig, modes, res = ritz(action, project, seeds, count, 24, rng=rng)
    return dict(
        eigenvalues=eig.tolist(),
        residualNorms=res.tolist(),
        singleNegativeRitzPair=bool(len(eig) >= 2 and eig[0] + res[0] < 0.0 < eig[1] - res[1]),
    )


def run(request, ctx, *, warm_point=None, warm_mode=None, warm_curvature=None, warm_residual=None):
    recovery = getattr(ctx, 'broyden_restart', None)
    if recovery is None:
        return _run_ts(request, ctx, warm_point, warm_mode, warm_curvature, warm_residual)

    from time import time
    remaining = 120. - max(0., recovery.get('originalAttemptSeconds', 0.))
    if 'expiresAtMs' in recovery:
        remaining = min(remaining, recovery['expiresAtMs'] / 1000. - time())
    ctx._broyden_deadline = perf_counter() + remaining
    ctx._broyden_step = 0
    cancel = ctx._cancelled
    ctx._cancelled = lambda: cancel() or perf_counter() >= ctx._broyden_deadline
    try:
        result = _run_ts(request, ctx, warm_point, warm_mode, warm_curvature, warm_residual)
        if perf_counter() >= ctx._broyden_deadline:
            result['provenance']['restartBudgetExhausted'] = True
            if result['status'] == 'completed':
                result.update(status='partial', converged=False)
        return result
    finally:
        ctx._cancelled = cancel


def _run_ts(request, ctx, warm_point, warm_mode, warm_curvature, warm_residual):
    from pes_coordinates import CoordinateError
    from pes_scan_ts import error_details

    frames = []
    recovery = getattr(ctx, 'broyden_restart', None)
    try:
        return _search(request, ctx, frames, warm_point, warm_mode, warm_curvature, warm_residual)
    except (PesCancelled, PesError, CoordinateError, RuntimeError, np.linalg.LinAlgError) as exc:
        stopped = isinstance(exc, PesCancelled)
        stationary = bool(frames and frames[-1].get('converged'))
        partial = dict(
            status='stopped' if stopped else 'partial' if frames else 'failed',
            converged=stationary,
            frames=frames,
            error=error_details(exc),
            stationaryPoint='frequency-incomplete' if stationary else 'geometry-unconverged',
            series=[dict(id='ts', label='TS', frameIds=[f['id'] for f in frames])],
            provenance=dict(
                ctx.provenance(),
                algorithm=request['algorithm'],
                convergenceCriterion=CRITERION,
                convergenceThresholds=thresholds(request['parameters']),
            ),
        )
        if recovery is not None and not stopped and getattr(exc, 'code', None) == 'PES_XTB_SCC':
            from pes_broyden_restart import retry_original_input
            return retry_original_input(request, ctx, partial, run)
        return partial


def _search(request, ctx, frames, warm_point=None, warm_mode=None, warm_curvature=None, warm_residual=None):
    from pes_coordinates import CoordinateError
    from pes_scan_ts import ase_atoms, bounded_move, harmonic_result, lagrangian_hessian
    from pes_opt import exp_inverse

    space = ctx.constraints
    p = request['parameters']
    alg = request['algorithm']
    xyz = space.project(ctx.initial)
    nfree = len(space.free)
    mobile = nfree // 3
    if alg == 'auto-ts':
        alg = default_ts(request, xyz)
    require(alg in ALGORITHMS, 'Unknown TS solver')
    require(alg != 'tric-prfo' or space.geometry is None, 'TRIC-P-RFO requires an isolated structure')
    require(
        alg != 'exp-prfo' or space.geometry is not None and mobile <= 500,
        'Exp-P-RFO requires a fixed cell and at most 500 mobile atoms',
    )
    require(alg != 'tric-prfo' or len(xyz) <= 500, 'Dense TRIC-P-RFO supports at most 500 atoms')
    limits = thresholds(p)
    rng = np.random.default_rng(74219)
    maximum = float(p.get('maxStepAngstrom', 0.1))
    max_steps = int(p.get('maxSteps', 500))
    require(maximum > 0.0 and max_steps > 0, 'Invalid TS step limits')
    strategy = p.get('hessianStrategy', 'auto')
    recalc = int(p.get('recalcInterval', 5))
    require(
        strategy in ('auto', 'calcfc', 'recalcfc', 'lanczos') and recalc > 0, 'Invalid Hessian strategy'
    )
    radius = maximum
    radius_floor = .005 * maximum
    clock = {}
    events = []
    h = None
    previous = None
    nondecreasing = 0
    boundary_steps = 0
    best_force = np.inf
    previous_force = np.inf
    rejected = 0
    pairs = []
    mode = None
    matrix = asym = None
    matrix_xyz = None
    topology = None
    metric = None
    exact_at_point = False
    terminal = 'not-converged'
    classification = 'geometry-unconverged'
    freq = hfreq = None
    verification = None
    final_frequency_evaluations = 0
    lowest = None
    modes_info = None
    prev_energy = None
    move = None
    project, rigid = projector(space, xyz)
    seed, bonds = bond_seed(request, xyz, project)
    if warm_mode is not None:
        direction = project(np.asarray(warm_mode, dtype=float).ravel())
        norm = np.linalg.norm(direction)
        if np.isfinite(norm) and norm > 1.e-10:
            mode = direction / norm
    with (OptimizationPoint(ctx) if warm_point is None else nullcontext(warm_point)) as point:
        start = perf_counter()
        restart = getattr(ctx, 'broyden_restart', None)
        can_guard = (request['method'] == 'gfn2' and space.geometry is None
                     and getattr(ctx._evaluator, 'can_fork_displacement_seed', False))
        if restart is None:
            raw = point.start(xyz)
        else:
            from pes_broyden_restart import restart_point
            raw, checks = restart_point(ctx, point, xyz, restart)
            radius = min(maximum, 0.005)
            events.append(dict(step=0, source='broyden-anchor', **checks))
            ctx.broyden_check = checks
            # A cold solution which failed the anchor check is not a safe
            # source for the many off-centre probes in an automatic CalcFC.
            # Keep explicit Hessian choices and terminal Freq unchanged.
            if checks['strategy'] == 'continuation' and strategy == 'auto':
                strategy = 'lanczos'
        eg0 = perf_counter() - start
        hot = getattr(ctx, 'measured_hot_eg_seconds', None)
        if (
            hot is None
            and strategy == 'auto'
            and mobile <= 25
            and (request['method'].startswith('gfn') or request['method'] in NET_METHODS)
        ):
            probe = ctx.new_node_id('ts-hot-estimate')
            try:
                ctx.seed_optimization_trial(point.node_id, probe)
                started = perf_counter()
                ctx.evaluate(xyz, node_id=probe)
                hot = perf_counter() - started
            finally:
                ctx.release_node(probe)
        use_exact = strategy in ('calcfc', 'recalcfc') or (
            strategy == 'auto'
            and mobile <= 25
            and hot is not None
            and hot < 0.020
            and (request['method'].startswith('gfn') or request['method'] in NET_METHODS)
        )
        # Small fast Hessians can rescue a stalled chart. Bound the estimated
        # physical cost of these automatic refreshes independently of initial CalcFC.
        fast_exact_recovery = use_exact and mobile <= 25 and hot is not None and 6 * mobile * hot < 0.25
        # Medium TRIC charts do not form geometric curvature. Track the
        # physical ascent through secant updates in this range.
        track_tric_mode = alg == 'tric-prfo' and 25 < mobile <= 60 and not use_exact
        if alg == 'tric-prfo':
            topology = TricTopology(xyz, atom_numbers(request), request['structure'].get('bonds'))
            if bonds and not use_exact:
                links = {tuple(sorted(map(int, pair))) for pair in topology.bonds}
                links.update(tuple(sorted((a, b))) for a, b, _ in bonds)
                topology = TricTopology(
                    xyz, atom_numbers(request), [dict(a=a, b=b) for a, b in sorted(links)]
                )
            metric = SparseTric(topology, space)
        last_refresh = -np.inf
        last_exact_step = -np.inf
        local_rejections = 0
        block_atoms = int(p.get('partialBlockAtoms', 0))
        for step in range(max_steps + 1):
            if restart is not None:
                ctx._broyden_step = step
            ctx.check_cancelled()
            gradient = np.asarray(raw['gradientHartreePerBohr']).ravel()
            project, rigid = projector(space, xyz)
            g = project(gradient)
            force = np.linalg.norm(g.reshape(-1, 3), axis=1).max()
            force_reference = best_force * 0.99 if mobile <= 25 else previous_force
            nondecreasing = 0 if force < force_reference else nondecreasing + 1
            best_force = min(best_force, force)
            previous_force = force
            resumed_anchor = restart is not None and step == 0
            if resumed_anchor:
                # Revalidating the same frame supplies no displacement. A
                # second cold check could also switch electronic branches.
                from pes_convergence import evaluate
                current, done = evaluate(space, xyz, raw, None, limits, request['method'], 0, ts=True)
            else:
                current, done = check_point(
                    ctx, space, xyz, raw, move, limits, step, prev_energy, ts=True
                )
            candidate = current.pop('pendingTsConvergenceChannel', None)
            legacy = p.get('convergenceModel') == 'legacy-atom-force'
            if legacy:
                limit = float(p.get('fmaxHartreePerBohr', 0.0025))
                done = (
                    not resumed_anchor and current['constraintsSatisfied']
                    and current['maxAtomForceHartreePerBohr'] <= limit
                )
                current.pop('convergenceChannel', None)
                if done:
                    current['convergenceChannel'] = 'legacy-atom-force'
            escape_mode = None
            if candidate and not legacy:
                action = Curvature(ctx, point, xyz, raw, project, clock)
                direction = project(mode) if mode is not None else None
                direction_norm = np.linalg.norm(direction) if direction is not None else 0.0
                q = None
                if direction_norm > 1.0e-10:
                    direction /= direction_norm
                    q = float(direction @ action(direction))
                else:
                    direction = None
                if q is not None and q < -1.0e-4:
                    measured, uncertain = q, False
                    lowest, mode = min(lowest if lowest is not None else q, q), direction
                    current['negativeCurvatureVerification'] = 'rayleigh-quotient'
                else:
                    seeds = [seed if direction is None else direction, rng.normal(size=xyz.size)]
                    eig, v, residual = ritz(action, project, seeds, 1, 6, rng=rng)
                    if unresolved_positive_ritz(lowest, eig[0], residual[0]):
                        eig, v, residual = ritz(action, project, seeds, 1, 12, rng=rng)
                    measured = float(eig[0])
                    uncertain = unresolved_positive_ritz(lowest, measured, residual[0])
                    if not uncertain:
                        lowest, mode = measured, v[:, 0]
                    current['negativeCurvatureVerification'] = 'lanczos-ritz'
                current['lowestCurvatureHartreePerBohr2'] = measured
                done = measured < 0.0
                if done:
                    current['convergenceChannel'] = candidate
                elif not uncertain:
                    escape_mode = mode.copy()
                    events.append(dict(step=step, source='positive-curvature-at-convergence',
                                       curvature=lowest))
            current['trustRadiusAngstrom'] = radius
            current['trustRadiusFloorAngstrom'] = radius_floor
            current['rejectedTrustTrials'] = rejected
            item = frame(
                request,
                xyz,
                raw['energyHartree'],
                step,
                'ts',
                'ts',
                'converged' if done else 'accepted',
                converged=done,
                convergence=current,
            )
            frames.append(item)
            ctx.emit('frame', item)
            if done or step == max_steps:
                if done:
                    full = p.get('fullFrequencyVerification', True) is not False
                    if full:
                        before_frequency = ctx.evaluations
                        if matrix_xyz is None or not np.array_equal(xyz, matrix_xyz):
                            matrix, asym = exact_hessian(ctx, xyz, raw, 'final-frequency', point)
                        hfreq, freq = harmonic_result(xyz, raw, matrix, asym, ctx, item['id'])
                        final_frequency_evaluations = ctx.evaluations - before_frequency
                        count = hfreq['imaginaryCount']
                        classification = (
                            'minimum'
                            if count == 0
                            else 'first-order-saddle' if count == 1 else 'higher-order-saddle'
                        )
                        verification = 'full-hessian'
                    else:
                        modes_info = lowest_modes(ctx, point, xyz, raw, seed=mode)
                        classification = 'frequency-incomplete'
                        verification = 'lanczos-3mode-check'
                    terminal = 'completed'
                break
            with timed(clock, 'coordinates'):
                tangent = None if alg == 'lanczos-minmode' else dense_basis(space, xyz, rigid)
            action = Curvature(ctx, point, xyz, raw, project, clock)
            exact_at_point = use_exact and (step == 0 or strategy == 'recalcfc' and step % recalc == 0)
            block = None
            if block_atoms and step == 0 and not exact_at_point and alg != 'lanczos-minmode':
                from pes_partial_hessian import measure_block
                block = measure_block(ctx, point, xyz, g, bonds, block_atoms)
                events.append(dict(step=step, source='active-hessian-block',
                                   atoms=list(block.atoms), derivativeEvaluations=block.evaluations))
            if exact_at_point:
                start_cache = getattr(ctx, '_relay_start_hessian', None)
                cached = start_cache.at(xyz) if step == 0 and start_cache is not None else None
                native = getattr(getattr(ctx, '_evaluator', None), 'native', None)
                if cached is not None and getattr(native, '_ordered_omp', False):
                    # A new reduction order must apply to the Hessian as well as the gradient.
                    from pes_scan_ts import physical_hessian
                    matrix, asym = physical_hessian(xyz, ctx, 'initial-hessian', cached[2]['displacementBohr'])
                elif cached is None:
                    matrix, asym = exact_hessian(
                        ctx, xyz, raw, 'initial-curvature' if not step else 'updated-curvature', point
                    )
                else:
                    matrix, asym, receipt = cached
                    ctx.last_hessian = dict(receipt, derivativeEvaluations=0, nativeHessianCalls=0,
                                            derivativeMethod='relay-initial-hessian-reuse')
                matrix_xyz = xyz.copy()
                if step:
                    last_refresh = step
                last_exact_step = step
                local_rejections = 0
                events.append(
                    dict(
                        step=step,
                        source=(getattr(ctx, 'last_hessian', {}) or {}).get('derivativeMethod'),
                    )
                )
            if previous is not None:
                s = project((xyz - previous[0]).ravel() / BOHR)
                y = g - project(previous[1])
                if h is not None:
                    h = bofill(h, s[space.free], y[space.free])
                if mode is not None:
                    s = s - mode * (s @ mode)
                    y = y - mode * (y @ mode)
                    if s @ y > 1.0e-10 * np.linalg.norm(s) * np.linalg.norm(y) and s @ y > 0.0:
                        pairs = (pairs + [(s, y)])[-8:]
            reuse_warm_curvature = (step == 0 and not exact_at_point and mode is not None
                                   and warm_curvature is not None and np.isfinite(warm_curvature)
                                   and warm_curvature <= -3.0e-3 and warm_residual is not None
                                   and 0.0 <= warm_residual <= 0.02)
            if reuse_warm_curvature:
                lowest = float(warm_curvature)
                events.append(dict(step=step, source='oci-warm-curvature', curvature=lowest, residual=warm_residual))
            elif block is None and ((h is None and not exact_at_point) or alg == 'lanczos-minmode' or track_tric_mode):
                before_probe_wall = clock.get('hvpPhysicalSeconds', 0.0)
                before_lanczos = clock.get('lanczos', 0.0)
                with timed(clock, 'lanczos'):
                    seeds = [seed if mode is None else mode, rng.normal(size=xyz.size)]
                    if np.linalg.norm(seeds[0]) < 1.0e-10:
                        seeds[0] = rng.normal(size=xyz.size)
                    action_used = action
                    if exact_at_point:
                        active_matrix = (
                            matrix
                            if matrix.shape[0] == nfree
                            else matrix[np.ix_(space.free, space.free)]
                        )
                        lag = lagrangian_hessian(
                            active_matrix, xyz, raw['gradientHartreePerBohr'], space, active_only=True
                        )

                        def action_used(v):
                            z = np.zeros_like(v)
                            z[space.free] = lag @ v[space.free]
                            return project(z)

                    if mode is None:
                        e, v, residual = ritz(action_used, project, seeds, 1, 12, rng=rng,
                                              extend_if=lambda value, error: value >= -1e-3 or error > .02)
                        events.append(dict(step=step, source='lanczos-initial',
                                           curvature=float(e[0]), residual=float(residual[0])))
                    else:
                        e, v, residual = ritz(action_used, project, seeds, 1, 5, rng=rng)
                    if not unresolved_positive_ritz(lowest, e[0], residual[0]):
                        lowest, mode = float(e[0]), v[:, 0]
                clock['lanczosAlgebra'] = (
                    clock.get('lanczosAlgebra', 0.0)
                    + (clock['lanczos'] - before_lanczos)
                    - (clock.get('hvpPhysicalSeconds', 0.0) - before_probe_wall)
                )
            if alg == 'lanczos-minmode':
                direction = project(limited_memory_step(g, mode, lowest, pairs))
                predicted = None
            else:
                chart = None
                if topology:
                    with timed(clock, 'coordinates'):
                        chart = TricChart(
                            xyz,
                            topology.primitives,
                            space.free,
                            topology.lindh_weights(xyz),
                            lindh=True,
                        )
                        metric.chart = chart
                        mapping = tangent
                        if exact_at_point or mobile <= 60:
                            u, mapping, singular = chart_coordinates(chart, tangent, space.free)
                else:
                    mapping = tangent
                if exact_at_point:
                    active = (
                        matrix if matrix.shape[0] == nfree else matrix[np.ix_(space.free, space.free)]
                    )
                    h = lagrangian_hessian(
                        active, xyz, raw['gradientHartreePerBohr'], space, active_only=True
                    )
                elif h is None:
                    if topology:
                        h = np.asarray(chart.local.T @ chart.local + chart.rigid.T @ chart.rigid)
                        if h.ndim != 2:
                            h = (chart.local.T @ chart.local + chart.rigid.T @ chart.rigid).toarray()
                        h = (h + chart.damping * np.eye(nfree)) * BOHR**2 / HARTREE_EV
                    else:
                        inv = exp_inverse(ase_atoms(ctx, xyz), space).matrix(xyz, space.frozen) / BOHR
                        h = np.linalg.solve(inv, np.eye(nfree))
                    if block is None:
                        h = implant_mode(h, mode[space.free], lowest, guide_ascent=True)
                    else:
                        h = block.embed(h)
                        active_basis = tangent[space.free]
                        values, vectors = eigh(active_basis.T @ h @ active_basis, subset_by_index=(0, 0))
                        mode, lowest = tangent @ vectors[:, 0], float(values[0])
                elif track_tric_mode:
                    h = implant_mode(h, mode[space.free], lowest, guide_ascent=True)
                cart = mapping[space.free]
                internal = cart.T @ h @ cart
                geometric = None
                if chart and mobile <= 25:
                    with timed(clock, 'internalCurvature'):
                        geometric = internal_curvature(
                            chart, xyz, mapping, u @ ((mapping.T @ g) / singular)
                        )
                    internal -= geometric
                with timed(clock, 'prfo'):
                    eig, axes = eigh((internal + internal.T) * 0.5, check_finite=False, driver='evd')
                predicted = h

            from pes_scan_ts import recoverable_geometry_error

            rejects_here = 0
            guard_trial = can_guard and resumed_anchor
            refreshed = False
            value = None
            for retry in range(10):
                if predicted is not None:
                    if not refreshed and (
                        (eig[0] >= -1.0e-4 and not exact_at_point and step - last_refresh >= 2)
                        or rejects_here >= 3
                        or step - last_refresh >= 4 and (nondecreasing >= 3 or local_rejections >= 3)
                    ):
                        with timed(clock, 'lanczos'):
                            axis = mapping @ axes[:, 0]
                            seeds = [axis if mode is None else mode, axis, rng.normal(size=xyz.size)]
                            e, v, residual = ritz(
                                action, project, seeds, 1, 6, rng=rng
                            )
                            if unresolved_positive_ritz(lowest, e[0], residual[0]):
                                e, v, residual = ritz(action, project, seeds, 1, 12, rng=rng)
                            resolved = not unresolved_positive_ritz(lowest, e[0], residual[0])
                            if not resolved:
                                events.append(dict(step=step, source='lanczos-positive-ritz-unresolved',
                                                   curvature=float(e[0]), residual=float(residual[0]), budget=12))
                            else:
                                mode, lowest = v[:, 0], float(e[0])
                        if (strategy == 'auto' and fast_exact_recovery and escape_mode is None
                                and step - last_exact_step >= 4
                                and (rejects_here >= 3 or nondecreasing >= 3 or local_rejections >= 3)):
                            matrix, asym = exact_hessian(ctx, xyz, raw, 'curvature-recovery', point)
                            matrix_xyz = xyz.copy()
                            last_exact_step = step
                            active = (
                                matrix
                                if matrix.shape[0] == nfree
                                else matrix[np.ix_(space.free, space.free)]
                            )
                            h = lagrangian_hessian(
                                active, xyz, raw['gradientHartreePerBohr'], space, active_only=True
                            )
                            events.append(dict(step=step, source='exact-curvature-recovery'))
                        elif resolved:
                            h = implant_mode(h, mode[space.free], lowest, guide_ascent=not use_exact)
                        predicted = h
                        with timed(clock, 'prfo'):
                            updated = cart.T @ h @ cart
                            if geometric is not None:
                                updated -= geometric
                            eig, axes = eigh(
                                (updated + updated.T) * 0.5, check_finite=False, driver='evd'
                            )
                        refreshed = True
                        last_refresh = step
                        local_rejections = 0
                        nondecreasing = 0
                        best_force = force
                        if resolved:
                            events.append(dict(step=step, source='lanczos-mode-refresh', curvature=lowest))
                    with timed(clock, 'prfo'):
                        mapped = mapping @ axes
                        negative = np.flatnonzero(eig < -1.0e-4)
                        if len(negative) > 1 and (mobile <= 25 or bonds):
                            anchor = (seed if bonds else None) if mode is None else mode
                            if anchor is not None and np.linalg.norm(anchor) > 1.0e-8:
                                chosen = negative[np.argmax(np.abs(mapped[:, negative].T @ anchor))]
                                if chosen:
                                    order = np.r_[
                                        chosen, np.arange(chosen), np.arange(chosen + 1, len(eig))
                                    ]
                                    mapped = mapped[:, order]
                                    step_eig = eig[order]
                                else:
                                    step_eig = eig
                            else:
                                step_eig = eig
                        else:
                            step_eig = eig
                        grad = mapped.T @ g
                        dq = prfo(step_eig, grad, radius, cartesian=BOHR * mapped)
                        step_xyz = (BOHR * (mapped @ dq)).reshape(xyz.shape)
                        mode = mapped[:, 0] / np.linalg.norm(mapped[:, 0])
                        lowest = float(mode[space.free] @ h @ mode[space.free])
                else:
                    step_xyz = direction.reshape(xyz.shape) * BOHR
                    length = np.linalg.norm(step_xyz, axis=1).max()
                    if length > radius:
                        step_xyz *= radius / length
                if escape_mode is not None:
                    uphill = escape_mode.reshape(xyz.shape)
                    max_atom_length = np.linalg.norm(uphill, axis=1).max()
                    if max_atom_length:
                        sense = -1.0 if g @ escape_mode < 0.0 else 1.0
                        step_xyz = sense * min(radius, 0.025) * uphill / max_atom_length
                try:
                    with timed(clock, 'retraction'):
                        trial = (
                            metric.retract(space, xyz, xyz + step_xyz, radius)
                            if metric
                            else bounded_move(space, xyz, xyz + step_xyz, radius)
                        )
                    if not np.isfinite(trial).all() or np.array_equal(trial, xyz):
                        value = None
                        break
                    if guard_trial:
                        clock['guardedTrialAttempts'] = clock.get('guardedTrialAttempts', 0) + 1
                        value = point.evaluate_guarded_trial(trial)
                    else:
                        value = point.evaluate(trial)
                except (CoordinateError, PesError) as exc:
                    if not recoverable_geometry_error(exc):
                        raise
                    point.reject()
                    rejected += 1
                    rejects_here += 1
                    if can_guard and isinstance(exc, PesError) and exc.code == 'PES_XTB_SCC':
                        # The proposal can be shorter than the trust radius.
                        # Shrink the actual failed displacement, not just its cap.
                        guard_trial = True
                        radius = min(radius, float(np.linalg.norm(trial - xyz, axis=1).max()))
                        if radius <= radius_floor:
                            value = None
                            break
                    radius = max(radius_floor, 0.5 * radius)
                    value = None
                    continue
                if predicted is not None:
                    error, ratio = model_agreement(space, xyz, trial, raw, value, g, predicted)
                    trial_radius = radius
                    retry_trial = radius > 0.01 * maximum and (
                        error > 1.5 or (ratio is not None and ratio < -0.5)
                    )
                    if error > 0.75:
                        radius = max(radius_floor, 0.5 * radius)
                    elif error <= 0.25:
                        radius = min(maximum, 1.35 * radius)
                    if retry_trial:
                        point.reject()
                        rejected += 1
                        rejects_here += 1
                        value = None
                        continue
                    at_boundary = np.linalg.norm(trial - xyz, axis=1).max() >= 0.90 * trial_radius
                    if not rejects_here and error <= 0.55 and at_boundary:
                        trial_gradient = space.project_vector(trial, value['gradientHartreePerBohr'])
                        progressing = np.linalg.norm(trial_gradient, axis=1).max() <= force
                    else:
                        progressing = False
                    boundary_steps = boundary_steps + 1 if progressing else 0
                    if boundary_steps >= 2 and error > 0.25:
                        radius = min(maximum, 1.25 * trial_radius)
                break
            if value is None:
                break
            if resumed_anchor and not rejects_here and radius >= current['trustRadiusAngstrom']:
                radius = maximum
            local_rejections += rejects_here
            move = trial - xyz
            previous = (xyz.copy(), g.copy())
            prev_energy = raw['energyHartree']
            point.accept(trial, value)
            xyz, raw = trial, value
        prov = dict(
            ctx.provenance(),
            algorithm=alg,
            optimizer=alg,
            convergenceCriterion=CRITERION,
            convergenceThresholds=limits,
            convergence=current,
            initialEgSeconds=eg0,
            hotEgSeconds=hot,
            curvatureInitialization='calcfc' if use_exact else 'lanczos',
            hessianEvents=events,
            rejectedTrustTrials=rejected,
            reactionBonds=[(int(a), int(b), sign) for a, b, sign in bonds],
            solverTimes=clock,
            electronicTrialOwnership=point.evidence(),
            verificationMode=verification,
            finalFrequencyPhysicalEvaluations=final_frequency_evaluations,
        )
        if current.get('convergenceChannel'):
            prov['convergenceChannel'] = current['convergenceChannel']
        if p.get('convergenceModel') == 'legacy-atom-force':
            prov['convergenceCriterion'] = 'max-atom-projected-force-and-exact-equalities'
        if modes_info:
            prov['lowestModes'] = modes_info
    return dict(
        status=terminal,
        converged=bool(done),
        stationaryPoint=classification,
        frames=frames,
        series=[dict(id='ts', label='TS', frameIds=[f['id'] for f in frames])],
        provenance=prov,
        **({'frequencies': freq, 'hessian': hfreq} if hfreq is not None else {})
    )
