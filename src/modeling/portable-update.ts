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
  portableUpdate(request: PortableUpdateRequest): Promise<PortableUpdateSnapshot>;
  subscribePortableUpdate(listener: (snapshot: PortableUpdateSnapshot) => void): () => void;
}
