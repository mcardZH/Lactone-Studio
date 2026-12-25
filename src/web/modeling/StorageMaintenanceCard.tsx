import { useEffect, useState } from 'react';
import { PauseCircle, Trash2 } from 'lucide-react';
import { DismissibleNotice } from '../DismissibleNotice';
import { InputSettingsAction } from '../InputSettingsLayout';
import TransferProgress, { transferSize } from './TransferProgress';
import type {
  StorageMaintenanceBridge,
  StorageMaintenanceProgress,
  StorageMaintenanceSnapshot,
  StorageReclaimItem,
} from './wave-a-contracts';

export interface GroupedStorageDisplayItem {
  key: string;
  ids: string[];
  label: string;
  detail: string;
  bytes: number;
}

export function groupStorageDisplayItems(items: readonly StorageReclaimItem[]): GroupedStorageDisplayItem[] {
  const out: GroupedStorageDisplayItem[] = [];
  let offlinePoolGroup: GroupedStorageDisplayItem | undefined;
  let offlinePoolCount = 0;

  for (const item of items) {
    if (item.inUse || item.policy !== 'user-confirm') continue;
    if (item.kind === 'offline-net-pool' || item.label === '本地安装缓存') {
      offlinePoolCount++;
      if (!offlinePoolGroup) {
        offlinePoolGroup = {
          key: 'group:offline-net-pool',
          ids: [item.id],
          label: 'NET 安装包缓存',
          detail: '安装解压完成后保留的原始包副本；清理不影响当前已安装的 NET 运行环境与模型权重。',
          bytes: item.bytes,
        };
        out.push(offlinePoolGroup);
      } else {
        offlinePoolGroup.ids.push(item.id);
        offlinePoolGroup.bytes += item.bytes;
        offlinePoolGroup.label = `NET 安装包缓存（共 ${offlinePoolCount} 项）`;
      }
      continue;
    }
    out.push({
      key: item.id,
      ids: [item.id],
      label: item.label,
      detail: item.detail,
      bytes: item.bytes,
    });
  }
  return out;
}

export function formatStorageBannerCopy(progress: StorageMaintenanceProgress): {
  title: string;
  actionLabel: string;
  pendingActionLabel: string;
  footnote: string;
} {
  const isManual = progress.origin === 'manual';
  const rawTarget = progress.currentLabel === '本地安装缓存' ? 'NET 安装包缓存' : progress.currentLabel;
  if (isManual) {
    return {
      title: progress.phase === 'verifying'
        ? `正在核对${rawTarget ? ` ${rawTarget}` : '已选缓存文件'}…`
        : `正在清理${rawTarget ? ` ${rawTarget}` : '已选缓存文件'}…`,
      actionLabel: '取消清理',
      pendingActionLabel: '正在取消…',
      footnote: '仅清理您勾选的离线安装包缓存或临时文件；当前程序版本与已安装的 NET 运行环境、模型权重均完整保留。',
    };
  }
  return {
    title: progress.phase === 'verifying'
      ? `正在核对${rawTarget ? ` ${rawTarget}` : '过期旧版备份'}…`
      : `正在释放${rawTarget ? ` ${rawTarget}` : '过期旧版空间'}…`,
    actionLabel: '暂停本次整理',
    pendingActionLabel: '正在暂停…',
    footnote: '仅自动清理已退役的前前代旧程序槽与过期临时文件（当前版与上一版回退保护槽完整保留）；关闭软件或重启更新时将自动暂停让路，不会阻塞退出。',
  };
}

export function isStorageProgressActive(progress?: StorageMaintenanceProgress | null): boolean {
  if (!progress) return false;
  return (
    progress.phase === 'scanning'
    || progress.phase === 'verifying'
    || progress.phase === 'reclaiming'
  );
}

function storageProgressRatio(progress: StorageMaintenanceProgress): number | undefined {
  if (typeof progress.totalFiles === 'number' && progress.totalFiles > 0 && typeof progress.completedFiles === 'number') {
    return Math.min(100, Math.round((Math.max(0, progress.completedFiles) / progress.totalFiles) * 100));
  }
  if (typeof progress.totalBytes === 'number' && progress.totalBytes > 0 && typeof progress.completedBytes === 'number') {
    return Math.min(100, Math.round((Math.max(0, progress.completedBytes) / progress.totalBytes) * 100));
  }
  return undefined;
}

/** Quiet top-bar pill shown when background slot/cache cleanup is actively freeing disk space. */
export function WorkspaceStorageProgressBadge({
  progress,
  onOpen,
}: {
  progress?: StorageMaintenanceProgress | null;
  onOpen(): void;
}) {
  if (!isStorageProgressActive(progress) || !progress) return null;
  const pct = storageProgressRatio(progress);
  const isManual = progress.origin === 'manual';
  const cleanedLabel = progress.currentLabel
    ? progress.currentLabel
      .replace(/^本地安装缓存$/, '缓存')
      .replace(/^旧程序槽\s*/, '旧版 ')
      .replace(/\s*(?:备份槽|程序槽)$/, '')
    : '';
  const shortTarget = cleanedLabel ? `${cleanedLabel} ` : isManual ? '缓存' : '旧版';
  const verb = isManual ? '正在清理' : '正在释放';
  const label = pct !== undefined
    ? `${verb}${shortTarget}${isManual && shortTarget === '缓存' ? '' : '空间'} ${pct}%`
    : `${verb}${shortTarget}${isManual && shortTarget === '缓存' ? '' : '空间'}…`;
  const tip = isManual
    ? `${progress.currentLabel ? `正在清理 ${progress.currentLabel}` : '正在清理已选缓存文件'}（当前程序版本与已安装环境不受影响），点击查看详情`
    : `${progress.currentLabel ? `正在后台回收 ${progress.currentLabel}` : '正在后台释放过期旧版空间'}（关闭软件或重启更新时将自动暂停让路），点击查看详情`;

  return (
    <button
      type="button"
      className="workspace-silent-update-pill"
      data-kind="storage"
      data-phase="downloading"
      title={tip}
      onClick={onOpen}
    >
      <span className="workspace-silent-update-dot" aria-hidden="true" />
      <span>{label}</span>
    </button>
  );
}

export interface StorageMaintenanceCardProps {
  bridge: StorageMaintenanceBridge;
  active: boolean;
  isPreview?: boolean;
  onOpenMigration?(): void;
}

export default function StorageMaintenanceCard({
  bridge,
  active,
  onOpenMigration,
}: StorageMaintenanceCardProps) {
  const [snapshot, setSnapshot] = useState<StorageMaintenanceSnapshot | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [busy, setBusy] = useState<'inspect' | 'reclaim' | null>(null);
  const [liveProgress, setLiveProgress] = useState<StorageMaintenanceProgress | null>(null);
  const [pausingAuto, setPausingAuto] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);

  useEffect(() => {
    let alive = true;
    const receive = (next: StorageMaintenanceProgress) => {
      if (!alive) return;
      setLiveProgress(next);
      if (next.origin === 'auto' && next.phase === 'completed' && typeof next.removedBytes === 'number' && next.removedBytes > 0) {
        setNotice({ text: `已自动释放 ${transferSize(next.removedBytes)} 过期旧版空间。` });
      } else if (next.phase === 'aborted' && next.message) {
        setNotice({ text: next.message });
      }
    };
    const unsub = bridge.subscribeStorageProgress?.(receive);
    void bridge.readStorageProgress?.().then(initial => {
      if (initial) receive(initial);
    }).catch(() => {});
    return () => {
      alive = false;
      unsub?.();
    };
  }, [bridge]);

  useEffect(() => {
    if (!active) return;
    let alive = true;
    setBusy('inspect');
    void bridge.inspectStorage().then(next => {
      if (!alive) return;
      setSnapshot(next);
      setSelectedIds(next.items.filter(item => !item.inUse && item.policy === 'user-confirm').map(item => item.id));
    }).catch(cause => {
      if (alive) setNotice({ text: cause instanceof Error ? cause.message : String(cause), error: true });
    }).finally(() => {
      if (alive) setBusy(null);
    });
    return () => { alive = false; };
  }, [active, bridge]);

  function toggleGroup(ids: readonly string[]) {
    setSelectedIds(prev => {
      const allSelected = ids.every(id => prev.includes(id));
      if (allSelected) return prev.filter(id => !ids.includes(id));
      const merged = new Set(prev);
      for (const id of ids) merged.add(id);
      return [...merged];
    });
  }

  async function reclaimSelected() {
    if (!snapshot || selectedIds.length === 0 || busy) return;
    setBusy('reclaim');
    setNotice(null);
    try {
      const outcome = await bridge.reclaimStorage(selectedIds);
      setSnapshot(outcome.snapshot);
      setSelectedIds(outcome.snapshot.items.filter(item => !item.inUse && item.policy === 'user-confirm').map(item => item.id));
      if (outcome.errors.length) {
        setNotice({ text: `已释放 ${transferSize(outcome.removedBytes)}；部分文件正在使用，稍后可重试。`, error: true });
      } else {
        setNotice({ text: `已释放 ${transferSize(outcome.removedBytes)} 空间。` });
      }
    } catch (cause) {
      setNotice({ text: cause instanceof Error ? cause.message : String(cause), error: true });
    } finally {
      setBusy(null);
    }
  }

  // Only surface user-decision reclaim items; internal rollback slots are cleaned silently by the app.
  const visibleItems = snapshot?.items.filter(item => !item.inUse && item.policy === 'user-confirm') ?? [];
  const groupedItems = groupStorageDisplayItems(snapshot?.items ?? []);
  const selectedBytes = visibleItems
    .filter(item => selectedIds.includes(item.id))
    .reduce((sum, item) => sum + item.bytes, 0);
  const allVisibleSelected = visibleItems.length > 0 && visibleItems.every(item => selectedIds.includes(item.id));
  const buttonBytes = selectedBytes > 0
    ? selectedBytes
    : allVisibleSelected && snapshot && snapshot.reclaimableBytes > 0
      ? snapshot.reclaimableBytes
      : 0;

  const autoActive = isStorageProgressActive(liveProgress);
  const bannerCopy = liveProgress ? formatStorageBannerCopy(liveProgress) : null;
  const autoByBytes = Boolean(
    liveProgress && typeof liveProgress.totalBytes === 'number' && liveProgress.totalBytes > 0 && typeof liveProgress.completedBytes === 'number',
  );
  const autoValue = autoByBytes && liveProgress
    ? { receivedBytes: liveProgress.completedBytes!, totalBytes: liveProgress.totalBytes! }
    : liveProgress && typeof liveProgress.totalFiles === 'number' && liveProgress.totalFiles > 0 && typeof liveProgress.completedFiles === 'number'
      ? { receivedBytes: liveProgress.completedFiles, totalBytes: liveProgress.totalFiles }
      : undefined;
  const autoUnit: 'bytes' | 'items' = autoByBytes ? 'bytes' : 'items';

  async function pauseAutoMaintenance() {
    if (!bridge.cancelStorageMaintenance || pausingAuto) return;
    setPausingAuto(true);
    try {
      await bridge.cancelStorageMaintenance();
    } finally {
      setPausingAuto(false);
    }
  }

  return (
    <section className="sy-settings-card wave-a-storage-card" aria-label="存储与空间清理">
      <div className="wave-a-storage-header">
        <div className="wave-a-storage-header-row">
          <div>
            <h3>空间管理</h3>
            {snapshot && (
              <p className="settings-tool-desc">
                旧版与缓存占用 {transferSize(snapshot.totalBytes)}
                {visibleItems.length > 0 ? ` · 可清理 ${transferSize(snapshot.reclaimableBytes)}` : ' · 暂无可清理的旧文件'}
              </p>
            )}
          </div>
          <div className="settings-tool-actions">
            {onOpenMigration && (
              <InputSettingsAction variant="surface" disabled={!!busy} onClick={onOpenMigration}>
                从已有 ES 导入…
              </InputSettingsAction>
            )}
            {visibleItems.length > 0 && (
              <InputSettingsAction
                variant="primary"
                disabled={!!busy || selectedIds.length === 0}
                onClick={() => void reclaimSelected()}
              >
                <Trash2 size={14} aria-hidden="true" />
                {busy === 'reclaim'
                  ? '正在清理…'
                  : buttonBytes > 0
                    ? `清理已选（${transferSize(buttonBytes)}）`
                    : '清理已选'}
              </InputSettingsAction>
            )}
          </div>
        </div>
      </div>

      {autoActive && liveProgress && bannerCopy && (
        <div className="settings-tool-detail wave-a-storage-auto-banner" role="status">
          <div className="wave-a-release-head">
            <p>
              <strong>{bannerCopy.title}</strong>
              {typeof liveProgress.totalBytes === 'number' && liveProgress.totalBytes > 0 && (
                <span className="settings-tool-desc"> · 约 {transferSize(liveProgress.totalBytes)}</span>
              )}
            </p>
            {bridge.cancelStorageMaintenance && (
              <InputSettingsAction
                variant="surface"
                disabled={pausingAuto}
                onClick={() => void pauseAutoMaintenance()}
              >
                <PauseCircle size={13} aria-hidden="true" />
                {pausingAuto ? bannerCopy.pendingActionLabel : bannerCopy.actionLabel}
              </InputSettingsAction>
            )}
          </div>
          <TransferProgress
            label={liveProgress.origin === 'manual' ? '缓存清理进度' : '后台空间释放进度'}
            value={autoValue}
            unit={autoUnit}
          />
          <p className="settings-tool-desc">
            {bannerCopy.footnote}
          </p>
        </div>
      )}

      {groupedItems.length > 0 && (
        <ul className="wave-a-storage-list" aria-label="可清理项目">
          {groupedItems.map(group => {
            const checked = group.ids.every(id => selectedIds.includes(id));
            return (
              <li key={group.key} className="wave-a-storage-row">
                <label className="wave-a-storage-check">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!!busy}
                    onChange={() => toggleGroup(group.ids)}
                  />
                  <div className="wave-a-storage-row-main">
                    <div className="wave-a-storage-row-title">
                      <strong>{group.label}</strong>
                    </div>
                    <p className="settings-tool-desc">{group.detail}</p>
                  </div>
                </label>
                <div className="wave-a-storage-row-size">
                  <strong>{transferSize(group.bytes)}</strong>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {!snapshot && busy === 'inspect' && <p className="settings-tool-desc" role="status">正在统计占用空间…</p>}
      {notice && (
        <DismissibleNotice identity={notice.text} role={notice.error ? 'alert' : 'status'}>
          {notice.text}
        </DismissibleNotice>
      )}
    </section>
  );
}
