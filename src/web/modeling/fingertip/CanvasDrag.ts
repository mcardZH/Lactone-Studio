import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, RefObject } from 'react';
import type { Structure, Vector3 } from '../../../core/types';
import type { PickResult, ScreenPoint } from '../../../modeling/contracts';
import { createLatestMoveScheduler } from '../viewport-move-scheduler';
import { add, type DragPlane } from '../render/geometry';
import { canvasDragDelta, canvasDragMembers, canvasResolveMembers, type CanvasMembers, type FingertipCanvasOptions } from './CanvasGeometry';

interface CanvasDragContext {
  owner: string;
  enabled: boolean;
  options?: FingertipCanvasOptions;
  selection: readonly string[];
  frozenIds: readonly string[];
  onError(cause: unknown): void;
}
interface CanvasDragPointer {
  pointerId: number;
  element: HTMLDivElement;
  token: string;
  owner: string;
  callbacks: FingertipCanvasOptions;
  members: CanvasMembers;
  plane: DragPlane;
  press: ScreenPoint;
  target: Vector3;
}
export interface CanvasDragPresentation {
  members: CanvasMembers;
  target: Vector3;
}
export interface CanvasDragSignal {
  getSnapshot(): CanvasDragPresentation | null;
  subscribe(listener: () => void): () => void;
  isActive(): boolean;
}

function createDragPresentation() {
  let current: CanvasDragPresentation | null = null;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => current,
    isActive: () => current !== null,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    publish(value: CanvasDragPresentation | null) {
      if (current === value) return;
      current = value;
      for (const listener of listeners) listener();
    },
  };
}
const textEditable = (target: EventTarget | null) => Boolean((target as Element | null)?.closest?.(
  'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="combobox"],[role="spinbutton"]',
));

export function useCanvasDrag(surface: RefObject<HTMLDivElement | null>, context: CanvasDragContext) {
  const latest = useRef(context);
  latest.current = context;
  const pointer = useRef<CanvasDragPointer | null>(null);
  const [presentation] = useState(createDragPresentation);
  const [moves] = useState(() => createLatestMoveScheduler<ScreenPoint>(
    callback => (surface.current?.ownerDocument.defaultView ?? window).requestAnimationFrame(callback),
    id => (surface.current?.ownerDocument.defaultView ?? window).cancelAnimationFrame(id),
    update,
  ));

  function finish(pointerId?: number, reason: 'release' | 'cancel' = 'cancel') {
    const owned = pointer.current;
    if (!owned || pointerId !== undefined && pointerId !== owned.pointerId) return false;
    moves.cancel();
    pointer.current = null;
    presentation.publish(null);
    if (owned.element.hasPointerCapture?.(owned.pointerId)) owned.element.releasePointerCapture(owned.pointerId);
    try { owned.callbacks.onDragEnd?.(owned.token, reason); } catch (cause) { latest.current.onError(cause); }
    return true;
  }

  function update(screen: ScreenPoint) {
    const owned = pointer.current, current = latest.current;
    if (!owned) return;
    if (!current.enabled || owned.owner !== current.owner || owned.callbacks.isDragCurrent?.(owned.token) === false) { finish(); return; }
    const target = add(owned.plane.origin, canvasDragDelta(owned.plane, owned.press, screen));
    if (target.every((value, index) => value === owned.target[index])) return;
    owned.target = target;
    presentation.publish({ members: owned.members, target });
    try { owned.callbacks.onDragTarget?.(owned.token, target, { x: screen.x - owned.press.x, y: screen.y - owned.press.y }); }
    catch (cause) { finish(); current.onError(cause); }
  }

  useLayoutEffect(() => {
    if (pointer.current && (!context.enabled || pointer.current.owner !== context.owner)) finish();
  }, [context.enabled, context.owner]);
  useLayoutEffect(() => {
    const owned = pointer.current;
    if (owned && context.options?.isDragCurrent?.(owned.token) === false) finish();
  }, [context.options]);
  useEffect(() => {
    const node = surface.current, win = node?.ownerDocument.defaultView;
    if (!node || !win || !context.enabled) return;
    const down = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) cancel();
    };
    const up = (event: KeyboardEvent) => {
      if (event.key === 'Control') finish(undefined, 'release');
    };
    const cancel = () => { finish(); };
    const releasePointer = (event: PointerEvent) => {
      if (pointer.current?.pointerId === event.pointerId && !(event.buttons & 4)) finish(event.pointerId, 'release');
    };
    const focus = (event: FocusEvent) => { if (textEditable(event.target)) cancel(); };
    win.addEventListener('keydown', down, true);
    win.addEventListener('keyup', up, true);
    win.addEventListener('pointerup', releasePointer, true);
    win.addEventListener('blur', cancel);
    win.addEventListener('pagehide', cancel);
    node.ownerDocument.addEventListener('focusin', focus);
    return () => {
      win.removeEventListener('keydown', down, true);
      win.removeEventListener('keyup', up, true);
      win.removeEventListener('pointerup', releasePointer, true);
      win.removeEventListener('blur', cancel);
      win.removeEventListener('pagehide', cancel);
      node.ownerDocument.removeEventListener('focusin', focus);
      cancel();
    };
  }, [surface, moves, context.enabled]);

  function begin(event: ReactPointerEvent<HTMLDivElement>, hit: PickResult, resolvePlane: (position: Vector3) => DragPlane,
    structure: Structure, shownOptions?: FingertipCanvasOptions) {
    const current = latest.current;
    const callbacks = shownOptions?.ownerKey === current.options?.ownerKey && shownOptions?.canRegrabDisplayed?.()
      ? shownOptions : current.options;
    if (!current.enabled || !callbacks?.onDragBegin || event.button !== 1 || !event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return false;
    event.preventDefault();
    const activeEl = surface.current?.ownerDocument?.activeElement as HTMLElement | null | undefined;
    if (activeEl && activeEl.tagName === 'BUTTON') activeEl.blur?.();
    if (callbacks.observedAtoms && callbacks.observedAtoms !== structure.atoms) return true;
    const chosen = canvasDragMembers(callbacks, current.selection, hit, current.frozenIds);
    const resolved = canvasResolveMembers(structure, chosen);
    if (!resolved) {
      const blocked = new Set([...current.frozenIds, ...(callbacks.frozenAtomIds ?? [])]);
      if (hit.kind === 'atom' && blocked.has(hit.atomId)) {
        current.onError(new Error('该原子已冻结，请对准未冻结原子拖动，或先解除冻结。'));
      } else {
        current.onError(new Error('请将鼠标对准目标原子再按 Ctrl + 鼠标中键拖动，或先用 R 选区指定抓手。'));
      }
      return true;
    }
    const { atomIds, images, centroid } = resolved;
    const plane = resolvePlane(centroid);
    const token = callbacks.onDragBegin({ atomIds, images, centroid, target: centroid });
    if (token === null) return true;
    const element = event.currentTarget;
    const members = { atomIds, images };
    pointer.current = { pointerId: event.pointerId, element, token, owner: current.owner, callbacks, members, plane,
      press: { x: event.clientX, y: event.clientY }, target: centroid };
    try { element.setPointerCapture(event.pointerId); }
    catch (cause) { finish(event.pointerId); throw cause; }
    presentation.publish({ members, target: centroid });
    return true;
  }

  function move(event: ReactPointerEvent<HTMLDivElement>) {
    const owned = pointer.current;
    if (!owned) return false;
    if (owned.pointerId !== event.pointerId) return true;
    if (!(event.buttons & 4) || !event.ctrlKey) { finish(event.pointerId, 'release'); return true; }
    moves.schedule({ x: event.clientX, y: event.clientY });
    return true;
  }
  const signal: CanvasDragSignal = presentation;
  return { pointer, presentation: signal, finish, begin, move };
}
