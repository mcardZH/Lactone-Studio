import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import type { Atom, Structure, Vector3 } from '../../../core/types';
import type { ScreenPoint } from '../../../modeling/contracts';
import type { RenderAdapter } from '../render/adapter';
import { fingertipPlaneCellSections } from '../../../modeling/fingertip/geometry';
import { add, coordinates, dot, measurementGeometryGuide, scale, subtract, type DragPlane } from '../render/geometry';
import {
  canvasAxialDrag, canvasDragArrowTip, canvasDragDelta, canvasLine, canvasResolveMembers, canvasShiftWall, canvasTurnDirection, canvasUnit, canvasWallAxes, fingertipObjectColor, resolveArrowGeometry,
  type CanvasArrowEdit, type CanvasMembers, type CanvasObjectRef, type CanvasObjectPreview, type CanvasWall, type CanvasWallEdit, type FingertipCanvasOptions,
} from './CanvasGeometry';
import type { CanvasDragSignal } from './CanvasDrag';
import { createLatestMoveScheduler } from '../viewport-move-scheduler';
import './CanvasOverlay.css';

export interface OverlayProjectionChannel {
  get(): number;
  subscribe(listener: () => void): () => void;
}

export type {
  CanvasArrow, CanvasGroup, CanvasMeasurement, CanvasObjectRef, CanvasSpring, CanvasWall, CanvasWallEdit, FingertipCanvasOptions, FingertipDragStart,
} from './CanvasGeometry';

interface CanvasOverlayProps {
  options: FingertipCanvasOptions;
  adapter: Pick<RenderAdapter, 'plane' | 'project' | 'projectMany'>;
  viewport: HTMLElement;
  atomRadius?(element: string): number;
  structure: Structure;
  getStructure?(): Structure | undefined;
  canInteract(): boolean;
  editable: boolean;
  busy: boolean;
  projectionVersion: number;
  projectionChannel?: OverlayProjectionChannel;
  onGesture?(owned: boolean): void;
  onError(cause: unknown): void;
  drag?: CanvasDragSignal;
  native3D?: boolean;
  onLiveGeometryPreview?(draft: CanvasObjectPreview | undefined, arrowVisualLengths: ReadonlyMap<string, number>): void;
}
type OverlayEdit = CanvasWallEdit & CanvasArrowEdit & { anchor?: Vector3; snapPoint?: Vector3 };
type DragModifiers = { shiftKey?: boolean; altKey?: boolean };
type DragSample = { screen: ScreenPoint; modifiers?: DragModifiers };
type Press = {
  pointerId: number;
  element: SVGGElement;
  button: number;
  start: ScreenPoint;
  moved: boolean;
  last?: { screen: ScreenPoint; value: OverlayEdit };
  ref: CanvasObjectRef;
  edit?(screen: ScreenPoint, modifiers?: DragModifiers): OverlayEdit;
};
type EditPreview = CanvasObjectPreview & { value: OverlayEdit };
const DRAG_THRESHOLD = 4;
const SNAP_ENTER_PX = 14;
const SNAP_RELEASE_PX = 24;
const point = (event: { clientX: number; clientY: number }): ScreenPoint => ({ x: event.clientX, y: event.clientY });
const matches = (a: CanvasObjectRef | undefined, b: CanvasObjectRef) => a?.kind === b.kind && a.id === b.id;

function presentationMembers(structure: Structure, members: CanvasMembers) {
  try { return canvasResolveMembers(structure, members); }
  catch { return undefined; }
}

const noDrag = () => null;

function DragFollowGuide({ drag, structure, fallback, project, marker }: {
  drag: CanvasDragSignal;
  structure: Structure;
  fallback?: Vector3;
  project(positions: readonly Vector3[]): ScreenPoint[];
  marker: string;
}) {
  const tip = useSyncExternalStore(drag.subscribe, drag.getSnapshot, noDrag);
  const members = tip?.members;
  const follow = useMemo(() => members && presentationMembers(structure, members)?.centroid, [structure, members]) ?? fallback;
  if (!follow || !tip) return null;
  try {
    const [from, to] = project([follow, tip.target]);
    return <g className="fingertip-follow-guide" data-testid="fingertip-canvas-follow" aria-hidden="true">
      <line x1={from.x} y1={from.y} x2={to.x} y2={to.y} markerEnd={'url(#' + marker + '-follow)'} />
      <circle cx={to.x} cy={to.y} r={4} />
    </g>;
  } catch {
    // The viewport will publish projection again when its renderer or size recovers.
    return null;
  }
}

function canvasWallOverlayPaths(structure: Structure, wall: CanvasWall, center: Vector3, direction: Vector3, span: number) {
  const repeats = structure.cell && wall.spacingAngstrom !== undefined && wall.shape === 'plane'
    ? fingertipPlaneCellSections(structure.cell, center, direction, wall.spacingAngstrom) : [];
  return repeats.length ? repeats.map(({ points }) => ({ points, closed: true })) : canvasWallPaths(wall, center, direction, span);
}

function springPath(from: ScreenPoint, to: ScreenPoint): string {
  const dx = to.x - from.x, dy = to.y - from.y, length = Math.hypot(dx, dy);
  return Array.from({ length: 11 }, (_, index) => {
    const amplitude = index === 0 || index === 10 ? 0 : (index % 2 ? 1 : -1) * Math.min(3, length / 14);
    return (index ? 'L' : 'M') + (from.x + dx * index / 10 - (length ? dy / length * amplitude : 0))
      + ',' + (from.y + dy * index / 10 + (length ? dx / length * amplitude : 0));
  }).join(' ');
}

function extent(atoms: readonly Atom[]) {
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const atom of atoms) {
    minX = Math.min(minX, atom.x); minY = Math.min(minY, atom.y); minZ = Math.min(minZ, atom.z);
    maxX = Math.max(maxX, atom.x); maxY = Math.max(maxY, atom.y); maxZ = Math.max(maxZ, atom.z);
  }
  return atoms.length ? Math.max(1.5, .55 * Math.hypot(maxX - minX, maxY - minY, maxZ - minZ)) : 1.5;
}

function circle(center: Vector3, first: Vector3, second: Vector3, radius: number, segments = 48): Vector3[] {
  return Array.from({ length: segments }, (_, i) => {
    const angle = i / segments * 2 * Math.PI;
    return add(center, add(scale(first, radius * Math.cos(angle)), scale(second, radius * Math.sin(angle))));
  });
}

function PillLabel({ x, y, text, grab, className }: { x: number; y: number; text: string; grab?: string; className?: string }) {
  const units = Array.from(text).reduce((sum, ch) => sum + (ch.codePointAt(0)! > 255 ? 11.5 : 6.8), 0);
  const w = Math.max(36, Math.round(units + 14));
  const h = 20;
  return <g className={className ? 'fingertip-pill-label ' + className : 'fingertip-pill-label'} data-grab={grab}>
    <rect x={x - 6} y={y - 14} width={w} height={h} rx={10} data-grab={grab}/>
    <text x={x} y={y} data-grab={grab}>{text}</text>
  </g>;
}

export function canvasWallPaths(wall: CanvasWall, center: Vector3, direction: Vector3, halfSpan: number): { points: Vector3[]; closed: boolean }[] {
  const [first, second] = canvasWallAxes(direction);
  if (wall.shape === 'plane') {
    const corner = (u: number, v: number) => add(center, add(scale(first, u * halfSpan), scale(second, v * halfSpan)));
    const paths: { points: Vector3[]; closed: boolean }[] = [
      { points: [corner(-1, -1), corner(-1, 1), corner(1, 1), corner(1, -1)], closed: true },
    ];
    for (const t of [-0.5, 0, 0.5]) {
      paths.push({ points: [corner(t, -1), corner(t, 1)], closed: false });
      paths.push({ points: [corner(-1, t), corner(1, t)], closed: false });
    }
    return paths;
  }
  const radius = wall.radiusAngstrom;
  if (radius === undefined || radius <= 0 || !Number.isFinite(radius)) return [];
  if (wall.shape === 'sphere') {
    const rings: { points: Vector3[]; closed: boolean }[] = [];
    // 6 meridians + equator + 2 latitudes for fine Conformer-like geodesic aesthetic
    for (let k = 0; k < 6; k++) {
      const phi = (k / 6) * Math.PI;
      const u = add(scale(first, Math.cos(phi)), scale(second, Math.sin(phi)));
      rings.push({ points: circle(center, u, direction, radius, 48), closed: true });
    }
    for (const lat of [-0.5, 0, 0.5]) {
      const rLat = radius * Math.cos(lat * Math.PI * 0.5);
      const cLat = add(center, scale(direction, radius * Math.sin(lat * Math.PI * 0.5)));
      rings.push({ points: circle(cLat, first, second, rLat, 48), closed: true });
    }
    return rings;
  }
  const length = wall.halfLengthAngstrom ?? halfSpan;
  const endA = add(center, scale(direction, -length)), endB = add(center, scale(direction, length));
  const paths = [endA, endB].map(end => ({ points: circle(end, first, second, radius), closed: true }));
  for (const tangent of [first, second]) {
    for (const sign of [-1, 1]) {
      const offset = scale(tangent, sign * radius);
      paths.push({ points: [add(endA, offset), add(endB, offset)], closed: false });
    }
  }
  return paths;
}


function wallAtomSnap(structure: Structure, wall: CanvasWall, normal: Vector3, plane: DragPlane, start: ScreenPoint) {
  const offsets = structure.atoms.map(atom => {
    const point = coordinates(atom);
    return { point, offset: dot(subtract(point, wall.center), normal) };
  });
  const dx = canvasAxialDrag(normal, canvasDragDelta(plane, start, { x: start.x + 1, y: start.y }), plane);
  const dy = canvasAxialDrag(normal, canvasDragDelta(plane, start, { x: start.x, y: start.y + 1 }), plane);
  const step = Math.hypot(dx, dy);
  const enter = SNAP_ENTER_PX * step, exit = SNAP_RELEASE_PX * step;
  let locked: typeof offsets[number] | undefined;
  return (center: Vector3): OverlayEdit => {
    const rawOffset = dot(subtract(center, wall.center), normal);
    if (locked && Math.abs(locked.offset - rawOffset) > exit) {
      locked = undefined;
      return { center };
    }
    if (!locked) {
      let nearest = enter;
      for (const atom of offsets) {
        const distance = Math.abs(atom.offset - rawOffset);
        if (distance < nearest) {
          nearest = distance;
          locked = atom;
        }
      }
    }
    return locked ? { center: add(wall.center, scale(normal, locked.offset)), snapPoint: locked.point } : { center };
  };
}

export default function CanvasOverlay(props: CanvasOverlayProps) {
  const [, setChannelTick] = useState(0);
  useEffect(() => {
    if (!props.projectionChannel) return;
    const bump = () => setChannelTick(value => value + 1);
    return props.projectionChannel.subscribe(bump);
  }, [props.projectionChannel]);
  const effectiveProjectionVersion = props.projectionChannel ? props.projectionChannel.get() : props.projectionVersion;
  const { adapter, drag } = props;
  const structure = props.getStructure?.() ?? props.structure;
  const selectedScene = props.options;
  const sceneReady = !selectedScene.observedAtoms || selectedScene.observedAtoms === structure.atoms;
  const lastScene = useRef<FingertipCanvasOptions | undefined>(undefined);
  if (sceneReady) lastScene.current = selectedScene;
  const compatiblePrevious = lastScene.current?.observedAtoms === structure.atoms ? lastScene.current : undefined;
  const options = sceneReady ? selectedScene : compatiblePrevious ?? selectedScene;
  const editable = props.editable && sceneReady;
  const marker = useId();
  const latest = useRef(props);
  latest.current = sceneReady ? props : { ...props, options, canInteract: () => false };
  const press = useRef<Press | null>(null);
  const arrowVisualLengths = useRef<Map<string, { length: number; forTravel?: number }>>(new Map());
  const [preview, setPreview] = useState<EditPreview>();
  const [held, setHeld] = useState<CanvasObjectRef>();
  const [, setVisualTick] = useState(0);
  const win = props.viewport.ownerDocument.defaultView;
  const activeVisualLengthMap = (pending?: { id: string; travel?: number }) => {
    const map = new Map<string, number>();
    for (const arrow of latest.current.options.arrows ?? []) {
      const stored = arrowVisualLengths.current.get(arrow.id);
      const effectiveTravel = pending && pending.id === arrow.id ? pending.travel : arrow.travelAngstrom;
      if (stored && (effectiveTravel === undefined || stored.forTravel === effectiveTravel)) {
        map.set(arrow.id, stored.length);
      }
    }
    return map;
  };
  useLayoutEffect(() => {
    if (press.current) return;
    latest.current.onLiveGeometryPreview?.(undefined, activeVisualLengthMap());
  }, [options.arrows]);
  const [moves] = useState(() => win?.requestAnimationFrame ? createLatestMoveScheduler<DragSample>(
    callback => win.requestAnimationFrame(callback), id => win.cancelAnimationFrame(id), publishPreview) : undefined);
  function publishPreview(sample: DragSample) {
    const owner = press.current, current = latest.current;
    if (!owner?.edit || !current.canInteract()) return;
    try {
      const value = owner.edit(sample.screen, sample.modifiers);
      owner.last = { screen: sample.screen, value };
      const draft = { ref: owner.ref, value };
      setPreview(draft);
      current.options.onObjectPreview?.(draft);
      current.onLiveGeometryPreview?.(draft, activeVisualLengthMap());
    } catch (cause) { release(); current.onError(cause); }
  }
  const span = useMemo(() => extent(structure.atoms), [structure.atoms]);
  const wallContours = useMemo(() => (options.walls ?? []).map(wall => {
    const normal = canvasUnit(wall.direction);
    if (!normal) return;
    const halfSpan = span * .62;
    const outline = canvasWallOverlayPaths(structure, wall, wall.center, normal, halfSpan);
    if (!options.motionPreview || wall.targetCenter === undefined && wall.targetRadiusAngstrom === undefined) return { outline };
    const target = wall.targetRadiusAngstrom === undefined ? wall : { ...wall, radiusAngstrom: wall.targetRadiusAngstrom };
    const targetCenter = wall.targetCenter ? add(wall.center, scale(normal, dot(subtract(wall.targetCenter, wall.center), wall.direction))) : wall.center;
    return { outline, target: canvasWallOverlayPaths(structure, target, targetCenter, normal, halfSpan) };
  }), [options.walls, options.motionPreview, span, structure]);
  const anchors = useMemo(() => (options.groups ?? []).flatMap(group => {
    const members = presentationMembers(structure, group), center = group.centroid ?? members?.centroid;
    if (!center) return [];
    const indices = members && new Map(members.indices.map((atom, index) => [atom, index]));
    const bonds = group.id === options.selectedObject?.id || options.arrows?.some(arrow => arrow.groupId === group.id && arrow.travelAngstrom)
      ? (structure.bonds ?? []).flatMap(bond => {
        const i = indices?.get(bond.a), j = indices?.get(bond.b);
        return i === undefined || j === undefined ? [] : [{ i, j }];
      }) : [];
    return [{ ...group, center, members, bonds }];
  }), [options.groups, options.arrows, options.selectedObject?.id, structure]);
  const springs = useMemo(() => (options.springs ?? []).flatMap(spring => {
    const members = presentationMembers(structure, spring);
    const center = spring.centroid ?? members?.centroid;
    return center ? [{ ...spring, center, positions: members?.positions ?? [] }] : [];
  }), [options.springs, structure]);
  const measurements = useMemo(() => (options.measurements ?? []).flatMap(measurement => {
    try {
      const { paths, value, label } = measurementGeometryGuide(structure, measurement.type, measurement.atomIds, measurement.images);
      if (!paths.length || value === null) return [];
      return [{ ...measurement, paths: paths.map(path => path.map(coordinates)), label: measurement.label ? measurement.label + ' · ' + label : label }];
    } catch { return []; }
  }), [options.measurements, structure]);
  const selectedArrow = options.arrows?.find(arrow => options.selectedObject?.kind === 'arrow' && arrow.id === options.selectedObject.id);
  const animatedArrow = selectedArrow ?? options.arrows?.find(arrow =>
    options.selectedObject?.kind === 'group' && arrow.groupId === options.selectedObject.id && arrow.travelAngstrom);
  const selectedWall = options.walls?.find(wall => options.selectedObject?.kind === 'wall' && wall.id === options.selectedObject.id);
  const planned = options.motionPreview &&
    (animatedArrow?.travelAngstrom || selectedWall?.targetCenter || selectedWall?.targetRadiusAngstrom);
  const animate = Boolean(planned && !held && !props.busy);
  const [progress, setProgress] = useState(1);
  useEffect(() => {
    const win = props.viewport.ownerDocument.defaultView;
    if (!animate || !win?.requestAnimationFrame || win.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      setProgress(1);
      return;
    }
    let next = 0, started: number | undefined;
    const draw = (time: number) => {
      started ??= time;
      const fraction = Math.min(1, (time - started) / 1050);
      setProgress(fraction);
      if (fraction < 1) next = win.requestAnimationFrame(draw);
    };
    setProgress(0);
    next = win.requestAnimationFrame(draw);
    return () => win.cancelAnimationFrame(next);
  }, [props.viewport, animate, options.selectedObject?.id, options.selectedObject?.kind, options.previewSerial,
    animatedArrow?.travelAngstrom, selectedWall?.targetRadiusAngstrom,
    selectedWall?.targetCenter?.[0], selectedWall?.targetCenter?.[1], selectedWall?.targetCenter?.[2]]);

  function release() {
    moves?.cancel();
    const current = press.current;
    if (!current) return;
    press.current = null;
    setPreview(undefined);
    setHeld(undefined);
    latest.current.options.onObjectPreview?.(undefined);
    latest.current.onLiveGeometryPreview?.(undefined, activeVisualLengthMap());
    if (current.element.hasPointerCapture?.(current.pointerId)) current.element.releasePointerCapture(current.pointerId);
    latest.current.onGesture?.(false);
    return current;
  }
  useLayoutEffect(() => {
    const win = props.viewport.ownerDocument.defaultView;
    const cancel = () => { release(); };
    win?.addEventListener('blur', cancel);
    win?.addEventListener('pagehide', cancel);
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') cancel(); };
    win?.addEventListener('keydown', escape);
    return () => {
      win?.removeEventListener('blur', cancel);
      win?.removeEventListener('pagehide', cancel);
      win?.removeEventListener('keydown', escape);
      cancel();
    };
  }, [props.viewport]);
  useLayoutEffect(() => { if (!editable || press.current) release(); }, [editable, options.objectEditKey]);

  function object(ref: CanvasObjectRef, label: string, children: ReactNode, createEdit?: (mode: string, screen: ScreenPoint) => Press['edit'], color?: string, scene?: 'frame'|'next') {
    const select = () => latest.current.options.onSelectObject?.(ref);
    const remove = () => latest.current.options.onDeleteObject?.(ref);
    return <g key={ref.kind + ':' + ref.id + ':' + (scene ?? '')} className="fingertip-object" data-kind={ref.kind} data-object-id={ref.id} data-scene={scene}
      data-shape={ref.kind === 'wall' ? options.walls?.find(wall => wall.id === ref.id)?.shape : undefined}
      data-testid={'fingertip-canvas-' + ref.kind} data-selected={matches(options.selectedObject, ref)}
      style={{ color: fingertipObjectColor(ref.id, color) }}
      role="button" tabIndex={editable && !props.busy ? 0 : undefined} aria-label={label} aria-disabled={!editable || props.busy}
      onContextMenu={event => { if (editable && !props.busy) { event.preventDefault(); event.stopPropagation(); } }}
      onPointerDown={event => {
        if (!editable || props.busy || !props.canInteract() || press.current || (event.button !== 0 && event.button !== 2) || event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return;
        event.preventDefault();
        event.stopPropagation();
        const start = point(event), mode = (event.target as SVGElement).dataset.grab;
        try {
          const edit = event.button === 0 && scene !== 'frame' && options.objectsEditable !== false && mode ? createEdit?.(mode, start) : undefined;
          event.currentTarget.setPointerCapture(event.pointerId);
          press.current = { pointerId: event.pointerId, element: event.currentTarget, button: event.button, start, moved: false, ref, edit };
          setHeld(ref);
          props.onGesture?.(true);
        } catch (cause) { release(); props.onError(cause); }
      }}
      onPointerMove={(event: ReactPointerEvent<SVGGElement>) => {
        const owner = press.current;
        if (!owner || owner.element !== event.currentTarget || owner.pointerId !== event.pointerId) return;
        event.stopPropagation();
        owner.moved ||= Math.hypot(event.clientX - owner.start.x, event.clientY - owner.start.y) >= DRAG_THRESHOLD;
        if (owner.moved && owner.edit) {
          const sample: DragSample = { screen: point(event), modifiers: { shiftKey: event.shiftKey, altKey: event.altKey } };
          if (moves) moves.schedule(sample); else publishPreview(sample);
        }
      }}
      onPointerUp={event => {
        const owner = press.current;
        if (!owner || owner.element !== event.currentTarget || owner.pointerId !== event.pointerId) return;
        event.preventDefault();
        event.stopPropagation();
        const moved = owner.moved || Math.hypot(event.clientX - owner.start.x, event.clientY - owner.start.y) >= DRAG_THRESHOLD;
        release();
        try {
          if (!latest.current.canInteract()) return;
          const canEdit = scene !== 'frame' && latest.current.options.objectsEditable !== false;
          if (owner.button === 2) { if (!moved && canEdit) remove(); return; }
          if (moved && !owner.edit) return;
          if (moved && owner.edit && canEdit) {
            const screen = point(event), last = owner.last;
            const modifiers: DragModifiers = { shiftKey: event.shiftKey, altKey: event.altKey };
            const value = last?.screen.x === screen.x && last.screen.y === screen.y ? last.value : owner.edit(screen, modifiers);
            if (ref.kind === 'wall') latest.current.options.onUpdateWall?.(ref.id, value);
            else if (ref.kind === 'arrow') {
              if (value.visualLengthAngstrom !== undefined) {
                arrowVisualLengths.current.set(ref.id, { length: value.visualLengthAngstrom, forTravel: value.travelAngstrom });
                setVisualTick(tick => tick + 1);
                latest.current.onLiveGeometryPreview?.(
                  undefined,
                  activeVisualLengthMap({ id: ref.id, travel: value.travelAngstrom }),
                );
              }
              if (latest.current.options.onUpdateArrow && (value.direction || value.travelAngstrom !== undefined)) {
                latest.current.options.onUpdateArrow(ref.id, {
                  direction: value.direction,
                  travelAngstrom: value.travelAngstrom,
                });
              } else {
                if (value.direction) latest.current.options.onUpdateArrowDirection?.(ref.id, value.direction);
                if (value.travelAngstrom !== undefined) latest.current.options.onUpdateArrowTravel?.(ref.id, value.travelAngstrom);
              }
            }
            else if (ref.kind === 'spring' && value.anchor) latest.current.options.onUpdateSpring?.(ref.id, value.anchor);
          }
          select();
        } catch (cause) { props.onError(cause); }
      }}
      onPointerCancel={event => { if (press.current?.pointerId === event.pointerId) { event.stopPropagation(); release(); } }}
      onLostPointerCapture={event => { if (press.current?.pointerId === event.pointerId) { event.stopPropagation(); release(); } }}
      onKeyDown={event => {
        if (!editable || props.busy || !props.canInteract() || event.ctrlKey || event.altKey || event.metaKey || event.repeat) return;
        if (!['Enter', ' ', 'Delete', 'Backspace'].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        try { if (event.key === 'Enter' || event.key === ' ') select(); else if (scene !== 'frame' && latest.current.options.objectsEditable !== false) remove(); } catch (cause) { props.onError(cause); }
      }}>
      <title>{label}</title>
      {children}
    </g>;
  }

  const { left, top, width, height } = props.viewport.getBoundingClientRect();
  if (width <= 0 || height <= 0 || options.observedAtoms && options.observedAtoms !== structure.atoms) return null;
  const local = (a: ScreenPoint): ScreenPoint => ({ x: a.x - left, y: a.y - top });
  const project = (p: Vector3) => local(adapter.project(p));
  const projectMany = (positions: readonly Vector3[]) => adapter.projectMany?.(positions).map(local) ?? positions.map(project);
  const formatPath = (positions: Vector3[], closed: boolean) =>
    projectMany(positions).map(({ x, y }, i) => (i ? 'L' : 'M') + x + ',' + y).join(' ') + (closed ? ' Z' : '');
  const line = (a: ScreenPoint, b: ScreenPoint) => ({ x1: a.x, y1: a.y, x2: b.x, y2: b.y });
  const directionEdit = (direction: Vector3, end: Vector3, start: ScreenPoint, length: number) => {
    const plane = adapter.plane(end);
    return (screen: ScreenPoint) => ({ direction: canvasTurnDirection(direction, plane, start, screen, length) });
  };

  let content: ReactNode;
  try {
    const groups = anchors.map(group => ({ ...group, point: project(group.center) }));
    const groupsById = new Map(groups.map(group => [group.id, group]));
    const walls = (options.walls ?? []).map((wall, index) => {
      const ref: CanvasObjectRef = { kind: 'wall', id: wall.id };
      const edit = wall.scene !== 'frame' && preview && matches(preview.ref, ref) ? preview.value : undefined;
      const center = edit?.center ?? wall.center;
      const shape = edit?.radiusAngstrom !== undefined ? { ...wall, radiusAngstrom: edit.radiusAngstrom } : wall;
      const direction = canvasUnit(edit?.direction ?? wall.direction);
      if (!direction) return null;
      const size = span * .62, shaft = Math.max(.8, size * .5);
      const end = canvasLine(center, direction, shaft)[1];
      const [from, to] = projectMany([center, end]);
      const showDirection = wall.shape !== 'sphere';
      const color = fingertipObjectColor(wall.id, wall.color), markerId = marker + '-wall-' + index;
      const contours = !edit ? wallContours[index] : undefined;
      const paths = contours?.outline ?? canvasWallOverlayPaths(structure, shape, center, direction, size);
      const targetRadius = wall.targetRadiusAngstrom;
      const travel = wall.targetCenter ? dot(subtract(wall.targetCenter, wall.center), wall.direction) : undefined;
      const targetCenter = travel === undefined ? undefined : add(center, scale(direction, travel));
      const showTarget = options.motionPreview && (targetCenter !== undefined || targetRadius !== undefined);
      const showMotion = showTarget && animate && selectedWall?.id === wall.id;
      const snapped = edit?.snapPoint ? project(edit.snapPoint) : undefined;
      const hasHandles = wall.scene !== 'frame' && options.objectsEditable !== false;
      const edge = !showDirection && wall.radiusAngstrom !== undefined && hasHandles
        ? project(add(center, scale(adapter.plane(center).right, shape.radiusAngstrom!))) : undefined;
      function wallGhost(phase: 'target' | 'moving', fraction: number) {
        const at = targetCenter ? add(center, scale(subtract(targetCenter, center), fraction)) : center;
        const ghostWall = targetRadius !== undefined && shape.radiusAngstrom !== undefined
          ? { ...shape, radiusAngstrom: shape.radiusAngstrom + fraction * (targetRadius - shape.radiusAngstrom) } : shape;
        return <g className="fingertip-motion-ghost" data-ghost={phase} data-target-center={at.join(',')}
          data-target-radius={ghostWall.radiusAngstrom} aria-hidden="true">
          {(phase === 'target' && contours?.target || canvasWallOverlayPaths(structure, ghostWall, at, direction!, size)).map((path, i) =>
            <path key={i} d={formatPath(path.points, path.closed)} />)}
        </g>;
      }
      return object(ref, wall.label, <>
        <defs><marker id={markerId} markerWidth="8" markerHeight="7" refX="7" refY="3.5" orient="auto">
          <path fill="currentColor" d="M0 0L8 3.5L0 7Z"/>
        </marker></defs>
        {showTarget && wallGhost('target', 1)}
        {showMotion && progress < 1 && wallGhost('moving', progress)}
        {snapped && <circle className="fingertip-snap-target" data-testid="wall-snap-atom" cx={snapped.x} cy={snapped.y} r={10} aria-hidden="true" />}
        {paths.map((path, i) => <path key={i} data-grab="center" className={props.native3D ? 'fingertip-wall-shape is-native-hit' : 'fingertip-wall-shape'} data-wall-center={center.join(',')} data-wall-radius={shape.radiusAngstrom} d={formatPath(path.points, path.closed)} />)}
        {showDirection && !props.native3D && <line {...line(from, to)} className="fingertip-wall-direction" markerEnd={'url(#' + markerId + ')'} />}
        {hasHandles && <circle cx={from.x} cy={from.y} r={4.5} className="fingertip-object-handle" data-grab="center" />}
        {hasHandles && showDirection && wall.directionEditable !== false && <circle cx={to.x} cy={to.y} r={6.5} className="fingertip-object-handle" data-grab="direction" />}
        {edge && <circle cx={edge.x} cy={edge.y} r={5} className="fingertip-object-handle" data-grab="radius"><title>拖动调整初始半径</title></circle>}
        <PillLabel x={from.x + 12} y={from.y - 10} text={wall.label} grab="center"/>
      </>, (mode, start) => {
        if (mode === 'direction') return directionEdit(direction, end, start, shaft);
        const plane: DragPlane = adapter.plane(center);
        if (mode === 'radius' && wall.radiusAngstrom !== undefined) {
          const initialRadius = wall.radiusAngstrom;
          return screen => {
            const radiusAngstrom = initialRadius + dot(canvasDragDelta(plane, start, screen), plane.right);
            return { radiusAngstrom: radiusAngstrom > 0 ? radiusAngstrom : initialRadius };
          };
        }
        const snap = wall.shape === 'plane' && wall.snapToAtoms ? wallAtomSnap(structure, wall, direction, plane, start) : undefined;
        return screen => {
          const center = canvasShiftWall(wall, direction, canvasDragDelta(plane, start, screen), plane);
          return snap ? snap(center) : { center };
        };
      }, color, wall.scene);
    });
    const arrows = (options.arrows ?? []).map((arrow, index) => {
      const ref: CanvasObjectRef = { kind: 'arrow', id: arrow.id };
      const group = groupsById.get(arrow.groupId);
      const origin = arrow.centroid ?? group?.center;
      const edit = preview && matches(preview.ref, ref) ? preview.value : undefined;
      const storedVisual = arrowVisualLengths.current.get(arrow.id);
      const activeVisual = storedVisual && (arrow.travelAngstrom === undefined || storedVisual.forTravel === arrow.travelAngstrom)
        ? storedVisual.length : undefined;
      const resolved = origin ? resolveArrowGeometry(arrow, origin, span, edit, activeVisual) : undefined;
      if (!origin || !resolved) return null;
      const { direction, length, end } = resolved;
      const coneStart = canvasLine(origin, direction, length * 0.65)[1];
      const [from, coneFrom, to] = projectMany([origin, coneStart, end]);
      const travel = edit?.travelAngstrom ?? arrow.travelAngstrom;
      const showTarget = options.motionPreview && travel !== undefined && travel !== 0;
      const target = showTarget ? project(add(origin, scale(direction, travel))) : undefined;
      const color = fingertipObjectColor(arrow.id, arrow.color), markerId = marker + '-arrow-' + index;
      function groupGhost(phase: 'target' | 'moving', fraction: number) {
        const members = group?.members;
        if (!members) return null;
        const shift = scale(direction!, travel! * fraction);
        const ghosts = projectMany(members.positions.map(position => add(position, shift)));
        return <g className="fingertip-motion-ghost" data-ghost={phase} data-target-centroid={add(origin!, shift).join(',')} aria-hidden="true">
          {group.bonds.map(({ i, j }) => <line key={i + '-' + j} {...line(ghosts[i], ghosts[j])} />)}
          {ghosts.map((p, i) => <circle key={members.atomIds[i]} cx={p.x} cy={p.y}
            r={structure.atoms[members.indices[i]].element === 'H' ? 5 : 8} />)}
        </g>;
      }
      return object(ref, arrow.label, <>
        <defs><marker id={markerId} markerWidth="8" markerHeight="7" refX="7" refY="3.5" orient="auto">
          <path fill="currentColor" d="M0 0L8 3.5L0 7Z"/>
        </marker></defs>
        {target && groupGhost('target', 1)}
        {target && animate && animatedArrow?.id === arrow.id && progress < 1 && groupGhost('moving', progress)}
        <line {...line(from, to)} className="fingertip-arrow-hit" />
        <line {...line(coneFrom, to)} className="fingertip-arrow-tip-hit" data-grab="tip" />
        <line {...line(from, to)} className={props.native3D ? 'fingertip-force-arrow is-native-hit' : 'fingertip-force-arrow'} data-arrow-origin={origin.join(',')} markerEnd={props.native3D ? undefined : 'url(#' + markerId + ')'} />
        <circle cx={to.x} cy={to.y} r={7.5} className="fingertip-object-handle fingertip-arrow-tip-handle" data-grab="direction"><title>自由拖动转向与拉长 · Shift 仅旋转 · Alt 仅伸缩</title></circle>
        <PillLabel x={to.x + 18} y={to.y + 20} text={arrow.label}/>
      </>, (mode, start) => {
        if (mode === 'direction' || mode === 'tip') {
          const plane = adapter.plane(end);
          const startDir = direction;
          const startLen = length;
          const startTravel = arrow.travelAngstrom;
          const maxLength = Math.max(24, span * 6);
          return (screen, modifiers) => {
            const dragged = canvasDragArrowTip(startDir, startLen, plane, start, screen, {
              lockLength: modifiers?.shiftKey,
              lockDirection: modifiers?.altKey,
              maxLength,
            });
            if (startTravel !== undefined && !modifiers?.shiftKey) {
              const deltaLen = dragged.length - startLen;
              const rawNext = startTravel >= 0
                ? Math.max(0.05, startTravel + deltaLen)
                : startTravel + deltaLen;
              const nextTravel = Number(rawNext.toFixed(3));
              return { direction: dragged.direction, travelAngstrom: nextTravel, visualLengthAngstrom: dragged.length };
            }
            return { direction: dragged.direction, visualLengthAngstrom: dragged.length };
          };
        }
        if (mode === 'travel' && travel !== undefined) {
          const plane = adapter.plane(add(origin, scale(direction, travel)));
          return screen => ({ travelAngstrom: travel + canvasAxialDrag(direction, canvasDragDelta(plane, start, screen), plane) });
        }
        return directionEdit(direction, end, start, length);
      }, color);
    });
    const labels = groups.map(group => {
      const forGroup = options.arrows?.filter(arrow => arrow.groupId === group.id) ?? [];
      const highlighted = forGroup.find(arrow => selectedArrow?.id === arrow.id);
      const colors = (highlighted ? [highlighted] : forGroup).map(arrow => fingertipObjectColor(arrow.id, arrow.color));
      const markerColors = colors.length ? colors : [fingertipObjectColor(group.id, group.color)];
      const members = group.members;
      const points = members ? projectMany(members.positions) : [];
      const elements = members?.indices.map(index => structure.atoms[index].element) ?? [];
      const atomRadius = props.atomRadius;
      let edges: ScreenPoint[] | undefined;
      if (atomRadius && members && points.length) {
        const right = adapter.plane(group.center).right;
        edges = projectMany(members.positions.map((position, index) => add(position, scale(right, atomRadius(elements[index])))));
      }
      const radii = points.map((p, i) => Math.max(elements[i] === 'H' ? 6 : 9,
        edges ? Math.hypot(edges[i].x - p.x, edges[i].y - p.y) + 3 : 0));
      const ref: CanvasObjectRef = { kind: 'group', id: group.id };
      return object(ref, group.label, <>
        <g className="fingertip-atom-rings" aria-hidden="true">
          {points.map((p, i) => markerColors.map((color, ring) => <circle key={i + ':' + ring}
            cx={p.x} cy={p.y} r={radii[i] + ring * 2.5}
            stroke={color} />))}
        </g>
        {forGroup.map((arrow, i) => <circle key={arrow.id} cx={group.point.x + 10 + i * 9} cy={group.point.y - 19} r={3}
          fill={fingertipObjectColor(arrow.id, arrow.color)} />)}
        <PillLabel className="fingertip-group-label" x={group.point.x + 12} y={group.point.y - (forGroup.length ? 26 : 11)} text={group.label}/>
      </>, undefined, markerColors[0]);
    });
    const springNodes = springs.map(spring => {
      const ref: CanvasObjectRef = { kind: 'spring', id: spring.id };
      const edit = spring.scene !== 'frame' && preview && matches(preview.ref, ref) ? preview.value : undefined;
      if (spring.mode === 'per-atom') {
        const marks = projectMany(spring.positions).map((point, index) =>
          <g key={spring.atomIds[index]} transform={`translate(${point.x},${point.y})`} data-spring-site={spring.atomIds[index]}>
            <circle r={7} fill="none" stroke="currentColor" strokeWidth={1.3} strokeDasharray="3 2"/>
            <path d="M4,-7v-2a2,2 0 0 1 4,0v2 M3,-7h6v4H3z" fill="none" stroke="currentColor" strokeWidth={1.2}/>
          </g>);
        return object(ref, spring.label, <>{marks}</>, undefined, spring.color, spring.scene);
      }
      const anchor = edit?.anchor ?? spring.anchor;
      if (!anchor) return null;
      const [from, to] = projectMany([spring.center, anchor]);
      const path = springPath(from, to);
      return object(ref, spring.label, <>
        <path className="fingertip-spring-hit" d={path} />
        <path className="fingertip-spring-line" d={path} />
        {spring.scene !== 'frame' && options.objectsEditable !== false && <circle cx={to.x} cy={to.y} r={6} className="fingertip-object-handle" data-grab="anchor" />}
        <PillLabel x={to.x + 12} y={to.y - 7} text={spring.label} grab="anchor"/>
      </>, (_, start) => {
        const plane = adapter.plane(anchor);
        return screen => ({ anchor: add(anchor, canvasDragDelta(plane, start, screen)) });
      }, spring.color, spring.scene);
    });
    const measurementNodes = measurements.map(measurement => {
      const ref: CanvasObjectRef = { kind: 'measurement', id: measurement.id };
      const firstPath = measurement.paths[0];
      const labelPoint = project(scale(add(firstPath[0], firstPath[firstPath.length - 1]), .5));
      return object(ref, measurement.label, <>
        {measurement.paths.map((path, i) => <path key={i} className="fingertip-measurement-line" d={formatPath(path, false)} />)}
        <text x={labelPoint.x + 6} y={labelPoint.y - 7}>{measurement.label}</text>
      </>, undefined, measurement.color);
    });
    const guide = drag && <DragFollowGuide drag={drag} structure={structure} fallback={options.dragCentroid}
      project={projectMany} marker={marker} />;
    content = <>{walls}{arrows}{labels}{springNodes}{measurementNodes}{guide}</>;
  } catch {
    // Wait for the renderer's next projection publication after a transient
    // context loss or zero-size resize; the viewport owns its error status.
    return null;
  }

  return <svg className="fingertip-canvas-overlay" data-testid="fingertip-canvas-overlay" data-editable={editable && !props.busy}
    data-can-edit={options.objectsEditable !== false} data-dragging={held ? 'true' : undefined} data-projection-version={effectiveProjectionVersion} viewBox={'0 0 ' + width + ' ' + height}>
    <defs>
      <marker id={marker + '-follow'} markerWidth="8" markerHeight="7" refX="7" refY="3.5" orient="auto">
        <path className="fingertip-head-follow" d="M0 0L8 3.5L0 7Z" />
      </marker>
    </defs>
    {content}
  </svg>;
}
