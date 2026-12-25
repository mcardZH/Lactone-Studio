import { useEffect, useRef, useState } from 'react';
import { AlertCircle, Check, CheckCircle2, FolderOpen, Loader2, X } from 'lucide-react';
import DialogShell from '../DialogShell';
import { DismissibleNotice } from '../DismissibleNotice';
import { InputSettingsAction } from '../InputSettingsLayout';
import TransferProgress, { transferSize } from './TransferProgress';
import type {
  V221MigrationBridge,
  V221MigrationInspection,
  V221MigrationItemId,
  V221MigrationPhase,
  V221MigrationProgress,
  V221MigrationResult,
} from './wave-a-contracts';

export function isMigrationProgressActive(progress?: V221MigrationProgress | null): boolean {
  if (!progress) return false;
  return (
    progress.phase === 'inspecting'
    || progress.phase === 'transferring'
    || progress.phase === 'staging-profile'
    || progress.phase === 'finalizing'
  );
}

function formatMigrationElapsed(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatSourceLabel(version?: string): string {
  return version ? `Ester Studio ${version}` : '已有 Ester Studio';
}

function migrationPhaseHeadline(progress: V221MigrationProgress | null, fallbackBusy: 'inspect' | 'migrate' | null): string {
  if (fallbackBusy === 'inspect') return '正在扫描已有 Ester Studio 目录与运行环境…';
  if (!progress) return '正在准备从已有 Ester Studio 导入…';
  switch (progress.phase) {
    case 'inspecting':
      return progress.currentLabel ? `${progress.currentLabel}…` : '正在扫描待迁移文件…';
    case 'transferring':
      return progress.currentLabel ? `正在迁移：${progress.currentLabel}` : '正在迁移运行环境与模型权重…';
    case 'staging-profile':
      return progress.currentLabel || '正在整理个人设置与凭据…';
    case 'finalizing':
      return progress.currentLabel || '正在校验完整性并收尾…';
    case 'completed':
      return '导入完成';
    case 'partial':
      return '导入已完成（含部分提示）';
    case 'cancelled':
      return '已取消导入';
    case 'failed':
      return '导入未完成';
    default:
      return '正在导入…';
  }
}

const migrationSteps: Array<{ id: V221MigrationPhase; label: string }> = [
  { id: 'inspecting', label: '扫描目录' },
  { id: 'transferring', label: '迁移环境与模型' },
  { id: 'staging-profile', label: '整理设置与凭据' },
  { id: 'finalizing', label: '校验完成' },
];

function migrationStepIndex(phase?: V221MigrationPhase): number {
  switch (phase) {
    case 'inspecting': return 0;
    case 'transferring': return 1;
    case 'staging-profile': return 2;
    case 'finalizing': return 3;
    case 'completed':
    case 'partial': return 4;
    default: return 1;
  }
}

/** Quiet top-bar pill shown during background v2.2.1 migration (e.g. installer-selected handoff). */
export function WorkspaceMigrationProgressBadge({
  progress,
  dismissed = false,
  onOpen,
}: {
  progress?: V221MigrationProgress | null;
  dismissed?: boolean;
  onOpen(): void;
}) {
  if (!progress || dismissed) return null;
  const active = isMigrationProgressActive(progress);
  const doneNotice = progress.origin === 'installer' && (progress.phase === 'completed' || progress.phase === 'partial');
  if (!active && !doneNotice) return null;

  const hasRatio = progress.phase === 'transferring' && Number.isFinite(progress.totalBytes) && progress.totalBytes > 0;
  const pct = hasRatio
    ? Math.min(100, Math.round((Math.max(0, progress.completedBytes) / progress.totalBytes) * 100))
    : undefined;
  const isPartial = progress.phase === 'partial' || progress.result?.status === 'partial';
  const label = active
    ? pct !== undefined
      ? `正在导入 ES 环境 ${pct}%`
      : '正在导入 ES 环境…'
    : isPartial
      ? '已导入 ES 环境（含提示）'
      : '已导入 ES 环境';
  const tip = active
    ? `${migrationPhaseHeadline(progress, 'migrate')}，点击查看进度`
    : isPartial
      ? '导入已完成（含部分提示），点击查看详情'
      : '已从已有 Ester Studio 完成导入，点击查看详情';

  return (
    <button
      type="button"
      className="workspace-silent-update-pill"
      data-kind="migration"
      data-phase={active ? 'downloading' : 'ready'}
      title={tip}
      onClick={onOpen}
    >
      <span className="workspace-silent-update-dot" aria-hidden="true" />
      <span>{label}</span>
    </button>
  );
}

export interface V221MigrationDialogProps {
  open: boolean;
  bridge: V221MigrationBridge;
  isPreview?: boolean;
  externalProgress?: V221MigrationProgress | null;
  ownerDocument?: Document;
  onClose(): void;
  onCompleted?(result: V221MigrationResult): void;
}

export default function V221MigrationDialog({
  open,
  bridge,
  isPreview = false,
  externalProgress = null,
  ownerDocument,
  onClose,
  onCompleted,
}: V221MigrationDialogProps) {
  const [sourceDir, setSourceDir] = useState('');
  const [inspection, setInspection] = useState<V221MigrationInspection | null>(null);
  const [selectedIds, setSelectedIds] = useState<V221MigrationItemId[]>([]);
  const [busy, setBusy] = useState<'inspect' | 'migrate' | null>(null);
  const [liveProgress, setLiveProgress] = useState<V221MigrationProgress | null>(externalProgress);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [now, setNow] = useState<number>(() => Date.now());
  const [error, setError] = useState('');
  const [cancelling, setCancelling] = useState(false);
  const [result, setResult] = useState<V221MigrationResult | null>(null);
  const suggestedLoadedRef = useRef(false);

  const effectiveProgress = externalProgress && isMigrationProgressActive(externalProgress)
    ? externalProgress
    : liveProgress ?? externalProgress;
  const migrationActive = busy === 'migrate' || isMigrationProgressActive(effectiveProgress);
  const anyBusy = busy !== null || migrationActive;
  const cancelMigrationFn = bridge.cancelMigration?.bind(bridge) ?? bridge.cancelV221Migration?.bind(bridge);

  useEffect(() => {
    if (!open) {
      setCancelling(false);
      return;
    }
    setError('');
    let active = true;
    let observed = externalProgress;
    const receive = (next: V221MigrationProgress, fromInitialRead = false) => {
      if (!active) return;
      observed = next;
      if (!isMigrationProgressActive(next)) setCancelling(false);
      // Do not overwrite a fresh manual Settings dialog open with an old finished installer session
      // unless externalProgress explicitly carried that active/failed installer state in.
      const staleFinishedRead = fromInitialRead
        && !isMigrationProgressActive(next)
        && !(externalProgress && (isMigrationProgressActive(externalProgress) || externalProgress.phase === 'failed'));
      if (staleFinishedRead) return;
      setLiveProgress(next);
      const directory = next.sourceDir;
      if (directory) setSourceDir(current => current || directory);
      if (next.result && (next.phase === 'completed' || next.phase === 'partial' || next.phase === 'failed' || next.phase === 'cancelled')) {
        setResult(next.result);
      }
    };
    const unsubscribe = bridge.subscribeV221MigrationProgress?.(next => receive(next, false));
    async function restore() {
      const snapshot = await bridge.readV221MigrationProgress?.();
      if (!active) return;
      if (snapshot) receive(snapshot, true);
      if (suggestedLoadedRef.current || isMigrationProgressActive(observed) || sourceDir) return;
      const state = await bridge.readOnboardingState();
      if (!active || isMigrationProgressActive(observed)) return;
      suggestedLoadedRef.current = true;
      if (state.suggestedSourceDir && !state.alreadyMigratedFrom) {
        setSourceDir(state.suggestedSourceDir);
        void inspect(state.suggestedSourceDir);
      }
    }
    void restore().catch(() => {});
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [bridge, open]);

  useEffect(() => {
    if (!open || !anyBusy) {
      if (!anyBusy) setStartedAt(null);
      return;
    }
    const base = startedAt ?? Date.now();
    if (startedAt === null) setStartedAt(base);
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open, anyBusy]);

  async function inspect(dir: string) {
    const trimmed = dir.trim();
    if (!trimmed) return;
    setBusy('inspect');
    setStartedAt(Date.now());
    setNow(Date.now());
    setError('');
    setResult(null);
    try {
      const next = await bridge.inspectV221Directory(trimmed);
      setInspection(next);
      setSelectedIds(next.items.filter(item => item.present).map(item => item.id));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setInspection(null);
    } finally {
      setBusy(null);
    }
  }

  async function pickDirectory() {
    setError('');
    try {
      const picked = await bridge.chooseV221Directory();
      if (!picked) return;
      setSourceDir(picked);
      await inspect(picked);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  function toggleItem(id: V221MigrationItemId) {
    setSelectedIds(prev => (prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]));
  }

  async function executeMigration() {
    if (!inspection?.valid || selectedIds.length === 0 || anyBusy) return;
    setBusy('migrate');
    setStartedAt(Date.now());
    setNow(Date.now());
    setLiveProgress(null);
    setError('');
    try {
      const next = await bridge.executeV221Migration({
        sourceDir: inspection.sourceDir,
        mode: inspection.sameDrive ? 'move-if-same-drive' : 'copy',
        itemIds: selectedIds,
      });
      setResult(next);
      if (next.status !== 'cancelled') onCompleted?.(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
      setCancelling(false);
    }
  }

  async function handleCancelMigration() {
    if (!cancelMigrationFn || cancelling) return;
    setCancelling(true);
    setError('');
    try {
      await cancelMigrationFn();
    } catch (cause) {
      setCancelling(false);
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  const chosenBytes = inspection?.items
    .filter(item => selectedIds.includes(item.id))
    .reduce((sum, item) => sum + item.bytes, 0) ?? 0;

  const elapsedMs = effectiveProgress?.elapsedMs !== undefined && effectiveProgress.elapsedMs >= 0
    ? Math.max(effectiveProgress.elapsedMs, startedAt ? now - startedAt : 0)
    : startedAt ? Math.max(0, now - startedAt) : 0;

  const hasDeterminateTransfer =
    migrationActive
    && effectiveProgress?.phase === 'transferring'
    && Number.isFinite(effectiveProgress.totalBytes)
    && effectiveProgress.totalBytes > 0;

  const progressPct = hasDeterminateTransfer && effectiveProgress
    ? Math.min(100, (Math.max(0, effectiveProgress.completedBytes) / effectiveProgress.totalBytes) * 100)
    : undefined;

  const transferSpeed = hasDeterminateTransfer && effectiveProgress && elapsedMs >= 1000 && effectiveProgress.completedBytes > 0
    ? effectiveProgress.completedBytes / (elapsedMs / 1000)
    : undefined;

  const activeStepIdx = migrationStepIndex(effectiveProgress?.phase);
  const completedCount = (result?.copiedCount ?? 0) + (result?.movedCount ?? 0) + (result?.linkedCount ?? 0);
  const resultBannerState = !result
    ? 'ready'
    : result.status === 'failed'
      ? 'error'
      : result.status === 'cancelled' || result.status === 'partial' || result.warnings.length > 0
        ? 'warning'
        : 'ready';

  return (
    <DialogShell
      open={open}
      ownerDocument={ownerDocument}
      aria-label="从已有 Ester Studio 导入数据与环境"
      className="wave-a-migration-dialog"
      backdropClassName="portable-update-backdrop"
      onCancel={onClose}
    >
      <header className="wave-a-dialog-header">
        <div>
          <h2>从已有 Ester Studio 导入数据与环境</h2>
          <p className="settings-tool-desc">
            选择 2.2.1 及以上 Ester Studio 目录，直接复用计算环境、模型权重与设置。
          </p>
        </div>
        <button type="button" className="sy-settings-close" onClick={onClose} aria-label="关闭导入窗口">
          <X size={15} strokeWidth={2} aria-hidden="true" />
        </button>
      </header>

      <div className="wave-a-migration-body">
        <div className="wave-a-dir-picker-row">
          <label className="wave-a-inline-label" htmlFor="v221-source-dir">已有 ES 目录</label>
          <input
            id="v221-source-dir"
            type="text"
            readOnly
            className="wave-a-dir-input"
            value={sourceDir}
            placeholder="点击右侧按钮选择已有的 Ester Studio 目录（2.2.1 及以上）"
            disabled={anyBusy}
            onClick={() => { if (!anyBusy) void pickDirectory(); }}
            onKeyDown={event => {
              if (!anyBusy && (event.key === 'Enter' || event.key === ' ')) {
                event.preventDefault();
                void pickDirectory();
              }
            }}
          />
          <InputSettingsAction variant="surface" disabled={anyBusy} onClick={() => void pickDirectory()}>
            <FolderOpen size={14} aria-hidden="true" /> 选择文件夹…
          </InputSettingsAction>
        </div>

        {isPreview && (
          <div className="wave-a-preview-samples">
            <span className="settings-tool-desc">测试示例：</span>
            <button type="button" className="wave-a-chip-btn" disabled={anyBusy} onClick={() => { const p = 'D:\\Ester Studio Dev'; setSourceDir(p); void inspect(p); }}>
              Ester Studio 2.2.2-dev1
            </button>
            <button type="button" className="wave-a-chip-btn" disabled={anyBusy} onClick={() => { const p = 'D:\\Old\\Ester-Studio-v2.2.1'; setSourceDir(p); void inspect(p); }}>
              旧版 2.2.1
            </button>
            <button type="button" className="wave-a-chip-btn" disabled={anyBusy} onClick={() => { const p = 'E:\\system\\Desktop\\Ester-Studio-v2.1.4'; setSourceDir(p); void inspect(p); }}>
              过旧 2.1.4（拦截）
            </button>
          </div>
        )}

        {busy === 'inspect' && (
          <section className="wave-a-migration-progress-card" role="status" aria-live="polite" aria-label="正在扫描已有目录">
            <div className="wave-a-migration-progress-head">
              <strong className="wave-a-migration-progress-title">
                <Loader2 size={15} className="wave-a-spin" aria-hidden="true" />
                <span>{migrationPhaseHeadline(null, 'inspect')}</span>
              </strong>
              <span className="wave-a-migration-elapsed">已用时 {formatMigrationElapsed(elapsedMs)}</span>
            </div>
            <TransferProgress label="扫描已有目录进度" />
            <p className="wave-a-migration-progress-hint">正在核对目录版本身份与已下载的计算环境，请稍候…</p>
          </section>
        )}

        {inspection && !inspection.valid && busy !== 'inspect' && (
          <div className="wave-a-validation-banner" data-state="error" role="alert">
            <AlertCircle size={16} aria-hidden="true" />
            <div>
              <strong>无法导入该文件夹</strong>
              <p>{inspection.message ?? '仅支持从 Ester Studio 2.2.1 及以上版本导入环境与数据；更早版本的 .es 项目文件可直接打开。'}</p>
            </div>
          </div>
        )}

        {inspection?.valid && !migrationActive && !result && (
          <section className="wave-a-inspection-card" aria-label="可导入内容">
            <div className="wave-a-inspection-head">
              <strong className="wave-a-inspection-title">已识别 {formatSourceLabel(inspection.detectedVersion)}</strong>
              <span className="wave-a-size-summary">共 {transferSize(chosenBytes)}</span>
            </div>

            <ul className="wave-a-checklist">
              {inspection.items.map(item => (
                <li key={item.id} className="wave-a-check-row">
                  <label>
                    <input
                      type="checkbox"
                      checked={selectedIds.includes(item.id)}
                      disabled={anyBusy || !item.present}
                      onChange={() => toggleItem(item.id)}
                    />
                    <span className="wave-a-check-label">{item.label}</span>
                  </label>
                  <span className="wave-a-check-meta">{transferSize(item.bytes)}</span>
                </li>
              ))}
            </ul>

            <p className="wave-a-migration-preserve-note">
              系统将自动择优迁移；原目录保持不变，确认新版可用后再决定是否删除。
            </p>
          </section>
        )}

        {migrationActive && (
          <section className="wave-a-migration-progress-card" role="status" aria-live="polite" aria-label="导入进度">
            <div className="wave-a-migration-progress-head">
              <strong className="wave-a-migration-progress-title">
                <Loader2 size={15} className="wave-a-spin" aria-hidden="true" />
                <span>{migrationPhaseHeadline(effectiveProgress, 'migrate')}</span>
              </strong>
              <span className="wave-a-migration-elapsed">已用时 {formatMigrationElapsed(elapsedMs)}</span>
            </div>

            <TransferProgress
              label="导入数据与环境进度"
              value={hasDeterminateTransfer && effectiveProgress
                ? { receivedBytes: effectiveProgress.completedBytes, totalBytes: effectiveProgress.totalBytes }
                : undefined}
              speed={transferSpeed}
            />

            <div className="wave-a-migration-progress-meta">
              <span>
                {effectiveProgress && effectiveProgress.totalFiles > 0
                  ? `已处理 ${effectiveProgress.completedFiles.toLocaleString('zh-CN')} / ${effectiveProgress.totalFiles.toLocaleString('zh-CN')} 个文件`
                  : chosenBytes > 0
                    ? `预计导入约 ${transferSize(chosenBytes)}，请稍候…`
                    : '正在安全导入计算环境与设置…'}
              </span>
              <span>原目录不会被删除</span>
            </div>

            <ol className="wave-a-migration-steps" aria-label="导入步骤">
              {migrationSteps.map((step, index) => {
                const state = index < activeStepIdx ? 'done' : index === activeStepIdx ? 'current' : 'pending';
                return (
                  <li key={step.id} className="wave-a-migration-step" data-state={state} aria-current={state === 'current' ? 'step' : undefined}>
                    {state === 'done' && <Check size={12} strokeWidth={2.4} aria-hidden="true" />}
                    <span>{step.label}</span>
                  </li>
                );
              })}
            </ol>

            <p className="wave-a-migration-progress-hint">
              {effectiveProgress?.message
                ?? '正在安全导入计算环境与数据；您可点击“后台运行”先回工作台建模，顶部状态栏会实时显示导入进度。'}
            </p>
          </section>
        )}

        {result && !migrationActive && (
          <div className="wave-a-validation-banner" data-state={resultBannerState} role="status">
            {resultBannerState === 'error'
              ? <AlertCircle size={16} aria-hidden="true" />
              : <CheckCircle2 size={16} aria-hidden="true" />}
            <div>
              <strong>
                {result.status === 'failed'
                  ? '导入未完成'
                  : result.status === 'cancelled'
                    ? '已取消导入'
                    : result.status === 'partial'
                      ? `导入已完成（含部分提示${result.migratedBytes > 0 ? ` · ${transferSize(result.migratedBytes)}` : ''}${completedCount > 0 ? ` · ${completedCount.toLocaleString('zh-CN')} 项` : ''}）`
                      : `导入完成（${transferSize(result.migratedBytes)}${completedCount > 0 ? ` · ${completedCount.toLocaleString('zh-CN')} 项` : ''}）`}
              </strong>
              <p>
                {result.status === 'failed'
                  ? '原目录与当前设置均已完整保留，排查提示后可重新尝试导入。'
                  : result.status === 'cancelled'
                    ? '已停止当前导入任务；原目录保持不变，已完成校验的部分下次会自动跳过。'
                    : result.status === 'partial'
                      ? '部分组件已导入或保留，其余提示见下方说明；原目录未作删除，可排查后再次导入。'
                      : result.restartRequired
                        ? '已成功导入计算环境与个人设置，重启 Ester Studio 后新配置与登录凭据将自动生效。原目录已保留。'
                        : '已成功导入计算环境与个人设置，原目录已保留；确认新版可用后再决定是否删除。'}
              </p>
              {result.warnings.length > 0 && (
                <p>{result.warnings.join('；')}</p>
              )}
            </div>
          </div>
        )}

        {error && <DismissibleNotice identity={error}>{error}</DismissibleNotice>}
      </div>

      <footer className="wave-a-dialog-footer">
        <span className="settings-tool-desc">支持 2.2.1 及以上导入；历史 <code>.es</code> 项目可直接打开。</span>
        <div className="settings-tool-actions">
          {migrationActive && cancelMigrationFn && (
            <InputSettingsAction variant="surface" disabled={cancelling} onClick={() => void handleCancelMigration()}>
              {cancelling ? '正在取消…' : '取消导入'}
            </InputSettingsAction>
          )}
          <InputSettingsAction variant="surface" disabled={busy === 'inspect'} onClick={onClose}>
            {migrationActive ? '后台运行' : result ? '完成' : '取消'}
          </InputSettingsAction>
          {!result && (
            <InputSettingsAction
              variant="primary"
              data-busy={migrationActive || busy === 'inspect' ? 'true' : undefined}
              disabled={anyBusy || !inspection?.valid || selectedIds.length === 0}
              onClick={() => void executeMigration()}
            >
              {migrationActive
                ? progressPct !== undefined
                  ? `正在导入（${progressPct >= 100 ? '100' : progressPct.toFixed(0)}%）…`
                  : '正在导入…'
                : busy === 'inspect'
                  ? '正在扫描…'
                  : `开始导入（${transferSize(chosenBytes)}）`}
            </InputSettingsAction>
          )}
        </div>
      </footer>
    </DialogShell>
  );
}
