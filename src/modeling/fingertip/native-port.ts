import { desktopBridge } from '../platform/desktop';
import type { FingertipNativeBridge } from './native-contracts';
export type { FingertipPreparation, FingertipNativeBridge } from './native-contracts';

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
