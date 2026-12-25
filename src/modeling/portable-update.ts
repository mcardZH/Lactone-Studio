export type PortableUpdateRequest =
  | { action: 'check'; automatic?: boolean }
  | { action: 'dismiss'; version: string }
  | { action: 'status' | 'download' | 'chooseZip' | 'apply' };

export interface TransferProgress {
  receivedBytes: number;
  totalBytes?: number;
}

export interface PortableUpdateSnapshot {
  currentVersion: string;
  phase: 'idle' | 'checking' | 'available' | 'current' | 'downloading' | 'verifying' | 'ready' | 'applying' | 'failed' | 'rolledBack' | 'unavailable';
  startedAt?: number;
  release?: { version: string; notes: string; bytes?: number };
  progress?: TransferProgress;
  error?: string;
  rollbackMessage?: string;
  busy?: boolean;
  notice?: boolean;
}

export interface PortableUpdateBridge {
  portableUpdate(request: PortableUpdateRequestV2): Promise<PortableUpdateSnapshotV2>;
  subscribePortableUpdate(listener: (snapshot: PortableUpdateSnapshotV2) => void): () => void;
}

export type UpdateChannel = 'stable' | 'beta';

export interface PortableUpdateReleaseV2 {
  version: string;
  notes: string;
  bytes?: number;
  fullBytes?: number;
  deliveryKind?: 'delta' | 'full';
  changedLayers?: string[];
  channel?: UpdateChannel;
  publishedAt?: string;
  requiresInstaller?: boolean;
  downloadPageUrl?: string;
}

export interface PortableUpdateSnapshotV2 extends PortableUpdateSnapshot {
  channel?: UpdateChannel;
  sourceIssues?: { channel: UpdateChannel; kind: 'invalid' | 'unavailable'; message: string }[];
  pendingChannel?: UpdateChannel;
  autoDownload?: boolean;
  applyOnExitEnabled?: boolean;
  applyOnExitArmed?: boolean;
  activeMirrorHost?: string;
  resumedBytes?: number;
  installRoot?: string;
  sharedDataRoot?: string;
  installMode?: 'installed' | 'portable';
  release?: PortableUpdateReleaseV2;
}

export type PortableUpdateRequestV2 =
  | PortableUpdateRequest
  | { action: 'cancel' }
  | { action: 'set-channel'; channel: UpdateChannel }
  | { action: 'set-auto-download'; enabled: boolean }
  | { action: 'set-auto-update'; enabled: boolean; armOnExit: boolean }
  | { action: 'arm-apply-on-exit'; enabled: boolean }
  | { action: 'choose-patch' };
