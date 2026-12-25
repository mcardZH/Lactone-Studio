import {mobileAtomCount} from '../pes/optimizer-routing';
import { cellInverse, isPeriodic, minimumImage } from '../../core/periodic';
import type { Structure, Vector3 } from '../../core/types';
import type { FingertipCard, FingertipDeformationMode, FingertipGroup, FingertipLoad, FingertipPreset, FingertipSettings, FingertipWall } from './contracts';
import {
  FINGERTIP_DEFAULT_FINAL_RELAX_STEPS, FINGERTIP_DEFAULT_HYDROGEN_TREATMENT, FINGERTIP_DEFAULT_INTEGRATION_STEP_FS,
  FINGERTIP_DEFAULT_INTERACTIVE_BUDGET_MS, FINGERTIP_DEFAULT_OPTIMIZER_STEP_ANGSTROM,
} from './contracts';
import {
  fingertipCentroid, fingertipUnit, fingertipVector, projectFingertipMotion, resolveFingertipAtoms,
  type FingertipAtomImage, type FingertipImageMap,
} from './geometry';

const { add, cross, dot, scale, sub } = fingertipVector;
const AXES: [Vector3, Vector3, Vector3] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const length = (point: Vector3) => Math.hypot(...point);
const newId = (prefix: string) => `${prefix}-${crypto.randomUUID()}`;
const temperature = 300;
const duration = 4;
const intervalFs = 2;

export function fingertipDefaults(structure?: Structure, frozen?: readonly string[]) {
  const periodic = !!structure && isPeriodic(structure);
  const n = periodic ? mobileAtomCount(structure, frozen) : structure?.atoms.length ?? 0;
  const optimizer = n > 500 ? 'sqnm' : periodic ? 'bfgs' : n > 250 ? 'tric' : 'tric-rfo';
  return {optimizer, relax: n > 500 ? 6 : periodic || n > 250 ? 8 : 5, adaptiveBudget: true, automaticOptimizer: true} as const;
}

export function defaultFingertipSettings(structure?: Structure, frozen?: readonly string[]): FingertipSettings {
  return {
    follow: 'fixed', motion: 'move', guide: 'free', axis: 'x',
    step: 0.2, angle: 5,
    interactiveBudgetMs: FINGERTIP_DEFAULT_INTERACTIVE_BUDGET_MS, grip: [], stiffness: 4,
    ...fingertipDefaults(structure,frozen), convergencePreset: 'loose', maxOptimizerStep: FINGERTIP_DEFAULT_OPTIMIZER_STEP_ANGSTROM,
    finalRelax: FINGERTIP_DEFAULT_FINAL_RELAX_STEPS,
    coordinate: 'B', target: 1.54, coordinateIds: [], ccd: false,
  };
}

export interface FingertipPresetOptions {
  selectedAtomIds?: readonly string[];
  frozenAtomIds?: readonly string[];
  /** A supplied loading direction or, for flattening, an in-plane guide. */
  direction?: Vector3;
  /** Supplied wall normal or reference-plane normal, in Cartesian space. */
  normal?: Vector3;
  images?: FingertipImageMap;
}

function memberFields(structure: Structure, members: readonly FingertipAtomImage[]) {
  return {
    atoms: members.map(member => member.atomId),
    images: isPeriodic(structure) ? members.map(member => [...member.image] as Vector3) : undefined,
  };
}

function groupFromMembers(structure: Structure, members: readonly FingertipAtomImage[], name: string): FingertipGroup {
  return { id: newId('group'), name, ...memberFields(structure, members) };
}

export function createFingertipGroup(
  structure: Structure, atomIds: readonly string[], name = '拉伸组', images?: FingertipImageMap,
): FingertipGroup {
  return groupFromMembers(structure, resolveFingertipAtoms(structure, atomIds, images), name);
}

export function removeFingertipGroup(card: FingertipCard, groupId: string): FingertipCard {
  return { ...card, groups: card.groups.filter(group => group.id !== groupId), loads: card.loads.filter(load => load.group !== groupId) };
}

export function createFingertipLoad(group: string, direction: Vector3 = AXES[0]): FingertipLoad {
  return {
    id: newId('force'), group, direction: fingertipUnit(direction),
    kind: 'target', force: 120, target: 0.35, ramp: 1.5,
  };
}

function wallFromMembers(
  structure: Structure, members: readonly FingertipAtomImage[], shape: FingertipWall['shape'],
  direction: Vector3, center: Vector3, position: number, radius: number, travel: number,
): FingertipWall {
  return {
    id: newId('wall'), shape, direction, position, center, radius, travel, speed: travel / duration,
    force: 120, stiffness: 4, mode: 'speed', repeat: 'local',
    image: [0, 0, 0], miller: [0, 0, 1], ...memberFields(structure, members),
  };
}

function selection(structure: Structure, options: FingertipPresetOptions) {
  const ids = new Set(structure.atoms.flatMap(atom => atom.id ? [atom.id] : []));
  const frozen = [...new Set(options.frozenAtomIds)].filter(id => ids.has(id));
  const selected = [...new Set(options.selectedAtomIds)].filter(id => ids.has(id));
  const scope = selected.length ? selected : [...ids];
  const wanted = new Set(scope);
  const resolved = resolveFingertipAtoms(structure, [...new Set([...scope, ...frozen])], options.images);
  const frozenIds = new Set(frozen);
  const all = resolved.filter(member => wanted.has(member.atomId));
  return {
    all, movable: all.filter(member => !frozenIds.has(member.atomId)), frozen,
    anchors: resolved.filter(member => frozenIds.has(member.atomId)),
  };
}

function geometryCenter(members: readonly FingertipAtomImage[]): Vector3 {
  if (!members.length) return [0, 0, 0];
  const origin = members[0].position;
  const offsets = members.reduce((sum, member) => add(sum, sub(member.position, origin)), [0, 0, 0] as Vector3);
  return add(origin, scale(offsets, 1 / members.length));
}

/** Jacobi rotation for the symmetric Cartesian covariance of this scope. */
function principalAxes(members: readonly FingertipAtomImage[], center: Vector3) {
  const axes = AXES.map(axis => [...axis] as Vector3);
  const covariance: Vector3[] = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (const member of members) {
    const point = sub(member.position, center);
    for (const i of [0, 1, 2]) for (const j of [0, 1, 2]) covariance[i][j] += point[i] * point[j];
  }
  const trace = covariance[0][0] + covariance[1][1] + covariance[2][2];
  for (let step = 0; step < 24; step++) {
    let p = 0;
    let q = 1;
    for (const [i, j] of [[0, 2], [1, 2]]) {
      if (Math.abs(covariance[i][j]) > Math.abs(covariance[p][q])) [p, q] = [i, j];
    }
    const pq = covariance[p][q];
    if (Math.abs(pq) <= 1e-14 * trace) break;
    const pp = covariance[p][p];
    const qq = covariance[q][q];
    const angle = 0.5 * Math.atan2(2 * pq, qq - pp);
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    covariance[p][p] = c * c * pp - 2 * c * s * pq + s * s * qq;
    covariance[q][q] = s * s * pp + 2 * c * s * pq + c * c * qq;
    covariance[p][q] = covariance[q][p] = 0;
    const other = 3 - p - q;
    const ap = covariance[other][p];
    const aq = covariance[other][q];
    covariance[other][p] = covariance[p][other] = c * ap - s * aq;
    covariance[other][q] = covariance[q][other] = s * ap + c * aq;
    const originalP = axes[p];
    const originalQ = axes[q];
    axes[p] = add(scale(originalP, c), scale(originalQ, -s));
    axes[q] = add(scale(originalP, s), scale(originalQ, c));
  }
  return axes.map((axis, i) => {
    const leading = axis.reduce((best, value) => Math.abs(value) > Math.abs(best) ? value : best, 0);
    return { axis: leading < 0 ? scale(axis, -1) : axis, spread: covariance[i][i] };
  }).sort((a, b) => b.spread - a.spread);
}

/** The two furthest terminal sites of a connected open chain in the selection.
 * Prefer explicit heavy-atom connectivity, retaining H chains as a fallback. */
function chainEnds(structure: Structure, members: readonly FingertipAtomImage[]): [FingertipAtomImage, FingertipAtomImage] | undefined {
  const heavy = members.filter(member => structure.atoms[member.index].element !== 'H');
  const candidates = heavy.length >= 2 ? heavy : members;
  const graph = new Map(candidates.map(member => [member.index, new Set<number>()]));
  const byIndex = new Map(candidates.map(member => [member.index, member]));
  const periodic = isPeriodic(structure);
  for (const bond of structure.bonds ?? []) {
    const a = byIndex.get(bond.a);
    const b = byIndex.get(bond.b);
    if (bond.kind === 'coordination' || !a || !b || a === b) continue;
    if (periodic) {
      const shift = bond.image ?? minimumImage(structure, bond.a, bond.b).image;
      if (shift.some((image, axis) => b.image[axis] - a.image[axis] !== image)) continue;
    }
    graph.get(bond.a)!.add(bond.b);
    graph.get(bond.b)!.add(bond.a);
  }
  const visited = new Set<number>();
  const furthestEnd = (root: number) => {
    const queue = [root];
    const distance = new Map([[root, 0]]);
    let end = root;
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const index = queue[cursor];
      visited.add(index);
      if (graph.get(index)!.size === 1) end = index;
      for (const neighbor of graph.get(index)!) {
        if (distance.has(neighbor)) continue;
        distance.set(neighbor, distance.get(index)! + 1);
        queue.push(neighbor);
      }
    }
    return { end, distance: distance.get(end)! };
  };
  let longest = 0;
  let ends: [FingertipAtomImage, FingertipAtomImage] | undefined;
  for (const { index, periodicNetwork } of candidates) {
    if (periodicNetwork || visited.has(index) || graph.get(index)!.size !== 1) continue;
    const { end } = furthestEnd(index);
    const other = furthestEnd(end);
    if (other.distance <= longest) continue;
    longest = other.distance;
    ends = [byIndex.get(other.end)!, byIndex.get(end)!];
  }
  return ends;
}

function referenceDirections(
  structure: Structure, all: readonly FingertipAtomImage[], center: Vector3, anchors: readonly FingertipAtomImage[],
  options: FingertipPresetOptions, ends?: [FingertipAtomImage, FingertipAtomImage],
) {
  const [major, middle, minor] = principalAxes(all, center);
  const chain = ends && sub(ends[1].position, ends[0].position);
  const other = anchors.length && sub(center, geometryCenter(anchors));
  const line = options.direction ?? (chain && length(chain) > 1e-8 ? chain
    : major.spread > 0 ? major.axis : other && length(other) > 1e-8 ? other : AXES[0]);
  const nonperiodicAxes = structure.cell?.pbc.flatMap((periodic, index) => periodic ? [] : [index]) ?? [];
  const slab = isPeriodic(structure) && (nonperiodicAxes.length === 1 || middle.spread > 0 && minor.spread < 0.25 * middle.spread);
  const normal = options.normal ?? (slab && nonperiodicAxes.length === 1
    ? cellInverse(structure.cell!)[nonperiodicAxes[0]]
    : minor.axis);
  return { line: fingertipUnit(line), normal: fingertipUnit(normal), slab };
}

function projectedEnds(members: readonly FingertipAtomImage[], center: Vector3, axis: Vector3) {
  const projected = members.map(member => ({ member, value: dot(sub(member.position, center), axis) }));
  projected.sort((a, b) => a.value - b.value || a.member.index - b.member.index);
  const min = projected[0].value;
  const max = projected[projected.length - 1].value;
  const width = (max - min) * 0.2;
  if (max === min) {
    const split = Math.ceil(projected.length / 2);
    return { low: projected.slice(0, split).map(entry => entry.member), high: projected.slice(split).map(entry => entry.member), min, max, width };
  }
  return {
    low: projected.filter(entry => entry.value <= min + width).map(entry => entry.member),
    high: projected.filter(entry => entry.value >= max - width).map(entry => entry.member),
    min, max, width,
  };
}

function anchoredEnds(
  projected: ReturnType<typeof projectedEnds>, anchors: readonly FingertipAtomImage[], center: Vector3, axis: Vector3,
) {
  const values = anchors.map(member => dot(sub(member.position, center), axis));
  const tolerance = 1e-7 * Math.max(1, Math.abs(projected.min), Math.abs(projected.max));
  return {
    low: values.some(value => value <= projected.min + projected.width + tolerance),
    high: values.some(value => value >= projected.max - projected.width - tolerance),
  };
}

function buildPlaneWalls(
  structure: Structure, movable: readonly FingertipAtomImage[], anchors: readonly FingertipAtomImage[],
  center: Vector3, normal: Vector3, flatten: boolean,
): FingertipWall[] {
  const projected = projectedEnds(movable, center, normal);
  const span = projected.max - projected.min;
  const travel = Math.max(0.12, Math.min(0.35, span * 0.12));
  const gap = travel / 4;
  const [low, high] = [
    wallFromMembers(structure, movable, 'plane', normal, center, projected.min - gap, 1, travel),
    wallFromMembers(structure, movable, 'plane', scale(normal, -1), center, -projected.max - gap, 1, travel),
  ];
  const frozen = anchoredEnds(projected, anchors, center, normal);
  if (frozen.low !== frozen.high) return [frozen.low ? high : low];
  if (span < 1e-7) return flatten && movable.length > 1 ? [] : [high];
  return [low, high];
}

function buildRoundWall(
  structure: Structure, movable: readonly FingertipAtomImage[], shape: 'sphere' | 'cylinder', direction: Vector3,
): FingertipWall {
  let center = fingertipCentroid(structure, movable);
  let radius = 0;
  for (const member of movable) {
    const delta = sub(member.position, center);
    radius = Math.max(radius, length(shape === 'sphere' ? delta : projectFingertipMotion(delta, 'plane', direction)));
  }
  if (radius < 1e-8) {
    const perpendicular = AXES.find(axis => Math.abs(dot(axis, direction)) < 0.8)!;
    center = add(center, scale(shape === 'sphere' ? direction : fingertipUnit(cross(direction, perpendicular)), 0.35));
    radius = 0.35;
  }
  const travel = Math.max(0.12, Math.min(0.35, radius * 0.15));
  return wallFromMembers(structure, movable, shape, direction, center, 0, radius + travel / 4, travel);
}

/** Manual wall defaults are in the current selected Cartesian image frame. */
export function createFingertipWall(
  structure: Structure, shape: FingertipWall['shape'] = 'plane', options: FingertipPresetOptions = {},
): FingertipWall {
  const { all, movable, anchors } = selection(structure, options);
  const center = geometryCenter(all);
  const direction = referenceDirections(structure, all, center, anchors, options).line;
  if (!movable.length) return wallFromMembers(structure, all, shape, direction, center, 0, 1, 0.12);
  if (shape !== 'plane') return buildRoundWall(structure, movable, shape, direction);
  return buildPlaneWalls(structure, movable, anchors, center, direction, false)[0];
}

/** Prepare an editable, bounded first load from the live model. Membership and
 * images are resolved together and remain fixed when consumed by the run. */
export function createFingertipPreset(
  preset: FingertipPreset, structure: Structure, options: FingertipPresetOptions = {}, existingId?: string,
): FingertipCard {
  const { all, movable, frozen, anchors } = selection(structure, options);
  const card: FingertipCard = {
    id: existingId ?? newId('card'), preset, frozen, groups: [], loads: [], walls: [],
    ...fingertipDefaults(structure, frozen),
    temperature, duration, integrationStepFs: FINGERTIP_DEFAULT_INTEGRATION_STEP_FS, intervalFs,
    hydrogenTreatment: FINGERTIP_DEFAULT_HYDROGEN_TREATMENT,
  };
  if (!movable.length) return card;
  const center = geometryCenter(all);
  const ends = preset === 'extend' ? chainEnds(structure, all) : undefined;
  const directions = referenceDirections(structure, all, center, anchors, options, ends);
  if (preset === 'compact') {
    card.walls.push(buildRoundWall(structure, movable, 'sphere', directions.line));
    return card;
  }
  if (preset === 'compress') {
    const normal = !options.direction && (options.normal || directions.slab) ? directions.normal : directions.line;
    card.walls = buildPlaneWalls(structure, movable, anchors, center, normal, false);
    return card;
  }
  let axis = directions.line;
  if (preset === 'flatten') {
    let inPlane = projectFingertipMotion(axis, 'plane', directions.normal);
    if (length(inPlane) < 1e-8) {
      const helper = AXES.find(candidate => Math.abs(dot(candidate, directions.normal)) < 0.8)!;
      inPlane = cross(directions.normal, helper);
    }
    axis = fingertipUnit(inPlane);
    card.walls = buildPlaneWalls(structure, movable, anchors, center, directions.normal, true);
  }
  const projected = projectedEnds(movable, center, axis);
  const fixed = anchoredEnds(projected, anchors, center, axis);
  if (ends && dot(sub(ends[1].position, ends[0].position), axis) < 0) ends.reverse();
  const group = (members: FingertipAtomImage[], direction: Vector3) => {
    if (!members.length) return;
    const entry = groupFromMembers(structure, members, `拉伸组 ${card.groups.length + 1}`);
    const load = createFingertipLoad(entry.id, direction);
    // Total per end group in pN; calibrated on a frozen-end chain at 300 K.
    if (preset === 'pull' || preset === 'extend') load.force = 480;
    load.target = Math.max(0.12, Math.min(0.35, (projected.max - projected.min) * 0.12));
    card.groups.push(entry);
    card.loads.push(load);
  };
  const fixedIds = new Set(frozen);
  const chainMovable = ends?.filter(member => !fixedIds.has(member.atomId));
  if (ends && chainMovable?.length) {
    for (const member of chainMovable) group([member], member === ends[0] ? scale(axis, -1) : axis);
  } else if (movable.length === 1) {
    group(movable, fixed.high && !fixed.low ? scale(axis, -1) : axis);
  } else {
    if (!fixed.low || fixed.high) group(projected.low, scale(axis, -1));
    if (!fixed.high || fixed.low) group(projected.high, axis);
  }
  return card;
}

export function createEmptyFingertipCard(mode: FingertipDeformationMode = 'md', structure?:Structure, frozen?:readonly string[]): FingertipCard {
  return {
    id: newId('card'), preset: 'pull', mode, loadingSchedule: 'staged-v1', thermostat: 'v-rescale',
    groups: [], loads: [], walls: [], springs: [], restraints: [], frozen: [],
    ...fingertipDefaults(structure, frozen),
    temperature, duration, integrationStepFs: FINGERTIP_DEFAULT_INTEGRATION_STEP_FS, intervalFs,
    hydrogenTreatment: FINGERTIP_DEFAULT_HYDROGEN_TREATMENT,
  };
}
