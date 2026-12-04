import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Download, Eye, Maximize2, Minimize2, RefreshCw, X } from 'lucide-react';
import type { ViewportImageExportOptions } from '../results/export-image';
import { ScientificImageCopyButton } from '../ScientificImageCopyButton';
import DialogShell from '../DialogShell';
import NumericInput from '../NumericInput';
import './viewport-image-export.css';

export interface ViewportImageExportMenuProps {
  disabled?: boolean;
  exporting?: boolean;
  openRequest?: number;
  getViewportSize?(): { width: number; height: number } | undefined;
  onExport(options: ViewportImageExportOptions, ownerDocument: Document): void | Promise<void>;
  onCapture?(options: ViewportImageExportOptions, ownerDocument: Document, signal: AbortSignal): Promise<Blob>;
  captureKey?: unknown;
  captureDisabled?: boolean;
}

const SIZE_PRESETS = [
  { id: 'hd', label: '标准 1600', longEdge: 1600 },
  { id: '2k', label: '高清 2K', longEdge: 2560 },
  { id: '4k', label: '论文 4K', longEdge: 3840 },
] as const;

const DPI_CHOICES = [150, 300, 600] as const;
const STORAGE_KEY = 'es.viewport-image-export.v1';

interface SavedExportPrefs {
  longEdge?: number;
  dpi?: number;
  transparent?: boolean;
  includeAnnotations?: boolean;
  includeExtremaMarkers?: boolean;
  includeChrome?: boolean;
}

function readSavedPrefs(): SavedExportPrefs {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return {};
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as SavedExportPrefs;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeSavedPrefs(prefs: SavedExportPrefs): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
    }
  } catch { /* Storage unavailable in restricted/private realms. */ }
}

function dimensionsForLongEdge(longEdge: number, aspect: number): { width: number; height: number } {
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 4 / 3;
  if (safeAspect >= 1) {
    return { width: Math.max(1, Math.round(longEdge)), height: Math.max(1, Math.round(longEdge / safeAspect)) };
  }
  return { width: Math.max(1, Math.round(longEdge * safeAspect)), height: Math.max(1, Math.round(longEdge)) };
}

/** Unified 3D viewport image export with true offscreen WYSIWYG preview.
 * All rendering and capture stays with the owning 3D canvas; preview and export
 * execute the exact same capture pipeline so output never diverges. */
export default function ViewportImageExportMenu({
  disabled = false,
  exporting = false,
  onExport,
  onCapture,
  captureKey,
  captureDisabled,
  getViewportSize,
  openRequest = 0,
}: ViewportImageExportMenuProps) {
  const titleId = `viewport-image-export-title-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const trigger = useRef<HTMLButtonElement>(null);
  const saved = useMemo(() => readSavedPrefs(), []);
  const defaultLongEdge = saved.longEdge && Number.isSafeInteger(saved.longEdge) && saved.longEdge >= 200 ? saved.longEdge : 2560;

  const [open, setOpen] = useState(false);
  const [includeAnnotations, setIncludeAnnotations] = useState(saved.includeAnnotations ?? true);
  const [includeExtremaMarkers, setIncludeExtremaMarkers] = useState(saved.includeExtremaMarkers ?? true);
  const [includeChrome, setIncludeChrome] = useState(saved.includeChrome ?? true);
  const [dpi, setDpi] = useState<number>(DPI_CHOICES.includes(saved.dpi as 150 | 300 | 600) ? saved.dpi! : 300);
  const [transparent, setTransparent] = useState(saved.transparent ?? false);
  const [lockRatio, setLockRatio] = useState(true);
  const initialDims = dimensionsForLongEdge(defaultLongEdge, 4 / 3);
  const [width, setWidth] = useState(initialDims.width);
  const [height, setHeight] = useState(initialDims.height);
  const ratio = useRef(4 / 3);
  const initialized = useRef(false);

  // Live true-3D offscreen preview state
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewPending, setPreviewPending] = useState(false);
  const [previewError, setPreviewError] = useState<string>('');
  const [previewZoom, setPreviewZoom] = useState<'fit' | 'actual'>('fit');
  const [previewNonce, setPreviewNonce] = useState(0);
  const previewAbort = useRef<AbortController | null>(null);
  const previewUrlRef = useRef<string | null>(null);

  const revokePreviewUrl = useCallback(() => {
    if (previewUrlRef.current) {
      const owner = trigger.current?.ownerDocument.defaultView ?? (typeof window !== 'undefined' ? window : undefined);
      owner?.URL?.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    setPreviewUrl(null);
  }, []);

  const syncViewportRatio = useCallback((forceResize = false): { width: number; height: number } => {
    const size = getViewportSize?.();
    if (!size || size.width <= 0 || size.height <= 0 || !Number.isFinite(size.width / size.height)) {
      return { width, height };
    }
    const nextAspect = size.width / size.height;
    if (!initialized.current || forceResize) {
      ratio.current = nextAspect;
      initialized.current = true;
      const targetEdge = forceResize ? Math.max(width, height) : defaultLongEdge;
      const next = dimensionsForLongEdge(targetEdge, nextAspect);
      setWidth(next.width);
      setHeight(next.height);
      return next;
    }
    return { width, height };
  }, [defaultLongEdge, getViewportSize, height, width]);

  const buildOptions = useCallback(
    (format: ViewportImageExportOptions['format'], dims?: { width: number; height: number }): ViewportImageExportOptions => {
      const resolved = dims ?? syncViewportRatio(false);
      return {
        format,
        includeAnnotations,
        includeExtremaMarkers,
        includeAxes: includeChrome,
        includeLegend: includeChrome,
        dpi,
        width: resolved.width,
        height: resolved.height,
        transparent,
      };
    },
    [dpi, includeAnnotations, includeChrome, includeExtremaMarkers, syncViewportRatio, transparent],
  );

  const persistPrefs = useCallback((patch: SavedExportPrefs) => {
    writeSavedPrefs({
      longEdge: Math.max(width, height),
      dpi,
      transparent,
      includeAnnotations,
      includeExtremaMarkers,
      includeChrome,
      ...patch,
    });
  }, [dpi, height, includeAnnotations, includeChrome, includeExtremaMarkers, transparent, width]);

  const openDialog = useCallback(() => {
    if (disabled || exporting) return;
    syncViewportRatio(false);
    setPreviewError('');
    setOpen(true);
    setPreviewNonce(n => n + 1);
  }, [disabled, exporting, syncViewportRatio]);

  const closeDialog = useCallback(() => {
    previewAbort.current?.abort();
    previewAbort.current = null;
    setPreviewPending(false);
    setOpen(false);
    revokePreviewUrl();
  }, [revokePreviewUrl]);

  useEffect(() => {
    if (openRequest > 0 && !disabled && !exporting) openDialog();
  }, [openRequest]);

  useEffect(() => () => {
    previewAbort.current?.abort();
    revokePreviewUrl();
  }, [revokePreviewUrl]);

  // Trigger genuine offscreen 3D preview via the exact same capture pipeline as export.
  const previewOptionsKey = JSON.stringify([width, height, dpi, transparent, includeAnnotations, includeExtremaMarkers, includeChrome, captureKey, previewNonce]);
  useEffect(() => {
    if (!open || !onCapture) return;
    const owner = trigger.current?.ownerDocument;
    const realm = owner?.defaultView;
    if (!owner || !realm?.URL?.createObjectURL) return;

    previewAbort.current?.abort();
    const controller = new AbortController();
    previewAbort.current = controller;
    setPreviewPending(true);
    setPreviewError('');

    const timer = realm.setTimeout(() => {
      if (controller.signal.aborted) return;
      const options = buildOptions('png', { width, height });
      void onCapture(options, owner, controller.signal)
        .then(blob => {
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
    }, 120);

    return () => {
      realm.clearTimeout(timer);
      controller.abort();
    };
  }, [open, onCapture, previewOptionsKey]);

  const applyPreset = (longEdge: number) => {
    const next = dimensionsForLongEdge(longEdge, ratio.current);
    initialized.current = true;
    setWidth(next.width);
    setHeight(next.height);
    persistPrefs({ longEdge });
  };

  const changeSize = (axis: 'width' | 'height', value: number) => {
    if (!Number.isSafeInteger(value) || value < 1) return;
    initialized.current = true;
    if (lockRatio) {
      const pair = axis === 'width'
        ? { width: value, height: Math.max(1, Math.round(value / ratio.current)) }
        : { width: Math.max(1, Math.round(value * ratio.current)), height: value };
      if (!Number.isSafeInteger(pair.width) || !Number.isSafeInteger(pair.height)) return;
      setWidth(pair.width);
      setHeight(pair.height);
      persistPrefs({ longEdge: Math.max(pair.width, pair.height) });
    } else if (axis === 'width') {
      setWidth(value);
      persistPrefs({ longEdge: Math.max(value, height) });
    } else {
      setHeight(value);
      persistPrefs({ longEdge: Math.max(width, value) });
    }
  };

  const runExport = (format: ViewportImageExportOptions['format']) => {
    const owner = trigger.current?.ownerDocument;
    if (!owner || disabled || exporting) return;
    previewAbort.current?.abort();
    previewAbort.current = null;
    setPreviewPending(false);
    const options = buildOptions(format);
    setOpen(false);
    revokePreviewUrl();
    void onExport(options, owner);
  };

  const activePresetId = SIZE_PRESETS.find(item => Math.max(width, height) === item.longEdge)?.id;
  const printMmW = ((width / dpi) * 25.4).toFixed(1);
  const printMmH = ((height / dpi) * 25.4).toFixed(1);

  return (
    <div
      className="viewport-image-export"
      data-no-reorder
      onPointerDown={event => event.stopPropagation()}
      onClick={event => event.stopPropagation()}
      onKeyDown={event => event.stopPropagation()}
      onKeyUp={event => event.stopPropagation()}
    >
      {onCapture && (
        <ScientificImageCopyButton
          disabled={disabled || exporting || captureDisabled}
          resetKey={captureKey}
          capture={(owner, signal) => onCapture(buildOptions('png'), owner, signal)}
        />
      )}
      <button
        ref={trigger}
        type="button"
        data-testid="viewport-image-export"
        disabled={disabled || exporting}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={openDialog}
      >
        {exporting ? '正在导出图片…' : '导出图片'}
      </button>
      {open && (
        <DialogShell
          open={open}
          onCancel={closeDialog}
          dismissOnBackdrop
          className="viewport-export-dialog"
          aria-labelledby={titleId}
          ownerDocument={trigger.current?.ownerDocument}
        >
          <header className="viewport-export-header">
            <div className="viewport-export-heading">
              <Eye size={16} aria-hidden="true" />
              <h3 id={titleId}>导出三维图片与效果预览</h3>
              <span className="viewport-export-badge">真 3D 同源渲染 · 所见即所得</span>
            </div>
            <button type="button" className="viewport-export-close" aria-label="关闭导出窗口" onClick={closeDialog}>
              <X size={16} aria-hidden="true" />
            </button>
          </header>

          <div className="viewport-export-body">
            <section className="viewport-export-stage-pane" aria-label="导出效果实时预览">
              <div className="viewport-export-stage-bar">
                <span className="viewport-export-dims">
                  {width} × {height} px · {dpi} DPI（{printMmW} × {printMmH} mm）
                </span>
                <div className="viewport-export-stage-tools">
                  <button
                    type="button"
                    className="viewport-export-mini-btn"
                    aria-pressed={previewZoom === 'actual'}
                    onClick={() => setPreviewZoom(mode => (mode === 'fit' ? 'actual' : 'fit'))}
                    title={previewZoom === 'fit' ? '按 1:1 原始像素查看清晰度' : '缩放至适应预览框'}
                  >
                    {previewZoom === 'actual' ? <Minimize2 size={13} aria-hidden="true" /> : <Maximize2 size={13} aria-hidden="true" />}
                    <span>{previewZoom === 'actual' ? '适应窗口' : '1:1 原像素'}</span>
                  </button>
                  {onCapture && (
                    <button
                      type="button"
                      className="viewport-export-mini-btn"
                      disabled={previewPending}
                      onClick={() => setPreviewNonce(n => n + 1)}
                      title="重新按当前 3D 视口渲染预览"
                    >
                      <RefreshCw size={13} aria-hidden="true" />
                      <span>刷新</span>
                    </button>
                  )}
                </div>
              </div>

              <div
                className={`viewport-export-canvas-frame${transparent ? ' is-transparent' : ''}${previewZoom === 'actual' ? ' is-actual' : ''}`}
                data-testid="viewport-export-preview-stage"
              >
                {previewUrl ? (
                  <img
                    src={previewUrl}
                    alt="三维图片导出实时预览"
                    className="viewport-export-preview-img"
                    style={previewZoom === 'actual' ? { width, height } : undefined}
                  />
                ) : (
                  <div className="viewport-export-placeholder">
                    {previewError
                      ? null
                      : onCapture
                        ? '正在以与主视口完全一致的 3D 引擎渲染预览…'
                        : '当前环境未挂载实时离屏捕获；导出仍使用完整 3D 渲染管线。'}
                  </div>
                )}
                {previewPending && (
                  <div className="viewport-export-loading-pill" role="status">
                    正在同步真 3D 预览…
                  </div>
                )}
                {previewError && (
                  <div className="viewport-export-error" role="alert">
                    <span>预览渲染失败：{previewError}</span>
                    {onCapture && (
                      <button type="button" onClick={() => setPreviewNonce(n => n + 1)}>
                        重试
                      </button>
                    )}
                  </div>
                )}
              </div>
            </section>

            <aside className="viewport-export-controls" aria-label="三维图片导出参数">
              <div className="viewport-export-group">
                <span className="viewport-export-group-title">清晰度预设</span>
                <div className="viewport-export-pills" role="group" aria-label="分辨率预设">
                  {SIZE_PRESETS.map(preset => (
                    <button
                      key={preset.id}
                      type="button"
                      className="viewport-export-pill"
                      aria-pressed={activePresetId === preset.id}
                      onClick={() => applyPreset(preset.longEdge)}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
                <div className="viewport-image-size">
                  <label>
                    宽
                    <NumericInput
                      stepper
                      aria-label="导出图片宽度"
                      min="1"
                      value={width}
                      onChange={event => changeSize('width', event.currentTarget.valueAsNumber)}
                    />
                  </label>
                  <span>×</span>
                  <label>
                    高
                    <NumericInput
                      stepper
                      aria-label="导出图片高度"
                      min="1"
                      value={height}
                      onChange={event => changeSize('height', event.currentTarget.valueAsNumber)}
                    />
                  </label>
                  <span>px</span>
                </div>
                <label className="viewport-export-check">
                  <input
                    type="checkbox"
                    aria-label="锁定图片比例"
                    checked={lockRatio}
                    onChange={event => {
                      if (height > 0) ratio.current = width / height;
                      setLockRatio(event.target.checked);
                    }}
                  />
                  <span>锁定视口比例</span>
                </label>
              </div>

              <div className="viewport-export-group">
                <span className="viewport-export-group-title">打印 DPI（写入 PNG 元数据）</span>
                <div className="viewport-export-pills" role="group" aria-label="打印 DPI">
                  {DPI_CHOICES.map(choice => (
                    <button
                      key={choice}
                      type="button"
                      className="viewport-export-pill"
                      aria-pressed={dpi === choice}
                      onClick={() => {
                        setDpi(choice);
                        persistPrefs({ dpi: choice });
                      }}
                    >
                      {choice} DPI
                    </button>
                  ))}
                </div>
              </div>

              <div className="viewport-export-group">
                <span className="viewport-export-group-title">背景与图层内容</span>
                <label className="viewport-export-check">
                  <input
                    type="checkbox"
                    aria-label="透明背景"
                    checked={transparent}
                    onChange={event => {
                      setTransparent(event.target.checked);
                      persistPrefs({ transparent: event.target.checked });
                    }}
                  />
                  <span>透明背景</span>
                </label>
                <label className="viewport-export-check">
                  <input
                    type="checkbox"
                    aria-label="包含科学标记（ESP极值点）"
                    checked={includeExtremaMarkers}
                    onChange={event => {
                      setIncludeExtremaMarkers(event.target.checked);
                      persistPrefs({ includeExtremaMarkers: event.target.checked });
                    }}
                  />
                  <span>ESP 极值点球（表面极大/极小值点）</span>
                </label>
                <label className="viewport-export-check">
                  <input
                    type="checkbox"
                    aria-label="导出包含标注"
                    checked={includeAnnotations}
                    onChange={event => {
                      setIncludeAnnotations(event.target.checked);
                      persistPrefs({ includeAnnotations: event.target.checked });
                    }}
                  />
                  <span>文字标注（极值数值 / 编号 / 测量）</span>
                </label>
                <label className="viewport-export-check">
                  <input
                    type="checkbox"
                    aria-label="包含坐标轴与图例"
                    checked={includeChrome}
                    onChange={event => {
                      setIncludeChrome(event.target.checked);
                      persistPrefs({ includeChrome: event.target.checked });
                    }}
                  />
                  <span>视口辅助（坐标轴 XYZ / 元素图例）</span>
                </label>
              </div>
            </aside>
          </div>

          <footer className="viewport-export-footer">
            <div className="viewport-export-footer-left">
              {onCapture && (
                <ScientificImageCopyButton
                  disabled={disabled || exporting || captureDisabled}
                  resetKey={previewOptionsKey}
                  capture={(owner, signal) => onCapture(buildOptions('png', { width, height }), owner, signal)}
                />
              )}
            </div>
            <div className="viewport-export-footer-actions">
              <button type="button" className="viewport-export-secondary" onClick={closeDialog}>
                取消
              </button>
              <button
                type="button"
                className="viewport-export-secondary"
                disabled={disabled || exporting}
                onClick={() => runExport('svg')}
              >
                SVG 图片（嵌入 PNG）
              </button>
              <button
                type="button"
                className="viewport-export-primary"
                disabled={disabled || exporting}
                onClick={() => runExport('png')}
              >
                <Download size={14} aria-hidden="true" />
                <span>PNG 图片</span>
              </button>
            </div>
          </footer>
        </DialogShell>
      )}
    </div>
  );
}
