import { useEffect, useRef, useState } from 'react';
import type { PortableUpdateBridge, PortableUpdateRequest, PortableUpdateSnapshot } from '../../modeling/portable-update';
import DialogShell from '../DialogShell';
import { DismissibleNotice } from '../DismissibleNotice';
import { InputSettingsAction } from '../InputSettingsLayout';
import TransferProgress, { transferSize } from './TransferProgress';

const phaseLabels: Record<PortableUpdateSnapshot['phase'], string> = {
  idle: '等待检查更新',
  checking: '正在检查更新…',
  available: '有新版本',
  current: '已是最新版本',
  downloading: '正在下载…',
  verifying: '正在校验更新包…',
  ready: '更新已就绪',
  applying: '正在准备更新…',
  failed: '更新失败',
  rolledBack: '已恢复到上一个可用版本',
  unavailable: '此安装暂时无法更新',
};

export function usePortableUpdate(bridge: Partial<PortableUpdateBridge> | undefined, enabled: boolean, automatic = false) {
  const [snapshot, setSnapshot] = useState<PortableUpdateSnapshot>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState<PortableUpdateRequest['action']>();
  const alive = useRef(false);
  const revision = useRef(0);
  const requestPending = useRef(false);
  const startup = useRef<{ bridge: Partial<PortableUpdateBridge>; result: Promise<PortableUpdateSnapshot> }>(undefined);

  useEffect(() => {
    if (!enabled || !bridge?.portableUpdate) return;
    alive.current = true;
    const sequence = ++revision.current;
    setError('');
    const unsubscribe = bridge.subscribePortableUpdate?.(next => {
      if (!alive.current) return;
      revision.current++;
      setSnapshot(next);
      setError('');
    });
    if (automatic && startup.current?.bridge !== bridge) {
      startup.current = { bridge, result: bridge.portableUpdate({ action: 'check', automatic: true }) };
    }
    void (automatic ? startup.current!.result : bridge.portableUpdate({ action: 'status' }))
      .then(next => { if (sequence === revision.current) setSnapshot(next); })
      .catch(cause => { if (sequence === revision.current) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { alive.current = false; revision.current++; unsubscribe?.(); };
  }, [automatic, bridge, enabled]);

  async function run(request: PortableUpdateRequest) {
    if (!bridge?.portableUpdate || requestPending.current) return;
    requestPending.current = true;
    setPending(request.action);
    setError('');
    if (request.action === 'dismiss') setSnapshot(value => value && { ...value, notice: false });
    const sequence = ++revision.current;
    try {
      const next = await bridge.portableUpdate(request);
      if (alive.current && sequence === revision.current) setSnapshot(next);
    } catch (cause) {
      if (alive.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      requestPending.current = false;
      if (alive.current) setPending(undefined);
    }
  }
  return { snapshot, error, pending, run };
}

const updateStages = ['准备更新', '安装更新', '启动新版'];

function formatElapsed(milliseconds: number) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  return [Math.floor(seconds / 60), seconds % 60].map(value => String(value).padStart(2, '0')).join(':');
}

/** The current workbench hosts preparation until the independent updater takes over. */
export function PortableUpdateProgress({ snapshot, open, ownerDocument }: {
  snapshot: PortableUpdateSnapshot;
  open: boolean;
  ownerDocument?: Document;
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
  return <DialogShell open={open} ownerDocument={ownerDocument} aria-label="正在准备更新"
    className="portable-update-progress" backdropClassName="portable-update-backdrop" onCancel={() => {}}>
    <header>
      <p className="portable-update-version">版本 {snapshot.currentVersion}{release && ` → ${release.version}`}</p>
      <h2><span role="status">正在准备更新</span></h2>
    </header>
    <TransferProgress label="更新准备进度"/>
    <div className="portable-update-progress-meta">
      <span>当前 ES 退出后，独立更新窗口将继续显示进度。</span>
      <span>已用时 {formatElapsed(now - startedAt)}</span>
    </div>
    <ol className="portable-update-stages" aria-label="更新阶段">
      {updateStages.map((label, index) => <li key={label} aria-current={index === 0 ? 'step' : undefined}>{label}</li>)}
    </ol>
  </DialogShell>;
}

export default function PortableUpdateSettings({ bridge }: { bridge?: Partial<PortableUpdateBridge> }) {
  const { snapshot, error, pending, run } = usePortableUpdate(bridge, true);
  const phase = snapshot?.phase;
  const release = snapshot?.release;
  const progress = snapshot?.progress;
  const applying = phase === 'applying' || pending === 'apply';
  const busy = !!pending || phase === 'checking' || phase === 'downloading' || phase === 'verifying' || applying;
  const failure = error || snapshot?.error;
  const rollback = snapshot?.rollbackMessage;
  const canApply = phase === 'ready';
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
  return <div className="sy-settings-card" aria-label="更新状态">
    <div className="portable-update-header">
      {snapshot && <p>当前版本 {snapshot.currentVersion}</p>}
      <p className="settings-tool-status portable-update-status" data-state={statusState} role="status">{phase === 'applying' ? phaseLabels.applying : pending === 'apply' ? '正在处理退出确认…' :
        pending === 'chooseZip' && phase !== 'verifying' ? '正在选择官方 ZIP…' :
        phase ? phaseLabels[phase] : error ? '无法读取更新状态' : '正在读取更新状态…'}</p>
    </div>
    {release && <div className="settings-tool-detail">
      <p><strong>版本 {release.version}</strong>{release.bytes !== undefined && ` · ${transferSize(release.bytes)}`}</p>
      {release.notes && <details><summary>更新内容</summary><div className="settings-release-notes">{release.notes}</div></details>}
    </div>}
    {phase === 'downloading' && <TransferProgress value={progress} label="更新下载进度"/>}
    {phase === 'verifying' && <TransferProgress label="更新包校验进度"/>}
    {snapshot?.busy && canApply && <p role="status">当前有本地任务或文件正在处理。完成后再点「重启并更新」。</p>}
    {rollback && <DismissibleNotice identity={rollback} role="status">{rollback}</DismissibleNotice>}
    {failure && failure !== rollback && <DismissibleNotice identity={failure}>{failure}</DismissibleNotice>}
    <div className="settings-tool-actions">
      <InputSettingsAction variant="surface" disabled={busy} onClick={() => void run({ action: 'check' })}>检查更新</InputSettingsAction>
      <InputSettingsAction variant="surface" disabled={busy} onClick={() => void run({ action: 'chooseZip' })}>选择官方 ZIP…</InputSettingsAction>
      {release && (phase === 'available' || phase === 'failed') &&
        <InputSettingsAction variant="primary" disabled={busy} onClick={() => void run({ action: 'download' })}>下载更新</InputSettingsAction>}
      {canApply && <InputSettingsAction variant="primary" disabled={busy} onClick={() => void run({ action: 'apply' })}>重启并更新</InputSettingsAction>}
    </div>
  </div>;
}
