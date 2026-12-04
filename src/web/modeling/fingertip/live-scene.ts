import type { Structure } from '../../../core/types';
import type { FingertipFrame, FingertipRun } from '../../../modeling/fingertip/contracts';
import type { ViewportRenderIdentity } from '../render/render-completion';
import type { FingertipCanvasOptions } from './CanvasGeometry';

export type FingertipLiveScene = {
  documentId: string;
  identity: ViewportRenderIdentity & {requestId: string};
  structure: Structure;
  canvas: FingertipCanvasOptions;
  run: FingertipRun;
  frame: FingertipFrame;
  bondGraph: 'preview';
};

export function createFingertipPublication<T>() {
  let value: T | undefined;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    publish(next: T | undefined) {
      if (value === next) return;
      value = next;
      for (const listener of listeners) listener();
    },
  };
}

export type FingertipLiveSceneReader = Pick<ReturnType<typeof createFingertipPublication<FingertipLiveScene>>, 'getSnapshot'|'subscribe'>;
