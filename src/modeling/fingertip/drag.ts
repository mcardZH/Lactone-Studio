import { builderCoordinateValue, builderRotate } from '../../core/builder-geometry';
import { isPeriodic, minimumImage } from '../../core/periodic';
import type { Structure, Vector3 } from '../../core/types';
import type { FingertipDragInput, FingertipRequest, FingertipSettings, FingertipStep } from './contracts';
import {
  fingertipCentroid, fingertipImageMap, fingertipVector, latticeImagePosition, projectFingertipMotion, resolveFingertipAtoms,
  type FingertipAtomImage,
} from './geometry';

const { add, sub, scale, dot, cross } = fingertipVector;
const norm = (point: Vector3) => Math.hypot(...point);
const zero: Vector3 = [0, 0, 0];
const axes: Record<FingertipSettings['axis'], Vector3> = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };
const tolerance = 1e-9;
const degrees = (angle: number) => angle * 180 / Math.PI;
const wrapDegrees = (value: number) => (value % 360 + 540) % 360 - 180;
const clamp = (value: number, bound: number) => Math.max(-bound, Math.min(value, bound));

type ScreenOffset = { x: number; y: number };
type OrderedCoordinate = NonNullable<FingertipStep['coordinate']>;
interface InternalDrag {
  coordinate: OrderedCoordinate;
  indices: number[];
  initial: number;
  travel: number;
}
type DragMember = FingertipAtomImage & { base: Vector3 };

/** One pointer gesture. Coordinates on a step depend on the latest accepted
 * structure and the held image chart. Issued progress belongs to this gesture. */
export interface FingertipDragPath {
  readonly settings: FingertipSettings;
  readonly members: readonly FingertipAtomImage[];
  readonly atomIds: string[];
  readonly images: Vector3[] | undefined;
  readonly initialPoints: Vector3[];
  readonly initialCentroid: Vector3;
  readonly pointerOrigin: Vector3;
  readonly pivot: Vector3;
  readonly axis: Vector3;
  readonly worldRadius: Vector3;
  readonly internal: InternalDrag | undefined;
  virtualCentroid: Vector3;
  issuedAngle: number;
  pointerAngle: number;
  worldAngle: number;
}

function position(structure: Structure, index: number): Vector3 {
  const { x, y, z } = structure.atoms[index];
  return [x, y, z];
}

function coordinateImages(structure: Structure, ids: readonly string[], chosen?: Vector3[]): Vector3[] | undefined {
  if (chosen || !isPeriodic(structure)) return chosen;
  const indicesById = new Map(structure.atoms.map((atom, index) => [atom.id, index]));
  const indices = ids.map(id => {
    const index = indicesById.get(id);
    if (index === undefined) throw new Error('指尖内坐标引用的原子已不存在。');
    return index;
  });
  const images: Vector3[] = [[0, 0, 0]];
  for (let i = 1; i < indices.length; i++) {
    const a = indices[i - 1];
    const b = indices[i];
    const bond = structure.bonds?.find(edge => edge.a === a && edge.b === b || edge.b === a && edge.a === b);
    const step = bond?.image ? scale(bond.image, bond.a === a ? 1 : -1) : minimumImage(structure, a, b).image;
    images.push(add(images[i - 1], step));
  }
  return images;
}

function prepareInternal(structure: Structure, settings: FingertipSettings): InternalDrag | undefined {
  if (settings.follow !== 'internal') return;
  const coordinate = {
    type: settings.coordinate, atomIds: settings.coordinateIds,
    images: coordinateImages(structure, settings.coordinateIds, settings.coordinateImages), value: settings.target,
  };
  if (!Number.isFinite(coordinate.value)
    || coordinate.type === 'B' && coordinate.value <= 0
    || coordinate.type === 'A' && (coordinate.value < 0 || coordinate.value > 180)) {
    throw new Error('指尖内坐标目标超出距离或键角定义的范围。');
  }
  const initial = builderCoordinateValue(structure, coordinate.type, coordinate.atomIds, coordinate.images);
  const difference = coordinate.value - initial;
  return { coordinate, indices: coordinate.atomIds.map(id => structure.atoms.findIndex(atom => atom.id === id)),
    initial, travel: coordinate.type === 'D' ? wrapDegrees(difference) : difference };
}

function rotationPivot(
  structure: Structure, members: readonly FingertipAtomImage[], centroid: Vector3, frozen: ReadonlySet<string>,
): Vector3 {
  let pivot: Vector3 | undefined;
  let nearest = Infinity;
  for (const [index, atom] of structure.atoms.entries()) {
    if (atom.id && frozen.has(atom.id)) {
      const { delta, distance } = minimumImage(structure, centroid, index);
      if (distance >= nearest) continue;
      nearest = distance;
      pivot = add(centroid, delta);
    }
  }
  if (pivot || members.length !== 1) return pivot ?? centroid;
  const source = members[0];
  for (const bond of structure.bonds ?? []) {
    const neighbor = bond.a === source.index ? bond.b : bond.b === source.index ? bond.a : -1;
    if (neighbor < 0 || neighbor === source.index) continue;
    const image = bond.image ? scale(bond.image, bond.a === source.index ? 1 : -1) : minimumImage(structure, source.index, neighbor).image;
    const candidate = latticeImagePosition(structure, position(structure, neighbor), add(source.image, image));
    const distance = norm(sub(candidate, source.position));
    if (distance >= nearest) continue;
    nearest = distance;
    pivot = candidate;
  }
  return pivot ?? centroid;
}

export function createFingertipDrag(request: FingertipRequest, input: FingertipDragInput): FingertipDragPath {
  if (request.operation !== 'finger' || !request.finger) throw new Error('指尖操控设置已失效。');
  const settings = structuredClone(request.finger);
  const { structure } = request;
  const internal = prepareInternal(structure, settings);
  const frozen = new Set(request.frozenAtomIds);
  const memberIds = input.atomIds.filter(id => !frozen.has(id));
  const members = resolveFingertipAtoms(structure, memberIds, fingertipImageMap(input.atomIds, input.images));
  if (!internal && !members.length) throw new Error('指尖操控需要至少一个未冻结的原子。');
  const centroid = members.length ? fingertipCentroid(structure, members) : input.centroid;
  const axis = axes[settings.axis];
  const turning = !internal && settings.motion === 'turn';
  const pivot = turning ? rotationPivot(structure, members, centroid, frozen) : centroid;
  const initialPoints = members.map(member => member.position);
  let worldRadius = turning ? projectFingertipMotion(sub(centroid, pivot), 'plane', axis) : zero;
  if (turning && norm(worldRadius) < tolerance) {
    for (const point of initialPoints) {
      const radius = projectFingertipMotion(sub(point, pivot), 'plane', axis);
      if (norm(radius) > norm(worldRadius)) worldRadius = radius;
    }
  }
  return {
    settings, members, atomIds: members.map(member => member.atomId), images: isPeriodic(structure) ? members.map(member => member.image) : undefined,
    initialPoints, initialCentroid: centroid, pointerOrigin: [...input.centroid], pivot, axis, worldRadius, internal,
    virtualCentroid: centroid, issuedAngle: 0, pointerAngle: 0, worldAngle: 0,
  };
}

function makeStep(
  path: FingertipDragPath, members: DragMember[], sequence: number,
  axis: FingertipStep['axis'], increment: number, targets: Vector3[],
): FingertipStep {
  const cartesian = targets.map((target, index) => {
    const member = members[index];
    // Remove the same lattice translation that formed this selected image.
    // The native optimizer receives coordinates on its unchanged base chart.
    return add(member.base, sub(target, member.position));
  });
  return { sequence, atomIds: path.atomIds, images: path.images, axis, increment, targets: cartesian };
}

function translationStep(
  path: FingertipDragPath, members: DragMember[], structure: Structure, delta: Vector3, sequence: number,
): FingertipStep | null {
  const centroid = fingertipCentroid(structure, members);
  const spring = path.settings.follow === 'spring';
  const origin = spring ? path.virtualCentroid : centroid;
  const goal = add(path.initialCentroid, delta);
  let movement = sub(goal, origin);
  if (path.settings.guide !== 'free') movement = projectFingertipMotion(movement, path.settings.guide, path.axis);
  const distance = norm(movement);
  const step = Math.min(distance, path.settings.step);
  if (step <= tolerance) return null;
  const next = add(origin, scale(movement, step / distance));
  path.virtualCentroid = next;
  const displacement = sub(next, centroid);
  return makeStep(path, members, sequence, 'distance', step, members.map(member => add(member.position, displacement)));
}

function desiredAngle(path: FingertipDragPath, delta: Vector3, screen?: ScreenOffset): number {
  if (screen) return 0.5 * (screen.x - screen.y);
  const from = path.worldRadius;
  const to = add(from, projectFingertipMotion(delta, 'plane', path.axis));
  if (norm(from) < tolerance || norm(to) < tolerance) return path.worldAngle;
  const angle = degrees(Math.atan2(dot(cross(from, to), path.axis), dot(from, to)));
  path.worldAngle += wrapDegrees(angle - path.pointerAngle);
  path.pointerAngle = angle;
  return path.worldAngle;
}

function turnStep(
  path: FingertipDragPath, members: DragMember[], delta: Vector3, screen: ScreenOffset | undefined, sequence: number,
): FingertipStep | null {
  if (norm(path.worldRadius) < tolerance) return null;
  const change = clamp(desiredAngle(path, delta, screen) - path.issuedAngle, path.settings.angle);
  if (Math.abs(change) <= tolerance) return null;
  path.issuedAngle += change;
  const spring = path.settings.follow === 'spring';
  const angle = (spring ? path.issuedAngle : change) * Math.PI / 180;
  const points = spring ? path.initialPoints : members.map(member => member.position);
  const target = points.map(point => builderRotate(point, path.pivot, path.axis, angle));
  const step = makeStep(path, members, sequence, 'angle', change, target);
  return { ...step, pivot: path.pivot, rotationAxis: path.axis };
}

function internalStep(
  path: FingertipDragPath, members: DragMember[], structure: Structure, delta: Vector3, screen: ScreenOffset | undefined,
  sequence: number,
): FingertipStep | null {
  const { coordinate, initial, travel } = path.internal!;
  const fraction = Math.min(1, screen ? Math.hypot(screen.x, screen.y) / 100 : norm(delta));
  const target = initial + fraction * travel;
  const actual = builderCoordinateValue(structure, coordinate.type, coordinate.atomIds, coordinate.images);
  const diff = coordinate.type === 'D' ? wrapDegrees(target - actual) : target - actual;
  const change = clamp(diff, coordinate.type === 'B' ? path.settings.step : path.settings.angle);
  if (Math.abs(change) <= tolerance) return null;
  const step = makeStep(path, members, sequence, 'internal', change, members.map(member => member.position));
  return { ...step, coordinate: { ...coordinate, value: actual + change } };
}

/** Call after each acknowledged step using that acknowledgement's base-chart
 * structure and the latest cursor sample. A null result waits for new input. */
export function nextFingertipStep(
  path: FingertipDragPath, structure: Structure, target: Vector3, screen: ScreenOffset | undefined, sequence: number,
  coordinates?: readonly Vector3[],
): FingertipStep | null {
  if (!target.every(Number.isFinite) || screen && ![screen.x, screen.y].every(Number.isFinite)) {
    throw new Error('指尖操控目标需要有限的坐标。');
  }
  const members = path.members.map(member => {
    if (structure.atoms[member.index]?.id !== member.atomId) throw Error('指尖操控的原子顺序已变化。');
    const base = coordinates?.[member.index] ?? position(structure, member.index);
    return { ...member, base, position: latticeImagePosition(structure, base, member.image) };
  });
  const delta = sub(target, path.pointerOrigin);
  if (path.internal) {
    // The sealed image chain already encodes PBC. The shared coordinate
    // measurement only needs its own endpoints to read this accepted frame.
    const current = coordinates ? { ...structure, bonds: undefined, atoms: path.internal.indices.map(index => {
      const [x, y, z] = coordinates[index];
      return { ...structure.atoms[index], x, y, z };
    }) } : structure;
    return internalStep(path, members, current, delta, screen, sequence);
  }
  if (path.settings.motion === 'turn') return turnStep(path, members, delta, screen, sequence);
  return translationStep(path, members, structure, delta, sequence);
}
