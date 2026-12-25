type IdleHandle = number;

type IdleWindow = Window & {
  requestIdleCallback?(callback: () => void, options?: { timeout?: number }): IdleHandle;
  cancelIdleCallback?(handle: IdleHandle): void;
};

interface PointerIdleState {
  pressed: boolean;
  lastReleaseAt: number;
  waiters: Set<() => void>;
}

const pointerStates = new WeakMap<Window, PointerIdleState>();

function readClock(ownerWindow: Window): number {
  return typeof ownerWindow.performance?.now === 'function' ? ownerWindow.performance.now() : Date.now();
}

function getPointerIdleState(ownerWindow: Window): PointerIdleState {
  const existing = pointerStates.get(ownerWindow);
  if (existing) return existing;
  const state: PointerIdleState = {
    pressed: false,
    lastReleaseAt: -Infinity,
    waiters: new Set(),
  };
  const notifyReleased = () => {
    state.lastReleaseAt = readClock(ownerWindow);
    if (state.waiters.size === 0) return;
    const snapshot = [...state.waiters];
    state.waiters.clear();
    for (const waiter of snapshot) waiter();
  };
  const syncButtons = (event: Event) => {
    const buttons = (event as PointerEvent).buttons;
    const nextPressed = typeof buttons === 'number' ? buttons > 0 : event.type === 'pointerdown';
    const wasPressed = state.pressed;
    state.pressed = nextPressed;
    if (wasPressed && !nextPressed) notifyReleased();
  };
  const forceRelease = () => {
    const wasPressed = state.pressed;
    state.pressed = false;
    if (wasPressed) notifyReleased();
  };
  if (typeof ownerWindow.addEventListener === 'function') {
    ownerWindow.addEventListener('pointerdown', syncButtons, { capture: true, passive: true });
    ownerWindow.addEventListener('pointermove', syncButtons, { capture: true, passive: true });
    ownerWindow.addEventListener('pointerup', syncButtons, { capture: true, passive: true });
    ownerWindow.addEventListener('pointercancel', forceRelease, { capture: true, passive: true });
    ownerWindow.addEventListener('blur', forceRelease, { passive: true });
    ownerWindow.document?.addEventListener?.('visibilitychange', () => {
      if (ownerWindow.document?.hidden) forceRelease();
    }, { passive: true });
  }
  pointerStates.set(ownerWindow, state);
  return state;
}

export interface PointerIdleScheduleOptions {
  minDelayMs?: number;
  bootQuietUntilMs?: number;
  settleAfterPointerMs?: number;
  idleTimeoutMs?: number;
  ownerWindow?: Window;
}

/**
 * Schedules non-urgent background IPC / prewarm work so it never competes with:
 * 1. The initial cold-start render & WebGL canvas mount (`bootQuietUntilMs`);
 * 2. Active mouse / pointer dragging (`pointerdown` .. `pointerup + settleAfterPointerMs`).
 */
export function scheduleWhenPointerIdle(
  callback: () => void,
  options?: PointerIdleScheduleOptions,
): () => void {
  const ownerWindow = (options?.ownerWindow ?? (typeof window !== 'undefined' ? window : undefined)) as IdleWindow | undefined;
  if (!ownerWindow) return () => {};

  const state = getPointerIdleState(ownerWindow);
  const settleAfterPointerMs = Math.max(0, options?.settleAfterPointerMs ?? 400);
  const idleTimeoutMs = Math.max(50, options?.idleTimeoutMs ?? 600);
  const elapsed = readClock(ownerWindow);
  const bootRemaining = options?.bootQuietUntilMs && Number.isFinite(elapsed)
    ? Math.max(0, Math.ceil(options.bootQuietUntilMs - elapsed))
    : 0;
  const initialDelay = Math.max(0, options?.minDelayMs ?? 0, bootRemaining);

  let disposed = false;
  let timer: number | undefined;
  let idleHandle: IdleHandle | undefined;
  let releaseWaiter: (() => void) | undefined;

  const clearPending = () => {
    if (timer !== undefined) {
      ownerWindow.clearTimeout(timer);
      timer = undefined;
    }
    if (idleHandle !== undefined) {
      ownerWindow.cancelIdleCallback?.(idleHandle);
      idleHandle = undefined;
    }
    if (releaseWaiter) {
      state.waiters.delete(releaseWaiter);
      releaseWaiter = undefined;
    }
  };

  const tryDispatch = () => {
    clearPending();
    if (disposed) return;
    if (state.pressed) {
      releaseWaiter = () => {
        releaseWaiter = undefined;
        if (disposed) return;
        timer = ownerWindow.setTimeout(tryDispatch, settleAfterPointerMs);
      };
      state.waiters.add(releaseWaiter);
      return;
    }
    const sinceRelease = readClock(ownerWindow) - state.lastReleaseAt;
    if (sinceRelease < settleAfterPointerMs) {
      timer = ownerWindow.setTimeout(tryDispatch, Math.max(16, Math.ceil(settleAfterPointerMs - sinceRelease)));
      return;
    }
    if (typeof ownerWindow.requestIdleCallback === 'function') {
      idleHandle = ownerWindow.requestIdleCallback(() => {
        idleHandle = undefined;
        if (disposed) return;
        if (state.pressed || readClock(ownerWindow) - state.lastReleaseAt < settleAfterPointerMs) {
          tryDispatch();
          return;
        }
        callback();
      }, { timeout: idleTimeoutMs });
      return;
    }
    callback();
  };

  timer = ownerWindow.setTimeout(tryDispatch, initialDelay);
  return () => {
    disposed = true;
    clearPending();
  };
}
