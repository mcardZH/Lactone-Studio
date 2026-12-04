import { desktopBridge } from '../platform/desktop';
import type { PesMethodDraft } from '../pes/contracts';
import type { FingertipEvent, FingertipIdentity, FingertipRequest, FingertipStep } from './contracts';

type PreparationIdentity = { documentId: string; token: string };
export type FingertipPreparation = PreparationIdentity & ({
  method: PesMethodDraft['method']; device?: PesMethodDraft['device']; periodic: boolean; multiplicity: number; purpose?: 'finger';
} | { cancel: true });

export interface FingertipNativeBridge {
  prepareFingertip?(request: FingertipPreparation): Promise<{ state: 'ready' | 'deferred' }>;
  startFingertip(request: FingertipRequest): Promise<void>;
  stepFingertip(identity: FingertipIdentity, step: FingertipStep): Promise<void>;
  finishFingertip(identity: FingertipIdentity): Promise<void>;
  stopFingertip(identity: FingertipIdentity): Promise<void>;
  retireFingertip?(request: { documentId: string }): Promise<void>;
  onFingertipEvent(listener: (event: FingertipEvent) => void): () => void;
}

export function createFingertipNativePort(bridge: Partial<FingertipNativeBridge> | null = desktopBridge()): FingertipNativeBridge | null {
  if (!bridge?.startFingertip || !bridge.stepFingertip || !bridge.finishFingertip ||
      !bridge.stopFingertip || !bridge.onFingertipEvent) return null;
  return {
    prepareFingertip: bridge.prepareFingertip?.bind(bridge),
    startFingertip: bridge.startFingertip.bind(bridge),
    stepFingertip: bridge.stepFingertip.bind(bridge),
    finishFingertip: bridge.finishFingertip.bind(bridge),
    stopFingertip: bridge.stopFingertip.bind(bridge),
    retireFingertip: bridge.retireFingertip?.bind(bridge),
    onFingertipEvent: bridge.onFingertipEvent.bind(bridge),
  };
}
