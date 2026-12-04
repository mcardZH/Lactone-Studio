import { molecularMass } from '../../core/molecular-mass';
import { cellInverse, cross3, dot3, fractionalToCartesian, isPeriodic, minimumImage } from '../../core/periodic';
import type { PeriodicCell, Structure, Vector3 } from '../../core/types';

export const fingertipVector = {
  add: (a: Vector3, b: Vector3): Vector3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]],
  sub: (a: Vector3, b: Vector3): Vector3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
  scale: (a: Vector3, value: number): Vector3 => [a[0] * value, a[1] * value, a[2] * value],
  dot: dot3,
  cross: cross3,
};
const { add, dot, scale, sub } = fingertipVector;
const zero = (): Vector3 => [0, 0, 0];

export interface FingertipAtomImage {
  atomId: string;
  index: number;
  position: Vector3;
  image: Vector3;
  /** Image inference met a winding selected graph and retained its reference cell. */
  periodicNetwork: boolean;
}

export type FingertipImageMap = Readonly<Record<string, Vector3>>;

export function fingertipImageMap(atomIds: readonly string[], images?: readonly Vector3[]): FingertipImageMap | undefined {
  if (images === undefined) return;
  if (images.length !== atomIds.length) throw new Error('指尖建模需要逐原子的晶胞镜像。');
  return Object.fromEntries(atomIds.map((id, index) => [id, images[index]]));
}

function checkImage(cell: PeriodicCell | undefined, image: Vector3) {
  if (!Array.isArray(image) || image.length !== 3
    || image.some((value, axis) => !Number.isSafeInteger(value) || value !== 0 && !cell?.pbc[axis])) {
    throw new Error('指尖建模需要当前周期方向上的整数晶胞镜像。');
  }
}

/** Image translations are Cartesian displacements and exclude the cell origin. */
export function latticeImagePosition(structure: Pick<Structure, 'cell'>, position: Vector3, image: Vector3): Vector3 {
  checkImage(structure.cell, image);
  const point = image.some(Boolean)
    ? add(position, fractionalToCartesian(structure.cell!, image, false))
    : [...position] as Vector3;
  if (!point.every(Number.isFinite)) throw new Error('指尖建模需要有限的原子坐标和墙坐标。');
  return point;
}

type Edge = { index: number; image: Vector3 };

function periodicAdjacency(structure: Structure): Edge[][] {
  const graph = structure.atoms.map((): Edge[] => []);
  for (const bond of structure.bonds ?? []) {
    if (!graph[bond.a] || !graph[bond.b]) throw new Error('指尖建模的连接图引用了缺失原子。');
    const image = bond.image ?? minimumImage(structure, bond.a, bond.b).image;
    checkImage(structure.cell, image);
    graph[bond.a].push({ index: bond.b, image });
    graph[bond.b].push({ index: bond.a, image: scale(image, -1) });
  }
  return graph;
}

function walkImages(graph: Edge[][], root: number, scope?: ReadonlySet<number>) {
  const images = new Map<number, Vector3>([[root, zero()]]);
  const queue = [root];
  let winds = false;
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const index = queue[cursor];
    for (const edge of graph[index]) {
      if (scope && !scope.has(edge.index)) continue;
      const next = add(images.get(index)!, edge.image);
      if (!next.every(Number.isSafeInteger)) throw new Error('指尖建模的晶胞镜像超出精确整数范围。');
      const previous = images.get(edge.index);
      if (previous) {
        if (next.some((value, axis) => value !== previous[axis])) winds = true;
      } else {
        images.set(edge.index, next);
        queue.push(edge.index);
      }
    }
  }
  return { images, winds };
}

/** Resolve one image per stable atom. Explicit references are authoritative.
 * Infer omitted images along real bonds for a finite component, including paths
 * through unselected atoms. A winding graph can use a finite selected cut or
 * the chosen reference cell when its selected edges still wind. */
export function resolveFingertipAtoms(structure: Structure, atomIds?: readonly string[], images?: FingertipImageMap): FingertipAtomImage[] {
  const byId = new Map(structure.atoms.map((atom, index) => [atom.id, index]));
  if (byId.has(undefined) || byId.has('') || byId.size !== structure.atoms.length) {
    throw new Error('指尖建模需要唯一的稳定原子身份。');
  }
  const ids = atomIds ?? structure.atoms.map(atom => atom.id!);
  const uniqueIds = [...new Set(ids)];
  const members = new Map(uniqueIds.map(atomId => {
    const index = byId.get(atomId);
    if (index === undefined) throw new Error(`指尖建模原子 ${atomId} 已不存在。`);
    const explicit = images && Object.hasOwn(images, atomId) ? images[atomId] : undefined;
    if (explicit !== undefined) checkImage(structure.cell, explicit);
    return [index, { atomId, explicit }] as const;
  }));
  const assigned = new Map<number, { image: Vector3; periodicNetwork: boolean }>();
  if (isPeriodic(structure) && [...members.values()].some(member => !member.explicit)) {
    const graph = periodicAdjacency(structure);
    const remaining = new Set(members.keys());
    const chooseImages = (local: Map<number, Vector3>, winds: boolean) => {
      const selected = [...local.keys()].filter(index => members.has(index));
      const anchor = selected.find(index => members.get(index)!.explicit !== undefined) ?? selected[0];
      const anchorImage = members.get(anchor)!.explicit ?? zero();
      const shift = winds ? anchorImage : sub(anchorImage, local.get(anchor)!);
      for (const index of selected) {
        const image = members.get(index)!.explicit ?? (winds ? shift : add(local.get(index)!, shift));
        assigned.set(index, { image, periodicNetwork: winds });
        remaining.delete(index);
      }
    };
    while (remaining.size) {
      const root = remaining.values().next().value!;
      const component = walkImages(graph, root);
      if (!component.winds) {
        chooseImages(component.images, false);
        continue;
      }
      for (const index of component.images.keys()) {
        if (!remaining.has(index)) continue;
        const local = walkImages(graph, index, remaining);
        chooseImages(local.images, local.winds);
      }
    }
  }
  return [...members.entries()].map(([index, { atomId, explicit }]) => {
    const resolved = assigned.get(index);
    const image = [...(explicit ?? resolved?.image ?? zero())] as Vector3;
    const { x, y, z } = structure.atoms[index];
    const position = latticeImagePosition(structure, [x, y, z], image);
    return { atomId, index, image, position, periodicNetwork: resolved?.periodicNetwork ?? false };
  });
}

/** Centre of mass in the resolved image frame; used only for these members. */
export function fingertipCentroid(structure: Structure, members: readonly FingertipAtomImage[]): Vector3 {
  if (!members.length) throw new Error('请至少选择一个原子。');
  const origin = members[0].position;
  let weighted = zero();
  let total = 0;
  for (const member of members) {
    const atom = structure.atoms[member.index];
    if (atom?.id !== member.atomId) throw new Error('指尖建模质心的原子身份与当前构型不一致。');
    const { value: mass } = molecularMass([atom]);
    if (mass === null) throw new Error(`元素 ${atom.element} 缺少明确的原子质量。`);
    weighted = add(weighted, scale(sub(member.position, origin), mass));
    total += mass;
  }
  return add(origin, scale(weighted, 1 / total));
}

export function fingertipUnit(direction: Vector3): Vector3 {
  const largest = Math.max(...direction.map(Math.abs));
  if (!Number.isFinite(largest) || largest === 0) throw new Error('指尖建模需要有限且非零的方向。');
  const scaled = direction.map(value => value / largest) as Vector3;
  return scale(scaled, 1 / Math.hypot(...scaled));
}

/** direction is the axis, or the normal of the plane. */
export function projectFingertipMotion(delta: Vector3, guide: 'axis' | 'plane', direction: Vector3): Vector3 {
  const unit = fingertipUnit(direction);
  const axial = scale(unit, dot(delta, unit));
  return guide === 'axis' ? axial : sub(delta, axial);
}

function gcd(a: number, b: number): number {
  while (b !== 0) [a, b] = [b, a % b];
  return Math.abs(a);
}

/** A repeated wall is translated by the active lattice vectors. The integer
 * projection subgroup, which can be purely tangential, fixes the spacing. */
export function fingertipLatticePlane(cell: PeriodicCell, miller: Vector3, inward?: Vector3) {
  if (miller.length !== 3 || !miller.every(Number.isSafeInteger) || !miller.some(Boolean)) {
    throw new Error('周期平面墙需要非零整数米勒指数。');
  }
  const dual = cellInverse(cell);
  const reciprocal = dual.reduce((sum, row, axis) => add(sum, scale(row, miller[axis])), zero());
  let normal = fingertipUnit(reciprocal);
  if (inward) {
    const alignment = dot(normal, fingertipUnit(inward));
    if (Math.abs(alignment) < 1 - 1e-8) throw new Error('周期平面墙的朝向需与米勒面法向相容。');
    if (alignment < 0) normal = scale(normal, -1);
  }
  const period = miller.reduce((value, component, axis) => cell.pbc[axis] ? gcd(value, component) : value, 0);
  return { normal, spacing: period ? period / Math.hypot(...reciprocal) : undefined };
}

export function fingertipPlaneDistance(point: Vector3, anchor: Vector3, inward: Vector3, position: number, spacing?: number): number {
  const distance = dot(sub(point, anchor), fingertipUnit(inward)) - position;
  if (spacing === undefined) return distance;
  if (!Number.isFinite(spacing) || spacing <= 0) throw new Error('周期墙间距必须为有限正值。');
  return distance - spacing * Math.floor(distance / spacing + 0.5);
}


/** [uvw] follows the direct lattice. Plane normals use the reciprocal basis. */
export function fingertipCrystalDirection(cell: PeriodicCell, indices: Vector3): Vector3 {
  return fingertipUnit(fractionalToCartesian(cell, indices, false));
}

interface BoundaryPose { center: Vector3; direction?: Vector3 }

/** Place the current wall or sphere in the reference object's display pose.
 * Callers apply this rigid map to the entire rendered scene. */
export function fingertipBoundaryAlignment(current: BoundaryPose, reference: BoundaryPose) {
  let rotation: [Vector3, Vector3, Vector3] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  if (current.direction && reference.direction) {
    const from = fingertipUnit(current.direction), to = fingertipUnit(reference.direction);
    const cosine = Math.max(-1, Math.min(1, dot(from, to)));
    const perpendicular = cross3(from, to), sine = Math.hypot(...perpendicular);
    if (sine > 1e-12 || cosine < 0) {
      const axis = sine > 1e-12 ? scale(perpendicular, 1 / sine) :
        fingertipUnit(cross3(from, Math.abs(from[2]) < .8 ? [0, 0, 1] : [0, 1, 0]));
      const columns = rotation.map(v => add(add(scale(v, cosine), scale(cross3(axis, v), sine)),
        scale(axis, (1 - cosine) * dot(axis, v))));
      rotation = rotation.map((_, index) => columns.map(column => column[index]) as Vector3) as typeof rotation;
    }
  }
  return { rotation, translation: sub(reference.center, rotation.map(row => dot(row, current.center)) as Vector3) };
}

/** Intersect the real displayed primary cell with the visible copies of a
 * repeated wall. A dense family is sampled for drawing only. */
export function fingertipPlaneCellSections(cell: PeriodicCell, center: Vector3, direction: Vector3, spacing: number) {
  if (!Number.isFinite(spacing) || spacing <= 0) return [];
  const normal = fingertipUnit(direction);
  const corners = Array.from({ length: 8 }, (_, key) =>
    fractionalToCartesian(cell, [key & 1, (key >> 1) & 1, (key >> 2) & 1]));
  const distances = corners.map(point => dot(normal, sub(point, center)));
  const tolerance = 1e-8;
  const first = Math.ceil((Math.min(...distances) - tolerance) / spacing) || 0;
  const last = Math.floor((Math.max(...distances) + tolerance) / spacing);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first > last) return [];
  const stride = Math.max(1, Math.ceil((last - first + 1) / 96));
  const tangent = fingertipUnit(cross3(normal, Math.abs(normal[2]) < .8 ? [0, 0, 1] : [0, 1, 0]));
  const other = cross3(normal, tangent);
  const offsets: number[] = [];
  for (let i = first; i <= last; i += stride) offsets.push(i);
  if (!offsets.includes(0) && first < 0 && last > 0) offsets.push(0);
  return offsets.flatMap(index => {
    const offset = index * spacing, points: Vector3[] = [];
    const include = (point: Vector3) => {
      if (!points.some(previous => Math.hypot(...sub(previous, point)) <= tolerance)) points.push(point);
    };
    for (let key = 0; key < 8; key++) {
      const a = distances[key] - offset;
      if (Math.abs(a) <= tolerance) include(corners[key]);
      for (const bit of [1, 2, 4]) {
        if (key & bit) continue;
        const next = key | bit, b = distances[next] - offset;
        if (a < -tolerance && b > tolerance || a > tolerance && b < -tolerance) {
          include(add(corners[key], scale(sub(corners[next], corners[key]), a / (a - b))));
        }
      }
    }
    if (points.length < 3) return [];
    const pivot = scale(points.reduce(add, zero()), 1 / points.length);
    const angle = (p: Vector3) => { const relative = sub(p, pivot); return Math.atan2(dot(relative, other), dot(relative, tangent)); };
    return [{ index, points: points.sort((a, b) => angle(a) - angle(b)) }];
  });
}

const finiteVector = (point: Vector3) => Array.isArray(point) && point.length === 3 && point.every(Number.isFinite);
function orient(axis: Vector3, reference?: Vector3): Vector3 {
  const dominant = axis.reduce((best, value, i) => Math.abs(value) > Math.abs(axis[best]) ? i : best, 0);
  const sign = reference && dot(reference, axis) || axis[dominant];
  return sign < 0 ? scale(axis, -1) : axis;
}

type Matrix3 = [Vector3, Vector3, Vector3];

/** Orthogonal least squares using the eigensystem of a centered, scaled
 * covariance matrix. Scaling avoids selecting a direction by coordinate units. */
function principalAxes(points: readonly Vector3[]) {
  if (!points.every(finiteVector)) throw new Error('拟合点须为有限坐标。');
  const origin = points[0];
  const center = add(origin, scale(points.reduce((sum, point) => add(sum, sub(point, origin)), [0,0,0] as Vector3), 1 / points.length));
  const deltas = points.map(point => sub(point, center));
  let extent = 0;
  for (const point of deltas) extent = Math.max(extent, ...point.map(Math.abs));
  if (!(extent > 0 && Number.isFinite(extent))) throw new Error('拟合点须有可区分的位置。');
  const covariance: Matrix3 = [[0,0,0], [0,0,0], [0,0,0]];
  const eigenvectors: Matrix3 = [[1,0,0], [0,1,0], [0,0,1]];
  for (const delta of deltas) {
    const point = delta.map(value => value / extent);
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) covariance[i][j] += point[i] * point[j] / points.length;
  }
  const accuracy = 32 * Number.EPSILON * (covariance[0][0] + covariance[1][1] + covariance[2][2]);
  for (let iteration = 0; iteration < 40; iteration++) {
    let p = 0, q = 1;
    for (const [i,j] of [[0,2], [1,2]]) {
      if (Math.abs(covariance[i][j]) > Math.abs(covariance[p][q])) [p,q] = [i,j];
    }
    const pp = covariance[p][p], qq = covariance[q][q], pq = covariance[p][q];
    if (Math.abs(pq) <= accuracy) break;
    const angle = .5 * Math.atan2(2 * pq, qq - pp);
    const c = Math.cos(angle), s = Math.sin(angle);
    for (let k = 0; k < 3; k++) {
      if (k !== p && k !== q) {
        const kp = covariance[k][p], kq = covariance[k][q];
        covariance[k][p] = covariance[p][k] = c * kp - s * kq;
        covariance[k][q] = covariance[q][k] = s * kp + c * kq;
      }
      const vp = eigenvectors[k][p], vq = eigenvectors[k][q];
      eigenvectors[k][p] = c * vp - s * vq;
      eigenvectors[k][q] = s * vp + c * vq;
    }
    covariance[p][p] = c*c*pp - 2*c*s*pq + s*s*qq;
    covariance[q][q] = s*s*pp + 2*c*s*pq + c*c*qq;
    covariance[p][q] = covariance[q][p] = 0;
  }
  const directions = [0,1,2].map(i => ({
    spread: covariance[i][i],
    axis: eigenvectors.map(row => row[i]) as Vector3,
  })).sort((a,b) => b.spread - a.spread);
  return {center, deltas, directions, accuracy};
}

export function fitFingertipPlane(points: readonly Vector3[], preferredNormal?: Vector3) {
  if (points.length < 3) throw new Error('拟合平面需要至少三个非共线点。');
  const {center, directions: [, middle, least], accuracy} = principalAxes(points);
  if (middle.spread <= accuracy || middle.spread - least.spread <= accuracy) throw new Error('所选点无法确定唯一的拟合平面。');
  return {center, normal: orient(least.axis, preferredNormal)};
}

function fitGridLine(points: readonly Vector3[]): [Vector3, Vector3] {
  if (points.length < 2) throw new Error('拟合直线需要至少两个不同点。');
  const {center, deltas, directions: [primary, secondary], accuracy} = principalAxes(points);
  if (primary.spread - secondary.spread <= accuracy) throw new Error('所选点无法确定唯一的拟合直线。');
  const axis = orient(primary.axis, sub(points.at(-1)!, points[0]));
  let low = Infinity, high = -Infinity;
  for (const delta of deltas) {
    const position = dot(delta, axis);
    low = Math.min(low, position);
    high = Math.max(high, position);
  }
  return [add(center, scale(axis, low)), add(center, scale(axis, high))];
}

export function fitFingertipDirection(points: readonly Vector3[]): Vector3 {
  if (points.length === 2) return fingertipUnit(sub(points[1], points[0]));
  const [start, end] = fitGridLine(points);
  return fingertipUnit(sub(end, start));
}
