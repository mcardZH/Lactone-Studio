import { useMemo } from 'react';
import { cellInverse, norm3 } from '../../core/periodic';
import type { Structure } from '../../core/types';

/** Lower bound on separation from added images along each reciprocal normal.
 * Do not wrap coordinates here: the evaluator uses the original cell and atoms. */
export function netImageGap(structure: Structure) {
  const cell = structure.cell;
  if (!cell || !structure.atoms.length || !cell.pbc.some(Boolean) || cell.pbc.every(Boolean)
    || cell.pbcProvenance?.kind === 'unconfirmed' || structure.periodicSource?.completeness === 'partial') return null;
  let inverse;
  try { inverse = cellInverse(cell); } catch { return null; }
  const gaps = inverse.flatMap((normal, axis) => {
    if (cell.pbc[axis]) return [];
    let min = Infinity, max = -Infinity;
    for (const { x, y, z } of structure.atoms) {
      const projection = normal[0]*x + normal[1]*y + normal[2]*z;
      min = Math.min(min, projection);
      max = Math.max(max, projection);
    }
    return [Math.max(0, 1 - (max - min)) / norm3(normal)];
  });
  const gap = Math.min(...gaps);
  if (!Number.isFinite(gap)) return null;
  return { axes: cell.pbc.map((flag, i) => flag ? 'XYZ'[i] : '').join(''), gap };
}

export function NetPeriodicityNote({ structure }: { structure?: Structure | null }) {
  const info = useMemo(() => structure && netImageGap(structure), [structure]);
  if (!info) return null;
  return <p className="trained-electronic-state-note" role="status" data-nonstandard="true" data-testid="net-periodicity-note">
    模型 {info.axes}，NET 与启用的 D3 按原晶胞 XYZ 周期计算。新增方向最小投影间隔约 {info.gap.toFixed(1)} Å，请留意镜像相互作用。
  </p>;
}
