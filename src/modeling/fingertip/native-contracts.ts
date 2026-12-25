import type { PesMethodDraft } from '../pes/contracts';
import type { FingertipEvent, FingertipIdentity, FingertipRequest, FingertipStep } from './contracts';

type PreparationIdentity = { documentId: string; token: string };
export type FingertipPreparation = PreparationIdentity & ({
  method: PesMethodDraft['method']; device?: PesMethodDraft['device']; periodic: boolean; multiplicity: number; purpose?: 'finger'; allowGpuWake?: boolean;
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
