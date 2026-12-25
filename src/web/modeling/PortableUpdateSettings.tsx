import { useEffect, useRef, useState } from 'react';
import { Check, CheckCircle2, Download, FolderInput, RefreshCw, RotateCcw } from 'lucide-react';
import type { PortableUpdateBridge } from '../../modeling/portable-update';
import DialogShell from '../DialogShell';
import { DismissibleNotice } from '../DismissibleNotice';
import { InputSettingsAction, InputSettingsCheckbox } from '../InputSettingsLayout';
import TransferProgress, { transferSize } from './TransferProgress';
import { scheduleWhenPointerIdle } from './startup-idle-gate';
import type {
  PortableUpdateBridgeV2,
  PortableUpdateRequestV2,
  PortableUpdateSnapshotV2,
} from './wave-a-contracts';

const phaseLabels: Record<PortableUpdateSnapshotV2['phase'], string> = {
  idle: '已是最新版本',
  checking: '正在检查更新…',
  available: '发现新版本',
  current: '已是最新版本',
  downloading: '正在后台下载更新…',
  verifying: '正在校验更新…',
  ready: '新版本已准备好',
  applying: '正在更新…',
  failed: '检查或更新未完成',
  rolledBack: '已恢复到上一版本',
  unavailable: '当前环境暂不支持自动更新',
};

function isAbortError(cause: unknown): boolean {
  if (!cause) return false;
  if (cause instanceof Error && (cause.name === 'AbortError' || /operation was aborted|aborted/i.test(cause.message))) {
    return true;
  }
  return /this operation was aborted/i.test(String(cause));
}

export function usePortableUpdate(
  bridge: Partial<PortableUpdateBridgeV2 | PortableUpdateBridge> | undefined,
  enabled: boolean,
  automatic = false,
) {
  const [snapshot, setSnapshot] = useState<PortableUpdateSnapshotV2>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState<PortableUpdateRequestV2['action']>();
  const [cancelUnsupported, setCancelUnsupported] = useState(false);
  const alive = useRef(false);
  const revision = useRef(0);
  const requestPending = useRef(false);
  const latestSnapshot = useRef<PortableUpdateSnapshotV2>(undefined);
  latestSnapshot.current = snapshot;
  const startup = useRef<{ bridge: Partial<PortableUpdateBridgeV2 | PortableUpdateBridge>; result: Promise<PortableUpdateSnapshotV2> }>(undefined);

  useEffect(() => {
    if (!enabled || !bridge?.portableUpdate) return;
    alive.current = true;
    const sequence = ++revision.current;
    setError('');
    setCancelUnsupported(false);
    const typedBridge = bridge as Partial<PortableUpdateBridgeV2>;
    const unsubscribe = typedBridge.subscribePortableUpdate?.(next => {
      if (!alive.current) return;
      revision.current++;
      setSnapshot(next);
      setError('');
    });
    const applyResult = (promise: Promise<PortableUpdateSnapshotV2>) => {
      void promise
        .then(next => { if (alive.current && sequence === revision.current) setSnapshot(next); })
        .catch(cause => { if (alive.current && sequence === revision.current && !isAbortError(cause)) setError(cause instanceof Error ? cause.message : String(cause)); });
    };
    if (!automatic) {
      applyResult(typedBridge.portableUpdate!({ action: 'status' }));
      return () => { alive.current = false; revision.current++; unsubscribe?.(); };
    }
    if (startup.current?.bridge === bridge) {
      applyResult(startup.current.result);
      return () => { alive.current = false; revision.current++; unsubscribe?.(); };
    }
    const cancelIdle = scheduleWhenPointerIdle(() => {
      if (!alive.current) return;
      if (startup.current?.bridge !== bridge) {
        startup.current = { bridge, result: typedBridge.portableUpdate!({ action: 'check', automatic: true }) };
      }
      applyResult(startup.current.result);
    }, { minDelayMs: 1200, bootQuietUntilMs: 1800, settleAfterPointerMs: 450, idleTimeoutMs: 600 });
    return () => { cancelIdle(); alive.current = false; revision.current++; unsubscribe?.(); };
  }, [automatic, bridge, enabled]);

  async function run(request: PortableUpdateRequestV2) {
    if (!bridge?.portableUpdate) return;
    if (requestPending.current && request.action !== 'cancel' && request.action !== 'set-auto-update') return;
    requestPending.current = true;
    setPending(request.action);
    setError('');
    if (request.action === 'dismiss') setSnapshot(value => value && { ...value, notice: false });
    const sequence = ++revision.current;
    try {
      const next = await (bridge as PortableUpdateBridgeV2).portableUpdate(request);
      if (alive.current && sequence === revision.current) setSnapshot(next);
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      if (
        request.action === 'cancel'
        && /无效的更新操作|invalid.*action/i.test(msg)
      ) {
        if (latestSnapshot.current?.autoDownload) {
          try {
            const fallback = await (bridge as PortableUpdateBridgeV2).portableUpdate({
              action: 'set-auto-update',
              enabled: false,
              armOnExit: false,
            });
            if (alive.current && sequence === revision.current) setSnapshot(fallback);
            return;
          } catch (inner) {
            if (alive.current && sequence === revision.current && !isAbortError(inner)) {
              setError(inner instanceof Error ? inner.message : String(inner));
            }
            return;
          }
        }
        if (alive.current && sequence === revision.current) {
          setCancelUnsupported(true);
        }
        return;
      }
      if (alive.current && sequence === revision.current && !isAbortError(cause)) {
        setError(msg);
      }
    } finally {
      requestPending.current = false;
      if (alive.current && sequence === revision.current) setPending(undefined);
      else if (alive.current) setPending(current => (current === request.action ? undefined : current));
    }
  }
  return { snapshot, error, pending, cancelUnsupported, run };
}

const updateStages = ['准备更新', '安装更新', '重启软件'];
const anchorResetStages = ['校验锚点', '切回槽位', '关闭程序'];

function formatElapsed(milliseconds: number) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  return [Math.floor(seconds / 60), seconds % 60].map(value => String(value).padStart(2, '0')).join(':');
}

/** Quiet top-bar pill shown when a new version is discovered, downloading, or ready to install. */
export function WorkspaceSilentUpdateBadge({
  snapshot,
  onOpenSettings,
  onApply,
}: {
  snapshot?: PortableUpdateSnapshotV2;
  onOpenSettings(): void;
  onApply(): void;
}) {
  if (!snapshot?.release) return null;
  if (
    snapshot.phase !== 'available'
    && snapshot.phase !== 'ready'
    && snapshot.phase !== 'downloading'
    && snapshot.phase !== 'verifying'
  ) {
    return null;
  }
  const ready = snapshot.phase === 'ready';
  const available = snapshot.phase === 'available';
  const version = snapshot.release.version;
  const pct = snapshot.phase === 'downloading'
    && snapshot.progress?.totalBytes
    && snapshot.progress.totalBytes > 0
    ? Math.min(100, Math.round((snapshot.progress.receivedBytes / snapshot.progress.totalBytes) * 100))
    : undefined;
  const label = ready
    ? '有新版本 · 重启更新'
    : available
      ? `发现新版本 ${version}`
      : pct !== undefined
        ? `正在下载更新 ${pct}%`
        : '正在下载更新…';
  const tip = ready
    ? `Ester Studio ${version} 已下载完成，点击查看或重启更新`
    : available
      ? `发现新版本 Ester Studio ${version}，点击前往查看与下载`
      : `正在下载 Ester Studio ${version}…`;
  return (
    <button
      type="button"
      className="workspace-silent-update-pill"
      data-phase={snapshot.phase}
      title={tip}
      onClick={onOpenSettings}
      onDoubleClick={ready && !snapshot.busy ? onApply : undefined}
    >
      <span className="workspace-silent-update-dot" aria-hidden="true" />
      <span>{label}</span>
    </button>
  );
}

/** The current workbench hosts preparation until the independent updater takes over. */
export function PortableUpdateProgress({
  snapshot,
  open,
  ownerDocument,
  onCancel,
  cancelling = false,
}: {
  snapshot: PortableUpdateSnapshotV2;
  open: boolean;
  ownerDocument?: Document;
  onCancel?(): void;
  cancelling?: boolean;
}) {
  const [fallbackStart] = useState(Date.now);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open]);
  const startedAt = typeof snapshot.startedAt === 'number' && Number.isFinite(snapshot.startedAt)
    ? snapshot.startedAt : fallbackStart;
  const release = snapshot.release;
  const resettingAnchor = Boolean(snapshot.resettingToAnchor);
  const verifyingAnchor = resettingAnchor && snapshot.phase === 'verifying';
  const anchorTag = snapshot.anchorVersion ? `v${snapshot.anchorVersion}` : '正式锚点';
  const headline = resettingAnchor
    ? verifyingAnchor
      ? `正在校验正式版锚点 ${anchorTag}`
      : `正在切回正式版锚点 ${anchorTag} 并关闭程序`
    : '正在更新 Ester Studio';
  const progressValue = verifyingAnchor
    && snapshot.progress
    && snapshot.progress.totalBytes
    && snapshot.progress.totalBytes > 0
    ? snapshot.progress
    : undefined;
  const metaCopy = resettingAnchor
    ? verifyingAnchor
      ? `正在校验盘上保留的纯净 ${anchorTag} 槽位完整性；完成后将自动关闭程序，下次打开即自动切回。`
      : `校验已通过，正在切回 ${anchorTag} 槽位并安全关闭程序；下次打开 Ester Studio 将自动进入 ${anchorTag}。`
    : '更新完成后将自动重新打开，您的模型、环境与设置均会保留。';
  const stages = resettingAnchor ? anchorResetStages : updateStages;
  const activeStage = resettingAnchor ? (verifyingAnchor ? 0 : 1) : 0;

  return <DialogShell
    open={open}
    ownerDocument={ownerDocument}
    aria-label={headline}
    className="portable-update-progress"
    backdropClassName="portable-update-backdrop"
    data-anchor-reset={resettingAnchor ? snapshot.phase : undefined}
    onCancel={() => {
      if (verifyingAnchor && onCancel && !cancelling) onCancel();
    }}
  >
    <header>
      <p className="portable-update-version">
        版本 {snapshot.currentVersion}
        {resettingAnchor && snapshot.anchorVersion
          ? ` → ${snapshot.anchorVersion}`
          : release && ` → ${release.version}`}
      </p>
      <h2><span role="status">{headline}</span></h2>
    </header>
    <TransferProgress
      label={verifyingAnchor ? '锚点校验进度' : resettingAnchor ? '切回锚点进度' : '更新进度'}
      value={progressValue}
      unit={verifyingAnchor ? 'items' : 'bytes'}
    />
    <div className="portable-update-progress-meta">
      <span>{metaCopy}</span>
      <span>已用时 {formatElapsed(now - startedAt)}</span>
    </div>
    <ol className="portable-update-stages" aria-label={resettingAnchor ? '切回锚点阶段' : '更新阶段'}>
      {stages.map((label, index) => (
        <li key={label} aria-current={index === activeStage ? 'step' : undefined}>
          {index < activeStage && <CheckCircle2 size={12} aria-hidden="true" style={{ marginRight: 4 }} />}
          {label}
        </li>
      ))}
    </ol>
    {verifyingAnchor && onCancel && (
      <div className="es-close-dialog-footer">
        <div className="settings-tool-actions">
          <InputSettingsAction variant="surface" disabled={cancelling} onClick={onCancel}>
            {cancelling ? '正在取消…' : '取消切回'}
          </InputSettingsAction>
        </div>
      </div>
    )}
  </DialogShell>;
}

export default function PortableUpdateSettings({
  bridge,
  onOpenMigration,
}: {
  bridge?: Partial<PortableUpdateBridgeV2 | PortableUpdateBridge>;
  isPreview?: boolean;
  onOpenMigration?(): void;
}) {
  const { snapshot, error, pending, cancelUnsupported, run } = usePortableUpdate(bridge, true);
  const phase = snapshot?.phase;
  const release = snapshot?.release;
  const progress = snapshot?.progress;
  const resettingAnchor = Boolean(snapshot?.resettingToAnchor && (phase === 'verifying' || phase === 'applying'))
    || pending === 'reset-to-anchor';
  const applying = phase === 'applying' || pending === 'apply' || resettingAnchor;
  const mutating = !!pending || phase === 'downloading' || phase === 'verifying' || applying;
  const busy = mutating || phase === 'checking';
  const rawFailure = error || snapshot?.error;
  const failure = rawFailure && isAbortError(rawFailure) ? '' : rawFailure;
  const rollback = snapshot?.rollbackMessage;
  const canApply = phase === 'ready';
  const downloading = phase === 'downloading' || phase === 'verifying';
  const autoUpdateEnabled = snapshot?.autoDownload ?? false;
  const applyOnExitArmed = snapshot?.applyOnExitArmed === true;
  const anchorVersion = snapshot?.anchorVersion;
  const canResetToAnchor = Boolean(anchorVersion && snapshot?.canResetToAnchor && snapshot.currentVersion !== anchorVersion);
  const atAnchorBaseline = Boolean(anchorVersion && snapshot?.currentVersion === anchorVersion);
  const [deferNotice, setDeferNotice] = useState(false);
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);

  const statusState: 'ready' | 'partial' | 'error' | 'busy' | 'unconfigured' =
    phase === 'applying' || pending === 'apply' || (pending === 'chooseZip' && phase !== 'verifying')
      || phase === 'checking' || phase === 'downloading' || phase === 'verifying'
      || (!phase && !error)
      ? 'busy'
      : !phase || phase === 'failed'
        ? 'error'
        : phase === 'unavailable'
          ? 'unconfigured'
          : phase === 'available' || phase === 'ready' || phase === 'rolledBack'
            ? 'partial'
            : 'ready';

  async function toggleAutoUpdate(enabled: boolean) {
    if (!enabled) setDeferNotice(false);
    await run({ action: 'set-auto-update', enabled, armOnExit: enabled });
  }

  return <div className="sy-settings-card wave-a-update-card" aria-label="更新状态">
    <div className="portable-update-header">
      <div className="wave-a-update-identity">
        {snapshot && <p className="wave-a-update-version-text">版本 <strong>{snapshot.currentVersion}</strong></p>}
        <p className="settings-tool-status portable-update-status" data-state={statusState} role="status">{resettingAnchor ? '正在切回正式锚点…' : phase === 'applying' ? phaseLabels.applying : pending === 'apply' ? '正在退出以完成更新…' :
          phase ? phaseLabels[phase] : error ? '无法读取更新状态' : '正在读取…'}</p>
      </div>
      <InputSettingsAction variant="surface" disabled={busy || phase === 'unavailable'} onClick={() => { setDeferNotice(false); void run({ action: 'check' }); }}>
        <RefreshCw size={13} aria-hidden="true" /> 检查更新
      </InputSettingsAction>
    </div>

    <div className="wave-a-update-simple-pref">
      <InputSettingsCheckbox
        label="自动下载新版本，并在关闭软件后静默完成更新"
        checked={autoUpdateEnabled}
        disabled={phase === 'unavailable' || phase === 'verifying' || applying || pending === 'set-auto-update'}
        onChange={enabled => void toggleAutoUpdate(enabled)}
      />
      {phase !== 'unavailable' && <p className="wave-a-update-pref-note">默认在启动与后台运行期间自动检查新版本并提示，由您决定何时下载与更新。</p>}
    </div>

    {release && <div className="settings-tool-detail wave-a-release-detail">
      <div className="wave-a-release-head">
        <p>
          <strong>Ester Studio {release.version}</strong>
          {release.bytes !== undefined && release.bytes > 0 && <span className="settings-tool-desc"> · {transferSize(release.bytes)}</span>}
        </p>
        {canApply ? (
          <span className="wave-a-delta-pill" data-state="ready">已下载，可直接安装</span>
        ) : downloading ? (
          <span className="wave-a-delta-pill">{phase === 'verifying' ? '正在校验…' : '下载中…'}</span>
        ) : (
          <span className="wave-a-delta-pill" data-state="available">可下载更新</span>
        )}
      </div>

      {release.notes && <div className="settings-release-notes">{release.notes}</div>}

      {phase === 'downloading' && <TransferProgress value={progress} label="下载更新进度"/>}
      {phase === 'verifying' && <TransferProgress label="校验更新进度"/>}

      <div className="settings-tool-actions">
        {release.requiresInstaller ? (
          release.downloadPageUrl && <a
            className="shared-input-action button button-primary"
            href={release.downloadPageUrl}
            target="_blank"
            rel="noreferrer"
          >
            前往下载新版安装器 ↗
          </a>
        ) : canApply ? (
          <>
            <InputSettingsAction variant="primary" disabled={busy || snapshot?.busy} onClick={() => void run({ action: 'apply' })}>
              立即重启更新
            </InputSettingsAction>
            <InputSettingsAction
              variant="surface"
              disabled={busy || applyOnExitArmed}
              onClick={() => { setDeferNotice(true); void run({ action: 'arm-apply-on-exit', enabled: true }); }}
            >
              {applyOnExitArmed ? <><Check size={13} aria-hidden="true" /> 已安排关闭后更新</> : '关闭软件后静默更新'}
            </InputSettingsAction>
          </>
        ) : phase === 'downloading' ? (
          !cancelUnsupported && <InputSettingsAction variant="surface" disabled={pending === 'cancel'} onClick={() => { setDeferNotice(false); void run({ action: 'cancel' }); }}>
            {pending === 'cancel' ? '正在取消…' : '取消下载'}
          </InputSettingsAction>
        ) : (phase === 'available' || phase === 'failed') ? (
          <InputSettingsAction variant="primary" disabled={busy} onClick={() => void run({ action: 'download' })}>
            <Download size={13} aria-hidden="true" />
            {release.bytes !== undefined && release.bytes > 0 ? `下载更新（${transferSize(release.bytes)}）` : '下载更新'}
          </InputSettingsAction>
        ) : null}
      </div>

      {release.requiresInstaller && (
        <p className="settings-tool-desc" role="status">
          此更新需要完整安装器。请运行与 {release.version} 配套的 Setup.exe，选择当前程序目录以沿用模型、环境与个人设置。
        </p>
      )}

      {(deferNotice || applyOnExitArmed) && canApply && (
        <p className="wave-a-ready-armed-hint" role="status">
          <Check size={13} aria-hidden="true" /> 已安排在关闭 Ester Studio 后静默完成更新，您可继续当前工作。
        </p>
      )}
    </div>}

    {snapshot?.busy && canApply && <p className="settings-tool-desc" role="status">当前有计算或保存任务正在进行，完成后可立即重启更新。</p>}
    {rollback && <DismissibleNotice identity={rollback} role="status">{rollback}</DismissibleNotice>}
    {failure && failure !== rollback && <DismissibleNotice identity={failure}>{failure}</DismissibleNotice>}

    {anchorVersion && (
      <div className="settings-tool-detail wave-a-anchor-card" data-state={canResetToAnchor ? 'iterating' : 'anchored'}>
        <div className="wave-a-release-head">
          <div className="wave-a-anchor-title-group">
            <span className="wave-a-delta-pill" data-state={atAnchorBaseline ? 'ready' : 'available'}>
              {atAnchorBaseline ? '已对齐纯净正式版起点' : '发版前试装锚点已锁定'}
            </span>
            {snapshot?.preReleaseSourceLabel && (
              <span className="wave-a-anchor-source-tag">{snapshot.preReleaseSourceLabel}</span>
            )}
          </div>
          {canResetToAnchor && (
            <InputSettingsAction
              variant="surface"
              disabled={busy || Boolean(snapshot?.busy)}
              onClick={() => setResetConfirmOpen(true)}
            >
              <RotateCcw size={13} aria-hidden="true" />
              重置回正式锚点 v{anchorVersion}…
            </InputSettingsAction>
          )}
        </div>
        {canResetToAnchor ? (
          <p className="settings-tool-desc">
            当前正运行内部试装版本 <strong>{snapshot?.currentVersion}</strong>（内部迭代 dev1…devN 不会增加对外正式版本号），底层正式版槽位 <strong>v{anchorVersion}</strong> 已永久保留在盘上。准备发布新正式版前，点击右侧「重置回正式锚点 v{anchorVersion}」将校验锚点完整性并自动关闭程序，下次打开即直接进入老客户同款纯净 v{anchorVersion} 环境。
          </p>
        ) : (
          <p className="settings-tool-desc">
            当前正处于纯净正式版基线 <strong>v{anchorVersion}</strong>，与外部正式版客户环境完全一致。本机预演源放入候选正式包后（尚未占用 GitHub 标签），点击上方「检查更新」即可亲手演练真实客户跨版升级流程。
          </p>
        )}
      </div>
    )}

    {resetConfirmOpen && anchorVersion && (
      <DialogShell
        open={resetConfirmOpen}
        aria-label={`确认重置回正式锚点 v${anchorVersion}`}
        className="portable-update-progress es-anchor-reset-dialog"
        backdropClassName="portable-update-backdrop"
        onCancel={() => {
          if (pending !== 'reset-to-anchor') setResetConfirmOpen(false);
        }}
      >
        <header>
          <p className="portable-update-version">发版前演练复位 · {snapshot?.currentVersion} → {anchorVersion}</p>
          <h2>重置回正式版锚点 v{anchorVersion}？</h2>
        </header>
        <p className="settings-tool-desc">
          点击确认后将校验盘上保留的纯净 <strong>v{anchorVersion}</strong> 正式版槽位完整性（约需数秒），校验通过后将自动关闭 Ester Studio；下次打开程序即直接进入纯净 <strong>v{anchorVersion}</strong>，并自动清理本次内部试装槽位。
        </p>
        <p className="settings-tool-desc">
          您的主力正式版 <code>D:\Ester Studio</code> 与共享计算运行库均不受任何影响。
        </p>
        <div className="es-close-dialog-footer">
          <div className="settings-tool-actions">
            <InputSettingsAction
              variant="surface"
              disabled={pending === 'reset-to-anchor'}
              onClick={() => setResetConfirmOpen(false)}
            >
              取消
            </InputSettingsAction>
            <InputSettingsAction
              variant="primary"
              disabled={pending === 'reset-to-anchor'}
              onClick={() => {
                setResetConfirmOpen(false);
                void run({ action: 'reset-to-anchor' });
              }}
            >
              <RotateCcw size={13} aria-hidden="true" />
              {pending === 'reset-to-anchor' ? '正在切回锚点…' : `确认切回 v${anchorVersion}`}
            </InputSettingsAction>
          </div>
        </div>
      </DialogShell>
    )}

    <div className="wave-a-update-footer-links">
      {onOpenMigration && (
        <InputSettingsAction variant="surface" disabled={applying} onClick={onOpenMigration}>
          <FolderInput size={13} aria-hidden="true" /> 从已有 Ester Studio 导入…
        </InputSettingsAction>
      )}
      <InputSettingsAction
        variant="surface"
        disabled={mutating}
        title="选择下载好的单文件更新包（update.zip），无需解压即可离线升级"
        onClick={() => void run({ action: 'chooseZip' })}
      >
        本地更新包…
      </InputSettingsAction>
    </div>
  </div>;
}
