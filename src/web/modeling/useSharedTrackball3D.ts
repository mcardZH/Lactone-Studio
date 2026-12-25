import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject, type WheelEvent as ReactWheelEvent } from 'react';
import type { Vector3 } from '../../core/types';
import {
  CAMERA_ROTATION_DEGREES_PER_PIXEL,
  orientObjectView,
  projectPhysicalAxes,
  rotateObjectViewStep,
  rotateScreenView,
  type PhysicalAxisProjection,
  type ScreenViewDirection,
  type ViewFrame,
} from './render/camera';

/** Authoritative ES 3Dmol/WebGL camera view tuple: `[tx, ty, tz, zoom, qx, qy, qz, qw]`. */
export type CameraView = [number, number, number, number, number, number, number, number];

export function identityCameraView(): CameraView {
  return [0, 0, 0, 0, 0, 0, 0, 1];
}

export interface SharedTrackball3DState {
  view: CameraView;
  dragging: boolean;
  gesture: 'none' | 'rotate' | 'pan';
}

export interface SharedTrackball3DOptions {
  /** Initial view tuple (defaults to `identityCameraView()`). */
  initialView?: CameraView;
  /** Optional sensitivity multiplier over ES `CAMERA_ROTATION_DEGREES_PER_PIXEL` (`0.4` deg/px; default `1`). */
  rotationScale?: number;
  /** Optional rotation pivot in model coordinates (default `[0, 0, 0]`). */
  pivot?: Vector3;
  /** World-space pan sensitivity factor per pixel (scaled automatically with zoom). */
  panSensitivity?: number;
  /** Wheel zoom sensitivity factor. */
  zoomSensitivity?: number;
  minZoom?: number;
  maxZoom?: number;
  /** Smooth inertial damping factor in `[0, 0.92]` (default `0.84`; set `0` to disable inertia). */
  damping?: number;
  /** Optional external callback fired whenever the camera view updates. */
  onChange?(view: CameraView): void;
  /** Optional target element ref when caller keeps its own ref alongside `{...bind}`. */
  targetRef?: RefObject<HTMLElement | SVGElement | null>;
  /**
   * When `false`, skip React `setState` on every camera frame so WebGL2/Canvas2D viewers can drive
   * 60 FPS rendering directly via `controller.subscribe(...)` with zero React re-renders (default `true`).
   */
  syncReactState?: boolean;
}

export interface SharedTrackball3DController {
  readonly degreesPerPixel: number;
  getState(): SharedTrackball3DState;
  setView(next: CameraView): void;
  rotateByPixels(dx: number, dy: number): CameraView;
  panByPixels(dx: number, dy: number): CameraView;
  zoomByWheel(deltaY: number): CameraView;
  orient(frame: ViewFrame): CameraView;
  step(direction: ScreenViewDirection): CameraView;
  projectAxes(): PhysicalAxisProjection[];
  reset(): CameraView;
  subscribe(listener: (state: SharedTrackball3DState) => void): () => void;
  dispose(): void;
}

function toCameraView(raw: readonly number[]): CameraView {
  return [
    raw[0] ?? 0,
    raw[1] ?? 0,
    raw[2] ?? 0,
    raw[3] ?? 0,
    raw[4] ?? 0,
    raw[5] ?? 0,
    raw[6] ?? 0,
    raw[7] ?? 1,
  ];
}

/**
 * Pure, renderer-agnostic 3D trackball controller sharing 100% of ES main viewport quaternion math
 * (`src/web/modeling/render/camera.ts` — `rotateScreenView`, `CAMERA_ROTATION_DEGREES_PER_PIXEL = 0.4`,
 * right/middle drag pan, wheel zoom, smooth damping).
 *
 * Reusable across 3D Brillouin zones, 3D Fermi surfaces, crystal previews, and appearance dialogs so
 * no panel ever invents private Euler-angle canvas rotation (DEC-35 / J-14 F4).
 */
export function createSharedTrackball3DController(
  options: SharedTrackball3DOptions = {},
): SharedTrackball3DController {
  const initial = toCameraView(options.initialView ?? identityCameraView());
  const rotationScale =
    options.rotationScale !== undefined && Number.isFinite(options.rotationScale) && options.rotationScale > 0
      ? options.rotationScale
      : 1;
  const pivot: Vector3 = options.pivot ?? [0, 0, 0];
  const panSensitivity = options.panSensitivity ?? 0.012;
  const zoomSensitivity = options.zoomSensitivity ?? 0.0014;
  const minZoom = options.minZoom ?? -80;
  const maxZoom = options.maxZoom ?? 80;
  const damping = Math.max(0, Math.min(0.92, options.damping ?? 0.84));

  let state: SharedTrackball3DState = {
    view: toCameraView(initial),
    dragging: false,
    gesture: 'none',
  };
  let velocityX = 0;
  let velocityY = 0;
  let rafId: number | null = null;
  const listeners = new Set<(next: SharedTrackball3DState) => void>();

  const emit = () => {
    options.onChange?.(toCameraView(state.view));
    for (const listener of listeners) listener(state);
  };

  const stopInertia = () => {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
    }
    rafId = null;
    velocityX = 0;
    velocityY = 0;
  };

  const stepInertia = () => {
    rafId = null;
    if (damping <= 0 || state.dragging) return;
    if (Math.hypot(velocityX, velocityY) < 0.08) {
      velocityX = 0;
      velocityY = 0;
      return;
    }
    state = {
      ...state,
      view: toCameraView(rotateScreenView(state.view, velocityX * rotationScale, velocityY * rotationScale)),
    };
    velocityX *= damping;
    velocityY *= damping;
    emit();
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(stepInertia);
    }
  };

  const controller = {
    degreesPerPixel: CAMERA_ROTATION_DEGREES_PER_PIXEL * rotationScale,
    getState: () => state,
    setView(next: CameraView) {
      stopInertia();
      state = { ...state, view: toCameraView(next) };
      emit();
    },
    rotateByPixels(dx: number, dy: number) {
      if (!Number.isFinite(dx) || !Number.isFinite(dy)) return state.view;
      velocityX = dx;
      velocityY = dy;
      state = {
        ...state,
        view: toCameraView(rotateScreenView(state.view, dx * rotationScale, dy * rotationScale)),
      };
      emit();
      return state.view;
    },
    panByPixels(dx: number, dy: number) {
      if (!Number.isFinite(dx) || !Number.isFinite(dy)) return state.view;
      const zoomScale = Math.max(0.25, 1 - state.view[3] * 0.012);
      const next = toCameraView(state.view);
      next[0] += dx * panSensitivity * zoomScale;
      next[1] -= dy * panSensitivity * zoomScale;
      state = { ...state, view: next };
      emit();
      return state.view;
    },
    zoomByWheel(deltaY: number) {
      if (!Number.isFinite(deltaY) || deltaY === 0) return state.view;
      const next = toCameraView(state.view);
      next[3] = Math.max(minZoom, Math.min(maxZoom, next[3] - deltaY * zoomSensitivity * 12));
      state = { ...state, view: next };
      emit();
      return state.view;
    },
    orient(frame: ViewFrame) {
      stopInertia();
      state = { ...state, view: toCameraView(orientObjectView(state.view, frame, pivot)) };
      emit();
      return state.view;
    },
    step(direction: ScreenViewDirection) {
      stopInertia();
      state = { ...state, view: toCameraView(rotateObjectViewStep(state.view, direction, pivot)) };
      emit();
      return state.view;
    },
    projectAxes() {
      return projectPhysicalAxes(state.view);
    },
    reset() {
      stopInertia();
      state = { view: toCameraView(initial), dragging: false, gesture: 'none' };
      emit();
      return state.view;
    },
    subscribe(listener: (next: SharedTrackball3DState) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      stopInertia();
      listeners.clear();
    },
    _startInertia() {
      if (damping > 0 && Math.hypot(velocityX, velocityY) >= 0.35 && typeof requestAnimationFrame === 'function') {
        if (rafId !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
        rafId = requestAnimationFrame(stepInertia);
      }
    },
    _setGesture(gesture: SharedTrackball3DState['gesture']) {
      if (gesture !== 'none' && rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      state = { ...state, gesture, dragging: gesture !== 'none' };
      for (const listener of listeners) listener(state);
    },
  };

  return controller;
}

type InternalController = SharedTrackball3DController & {
  _startInertia?: () => void;
  _setGesture?: (gesture: SharedTrackball3DState['gesture']) => void;
};

/**
 * React hook binding ES native trackball quaternion rotation, right/middle-button pan, and wheel zoom
 * to any secondary 3D canvas/viewport (3D Brillouin zone, 3D Fermi surface, crystal preview).
 */
export function useSharedTrackball3D(options: SharedTrackball3DOptions = {}) {
  const onChangeRef = useRef(options.onChange);
  onChangeRef.current = options.onChange;
  const syncReactState = options.syncReactState !== false;
  const syncReactStateRef = useRef(syncReactState);
  syncReactStateRef.current = syncReactState;

  const controllerRef = useRef<InternalController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createSharedTrackball3DController({
      ...options,
      onChange: (next) => onChangeRef.current?.(next),
    }) as InternalController;
  }

  const [state, setState] = useState<SharedTrackball3DState>(() => controllerRef.current!.getState());
  const dragRef = useRef<{
    pointerId: number;
    gesture: 'rotate' | 'pan';
    lastX: number;
    lastY: number;
  } | null>(null);
  const wheelAttachedRef = useRef(false);
  const wheelCleanupRef = useRef<(() => void) | null>(null);
  const attachedNodeRef = useRef<HTMLElement | SVGElement | null>(null);

  const attachTarget = useCallback((node: HTMLElement | SVGElement | null) => {
    if (attachedNodeRef.current === node) return;
    wheelCleanupRef.current?.();
    wheelCleanupRef.current = null;
    attachedNodeRef.current = node;
    wheelAttachedRef.current = false;
    if (!node) return;
    const style = (node as HTMLElement).style;
    if (style) {
      if (!style.overscrollBehavior) style.overscrollBehavior = 'contain';
      if (!style.touchAction) style.touchAction = 'none';
    }
    const handleNativeWheel = (event: WheelEvent) => {
      event.preventDefault();
      event.stopPropagation();
      controllerRef.current?.zoomByWheel(event.deltaY);
    };
    node.addEventListener('wheel', handleNativeWheel as EventListener, { passive: false });
    wheelAttachedRef.current = true;
    wheelCleanupRef.current = () => {
      node.removeEventListener('wheel', handleNativeWheel as EventListener);
      wheelAttachedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const externalNode = options.targetRef?.current ?? null;
    if (externalNode) attachTarget(externalNode);
  }, [options.targetRef, attachTarget]);

  useEffect(() => {
    const ctrl = controllerRef.current!;
    const unsub = ctrl.subscribe((next) => {
      if (syncReactStateRef.current) setState(next);
    });
    return () => {
      unsub();
      wheelCleanupRef.current?.();
      wheelCleanupRef.current = null;
      attachedNodeRef.current = null;
      ctrl.dispose();
    };
  }, []);

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLElement | SVGElement>) => {
    const isPan = event.button === 1 || event.button === 2 || (event.button === 0 && event.shiftKey);
    const isRotate = event.button === 0 && !event.shiftKey;
    if (!isRotate && !isPan) return;
    event.preventDefault();
    const gesture = isPan ? 'pan' : 'rotate';
    dragRef.current = { pointerId: event.pointerId, gesture, lastX: event.clientX, lastY: event.clientY };
    controllerRef.current?._setGesture?.(gesture);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }, []);

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLElement | SVGElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    event.preventDefault();
    const dx = event.clientX - active.lastX;
    const dy = event.clientY - active.lastY;
    active.lastX = event.clientX;
    active.lastY = event.clientY;
    if (!dx && !dy) return;
    if (active.gesture === 'pan') controllerRef.current?.panByPixels(dx, dy);
    else controllerRef.current?.rotateByPixels(dx, dy);
  }, []);

  const finishPointer = useCallback((event: ReactPointerEvent<HTMLElement | SVGElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    const wasRotate = active.gesture === 'rotate';
    controllerRef.current?._setGesture?.('none');
    if (wasRotate) controllerRef.current?._startInertia?.();
  }, []);

  const onWheel = useCallback((event: ReactWheelEvent<HTMLElement | SVGElement>) => {
    if (wheelAttachedRef.current) return;
    controllerRef.current?.zoomByWheel(event.deltaY);
  }, []);

  const onContextMenu = useCallback((event: { preventDefault(): void }) => {
    event.preventDefault();
  }, []);

  const ctrl = controllerRef.current;
  return {
    view: state.view,
    dragging: state.dragging,
    gesture: state.gesture,
    controller: ctrl as SharedTrackball3DController,
    attachTarget,
    reset: () => ctrl.reset(),
    orient: (frame: ViewFrame) => ctrl.orient(frame),
    step: (direction: ScreenViewDirection) => ctrl.step(direction),
    projectAxes: () => ctrl.projectAxes(),
    bind: {
      ref: attachTarget,
      onPointerDown,
      onPointerMove,
      onPointerUp: finishPointer,
      onPointerCancel: finishPointer,
      onLostPointerCapture: finishPointer,
      onWheel,
      onContextMenu,
    },
  };
}
