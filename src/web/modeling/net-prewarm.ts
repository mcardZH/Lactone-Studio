import { useEffect, useSyncExternalStore } from 'react';
import { isPesNetMethod } from '../../modeling/pes/contracts';
import { defaultNetDevice } from './tool-session';
import { scheduleWhenPointerIdle } from './startup-idle-gate';

const GPU_PREWARM_KEY = 'es.net-gpu-prewarm.v1';
const GPU_PREWARM_EVENT = 'es:net-gpu-prewarm-changed';

export interface NetPrewarmRequest {
  method: string;
  device?: 'gpu' | 'cpu';
  multiplicity?: number;
  periodic?: boolean;
  solvation?: unknown;
  dispersion?: unknown;
  mode?: 'runtime-files' | 'with-weights';
  allowGpuWake?: boolean;
}

export interface NetPrewarmResult {
  state: 'ready' | 'deferred' | 'skipped';
  mode?: string;
  reason?: string;
  filesRead?: number;
  bytesRead?: number;
  recentlyRead?: boolean;
}

type PrewarmBridge = {
  prewarmNet?(request: NetPrewarmRequest): Promise<NetPrewarmResult>;
};

let cachedGpuOptIn: boolean | undefined;

export function readNetGpuPrewarmOptIn(): boolean {
  if (cachedGpuOptIn !== undefined) return cachedGpuOptIn;
  try {
    cachedGpuOptIn = window.localStorage.getItem(GPU_PREWARM_KEY) === '1';
  } catch {
    cachedGpuOptIn = false;
  }
  return cachedGpuOptIn;
}

export function setNetGpuPrewarmOptIn(enabled: boolean): void {
  const next = Boolean(enabled);
  cachedGpuOptIn = next;
  try {
    window.localStorage.setItem(GPU_PREWARM_KEY, next ? '1' : '0');
  } catch {}
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(GPU_PREWARM_EVENT));
  }
}

export function subscribeNetGpuPrewarmOptIn(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key !== GPU_PREWARM_KEY && event.key !== null) return;
    cachedGpuOptIn = undefined;
    listener();
  };
  window.addEventListener(GPU_PREWARM_EVENT, listener);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(GPU_PREWARM_EVENT, listener);
    window.removeEventListener('storage', onStorage);
  };
}

export function useNetGpuPrewarmOptIn(): [boolean, (enabled: boolean) => void] {
  const value = useSyncExternalStore(
    subscribeNetGpuPrewarmOptIn,
    readNetGpuPrewarmOptIn,
    () => false,
  );
  return [value, setNetGpuPrewarmOptIn];
}

/**
 * Triggers Wave 2B NET prewarm cleanly against `window.sciyueDesktop.prewarmNet`:
 * - Level 1 (default): `runtime-files` only reads installed shared files (0 GPU wake).
 * - Level 2 (opt-in): ONLY when user explicitly enabled GPU prewarm AND device === 'gpu',
 *   sends `{ mode: 'with-weights', device: 'gpu', allowGpuWake: true }`.
 * Never blocks or throws into user workflows; `{ state: 'deferred', reason }` is gracefully ignored.
 */
export function triggerNetPrewarm(
  params: {
    method: string;
    device?: 'gpu' | 'cpu';
    multiplicity?: number;
    periodic?: boolean;
    solvation?: unknown;
    dispersion?: unknown;
  },
  ownerWindow: Window | undefined = typeof window !== 'undefined' ? window : undefined,
): void {
  if (!ownerWindow || !isPesNetMethod(params.method)) return;
  const bridge = ownerWindow.sciyueDesktop as (Window['sciyueDesktop'] & PrewarmBridge) | undefined;
  if (!bridge?.prewarmNet) return;

  const device = params.device ?? defaultNetDevice();
  const multiplicity = Number.isFinite(params.multiplicity) && (params.multiplicity ?? 1) >= 1
    ? Math.trunc(params.multiplicity!)
    : 1;
  const gpuOptIn = readNetGpuPrewarmOptIn() && device === 'gpu';
  const extras = {
    ...(params.periodic !== undefined ? { periodic: params.periodic } : {}),
    ...(params.solvation !== undefined ? { solvation: params.solvation } : {}),
    ...(params.dispersion !== undefined ? { dispersion: params.dispersion } : {}),
  };

  const request: NetPrewarmRequest = gpuOptIn
    ? { method: params.method, device: 'gpu', multiplicity, ...extras, mode: 'with-weights', allowGpuWake: true }
    : { method: params.method, device, multiplicity, ...extras, mode: 'runtime-files' };

  void bridge.prewarmNet(request).catch(() => undefined);
}

/**
 * Stable debounced prewarm hook for workbenches selecting a NET method.
 * Fires once after the selection stabilizes (350ms), never waking GPU unless explicitly opted in.
 */
export function useNetPrewarm(
  method: string,
  device?: 'gpu' | 'cpu',
  multiplicity?: number,
  enabled = true,
  options?: { periodic?: boolean; solvation?: unknown; dispersion?: unknown },
): void {
  const [gpuOptIn] = useNetGpuPrewarmOptIn();
  const optionsKey = options ? JSON.stringify([options.periodic ?? null, options.solvation ?? null, options.dispersion ?? null]) : '';
  useEffect(() => {
    if (!enabled || !isPesNetMethod(method) || typeof window === 'undefined') return;
    return scheduleWhenPointerIdle(() => {
      triggerNetPrewarm({
        method,
        device,
        multiplicity,
        periodic: options?.periodic,
        solvation: options?.solvation,
        dispersion: options?.dispersion,
      });
    }, {
      minDelayMs: 350,
      bootQuietUntilMs: 2800,
      settleAfterPointerMs: 450,
      idleTimeoutMs: 600,
    });
  }, [enabled, method, device, multiplicity, gpuOptIn, optionsKey]);
}
