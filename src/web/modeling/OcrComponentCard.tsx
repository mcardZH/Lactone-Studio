import { useEffect, useRef, useState } from 'react';
import { DismissibleNotice } from '../DismissibleNotice';
import { InputSettingsAction } from '../InputSettingsLayout';
import TransferProgress, { transferSize } from './TransferProgress';
import type { NetMirrorPolicy, OcrInstallBridge, OcrInstallStatus } from './wave-a-contracts';

export interface OcrComponentCardProps {
  bridge: OcrInstallBridge;
  active: boolean;
  mirrorPolicy?: NetMirrorPolicy;
}

const stages = {
  connecting: '正在连接…',
  downloading: '正在下载…', extracting: '正在解压…', verifying: '正在校验…',
  publishing: '正在启用…', removing: '正在移除…',
} as const;

export default function OcrComponentCard({ bridge, active, mirrorPolicy = 'auto-cn' }: OcrComponentCardProps) {
  const [status, setStatus] = useState<OcrInstallStatus | null>(null);
  const [busy, setBusy] = useState<'install' | 'remove' | 'cancel' | null>(null);
  const [error, setError] = useState('');
  const userCancellingRef = useRef(false);

  useEffect(() => {
    if (!active) return;
    let alive = true, receivedUpdate = false;
    const unsubscribe = bridge.subscribeOcrInstall?.(next => {
      receivedUpdate = true;
      if (alive) setStatus(next);
    });
    void bridge.readOcrInstall().then(next => {
      if (alive && !receivedUpdate) setStatus(next);
    }).catch(cause => {
      if (alive) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => { alive = false; unsubscribe?.(); };
  }, [active, bridge]);

  async function handleInstall() {
    if (busy) return;
    userCancellingRef.current = false;
    setBusy('install');
    setError('');
    try {
      const next = await bridge.installOcr({ mirrorPolicy });
      setStatus(next ?? await bridge.readOcrInstall());
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      const isUserCancel = userCancellingRef.current
        || (cause instanceof Error && cause.name === 'AbortError')
        || /已取消|operation was aborted/i.test(msg);
      if (isUserCancel) {
        try { setStatus(await bridge.readOcrInstall()); } catch {}
      } else {
        setError(msg);
      }
    } finally {
      userCancellingRef.current = false;
      setBusy(null);
    }
  }

  async function handleRemove() {
    if (busy) return;
    setBusy('remove');
    setError('');
    try {
      const res = await bridge.removeOcr();
      setStatus(res?.status ?? await bridge.readOcrInstall());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  }

  async function handleCancel() {
    if (!bridge.cancelOcrInstall || busy === 'cancel') return;
    userCancellingRef.current = true;
    setBusy('cancel');
    setError('');
    try {
      const res = await bridge.cancelOcrInstall();
      if (res && typeof res === 'object') setStatus(res);
      else setStatus(await bridge.readOcrInstall());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  }

  const installed = status?.installed === true;
  const stage = status?.stage ?? (status?.downloading ? 'downloading' : undefined);
  const cancellable = Boolean(bridge.cancelOcrInstall && (stage === 'connecting' || stage === 'downloading'));
  const working = Boolean(stage || busy);
  const knownBytes = status?.bytes && status.bytes > 0 ? status.bytes : 44_774_195;
  const statusText = busy === 'cancel' ? '正在取消…' : stage ? stages[stage] : busy === 'install' ? '正在准备…' : busy === 'remove' ? stages.removing
    : installed ? (status?.bytes && status.bytes > 0 ? `已安装（${transferSize(status.bytes)}）` : '已安装') : `未安装 · ${transferSize(knownBytes)}`;

  return (
    <div className="settings-tool-item wave-a-ocr-row" aria-label="2D 图片识别结构">
      <div className="settings-tool-row">
        <div className="settings-tool-heading">
          <strong className="settings-tool-title">2D 图片识别结构</strong>
          <span className="settings-tool-desc">将二维分子图片或截图离线识别为三维结构</span>
        </div>
        <output className="settings-tool-status" data-state={error || status?.error ? 'error' : working ? 'partial' : installed ? 'ready' : 'unconfigured'}>
          {statusText}
        </output>
        <div className="settings-tool-actions">
          {cancellable ? (
            <InputSettingsAction variant="surface" disabled={busy === 'cancel'} onClick={() => void handleCancel()}>
              取消
            </InputSettingsAction>
          ) : !installed ? (
            <InputSettingsAction variant="surface" className="opus-settings-tonal-btn" disabled={working} onClick={() => void handleInstall()}>
              下载
            </InputSettingsAction>
          ) : (
            <InputSettingsAction variant="surface" disabled={working} onClick={() => void handleRemove()}>
              移除
            </InputSettingsAction>
          )}
        </div>
      </div>
      {(stage === 'connecting' || stage === 'downloading') && <TransferProgress value={stage === 'downloading' ? status?.progress : undefined} speed={stage === 'downloading' ? status?.speedBytesPerSecond : undefined} label="2D 识图下载进度" />}
      {(error || status?.error) && (
        <DismissibleNotice identity={error || status?.error || 'ocr-error'}>{error || status?.error}</DismissibleNotice>
      )}
    </div>
  );
}
