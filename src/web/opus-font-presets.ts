import { useSyncExternalStore } from 'react';

export type OpusFontPresetId =
  | 'system-clean'
  | 'editorial-serif'
  | 'humanist-kai'
  | 'mono-precision';

export type OpusFontCategory = 'precision' | 'humanist' | 'editorial' | 'engineering';

export interface OpusFontPresetMeta {
  id: OpusFontPresetId;
  short: string;
  category: OpusFontCategory;
  categoryLabel: string;
  pairing: string;
  note: string;
  uiFamily: string;
  headingFamily: string;
  monoFamily: string;
  letterSpacing?: string;
}

/**
 * 100% offline curated system font pairings — zero Google Fonts / CDN network calls
 * and zero unlicensed bundled font assets.
 */
export const OPUS_FONT_PRESETS: ReadonlyArray<OpusFontPresetMeta> = [
  {
    id: 'system-clean',
    short: '清透无衬线',
    category: 'precision',
    categoryLabel: '现代精密',
    pairing: 'Segoe UI Variable / PingFang SC / 思源黑体 + Cascadia Mono',
    note: '零下载离线科研无衬线搭配，字距匀净，表单与长文久看不累（默认推荐）',
    uiFamily: '"Segoe UI Variable Text", "PingFang SC", "HarmonyOS Sans SC", "Source Han Sans SC", "Noto Sans SC", "Microsoft YaHei UI", system-ui, sans-serif',
    headingFamily: '"Segoe UI Variable Display", "PingFang SC", "HarmonyOS Sans SC", "Source Han Sans SC", "Microsoft YaHei UI", sans-serif',
    monoFamily: '"Cascadia Mono", "Consolas", "SFMono-Regular", "PingFang SC", "Microsoft YaHei UI", ui-monospace, monospace',
    letterSpacing: '0.004em',
  },
  {
    id: 'editorial-serif',
    short: '学术衬线',
    category: 'editorial',
    categoryLabel: '学术期刊',
    pairing: 'Georgia / 华文中宋标题 + 无衬线正文 + Cascadia Mono',
    note: '卡片主标题带期刊衬线韵味，参数表单保持清晰无衬线易读',
    uiFamily: '"Segoe UI Variable Text", "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif',
    headingFamily: '"Georgia", "Source Han Serif SC", "Noto Serif SC", "STZhongsong", "Microsoft YaHei UI", serif',
    monoFamily: '"Cascadia Mono", "Consolas", "PingFang SC", "Microsoft YaHei UI", ui-monospace, monospace',
    letterSpacing: '0.002em',
  },
  {
    id: 'humanist-kai',
    short: '温润书卷',
    category: 'humanist',
    categoryLabel: '人文阅读',
    pairing: '本机楷体 / 文楷 + 现代无衬线数字 + Cascadia Mono',
    note: '优先启用本机已装文楷或系统楷体，柔和如手书实验记录本',
    uiFamily: '"Segoe UI Variable Text", "LXGW WenKai", "Kaiti", "STKaiti", "KaiTi", "Microsoft YaHei UI", sans-serif',
    headingFamily: '"Segoe UI Variable Display", "LXGW WenKai", "Kaiti", "STKaiti", "KaiTi", "Microsoft YaHei UI", serif',
    monoFamily: '"Cascadia Mono", "Consolas", "PingFang SC", "Microsoft YaHei UI", ui-monospace, monospace',
    letterSpacing: '0.008em',
  },
  {
    id: 'mono-precision',
    short: '精密等宽',
    category: 'engineering',
    categoryLabel: '工程数理',
    pairing: 'Cascadia Mono / Consolas 全西文等宽 + 系统无衬线中文',
    note: '所有化学式、基组名、坐标与能量数值严格等宽对齐，适合重度核对数据',
    uiFamily: '"Cascadia Mono", "Consolas", "PingFang SC", "Microsoft YaHei UI", ui-monospace, monospace',
    headingFamily: '"Cascadia Mono", "Consolas", "Microsoft YaHei UI", sans-serif',
    monoFamily: '"Cascadia Mono", "Consolas", "PingFang SC", "Microsoft YaHei UI", ui-monospace, monospace',
    letterSpacing: '-0.01em',
  },
];

const LEGACY_FONT_MAP: Readonly<Record<string, OpusFontPresetId>> = {
  'inter-noto': 'system-clean',
  'geist-sarasa': 'system-clean',
  'ibm-plex': 'system-clean',
  'jakarta-sans': 'system-clean',
  'source-sans': 'system-clean',
  'outfit-modern': 'system-clean',
  'dm-drafting': 'system-clean',
  'system-soft': 'system-clean',
  'atkinson-lab': 'system-clean',
  'nunito-soft': 'humanist-kai',
  'lxgw-wenkai': 'humanist-kai',
  'noto-serif': 'editorial-serif',
  'fraunces-editorial': 'editorial-serif',
  'crimson-fangsong': 'editorial-serif',
  'space-grotesk': 'mono-precision',
  'jetbrains-all': 'mono-precision',
};

export type OpusComputeCardScope = 'item' | 'both' | 'outer';

export interface OpusComputeCardScopeMeta {
  id: OpusComputeCardScope;
  short: string;
  label: string;
  note: string;
}

export const OPUS_COMPUTE_CARD_SCOPES: ReadonlyArray<OpusComputeCardScopeMeta> = [
  {
    id: 'item',
    short: '子卡接力',
    label: '子卡接力（默认）',
    note: '串行计算时：正在跑的子卡圆角流光+微亮底，算完变静稳翠绿，待算呈排队等待态',
  },
];

export type OpusDisclosurePresetId = 'accent-drawer' | 'chevron';
export type OpusTilePresetId = 'compact-pill' | 'adaptive';
export type OpusTabCapPresetId = 'inline-cap' | 'soft-capsule';

export interface OpusStylePresetMeta<T extends string> {
  id: T;
  short: string;
  note: string;
}

/** Winning flagship defaults locked for production consistency. */
export const OPUS_DISCLOSURE_PRESETS: ReadonlyArray<OpusStylePresetMeta<OpusDisclosurePresetId>> = [
  { id: 'accent-drawer', short: '侧标柔光抽屉', note: '二级子卡左侧主题色细标 + 整行悬停微动效标题；内部嵌套抽屉自动回落轻折角' },
];

export const OPUS_TILE_PRESETS: ReadonlyArray<OpusStylePresetMeta<OpusTilePresetId>> = [
  { id: 'compact-pill', short: '紧凑双列胶囊', note: '横向图标 + 标题胶囊，选中态带统一边界动效，节省空间留给参数区' },
];

export const OPUS_TAB_CAP_PRESETS: ReadonlyArray<OpusStylePresetMeta<OpusTabCapPresetId>> = [
  { id: 'inline-cap', short: '单行连帽标签组', note: '恒定单行 38px 零位移标签组' },
];

export const FONT_STORAGE_KEY = 'es.opus-font-preset';
export const CARD_SCOPE_STORAGE_KEY = 'es.opus-compute-card-scope';
export const DISCLOSURE_STORAGE_KEY = 'es.opus-disclosure-preset';
export const TILE_STORAGE_KEY = 'es.opus-tile-preset';
export const TAB_CAP_STORAGE_KEY = 'es.opus-tab-cap-preset';

const VALID_FONTS = new Set<OpusFontPresetId>(OPUS_FONT_PRESETS.map((f) => f.id));

function normalizeFontPreset(raw: string | null | undefined): OpusFontPresetId | null {
  if (!raw) return null;
  if (VALID_FONTS.has(raw as OpusFontPresetId)) return raw as OpusFontPresetId;
  return LEGACY_FONT_MAP[raw] ?? null;
}

function resolveInitialFontPreset(): OpusFontPresetId {
  try {
    const param = normalizeFontPreset(new URLSearchParams(window.location.search).get('fontPreset'));
    if (param) return param;
  } catch {}
  try {
    const stored = normalizeFontPreset(window.localStorage.getItem(FONT_STORAGE_KEY));
    if (stored) return stored;
  } catch {}
  return 'system-clean';
}

let currentFontPreset: OpusFontPresetId = typeof window !== 'undefined' ? resolveInitialFontPreset() : 'system-clean';
let currentCardScope: OpusComputeCardScope = 'item';
let currentDisclosure: OpusDisclosurePresetId = 'accent-drawer';
let currentTilePreset: OpusTilePresetId = 'compact-pill';
let currentTabCapPreset: OpusTabCapPresetId = 'inline-cap';

const fontListeners = new Set<() => void>();
const scopeListeners = new Set<() => void>();
const disclosureListeners = new Set<() => void>();
const tileListeners = new Set<() => void>();
const tabCapListeners = new Set<() => void>();
const boundFontDocs = new Set<Document>();

export function applyFontAndScopeToDoc(doc: Document) {
  const preset = OPUS_FONT_PRESETS.find((item) => item.id === currentFontPreset) ?? OPUS_FONT_PRESETS[0];
  const root = doc.documentElement;
  if (root.dataset) {
    root.dataset.opusFont = preset.id;
    root.dataset.opusCardScope = currentCardScope;
    root.dataset.opusDisclosure = currentDisclosure;
    root.dataset.opusTiles = currentTilePreset;
    root.dataset.opusTabCap = currentTabCapPreset;
  }
  if (root.style && typeof root.style.setProperty === 'function') {
    root.style.setProperty('--ui-font-family', preset.uiFamily);
    root.style.setProperty('--opus-heading-font', preset.headingFamily);
    root.style.setProperty('--opus-mono-font', preset.monoFamily);
    root.style.setProperty('--opus-code-font', preset.monoFamily);
    root.style.setProperty('--opus-letter-spacing', preset.letterSpacing ?? '0em');
  }
}

function broadcastDocs() {
  boundFontDocs.forEach((doc) => applyFontAndScopeToDoc(doc));
}

export function bindOpusFontAndScopeDoc(doc: Document): () => void {
  boundFontDocs.add(doc);
  applyFontAndScopeToDoc(doc);
  return () => {
    boundFontDocs.delete(doc);
  };
}

export function syncOpusFontAndScopeFromStorage(key: string | null) {
  if (key === FONT_STORAGE_KEY) {
    const next = resolveInitialFontPreset();
    if (next !== currentFontPreset) {
      currentFontPreset = next;
      broadcastDocs();
      fontListeners.forEach((fn) => fn());
    }
  }
}

export function getOpusFontPreset(): OpusFontPresetId {
  return currentFontPreset;
}

export function setOpusFontPreset(next: OpusFontPresetId | string) {
  const normalized = normalizeFontPreset(next);
  if (!normalized) return;
  currentFontPreset = normalized;
  try {
    window.localStorage.setItem(FONT_STORAGE_KEY, normalized);
  } catch {}
  broadcastDocs();
  fontListeners.forEach((fn) => fn());
}

export function useOpusFontPreset(): OpusFontPresetId {
  return useSyncExternalStore(
    (cb) => {
      fontListeners.add(cb);
      return () => fontListeners.delete(cb);
    },
    getOpusFontPreset,
    getOpusFontPreset,
  );
}

export function getOpusComputeCardScope(): OpusComputeCardScope {
  return currentCardScope;
}

export function setOpusComputeCardScope(next: OpusComputeCardScope) {
  if (!['item', 'both', 'outer'].includes(next)) return;
  currentCardScope = next;
  broadcastDocs();
  scopeListeners.forEach((fn) => fn());
}

export function useOpusComputeCardScope(): OpusComputeCardScope {
  return useSyncExternalStore(
    (cb) => {
      scopeListeners.add(cb);
      return () => scopeListeners.delete(cb);
    },
    getOpusComputeCardScope,
    getOpusComputeCardScope,
  );
}

export function getOpusDisclosurePreset(): OpusDisclosurePresetId {
  return currentDisclosure;
}

export function setOpusDisclosurePreset(next: OpusDisclosurePresetId) {
  if (next !== 'accent-drawer' && next !== 'chevron') return;
  currentDisclosure = next;
  broadcastDocs();
  disclosureListeners.forEach((fn) => fn());
}

export function useOpusDisclosurePreset(): OpusDisclosurePresetId {
  return useSyncExternalStore(
    (cb) => {
      disclosureListeners.add(cb);
      return () => disclosureListeners.delete(cb);
    },
    getOpusDisclosurePreset,
    getOpusDisclosurePreset,
  );
}

export function getOpusTilePreset(): OpusTilePresetId {
  return currentTilePreset;
}

export function setOpusTilePreset(next: OpusTilePresetId) {
  if (next !== 'compact-pill' && next !== 'adaptive') return;
  currentTilePreset = next;
  broadcastDocs();
  tileListeners.forEach((fn) => fn());
}

export function useOpusTilePreset(): OpusTilePresetId {
  return useSyncExternalStore(
    (cb) => {
      tileListeners.add(cb);
      return () => tileListeners.delete(cb);
    },
    getOpusTilePreset,
    getOpusTilePreset,
  );
}

export function getOpusTabCapPreset(): OpusTabCapPresetId {
  return currentTabCapPreset;
}

export function setOpusTabCapPreset(next: OpusTabCapPresetId) {
  if (next !== 'inline-cap' && next !== 'soft-capsule') return;
  currentTabCapPreset = next;
  broadcastDocs();
  tabCapListeners.forEach((fn) => fn());
}

export function useOpusTabCapPreset(): OpusTabCapPresetId {
  return useSyncExternalStore(
    (cb) => {
      tabCapListeners.add(cb);
      return () => tabCapListeners.delete(cb);
    },
    getOpusTabCapPreset,
    getOpusTabCapPreset,
  );
}
