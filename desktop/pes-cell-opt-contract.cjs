'use strict';

const { assert, plain } = require('./security.cjs');

const methods = new Set(['gfn1', 'gfn2', 'pet-mad-1.6-xs', 'pet-mad-1.6-s', 'orb-v3-omat', 'mace-mh1-omat-pbe', 'mace-mh1-oc20']);
const axes = ['a', 'b', 'c'], angles = ['alpha', 'beta', 'gamma'];
const presets = ['full', 'lengths_only', 'slab_inplane', 'isotropic', 'custom'];
const optFields = ['enabled', 'preset', 'vacuumAxis', 'fixAxes', 'fixAngles', 'targetPressureGpa', 'optimizer'];
const axisList = (value, allowed) => value === undefined || Array.isArray(value)
  && new Set(value).size === value.length && value.every(item => allowed.includes(item));

function validateCellOpt(request) {
  const options = request.cellOpt;
  if (options === undefined) return;
  assert(request.operation === 'opt' && plain(options) && Object.keys(options).every(key => optFields.includes(key))
    && typeof options.enabled === 'boolean' && (options.preset === undefined || presets.includes(options.preset))
    && (options.optimizer === undefined || ['relay', 'lbfgs', 'bfgs', 'fire2'].includes(options.optimizer))
    && (options.vacuumAxis === undefined || ['auto', ...axes].includes(options.vacuumAxis))
    && axisList(options.fixAxes, axes) && axisList(options.fixAngles, angles)
    && (options.targetPressureGpa === undefined || Number.isFinite(options.targetPressureGpa)), '无效的变晶优化设置。');
  if (!options.enabled) return;
  const cell = request.structure.cell;
  assert(methods.has(request.method) && cell?.pbc?.length === 3 && cell.pbc.every(flag => typeof flag === 'boolean')
    && cell.pbcProvenance?.kind !== 'unconfirmed',
    '仅支持解析应力的周期模型可用于变晶优化。');
  if (!cell.pbc.every(Boolean)) {
    const normal = cell.pbc.indexOf(false), axis = axes[normal];
    assert(!['gfn1', 'gfn2'].includes(request.method) && cell.pbc.filter(Boolean).length === 2
      && perpendicular(cell.vectors, normal) && (options.targetPressureGpa ?? 0) === 0 && !options.fixAngles?.length
      && ((options.preset === 'slab_inplane' && options.vacuumAxis === axis && !options.fixAxes?.length)
        || (options.preset === 'lengths_only' && options.fixAxes?.length === 1 && options.fixAxes[0] === axis
          && [undefined, 'auto', axis].includes(options.vacuumAxis))),
    '二维变晶仅支持固定垂直真空轴、外压为零的周期 NET 面内优化。');
  }
  assert(!request.constraints.coordinates.length && !request.constraints.centroids?.length,
    '变晶优化支持原子分数坐标冻结。请先解除内部坐标或质心约束。');
}

const dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const reciprocal = rows => rows.map((_, i) => cross(rows[(i + 1) % 3], rows[(i + 2) % 3]));
const close = (a, b, absolute = 1e-8) => Math.abs(a - b) <= absolute + 1e-10 * Math.max(Math.abs(a), Math.abs(b));
const perpendicular = (rows, n, tolerance = 1e-8) => rows.every((row, i) => i === n
  || Math.abs(dot(row, rows[n])) <= tolerance * Math.hypot(...row) * Math.hypot(...rows[n]));

function validateCellOptFrame(frame, request) {
  const cellFields = ['cell', 'latticeParams', 'volumeAng3', 'pressureGpa', 'smaxGpa', 'enthalpyEv', 'fmaxEvAng'];
  if (!request.cellOpt?.enabled) {
    assert(cellFields.every(key => frame[key] === undefined), 'Fixed-cell PES frame carries variable-cell fields');
    return false;
  }
  const { cell, latticeParams } = frame;
  const source = request.structure.cell;
  const rows = cell?.vectors;
  assert(plain(cell) && Object.keys(cell).every(key => key === 'vectors' || key === 'pbc')
    && Array.isArray(cell.pbc) && cell.pbc.length === 3 && cell.pbc.every((value, i) => value === source.pbc[i])
    && Array.isArray(rows) && rows.length === 3
    && rows.every(row => Array.isArray(row) && row.length === 3 && row.every(Number.isFinite))
    && cellFields.slice(2).every(key => Number.isFinite(frame[key]))
    && frame.volumeAng3 > 0 && frame.smaxGpa >= 0 && frame.fmaxEvAng >= 0
    && plain(latticeParams) && [...axes, ...angles].every(k => Number.isFinite(latticeParams[k])),
  'Invalid variable-cell PES frame');
  const rec = reciprocal(rows), sourceRec = reciprocal(source.vectors);
  const det = dot(rows[0], rec[0]), sourceDet = dot(source.vectors[0], sourceRec[0]);
  assert(det * sourceDet > 0 && close(frame.volumeAng3, Math.abs(det))
    && Math.abs(det / sourceDet) >= .3 && Math.abs(det / sourceDet) <= 3, 'Invalid variable-cell volume');
  const lengths = rows.map(row => Math.hypot(...row));
  const normal = source.pbc.indexOf(false);
  if (normal !== -1) {
    assert(perpendicular(rows, normal, 1e-8 + 1e-14)
      && rows[normal].every((v, i) => close(v, source.vectors[normal][i])),
    '二维变晶结果改变了固定真空轴。');
    if (request.cellOpt.preset === 'lengths_only') {
      assert(rows.every((row, j) => row.every((v, i) =>
        close(v / lengths[j], source.vectors[j][i] / Math.hypot(...source.vectors[j])))),
      '仅优化边长时晶胞方向发生改变。');
    }
  }
  const angle = i => {
    const j = (i + 1) % 3, k = (i + 2) % 3;
    return Math.acos(Math.max(-1, Math.min(1, dot(rows[j], rows[k]) / (lengths[j] * lengths[k])))) * 180 / Math.PI;
  };
  assert(axes.every((key, i) => close(latticeParams[key], lengths[i]))
    && angles.every((key, i) => close(latticeParams[key], angle(i), 1e-6)), 'Inconsistent lattice parameters');
  const frozen = new Set(request.constraints.frozenAtomIds);
  for (const [i, atom] of request.structure.atoms.entries()) {
    if (!frozen.has(atom.id)) continue;
    const relative = position => position.map((value, axis) => value - (source.origin?.[axis] ?? 0));
    const point = relative([atom.x, atom.y, atom.z]);
    assert(rec.every((row, axis) => close(dot(relative(frame.positions[i]), row) / det, dot(point, sourceRec[axis]) / sourceDet)),
      'Variable-cell PES frame moved a frozen fractional coordinate');
  }
  return true;
}

module.exports = { validateCellOpt, validateCellOptFrame };
