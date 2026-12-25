"""Advisory workloads for the task's broker E/G rows, not solver limits."""

from dataclasses import dataclass
from math import prod


AUTOGRAD_MODELS = frozenset(('aimnet2', 'aimnet2-nse', 'aimnet2-rxn', 'orbmol-v2'))


def supports_analytic_hessian(request, model, *, periodic=False):
    return (model in AUTOGRAD_MODELS and not periodic
            and request.get('dispersion') is None and request.get('solvation') is None)


@dataclass(frozen=True)
class GradientWorkload:
    ceiling: int = 0
    hint: int = 0
    source: str = 'runtime-dependent'


def _integer(value, default=0, minimum=1):
    return value if type(value) is int and value >= minimum else default


def gradient_workload(request, model, *, periodic=False, active_dofs=0):
    """Return a proved row upper bound and an independent work estimate.

    Zero ceiling means that the dispatch path has no proved upper bound. The
    hint counts nominal outer work and never limits any scientific evaluation.
    """
    operation, algorithm = request.get('operation'), request.get('algorithm')
    params = request.get('parameters', {})
    scope = request.get('_netWorkloadKind', operation)
    if scope == 'finger':
        return GradientWorkload(source='interactive-open-ended')
    if scope == 'fingertip-opt':
        stages = _integer(request.get('_netFingertipStages'))
        steps = _integer(request.get('_netFingertipRelaxSteps'))
        if not stages or not steps:
            return GradientWorkload()
        optimizer = request.get('_netFingertipOptimizer','lbfgs')
        # Trial isolation can evaluate a seed in addition to the per-frame
        # projected start. TRIC may enter its Cartesian fallback once.
        trials = 28 if optimizer in ('bfgs','sqnm') else 25
        retry = 25 if optimizer == 'tric' else 0
        seed = int(optimizer in ('bfgs','sqnm','tric','tric-rfo'))
        ceiling = 1 + stages * (1 + seed + trials * steps + retry) if request.get('_netProjectedFingertip') is True else 0
        return GradientWorkload(ceiling, 1 + stages * (1 + steps), 'fingertip-stages-and-relaxation')
    if scope == 'md':
        steps = _integer(request.get('_netBussiSteps'))
        if steps:
            # Bussi's two force consumers share the ASE E/G cache at the
            # same positions; there is one new geometry per accepted step.
            return GradientWorkload(steps + 1, steps + 1, 'fixed-ase-bussi')
        steps = _integer(request.get('_netPlannedSteps'))
        if steps and request.get('_netFixedMdPlan') is True:
            # Driven Verlet and Bussi consume each previous endpoint's
            # force, then issue one request at the new endpoint.
            return GradientWorkload(steps + 1, steps + 1, 'fixed-step-driven-md')
        return GradientWorkload(hint=steps + 1 if steps else 0, source='md-outer-steps')
    if operation == 'singlepoint':
        return GradientWorkload(source='energy-only')
    if operation == 'hessian':
        # The standalone driver requests the center E/G once. A total E/G
        # difference fallback needs at most two further rows per movable XYZ.
        total = 1 + 2 * active_dofs
        analytic = supports_analytic_hessian(request, model, periodic=periodic)
        return GradientWorkload(total, 1 if analytic else total, 'center-and-active-hessian')
    if operation == 'opt':
        steps = _integer(params.get('maxSteps', 500))
        # The native projected optimizer attempts at most 25 line-search
        # trials per step and a stationary-energy check per recorded point.
        if steps and algorithm in ('lbfgs', 'precon-exp', 'tric', 'tric-rfo', 'bfgs', 'sqnm'):
            # A failed TRIC line search gets one Cartesian retry. It uses
            # the same accepted E/G and does not spend another outer step.
            retry = 25 if algorithm == 'tric' else 0
            return GradientWorkload(2 + 26 * steps + retry, 1 + steps, 'projected-opt-line-search')
        return GradientWorkload(hint=1 + steps if steps else 0, source='opt-outer-steps')
    if operation == 'scan':
        axes = params.get('axes', ())
        if not isinstance(axes, (list, tuple)) or len(axes) not in (1, 2):
            return GradientWorkload()
        points = [_integer(axis.get('points', 11), minimum=2) if isinstance(axis, dict) else 0 for axis in axes]
        steps = _integer(params.get('maxSteps', 200 if algorithm == 'slsqp' else 500))
        if not steps or not all(points):
            return GradientWorkload()
        count = prod(points)
        ceiling = 0
        if algorithm in ('lbfgs-scan', 'tric-scan', 'tric-rfo-scan', 'sqnm-scan', 'bfgs-scan', 'precon-exp-scan'):
            retry = 25 if algorithm == 'tric-scan' else 0
            # A periodic second-order failure can start FIRE2 in the same
            # outer step. Include its force evaluations in the upper bound.
            trials = 28 if algorithm in ('sqnm-scan','bfgs-scan') else 25
            ceiling = count * (1 + trials * steps + retry)
        return GradientWorkload(ceiling, count * (1 + steps), 'scan-points-and-outer-steps')
    if operation == 'ts':
        steps = _integer(params.get('maxSteps', 500))
        return GradientWorkload(hint=1 + steps if steps else 0, source='ts-outer-steps')
    if operation == 'irc':
        steps = _integer(params.get('maxSteps', 50))
        return GradientWorkload(hint=1 + 2 * steps if steps else 0, source='irc-outer-steps')
    if operation == 'path':
        return _path_workload(algorithm, params)
    return GradientWorkload()


def _path_workload(algorithm, params):
    from pes_core import default_path_beads

    beads = _integer(params.get('beads', default_path_beads({'algorithm':algorithm,'parameters':params})), minimum=3 if algorithm == 'ci-neb' else 2)
    if not beads:
        return GradientWorkload()
    if algorithm == 'de-gsm':
        growth = _integer(params.get('gsmGrowthRounds', 50))
        refinement = _integer(params.get('gsmOptimizationRounds', 50))
        steps = _integer(params.get('gsmNodeSteps', 3))
        return GradientWorkload(hint=beads * (1 + (growth + refinement) * steps), source='gsm-rounds-and-nodes')
    if algorithm == 'fsm' or params.get('pathInitializer') == 'fsm':
        # The external line search has its own trial/callback behavior.
        fsm = beads + (beads - 2) * _integer(params.get('fsmNodeSteps', 2))
    else:
        fsm = 0
    if algorithm == 'fsm':
        return GradientWorkload(hint=fsm, source='fsm-node-steps')
    if algorithm == 'ci-neb':
        maximum = _integer(params.get('nebIterations', 1000))
        if not maximum:
            return GradientWorkload()
        # Evaluate every initial bead, then at most the moving internal
        # beads once per line-search-free L-BFGS outer update. An FSM
        # initializer or a FIRE-family optimizer changes that accounting.
        rows = beads + (beads - 2) * maximum
        optimizer = params.get('nebOptimizer')
        ceiling = rows if isinstance(optimizer, str) and optimizer.lower() == 'lbfgs' and not fsm else 0
        return GradientWorkload(ceiling, rows + fsm, 'ci-neb-beads-and-rounds')
    return GradientWorkload()
