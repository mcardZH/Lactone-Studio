import type { TransferProgress } from './portable-update';

export interface OcrInstallStatus {
  installed: boolean;
  bytes: number;
  path?: string;
  downloading?: boolean;
  progress?: TransferProgress;
  mirrorHost?: string;
  error?: string;
}

export interface OcrInstallBridge {
  cancelOcrInstall?(): Promise<boolean>;
  readOcrInstall(): Promise<OcrInstallStatus>;
  installOcr(options?: {mirrorPolicy?: 'auto-cn' | 'official'}): Promise<void>;
  removeOcr(): Promise<{removedBytes: number}>;
  subscribeOcrInstall?(listener: (status: OcrInstallStatus) => void): () => void;
}
