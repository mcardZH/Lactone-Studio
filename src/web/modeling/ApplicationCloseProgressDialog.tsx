import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Clock, RotateCcw, Sparkles } from 'lucide-react';
import DialogShell from '../DialogShell';
import { InputSettingsAction } from '../InputSettingsLayout';
import TransferProgress from './TransferProgress';
import type {
  ApplicationCloseBridge,
  ApplicationCloseConfirmKind,
  ApplicationClosePhase,
  ApplicationCloseProgressSnapshot,
} from './wave-a-contracts';

function formatCloseElapsed(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function resolveCloseConfirmKind(
  snapshot: Pick<ApplicationCloseProgressSnapshot, 'confirmKind' | 'activeItems'>,
): ApplicationCloseConfirmKind {
  if (
    snapshot.confirmKind === 'discard'
    || snapshot.confirmKind === 'running'
    || snapshot.confirmKind === 'background'
  ) {
    return snapshot.confirmKind;
  }
  const items = (snapshot.activeItems ?? []).map(item => item.trim()).filter(Boolean);
  if (items.some(item => item.startsWith('收尾当前任务：') || item.includes('运行中') || item.includes('计算任务'))) {
    return 'running';
  }
  if (
    items.length > 0
    && items.every(item => item.startsWith('放弃未保存的修改：') || item.includes('尚未保存的修改') || item.includes('未保存'))
  ) {
    return 'discard';
  }
  return 'background';
}

export interface CloseConfirmationCopy {
  confirmKind: ApplicationCloseConfirmKind;
  badge: string;
  headline: string;
  itemsAriaLabel: string;
  fallbackItem: string;
  note: string;
  cancelLabel: string;
  confirmLabel: string;
  pendingConfirmLabel: string;
}

export function describeCloseConfirmation(
  snapshot: Pick<ApplicationCloseProgressSnapshot, 'confirmKind' | 'activeItems' | 'updating'>,
): CloseConfirmationCopy {
  const confirmKind = resolveCloseConfirmKind(snapshot);
  const updating = Boolean(snapshot.updating);
  const badge = updating ? '确认重启更新' : '确认退出';

  if (confirmKind === 'discard') {
    return {
      confirmKind,
      badge,
      headline: updating
        ? '有未保存的修改，是否放弃并重启更新？'
        : '有未保存的修改，是否放弃并退出？',
      itemsAriaLabel: '将被放弃的未保存修改',
      fallbackItem: '当前工作区存在尚未保存的模型或输入修改',
      note: updating
        ? '请先确认是否需要保存；点击确认后将放弃上述未保存修改，并立即重启进入新版。'
        : '请先确认是否需要保存；点击确认后将放弃上述未保存修改并关闭程序。',
      cancelLabel: '取消',
      confirmLabel: updating ? '放弃修改并重启更新' : '放弃修改并退出',
      pendingConfirmLabel: updating ? '正在重启更新…' : '正在退出…',
    };
  }

  if (confirmKind === 'running') {
    return {
      confirmKind,
      badge,
      headline: updating
        ? '仍有运行中的计算任务，是否停止并重启更新？'
        : '仍有运行中的计算任务，是否停止并退出？',
      itemsAriaLabel: '当前运行中的任务与未保存修改',
      fallbackItem: '当前工作区仍有运行中的计算任务',
      note: updating
        ? '点击确认后将停止上述运行中任务并放弃未保存修改，随后重启进入新版；正在写入磁盘的文件会安全完成写入。'
        : '点击确认后将停止上述运行中任务并放弃未保存修改后再关闭程序；正在写入磁盘的文件会安全完成写入。',
      cancelLabel: '取消',
      confirmLabel: updating ? '停止任务并重启更新' : '停止任务并退出',
      pendingConfirmLabel: updating ? '正在停止并重启…' : '正在停止并退出…',
    };
  }

  return {
    confirmKind: 'background',
    badge,
    headline: updating
      ? '仍有后台文件正在写入，是否等待收尾后重启更新？'
      : '仍有后台文件正在写入，是否等待收尾后退出？',
    itemsAriaLabel: '当前等待收尾的后台操作',
    fallbackItem: '后台仍有尚未写入完成的文件操作',
    note: updating
      ? '非关键的后台空间整理会自动暂停让路；点击确认后将等待正在写入的文件安全收尾，完成后自动重启进入新版。'
      : '非关键的后台空间整理会自动暂停让路；点击确认后将等待正在写入的文件安全收尾，完成后自动关闭程序。',
    cancelLabel: '取消',
    confirmLabel: updating ? '等待收尾并重启更新' : '等待收尾并退出',
    pendingConfirmLabel: updating ? '正在进入收尾…' : '正在进入收尾…',
  };
}

function closeStageIndex(phase: ApplicationClosePhase): number {
  switch (phase) {
    case 'confirm-background':
    case 'cleanup':
    case 'preparation-timeout':
    case 'close-waiting':
      return 0;
    case 'native-and-storage':
    case 'renderer-workers':
    case 'source-cleanup':
      return 1;
    case 'task-cache-cleanup':
    case 'final-log':
      return 2;
    default:
      return 0;
  }
}

function closeHeadline(snapshot: ApplicationCloseProgressSnapshot): string {
  const updating = Boolean(snapshot.updating);
  switch (snapshot.phase) {
    case 'native-and-storage':
      return updating ? '正在保存文件并收尾计算进程以重启更新' : '正在保存文件并收尾计算进程';
    case 'renderer-workers':
    case 'source-cleanup':
      return updating ? '正在释放渲染与分析资源并准备重启' : '正在释放渲染与分析资源';
    case 'task-cache-cleanup':
    case 'final-log':
      return updating ? '即将重启进入新版 Ester Studio' : '即将完成退出';
    default:
      return updating ? '正在安全收尾并准备重启更新' : '正在安全关闭 Ester Studio';
  }
}

export function ApplicationCloseProgressDialog({
  bridge,
  ownerDocument,
  initialSnapshot = null,
}: {
  bridge?: ApplicationCloseBridge;
  ownerDocument?: Document;
  initialSnapshot?: ApplicationCloseProgressSnapshot | null;
}) {
  const [snapshot, setSnapshot] = useState<ApplicationCloseProgressSnapshot | null>(initialSnapshot);
  const [pendingDecision, setPendingDecision] = useState<string | null>(null);
  const [fallbackStart] = useState(Date.now);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    const receive = (next: ApplicationCloseProgressSnapshot | null) => {
      if (!alive) return;
      setSnapshot(next);
      setPendingDecision(null);
    };
    const unsub = bridge.subscribeApplicationCloseProgress?.(receive);
    void bridge.readApplicationCloseProgress?.().then(initial => {
      if (initial) receive(initial);
    }).catch(() => {});
    return () => {
      alive = false;
      unsub?.();
    };
  }, [bridge]);

  const open = Boolean(snapshot?.open && snapshot.phase !== 'idle');
  const isWaitingConfirmation = Boolean(open && snapshot?.phase === 'confirm-background');

  useEffect(() => {
    if (!open || isWaitingConfirmation) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open, isWaitingConfirmation]);

  if (!open || !snapshot) return null;

  async function respond(decision: 'continue-wait' | 'confirm-exit' | 'cancel-exit' | 'force-exit') {
    if (!bridge?.respondApplicationClose || pendingDecision) return;
    setPendingDecision(decision);
    try {
      await bridge.respondApplicationClose(decision);
    } finally {
      setPendingDecision(null);
    }
  }

  if (isWaitingConfirmation) {
    const confirmCopy = describeCloseConfirmation(snapshot);
    const confirmItems = snapshot.activeItems && snapshot.activeItems.length > 0
      ? snapshot.activeItems
      : [confirmCopy.fallbackItem];
    const isWarningKind = confirmCopy.confirmKind === 'discard' || confirmCopy.confirmKind === 'running';
    const canRespond = Boolean(bridge?.respondApplicationClose);

    return (
      <DialogShell
        open={open}
        ownerDocument={ownerDocument}
        aria-label={confirmCopy.headline}
        className="portable-update-progress es-close-progress-dialog is-confirm-prompt"
        backdropClassName="portable-update-backdrop"
        data-close-mode="confirm"
        data-confirm-kind={confirmCopy.confirmKind}
        onCancel={() => {
          if (canRespond) void respond('cancel-exit');
        }}
      >
        <header>
          <p className="portable-update-version">{confirmCopy.badge}</p>
          <h2><span role="status">{confirmCopy.headline}</span></h2>
        </header>

        <ul className="es-close-active-items" aria-label={confirmCopy.itemsAriaLabel}>
          {confirmItems.map(label => (
            <li key={label}>
              {isWarningKind
                ? <AlertTriangle size={14} aria-hidden="true" className="es-close-warn-icon" />
                : <Clock size={13} aria-hidden="true" />}
              <span>{label}</span>
            </li>
          ))}
        </ul>

        <div className="es-close-dialog-footer">
          <p className="settings-tool-desc">{confirmCopy.note}</p>
          {canRespond && (
            <div className="settings-tool-actions">
              <InputSettingsAction
                variant="surface"
                disabled={Boolean(pendingDecision)}
                onClick={() => void respond('cancel-exit')}
              >
                {confirmCopy.cancelLabel}
              </InputSettingsAction>
              <InputSettingsAction
                variant="primary"
                disabled={Boolean(pendingDecision)}
                onClick={() => void respond('confirm-exit')}
              >
                {pendingDecision === 'confirm-exit'
                  ? confirmCopy.pendingConfirmLabel
                  : confirmCopy.confirmLabel}
              </InputSettingsAction>
            </div>
          )}
        </div>
      </DialogShell>
    );
  }

  const startedAt = typeof snapshot.startedAt === 'number' && Number.isFinite(snapshot.startedAt)
    ? snapshot.startedAt
    : fallbackStart;
  const stages = snapshot.updating
    ? ['保存与同步', '停止计算进程', '重启进入新版']
    : ['保存与同步', '停止计算进程', '完成退出'];
  const activeStage = closeStageIndex(snapshot.phase);
  const determinateValue =
    typeof snapshot.completedSteps === 'number'
    && typeof snapshot.totalSteps === 'number'
    && snapshot.totalSteps > 0
      ? { receivedBytes: snapshot.completedSteps, totalBytes: snapshot.totalSteps }
      : undefined;
  const items = snapshot.activeItems && snapshot.activeItems.length > 0
    ? snapshot.activeItems
    : ['正在完成文件写入与运行进程收尾'];
  const hasForceActions = Boolean(bridge?.respondApplicationClose && snapshot.canForceExit);
  const activeHeadline = closeHeadline(snapshot);

  return (
    <DialogShell
      open={open}
      ownerDocument={ownerDocument}
      aria-label={activeHeadline}
      className="portable-update-progress es-close-progress-dialog"
      backdropClassName="portable-update-backdrop"
      data-close-mode="closing"
      onCancel={() => {
        if (snapshot.canCancelClose) void respond('cancel-exit');
      }}
    >
      <header>
        <p className="portable-update-version">
          {snapshot.updating ? '重启更新收尾' : '安全退出收尾'}
        </p>
        <h2><span role="status">{activeHeadline}</span></h2>
      </header>

      <TransferProgress label="退出收尾进度" value={determinateValue} unit="items" />

      <div className="portable-update-progress-meta">
        <span>
          {snapshot.updating
            ? '预计剩余：估算中 · 收尾完成后将自动重启进入新版'
            : '预计剩余：估算中 · 收尾完成后将自动关闭'}
        </span>
        <span>已用时 {formatCloseElapsed(now - startedAt)}</span>
      </div>

      <ul className="es-close-active-items" aria-label="当前等待完成的操作">
        {items.map(label => (
          <li key={label}>
            <Clock size={13} aria-hidden="true" />
            <span>{label}</span>
          </li>
        ))}
      </ul>

      <ol className="portable-update-stages" aria-label="退出收尾阶段">
        {stages.map((label, index) => (
          <li key={label} aria-current={index === activeStage ? 'step' : undefined}>
            {index < activeStage && <CheckCircle2 size={12} aria-hidden="true" style={{ marginRight: 4 }} />}
            {label}
          </li>
        ))}
      </ol>

      {hasForceActions && (
        <div className="es-close-dialog-footer">
          <p className="settings-tool-desc">
            若外部子进程长时间未响应，可立即结束当前实例；此前已保存的项目文件与回退槽均保留完好。
          </p>
          <div className="settings-tool-actions">
            <InputSettingsAction
              variant="primary"
              disabled={Boolean(pendingDecision)}
              onClick={() => void respond('continue-wait')}
            >
              继续等待收尾
            </InputSettingsAction>
            <button
              type="button"
              className="shared-input-action button opus-danger-surface-btn"
              disabled={Boolean(pendingDecision)}
              onClick={() => void respond('force-exit')}
            >
              立即结束本实例
            </button>
          </div>
        </div>
      )}
    </DialogShell>
  );
}

/**
 * Rendered ONLY when ?waveAPreview=1 is active so the founder can one-click inspect
 * all 3 lifecycle/anchor states live in the dev preview window. 0 bytes active in production.
 */
export function WaveALifecyclePreviewBar({
  controls,
  onOpenUpdateSettings,
  onOpenToolsSettings,
}: {
  controls?: {
    simulateAutoStorageCleanup(): void;
    showCloseProgressDemo(kind?: 'closing' | 'confirm-discard' | 'confirm-running' | 'confirm-background'): void;
    switchUpdatePersona(persona: 'stable-customer' | 'dev-iterating' | 'dev-anchor-ready'): void;
  };
  onOpenUpdateSettings(): void;
  onOpenToolsSettings(): void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  if (!controls) return null;

  if (collapsed) {
    return (
      <div className="wave-a-lifecycle-preview-bar is-collapsed" data-testid="wave-a-lifecycle-preview-bar">
        <button type="button" className="wave-a-preview-pill" onClick={() => setCollapsed(false)}>
          <Sparkles size={12} aria-hidden="true" />
          <span>展开界面状态演示条（非真实计算 · 仅预览显示）</span>
        </button>
      </div>
    );
  }

  return (
    <aside
      className="wave-a-lifecycle-preview-bar"
      aria-label="界面状态演示切换"
      data-testid="wave-a-lifecycle-preview-bar"
    >
      <span className="wave-a-preview-bar-tag">示意图演示 · 正式版不显示</span>
      <button
        type="button"
        className="wave-a-preview-pill"
        onClick={() => {
          controls.simulateAutoStorageCleanup();
        }}
      >
        ① 演示顶栏释放旧版空间进度
      </button>
      <button
        type="button"
        className="wave-a-preview-pill"
        onClick={() => {
          controls.simulateAutoStorageCleanup();
          onOpenToolsSettings();
        }}
      >
        查看设置内空间整理进度条
      </button>
      <button
        type="button"
        className="wave-a-preview-pill"
        onClick={() => controls.showCloseProgressDemo('confirm-discard')}
      >
        ②a 演示未保存确认卡
      </button>
      <button
        type="button"
        className="wave-a-preview-pill"
        onClick={() => controls.showCloseProgressDemo('closing')}
      >
        ②b 弹出退出收尾进度卡
      </button>
      <button
        type="button"
        className="wave-a-preview-pill"
        onClick={() => {
          controls.switchUpdatePersona('dev-iterating');
          onOpenUpdateSettings();
        }}
      >
        <RotateCcw size={12} aria-hidden="true" />
        <span>③ 演示 ES Dev 锚点重置 (2.2.5-dev3 → 2.2.4)</span>
      </button>
      <button
        type="button"
        className="wave-a-preview-pill"
        onClick={() => {
          controls.switchUpdatePersona('stable-customer');
          onOpenUpdateSettings();
        }}
      >
        切回正式客户态
      </button>
      <button
        type="button"
        className="wave-a-preview-hide"
        title="收起演示条"
        onClick={() => setCollapsed(true)}
      >
        收起
      </button>
    </aside>
  );
}
