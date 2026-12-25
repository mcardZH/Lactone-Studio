export type V221MigrationItemId = 'net-runtime' | 'user-weights' | 'preferences' | 'assistant-instructions' |
  'credentials-key' | 'external-tools' | 'mcp-grants' | 'ocr-molvec';

export interface V221MigrationItem {
  id: V221MigrationItemId;
  label: string;
  bytes: number;
  count: number;
  present: boolean;
  sameDriveFast?: boolean;
}

export interface V221MigrationInspection {
  sourceDir: string;
  valid: boolean;
  detectedVersion?: string;
  detectedChannel?: 'stable' | 'beta' | 'official';
  sourceKind?: 'portable-v221' | 'installed-root';
  rejectReason?: 'not-es-dir' | 'version-unsupported' | 'version-newer' | 'manifest-missing' | 'same-as-target';
  message?: string;
  sameDrive: boolean;
  totalBytes: number;
  items: V221MigrationItem[];
}

export interface V221MigrationRequest {
  sourceDir: string;
  mode: 'move-if-same-drive' | 'copy';
  itemIds?: V221MigrationItemId[];
}

export interface V221MigrationResult {
  status: 'completed' | 'partial' | 'failed' | 'cancelled';
  migratedBytes: number;
  copiedCount: number;
  movedCount: number;
  linkedCount?: number;
  warnings: string[];
  targetSharedRoot: string;
  restartRequired?: boolean;
}

export interface V221MigrationOnboarding {
  shouldPrompt: boolean;
  installRoot: string;
  sharedDataRoot: string;
  alreadyMigratedFrom?: string;
  suggestedSourceDir?: string;
  restartRequired?: boolean;
  warning?: string;
  warnings?: string[];
}

export type V221MigrationPhase = 'idle' | 'inspecting' | 'transferring' | 'staging-profile' | 'finalizing' | 'completed' | 'partial' | 'failed' | 'cancelled';

export interface V221MigrationProgress {
  phase: V221MigrationPhase;
  origin?: 'dialog' | 'installer';
  runId?: string;
  sequence?: number;
  sourceDir?: string;
  currentItemId?: V221MigrationItemId;
  currentLabel?: string;
  completedBytes: number;
  totalBytes: number;
  completedFiles: number;
  totalFiles: number;
  elapsedMs?: number;
  mode?: V221MigrationRequest['mode'];
  message?: string;
  result?: V221MigrationResult;
}

export interface V221MigrationBridge {
  cancelMigration?(): Promise<boolean>;
  readOnboardingState(): Promise<V221MigrationOnboarding>;
  chooseV221Directory(): Promise<string | null>;
  inspectV221Directory(sourceDir: string): Promise<V221MigrationInspection>;
  executeV221Migration(request: V221MigrationRequest): Promise<V221MigrationResult>;
  readV221MigrationProgress?(): Promise<V221MigrationProgress | null>;
  subscribeV221MigrationProgress?(listener: (progress: V221MigrationProgress) => void): () => void;
  dismissOnboarding(): Promise<void>;
}
