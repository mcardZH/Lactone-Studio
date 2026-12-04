import { assertResultNotAborted } from '../../results/contracts';
import { canvasPng } from './export-image';
import { injectPngDpi } from './png-dpi';
import { plotFontCss } from './ScientificPlotSettings';

export interface PlotSvgExportOptions {
  transparent?: boolean;
}
export interface PlotPngExportOptions {
  /** Print DPI (e.g. 150 | 300 | 600); overrides default 2x raster scale and embeds PNG pHYs metadata. */
  dpi?: number;
  /** Explicit pixel scale multiplier when dpi is omitted (defaults to 2 for backward compatibility). */
  scale?: number;
  transparent?: boolean;
}

/** Export the actual visible vector figure, including its title/axes/reference metadata. */
export function serializeOptimizationSvg(svg: SVGSVGElement, options?: PlotSvgExportOptions): string {
  const copy = svg.cloneNode(true) as SVGSVGElement;
  copy.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  const viewBox = svg.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number);
  const pxFromMm = (field: string) => {
    const mm = Number(svg.getAttribute(field));
    return mm > 0 && Number.isFinite(mm) ? Math.max(1, Math.round(mm * 96 / 25.4)) : 0;
  };
  copy.setAttribute('width', String(pxFromMm('data-plot-page-mm') || viewBox?.[2] || Number(svg.getAttribute('width')) || 900));
  copy.setAttribute('height', String(pxFromMm('data-plot-page-height-mm') || viewBox?.[3] || Number(svg.getAttribute('height')) || 330));
  copy.removeAttribute('class'); copy.removeAttribute('data-testid');
  if (options?.transparent) {
    // Strip only the full-canvas opaque white background rectangle; keep plot frame & series fills intact.
    for (const child of Array.from(copy.children)) {
      if ((child.tagName ?? '').toLowerCase() !== 'rect') continue;
      if (child.getAttribute('data-plot-frame')) continue;
      const fill = (child.getAttribute('fill') ?? '').trim().toLowerCase();
      const x = child.getAttribute('x'), y = child.getAttribute('y');
      if ((!x || x === '0') && (!y || y === '0') && (fill === 'white' || fill === '#fff' || fill === '#ffffff')) {
        child.setAttribute('fill', 'none');
      }
    }
  }
  if (!svg.getAttribute('font-family')) copy.setAttribute('font-family', 'Arial, Microsoft YaHei, sans-serif');
  const fontNodes = Array.from(copy.querySelectorAll('[font-family]'));
  const font = /(?:SciYue|Ester Studio) DejaVu Sans/;
  if (font.test(svg.getAttribute('font-family') ?? '') || fontNodes.some(node => font.test(node.getAttribute('font-family') ?? ''))) {
    for (const node of [copy, ...fontNodes]) {
      const family = node.getAttribute('font-family');
      if (family?.includes('SciYue DejaVu Sans')) node.setAttribute('font-family', family.replaceAll('SciYue DejaVu Sans', 'Ester Studio DejaVu Sans'));
    }
    const style = svg.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'style');
    style.textContent = plotFontCss; copy.insertBefore(style, copy.firstChild);
  }
  copy.querySelectorAll('[tabindex], [role], [aria-pressed]').forEach(node => {
    node.removeAttribute('tabindex'); node.removeAttribute('role'); node.removeAttribute('aria-pressed');
  });
  copy.querySelectorAll('[data-plot-interaction], [data-export-exclude]').forEach(node => node.remove());
  const Serializer = svg.ownerDocument.defaultView?.XMLSerializer ?? XMLSerializer;
  return '<?xml version="1.0" encoding="UTF-8"?>\n' + new Serializer().serializeToString(copy);
}

/** Rasterize a captured SVG at configured DPI/scale on an owned, detached canvas.
 * Copy an optional live raster layer onto that canvas before decoding the SVG. */
export async function optimizationSvgPng(svgText: string, ownerDocument: Document, signal?: AbortSignal, underlay?: HTMLCanvasElement, options?: PlotPngExportOptions): Promise<Blob> {
  assertResultNotAborted(signal);
  const realm = ownerDocument.defaultView;
  if (!realm) throw new Error('图像导出窗口已关闭。');
  const image = ownerDocument.createElement('img');
  const urls = realm.URL;
  // Chromium keeps vector-effect strokes at device size when an SVG image is
  // rasterized above its intrinsic dimensions. Compensate only those strokes;
  // ordinary axes and text already scale with the PNG canvas.
  const parsed = new realm.DOMParser().parseFromString(svgText, 'image/svg+xml'), root = parsed.documentElement;
  const dpi = options?.dpi && Number.isFinite(options.dpi) && options.dpi >= 72 ? Math.round(options.dpi) : undefined;
  const scaleHint = dpi ? dpi / 96 : (options?.scale && Number.isFinite(options.scale) && options.scale > 0 ? options.scale : 2);
  if (options?.transparent) {
    for (const child of Array.from(root.children)) {
      if ((child.tagName ?? '').toLowerCase() !== 'rect' || child.getAttribute('data-plot-frame')) continue;
      const fill = (child.getAttribute('fill') ?? '').trim().toLowerCase();
      const x = child.getAttribute('x'), y = child.getAttribute('y');
      if ((!x || x === '0') && (!y || y === '0') && (fill === 'white' || fill === '#fff' || fill === '#ffffff')) {
        child.setAttribute('fill', 'none');
      }
    }
  }
  root.querySelectorAll('[vector-effect="non-scaling-stroke"]').forEach(node => {
    const width = Number(node.getAttribute('stroke-width')); if (Number.isFinite(width) && width > 0) node.setAttribute('stroke-width', String(width * scaleHint));
  });
  const pngSvg = new realm.XMLSerializer().serializeToString(root);
  const canvas = ownerDocument.createElement('canvas');
  const url = urls.createObjectURL(new Blob([pngSvg], { type: 'image/svg+xml;charset=utf-8' }));
  function outputContext(width: number, height: number) {
    const pixelWidth = Math.round(width * scaleHint), pixelHeight = Math.round(height * scaleHint);
    if (pixelWidth < 1 || pixelHeight < 1 || !Number.isSafeInteger(pixelWidth * pixelHeight * 4))
      throw new Error('PNG 图像尺寸无效。');
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) throw new Error('当前浏览器无法创建完整 PNG 画布。');
    const context = canvas.getContext('2d');
    if (!context) throw new Error('PNG 画布不可用。');
    if (!options?.transparent) { context.fillStyle = '#fff'; context.fillRect(0, 0, canvas.width, canvas.height); }
    return context;
  }
  try {
    const rasterContext = underlay ? outputContext(Number(root.getAttribute('width')), Number(root.getAttribute('height'))) : undefined;
    if (underlay && rasterContext) {
      if (!underlay.width || !underlay.height) throw new Error('当前图的像素层不可用。');
      rasterContext.drawImage(underlay, 0, 0, canvas.width, canvas.height);
    }
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => { image.onload = null; image.onerror = null; signal?.removeEventListener('abort', abort); };
      const abort = () => { cleanup(); image.src = ''; reject(new DOMException('图像输出已取消。', 'AbortError')); };
      image.onload = () => { cleanup(); resolve(); };
      image.onerror = () => { cleanup(); reject(new Error('图像 SVG 解码失败。')); };
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      image.src = url;
    });
    assertResultNotAborted(signal);
    const context = rasterContext ?? outputContext(image.naturalWidth || 900, image.naturalHeight || 330);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await injectPngDpi(await canvasPng(canvas, signal), dpi);
  } finally { urls.revokeObjectURL(url); image.src = ''; canvas.width = 0; canvas.height = 0; }
}

/** Reuse the figure's vector snapshot and PNG size for either destination. */
export function captureScientificSvgPng(svg: SVGSVGElement | null, ownerDocument: Document, signal?: AbortSignal, underlay?: HTMLCanvasElement, options?: PlotPngExportOptions): Promise<Blob> {
  if (!svg?.isConnected || svg.ownerDocument !== ownerDocument) throw new Error('当前图不可用或已切换窗口。');
  return optimizationSvgPng(serializeOptimizationSvg(svg, { transparent: options?.transparent }), ownerDocument, signal, underlay, options);
}
