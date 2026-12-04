import { useEffect, useSyncExternalStore } from 'react';
import { INTERFACE_THEME_KEY, readInterfaceTheme, setInterfaceTheme, subscribeInterfaceTheme, type InterfaceTheme } from './interface-theme-preferences';
import {
  bindOpusFontAndScopeDoc,
  CARD_SCOPE_STORAGE_KEY,
  DISCLOSURE_STORAGE_KEY,
  FONT_STORAGE_KEY,
  syncOpusFontAndScopeFromStorage,
  TAB_CAP_STORAGE_KEY,
  TILE_STORAGE_KEY,
} from './opus-font-presets';

export type OpusVisualEdition =
  | 'celadon'
  | 'mint'
  | 'fog'
  | 'glacier'
  | 'spatial'
  | 'bento'
  | 'aurora'
  | 'precision';

export type OpusEnhancedEdition = OpusVisualEdition;

export interface OpusEditionMeta {
  id: OpusVisualEdition;
  short: string;
  label: string;
  tag: string;
  swatch: string;
  accent: string;
}

export const OPUS_VISUAL_EDITIONS: ReadonlyArray<OpusEditionMeta> = [
  { id: 'celadon', short: '宋瓷玉釉', label: '1 · 宋瓷清透玉釉', tag: '汝窑天青 · 润泽久看', swatch: 'linear-gradient(135deg,#1eb89b,#6ad1be)', accent: '#1a8574' },
  { id: 'mint', short: '清透薄荷', label: '2 · 清透薄荷焕新', tag: '经典焕新 · 老用户无感', swatch: 'linear-gradient(135deg,#22b581,#5cd4aa)', accent: '#1f8f6b' },
  { id: 'fog', short: '青岚科技', label: '3 · 青岚湖光科技', tag: '青蓝柔光 · 现代仪表', swatch: 'linear-gradient(135deg,#1ca6a0,#3882d6)', accent: '#238396' },
  { id: 'glacier', short: '晴空冰川', label: '4 · 晴空冰川仪器', tag: '澄澈冰蓝 · 琥珀点缀', swatch: 'linear-gradient(135deg,#2563eb,#38bdf8)', accent: '#2563eb' },
  { id: 'spatial', short: '苹果通透', label: '5 · 苹果液态通透', tag: '清透分层 · 柔和磨砂', swatch: 'linear-gradient(135deg,#0c74d4,#7cc4ff)', accent: '#0c74d4' },
  { id: 'bento', short: '温润 Bento', label: '6 · 温润学术 Bento', tag: '温润宣纸 · 陶土暖意', swatch: 'linear-gradient(135deg,#c96442,#e8d9c4)', accent: '#b85e3e' },
  { id: 'aurora', short: '极光薄纱', label: '7 · 极光薄纱流彩', tag: '碧玉鸢尾 · 轻盈极光', swatch: 'linear-gradient(135deg,#26b3aa,#7565dc)', accent: '#5e65c7' },
  { id: 'precision', short: '精密工程', label: '8 · 精密仪器工程', tag: '冷灰深墨 · 精密工程', swatch: 'linear-gradient(135deg,#4f46e5,#6366f1)', accent: '#4c5be0' },
];

export type OpusEnhancedEditionMeta = OpusEditionMeta;

export const OPUS_ENHANCED_EDITIONS: ReadonlyArray<OpusEnhancedEditionMeta> = OPUS_VISUAL_EDITIONS;

export const SKIN_TO_NATIVE_THEME: Readonly<Record<OpusVisualEdition, InterfaceTheme>> = {
  celadon: 'mixed',
  mint: 'mint',
  fog: 'clear',
  glacier: 'slate',
  spatial: 'slate',
  bento: 'ivory',
  aurora: 'slate',
  precision: 'graphite',
};

const NATIVE_THEME_TO_DEFAULT_SKIN: Readonly<Record<InterfaceTheme, OpusVisualEdition>> = {
  mixed: 'celadon',
  mint: 'mint',
  clear: 'fog',
  slate: 'spatial',
  ivory: 'bento',
  graphite: 'precision',
};

export type OpusMotionPack =
  | 'orbit'
  | 'spotlight'
  | 'liquid'
  | 'off';

export type OpusActiveMotionPack = Exclude<OpusMotionPack, 'off'>;

export interface OpusMotionMeta {
  id: OpusMotionPack;
  short: string;
  tag: string;
}

export const OPUS_MOTION_PACKS: ReadonlyArray<OpusMotionMeta> = [
  { id: 'orbit', short: '轨道微弧', tag: '高对比双色彗星旋转边 + 斜向扫光' },
  { id: 'spotlight', short: '流光聚焦', tag: '双层指针实时探照 + 边框高光追踪' },
  { id: 'liquid', short: '柔润流态', tag: '共享底块 FLIP 弹性飞移 · 灵动切换' },
  { id: 'off', short: '关闭动效', tag: '仅保留配色与布局，关闭动态光效' },
];

export const OPUS_ACTIVE_MOTION_PACKS: ReadonlyArray<OpusMotionMeta> = OPUS_MOTION_PACKS.filter(
  (item) => item.id !== 'off',
);

export type OpusMotionIntensity = 'calm' | 'bold' | 'max';

export interface OpusIntensityMeta {
  id: OpusMotionIntensity;
  label: string;
  note: string;
}

export const OPUS_MOTION_INTENSITIES: ReadonlyArray<OpusIntensityMeta> = [
  { id: 'calm', label: '克制', note: '轻量久看 · 按钮切入扫光后转静态微光，算态进度条常动（默认）' },
  { id: 'bold', label: '醒目', note: '清晰辨识 · 按钮切入扫光后静置，算态进度条高速流畅' },
  { id: 'max', label: '拉满', note: '全时高能 · 按钮与算态全程常驻旋转流光与强光晕' },
];

const STORAGE_KEY = 'es.opus-visual-edition';
const MOTION_STORAGE_KEY = 'es.opus-motion-pack';
const INTENSITY_STORAGE_KEY = 'es.opus-motion-intensity';
const BORDER_WIDTH_STORAGE_KEY = 'es.opus-border-width';
const FIBER_BEAM_STORAGE_KEY = 'es.opus-fiber-beam-v2';
export const OPUS_BORDER_WIDTH_MIN = 1;
export const OPUS_BORDER_WIDTH_MAX = 4;
export const OPUS_BORDER_WIDTH_STEP = 0.5;
export const OPUS_BORDER_WIDTH_DEFAULT = 2;

const VALID = new Set<OpusVisualEdition>(OPUS_VISUAL_EDITIONS.map((item) => item.id));
const VALID_MOTION = new Set<OpusMotionPack>(OPUS_MOTION_PACKS.map((item) => item.id));
const VALID_INTENSITY = new Set<OpusMotionIntensity>(OPUS_MOTION_INTENSITIES.map((item) => item.id));

function clampBorderWidth(raw: number): number {
  if (!Number.isFinite(raw)) return OPUS_BORDER_WIDTH_DEFAULT;
  const clamped = Math.min(OPUS_BORDER_WIDTH_MAX, Math.max(OPUS_BORDER_WIDTH_MIN, raw));
  return Math.round(clamped / OPUS_BORDER_WIDTH_STEP) * OPUS_BORDER_WIDTH_STEP;
}

function resolveInitialEdition(): OpusVisualEdition {
  try {
    const param = new URLSearchParams(window.location.search).get('edition') as OpusVisualEdition | null;
    if (param && VALID.has(param)) return param;
  } catch {}
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY) as OpusVisualEdition | null;
    if (stored && VALID.has(stored)) return stored;
  } catch {}
  return 'spatial';
}

const LEGACY_MOTION_MAP: Readonly<Record<string, OpusMotionPack>> = {
  radar: 'orbit',
  prism: 'orbit',
  surge: 'orbit',
  laser: 'orbit',
};

function resolveInitialMotion(): OpusMotionPack {
  try {
    const param = new URLSearchParams(window.location.search).get('motion');
    if (param && VALID_MOTION.has(param as OpusMotionPack)) return param as OpusMotionPack;
    if (param && LEGACY_MOTION_MAP[param]) return LEGACY_MOTION_MAP[param];
  } catch {}
  try {
    const stored = window.localStorage.getItem(MOTION_STORAGE_KEY);
    if (stored && VALID_MOTION.has(stored as OpusMotionPack)) return stored as OpusMotionPack;
    if (stored && LEGACY_MOTION_MAP[stored]) return LEGACY_MOTION_MAP[stored];
  } catch {}
  return 'orbit';
}

function resolveInitialIntensity(): OpusMotionIntensity {
  try {
    const param = new URLSearchParams(window.location.search).get('intensity') as OpusMotionIntensity | null;
    if (param && VALID_INTENSITY.has(param)) return param;
  } catch {}
  try {
    const stored = window.localStorage.getItem(INTENSITY_STORAGE_KEY) as OpusMotionIntensity | null;
    if (stored && VALID_INTENSITY.has(stored)) return stored;
  } catch {}
  return 'calm';
}

function resolveInitialBorderWidth(): number {
  try {
    const param = new URLSearchParams(window.location.search).get('bw');
    if (param !== null && param !== '') return clampBorderWidth(Number(param));
  } catch {}
  try {
    const stored = window.localStorage.getItem(BORDER_WIDTH_STORAGE_KEY);
    if (stored !== null && stored !== '') return clampBorderWidth(Number(stored));
  } catch {}
  return OPUS_BORDER_WIDTH_DEFAULT;
}

function resolveInitialFiberBeam(): boolean {
  try {
    const param = new URLSearchParams(window.location.search).get('fiber');
    if (param === '1' || param === 'true') return true;
    if (param === '0' || param === 'false') return false;
  } catch {}
  try {
    const stored = window.localStorage.getItem(FIBER_BEAM_STORAGE_KEY);
    if (stored === '0' || stored === 'false') return false;
    if (stored === '1' || stored === 'true') return true;
  } catch {}
  return true;
}

let currentEdition: OpusVisualEdition = typeof window !== 'undefined' ? resolveInitialEdition() : 'spatial';
let currentMotion: OpusMotionPack = typeof window !== 'undefined' ? resolveInitialMotion() : 'orbit';
let currentIntensity: OpusMotionIntensity = typeof window !== 'undefined' ? resolveInitialIntensity() : 'calm';
let currentBorderWidth: number = typeof window !== 'undefined' ? resolveInitialBorderWidth() : OPUS_BORDER_WIDTH_DEFAULT;
let currentFiberBeam: boolean = typeof window !== 'undefined' ? resolveInitialFiberBeam() : true;
let inputEditPulseSeq = 0;

const editionListeners = new Set<() => void>();
const motionListeners = new Set<() => void>();
const intensityListeners = new Set<() => void>();
const borderWidthListeners = new Set<() => void>();
const fiberBeamListeners = new Set<() => void>();
const inputEditPulseListeners = new Set<() => void>();
const boundDocs = new Set<Document>();
const docSpotlightSyncers = new Map<Document, () => void>();
const docDisposers = new WeakMap<Document, () => void>();

function applyToDocs(
  edition: OpusVisualEdition,
  motion: OpusMotionPack = currentMotion,
  intensity: OpusMotionIntensity = currentIntensity,
  borderWidth: number = currentBorderWidth,
) {
  boundDocs.forEach((doc) => {
    doc.documentElement.dataset.opusEdition = edition;
    doc.documentElement.dataset.opusMotion = motion;
    doc.documentElement.style?.setProperty?.('--opus-bw', `${borderWidth}px`);
    if (computeBusyCount > 0) {
      doc.documentElement.dataset.opusComputeBusy = 'true';
    } else {
      delete doc.documentElement.dataset.opusComputeBusy;
    }
    if (motion === 'off') {
      delete doc.documentElement.dataset.opusMotionIntensity;
    } else {
      doc.documentElement.dataset.opusMotionIntensity = intensity;
    }
    docSpotlightSyncers.get(doc)?.();
  });
}

export function getOpusVisualEdition(): OpusVisualEdition {
  return currentEdition;
}

export function getOpusMotionPack(): OpusMotionPack {
  return currentMotion;
}

export function getOpusMotionIntensity(): OpusMotionIntensity {
  return currentIntensity;
}

export function setOpusVisualEdition(next: OpusVisualEdition) {
  if (!VALID.has(next)) return;
  const nativeTarget = SKIN_TO_NATIVE_THEME[next];
  const changed = next !== currentEdition;
  currentEdition = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, next);
  } catch {}
  if (typeof window !== 'undefined' && readInterfaceTheme() !== nativeTarget) {
    setInterfaceTheme(nativeTarget);
  }
  applyToDocs(next, currentMotion, currentIntensity);
  if (changed) editionListeners.forEach((fn) => fn());
}

export function setOpusMotionPack(next: OpusMotionPack) {
  if (!VALID_MOTION.has(next) || next === currentMotion) return;
  currentMotion = next;
  try {
    window.localStorage.setItem(MOTION_STORAGE_KEY, next);
  } catch {}
  applyToDocs(currentEdition, next, currentIntensity);
  motionListeners.forEach((fn) => fn());
}

export function setOpusMotionIntensity(next: OpusMotionIntensity) {
  if (!VALID_INTENSITY.has(next) || next === currentIntensity) return;
  currentIntensity = next;
  try {
    window.localStorage.setItem(INTENSITY_STORAGE_KEY, next);
  } catch {}
  applyToDocs(currentEdition, currentMotion, next);
  intensityListeners.forEach((fn) => fn());
}

export function cycleEnhancedEdition(delta: 1 | -1) {
  const list = OPUS_VISUAL_EDITIONS;
  const idx = list.findIndex((item) => item.id === currentEdition);
  const nextIdx = (idx + delta + list.length) % list.length;
  setOpusVisualEdition(list[nextIdx].id);
}

export function cycleOpusMotionPack(delta: 1 | -1) {
  const list = OPUS_ACTIVE_MOTION_PACKS;
  const idx = list.findIndex((item) => item.id === currentMotion);
  const baseIdx = idx >= 0 ? idx : 0;
  const nextIdx = (baseIdx + delta + list.length) % list.length;
  setOpusMotionPack(list[nextIdx].id);
}

export function subscribeOpusVisualEdition(listener: () => void) {
  editionListeners.add(listener);
  return () => {
    editionListeners.delete(listener);
  };
}

export function subscribeOpusMotionPack(listener: () => void) {
  motionListeners.add(listener);
  return () => {
    motionListeners.delete(listener);
  };
}

export function subscribeOpusMotionIntensity(listener: () => void) {
  intensityListeners.add(listener);
  return () => {
    intensityListeners.delete(listener);
  };
}

export const OPUS_SKIN_PLOT_ACCENTS: Record<OpusVisualEdition, string> = {
  mint: '#249972',
  celadon: '#157766',
  fog: '#1a78a8',
  glacier: '#1d70b8',
  spatial: '#2563eb',
  bento: '#b85a2a',
  aurora: '#6845cf',
  precision: '#2b4f81',
};

const DEFAULT_BUILTIN_PLOT_GREENS = new Set(['#249972', '#147d75', '#187457', '#2b7c83']);

const OPUS_SKIN_CELL_DARK_ACCENTS: Record<OpusVisualEdition, string> = {
  mint: '#38c793',
  celadon: '#2dd4bf',
  fog: '#38bdf8',
  glacier: '#60a5fa',
  spatial: '#60a5fa',
  bento: '#f59e0b',
  aurora: '#a78bfa',
  precision: '#7c9ce0',
};

export function getOpusPlotAccent(edition: OpusVisualEdition = currentEdition): string {
  return OPUS_SKIN_PLOT_ACCENTS[edition] ?? OPUS_SKIN_PLOT_ACCENTS.spatial;
}

export function getOpusCellAccent(edition: OpusVisualEdition = currentEdition, darkCanvas = false): string {
  const table = darkCanvas ? OPUS_SKIN_CELL_DARK_ACCENTS : OPUS_SKIN_PLOT_ACCENTS;
  return table[edition] ?? OPUS_SKIN_PLOT_ACCENTS.spatial;
}

export function isBuiltinDefaultPlotGreen(color: string | undefined): boolean {
  return typeof color === 'string' && DEFAULT_BUILTIN_PLOT_GREENS.has(color.toLowerCase());
}

export function applyThemePlotAccent<
  T extends { line: { color: string; barFillColor?: string; point: { fillColor: string; edgeColor: string } } },
>(style: T, presetId: string | undefined, accent: string): T {
  if (presetId?.startsWith('user-')) return style;
  const swapColor = isBuiltinDefaultPlotGreen(style.line.color);
  const swapBar = isBuiltinDefaultPlotGreen(style.line.barFillColor);
  const swapFill = isBuiltinDefaultPlotGreen(style.line.point.fillColor);
  const swapEdge = isBuiltinDefaultPlotGreen(style.line.point.edgeColor);
  if (!swapColor && !swapBar && !swapFill && !swapEdge) return style;
  return {
    ...style,
    line: {
      ...style.line,
      color: swapColor ? accent : style.line.color,
      ...(swapBar ? { barFillColor: accent } : {}),
      point: {
        ...style.line.point,
        fillColor: swapFill ? accent : style.line.point.fillColor,
        edgeColor: swapEdge ? accent : style.line.point.edgeColor,
      },
    },
  };
}

export function useOpusVisualEdition(): OpusVisualEdition {
  try {
    return useSyncExternalStore(subscribeOpusVisualEdition, getOpusVisualEdition, getOpusVisualEdition);
  } catch {
    return getOpusVisualEdition();
  }
}

export function useOpusMotionPack(): OpusMotionPack {
  return useSyncExternalStore(subscribeOpusMotionPack, getOpusMotionPack, getOpusMotionPack);
}

export function getOpusBorderWidth(): number {
  return currentBorderWidth;
}

export function setOpusBorderWidth(next: number) {
  const clamped = clampBorderWidth(next);
  if (clamped === currentBorderWidth) return;
  currentBorderWidth = clamped;
  try {
    window.localStorage.setItem(BORDER_WIDTH_STORAGE_KEY, String(clamped));
  } catch {}
  applyToDocs(currentEdition, currentMotion, currentIntensity, clamped);
  borderWidthListeners.forEach((fn) => fn());
}

export function subscribeOpusBorderWidth(listener: () => void) {
  borderWidthListeners.add(listener);
  return () => {
    borderWidthListeners.delete(listener);
  };
}

export function useOpusBorderWidth(): number {
  return useSyncExternalStore(subscribeOpusBorderWidth, getOpusBorderWidth, getOpusBorderWidth);
}

export function getOpusFiberBeamEnabled(): boolean {
  return currentFiberBeam;
}

export function setOpusFiberBeamEnabled(enabled: boolean) {
  const next = Boolean(enabled);
  if (next === currentFiberBeam) return;
  currentFiberBeam = next;
  try {
    window.localStorage.setItem(FIBER_BEAM_STORAGE_KEY, next ? '1' : '0');
  } catch {}
  fiberBeamListeners.forEach((fn) => fn());
}

export function useOpusFiberBeamEnabled(): boolean {
  return useSyncExternalStore(
    (listener) => {
      fiberBeamListeners.add(listener);
      return () => fiberBeamListeners.delete(listener);
    },
    getOpusFiberBeamEnabled,
    getOpusFiberBeamEnabled,
  );
}

export function notifyOpusInputEditPulse() {
  inputEditPulseSeq += 1;
  inputEditPulseListeners.forEach((fn) => fn());
}

export function useOpusInputEditPulse(): number {
  return useSyncExternalStore(
    (listener) => {
      inputEditPulseListeners.add(listener);
      return () => inputEditPulseListeners.delete(listener);
    },
    () => inputEditPulseSeq,
    () => 0,
  );
}

export function useOpusMotionIntensity(): OpusMotionIntensity {
  return useSyncExternalStore(subscribeOpusMotionIntensity, getOpusMotionIntensity, getOpusMotionIntensity);
}

const SPOTLIGHT_SELECTOR =
  '.workbench-tool-grid button, .element-preset-card, .workspace-module-rail button, .workspace-input-panel .shared-input-card, .workspace-input-panel .shared-task-choice, .workspace-input-panel .software-tab, .analysis-entry-grid .shared-task-choice, .opus-sim-dock, .opus-sim-tab, .sy-settings-panel .settings-theme-choice, .opus-motion-demo-box';

export function bindOpusVisualEdition(doc: Document): () => void {
  // Dispose any prior binding on the same Document to guarantee zero listener leaks
  docDisposers.get(doc)?.();

  boundDocs.add(doc);
  const disposeFontAndScope = bindOpusFontAndScopeDoc(doc);
  const win = doc.defaultView;
  if (!win) {
    applyToDocs(currentEdition, currentMotion, currentIntensity);
    return () => {
      disposeFontAndScope();
      boundDocs.delete(doc);
    };
  }

  // 1. Background / minimized zero-cost pause (releases renderer CPU/GPU during background compute)
  const syncVisibility = () => {
    if (doc.visibilityState === 'hidden') {
      doc.documentElement.dataset.opusPaused = 'true';
    } else {
      delete doc.documentElement.dataset.opusPaused;
    }
  };
  syncVisibility();
  doc.addEventListener?.('visibilitychange', syncVisibility);

  // 2. On-demand rAF-throttled M03 spotlight pointer listener (ZERO listeners when motion !== 'spotlight'!)
  let pointerBound = false;
  let pendingRaf = 0;
  let lastPointerEvent: PointerEvent | null = null;

  const flushSpotlight = () => {
    pendingRaf = 0;
    const event = lastPointerEvent;
    lastPointerEvent = null;
    if (!event || currentMotion !== 'spotlight') return;
    const raw = event.target instanceof Element ? event.target : null;
    const el = raw?.closest<HTMLElement>(SPOTLIGHT_SELECTOR);
    if (!el) return;
    const rect = el.getBoundingClientRect();
    el.style.setProperty('--opus-mx', `${Math.round(event.clientX - rect.left)}px`);
    el.style.setProperty('--opus-my', `${Math.round(event.clientY - rect.top)}px`);
  };

  const onPointerMove = (event: PointerEvent) => {
    lastPointerEvent = event;
    if (!pendingRaf) {
      pendingRaf = win.requestAnimationFrame(flushSpotlight);
    }
  };

  const syncSpotlightListener = () => {
    const shouldBind = currentMotion === 'spotlight';
    if (shouldBind && !pointerBound) {
      win.addEventListener('pointermove', onPointerMove, { passive: true });
      pointerBound = true;
    } else if (!shouldBind && pointerBound) {
      win.removeEventListener('pointermove', onPointerMove);
      pointerBound = false;
      if (pendingRaf) {
        win.cancelAnimationFrame(pendingRaf);
        pendingRaf = 0;
      }
      lastPointerEvent = null;
    }
  };
  docSpotlightSyncers.set(doc, syncSpotlightListener);
  applyToDocs(currentEdition, currentMotion, currentIntensity);

  const syncNativeTheme = () => {
    const theme = readInterfaceTheme();
    if (SKIN_TO_NATIVE_THEME[currentEdition] === theme) return;
    const mapped = NATIVE_THEME_TO_DEFAULT_SKIN[theme];
    if (mapped) setOpusVisualEdition(mapped);
  };
  const ownsSettings = typeof document !== 'undefined' && doc === document;
  const syncStoredOpus = (event: StorageEvent) => {
    if (event.storageArea && event.storageArea !== win.localStorage) return;
    switch (event.key) {
      case STORAGE_KEY: setOpusVisualEdition(resolveInitialEdition()); break;
      case MOTION_STORAGE_KEY: setOpusMotionPack(resolveInitialMotion()); break;
      case INTENSITY_STORAGE_KEY: setOpusMotionIntensity(resolveInitialIntensity()); break;
      case BORDER_WIDTH_STORAGE_KEY: setOpusBorderWidth(resolveInitialBorderWidth()); break;
      case FIBER_BEAM_STORAGE_KEY: setOpusFiberBeamEnabled(resolveInitialFiberBeam()); break;
      case FONT_STORAGE_KEY:
      case CARD_SCOPE_STORAGE_KEY:
      case DISCLOSURE_STORAGE_KEY:
      case TILE_STORAGE_KEY:
      case TAB_CAP_STORAGE_KEY:
        syncOpusFontAndScopeFromStorage(event.key);
        break;
    }
  };
  const unsubscribeNativeTheme = ownsSettings ? subscribeInterfaceTheme(syncNativeTheme, doc) : undefined;
  if (ownsSettings) {
    let hasStoredEdition = false;
    let hasStoredNative = false;
    try {
      hasStoredEdition = Boolean(win.localStorage?.getItem?.(STORAGE_KEY));
      hasStoredNative = Boolean(win.localStorage?.getItem?.(INTERFACE_THEME_KEY));
    } catch {}
    if (!hasStoredEdition && hasStoredNative) {
      syncNativeTheme();
    } else if (doc.documentElement) {
      doc.documentElement.dataset.interfaceTheme = SKIN_TO_NATIVE_THEME[currentEdition];
    }
    win.addEventListener('storage', syncStoredOpus);
  }

  const dispose = () => {
    unsubscribeNativeTheme?.();
    if (ownsSettings) win.removeEventListener('storage', syncStoredOpus);
    doc.removeEventListener?.('visibilitychange', syncVisibility);
    win.removeEventListener('beforeunload', dispose);
    win.removeEventListener('pagehide', dispose);
    if (pointerBound) {
      win.removeEventListener('pointermove', onPointerMove);
      pointerBound = false;
    }
    if (pendingRaf) {
      win.cancelAnimationFrame(pendingRaf);
      pendingRaf = 0;
    }
    lastPointerEvent = null;
    delete doc.documentElement.dataset.opusPaused;
    delete doc.documentElement.dataset.opusComputeBusy;
    disposeFontAndScope();
    docSpotlightSyncers.delete(doc);
    boundDocs.delete(doc);
    docDisposers.delete(doc);
  };
  docDisposers.set(doc, dispose);
  win.addEventListener('beforeunload', dispose, { once: true });
  win.addEventListener('pagehide', dispose, { once: true });
  return dispose;
}

/* --------------------------------------------------------------------------
 * Docked Input Preview Registration (drives WorkspaceShell rightPaneVisible)
 * -------------------------------------------------------------------------- */
let dockedPreviewCount = 0;
const dockListeners = new Set<() => void>();

export function registerDockedInputPreview(): () => void {
  dockedPreviewCount += 1;
  dockListeners.forEach((fn) => fn());
  let released = false;
  return () => {
    if (released) return;
    released = true;
    dockedPreviewCount = Math.max(0, dockedPreviewCount - 1);
    dockListeners.forEach((fn) => fn());
  };
}

export function useDockedInputPreviewCount(): number {
  return useSyncExternalStore(
    (listener) => {
      dockListeners.add(listener);
      return () => dockListeners.delete(listener);
    },
    () => dockedPreviewCount,
    () => 0,
  );
}

/* --------------------------------------------------------------------------
 * O(1) Compute-Busy Signal (replaces expensive root body:has(...) CSS scan!)
 * -------------------------------------------------------------------------- */
let computeBusyCount = 0;

function syncComputeBusyDocs() {
  const busy = computeBusyCount > 0;
  boundDocs.forEach((doc) => {
    if (busy) {
      doc.documentElement.dataset.opusComputeBusy = 'true';
    } else {
      delete doc.documentElement.dataset.opusComputeBusy;
    }
  });
}

export function acquireOpusComputeBusy(): () => void {
  const wasBusy = computeBusyCount > 0;
  computeBusyCount += 1;
  if (!wasBusy) syncComputeBusyDocs();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    computeBusyCount = Math.max(0, computeBusyCount - 1);
    if (computeBusyCount === 0) syncComputeBusyDocs();
  };
}

export function useOpusComputeBusy(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    return acquireOpusComputeBusy();
  }, [active]);
}
