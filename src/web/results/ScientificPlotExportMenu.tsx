import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Download, Eye, Maximize2, Minimize2, RefreshCw, X } from 'lucide-react';
import { useTransientLayer } from '../TransientLayer';
import DialogShell from '../DialogShell';
import { ScientificImageCopyButton } from '../ScientificImageCopyButton';
import '../modeling/viewport-image-export.css';

export interface ScientificPlotExportOption {
  key: string;
  label: string;
  disabled?: boolean;
  run(): void;
}

export interface ScientificPlotImageExportOptions {
  format: 'png' | 'svg';
  dpi: number;
  transparent: boolean;
}

export interface ScientificPlotImageExportProps {
  title?: string;
  disabled?: boolean;
  baseSize?(): { width: number; height: number } | undefined;
  captureImage(options: ScientificPlotImageExportOptions, ownerDocument: Document, signal: AbortSignal): Promise<{ blob: Blob; filename: string }>;
  onExport(options: ScientificPlotImageExportOptions, ownerDocument: Document): void | Promise<void>;
}

const PLOT_DPI_CHOICES = [150, 300, 600] as const;
const PLOT_EXPORT_PREFS_KEY = 'es.plot-image-export.v1';

interface SavedPlotExportPrefs {
  dpi?: number;
  transparent?: boolean;
}

export function readPlotImageExportPrefs(): { dpi: number; transparent: boolean } {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return { dpi: 300, transparent: false };
    const raw = window.localStorage.getItem(PLOT_EXPORT_PREFS_KEY);
    if (!raw) return { dpi: 300, transparent: false };
    const parsed = JSON.parse(raw) as SavedPlotExportPrefs;
    const dpi = PLOT_DPI_CHOICES.includes(parsed?.dpi as 150 | 300 | 600) ? parsed.dpi! : 300;
    return { dpi, transparent: parsed?.transparent === true };
  } catch {
    return { dpi: 300, transparent: false };
  }
}

function writePlotImageExportPrefs(prefs: { dpi: number; transparent: boolean }): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(PLOT_EXPORT_PREFS_KEY, JSON.stringify(prefs));
    }
  } catch { /* Restricted storage realm. */ }
}

/** Export choices share the owning figure and never collect data themselves. */
export function ScientificPlotExportMenu({
  options,
  disabled = false,
  imagePreview,
}: {
  options: readonly ScientificPlotExportOption[];
  disabled?: boolean;
  imagePreview?: ScientificPlotImageExportProps;
}) {
  const root = useRef<HTMLDetailsElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const titleId = `plot-image-export-title-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const initialPrefs = useMemo(() => readPlotImageExportPrefs(), []);
  const [dpi, setDpi] = useState<number>(initialPrefs.dpi);
  const [transparent, setTransparent] = useState<boolean>(initialPrefs.transparent);
  const [previewFormat, setPreviewFormat] = useState<'png' | 'svg'>('png');
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewPending, setPreviewPending] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [previewZoom, setPreviewZoom] = useState<'fit' | 'actual'>('fit');
  const [previewNonce, setPreviewNonce] = useState(0);
  const previewAbort = useRef<AbortController | null>(null);
  const previewUrlRef = useRef<string | null>(null);

  useTransientLayer({
    open,
    triggerRef: root,
    contentRef: panel,
    onDismiss: () => {
      if (root.current) root.current.open = false;
      setOpen(false);
    },
    peerGroup: 'scientific-plot-export',
  });

  const revokeUrl = useCallback(() => {
    if (previewUrlRef.current) {
      const realm = root.current?.ownerDocument.defaultView ?? (typeof window !== 'undefined' ? window : undefined);
      realm?.URL?.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    setPreviewUrl(null);
  }, []);

  const closeDialog = useCallback(() => {
    previewAbort.current?.abort();
    previewAbort.current = null;
    setPreviewPending(false);
    setDialogOpen(false);
    revokeUrl();
  }, [revokeUrl]);

  useEffect(() => () => {
    previewAbort.current?.abort();
    revokeUrl();
  }, [revokeUrl]);

  const previewKey = JSON.stringify([previewFormat, dpi, transparent, previewNonce]);
  useEffect(() => {
    if (!dialogOpen || !imagePreview) return;
    const owner = root.current?.ownerDocument;
    const realm = owner?.defaultView;
    if (!owner || !realm?.URL?.createObjectURL) return;

    previewAbort.current?.abort();
    const controller = new AbortController();
    previewAbort.current = controller;
    setPreviewPending(true);
    setPreviewError('');

    const timer = realm.setTimeout(() => {
      if (controller.signal.aborted) return;
      void imagePreview
        .captureImage({ format: previewFormat, dpi, transparent }, owner, controller.signal)
        .then(({ blob }) => {
          if (controller.signal.aborted) return;
          const nextUrl = realm.URL.createObjectURL(blob);
          if (previewUrlRef.current) realm.URL.revokeObjectURL(previewUrlRef.current);
          previewUrlRef.current = nextUrl;
          setPreviewUrl(nextUrl);
          setPreviewError('');
        })
        .catch(cause => {
          if (controller.signal.aborted) return;
          setPreviewError(cause instanceof Error ? cause.message : String(cause));
        })
        .finally(() => {
          if (previewAbort.current === controller) {
            previewAbort.current = null;
            setPreviewPending(false);
          }
        });
    }, 80);

    return () => {
      realm.clearTimeout(timer);
      controller.abort();
    };
  }, [dialogOpen, imagePreview, previewKey]);

  const baseSize = dialogOpen ? imagePreview?.baseSize?.() : undefined;
  const scale = dpi / 96;
  const pxW = baseSize ? Math.max(1, Math.round(baseSize.width * scale)) : undefined;
  const pxH = baseSize ? Math.max(1, Math.round(baseSize.height * scale)) : undefined;
  const mmW = baseSize ? ((baseSize.width / 96) * 25.4).toFixed(1) : undefined;
  const mmH = baseSize ? ((baseSize.height / 96) * 25.4).toFixed(1) : undefined;

  const runPreviewExport = (format: 'png' | 'svg') => {
    const owner = root.current?.ownerDocument;
    if (!owner || !imagePreview || disabled || imagePreview.disabled) return;
    previewAbort.current?.abort();
    previewAbort.current = null;
    setPreviewPending(false);
    setDialogOpen(false);
    revokeUrl();
    void imagePreview.onExport({ format, dpi, transparent }, owner);
  };

  return (
    <>
      <details
        ref={root}
        className="scientific-plot-export"
        onToggle={event => {
          if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
        }}
      >
        <summary
          aria-disabled={disabled}
          onClick={event => {
            if (disabled) event.preventDefault();
          }}
        >
          导出
        </summary>
        <div ref={panel} className="scientific-plot-export-options">
          {imagePreview && (
            <button
              type="button"
              disabled={disabled || imagePreview.disabled}
              onClick={() => {
                if (root.current) root.current.open = false;
                setOpen(false);
                const latest = readPlotImageExportPrefs();
                setDpi(latest.dpi);
                setTransparent(latest.transparent);
                setPreviewError('');
                setDialogOpen(true);
                setPreviewNonce(n => n + 1);
              }}
            >
              导出图片与预览…
            </button>
          )}
          {options.map(option => (
            <button
              type="button"
              key={option.key}
              disabled={disabled || option.disabled}
              onClick={() => {
                if (root.current) root.current.open = false;
                option.run();
              }}
            >
              {option.label}
            </button>
          ))}
        </div>
      </details>

      {dialogOpen && imagePreview && (
        <DialogShell
          open={dialogOpen}
          onCancel={closeDialog}
          dismissOnBackdrop
          className="viewport-export-dialog"
          aria-labelledby={titleId}
          ownerDocument={root.current?.ownerDocument}
        >
          <header className="viewport-export-header">
            <div className="viewport-export-heading">
              <Eye size={16} aria-hidden="true" />
              <h3 id={titleId}>{imagePreview.title ? `${imagePreview.title} · 导出预览` : '导出二维图片与效果预览'}</h3>
              <span className="viewport-export-badge">同源矢量/高清光栅 · 所见即所得</span>
            </div>
            <button type="button" className="viewport-export-close" aria-label="关闭导出窗口" onClick={closeDialog}>
              <X size={16} aria-hidden="true" />
            </button>
          </header>

          <div className="viewport-export-body">
            <section className="viewport-export-stage-pane" aria-label="二维图片导出实时预览">
              <div className="viewport-export-stage-bar">
                <span className="viewport-export-dims">
                  {previewFormat === 'svg'
                    ? `SVG 矢量${mmW && mmH ? `（${mmW} × ${mmH} mm）` : ''}`
                    : pxW && pxH
                      ? `${pxW} × ${pxH} px · ${dpi} DPI（${mmW} × ${mmH} mm）`
                      : `PNG · ${dpi} DPI`}
                </span>
                <div className="viewport-export-stage-tools">
                  <button
                    type="button"
                    className="viewport-export-mini-btn"
                    aria-pressed={previewZoom === 'actual'}
                    onClick={() => setPreviewZoom(mode => (mode === 'fit' ? 'actual' : 'fit'))}
                  >
                    {previewZoom === 'actual' ? <Minimize2 size={13} aria-hidden="true" /> : <Maximize2 size={13} aria-hidden="true" />}
                    <span>{previewZoom === 'actual' ? '适应窗口' : '1:1 原像素'}</span>
                  </button>
                  <button
                    type="button"
                    className="viewport-export-mini-btn"
                    disabled={previewPending}
                    onClick={() => setPreviewNonce(n => n + 1)}
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                    <span>刷新</span>
                  </button>
                </div>
              </div>

              <div
                className={`viewport-export-canvas-frame${transparent ? ' is-transparent' : ''}${previewZoom === 'actual' ? ' is-actual' : ''}`}
                data-testid="plot-export-preview-stage"
              >
                {previewUrl ? (
                  <img
                    src={previewUrl}
                    alt="二维图表导出实时预览"
                    className="viewport-export-preview-img"
                    style={previewZoom === 'actual' && pxW && pxH ? { width: pxW, height: pxH } : undefined}
                  />
                ) : (
                  <div className="viewport-export-placeholder">
                    {previewError ? null : '正在生成同源高清图表预览…'}
                  </div>
                )}
                {previewPending && (
                  <div className="viewport-export-loading-pill" role="status">
                    正在渲染高清预览…
                  </div>
                )}
                {previewError && (
                  <div className="viewport-export-error" role="alert">
                    <span>预览生成失败：{previewError}</span>
                    <button type="button" onClick={() => setPreviewNonce(n => n + 1)}>
                      重试
                    </button>
                  </div>
                )}
              </div>
            </section>

            <aside className="viewport-export-controls" aria-label="二维图片导出参数">
              <div className="viewport-export-group">
                <span className="viewport-export-group-title">预览格式</span>
                <div className="viewport-export-pills" role="group" aria-label="预览格式">
                  <button
                    type="button"
                    className="viewport-export-pill"
                    aria-pressed={previewFormat === 'png'}
                    onClick={() => setPreviewFormat('png')}
                  >
                    PNG 位图
                  </button>
                  <button
                    type="button"
                    className="viewport-export-pill"
                    aria-pressed={previewFormat === 'svg'}
                    onClick={() => setPreviewFormat('svg')}
                  >
                    SVG 矢量
                  </button>
                </div>
              </div>

              <div className="viewport-export-group">
                <span className="viewport-export-group-title">PNG 清晰度（写入 DPI 元数据）</span>
                <div className="viewport-export-pills" role="group" aria-label="PNG 清晰度 DPI">
                  {PLOT_DPI_CHOICES.map(choice => (
                    <button
                      key={choice}
                      type="button"
                      className="viewport-export-pill"
                      aria-pressed={dpi === choice}
                      onClick={() => {
                        setDpi(choice);
                        writePlotImageExportPrefs({ dpi: choice, transparent });
                      }}
                    >
                      {choice} DPI
                    </button>
                  ))}
                </div>
              </div>

              <div className="viewport-export-group">
                <span className="viewport-export-group-title">背景</span>
                <label className="viewport-export-check">
                  <input
                    type="checkbox"
                    aria-label="透明背景"
                    checked={transparent}
                    onChange={event => {
                      const next = event.target.checked;
                      setTransparent(next);
                      writePlotImageExportPrefs({ dpi, transparent: next });
                    }}
                  />
                  <span>透明背景（PNG 与 SVG 同步生效）</span>
                </label>
              </div>
            </aside>
          </div>

          <footer className="viewport-export-footer">
            <div className="viewport-export-footer-left">
              <ScientificImageCopyButton
                disabled={disabled || imagePreview.disabled}
                resetKey={previewKey}
                capture={async (owner, signal) => (await imagePreview.captureImage({ format: 'png', dpi, transparent }, owner, signal)).blob}
              />
            </div>
            <div className="viewport-export-footer-actions">
              <button type="button" className="viewport-export-secondary" onClick={closeDialog}>
                取消
              </button>
              <button
                type="button"
                className="viewport-export-secondary"
                disabled={disabled || imagePreview.disabled}
                onClick={() => runPreviewExport('svg')}
              >
                导出 SVG（矢量）
              </button>
              <button
                type="button"
                className="viewport-export-primary"
                disabled={disabled || imagePreview.disabled}
                onClick={() => runPreviewExport('png')}
              >
                <Download size={14} aria-hidden="true" />
                <span>导出 PNG（{dpi} DPI）</span>
              </button>
            </div>
          </footer>
        </DialogShell>
      )}
    </>
  );
}
