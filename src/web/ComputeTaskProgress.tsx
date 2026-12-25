import { useEffect, useRef, useState, type ReactNode } from 'react';
import { DismissibleNotice } from './DismissibleNotice';
import { useOpusComputeBusy } from './opus-review-edition';

/**
 * Engine-agnostic computation task lifecycle state (DEC-34 / J-13 FOUND-01).
 * Works uniformly for native L2 wavefunction kernels, CP2K/ORCA/QE external DFT,
 * GFN/xTB/NET, conformer sampling, PES scans, and legacy Multiwfn adapters.
 */
export type ComputeTaskState =
  | 'idle'
  | 'queued'
  | 'running'
  | 'stopping'
  | 'completed'
  | 'stopped'
  | 'failed';

export const COMPUTE_TASK_PHASE_LABELS: Record<Exclude<ComputeTaskState, 'idle'>, string> = {
  queued: '排队中',
  running: '计算中',
  stopping: '正在停止',
  completed: '已完成',
  stopped: '已停止',
  failed: '失败',
};

const clock = () => (typeof performance === 'undefined' ? Date.now() : performance.now());

export function formatComputeElapsed(elapsedMs: number): string {
  const safe = Number.isFinite(elapsedMs) && elapsedMs > 0 ? Math.floor(elapsedMs / 1000) : 0;
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export interface ComputeTaskProgressProps {
  /** Current lifecycle state; `'idle'` renders nothing. */
  state: ComputeTaskState;
  /** Human-readable task or operation label (e.g. "轨道格点生成" / "CP2K PDOS 解析"). */
  label: string;
  /** Optional custom status text overriding `COMPUTE_TASK_PHASE_LABELS[state]`. */
  phaseLabel?: string;
  /**
   * Reliable determinate percentage in `[0, 100]`.
   * Leave `undefined` or `null` whenever no reliable denominator exists — the component
   * will render an honest indeterminate gliding beam with "估算中" and never fabricate
   * a percentage or ETA (scientific honesty U01–U04).
   */
  percent?: number | null;
  /** Optional measured progress readout (e.g. "12 / 48 步" or "3.2 / 5.0 ps"). */
  measureText?: string;
  /** Optional single-line status or failure summary. */
  message?: string;
  /** Optional verbose diagnostic / error log shown inside a secondary detail toggle on failure. */
  detail?: string;
  /** Base elapsed milliseconds from backend snapshot; ticks live every 1s only while active. */
  elapsedMs?: number;
  /** Optional revision / sequence token used to anchor live elapsed ticking against snapshot updates. */
  snapshotKey?: string | number;
  /**
   * `'slim'` = inline compact track inside an existing card (hides on `completed`/`stopped` by default).
   * `'card'` = standalone 4-state relay card (`data-compute-state`, stays visible on `completed` as static 100%).
   */
  variant?: 'slim' | 'card';
  /** Override whether terminal `completed`/`stopped` states remain visible. */
  showWhenCompleted?: boolean;
  /** Optional stop handler rendered while running/queued/stopping. */
  onStop?: () => void;
  stopLabel?: string;
  stopDisabled?: boolean;
  /** Optional retry handler rendered when failed or stopped. */
  onRetry?: () => void;
  retryLabel?: string;
  /** Optional trailing controls (e.g. view log, jump to result). */
  actions?: ReactNode;
  /** Optional stable run identifier attached to `data-run-id`. */
  runId?: string;
  /** Automatically acquires `useOpusComputeBusy(active)` while running/stopping (default `true`). */
  registerBusy?: boolean;
  className?: string;
  ariaLabel?: string;
  testId?: string;
}

function normalizePercent(value: number | null | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.min(100, value));
}

export function ComputeTaskProgress({
  state,
  label,
  phaseLabel,
  percent: rawPercent,
  measureText,
  message,
  detail,
  elapsedMs,
  snapshotKey,
  variant = 'slim',
  showWhenCompleted,
  onStop,
  stopLabel = '停止',
  stopDisabled,
  onRetry,
  retryLabel = '重试',
  actions,
  runId,
  registerBusy = true,
  className = '',
  ariaLabel,
  testId,
}: ComputeTaskProgressProps) {
  const active = state === 'running' || state === 'stopping';
  const showCompleted = showWhenCompleted ?? (variant === 'card');
  const visible = state !== 'idle' && (showCompleted || (state !== 'completed' && state !== 'stopped'));

  useOpusComputeBusy(registerBusy && active);

  const [tick, setTick] = useState(0);
  const anchor = useRef({ key: '', base: 0, at: 0 });
  const effectiveKey = `${runId ?? ''}#${snapshotKey ?? ''}#${elapsedMs ?? ''}`;
  if (anchor.current.key !== effectiveKey) {
    anchor.current = { key: effectiveKey, base: elapsedMs ?? 0, at: clock() };
  }

  useEffect(() => {
    if (!active || elapsedMs === undefined) return;
    const timer = setInterval(() => setTick((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, [active, effectiveKey, elapsedMs]);

  void tick;
  if (!visible) return null;

  const computeState = state === 'stopping' ? 'running' : state;
  const resolvedPhase = phaseLabel ?? COMPUTE_TASK_PHASE_LABELS[state];
  const validPercent = state === 'completed' ? 100 : state === 'queued' ? 0 : normalizePercent(rawPercent);
  const indeterminate = active && validPercent === undefined;
  const liveElapsed =
    elapsedMs === undefined
      ? undefined
      : anchor.current.base + (active ? Math.max(0, clock() - anchor.current.at) : 0);

  const displayMetric =
    state === 'completed'
      ? (measureText ?? '100%')
      : state === 'queued'
        ? (measureText ?? '0%')
        : indeterminate
          ? (measureText ?? '估算中')
          : (measureText ?? (validPercent !== undefined ? `${Math.round(validPercent)}%` : undefined));

  const shortMessage = message?.split(/\r?\n/)[0].slice(0, 180);
  const hasVerboseDetail = Boolean(detail && detail.trim() && detail.trim() !== shortMessage);

  return (
    <section
      className={`opus-compute-progress ${variant === 'card' ? 'is-card' : 'is-slim'} ${className}`.trim()}
      data-variant={variant}
      data-compute-state={computeState}
      data-phase={state}
      data-active={active ? 'true' : 'false'}
      data-run-id={runId}
      data-testid={testId}
      aria-label={ariaLabel ?? `${label}进度`}
    >
      <div className="opus-compute-progress-header">
        <span className="opus-compute-progress-title">
          <span className="opus-compute-progress-label">{label}</span>
          <span
            className="opus-compute-state-pill"
            data-state={computeState}
            role="status"
          >
            {resolvedPhase}
          </span>
        </span>
        <span className="opus-compute-progress-meta">
          {displayMetric && (
            <output className="opus-compute-progress-metric" aria-label="当前进度数值">
              {displayMetric}
            </output>
          )}
          {liveElapsed !== undefined && (
            <output className="opus-compute-progress-elapsed" aria-label="已用时">
              {formatComputeElapsed(liveElapsed)}
            </output>
          )}
          {onStop && (active || state === 'queued') && (
            <button
              type="button"
              className="shared-input-action opus-compute-progress-btn"
              disabled={stopDisabled ?? state === 'stopping'}
              onClick={onStop}
            >
              {stopLabel}
            </button>
          )}
          {onRetry && (state === 'failed' || state === 'stopped') && (
            <button
              type="button"
              className="shared-input-action opus-compute-progress-btn"
              onClick={onRetry}
            >
              {retryLabel}
            </button>
          )}
          {actions}
        </span>
      </div>

      {state !== 'failed' && (
        <div
          className={`opus-compute-track${indeterminate ? ' is-indeterminate' : ''}`}
          role="progressbar"
          aria-label={`${label}进度条`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={indeterminate ? undefined : validPercent}
          aria-valuetext={displayMetric ?? resolvedPhase}
          data-indeterminate={indeterminate ? 'true' : 'false'}
        >
          <span
            className="opus-compute-fill"
            data-state={computeState}
            style={indeterminate ? undefined : { width: `${validPercent ?? 0}%` }}
          />
        </div>
      )}

      {shortMessage && (
        <span className="opus-compute-progress-message">{shortMessage}</span>
      )}

      {hasVerboseDetail && (
        <details className="opus-compute-progress-details">
          <summary>查看详情</summary>
          <pre>{detail}</pre>
        </details>
      )}
    </section>
  );
}

export interface ComputeErrorNoticeProps {
  message: string;
  label?: string;
  detail?: string;
  identity?: unknown;
  onRetry?: () => void;
  retryLabel?: string;
  action?: ReactNode;
}

/** Engine-agnostic error banner without legacy Multiwfn coupling. */
export function ComputeErrorNotice({
  message,
  label,
  detail,
  identity,
  onRetry,
  retryLabel = '重试',
  action,
}: ComputeErrorNoticeProps) {
  return (
    <DismissibleNotice role="alert" identity={identity}>
      {label && <strong>{label} </strong>}
      <span>{message}</span>
      {(onRetry || action || detail) && (
        <div className="opus-compute-error-actions">
          {onRetry && (
            <button type="button" className="shared-input-action" onClick={onRetry}>
              {retryLabel}
            </button>
          )}
          {action}
          {detail && (
            <details className="opus-compute-progress-details">
              <summary>详情</summary>
              <pre>{detail}</pre>
            </details>
          )}
        </div>
      )}
    </DismissibleNotice>
  );
}

export default ComputeTaskProgress;
