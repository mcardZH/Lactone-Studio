/**
 * Shared 2D scientific plot theme palette for screen preview vs publication export (DEC-35 / J-14 F1).
 *
 * Screen preview adapts to `dark-studio` (matte dark slate canvas + crisp light axes/labels),
 * while default SVG/PNG export & copy restore pure-white publication paper (`#ffffff` + `#111111`)
 * unless the user explicitly checks "保留当前暗色背景" (`keepDarkBackground: true`).
 */

export interface ScientificPlotPalette {
  readonly paper: string;
  readonly text: string;
  readonly axis: string;
  readonly subtitle: string;
  readonly grid: string;
  readonly hollowFill: string;
  readonly fermi: string;
  readonly bandGap: string;
  readonly bandGapBg: string;
  readonly selectedBand: string;
}

export const SCIENTIFIC_PLOT_LIGHT_PALETTE: ScientificPlotPalette = Object.freeze({
  paper: '#ffffff',
  text: '#111111',
  axis: '#111111',
  subtitle: '#475569',
  grid: '#cbd5e1',
  hollowFill: '#fff',
  fermi: '#64748b',
  bandGap: '#b45309',
  bandGapBg: '#fffbeb',
  selectedBand: '#ca7b29',
});

export const SCIENTIFIC_PLOT_DARK_PALETTE: ScientificPlotPalette = Object.freeze({
  paper: '#141922',
  text: '#e6edf6',
  axis: '#cbd5e1',
  subtitle: '#94a3b8',
  grid: '#334155',
  hollowFill: '#141922',
  fermi: '#94a3b8',
  bandGap: '#fbbf24',
  bandGapBg: '#272214',
  selectedBand: '#f59e0b',
});

export function isDarkInkColor(color: string): boolean {
  const c = color.trim().toLowerCase();
  if (c === 'black') return true;
  const short = /^#([0-9a-f]{3})$/.exec(c);
  const full = /^#([0-9a-f]{6})$/.exec(c);
  let r = 0, g = 0, b = 0;
  if (short) {
    r = parseInt(short[1][0] + short[1][0], 16);
    g = parseInt(short[1][1] + short[1][1], 16);
    b = parseInt(short[1][2] + short[1][2], 16);
  } else if (full) {
    r = parseInt(full[1].slice(0, 2), 16);
    g = parseInt(full[1].slice(2, 4), 16);
    b = parseInt(full[1].slice(4, 6), 16);
  } else {
    return false;
  }
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 < 0.32;
}

/**
 * Lift low-luminance hex curve colors on the `#141922` dark-studio canvas so valence/secondary
 * bands remain crisp while keeping their original light-mode hue for white-paper export.
 */
export function adaptSeriesColorForDarkPreview(color: string): string {
  const c = color.trim().toLowerCase();
  const short = /^#([0-9a-f]{3})$/.exec(c);
  const full = /^#([0-9a-f]{6})$/.exec(c);
  let r = 0, g = 0, b = 0;
  if (short) {
    r = parseInt(short[1][0] + short[1][0], 16);
    g = parseInt(short[1][1] + short[1][1], 16);
    b = parseInt(short[1][2] + short[1][2], 16);
  } else if (full) {
    r = parseInt(full[1].slice(0, 2), 16);
    g = parseInt(full[1].slice(2, 4), 16);
    b = parseInt(full[1].slice(4, 6), 16);
  } else {
    return color;
  }
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  if (lum >= 0.44) return color;
  const lift = Math.min(0.62, Math.max(0.32, (0.56 - lum) * 1.15));
  const mix = (ch: number) => Math.min(255, Math.round(ch + (255 - ch) * lift));
  const hex = (n: number) => n.toString(16).padStart(2, '0');
  return `#${hex(mix(r))}${hex(mix(g))}${hex(mix(b))}`;
}

export function scientificPlotPalette(darkPreview: boolean): ScientificPlotPalette {
  return darkPreview ? SCIENTIFIC_PLOT_DARK_PALETTE : SCIENTIFIC_PLOT_LIGHT_PALETTE;
}

export type ScientificPlotAspectGuard = 'square' | 'band' | 'wide';

export interface ScientificBandKPoint {
  x: number;
  label: string;
}

export interface ScientificBandEdgePoint {
  x: number;
  y: number;
  kLabel?: string;
  bandIndex?: number;
}

export interface ScientificBandGapMarker {
  value: number;
  unit?: string;
  direct?: boolean;
  vbm?: ScientificBandEdgePoint;
  cbm?: ScientificBandEdgePoint;
}

export interface ScientificBandStructureConfig {
  kPoints: readonly ScientificBandKPoint[];
  fermiLevel?: number;
  fermiLabel?: string;
  /** Tighten Y-axis bounds to actual band range with minimal breathing room (default true). */
  tightY?: boolean;
  bandGap?: ScientificBandGapMarker | null;
  selectedBandIndex?: number | null;
  onSelectBand?(bandIndex: number | null, point?: { x: number; y: number | null }): void;
}

/**
 * Normalize a cloned dark-preview SVG back to pure white publication paper (`keepDarkBackground = false`)
 * or preserve its dark-studio screen styling (`keepDarkBackground = true`).
 */
export function normalizeExportedPlotTheme(
  root: SVGSVGElement | Element,
  options?: { transparent?: boolean; keepDarkBackground?: boolean },
): { paperBackground: string | null } {
  const isDarkPreview =
    typeof root.getAttribute === 'function' && root.getAttribute('data-plot-dark-preview') === 'true';
  const keepDark = Boolean(isDarkPreview && options?.keepDarkBackground);
  const transparent = Boolean(options?.transparent);

  if (isDarkPreview && !keepDark) {
    root.querySelectorAll('[data-plot-light-fill]').forEach((node) => {
      const lightFill = node.getAttribute('data-plot-light-fill');
      if (lightFill !== null) node.setAttribute('fill', lightFill);
    });
    root.querySelectorAll('[data-plot-light-stroke]').forEach((node) => {
      const lightStroke = node.getAttribute('data-plot-light-stroke');
      if (lightStroke !== null) node.setAttribute('stroke', lightStroke);
    });
  }

  if (transparent) {
    root.querySelectorAll('[data-plot-paper="true"]').forEach((node) => {
      node.setAttribute('fill', 'none');
    });
    for (const child of root.children ? Array.from(root.children) : []) {
      if ((child.tagName ?? '').toLowerCase() !== 'rect' || child.getAttribute('data-plot-frame')) continue;
      const fill = (child.getAttribute('fill') ?? '').trim().toLowerCase();
      const x = child.getAttribute('x');
      const y = child.getAttribute('y');
      if (
        (!x || x === '0') &&
        (!y || y === '0') &&
        (fill === 'white' ||
          fill === '#fff' ||
          fill === '#ffffff' ||
          fill === SCIENTIFIC_PLOT_DARK_PALETTE.paper)
      ) {
        child.setAttribute('fill', 'none');
      }
    }
  }

  if (typeof root.removeAttribute === 'function') {
    root.removeAttribute('data-plot-dark-preview');
  }
  root.querySelectorAll('[data-plot-light-fill],[data-plot-light-stroke]').forEach((node) => {
    node.removeAttribute('data-plot-light-fill');
    node.removeAttribute('data-plot-light-stroke');
  });

  return {
    paperBackground: transparent
      ? null
      : keepDark
        ? SCIENTIFIC_PLOT_DARK_PALETTE.paper
        : SCIENTIFIC_PLOT_LIGHT_PALETTE.paper,
  };
}
