import { getAnalysisProjectGeneration } from '../../projects/analysis-state';
import type { GridViewportCameraFocus } from './grid-view';

// A deliberate framing action is shared by the workbench and MCP. Reopening
// a project restores its camera separately; an old action is never replayed.
let serial = 0;
let last: (GridViewportCameraFocus & { generation: number }) | undefined;
const listeners = new Set<() => void>();

export function gridCameraFocus() {
  return last?.generation === getAnalysisProjectGeneration() ? last : undefined;
}
export function subscribeGridCameraFocus(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}
export function requestGridCameraFocus(materialId: string, kind: 'field' | 'material') {
  last = { generation: getAnalysisProjectGeneration(), request: ++serial, materialId, kind };
  for (const notify of listeners) notify();
}
export function forgetGridCameraFocus(materialId?: string) {
  if (!last || materialId && last.materialId !== materialId) return;
  last = undefined;
  for (const notify of listeners) notify();
}
