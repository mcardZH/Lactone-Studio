import type { PortableUpdateBridge, PortableUpdateRequest, PortableUpdateSnapshot, TransferProgress } from '../../modeling/portable-update';
import type { NetInstallAssetId, NetInstallBridge, NetInstallDevice, NetInstallPart, NetInstallRequest, NetInstallSnapshot } from '../../modeling/pes/net-install';
import type { NetModelAssetId, NetModelSnapshot, NetModelStatus } from '../../modeling/pes/net-model-settings';
import netCatalog from '../../../desktop/net-catalog.json';

export type UpdateChannel = 'stable' | 'beta';
export type NetMirrorPolicy = 'auto-cn' | 'official';
export const SHARED_TORCH_INSTALL_ASSET = 'shared-torch' as const;
export type NetInstallAssetIdV2 = NetInstallAssetId | typeof SHARED_TORCH_INSTALL_ASSET;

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
  pendingChannel?: UpdateChannel;
  autoDownload?: boolean;
  applyOnExitArmed?: boolean;
  activeMirrorHost?: string;
  resumedBytes?: number;
  installRoot?: string;
  sharedDataRoot?: string;
  installMode?: 'installed' | 'portable';
  developerChannelsVisible?: boolean;
  /** Pinned public release slot in ES Dev (e.g. '2.2.4') preserved across dev1..devN iterations (~87 MB hardlink slot). */
  anchorVersion?: string;
  /** True in ES Dev when running an internal devN or candidate slot and ready to reset back to anchorVersion in 0.2s. */
  canResetToAnchor?: boolean;
  /** True while switching active-slot back to anchorVersion. */
  resettingToAnchor?: boolean;
  /** Human-readable label when a local pre-release staging source is active (e.g. '本机发版前预演源'). */
  preReleaseSourceLabel?: string;
  release?: PortableUpdateReleaseV2;
}

export type PortableUpdateRequestV2 =
  | PortableUpdateRequest
  | { action: 'set-channel'; channel: UpdateChannel }
  | { action: 'set-auto-download'; enabled: boolean }
  | { action: 'arm-apply-on-exit'; enabled: boolean }
  | { action: 'set-auto-update'; enabled: boolean; armOnExit: boolean }
  | { action: 'reset-to-anchor' }
  | { action: 'cancel' }
  | { action: 'choose-patch' };

export interface PortableUpdateBridgeV2 extends Omit<PortableUpdateBridge, 'portableUpdate' | 'subscribePortableUpdate'> {
  portableUpdate(request: PortableUpdateRequestV2): Promise<PortableUpdateSnapshotV2>;
  subscribePortableUpdate?(listener: (snapshot: PortableUpdateSnapshotV2) => void): () => void;
}

export type V221MigrationItemId =
  | 'net-runtime'
  | 'user-weights'
  | 'preferences'
  | 'assistant-instructions'
  | 'credentials-key'
  | 'external-tools'
  | 'mcp-grants'
  | 'ocr-molvec';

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
  detectedChannel?: UpdateChannel | 'official';
  sourceKind?: 'portable-v221' | 'installed-root';
  rejectReason?: 'not-es-dir' | 'version-unsupported' | 'version-newer' | 'manifest-missing' | 'same-as-target';
  message?: string;
  sameDrive: boolean;
  totalBytes: number;
  items: V221MigrationItem[];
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

export type V221MigrationPhase =
  | 'idle'
  | 'inspecting'
  | 'transferring'
  | 'staging-profile'
  | 'finalizing'
  | 'completed'
  | 'partial'
  | 'failed'
  | 'cancelled';

export interface V221MigrationProgress {
  phase: V221MigrationPhase;
  origin?: 'dialog' | 'installer';
  sourceDir?: string;
  currentItemId?: V221MigrationItemId;
  currentLabel?: string;
  completedBytes: number;
  totalBytes: number;
  completedFiles: number;
  totalFiles: number;
  elapsedMs?: number;
  mode?: 'move-if-same-drive' | 'copy';
  message?: string;
  result?: V221MigrationResult;
}

export interface V221MigrationBridge {
  readOnboardingState(): Promise<{
    shouldPrompt: boolean;
    installRoot: string;
    sharedDataRoot: string;
    alreadyMigratedFrom?: string;
    suggestedSourceDir?: string;
    restartRequired?: boolean;
    warning?: string;
    warnings?: string[];
  }>;
  chooseV221Directory(): Promise<string | null>;
  inspectV221Directory(sourceDir: string): Promise<V221MigrationInspection>;
  executeV221Migration(request: {
    sourceDir: string;
    mode: 'move-if-same-drive' | 'copy';
    itemIds?: V221MigrationItemId[];
  }): Promise<V221MigrationResult>;
  readV221MigrationProgress?(): Promise<V221MigrationProgress | null>;
  subscribeV221MigrationProgress?(listener: (progress: V221MigrationProgress) => void): () => void;
  cancelMigration?(): Promise<boolean>;
  cancelV221Migration?(): Promise<boolean | void>;
  dismissOnboarding(): Promise<void>;
}

export type StorageBucketKind =
  | 'old-app-slots'
  | 'old-torch-layers'
  | 'retired-net-models'
  | 'orphan-update-txns'
  | 'temp-downloads'
  | 'offline-net-pool'
  | 'stale-caches';

export interface StorageReclaimItem {
  id: string;
  kind: StorageBucketKind;
  label: string;
  detail: string;
  path: string;
  bytes: number;
  fileCount: number;
  policy: 'auto-after-stable' | 'user-confirm';
  inUse?: boolean;
  retiredModelId?: string;
}

export interface StorageMaintenanceSnapshot {
  installRoot: string;
  sharedDataRoot: string;
  mcpBridgePath?: string;
  mcpBridgeHealthy?: boolean;
  inventoryScope?: 'maintenance-buckets';
  totalBytes: number;
  reclaimableBytes: number;
  autoCleanedBytes?: number;
  items: StorageReclaimItem[];
}

export type StorageMaintenancePhase =
  | 'idle'
  | 'scanning'
  | 'verifying'
  | 'reclaiming'
  | 'completed'
  | 'aborted'
  | 'failed';

export interface StorageMaintenanceProgress {
  phase: StorageMaintenancePhase;
  origin: 'auto' | 'manual';
  currentLabel?: string;
  completedFiles?: number;
  totalFiles?: number;
  completedBytes?: number;
  totalBytes?: number;
  removedBytes?: number;
  startedAt?: number;
  message?: string;
}

export interface StorageMaintenanceBridge {
  inspectStorage(): Promise<StorageMaintenanceSnapshot>;
  reclaimStorage(itemIds: string[]): Promise<{
    removedBytes: number;
    skippedIds: string[];
    errors: string[];
    snapshot: StorageMaintenanceSnapshot;
  }>;
  readStorageProgress?(): Promise<StorageMaintenanceProgress | null>;
  subscribeStorageProgress?(listener: (progress: StorageMaintenanceProgress) => void): () => void;
  cancelStorageMaintenance?(): Promise<boolean>;
}

export type ApplicationCloseConfirmKind = 'discard' | 'running' | 'background';

export type ApplicationClosePhase =
  | 'idle'
  | 'confirm-background'
  | 'cleanup'
  | 'native-and-storage'
  | 'renderer-workers'
  | 'source-cleanup'
  | 'task-cache-cleanup'
  | 'final-log'
  | 'preparation-timeout'
  | 'close-waiting';

export interface ApplicationCloseProgressSnapshot {
  open: boolean;
  phase: ApplicationClosePhase;
  confirmKind?: ApplicationCloseConfirmKind;
  updating?: boolean;
  startedAt?: number;
  activeItems?: string[];
  completedSteps?: number;
  totalSteps?: number;
  canCancelClose?: boolean;
  canForceExit?: boolean;
}

export interface ApplicationCloseBridge {
  readApplicationCloseProgress?(): Promise<ApplicationCloseProgressSnapshot | null>;
  subscribeApplicationCloseProgress?(listener: (snapshot: ApplicationCloseProgressSnapshot) => void): () => void;
  respondApplicationClose?(decision: 'continue-wait' | 'confirm-exit' | 'cancel-exit' | 'force-exit'): Promise<void>;
}

export type NetInstallRequestV2 =
  | NetInstallRequest
  | { action: 'set-mirror-policy'; policy: NetMirrorPolicy }
  | { action: 'import-offline-bundle'; archivePath?: string; device?: NetInstallDevice }
  | { action: 'plan' | 'install' | 'cancel'; assetId: typeof SHARED_TORCH_INSTALL_ASSET; device?: NetInstallDevice; part?: 'environment' };

export interface NetInstallSnapshotV2 extends Omit<NetInstallSnapshot, 'assetId' | 'jobs'> {
  assetId?: NetInstallAssetIdV2;
  jobs?: NetInstallSnapshotV2[];
  mirrorPolicy?: NetMirrorPolicy;
  activeMirrorHost?: string;
  resumedBytes?: number;
  cpuLightweightAvailable?: boolean;
  sharedNetRoot?: string;
}

export interface NetInstallBridgeV2 extends Omit<NetInstallBridge, 'netInstall' | 'subscribeNetInstall'> {
  netInstall(request: NetInstallRequestV2): Promise<NetInstallSnapshotV2>;
  subscribeNetInstall?(listener: (snapshot: NetInstallSnapshotV2) => void): () => void;
}

export interface OcrInstallStatus {
  installed: boolean;
  bytes: number;
  path?: string;
  downloading?: boolean;
  stage?: 'connecting' | 'downloading' | 'extracting' | 'verifying' | 'publishing' | 'removing';
  resumedBytes?: number;
  speedBytesPerSecond?: number;
  progress?: TransferProgress;
  mirrorHost?: string;
  error?: string;
}

export interface OcrInstallBridge {
  readOcrInstall(): Promise<OcrInstallStatus>;
  installOcr(options?: { mirrorPolicy?: NetMirrorPolicy }): Promise<OcrInstallStatus | void>;
  cancelOcrInstall?(): Promise<boolean | OcrInstallStatus | void>;
  removeOcr(): Promise<{ removedBytes: number; status?: OcrInstallStatus }>;
  subscribeOcrInstall?(listener: (status: OcrInstallStatus) => void): () => void;
}

export interface WaveADesktopExtensions {
  portableUpdate?: PortableUpdateBridgeV2['portableUpdate'];
  subscribePortableUpdate?: PortableUpdateBridgeV2['subscribePortableUpdate'];
  v221Migration?: V221MigrationBridge;
  storageMaintenance?: StorageMaintenanceBridge;
  applicationClose?: ApplicationCloseBridge;
  ocrInstall?: OcrInstallBridge;
  netInstall?: NetInstallBridgeV2['netInstall'];
  subscribeNetInstall?: NetInstallBridgeV2['subscribeNetInstall'];
  readNetModels?: (options?: { verify?: boolean }) => Promise<NetModelSnapshot>;
  importNetModel?: (request: { assetId: NetModelAssetId; baseVersion: string; device?: NetInstallDevice }) => Promise<NetModelSnapshot | null>;
  openNetModelLink?: (request: { assetId: NetModelAssetId; kind: 'source' | 'license' | 'download' | 'folder'; device?: NetInstallDevice; mirror?: 'official' | 'hf-mirror' }) => Promise<void>;
}

const PREVIEW_FLAG = 'waveAPreview';

export function isWaveAPreviewEnabled(win?: Window): boolean {
  const target = win ?? (typeof window !== 'undefined' ? window : undefined);
  if (!target) return false;
  try {
    return new URLSearchParams(target.location.search).get(PREVIEW_FLAG) === '1';
  } catch {
    return false;
  }
}

export function readWaveADesktop(win?: Window): WaveADesktopExtensions | undefined {
  const target = win ?? (typeof window !== 'undefined' ? window : undefined);
  if (!target) return undefined;
  return target.sciyueDesktop as unknown as WaveADesktopExtensions | undefined;
}

const previewModelDownloadHosts: Partial<Record<NetModelAssetId, string>> = {
  'pet-mad-1.6-xs': 'https://huggingface.co/lab-cosmo/upet/resolve/main/pet-mad-xs-v1.6.0.ckpt',
  'orbmol-v2': 'https://huggingface.co/Orbital-Materials/orbmol-v2/resolve/main/orbmol-v2-teqabfhg-20260523.ckpt',
  'aimnet2': 'https://storage.googleapis.com/aimnet2/aimnet2_wb97m_d3_0.pt',
  'aimnet2-nse': 'https://storage.googleapis.com/aimnet2/aimnet2nse_wb97m_0.pt',
  'aimnet2-rxn': 'https://storage.googleapis.com/aimnet2/aimnet2_rxn_0.pt',
  'orb-v3-omat': 'https://orbitalmaterials-public-models.s3.us-west-1.amazonaws.com/forcefields/orb-v3/orb-v3-conservative-inf-omat-20250404.ckpt',
  'mace-mh-1': 'https://github.com/ACEsuit/mace-foundations/releases/download/mace_mh_1/mace-mh-1.model',
  'mace-polar-1-m': 'https://github.com/ACEsuit/mace-foundations/releases/download/mace_polar_1/MACE-POLAR-1-M.model',
};

const userDownloadModels = ['pet-omol-s', 'pet-mad-1.6-s'] as const;
const previewUserDownload = (id?: NetModelAssetId) =>
  id === 'pet-omol-s' || id === 'pet-mad-1.6-s' ? netCatalog.assets[id] : undefined;
const previewCatalogModels: NetModelStatus[] = [
  ...userDownloadModels.flatMap((id): NetModelStatus[] => {
    const asset = previewUserDownload(id);
    if (!asset) return [];
    const { label, fileName, version, publisher, bytes, sha256, license, package: backend, runtimeVersion } = asset;
    return [{ assetId: id, label, distribution: 'user', fileName, version, publisher,
      bytes, sha256, license, backend, runtimeVersion, methods: [{ id, label }], status: 'missing',
      runtimeAvailable: false, runtimeDevices: { gpu: false, cpu: false } }];
  }),
  {
    assetId: 'pet-mad-1.6-xs',
    label: 'PET-MAD-1.6 XS',
    distribution: 'bundled',
    fileName: 'pet-mad-xs-v1.6.0.ckpt',
    version: '1.6.0',
    publisher: 'COSMO / EPFL',
    bytes: 21_307_064,
    sha256: '4b7c210e81b8f09c5f9b5e67d0b3f9f31d219f8d2b24f4e527e917a7a3a9d811',
    license: 'BSD-3-Clause',
    backend: 'upet',
    runtimeVersion: '1.6.0',
    methods: [{ id: 'pet-mad-1.6-xs', label: 'PET-MAD-1.6 XS' }],
    status: 'bundled',
    installedOnDemand: true,
    runtimeAvailable: false,
    runtimeDevices: { gpu: false, cpu: false },
  },
  {
    assetId: 'orbmol-v2',
    label: 'OrbMol-v2',
    distribution: 'bundled',
    fileName: 'orbmol-v2.ckpt',
    version: '2.0',
    publisher: 'Orbital Materials',
    bytes: 103_556_710,
    sha256: '9c83c591a2e418778c75a6f92a3d4e8b5f6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e',
    license: 'Apache-2.0',
    backend: 'orb-models',
    runtimeVersion: '0.6.x',
    methods: [{ id: 'orbmol-v2', label: 'OrbMol-v2' }],
    status: 'missing',
    runtimeAvailable: false,
    runtimeDevices: { gpu: false, cpu: false },
  },
  {
    assetId: 'aimnet2',
    label: 'AIMNet2 通用',
    distribution: 'bundled',
    fileName: 'aimnet2_wb97m_d3_0.pt',
    version: '2.0',
    publisher: 'Isayev Lab',
    bytes: 8_839_495,
    sha256: 'f0f7c054539ad3261bd36f9b11c56d12f87cb723e25bea7521755bbd3ec24e28',
    license: 'MIT',
    backend: 'aimnet',
    runtimeVersion: '2.0',
    methods: [{ id: 'aimnet2-wb97m-d3', label: 'AIMNet2 通用' }],
    status: 'bundled',
    installedOnDemand: true,
    runtimeAvailable: false,
    runtimeDevices: { gpu: false, cpu: false },
  },
  {
    assetId: 'aimnet2-nse',
    label: 'AIMNet2-NSE',
    distribution: 'bundled',
    fileName: 'aimnet2nse_wb97m_0.pt',
    version: '2.0',
    publisher: 'Isayev Lab',
    bytes: 8_965_324,
    sha256: 'b98b3449b2a3765de6a188edff9344a38cc72df75f9d9bf68f4b898a253c5864',
    license: 'MIT',
    backend: 'aimnet',
    runtimeVersion: '2.0',
    methods: [{ id: 'aimnet2-nse', label: 'AIMNet2-NSE' }],
    status: 'missing',
    runtimeAvailable: true,
    runtimeDevices: { gpu: true, cpu: true },
  },
  {
    assetId: 'aimnet2-rxn',
    label: 'AIMNet2-rxn',
    distribution: 'bundled',
    fileName: 'aimnet2_rxn_0.pt',
    version: '2.0',
    publisher: 'Isayev Lab',
    bytes: 8_839_495,
    sha256: 'ce8bc2a4cc6fcb5ebaa1bc8897fcd75104e5a00fe86e9d5fc6a020d572174894',
    license: 'MIT',
    backend: 'aimnet',
    runtimeVersion: '2.0',
    methods: [{ id: 'aimnet2-rxn', label: 'AIMNet2-rxn' }],
    status: 'missing',
    runtimeAvailable: true,
    runtimeDevices: { gpu: true, cpu: true },
  },
  {
    assetId: 'orb-v3-omat',
    label: 'ORB-v3 Conservative OMat',
    distribution: 'bundled',
    fileName: 'orb-v3-conservative-inf-omat-20250404.ckpt',
    version: '3.0',
    publisher: 'Orbital Materials',
    bytes: 102_100_000,
    sha256: '2d4e6f8a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e',
    license: 'Apache-2.0',
    backend: 'orb-models',
    runtimeVersion: '0.6.x',
    methods: [{ id: 'orb-v3-omat', label: 'ORB-v3-OMat' }],
    status: 'missing',
    runtimeAvailable: false,
    runtimeDevices: { gpu: false, cpu: false },
  },
  {
    assetId: 'mace-mh-1',
    label: 'MACE-MH-1',
    distribution: 'user',
    fileName: 'mace-mh-1.model',
    version: 'mace_mh_1',
    publisher: 'ACEsuit',
    bytes: 59_208_139,
    sha256: 'a522eb7f59c7879963d41586528f4980baf33e086c94aa92e3eafdeccad3be47',
    license: 'ASL',
    backend: 'mace-torch',
    runtimeVersion: '0.3.17',
    methods: [
      { id: 'mace-mh1-omat-pbe', label: 'MACE-MH-1 / OMat-PBE', head: 'omat_pbe' },
      { id: 'mace-mh1-oc20', label: 'MACE-MH-1 / OC20', head: 'oc20_usemppbe' },
    ],
    status: 'missing',
    runtimeAvailable: true,
    runtimeDevices: { gpu: true, cpu: true },
  },
  {
    assetId: 'mace-polar-1-m',
    label: 'MACE-POLAR-1-M',
    distribution: 'user',
    fileName: 'MACE-POLAR-1-M.model',
    version: 'mace_polar_1',
    publisher: 'ACEsuit',
    bytes: 68_133_235,
    sha256: 'fab8b8713c832f31a2a853aaa22fd638be8a369cbf5095e6b3e982a18d10e93a',
    license: 'ASL',
    backend: 'mace-torch',
    runtimeVersion: '0.3.17',
    methods: [{ id: 'mace-polar-1-m', label: 'MACE-POLAR-1-M' }],
    status: 'missing',
    runtimeAvailable: true,
    runtimeDevices: { gpu: true, cpu: true },
  },
];

let singletonPreview: ReturnType<typeof buildWaveAPreviewBridges> | null = null;

function buildWaveAPreviewBridges(options?: { importedUnverifiedNet?: boolean }) {
  let updateListeners: Array<(s: PortableUpdateSnapshotV2) => void> = [];
  let downloadTimer: ReturnType<typeof setInterval> | null = null;
  let importedUnverified = options?.importedUnverifiedNet === true;
  const previewRelease = {
    version: '2.2.3',
    bytes: 8_810_496,
    fullBytes: 289_406_976,
    deliveryKind: 'delta' as const,
    changedLayers: ['app-core'],
    channel: 'stable' as const,
    publishedAt: '2026-12-04',
    notes: '• 格点处理 2D 切片新增等高线标签字号调节\n• 神经网络势下载自动匹配高速线路并支持断点续传\n• 优化大型晶体轨迹切换与冷启动速度',
  };
  let updateState: PortableUpdateSnapshotV2 = {
    currentVersion: '2.2.2',
    phase: 'available',
    channel: 'stable',
    autoDownload: false,
    applyOnExitArmed: false,
    installRoot: 'D:\\EsterStudio',
    sharedDataRoot: 'D:\\EsterStudio\\data',
    installMode: 'installed',
    notice: true,
    release: previewRelease,
  };
  const emitUpdate = () => updateListeners.forEach(fn => fn({ ...updateState }));

  const clearDownloadTimer = () => {
    if (downloadTimer) {
      clearInterval(downloadTimer);
      downloadTimer = null;
    }
  };

  const runPreviewDownload = () => {
    clearDownloadTimer();
    const total = updateState.release?.bytes ?? 8_810_496;
    let step = 0;
    updateState = {
      ...updateState,
      phase: 'downloading',
      progress: { receivedBytes: Math.round(total * 0.2), totalBytes: total },
    };
    emitUpdate();
    downloadTimer = setInterval(() => {
      step++;
      if (step < 4) {
        updateState = {
          ...updateState,
          phase: 'downloading',
          progress: { receivedBytes: Math.round(total * Math.min(0.95, 0.2 + step * 0.25)), totalBytes: total },
        };
        emitUpdate();
      } else if (step === 4) {
        updateState = {
          ...updateState,
          phase: 'verifying',
          progress: { receivedBytes: total, totalBytes: total },
        };
        emitUpdate();
      } else {
        clearDownloadTimer();
        updateState = {
          ...updateState,
          phase: 'ready',
          progress: undefined,
          applyOnExitArmed: Boolean(updateState.autoDownload),
        };
        emitUpdate();
      }
    }, 280);
  };

  const update: PortableUpdateBridgeV2 = {
    async portableUpdate(req) {
      if (req.action === 'set-channel') {
        updateState = { ...updateState, channel: req.channel };
      } else if (req.action === 'set-auto-download') {
        updateState = { ...updateState, autoDownload: req.enabled };
      } else if (req.action === 'arm-apply-on-exit') {
        updateState = { ...updateState, applyOnExitArmed: req.enabled };
      } else if (req.action === 'set-auto-update') {
        if (!req.enabled && updateState.phase === 'downloading') {
          clearDownloadTimer();
          updateState = {
            ...updateState,
            autoDownload: false,
            applyOnExitArmed: false,
            phase: updateState.release ? 'available' : 'idle',
            progress: undefined,
          };
        } else {
          updateState = {
            ...updateState,
            autoDownload: req.enabled,
            applyOnExitArmed: req.armOnExit && (updateState.phase === 'ready' || req.enabled),
          };
          if (req.enabled && updateState.phase === 'available' && updateListeners.length > 0) {
            runPreviewDownload();
            return { ...updateState };
          }
        }
      } else if (req.action === 'cancel') {
        clearDownloadTimer();
        updateState = updateState.resettingToAnchor
          ? {
            ...updateState,
            phase: 'current',
            resettingToAnchor: false,
            progress: undefined,
            startedAt: undefined,
          }
          : {
            ...updateState,
            phase: updateState.release ? 'available' : 'idle',
            progress: undefined,
            applyOnExitArmed: false,
          };
      } else if (req.action === 'dismiss') {
        updateState = { ...updateState, notice: false };
      } else if (req.action === 'check') {
        clearDownloadTimer();
        updateState = {
          ...updateState,
          release: updateState.release ?? previewRelease,
          phase: updateState.phase === 'ready' ? 'ready' : 'available',
          notice: true,
        };
        if (updateState.autoDownload && updateState.phase === 'available') {
          runPreviewDownload();
          return { ...updateState };
        }
      } else if (req.action === 'download') {
        if (updateListeners.length > 0) {
          runPreviewDownload();
          return { ...updateState };
        }
        updateState = { ...updateState, phase: 'ready', progress: undefined, applyOnExitArmed: Boolean(updateState.autoDownload) };
      } else if (req.action === 'reset-to-anchor') {
        clearDownloadTimer();
        const anchor = updateState.anchorVersion ?? '2.2.4';
        if (updateListeners.length > 0) {
          updateState = {
            ...updateState,
            phase: 'verifying',
            resettingToAnchor: true,
            startedAt: Date.now(),
            progress: { receivedBytes: 3280, totalBytes: 8218 },
            error: undefined,
          };
          emitUpdate();
          return { ...updateState };
        }
        updateState = {
          ...updateState,
          phase: 'available',
          currentVersion: anchor,
          anchorVersion: anchor,
          canResetToAnchor: false,
          resettingToAnchor: false,
          notice: true,
          applyOnExitArmed: false,
          progress: undefined,
          preReleaseSourceLabel: '本机发版前预演源',
          release: {
            version: '2.2.5',
            channel: 'stable',
            bytes: 31_580_160,
            fullBytes: 682_104_832,
            deliveryKind: 'delta',
            changedLayers: ['app-core'],
            publishedAt: '2026-12-06',
            notes: '• 后台自动空间整理跳过在用运行库并配顶栏进度提示，关窗自动让路零卡顿\n• 退出收尾统一升级为 Ester Studio 进度弹窗\n• 支持发版前预演锚点一键复原与真实客户跨版升级演练',
          },
        };
      } else if (req.action === 'apply') {
        clearDownloadTimer();
        const nextVer = updateState.release?.version ?? '2.2.3';
        const hasAnchor = Boolean(updateState.anchorVersion);
        updateState = {
          ...updateState,
          phase: 'current',
          currentVersion: nextVer,
          canResetToAnchor: hasAnchor && nextVer !== updateState.anchorVersion,
          resettingToAnchor: false,
          notice: false,
          applyOnExitArmed: false,
          progress: undefined,
          release: undefined,
        };
      }
      emitUpdate();
      return { ...updateState };
    },
    subscribePortableUpdate(listener) {
      updateListeners.push(listener);
      return () => {
        updateListeners = updateListeners.filter(fn => fn !== listener);
      };
    },
  };

  let migratedFrom: string | undefined;
  let migrationProgress: V221MigrationProgress | null = null;
  let migrationCancelled = false;
  let migrationListeners: Array<(progress: V221MigrationProgress) => void> = [];
  const emitMigrationProgress = (next: V221MigrationProgress) => {
    migrationProgress = { ...next };
    migrationListeners.forEach(fn => fn({ ...next }));
  };
  const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

  const migration: V221MigrationBridge = {
    async readOnboardingState() {
      return {
        shouldPrompt: false,
        installRoot: 'D:\\EsterStudio',
        sharedDataRoot: 'D:\\EsterStudio\\data',
        alreadyMigratedFrom: migratedFrom,
      };
    },
    async chooseV221Directory() {
      return 'D:\\Ester Studio Dev';
    },
    async inspectV221Directory(sourceDir) {
      const normalized = sourceDir.trim();
      if (/2\.1\.|2\.0\.|1\.0\./i.test(normalized)) {
        return {
          sourceDir: normalized,
          valid: false,
          detectedVersion: '2.1.4',
          rejectReason: 'version-unsupported',
          message: '检测到旧版本 2.1.4。仅支持从 Ester Studio 2.2.1 及以上版本导入环境与数据；更早版本的 .es 项目文件可直接打开。',
          sameDrive: false,
          totalBytes: 0,
          items: [],
        };
      }
      if (/3\.0\.|2\.9\./i.test(normalized)) {
        return {
          sourceDir: normalized,
          valid: false,
          detectedVersion: '3.0.0',
          rejectReason: 'version-newer',
          message: '检测到更新版本 3.0.0。为避免配置不兼容，暂不支持从高于当前版本的目录导入。',
          sameDrive: false,
          totalBytes: 0,
          items: [],
        };
      }
      if (!normalized || /invalid|empty/i.test(normalized)) {
        return {
          sourceDir: normalized,
          valid: false,
          rejectReason: 'not-es-dir',
          message: '未在该文件夹找到有效的 Ester Studio（2.2.1 及以上版本）。',
          sameDrive: false,
          totalBytes: 0,
          items: [],
        };
      }
      const sameDrive = normalized.toUpperCase().startsWith('D:');
      const isPortable221 = /2\.2\.1/i.test(normalized);
      const isDevRoot = /dev/i.test(normalized);
      const detectedVersion = isPortable221 ? '2.2.1' : isDevRoot ? '2.2.2-dev1' : '2.2.2';
      const detectedChannel = isPortable221 ? 'official' : isDevRoot ? 'beta' : 'stable';
      const sourceKind = isPortable221 ? 'portable-v221' : 'installed-root';
      const items: V221MigrationItem[] = [
        { id: 'net-runtime', label: '神经网络势运行环境与已下载模型', bytes: 4_810_363_904, count: 14_218, present: true, sameDriveFast: sameDrive },
        { id: 'user-weights', label: '自行导入的模型权重（MACE）', bytes: 127_342_592, count: 2, present: true, sameDriveFast: sameDrive },
        { id: 'preferences', label: '界面主题、布局与 AI 助手指令', bytes: 1_859_584, count: 15, present: true, sameDriveFast: sameDrive },
        { id: 'credentials-key', label: '已保存的登录凭据、Multiwfn 与外部工具设置', bytes: 28_672, count: 6, present: true, sameDriveFast: sameDrive },
      ];
      return {
        sourceDir: normalized,
        valid: true,
        detectedVersion,
        detectedChannel,
        sourceKind,
        sameDrive,
        totalBytes: items.reduce((sum, item) => sum + item.bytes, 0),
        items,
      };
    },
    async readV221MigrationProgress() {
      return migrationProgress ? { ...migrationProgress } : null;
    },
    subscribeV221MigrationProgress(listener) {
      migrationListeners.push(listener);
      return () => {
        migrationListeners = migrationListeners.filter(fn => fn !== listener);
      };
    },
    async executeV221Migration(request) {
      migrationCancelled = false;
      migratedFrom = request.sourceDir;
      const inspection = await migration.inspectV221Directory(request.sourceDir);
      const chosen = inspection.items.filter(item => !request.itemIds || request.itemIds.includes(item.id));
      const total = chosen.reduce((sum, item) => sum + item.bytes, 0);
      const count = chosen.reduce((sum, item) => sum + item.count, 0);
      const fastMove = request.mode === 'move-if-same-drive' && inspection.sameDrive;
      const finalResult: V221MigrationResult = {
        status: 'completed',
        migratedBytes: total,
        copiedCount: fastMove ? 0 : count,
        movedCount: 0,
        linkedCount: fastMove ? count : 0,
        warnings: [],
        targetSharedRoot: 'D:\\EsterStudio\\data',
        restartRequired: chosen.some(item => item.id === 'preferences' || item.id === 'credentials-key'),
      };
      if (migrationListeners.length > 0) {
        const started = Date.now();
        emitMigrationProgress({
          phase: 'inspecting',
          origin: 'dialog',
          sourceDir: request.sourceDir,
          mode: request.mode,
          currentLabel: '正在扫描待迁移文件',
          completedBytes: 0,
          totalBytes: total,
          completedFiles: 0,
          totalFiles: count,
          elapsedMs: 0,
        });
        await sleep(260);
        const steps: Array<{ ratio: number; label: string; itemId?: V221MigrationItemId }> = [
          { ratio: 0.24, label: '神经网络势运行环境与已下载模型', itemId: 'net-runtime' },
          { ratio: 0.62, label: '神经网络势运行环境与已下载模型', itemId: 'net-runtime' },
          { ratio: 0.94, label: '自行导入的模型权重（MACE）', itemId: 'user-weights' },
        ];
        for (const step of steps) {
          if (migrationCancelled) {
            const cancelledResult: V221MigrationResult = {
              status: 'cancelled',
              migratedBytes: 0,
              copiedCount: 0,
              movedCount: 0,
              warnings: [],
              targetSharedRoot: 'D:\\EsterStudio\\data',
            };
            emitMigrationProgress({
              phase: 'cancelled',
              origin: 'dialog',
              sourceDir: request.sourceDir,
              mode: request.mode,
              currentLabel: '已取消导入',
              completedBytes: 0,
              totalBytes: total,
              completedFiles: 0,
              totalFiles: count,
              elapsedMs: Date.now() - started,
              result: cancelledResult,
            });
            return cancelledResult;
          }
          emitMigrationProgress({
            phase: 'transferring',
            origin: 'dialog',
            sourceDir: request.sourceDir,
            mode: request.mode,
            currentItemId: step.itemId,
            currentLabel: step.label,
            completedBytes: Math.round(total * step.ratio),
            totalBytes: total,
            completedFiles: Math.round(count * step.ratio),
            totalFiles: count,
            elapsedMs: Date.now() - started,
          });
          await sleep(360);
        }
        emitMigrationProgress({
          phase: 'staging-profile',
          origin: 'dialog',
          sourceDir: request.sourceDir,
          mode: request.mode,
          currentItemId: 'preferences',
          currentLabel: '正在整理个人设置与凭据',
          completedBytes: total,
          totalBytes: total,
          completedFiles: count,
          totalFiles: count,
          elapsedMs: Date.now() - started,
        });
        await sleep(260);
        emitMigrationProgress({
          phase: 'finalizing',
          origin: 'dialog',
          sourceDir: request.sourceDir,
          mode: request.mode,
          currentLabel: '正在校验完整性并收尾',
          completedBytes: total,
          totalBytes: total,
          completedFiles: count,
          totalFiles: count,
          elapsedMs: Date.now() - started,
        });
        await sleep(220);
        emitMigrationProgress({
          phase: 'completed',
          origin: 'dialog',
          sourceDir: request.sourceDir,
          mode: request.mode,
          currentLabel: '导入完成',
          completedBytes: total,
          totalBytes: total,
          completedFiles: count,
          totalFiles: count,
          elapsedMs: Date.now() - started,
          result: finalResult,
        });
      } else {
        emitMigrationProgress({
          phase: 'completed',
          origin: 'dialog',
          sourceDir: request.sourceDir,
          mode: request.mode,
          currentLabel: '导入完成',
          completedBytes: total,
          totalBytes: total,
          completedFiles: count,
          totalFiles: count,
          elapsedMs: 0,
          result: finalResult,
        });
      }
      importedUnverified = true;
      return finalResult;
    },
    async cancelMigration() {
      migrationCancelled = true;
      return true;
    },
    async dismissOnboarding() {},
  };

  let storageItems: StorageReclaimItem[] = [
    {
      id: 'old-torch-cu126',
      kind: 'old-torch-layers',
      label: '旧版神经网络势运行环境',
      detail: '升级后不再使用，清理不影响当前任何模型计算',
      path: 'D:\\EsterStudio\\data\\net\\layers\\old',
      bytes: 4_531_189_760,
      fileCount: 11_812,
      policy: 'user-confirm',
    },
    {
      id: 'retired-net-sevennet',
      kind: 'retired-net-models',
      label: '已停用的模型权重（SevenNet-0）',
      detail: '该模型已下线；若无需继续运行旧版任务可安全清理',
      path: 'D:\\EsterStudio\\data\\net\\models\\sevennet-0',
      bytes: 418_381_824,
      fileCount: 642,
      policy: 'user-confirm',
      retiredModelId: 'sevennet-0',
    },
    {
      id: 'temp-downloads',
      kind: 'temp-downloads',
      label: '临时下载缓存',
      detail: '历史中断或已完成的下载临时文件',
      path: 'D:\\EsterStudio\\data\\temp',
      bytes: 268_435_456,
      fileCount: 39,
      policy: 'user-confirm',
    },
    {
      id: 'active-slot-internal',
      kind: 'old-app-slots',
      label: '后台回退保护',
      detail: '由程序在下次启动后自动静默清理',
      path: 'D:\\EsterStudio\\app\\prev',
      bytes: 18_874_368,
      fileCount: 284,
      policy: 'auto-after-stable',
      inUse: true,
    },
  ];

  const makeStorageSnapshot = (): StorageMaintenanceSnapshot => ({
    installRoot: 'D:\\EsterStudio',
    sharedDataRoot: 'D:\\EsterStudio\\data',
    mcpBridgePath: 'D:\\EsterStudio\\mcp\\es-mcp-bridge.exe',
    mcpBridgeHealthy: true,
    totalBytes: 6_480_000_000 + storageItems.reduce((sum, row) => sum + row.bytes, 0),
    reclaimableBytes: storageItems.filter(row => !row.inUse && row.policy === 'user-confirm').reduce((sum, row) => sum + row.bytes, 0),
    autoCleanedBytes: 0,
    items: storageItems.map(item => ({ ...item })),
  });

  let storageProgress: StorageMaintenanceProgress | null = null;
  let storageProgressTimer: ReturnType<typeof setInterval> | null = null;
  let storageListeners: Array<(progress: StorageMaintenanceProgress) => void> = [];
  const emitStorageProgress = (next: StorageMaintenanceProgress) => {
    storageProgress = { ...next };
    storageListeners.forEach(fn => fn({ ...next }));
  };
  const clearStorageTimer = () => {
    if (storageProgressTimer) {
      clearInterval(storageProgressTimer);
      storageProgressTimer = null;
    }
  };

  const storage: StorageMaintenanceBridge = {
    async inspectStorage() {
      return makeStorageSnapshot();
    },
    async reclaimStorage(itemIds) {
      const targetSet = new Set(itemIds);
      let removedBytes = 0;
      const skippedIds: string[] = [];
      storageItems = storageItems.filter(item => {
        if (!targetSet.has(item.id)) return true;
        if (item.inUse) {
          skippedIds.push(item.id);
          return true;
        }
        removedBytes += item.bytes;
        return false;
      });
      return { removedBytes, skippedIds, errors: [], snapshot: makeStorageSnapshot() };
    },
    async readStorageProgress() {
      return storageProgress ? { ...storageProgress } : null;
    },
    subscribeStorageProgress(listener) {
      storageListeners.push(listener);
      return () => {
        storageListeners = storageListeners.filter(fn => fn !== listener);
      };
    },
    async cancelStorageMaintenance() {
      clearStorageTimer();
      emitStorageProgress({
        phase: 'aborted',
        origin: storageProgress?.origin ?? 'auto',
        currentLabel: storageProgress?.currentLabel ?? '旧程序槽 v2.2.2',
        message: '已暂停本次后台空间整理，剩余旧版本文件将在下次空闲时继续释放。',
      });
      return true;
    },
  };

  let closeProgressState: ApplicationCloseProgressSnapshot | null = null;
  let closeProgressListeners: Array<(snapshot: ApplicationCloseProgressSnapshot) => void> = [];
  const emitCloseProgress = (next: ApplicationCloseProgressSnapshot) => {
    closeProgressState = { ...next };
    closeProgressListeners.forEach(fn => fn({ ...next }));
  };

  const applicationClose: ApplicationCloseBridge = {
    async readApplicationCloseProgress() {
      return closeProgressState ? { ...closeProgressState } : null;
    },
    subscribeApplicationCloseProgress(listener) {
      closeProgressListeners.push(listener);
      return () => {
        closeProgressListeners = closeProgressListeners.filter(fn => fn !== listener);
      };
    },
    async respondApplicationClose(decision) {
      if (decision === 'cancel-exit' || decision === 'force-exit' || decision === 'continue-wait') {
        emitCloseProgress({
          open: false,
          phase: 'idle',
        });
      } else if (decision === 'confirm-exit') {
        const updating = Boolean(closeProgressState?.updating);
        emitCloseProgress({
          open: true,
          phase: 'native-and-storage',
          updating,
          startedAt: Date.now(),
          activeItems: updating
            ? ['正在保存当前模型项目文件', '准备重启进入新版 Ester Studio']
            : ['正在保存当前模型项目文件', '正在收尾 GPU 计算子进程'],
          canForceExit: true,
        });
      }
    },
  };

  const previewControls = {
    simulateAutoStorageCleanup() {
      clearStorageTimer();
      const totalFiles = 8220;
      const totalBytes = 91_120_640;
      const startedAt = Date.now();
      let step = 0;
      emitStorageProgress({
        phase: 'verifying',
        origin: 'auto',
        currentLabel: '旧版 v2.2.2 备份槽',
        completedFiles: 1150,
        totalFiles,
        completedBytes: Math.round(totalBytes * 0.14),
        totalBytes,
        startedAt,
      });
      storageProgressTimer = setInterval(() => {
        step++;
        if (step <= 4) {
          const ratio = Math.min(0.92, 0.14 + step * 0.2);
          emitStorageProgress({
            phase: step < 2 ? 'verifying' : 'reclaiming',
            origin: 'auto',
            currentLabel: '旧版 v2.2.2 备份槽',
            completedFiles: Math.round(totalFiles * ratio),
            totalFiles,
            completedBytes: Math.round(totalBytes * ratio),
            totalBytes,
            startedAt,
          });
        } else {
          clearStorageTimer();
          emitStorageProgress({
            phase: 'completed',
            origin: 'auto',
            currentLabel: '旧版 v2.2.2 备份槽',
            completedFiles: totalFiles,
            totalFiles,
            completedBytes: totalBytes,
            totalBytes,
            removedBytes: totalBytes,
            startedAt,
          });
        }
      }, 950);
    },
    showCloseProgressDemo(
      kind: 'closing' | 'confirm-discard' | 'confirm-running' | 'confirm-background' = 'closing',
    ) {
      if (kind === 'confirm-discard') {
        emitCloseProgress({
          open: true,
          phase: 'confirm-background',
          confirmKind: 'discard',
          updating: true,
          startedAt: Date.now(),
          activeItems: ['放弃未保存的修改：model_001'],
          canCancelClose: true,
          canForceExit: false,
        });
        return;
      }
      if (kind === 'confirm-running') {
        emitCloseProgress({
          open: true,
          phase: 'confirm-background',
          confirmKind: 'running',
          updating: true,
          startedAt: Date.now(),
          activeItems: [
            '收尾当前任务：model_001（GFN2-xTB 优化）',
            '继续退出将放弃上述工作窗中尚未保存的修改',
          ],
          canCancelClose: true,
          canForceExit: false,
        });
        return;
      }
      if (kind === 'confirm-background') {
        emitCloseProgress({
          open: true,
          phase: 'confirm-background',
          confirmKind: 'background',
          updating: true,
          startedAt: Date.now(),
          activeItems: ['正在导出计算输入文件', '自动空间整理将在退出时自动暂停让路'],
          canCancelClose: true,
          canForceExit: false,
        });
        return;
      }
      emitCloseProgress({
        open: true,
        phase: 'native-and-storage',
        updating: true,
        startedAt: Date.now() - 4000,
        activeItems: ['正在保存模型项目文件', '正在安全停止 GPU 计算子进程'],
        canCancelClose: false,
        canForceExit: true,
      });
    },
    switchUpdatePersona(persona: 'stable-customer' | 'dev-iterating' | 'dev-anchor-ready') {
      clearDownloadTimer();
      if (persona === 'stable-customer') {
        updateState = {
          currentVersion: '2.2.4',
          phase: 'available',
          channel: 'stable',
          autoDownload: true,
          applyOnExitArmed: false,
          installRoot: 'D:\\Ester Studio',
          sharedDataRoot: 'D:\\Ester Studio\\data',
          installMode: 'installed',
          notice: true,
          release: {
            ...previewRelease,
            version: '2.2.5',
            bytes: 31_580_160,
          },
        };
      } else if (persona === 'dev-iterating') {
        updateState = {
          currentVersion: '2.2.5-dev3',
          phase: 'current',
          channel: 'beta',
          anchorVersion: '2.2.4',
          canResetToAnchor: true,
          preReleaseSourceLabel: '本机发版前预演源',
          autoDownload: true,
          applyOnExitArmed: true,
          installRoot: 'D:\\Ester Studio Dev',
          sharedDataRoot: 'D:\\Ester Studio Dev\\data',
          installMode: 'installed',
          notice: false,
          release: undefined,
        };
      } else {
        updateState = {
          currentVersion: '2.2.4',
          phase: 'available',
          channel: 'beta',
          anchorVersion: '2.2.4',
          canResetToAnchor: false,
          preReleaseSourceLabel: '本机发版前预演源',
          autoDownload: false,
          applyOnExitArmed: false,
          installRoot: 'D:\\Ester Studio Dev',
          sharedDataRoot: 'D:\\Ester Studio Dev\\data',
          installMode: 'installed',
          notice: true,
          release: {
            version: '2.2.5',
            channel: 'stable',
            bytes: 31_580_160,
            fullBytes: 682_104_832,
            deliveryKind: 'delta',
            changedLayers: ['app-core'],
            publishedAt: '2026-12-06',
            notes: '• 后台自动空间整理跳过在用运行库并配顶栏进度提示，关窗自动让路零卡顿\n• 退出收尾统一升级为 Ester Studio 进度弹窗\n• 支持发版前预演锚点一键复原与真实客户跨版升级演练',
          },
        };
      }
      emitUpdate();
    },
  };

  let ocrState: OcrInstallStatus = {
    installed: false,
    bytes: 44_774_195,
  };
  const ocr: OcrInstallBridge = {
    async readOcrInstall() {
      return { ...ocrState };
    },
    async installOcr() {
      ocrState = {
        installed: true,
        bytes: 132_330_291,
        path: 'D:\\EsterStudio\\data\\components\\ocr-molvec',
      };
      return { ...ocrState };
    },
    async cancelOcrInstall() {
      ocrState = { installed: false, bytes: 44_774_195 };
      return true;
    },
    async removeOcr() {
      const removedBytes = ocrState.installed ? ocrState.bytes : 0;
      ocrState = { installed: false, bytes: 44_774_195 };
      return { removedBytes, status: { ...ocrState } };
    },
  };

  // Interactive NET models + standalone shared Torch + environment/weight install preview bridge
  let netVersion = 1;
  let sharedTorchReady: Record<NetInstallDevice, boolean> = { gpu: false, cpu: false };
  let netModels: NetModelStatus[] = previewCatalogModels.map(m => ({
    ...m,
    runtimeDevices: m.runtimeDevices ? { cpu: m.runtimeDevices.cpu, gpu: m.runtimeDevices.gpu } : { cpu: false, gpu: false },
  }));
  let anysolvReady = { gpu: false, cpu: false };
  let netMirrorPolicy: NetMirrorPolicy = 'auto-cn';
  let netListeners: Array<(s: NetInstallSnapshotV2) => void> = [];
  const activeTimers = new Map<string, ReturnType<typeof setInterval>>();
  const activeJobs = new Map<string, NetInstallSnapshotV2>();

  const emitNet = (latest?: NetInstallSnapshotV2) => {
    const jobs = Array.from(activeJobs.values());
    const payload: NetInstallSnapshotV2 = {
      ...(latest ?? { phase: 'idle' }),
      jobs,
      mirrorPolicy: netMirrorPolicy,
      cpuLightweightAvailable: true,
      sharedNetRoot: 'D:\\EsterStudio\\data\\net',
    };
    netListeners.forEach(fn => fn(payload));
    return payload;
  };

  const sharedTorchBytesFor = (device: NetInstallDevice) =>
    device === 'gpu' ? 2_867_409_626 : 113_671_330;

  const envBytesFor = (assetId: string, device: NetInstallDevice) => {
    if (assetId === SHARED_TORCH_INSTALL_ASSET) return sharedTorchBytesFor(device);
    if (device === 'cpu') {
      if (assetId === 'pet-mad-1.6-xs') return 159_383_552;
      if (assetId === 'anysolv-compact') return 174_063_616;
      return 268_435_456;
    }
    if (assetId === 'orbmol-v2' || assetId === 'orb-v3-omat') return 267_816_960;
    if (assetId === 'anysolv-compact') return 45_938_000;
    return 15_382_000;
  };

  const cloneNetModels = (): NetModelStatus[] =>
    netModels.map(m => ({ ...m, runtimeDevices: m.runtimeDevices ? { cpu: m.runtimeDevices.cpu, gpu: m.runtimeDevices.gpu } : { cpu: false, gpu: false } }));

  const net = {
    async readNetModels(): Promise<NetModelSnapshot> {
      return { version: String(netVersion), models: cloneNetModels() };
    },
    async importNetModel(request: { assetId: NetModelAssetId }): Promise<NetModelSnapshot> {
      netModels = netModels.map(m => (m.assetId === request.assetId ? { ...m, status: 'imported' as const } : m));
      netVersion++;
      return { version: String(netVersion), models: cloneNetModels() };
    },
    async openNetModelLink(): Promise<void> {},
    subscribeNetInstall(listener: (snapshot: NetInstallSnapshotV2) => void) {
      netListeners.push(listener);
      return () => {
        netListeners = netListeners.filter(fn => fn !== listener);
      };
    },
    async netInstall(request: NetInstallRequestV2): Promise<NetInstallSnapshotV2> {
      if (request.action === 'set-mirror-policy') {
        netMirrorPolicy = request.policy;
        return emitNet({ phase: 'idle' });
      }
      if (request.action === 'import-offline-bundle') {
        return emitNet({ phase: 'idle', offlineBundleOutcome: 'cancelled' });
      }
      if (request.action === 'storage' || request.action === 'clear-temp' || request.action === 'status') {
        return emitNet({ phase: 'idle', tempBytes: 0 });
      }
      if (request.action === 'cancel') {
        const key = `${request.assetId}:${request.device ?? 'gpu'}:${request.part ?? 'weight'}`;
        const t = activeTimers.get(key);
        if (t) { clearInterval(t); activeTimers.delete(key); }
        activeJobs.delete(key);
        return emitNet({ phase: 'idle', key });
      }
      if (request.action === 'plan') {
        const device = request.device ?? 'gpu';
        const sharedReady = sharedTorchReady[device];
        if (request.assetId === SHARED_TORCH_INSTALL_ASSET) {
          return {
            phase: 'idle',
            assetId: SHARED_TORCH_INSTALL_ASSET,
            device,
            mirrorPolicy: netMirrorPolicy,
            cpuLightweightAvailable: true,
            environment: {
              ready: sharedReady,
              deviceVerified: sharedReady,
              sharedReady,
              sharedPath: sharedReady || importedUnverified ? 'D:\\EsterStudio\\data\\net\\layers\\common' : undefined,
              downloadBytes: sharedReady || importedUnverified ? 0 : sharedTorchBytesFor(device),
              python: '3.12',
              torch: device === 'gpu' ? '2.10.0+cu128' : '2.10.0+cpu',
              cuda: device === 'gpu' ? '12.8' : undefined,
            },
          };
        }
        const isAnysolv = request.assetId === 'anysolv-compact';
        const model = netModels.find(m => m.assetId === request.assetId);
        const userDownload = previewUserDownload(model?.assetId);
        const envReady = sharedReady && (isAnysolv ? anysolvReady[device] : Boolean(model?.runtimeDevices?.[device]));
        const weightReady = isAnysolv ? true : Boolean(model && (model.status === 'bundled' || model.status === 'imported'));
        return {
          phase: 'idle',
          assetId: request.assetId,
          device,
          mirrorPolicy: netMirrorPolicy,
          cpuLightweightAvailable: true,
          environment: {
            ready: envReady,
            deviceVerified: envReady,
            sharedReady,
            sharedPath: sharedReady ? 'D:\\EsterStudio\\data\\net\\layers\\common' : undefined,
            downloadBytes: envReady ? 0 : envBytesFor(request.assetId, device),
            python: '3.12',
            torch: device === 'gpu' ? '2.10.0+cu128' : '2.10.0+cpu',
            cuda: device === 'gpu' ? '12.8' : undefined,
          },
          weight: isAnysolv ? undefined : {
            fileName: model?.fileName,
            bytes: model?.bytes,
            downloadUrl: userDownload ? request.mirror === 'hf-mirror' ? userDownload.mirrorUrl : userDownload.downloadUrl
              : model ? previewModelDownloadHosts[model.assetId] : undefined,
            officialDownloadUrl: userDownload?.downloadUrl,
            mirrorDownloadUrl: userDownload?.mirrorUrl,
            mirrorAvailable: Boolean(userDownload) || model?.assetId === 'pet-mad-1.6-xs' || model?.assetId === 'orbmol-v2',
            ready: weightReady,
            downloadBytes: weightReady ? 0 : model?.bytes,
            requiresImport: model?.distribution === 'user' && !userDownload,
          },
        };
      }
      if (request.action !== 'install') {
        return emitNet({ phase: 'idle' });
      }
      // action === 'install' -> run smooth 2.4s simulated progress so user can experience live download/cancel!
      const installAssetId = request.assetId;
      const device = request.device ?? 'gpu';
      const part: NetInstallPart = installAssetId === SHARED_TORCH_INSTALL_ASSET ? 'environment' : (request.part ?? 'weight');
      const key = `${installAssetId}:${device}:${part}`;
      const model = installAssetId === SHARED_TORCH_INSTALL_ASSET ? undefined : netModels.find(m => m.assetId === installAssetId);
      const totalBytes = part === 'environment' ? envBytesFor(installAssetId, device) : (model?.bytes ?? 21_000_000);
      let step = 0;
      const startJob: NetInstallSnapshotV2 = {
        key,
        phase: 'downloading',
        stage: 'downloading',
        assetId: installAssetId,
        device,
        part,
        fileName: installAssetId === SHARED_TORCH_INSTALL_ASSET
          ? (device === 'gpu' ? 'torch-2.10.0+cu128-cp312-win_amd64.whl' : 'torch-2.10.0+cpu-cp312-win_amd64.whl')
          : part === 'environment'
            ? (device === 'cpu' ? 'orb_models-0.6.1.whl' : 'orb_models-0.6.1.whl')
            : model?.fileName,
        speedBytesPerSec: 28_500_000,
        progress: { receivedBytes: Math.round(totalBytes * 0.15), totalBytes },
      };
      activeJobs.set(key, startJob);
      const timer = setInterval(() => {
        step++;
        if (step < 5) {
          const frac = Math.min(0.95, 0.15 + step * 0.2);
          activeJobs.set(key, {
            ...startJob,
            progress: { receivedBytes: Math.round(totalBytes * frac), totalBytes },
          });
          emitNet(activeJobs.get(key));
        } else if (step === 5) {
          activeJobs.set(key, { ...startJob, phase: 'verifying', stage: 'verifying', progress: { receivedBytes: totalBytes, totalBytes } });
          emitNet(activeJobs.get(key));
        } else {
          clearInterval(timer);
          activeTimers.delete(key);
          activeJobs.delete(key);
          if (installAssetId === SHARED_TORCH_INSTALL_ASSET) {
            sharedTorchReady = { ...sharedTorchReady, [device]: true };
            netVersion++;
          } else if (installAssetId === 'anysolv-compact') {
            sharedTorchReady = { ...sharedTorchReady, [device]: true };
            anysolvReady = { ...anysolvReady, [device]: true };
          } else {
            if (part === 'environment') sharedTorchReady = { ...sharedTorchReady, [device]: true };
            netModels = netModels.map(m => {
              if (m.assetId !== installAssetId) return m;
              if (part === 'weight') return { ...m, status: 'bundled' as const, installedOnDemand: true };
              const prevDevices = m.runtimeDevices ?? { cpu: false, gpu: false };
              return {
                ...m,
                runtimeAvailable: true,
                runtimeDevices: { cpu: device === 'cpu' ? true : prevDevices.cpu, gpu: device === 'gpu' ? true : prevDevices.gpu },
              };
            });
            netVersion++;
          }
          emitNet({ key, phase: 'ready', assetId: installAssetId, device, part });
        }
      }, 400);
      activeTimers.set(key, timer);
      return emitNet(startJob);
    },
  };

  return { isPreview: true as const, update, migration, storage, applicationClose, ocr, net, previewControls };
}

/** Interactive preview fixture used ONLY when ?waveAPreview=1 is explicitly active. */
export function createWaveAPreviewBridges() {
  if (!singletonPreview) singletonPreview = buildWaveAPreviewBridges();
  return singletonPreview;
}

/** Fresh isolated preview bridge instance for unit tests. */
export function createFreshWaveAPreviewBridges(options?: { importedUnverifiedNet?: boolean }) {
  return buildWaveAPreviewBridges(options);
}
