import { cartesianToFractional, cross3, dot3, norm3, requireConfirmedPeriodicity } from '../periodic';
import type { PeriodicCell, Structure, Vector3 } from '../types';

const cos = (a: Vector3, b: Vector3) => dot3(a, b) / norm3(a) / norm3(b);
const close = (a: number, b: number) => Math.abs(a - b) <= 1e-8 + Math.max(Math.abs(a),Math.abs(b)) * 1e-10;

/** Axis names refer to lattice vectors, not Cartesian directions. */
export function surfaceVacuumAxis(structure: Structure): 'a' | 'b' | 'c' | undefined {
  let cell: PeriodicCell;
  try { cell = requireConfirmedPeriodicity(structure); } catch { return; }
  const index = cell.pbc.indexOf(false);
  if (cell.pbc.filter(Boolean).length !== 2) return;
  if (cell.vectors.every((v, i) => i === index || Math.abs(cos(v, cell.vectors[index])) <= 1e-8))
    return (['a', 'b', 'c'] as const)[index];
}

export function assertSurfaceCellChange(source: Structure, after: PeriodicCell, lengthsOnly = false) {
  const before = source.cell!;
  const axis = surfaceVacuumAxis(source);
  if (!axis || axis !== surfaceVacuumAxis({ ...source, cell: after }))
    throw Error('二维变晶结果的周期方向或真空轴垂直条件发生变化。');
  const vacuum = before.pbc.indexOf(false);
  if (!before.vectors[vacuum].every((x, i) => close(x, after.vectors[vacuum][i])))
    throw Error('二维变晶结果改变了固定的真空轴。');
  const volume = ([a,b,c]: PeriodicCell['vectors']) => dot3(a, cross3(b,c));
  const ratio = volume(after.vectors) / volume(before.vectors);
  if (ratio < .3 || ratio > 3) throw Error('二维变晶结果的体积或手性异常。');
  if (lengthsOnly && !after.vectors.every((v,i) => v.every((value,j) =>
    close(value / norm3(v), before.vectors[i][j] / norm3(before.vectors[i])))))
    throw Error('仅优化边长时，二维晶胞的矢量方向和面内夹角不能改变。');
}

export function assertSurfaceFrozenAtoms(source: Structure, after: PeriodicCell, positions: Vector3[], ids: string[]) {
  const frozen = new Set(ids);
  if (!frozen.size) return;
  source.atoms.forEach(({id,x,y,z}, i) => {
    if (!id || !frozen.has(id)) return;
    const reference = cartesianToFractional(source.cell!, [x,y,z]);
    const actual = cartesianToFractional(after, positions[i]);
    if (!reference.every((v, j) => close(v, actual[j]))) throw Error('二维变晶结果改变了冻结原子的分数坐标。');
  });
}
