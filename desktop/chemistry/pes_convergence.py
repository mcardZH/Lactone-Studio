"""Tangent Cartesian geometry convergence. Forces in Eh/bohr, displacements in bohr."""

import math

import numpy as np

from pes_core import BOHR_ANGSTROM, NET_METHODS, require

KEYS = (
    'maxForceHartreePerBohr',
    'rmsForceHartreePerBohr',
    'maxDisplacementBohr',
    'rmsDisplacementBohr',
)
PRESETS = {
    'loose': (1.5e-3, 1e-3, 6e-3, 4e-3),
    'normal': (4.5e-4, 3e-4, 1.8e-3, 1.2e-3),
    'tight': (1e-4, 7e-5, 6e-4, 4e-4),
}
CRITERION = 'four-criteria-tangent-cartesian'


def thresholds(parameters, default='normal'):
    preset = parameters.get('convergencePreset', default)
    if preset == 'medium':
        preset = 'normal'
    require(preset in PRESETS or preset == 'custom', 'Invalid four-criterion convergence preset')
    values = dict(zip(KEYS, PRESETS[default if preset == 'custom' else preset]))
    if preset == 'custom':
        overrides = parameters.get('convergenceLimits', {})
        for key in KEYS:
            value = overrides.get(key, parameters.get(key, values[key]))
            require(
                isinstance(value, (float, int))
                and not isinstance(value, bool)
                and math.isfinite(value)
                and value > 0,
                'Invalid convergence limit: ' + key,
            )
            values[key] = float(value)
    return values


def evaluate(
    space,
    xyz,
    raw,
    displacement,
    limits,
    method,
    step,
    previous_energy=None,
    *,
    verified=False,
    ts=False,
    lowest=None
):
    from pes_scan_ts import convergence

    move = None if displacement is None else space.project_vector(xyz, displacement)
    metrics = convergence(xyz, raw['gradientHartreePerBohr'], space, move)
    metrics['constraintsSatisfied'] = np.array_equal(
        xyz[space.frozen], space.reference[space.frozen]
    ) and all(abs(v) < 1.0e-7 for v in metrics['constraintResiduals'].values())
    if 'energyResolutionHartree' in raw:
        metrics['energyResolutionHartree'] = raw['energyResolutionHartree']
    if previous_energy is not None:
        metrics['energyDifferenceHartree'] = abs(raw['energyHartree'] - previous_energy)
    if not metrics['constraintsSatisfied'] or (step == 0 and not verified):
        return metrics, False
    force_ratio = max(metrics[k] / limits[k] for k in KEYS[:2])
    fast = method in NET_METHODS or method in ('gfn0', 'gfn1', 'gfn2', 'gfnff', 'gxtb')
    strict = method in ('dft', 'g16', 'gaussian', 'orca', 'cp2k', 'qe', 'external-dft', 'fp64') or (
        not fast and raw.get('precision') == 'float64'
    )
    stable_energy = metrics.get('energyDifferenceHartree', math.inf) <= max(
        5.0e-6, 2.0 * raw.get('energyResolutionHartree', 0.0)
    )
    if force_ratio <= 1.0 and (
        step == 0 or all(metrics.get(k, math.inf) <= limits[k] for k in KEYS[2:])
    ):
        channel = 'four-criteria'
    elif strict and force_ratio <= 0.01:
        channel = 'strict-force-bypass-100x'
    elif (
        ts and step >= 1 and space.geometry is not None and stable_energy
        and metrics['maxAtomForceHartreePerBohr'] <= limits[KEYS[0]]
    ):
        channel = 'periodic-force-stable'
    elif (
        fast
        and force_ratio <= 0.5
        and stable_energy
        and (not ts or step >= 1)
    ):
        channel = 'mlip-half-force-bypass'
    else:
        return metrics, False
    if ts:
        if lowest is None:
            metrics['pendingTsConvergenceChannel'] = channel
            return metrics, False
        metrics['lowestCurvatureHartreePerBohr2'] = float(lowest)
        if not lowest < 0.0:
            return metrics, False
    metrics['convergenceChannel'] = channel
    return metrics, True


def check_point(
    ctx, space, xyz, raw, displacement, limits, step, previous_energy=None, *, ts=False, lowest=None
):
    method = ctx.request['method']
    metrics, done = evaluate(
        space, xyz, raw, displacement, limits, method, step, previous_energy, ts=ts, lowest=lowest
    )
    if step or not metrics['constraintsSatisfied'] or any(metrics[k] > limits[k] for k in KEYS[:2]):
        return metrics, done
    identity = ctx.new_node_id('stationary-verification')
    try:
        checked = ctx.evaluate(xyz, node_id=identity)
        # This second physical evaluation is at the same projected geometry.
        metrics, done = evaluate(
            space,
            xyz,
            checked,
            np.zeros_like(xyz),
            limits,
            method,
            0,
            verified=True,
            ts=ts,
            lowest=lowest,
        )
        metrics['stationaryVerificationSameGeometry'] = True
        metrics['stationaryEnergyVerificationHartree'] = abs(
            checked['energyHartree'] - raw['energyHartree']
        )
        return metrics, done
    finally:
        ctx.release_node(identity)
