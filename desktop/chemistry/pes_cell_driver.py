"""Ordinary PES worker adapter for the variable-cell optimizer."""

from pes_cell_opt import CellChart, CellProblem, optimize_cell
from pes_core import BOHR_ANGSTROM, HARTREE_EV, frame, require
from pes_net_protocol import valid_slab_cell


def run(request, ctx):
    cell = request.get('structure', {}).get('cell') or {}
    options = request['cellOpt']
    constraints = request['constraints']
    require((cell.get('pbcProvenance') or {}).get('kind') != 'unconfirmed'
            and (cell.get('pbc') == [True, True, True] or valid_slab_cell(request.get('method'), cell, options)),
            '变晶优化需要已确认的三维晶胞，或固定垂直真空轴、外压为零的二维 NET 晶胞。')
    require(not (constraints.get('coordinates') or constraints.get('centroids')),
            '变晶优化目前支持原子分数坐标冻结。请先解除内部坐标或质心约束。')
    axis = options.get('vacuumAxis', 'auto')
    mode = options.get('preset', 'full')
    chart = CellChart(cell['vectors'], mode, positions=ctx.initial, pbc=cell['pbc'],
                      fix_axes=tuple(k in options.get('fixAxes', ()) for k in 'abc'),
                      fix_angles=tuple(k in options.get('fixAngles', ()) for k in ('alpha', 'beta', 'gamma')),
                      vacuum_axis=None if axis == 'auto' else 'abc'.index(axis))
    pressure = options.get('targetPressureGpa', 0.)
    solver = options.get('optimizer', 'relay')
    max_steps = request.get('parameters', {}).get('maxSteps', 250)
    require(type(max_steps) is int and max_steps > 0, '变晶优化步数必须为正整数。')
    frames = []

    def evaluate(positions, vectors):
        result = ctx.evaluate_cell(positions, vectors)
        return (result['energyHartree'] * HARTREE_EV,
                -result['gradientHartreePerBohr'] * HARTREE_EV / BOHR_ANGSTROM,
                result['stressEvAng3'])

    def publish(point):
        index = len(frames)
        done = point.fmax_ev_ang <= .02 and point.smax_gpa <= .05
        item = frame(request, point.positions_ang, point.energy_ev / HARTREE_EV, index, 'opt', 'opt',
                     'converged' if done else 'accepted', converged=done,
                     cell=dict(vectors=point.cell_vectors, pbc=cell['pbc']),
                     latticeParams=dict(zip(('a', 'b', 'c', 'alpha', 'beta', 'gamma'), point.lattice_params, strict=True)),
                     volumeAng3=point.volume_ang3, pressureGpa=point.pressure_gpa, smaxGpa=point.smax_gpa,
                     enthalpyEv=point.enthalpy_ev, fmaxEvAng=point.fmax_ev_ang)
        frames.append(item)
        ctx.emit('frame', item)
        ctx.emit('progress', dict(stage='opt', completed=min(index, max_steps), total=max_steps))

    problem = CellProblem(ctx.initial, chart, evaluate, atom_ids=ctx.atom_ids,
                          frozen_atom_ids=constraints.get('frozenAtomIds', ()), target_pressure_gpa=pressure, origin=cell.get('origin'))
    outcome = optimize_cell(problem, solver, max_steps=max_steps, max_seconds=float('inf'), on_frame=publish)
    return dict(status='completed' if outcome['status'] == 'converged' else 'not-converged', frames=frames,
                provenance=dict(fixedCell=False, cellOpt=dict(options, preset=mode, optimizer=solver,
                    targetPressureGpa=pressure, vacuumAxis=None if chart.vacuum_axis is None else 'abc'[chart.vacuum_axis],
                    forceToleranceEvAng=.02, stressToleranceGpa=.05, relayEvents=outcome['relay_events']),
                    optimizer=dict(terminationReason='no-feasible-step' if outcome['status']=='line-search-stalled' else outcome['status'])))
