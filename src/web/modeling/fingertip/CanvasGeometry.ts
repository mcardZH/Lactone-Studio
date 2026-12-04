import type { Structure, Vector3 } from '../../../core/types';
import type { PickResult, ScreenPoint } from '../../../modeling/contracts';
import { fingertipCentroid, fingertipImageMap, fingertipUnit, resolveFingertipAtoms } from '../../../modeling/fingertip/geometry';
import { getOpusPlotAccent } from '../../opus-review-edition';
import { add, cross, dot, planeDelta, rotateVector, scale, type DragPlane } from '../render/geometry';

export interface CanvasMembers {
  atomIds: readonly string[];
  images?: readonly Vector3[];
  referenceImage?: { atomId: string; image: Vector3 };
}
export interface FingertipDragStart {
  atomIds: string[];
  images: Vector3[];
  centroid: Vector3;
  target: Vector3;
}
export type CanvasObjectRef = { kind: 'group' | 'arrow' | 'wall' | 'spring' | 'measurement'; id: string };
export interface CanvasGroup extends CanvasMembers {
  id: string;
  label: string;
  color?: string;
  centroid?: Vector3;
}
export interface CanvasArrow {
  id: string;
  groupId: string;
  direction: Vector3;
  label: string;
  color?: string;
  centroid?: Vector3;
  travelAngstrom?: number;
}
export interface CanvasWall {
  id: string;
  shape: 'plane' | 'sphere' | 'cylinder';
  center: Vector3;
  direction: Vector3;
  radiusAngstrom?: number;
  halfLengthAngstrom?: number;
  directionEditable?: boolean;
  snapToAtoms?: boolean;
  label: string;
  color?: string;
  spacingAngstrom?: number;
  targetCenter?: Vector3;
  targetRadiusAngstrom?: number;
  scene?: 'frame' | 'next';
  observedLabel?: string;
}
export interface CanvasSpring extends CanvasMembers {
  id: string;
  label: string;
  mode?: 'per-atom' | 'centroid';
  anchor?: Vector3;
  centroid?: Vector3;
  color?: string;
  scene?: 'frame' | 'next';
  observedLabel?: string;
}
export interface CanvasMeasurement extends CanvasMembers {
  id: string;
  type: 'B' | 'A' | 'D';
  label?: string;
  color?: string;
}
export type CanvasWallEdit = Partial<Pick<CanvasWall, 'center' | 'direction' | 'radiusAngstrom'>>;
export type CanvasArrowEdit = { direction?: Vector3; travelAngstrom?: number; visualLengthAngstrom?: number };

export interface CanvasObjectPreview {
  ref: CanvasObjectRef;
  value: CanvasWallEdit & CanvasArrowEdit & { anchor?: Vector3; snapPoint?: Vector3 };
}

export function createFingertipObjectPreview() {
  let current: CanvasObjectPreview | undefined;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set(next: CanvasObjectPreview | undefined) {
      if (current === next) return;
      current = next;
      for (const listener of listeners) listener();
    },
  };
}

export type FingertipObjectPreviewStore = ReturnType<typeof createFingertipObjectPreview>;

export interface FingertipCanvasOptions {
  /** Identifies the mode/card owner within the current model. */
  ownerKey?: string;
  dragEnabled: boolean;
  objectsEditable?: boolean;
  objectEditKey?: string;
  gripAtomIds?: readonly string[];
  gripImages?: readonly Vector3[];
  frozenAtomIds?: readonly string[];
  dragCentroid?: Vector3;
  groups?: readonly CanvasGroup[];
  arrows?: readonly CanvasArrow[];
  walls?: readonly CanvasWall[];
  springs?: readonly CanvasSpring[];
  measurements?: readonly CanvasMeasurement[];
  selectedObject?: CanvasObjectRef;
  motionPreview?: boolean;
  /** Array identity of the actual scene this frame overlay describes. */
  observedAtoms?: Structure['atoms'];
  previewSerial?: number;
  onSelectObject?(ref: CanvasObjectRef): void;
  onObjectPreview?(draft: CanvasObjectPreview | undefined): void;
  onDeleteObject?(ref: CanvasObjectRef): void;
  onUpdateArrow?(id: string, change: { direction?: Vector3; travelAngstrom?: number }): void;
  onUpdateArrowDirection?(id: string, direction: Vector3): void;
  onUpdateArrowTravel?(id: string, distanceAngstrom: number): void;
  onUpdateWall?(id: string, change: CanvasWallEdit): void;
  onUpdateSpring?(id: string, anchor: Vector3): void;
  onDragBegin?(input: FingertipDragStart): string | null;
  canRegrabDisplayed?(): boolean;
  onDragTarget?(token: string, target: Vector3, pointerDelta: ScreenPoint): void;
  onDragEnd?(token: string, reason: 'release' | 'cancel'): void;
  isDragCurrent?(token: string): boolean;
}

/** Data-only observed objects. Interaction and preview commands belong to the owner viewport. */
export type FingertipReadonlyProjection = Pick<FingertipCanvasOptions, 'groups' | 'arrows' | 'walls' | 'springs' | 'measurements'>;

const objectPalette = ['#087d78', '#7646a2', '#ad4924', '#a52d69', '#567823', '#3569b6', '#795814', '#9c3852', '#087199', '#6240bd', '#39734c', '#8c5529'];

/** Shared by the canvas, parameters and response plots. Frame ordering,
 * neighboring objects and playback do not enter the color key. */
export function fingertipObjectColor(id: string, color?: string): string {
  if (color) return color;
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
  const stable = hash >>> 0, base = objectPalette[stable % objectPalette.length];
  return '#' + [1, 3, 5].map((index, channel) => {
    const primary = Number.parseInt(base.slice(index, index + 2), 16);
    const variation = ((stable >>> (8 * (channel + 1))) & 31) - 15;
    return Math.max(0, Math.min(255, primary + variation)).toString(16).padStart(2, '0');
  }).join('');
}


export function fingertipNextObjectColor(objects: readonly { id: string; color?: string }[]): string {
  if (!objects.length) {
    try {
      const accent = getOpusPlotAccent();
      if (/^#[\da-f]{6}$/i.test(accent)) return accent;
    } catch {}
    return objectPalette[0];
  }
  const rgb = (hex: string) => [1,3,5].map(index => Number.parseInt(hex.slice(index,index+2), 16));
  const used = objects.map(object => rgb(fingertipObjectColor(object.id, object.color))).filter(color => color.every(Number.isFinite));
  const distance = (candidate: string) => {
    const color = rgb(candidate);
    return Math.min(...used.map(other => color.reduce((sum, value, i) => sum + (value - other[i]) ** 2, 0)));
  };
  return objectPalette.reduce((best, color) => distance(color) > distance(best) ? color : best);
}

export function canvasResolveMembers(structure: Structure, members: CanvasMembers) {
  if (!members.atomIds.length) return;
  const images = fingertipImageMap(members.atomIds, members.images) ??
    (members.referenceImage ? { [members.referenceImage.atomId]: members.referenceImage.image } : undefined);
  const resolved = resolveFingertipAtoms(structure, members.atomIds, images);
  return { centroid: fingertipCentroid(structure, resolved), atomIds: resolved.map(row => row.atomId),
    images: resolved.map(row => row.image), positions: resolved.map(row => row.position), indices: resolved.map(row => row.index) };
}

export function canvasDragMembers(options: FingertipCanvasOptions, selection: readonly string[], hit: PickResult, frozenIds: readonly string[]): CanvasMembers {
  const grip = options.gripAtomIds;
  const selected = grip?.length ? grip : selection.length ? selection : hit.kind === 'atom' ? [hit.atomId] : [];
  const images = grip?.length ? options.gripImages : undefined;
  if (images && images.length !== grip?.length) throw new Error('抓手原子需要逐原子的晶胞镜像。');
  const blocked = new Set([...frozenIds, ...(options.frozenAtomIds ?? [])]);
  const atomIds: string[] = [], retainedImages: Vector3[] = [];
  selected.forEach((id, index) => {
    if (blocked.has(id)) return;
    blocked.add(id);
    atomIds.push(id);
    if (images) retainedImages.push(images[index] ?? [0, 0, 0]);
  });
  if (images) return { atomIds, images: retainedImages };
  if (hit.kind === 'atom' && hit.image && atomIds.includes(hit.atomId)) {
    return { atomIds, referenceImage: { atomId: hit.atomId, image: hit.image } };
  }
  return { atomIds };
}

export function canvasDragDelta(plane: DragPlane, press: ScreenPoint, current: ScreenPoint): Vector3 {
  return planeDelta(plane, current.x - press.x, current.y - press.y);
}

export function canvasUnit(direction: Vector3): Vector3 | undefined {
  try { return fingertipUnit(direction); }
  catch { return undefined; }
}

export function canvasWallAxes(direction: Vector3): [Vector3, Vector3] {
  const right = canvasUnit(cross(direction, Math.abs(direction[2]) < .9 ? [0, 0, 1] : [0, 1, 0]))!;
  return [right, cross(direction, right)];
}

export const ARROW_MIN_LENGTH_ANGSTROM = 0.4;

export function resolveArrowGeometry(
  arrow: Pick<CanvasArrow, 'id' | 'direction' | 'travelAngstrom'>,
  origin: Vector3,
  span: number,
  preview?: CanvasArrowEdit,
  visualLength?: number,
): { direction: Vector3; length: number; end: Vector3; defaultLength: number } | undefined {
  const direction = canvasUnit(preview?.direction ?? arrow.direction);
  if (!direction) return undefined;
  const defaultLength = Math.max(1.25, span * 0.45);
  const rawLength = preview?.visualLengthAngstrom
    ?? visualLength
    ?? (arrow.travelAngstrom !== undefined && Math.abs(arrow.travelAngstrom) > defaultLength
      ? Math.abs(arrow.travelAngstrom)
      : defaultLength);
  const length = Number.isFinite(rawLength) ? Math.max(ARROW_MIN_LENGTH_ANGSTROM, rawLength) : defaultLength;
  const end = add(origin, scale(direction, length));
  return { direction, length, end, defaultLength };
}

/** Turn the initial direction smoothly in screen space with zero in-plane dead zones.
 * When pointing nearly straight at/away from the camera, falls back to exact
 * geodesic rotation around `cross(direction, delta)` so face-on handles can turn
 * cleanly past 90° without sign flips. */
export function canvasTurnDirection(direction: Vector3, plane: DragPlane, press: ScreenPoint, current: ScreenPoint, referenceLength: number): Vector3 {
  const delta = canvasDragDelta(plane, press, current);
  const magnitude = Math.hypot(...delta);
  if (!magnitude) return direction;
  const viewNormal = canvasUnit(cross(plane.right, plane.up));
  const safeRef = Math.max(ARROW_MIN_LENGTH_ANGSTROM, referenceLength);
  if (viewNormal && Math.abs(dot(direction, viewNormal)) > 0.92) {
    const axis = canvasUnit(cross(direction, delta));
    if (!axis) return direction;
    const angle = magnitude / safeRef;
    const quaternion = [...scale(axis, Math.sin(angle / 2)), Math.cos(angle / 2)];
    return canvasUnit(rotateVector(direction, quaternion)) ?? direction;
  }
  const tip = add(scale(direction, safeRef), delta);
  const tipLen = Math.hypot(...tip);
  if (tipLen < 1e-4) return direction;
  return scale(tip, 1 / tipLen);
}

/** 1:1 screen-plane arrow tip drag supporting free rotation + length stretch.
 * - Default: tip follows pointer 1:1 on camera plane through initial tip (both direction & length update).
 * - lockLength (Shift): pure rotation preserving length.
 * - lockDirection (Alt): pure axial stretch preserving direction. */
export function canvasDragArrowTip(
  direction: Vector3,
  referenceLength: number,
  plane: DragPlane,
  press: ScreenPoint,
  current: ScreenPoint,
  options?: { lockLength?: boolean; lockDirection?: boolean; minLength?: number; maxLength?: number },
): { direction: Vector3; length: number } {
  const minLength = options?.minLength ?? ARROW_MIN_LENGTH_ANGSTROM;
  const maxLength = options?.maxLength ?? Math.max(24, referenceLength * 8);
  const safeRef = Math.max(minLength, referenceLength);
  const delta = canvasDragDelta(plane, press, current);
  const magnitude = Math.hypot(...delta);
  if (!magnitude) return { direction, length: safeRef };

  if (options?.lockDirection) {
    const axial = canvasAxialDrag(direction, delta, plane);
    const length = Math.min(maxLength, Math.max(minLength, safeRef + axial));
    return { direction, length };
  }
  if (options?.lockLength) {
    return { direction: canvasTurnDirection(direction, plane, press, current, safeRef), length: safeRef };
  }

  const viewNormal = canvasUnit(cross(plane.right, plane.up));
  if (viewNormal && Math.abs(dot(direction, viewNormal)) > 0.94 && magnitude > safeRef * 1.1) {
    const turned = canvasTurnDirection(direction, plane, press, current, safeRef);
    const length = Math.min(maxLength, Math.max(minLength, Math.hypot(safeRef, magnitude * 0.45)));
    return { direction: turned, length };
  }

  const tip = add(scale(direction, safeRef), delta);
  const tipLen = Math.hypot(...tip);
  if (tipLen < 0.12) return { direction, length: minLength };
  return {
    direction: scale(tip, 1 / tipLen),
    length: Math.min(maxLength, Math.max(minLength, tipLen)),
  };
}

export function canvasAxialDrag(direction: Vector3, delta: Vector3, plane: DragPlane): number {
  const axisInView = Math.hypot(dot(direction, plane.right), dot(direction, plane.up));
  // Near end-on, use vertical travel at this depth to control the same axis.
  return axisInView > .25 ? dot(delta, direction) / (axisInView * axisInView) : dot(delta, plane.up);
}

export function canvasShiftWall(wall: CanvasWall, direction: Vector3, delta: Vector3, plane: DragPlane): Vector3 {
  const travel = wall.shape === 'plane' ? scale(direction, canvasAxialDrag(direction, delta, plane)) : delta;
  return add(wall.center, travel);
}

export function canvasLine(from: Vector3, direction: Vector3, length: number): [Vector3, Vector3] {
  return [from, add(from, scale(direction, length))];
}
