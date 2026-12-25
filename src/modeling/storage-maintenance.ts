export type StorageBucketKind =
  | 'old-app-slots'
  | 'old-torch-layers'
  | 'retired-net-models'
  | 'orphan-update-txns'
  | 'temp-downloads'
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
  /** Allocated bytes inventoried for maintenance, including in-use items, with hard links counted once. */
  totalBytes: number;
  reclaimableBytes: number;
  autoCleanedBytes?: number;
  items: StorageReclaimItem[];
}

export interface StorageMaintenanceBridge {
  inspectStorage(): Promise<StorageMaintenanceSnapshot>;
  reclaimStorage(itemIds: string[]): Promise<{
    removedBytes: number;
    skippedIds: string[];
    errors: string[];
    snapshot: StorageMaintenanceSnapshot;
  }>;
}
