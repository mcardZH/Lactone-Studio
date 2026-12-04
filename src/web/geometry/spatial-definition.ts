import type { PeriodicCell, Structure, Vector3 } from '../../core/types';
import {
  fingertipCrystalDirection,
  fingertipLatticePlane,
  fitFingertipPlane,
} from '../../modeling/fingertip/geometry';

export type SpatialDirectionPresetId =
  | 'X'
  | 'Y'
  | 'Z'
  | 'cell-a'
  | 'cell-b'
  | 'cell-c'
  | 'principal-1'
  | 'principal-2'
  | 'principal-3';

export type SpatialPlanePresetId =
  | 'XY'
  | 'XZ'
  | 'YZ'
  | 'miller-100'
  | 'miller-010'
  | 'miller-001'
  | 'principal-1'
  | 'principal-2'
  | 'principal-3';

export interface SpatialDirectionPresetOption {
  id: SpatialDirectionPresetId;
  label: string;
}

export interface SpatialPlanePresetOption {
  id: SpatialPlanePresetId;
  label: string;
}

export interface InferredMillerPlane {
  miller: [number, number, number];
  normal: Vector3;
  deviationDeg: number;
  spacing?: number;
}

function unit3(v: Vector3): Vector3 | null {
  const n = Math.hypot(v[0], v[1], v[2]);
  if (!Number.isFinite(n) || n < 1e-10) return null;
  return [v[0] / n, v[1] / n, v[2] / n];
}

function dot3(a: Vector3, b: Vector3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function gcd2(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function gcd3(a: number, b: number, c: number): number {
  return gcd2(gcd2(a, b), c);
}

/**
 * Exact 3x3 symmetric covariance eigensolver (Jacobi rotations) returning
 * orthonormal principal axes ordered from largest variance (major) to smallest (minor).
 */
export function computePrincipalAxes(positions: readonly Vector3[]): [Vector3, Vector3, Vector3] | null {
  if (positions.length < 2) return null;
  let cx = 0, cy = 0, cz = 0;
  for (const p of positions) {
    cx += p[0]; cy += p[1]; cz += p[2];
  }
  cx /= positions.length; cy /= positions.length; cz /= positions.length;

  const a: [number, number, number][] = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (const p of positions) {
    const dx = p[0] - cx, dy = p[1] - cy, dz = p[2] - cz;
    a[0][0] += dx * dx; a[0][1] += dx * dy; a[0][2] += dx * dz;
    a[1][1] += dy * dy; a[1][2] += dy * dz; a[2][2] += dz * dz;
  }
  a[1][0] = a[0][1];
  a[2][0] = a[0][2];
  a[2][1] = a[1][2];

  const v: [number, number, number][] = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];

  for (let iter = 0; iter < 32; iter++) {
    let p = 0, q = 1, maxOff = Math.abs(a[0][1]);
    if (Math.abs(a[0][2]) > maxOff) { p = 0; q = 2; maxOff = Math.abs(a[0][2]); }
    if (Math.abs(a[1][2]) > maxOff) { p = 1; q = 2; maxOff = Math.abs(a[1][2]); }
    if (maxOff < 1e-12) break;
    const app = a[p][p], aqq = a[q][q], apq = a[p][q];
    const tau = (aqq - app) / (2 * apq);
    const t = tau >= 0 ? 1 / (tau + Math.hypot(1, tau)) : -1 / (-tau + Math.hypot(1, tau));
    const c = 1 / Math.hypot(1, t);
    const s = t * c;

    for (let r = 0; r < 3; r++) {
      if (r !== p && r !== q) {
        const arp = a[r][p], arq = a[r][q];
        a[r][p] = a[p][r] = c * arp - s * arq;
        a[r][q] = a[q][r] = s * arp + c * arq;
      }
    }
    a[p][p] = c * c * app - 2 * s * c * apq + s * s * aqq;
    a[q][q] = s * s * app + 2 * s * c * apq + c * c * aqq;
    a[p][q] = a[q][p] = 0;

    for (let r = 0; r < 3; r++) {
      const vrp = v[r][p], vrq = v[r][q];
      v[r][p] = c * vrp - s * vrq;
      v[r][q] = s * vrp + c * vrq;
    }
  }

  const pairs = [0, 1, 2]
    .map((col) => ({
      val: a[col][col],
      axis: unit3([v[0][col], v[1][col], v[2][col]]) ?? ([col === 0 ? 1 : 0, col === 1 ? 1 : 0, col === 2 ? 1 : 0] as Vector3),
    }))
    .sort((left, right) => right.val - left.val);

  if (pairs[0].val < 1e-10) return null;
  return [pairs[0].axis, pairs[1].axis, pairs[2].axis];
}

export function spatialDirectionPresets(structure?: Structure | null): SpatialDirectionPresetOption[] {
  const list: SpatialDirectionPresetOption[] = [
    { id: 'X', label: '笛卡尔 X (1, 0, 0)' },
    { id: 'Y', label: '笛卡尔 Y (0, 1, 0)' },
    { id: 'Z', label: '笛卡尔 Z (0, 0, 1)' },
  ];
  if (structure?.cell) {
    list.push(
      { id: 'cell-a', label: '晶胞 a [100]' },
      { id: 'cell-b', label: '晶胞 b [010]' },
      { id: 'cell-c', label: '晶胞 c [001]' },
    );
  }
  if ((structure?.atoms.length ?? 0) >= 2) {
    list.push(
      { id: 'principal-1', label: '分子第一主轴（最长）' },
      { id: 'principal-2', label: '分子第二主轴' },
      { id: 'principal-3', label: '分子第三主轴（法向）' },
    );
  }
  return list;
}

export function resolveSpatialDirectionPreset(
  id: SpatialDirectionPresetId,
  structure?: Structure | null,
): Vector3 | null {
  if (id === 'X') return [1, 0, 0];
  if (id === 'Y') return [0, 1, 0];
  if (id === 'Z') return [0, 0, 1];
  if (id === 'cell-a' && structure?.cell) return fingertipCrystalDirection(structure.cell, [1, 0, 0]);
  if (id === 'cell-b' && structure?.cell) return fingertipCrystalDirection(structure.cell, [0, 1, 0]);
  if (id === 'cell-c' && structure?.cell) return fingertipCrystalDirection(structure.cell, [0, 0, 1]);
  if (id.startsWith('principal-') && structure && structure.atoms.length >= 2) {
    const axes = computePrincipalAxes(structure.atoms.map((atom) => [atom.x, atom.y, atom.z] as Vector3));
    if (!axes) return null;
    const index = Number(id.slice('principal-'.length)) - 1;
    return axes[index] ?? null;
  }
  return null;
}

export function spatialPlanePresets(structure?: Structure | null): SpatialPlanePresetOption[] {
  const list: SpatialPlanePresetOption[] = [
    { id: 'XY', label: 'XY 坐标面（法向 Z）' },
    { id: 'XZ', label: 'XZ 坐标面（法向 Y）' },
    { id: 'YZ', label: 'YZ 坐标面（法向 X）' },
  ];
  if (structure?.cell) {
    list.push(
      { id: 'miller-001', label: '晶面 (001)' },
      { id: 'miller-010', label: '晶面 (010)' },
      { id: 'miller-100', label: '晶面 (100)' },
    );
  }
  if ((structure?.atoms.length ?? 0) >= 3) {
    list.push(
      { id: 'principal-3', label: '分子主平面（第三主轴法向）' },
      { id: 'principal-1', label: '垂直最长轴截面' },
    );
  }
  return list;
}

export function resolveSpatialPlanePreset(
  id: SpatialPlanePresetId,
  structure?: Structure | null,
): { normal: Vector3; miller?: [number, number, number] } | null {
  if (id === 'XY') return { normal: [0, 0, 1] };
  if (id === 'XZ') return { normal: [0, 1, 0] };
  if (id === 'YZ') return { normal: [1, 0, 0] };
  if (id === 'miller-100' && structure?.cell) {
    return { normal: fingertipLatticePlane(structure.cell, [1, 0, 0]).normal, miller: [1, 0, 0] };
  }
  if (id === 'miller-010' && structure?.cell) {
    return { normal: fingertipLatticePlane(structure.cell, [0, 1, 0]).normal, miller: [0, 1, 0] };
  }
  if (id === 'miller-001' && structure?.cell) {
    return { normal: fingertipLatticePlane(structure.cell, [0, 0, 1]).normal, miller: [0, 0, 1] };
  }
  if (id.startsWith('principal-') && structure && structure.atoms.length >= 3) {
    const axes = computePrincipalAxes(structure.atoms.map((atom) => [atom.x, atom.y, atom.z] as Vector3));
    if (!axes) return null;
    const index = Number(id.slice('principal-'.length)) - 1;
    return axes[index] ? { normal: axes[index] } : null;
  }
  return null;
}

/**
 * Infers the closest low-index rational Miller plane (hkl) to 3+ selected atoms
 * (or a precomputed normal) inside a periodic cell, returning exact angular deviation.
 */
export function inferClosestMillerPlane(
  cell: PeriodicCell,
  positionsOrNormal: readonly Vector3[] | Vector3,
  maxIndex = 4,
): InferredMillerPlane | null {
  let targetNormal: Vector3 | null = null;
  if (Array.isArray(positionsOrNormal) && typeof positionsOrNormal[0] === 'number') {
    targetNormal = unit3(positionsOrNormal as Vector3);
  } else {
    const positions = positionsOrNormal as readonly Vector3[];
    if (positions.length < 3) return null;
    try {
      targetNormal = unit3(fitFingertipPlane(positions).normal);
    } catch {
      return null;
    }
  }
  if (!targetNormal) return null;

  let best: (InferredMillerPlane & { complexity: number }) | null = null;
  const bound = Math.max(1, Math.min(6, Math.round(maxIndex)));

  for (let h = -bound; h <= bound; h++) {
    for (let k = -bound; k <= bound; k++) {
      for (let l = -bound; l <= bound; l++) {
        if (h === 0 && k === 0 && l === 0) continue;
        // Canonical sign: first non-zero index positive
        const first = h !== 0 ? h : k !== 0 ? k : l;
        if (first < 0) continue;
        if (gcd3(h, k, l) !== 1) continue;
        let plane: ReturnType<typeof fingertipLatticePlane>;
        try {
          plane = fingertipLatticePlane(cell, [h, k, l]);
        } catch {
          continue;
        }
        const cos = Math.min(1, Math.abs(dot3(targetNormal, plane.normal)));
        const deviationDeg = (Math.acos(cos) * 180) / Math.PI;
        const complexity = Math.abs(h) + Math.abs(k) + Math.abs(l);
        if (
          !best ||
          deviationDeg < best.deviationDeg - 1e-4 ||
          (Math.abs(deviationDeg - best.deviationDeg) <= 1e-4 && complexity < best.complexity)
        ) {
          const alignedNormal: Vector3 = dot3(targetNormal, plane.normal) < 0
            ? [-plane.normal[0], -plane.normal[1], -plane.normal[2]]
            : plane.normal;
          best = {
            miller: [h, k, l],
            normal: alignedNormal,
            deviationDeg,
            spacing: plane.spacing,
            complexity,
          };
        }
      }
    }
  }

  if (!best) return null;
  return {
    miller: best.miller,
    normal: best.normal,
    deviationDeg: best.deviationDeg,
    spacing: best.spacing,
  };
}

/**
 * Steps a plane's signed normal offset to the adjacent atomic layer along `normal`
 * (mirroring CUBE's ↓ 上一层 / ↑ 下一层 ergonomic stepping).
 */
export function stepPlaneOffsetToAtomicLayer(
  center: Vector3,
  normal: Vector3,
  currentOffset: number,
  positions: readonly Vector3[],
  stepDirection: -1 | 1,
  tolerance = 0.08,
): number | undefined {
  const n = unit3(normal);
  if (!n || !positions.length) return undefined;
  const projected = positions
    .map((p) => (p[0] - center[0]) * n[0] + (p[1] - center[1]) * n[1] + (p[2] - center[2]) * n[2])
    .sort((a, b) => a - b);

  // Cluster atomic layers within tolerance
  const layers: number[] = [];
  let sum = projected[0], count = 1;
  for (let i = 1; i < projected.length; i++) {
    if (projected[i] - sum / count <= tolerance) {
      sum += projected[i];
      count += 1;
    } else {
      layers.push(sum / count);
      sum = projected[i];
      count = 1;
    }
  }
  layers.push(sum / count);

  if (stepDirection > 0) {
    return layers.find((layer) => layer > currentOffset + tolerance * 0.5);
  }
  for (let i = layers.length - 1; i >= 0; i--) {
    if (layers[i] < currentOffset - tolerance * 0.5) return layers[i];
  }
  return undefined;
}
