export interface WorkbenchFileCapabilities {
  canImport: boolean;
  canExportStructure: boolean;
  canExportImage: boolean;
  closeRevision?: number;
}

type WorkbenchFileStateBridge = {
  updateWorkbenchFileState?(state: WorkbenchFileCapabilities): Promise<{ accepted: boolean }>;
};

interface TrackedWorkbenchFileState {
  caps: { canImport: boolean; canExportStructure: boolean; canExportImage: boolean };
  hasExplicitCaps: boolean;
  closeRevision: number | undefined;
  lastSentKey: string;
  inFlight: Set<Promise<unknown>>;
}

const stateByBridge = new WeakMap<object, TrackedWorkbenchFileState>();

function getTracked(bridge: WorkbenchFileStateBridge): TrackedWorkbenchFileState {
  let tracked = stateByBridge.get(bridge as object);
  if (!tracked) {
    tracked = {
      caps: { canImport: true, canExportStructure: false, canExportImage: false },
      hasExplicitCaps: false,
      closeRevision: undefined,
      lastSentKey: '',
      inFlight: new Set(),
    };
    stateByBridge.set(bridge as object, tracked);
  }
  return tracked;
}

function sendTracked(bridge: WorkbenchFileStateBridge, tracked: TrackedWorkbenchFileState, force = false): void {
  if (!bridge.updateWorkbenchFileState) return;
  const payload: WorkbenchFileCapabilities = tracked.closeRevision !== undefined
    ? { ...tracked.caps, closeRevision: tracked.closeRevision }
    : { ...tracked.caps };
  const key = JSON.stringify(payload);
  if (!force && key === tracked.lastSentKey) return;
  tracked.lastSentKey = key;
  const pending = Promise.resolve()
    .then(() => bridge.updateWorkbenchFileState!(payload))
    .catch(() => undefined);
  tracked.inFlight.add(pending);
  void pending.finally(() => {
    tracked.inFlight.delete(pending);
  });
}

export function reportWorkbenchFileCapabilities(
  bridge: WorkbenchFileStateBridge | null | undefined,
  caps: { canImport: boolean; canExportStructure: boolean; canExportImage: boolean },
): void {
  if (!bridge?.updateWorkbenchFileState) return;
  const tracked = getTracked(bridge);
  tracked.caps = {
    canImport: Boolean(caps.canImport),
    canExportStructure: Boolean(caps.canExportStructure),
    canExportImage: Boolean(caps.canExportImage),
  };
  tracked.hasExplicitCaps = true;
  sendTracked(bridge, tracked, true);
}

export function reportWorkbenchCloseRevision(
  bridge: WorkbenchFileStateBridge | null | undefined,
  closeRevision: number | undefined,
): void {
  if (!bridge?.updateWorkbenchFileState) return;
  const tracked = getTracked(bridge);
  if (tracked.closeRevision === closeRevision && tracked.lastSentKey !== '') return;
  tracked.closeRevision = closeRevision;
  sendTracked(bridge, tracked);
}

export async function flushWorkbenchFileState(
  bridge: WorkbenchFileStateBridge | null | undefined,
  latestCloseRevision?: number,
): Promise<void> {
  if (!bridge?.updateWorkbenchFileState) return;
  const tracked = getTracked(bridge);
  if (latestCloseRevision !== undefined && tracked.closeRevision !== latestCloseRevision) {
    tracked.closeRevision = latestCloseRevision;
    sendTracked(bridge, tracked, true);
  }
  while (tracked.inFlight.size > 0) {
    await Promise.allSettled([...tracked.inFlight]);
  }
}
