import { removeFingertipGroup } from '../../../modeling/fingertip/presets';
import type { Structure, Vector3 } from '../../../core/types';
import type { ScreenPoint } from '../../../modeling/contracts';
import {
  fingertipRunLive, type FingertipAction, type FingertipCard, type FingertipDragInput, type FingertipFrame,
  type FingertipObjectFrame, type FingertipRequest, type FingertipSpring, type FingertipState, type FingertipWall,
} from '../../../modeling/fingertip/contracts';
import { fingertipLatticePlane, fingertipUnit, latticeImagePosition, resolveFingertipAtoms } from '../../../modeling/fingertip/geometry';
import { add, dot, scale, subtract } from '../render/geometry';
import type { CanvasMeasurement, CanvasObjectRef, CanvasWall, CanvasWallEdit, FingertipCanvasOptions } from './CanvasGeometry';

export interface FingertipCanvasController {
  getState(): FingertipState;
  dispatch(action: FingertipAction): unknown;
  beginDrag(input: FingertipDragInput): { runId: string; documentId?: string; gestureId?: string };
  targetDrag(runId: string, target: Vector3, screen?: ScreenPoint): unknown;
  endDrag(runId: string, reason: 'release' | 'cancel'): unknown;
  report?(cause: unknown): void;
}
export interface CanvasOptionsInput {
  controller: FingertipCanvasController;
  structure: Structure;
  active: boolean;
  mode: 'deformation' | 'fingertip';
  cardId?: string;
  observed?: {
    frame: FingertipFrame;
    ownerKey: string;
    /** The actual request for the segment that produced this frame. */
    request?: FingertipRequest;
    card?: FingertipCard;
  };
  measurements?: readonly CanvasMeasurement[];
  selectedObject?: CanvasObjectRef;
  allowPreview?: boolean;
  fingerDraft?: boolean;
  previewSerial?: number;
  onSelectObject?(ref: CanvasObjectRef): void;
}

const shapeLabel: Record<FingertipWall['shape'], string> = { plane: '平面墙', sphere: '球形边界', cylinder: '圆柱墙' };
const sameVector = (a: Vector3, b: Vector3) => a.every((value, index) => value === b[index]);
const EV_ANGSTROM_TO_PN = 1602.176634;
const quantity = (value: number, unit: string) => Number.isFinite(value) ? String(Number(value.toPrecision(4))) + ' ' + unit : '';
const forceLabel = (value: number) => quantity(value / EV_ANGSTROM_TO_PN, 'eV/Å') + ' · ' + quantity(value, 'pN');

function wallPose(structure: Structure, wall: FingertipWall, actual?: FingertipObjectFrame, travel = 0) {
  const anchor = actual?.center ?? latticeImagePosition(structure, wall.center, wall.image);
  const direction = wall.shape === 'sphere' ? [0, 0, 1] as Vector3 : fingertipUnit(actual?.direction ?? wall.direction);
  const repetition = wall.repeat === 'lattice' && structure.cell && wall.shape === 'plane'
    ? fingertipLatticePlane(structure.cell, wall.miller, direction) : undefined;
  const center = wall.shape === 'plane' ? add(anchor, scale(direction, actual?.position ?? (wall.position + travel))) : anchor;
  return { anchor, center, direction, spacing: repetition?.spacing };
}

/** Raw current boundary pose for the shared scene-alignment transform. */
export function fingertipCanvasBoundaryPose(structure: Structure, wall: FingertipWall, frame?: FingertipFrame) {
  const actual = frame?.objects?.[wall.id];
  const knownTravel = frame?.measures?.['wall:' + wall.id + ':travelAngstrom'];
  const hasFixedPose = !frame || frame.index === 0 || wall.mode === 'static';
  if (!hasFixedPose && !Number.isFinite(knownTravel) &&
      (wall.shape === 'plane' ? !Number.isFinite(actual?.position) : !Number.isFinite(actual?.radius))) return;
  const travel = wall.mode !== 'static' && Number.isFinite(knownTravel) ? knownTravel! : 0;
  const { center, direction, spacing } = wallPose(structure, wall, actual, travel);
  return { center, direction: wall.shape === 'sphere' ? undefined : direction, spacing,
    radius: wall.shape === 'plane' ? undefined : actual?.radius ?? wall.radius - travel };
}

function wallCanvas(structure: Structure, wall: FingertipWall, index: number, card?: FingertipCard, frame?: FingertipFrame): CanvasWall | undefined {
  const pose = fingertipCanvasBoundaryPose(structure, wall, frame);
  if (!pose) return;
  const { center, radius } = pose, direction = pose.direction ?? [0, 0, 1];
  const legacyFixedForce = wall.mode === 'force' && card?.mode === 'optimize' && card.loadingSchedule !== 'staged-v1';
  const isPlannedMotion = !frame && (wall.mode === 'distance' || wall.mode === 'speed' || legacyFixedForce);
  const travel = isPlannedMotion && Number.isFinite(wall.travel) ? wall.travel : 0;
  const targetRadius = isPlannedMotion && radius !== undefined ? wall.targetRadius ?? radius - travel : undefined;
  const detail = wall.mode === 'force' ? [forceLabel(wall.force), wall.duration === undefined ? undefined : quantity(wall.duration, 'ps')].filter(Boolean).join(' · ') : undefined;
  return {
    id: wall.id, shape: wall.shape, center, direction, radiusAngstrom: radius, spacingAngstrom: pose.spacing,
    directionEditable: wall.repeat !== 'lattice', color: wall.color, snapToAtoms: !frame && wall.snapToAtoms,
    label: [wall.name?.trim() || shapeLabel[wall.shape] + ' ' + (index + 1), detail].filter(Boolean).join(' · '),
    ...(isPlannedMotion && wall.shape === 'plane' && travel !== 0 ? { targetCenter: add(center, scale(direction, travel)) } : {}),
    ...(targetRadius !== undefined && targetRadius > 0 && targetRadius !== radius ? { targetRadiusAngstrom: targetRadius } : {}),
  };
}

export function updateWall(structure: Structure, wall: FingertipWall, change: CanvasWallEdit): FingertipWall {
  const pose = wallPose(structure, wall);
  const imageShift = subtract(pose.anchor, wall.center);
  const center = change.center ?? pose.center;
  const direction = change.direction && wall.repeat !== 'lattice' ? fingertipUnit(change.direction) : wall.direction;
  const rotated = !sameVector(wall.direction, direction);
  if (wall.shape === 'plane') {
    if (rotated) return { ...wall, direction, center: subtract(subtract(center, scale(direction, wall.position)), imageShift) };
    const position = change.center ? dot(subtract(center, pose.anchor), pose.direction) : wall.position;
    return position === wall.position ? wall : { ...wall, position };
  }
  const radius = change.radiusAngstrom;
  if (!change.center && !rotated && radius === undefined) return wall;
  return { ...wall, direction, center: change.center ? subtract(center, imageShift) : wall.center,
    ...(radius !== undefined && Number.isFinite(radius) && radius > 0 ? { radius } : {}) };
}

function deleteObject(card: FingertipCard, ref: CanvasObjectRef): FingertipCard {
  if (ref.kind === 'wall') return { ...card, walls: card.walls.filter(wall => wall.id !== ref.id) };
  if (ref.kind === 'arrow') {
    const load = card.loads.find(load => load.id === ref.id);
    if (!load) return card;
    return card.loads.some(other => other.group === load.group && other.id !== load.id)
      ? { ...card, loads: card.loads.filter(other => other.id !== load.id) }
      : removeFingertipGroup(card, load.group);
  }
  if (ref.kind === 'spring') return { ...card, springs: card.springs?.filter(spring => spring.id !== ref.id) };
  if (ref.kind === 'group') return removeFingertipGroup(card, ref.id);
  return card;
}

const sealedImages = new WeakMap<Structure, WeakMap<readonly string[], Vector3[] | undefined>>();
function sealImages(source: Structure | undefined, atomIds: readonly string[], images?: Vector3[]) {
  if (!source?.cell?.pbc.some(Boolean) || images || !atomIds.length) return images;
  let memberships = sealedImages.get(source);
  if (!memberships) sealedImages.set(source, memberships = new WeakMap());
  if (memberships.has(atomIds)) return memberships.get(atomIds);
  try { images = resolveFingertipAtoms(source, atomIds).map(member => member.image); }
  catch { /* Invalid members are still reported by the owning operation. */ }
  memberships.set(atomIds, images);
  return images;
}

export function fingertipCanvasOptions(input: CanvasOptionsInput): FingertipCanvasOptions | undefined {
  if (!input.active) return;
  const { controller, structure, mode, observed } = input;
  const state = controller.getState(), frame = observed?.frame, request = observed?.request;
  const live = (snapshot: FingertipState, taskId: string) =>
    snapshot.runs.some(run => run.taskId === taskId && fingertipRunLive(run));
  const card = observed ? observed.card ?? request?.card
    : mode === 'deformation' ? state.cards.find(candidate => candidate.id === (input.cardId ?? state.activeTaskId)) : undefined;
  if (!card && !observed && mode === 'deformation') return;
  const task = state.finger;
  const fingerDraftCurrent = (snapshot: FingertipState) => {
    if (!input.fingerDraft || mode !== 'fingertip' || !observed || live(snapshot, task.id)) return false;
    const run = snapshot.runs.find(item => item.id === observed.ownerKey);
    return run?.frames.at(-1) === observed.frame && snapshot.selectedRunId === observed.ownerKey && snapshot.selectedFrame === observed.frame.index;
  };
  const withFingerDraft = fingerDraftCurrent(state);
  const springRows = card?.springs ?? (observed ? request?.springs : mode === 'fingertip' ? task.springs : undefined);
  const walls = card?.walls ?? (observed ? request?.walls : mode === 'fingertip' ? task.walls : undefined);
  const canEdit = withFingerDraft || !observed && (card ? !live(state, card.id) : !live(state, task.id));
  const editCard = (change: (old: FingertipCard) => FingertipCard) => {
    if (observed || !card) return;
    const snapshot = controller.getState(), old = snapshot.cards.find(candidate => candidate.id === card.id);
    if (!old || live(snapshot, card.id)) return;
    controller.dispatch({ type: 'edit-card', card: change(old) });
  };
  const editTask = (change: (old: typeof task) => typeof task) => {
    const snapshot = controller.getState();
    if (mode !== 'fingertip' || observed && !fingerDraftCurrent(snapshot)) return;
    if (snapshot.finger.id === task.id && !live(snapshot, task.id)) {
      controller.dispatch({ type: 'edit-finger', finger: change(snapshot.finger) });
    }
  };
  const editSharedSprings = (change: (springs: readonly FingertipSpring[]) => FingertipSpring[]) => {
    const snapshot = controller.getState();
    if (observed || snapshot.runs.some(fingertipRunLive)) return;
    const selected = card && snapshot.cards.find(candidate => candidate.id === card.id);
    if (card && !selected) return;
    const springs = selected?.springs ?? snapshot.finger.springs ?? [];
    controller.dispatch({ type: 'edit-shared-flexible-constraints', constraints: { springs: change(springs) } });
  };
  const current = (token: string) => controller.getState().runs.some(run => run.operation === 'finger'
    && (run.segments?.at(-1)?.request.gestureId ?? run.id) === token && run.status !== 'stopping' && fingertipRunLive(run));
  const canRegrabDisplayed = () => {
    const snapshot = controller.getState();
    const run = snapshot.runs.find(candidate => candidate.id === snapshot.selectedRunId && candidate.operation === 'finger');
    const frame = observed?.frame;
    return Boolean(snapshot.finishingGesture && run && frame && !frame.pendingObservation && observed?.ownerKey === run.id &&
      run.frames[frame.index] === frame && snapshot.selectedFrame === run.frames.length - 1);
  };
  const updateSpring = (springs: readonly FingertipSpring[] | undefined, id: string, anchor: Vector3) =>
    springs?.map(spring => spring.id === id && spring.mode !== 'per-atom' ? { ...spring, anchor, anchorExplicit: true } : spring);
  const updateWalls = (rows: readonly FingertipWall[] | undefined, id: string, change: CanvasWallEdit) =>
    rows?.map(wall => wall.id === id ? updateWall(structure, wall, change) : wall);
  function visualRows<T extends {id:string}, R extends {scene?: 'frame'|'next'; label:string}>(
    actual: readonly T[] | undefined, next: readonly T[] | undefined, project:(row:T,index:number,frame?:FingertipFrame,editable?:boolean)=>R|undefined,
  ): R[] | undefined {
    if (!withFingerDraft) return actual?.flatMap((row,i) => project(row,i,frame) ?? []);
    const drafts = next ?? [];
    const identical = new Set(drafts.filter(row => actual?.some(old => old.id === row.id && JSON.stringify(old) === JSON.stringify(row))).map(row => row.id));
    const recorded = frame?.pendingObservation ? [] : (actual ?? []).flatMap((row,i) => {
      const result = !identical.has(row.id) && project(row,i,frame);
      return result ? [{...result, scene:'frame' as const, label:'本帧 · ' + result.label}] : [];
    });
    return [...recorded, ...drafts.flatMap((row,i) => {
      const sameAsFrame = !frame?.pendingObservation && identical.has(row.id);
      const result = project(row,i,sameAsFrame ? frame : undefined,true);
      const prefix = frame?.pendingObservation ? '' : sameAsFrame ? '本帧 / 下次手势 · ' : '下次手势 · ';
      return result ? [{...result,scene:'next' as const,label:prefix + result.label,
        ...(sameAsFrame ? {observedLabel:result.label} : {})}] : [];
    })];
  }

  return {
    ownerKey: mode === 'fingertip' ? 'fingertip:' + task.id : observed?.ownerKey ?? 'deformation:' + card!.id,
    dragEnabled: mode === 'fingertip' && state.fingerEnabled,
    ...(mode === 'fingertip' ? {
      gripAtomIds: task.settings.grip,
      gripImages: task.settings.gripImages,
      frozenAtomIds: task.frozen,
      onDragBegin(begin) {
        const snapshot = controller.getState();
        const selectedRun = snapshot.runs.find(run => run.id === snapshot.selectedRunId && run.operation === 'finger');
        if (selectedRun?.frames.length && selectedRun.frames[snapshot.selectedFrame] !== observed?.frame && !canRegrabDisplayed()) return null;
        const initial = { ...begin, screen: { x: 0, y: 0 } };
        const grip = controller.beginDrag(initial);
        return grip.gestureId ?? grip.runId;
      },
      onDragTarget(token, target, screen) { controller.targetDrag(token, target, screen); },
      canRegrabDisplayed,
      onDragEnd(token, reason) {
        if (current(token)) void Promise.resolve(controller.endDrag(token, reason)).catch(cause => controller.report?.(cause));
      },
      isDragCurrent: current,
    } satisfies Partial<FingertipCanvasOptions> : {}),
    objectsEditable: canEdit,
    objectEditKey: JSON.stringify([mode, card?.id ?? task.id, observed?.ownerKey, frame?.id ?? frame?.index, state.revision, canEdit]),
    groups: card?.groups.map(group => ({ id: group.id, label: group.name, atomIds: group.atoms,
      images: sealImages(request?.structure, group.atoms, group.images), color: group.color, centroid: frame?.objects?.[group.id]?.centroid })),
    arrows: card?.loads.map(load => {
      const actual = frame?.objects?.[load.id];
      const force = actual?.metrics?.forcePN ?? frame?.measures?.['load:' + load.id + ':forcePN'];
      const travel = !frame && load.kind !== 'constant' && Number.isFinite(load.target) ? load.target : undefined;
      const paired = !card.loads.some(other => other.group === load.group && other.id !== load.id);
      const arrowForce = paired ? (value: number) => quantity(value / EV_ANGSTROM_TO_PN, 'eV/Å') : forceLabel;
      const info = frame ? force === undefined ? undefined : arrowForce(force)
        : load.kind === 'constant' ? [arrowForce(load.force), quantity(load.ramp || card.duration, 'ps')].join(' · ')
          : [quantity(load.target, 'Å'), card.mode === 'optimize' ? undefined : quantity(load.ramp, 'ps')].filter(Boolean).join(' · ');
      const label = paired ? info || '拉伸方向' : [load.name?.trim() || '拉伸', info].filter(Boolean).join(' · ');
      return { id: load.id, groupId: load.group, label,
        color: load.color, direction: actual?.direction ?? load.direction, centroid: actual?.centroid, travelAngstrom: travel };
    }),
    walls: visualRows(walls,withFingerDraft ? task.walls : undefined,(wall,index,at,editable) => {
      try {
        const view = wallCanvas(structure, wall, index, card, at);
        return view && editable ? {...view,snapToAtoms:wall.snapToAtoms} : view;
      }
      catch { return undefined; }
    }),
    springs: visualRows(springRows,withFingerDraft ? task.springs : undefined,(spring,_,at) => ({
      id: spring.id, label: spring.name, color: spring.color, atomIds: spring.atoms, mode: spring.mode,
      anchor: at?.objects?.[spring.id]?.center ?? spring.anchor, centroid: at?.objects?.[spring.id]?.centroid,
      images: sealImages(at ? request?.structure : undefined, spring.atoms, spring.images),
    })),
    measurements: observed
      ? state.runs.find(run => run.id === observed.ownerKey)?.measurements ?? input.measurements
      : input.measurements,
    ...(observed ? { observedAtoms: structure.atoms } : {}),
    motionPreview: !observed && canEdit && input.allowPreview !== false,
    selectedObject: input.selectedObject,
    previewSerial: input.previewSerial,
    onSelectObject: input.onSelectObject,
    onDeleteObject: ref => {
      if (!observed && ref.kind === 'spring') {
        editSharedSprings(rows => rows.filter(spring => spring.id !== ref.id));
      } else if (card) {
        editCard(old => deleteObject(old, ref));
      } else {
        editTask(old => {
          if (ref.kind === 'wall') return { ...old, walls: old.walls?.filter(wall => wall.id !== ref.id) };
          if (ref.kind === 'spring') return { ...old, springs: old.springs?.filter(spring => spring.id !== ref.id) };
          return old;
        });
      }
    },
    onUpdateArrow: (id, change) => editCard(old => ({
      ...old,
      loads: old.loads.map(load => {
        if (load.id !== id) return load;
        const nextDirection = change.direction ?? load.direction;
        const nextTarget = change.travelAngstrom !== undefined && load.kind !== 'constant'
          ? change.travelAngstrom : load.target;
        return { ...load, direction: nextDirection, target: nextTarget };
      }),
    })),
    onUpdateArrowDirection: (id, direction) => editCard(old => ({
      ...old, loads: old.loads.map(load => load.id === id ? { ...load, direction } : load),
    })),
    onUpdateArrowTravel: (id, target) => editCard(old => ({
      ...old, loads: old.loads.map(load => load.id === id && load.kind !== 'constant' ? { ...load, target } : load),
    })),
    onUpdateWall: (id, change) => card ? editCard(old => ({ ...old, walls: updateWalls(old.walls, id, change)! }))
      : editTask(old => ({ ...old, walls: updateWalls(old.walls, id, change) })),
    onUpdateSpring: (id, anchor) => {
      if (!observed) editSharedSprings(rows => updateSpring(rows, id, anchor) ?? []);
      else if (!card) editTask(old => ({ ...old, springs: updateSpring(old.springs, id, anchor) }));
    },
  };
}
