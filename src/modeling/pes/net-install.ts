import type { TransferProgress } from '../portable-update';
import type { NetModelAssetId } from './net-model-settings';

export type NetInstallDevice = 'cpu' | 'gpu';
export type NetInstallPart = 'environment' | 'weight';
export type NetMirrorPolicy = 'auto-cn' | 'official';
export const ANYSOLV_INSTALL_ASSET = 'anysolv-compact';
export const SHARED_TORCH_INSTALL_ASSET = 'shared-torch';
export type NetInstallAssetId = NetModelAssetId | typeof ANYSOLV_INSTALL_ASSET | typeof SHARED_TORCH_INSTALL_ASSET;
export type NetInstallRequest =
  | { action: 'status' | 'storage' | 'clear-temp' }
  | { action: 'cancel'; assetId?: NetInstallAssetId; device?: NetInstallDevice; part?: NetInstallPart }
  | { action: 'set-mirror-policy'; policy: NetMirrorPolicy }
  | { action: 'import-offline-bundle'; archivePath?: string; device?: NetInstallDevice }
  | { action: 'plan' | 'install'; assetId: NetInstallAssetId; device?: NetInstallDevice; part?: NetInstallPart; mirror?: 'official' | 'hf-mirror' };

export interface NetInstallEnvironment {
  ready: boolean;
  unsupportedManagedInstall?: boolean;
  upgradeRequired?: boolean;
  upgradeReason?: 'shared-ops' | 'missing-d3';
  deviceVerified?: boolean;
  downloadBytes?: number;
  python?: string;
  torch?: string;
  cuda?: string | null;
  sharedReady?: boolean;
  sharedPath?: string;
}

export interface NetInstallWeight {
  fileName?: string;
  bytes?: number;
  host?: string;
  downloadUrl?: string;
  officialDownloadUrl?: string;
  mirrorDownloadUrl?: string;
  installedPath?: string;
  origin?: 'local'|'download'|'verified';
  mirrorAvailable?: boolean;
  ready: boolean;
  downloadBytes?: number;
  requiresImport: boolean;
}

export interface NetInstallSnapshot {
  key?: string;
  jobs?: NetInstallSnapshot[];
  stage?: 'queued'|'connecting'|'downloading'|'verifying'|'extracting'|'compiling'|'activating';
  host?: string;
  mirrorPolicy?: NetMirrorPolicy;
  activeMirrorHost?: string;
  resumedBytes?: number;
  cpuLightweightAvailable?: boolean;
  sharedNetRoot?: string;
  offlineBundleOutcome?: 'cancelled' | 'failed' | 'imported';
  offlineBundleImportedBytes?: number;
  offlineBundleArtifactCount?: number;
  fileName?: string;
  speedBytesPerSec?: number;
  /** 1-based item in the current stage, when the installer provides a reliable total. */
  itemIndex?: number;
  itemTotal?: number;
  errorDetail?: string;
  phase: 'idle' | 'downloading' | 'verifying' | 'installing' | 'ready' | 'failed' | 'unavailable';
  assetId?: NetInstallAssetId;
  device?: NetInstallDevice;
  part?: NetInstallPart;
  environment?: NetInstallEnvironment;
  weight?: NetInstallWeight;
  progress?: TransferProgress;
  downloadBytes?: number;
  requiresImport?: boolean;
  tempBytes?: number;
  removedBytes?: number;
  skippedActive?: boolean;
  error?: string;
}

export interface NetInstallBridge {
  netInstall(request: NetInstallRequest): Promise<NetInstallSnapshot>;
  subscribeNetInstall(listener: (snapshot: NetInstallSnapshot) => void): () => void;
}
