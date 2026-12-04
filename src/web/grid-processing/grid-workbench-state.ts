import type { Vector3 } from '../../core/types';
import type { SurfaceLengthUnit } from '../../results/surface-contracts';
import {
  getAnalysisProjectEntryRevision, getAnalysisProjectGeneration, loadAnalysisProjectSnapshot, readAnalysisProjectSnapshot,
  retainAnalysisProjectSnapshot, subscribeAnalysisProjectEntry,
} from '../../projects/analysis-state';
import { listProjectCubeFieldEntries, listProjectCubeFields, setProjectCubeFieldReferences, type ProjectCubeFieldEntry } from '../../projects/cube-field-registry';
import { bindGridGenerationFile } from './grid-generation-files';
import { gridGenerationDraftKey, gridGenerationDraftMaterialOwner } from './grid-generation-draft';
import { forgetGridCameraFocus, requestGridCameraFocus } from './grid-camera-focus';
import { permanentlyRemoveProjectCubeMaterials, readProjectCubeMaterial, setProjectCubeMaterialReferences } from '../../projects/cube-material-registry';
import { defaultGridRigidSettings, stripLegacyGridRigidSnap, validGridRigidSettings, type GridRigidSettings } from './grid-rigid-settings';
import { applySurfaceAppearancePreset, surfaceAppearanceFamily, surfaceAppearancePreset, type SurfaceAppearancePresetId } from '../../results/surface-appearance-presets';
import {canonicalHeatmapPalette,heatmapPalettePresets,type SavedPlotHeatmapPalette} from '../../results/scientific-plot-editing';
import type { MeshFinishSettings } from '../../results/mesh-appearance';
import { normalizeAnalysisColorbarLayout, type AnalysisColorbarLayout } from '../results/analysis-colorbar-layout';
import { gridPlaneFrame, type GridPlane } from '../../results/grid-processing/sampling';
import { builderVector } from '../../core/builder-geometry';
import { gridLineFromDirection, gridPlaneRanges } from '../../results/grid-processing/sampling-geometry';
import { convertGridPosition, gridCorners, type CubeGridPeriodicity, type CubeGridRegistration } from '../../results/grid-processing/grid-geometry';
import { defaultGridRegion, validGridBasin, validGridCumulative, validGridRegion, validGridTopology,
  type GridBasinSettings, type GridCumulativeSettings, type GridRegionSettings, type GridTopologySettings } from './grid-analysis-configuration';

export const gridCardNames = {
  generate: '生成 CUB', math: 'CUB 运算', slice: '2D 平面切片', line: '1D 直线剖面',
  average: '晶胞平均与积分', projection: '2D 厚度投影', surface: '单场等值面',
  mapped: '双场着色', rigid: 'CUB 几何变换', region: '区域统计与积分', basin: '盆区与积分', topology: '临界点与键径',
} as const;
export type GridCardKind = keyof typeof gridCardNames;
export const defaultGridArithmeticName = '格点运算结果';
export function gridArithmeticName(card: Pick<GridWorkbenchCard, 'formula' | 'resultName'>): string {
  return card.resultName.trim() || card.formula.trim().replace(/\s+/g, ' ') || defaultGridArithmeticName;
}
export const isRetiredGridKind = (kind: GridCardKind) => kind === 'region' || kind === 'basin' || kind === 'topology';
export const gridWorkbenchKinds = (Object.keys(gridCardNames) as GridCardKind[]).filter(kind => !isRetiredGridKind(kind));
export type GridScope = 'valid' | 'zero';
export const gridColorScales = ['auto', ...heatmapPalettePresets.map(preset=>preset.id)] as const;
export type GridColorScale = 'auto' | SavedPlotHeatmapPalette;
export type GridLine = [Vector3, Vector3];
export type GridPlaneMode = 'XY' | 'XZ' | 'YZ' | 'three' | 'fit' | 'direction' | 'manual' | 'bond-normal' | 'bond-axis';
export type GridLineMode = 'manual' | 'two' | 'fit' | 'bond' | 'direction' | 'plane-normal';
export type GridPointMode = 'atom' | 'xyz';
export type GridDirectionKind = 'X' | 'Y' | 'Z' | 'vector' | 'atoms' | 'plane-fit' | 'long' | 'middle' | 'short';
export type GridSamplingRange = [number,number];
export interface GridDefinitionSource {
  materialId?:string;
  documentId?:string;
  sourceRevision:string;
  frameIndex?:number|null;
  atoms?:readonly string[];
}
export type GridPlaneDefinition = {
  id: string; name: string; value: GridPlane; mode: GridPlaneMode; atoms: string;
  bondId?: string; anchor?: Vector3; atomSource?:GridDefinitionSource; bondSource?:GridDefinitionSource;
  pointMode?:GridPointMode; directionKind?:GridDirectionKind;
  direction?:Vector3;
  directionAtoms?:string; directionSource?:GridDefinitionSource; directionFlip?:boolean;
};
export type GridLineDefinition = {
  id: string; name: string; value: GridLine; mode: GridLineMode; atoms: string; pitch: number;
  bondId?: string; anchor?: Vector3; atomSource?:GridDefinitionSource; bondSource?:GridDefinitionSource; direction?: Vector3; from?: number; to?: number; planeId?: string; followPlane?: boolean; coordinateUnit?: SurfaceLengthUnit;
  /** Values and physical coordinates are stored in Å. */
  range?: GridSamplingRange;
  coordinates?:GridLine;
  pointMode?:GridPointMode; directionKind?:GridDirectionKind;
  coordinateMode?:GridPointMode;
  directionAtoms?:string; directionSource?:GridDefinitionSource; directionFlip?:boolean;
  planeTranslation?:Vector3;
};
export type GridSnapMode = 'off' | 'atom' | 'bond' | 'both';

export interface GridWorkbenchResultReference {
  id: string;
  kind: 'field' | 'sample' | 'view' | 'quantitative';
  cardRevision: number;
  fieldId?: string;
  fieldIds?: string[];
  materialId?: string;
  display?: GridWorkbenchDisplay;
}
export type GridFieldPlacement = CubeGridRegistration & { targetEntryId?: string };
export interface GridWorkbenchDisplay {
  fieldId: string;
  mappingId?: string;
  isovalue: number;
  mode: 'positive' | 'negative' | 'both';
  opacity: number;
  color: string;
  negativeColor: string;
  appearancePreset?: SurfaceAppearancePresetId | 'custom';
  finish?: MeshFinishSettings;
  mappingColors?: readonly string[];
  colorbarLayout?: AnalysisColorbarLayout;
  mappingRange?: [number,number];
  reverse: boolean;
  zeroCentered: boolean;
  registrations: Record<string, GridFieldPlacement>;
  periodicity?: CubeGridPeriodicity;
}
export interface GridWorkbenchCard {
  id: string;
  kind: GridCardKind;
  revision: number;
  open: boolean;
  fieldId?: string;
  mappingId?: string;
  formula: string;
  formulaFields: Record<string, string>;
  resolution: 'fine' | 'coarse';
  referenceGridId?: string;
  resultName: string;
  planeId?: string;
  lineId?: string;
  thickness: [number, number];
  axis: 0 | 1 | 2;
  fraction: number;
  lineFraction?:number;
  layerPointCleared?:boolean;
  measure: 'mean' | 'integral';
  coordinate: 'distance' | 'fraction';
  averageUnit?:SurfaceLengthUnit;
  snapMode?:GridSnapMode;
  snapTargets?:Exclude<GridSnapMode,'off'>;
  outside: GridScope;
  isovalue: number;
  mode: 'positive' | 'negative' | 'both';
  color: string;
  negativeColor: string;
  appearancePreset?: SurfaceAppearancePresetId | 'custom';
  finish?: MeshFinishSettings;
  mappingColors?: readonly string[];
  colorbarLayout?: AnalysisColorbarLayout;
  opacity: number;
  mappingRange?: [number, number];
  reverse: boolean;
  zeroCentered: boolean;
  colorScale: GridColorScale;
  wrapped: boolean;
  periodicity?: CubeGridPeriodicity;
  sameFrame: boolean;
  registrations: Record<string, GridFieldPlacement>;
  region?: GridRegionSettings;
  cumulative?: GridCumulativeSettings | null;
  basin?: GridBasinSettings;
  topology?: GridTopologySettings;
  rigid?: GridRigidSettings;
  topologyOverlayId?: string | null;
  surfaceMarkerScope?: 'global' | 'local' | 'all' | 'none';
  result?: GridWorkbenchResultReference;
}
export interface GridWorkbenchState {
  schema: 1;
  cards: GridWorkbenchCard[];
  planes: GridPlaneDefinition[];
  lines: GridLineDefinition[];
  visibleFieldIds: string[];
  visibleMaterialIds: string[];
  visibleCardIds?: string[];
  selectedMaterialId?: string;
  recycledCards: {card: GridWorkbenchCard; recycledAt: number}[];
  retiredCloudCards?: RetiredGridCloudCard[];
  snapMode: GridSnapMode;
  selectedId: string | null;
}
type GridCloudCard = Omit<GridWorkbenchCard, 'kind'> & { kind: 'cloud' };
type RetiredGridCloudCard = { card: GridCloudCard; recycledAt?: number };
type StoredGridWorkbenchState = Omit<GridWorkbenchState, 'cards' | 'recycledCards'> & {
  cards: (GridWorkbenchCard | GridCloudCard)[];
  recycledCards: { card: GridWorkbenchCard | GridCloudCard; recycledAt: number }[];
};

export class GridCardRetiredError extends Error {
  constructor() { super('密度点云卡已退役。来源 CUB 仍可用于等值面。'); }
}

export function assertGridKindExecutable(kind: GridCardKind) {
  if (isRetiredGridKind(kind)) throw new Error(gridCardNames[kind] + '已退出当前计算入口。已有结果仍可查看和导出。');
}
export type GridWorkbenchCardPatch = Partial<Omit<GridWorkbenchCard, 'id' | 'kind' | 'revision' | 'result' | 'formulaFields'>> & {
  plane?: GridPlane;
  line?: GridLine;
  pitch?: number;
  lineRange?:GridSamplingRange;
  lineCoordinateUnit?:SurfaceLengthUnit;
};

const stateKey = 'grid-workbench:state:v1';
const owner = (id: string) => 'grid-task:' + id;
export const gridResultKey = (id: string) => 'grid-workbench-result:' + JSON.stringify([id]);
export const emptyGridWorkbenchState: GridWorkbenchState = {
  schema: 1, cards: [], planes: [], lines: [], visibleFieldIds: [], visibleMaterialIds: [], recycledCards: [], snapMode: 'off', selectedId: null,
};
let queue: Promise<unknown> = Promise.resolve();
let liveState: { generation: number; retained: StoredGridWorkbenchState; state: GridWorkbenchState } | undefined;
export const getGridWorkbenchRevision = () => getAnalysisProjectEntryRevision(stateKey);
export const subscribeGridWorkbenchState = (listener: () => void) => subscribeAnalysisProjectEntry(stateKey, listener);

function rememberState(state: GridWorkbenchState, generation = getAnalysisProjectGeneration()) {
  const retained = readAnalysisProjectSnapshot<StoredGridWorkbenchState>(stateKey);
  if (retained && generation === getAnalysisProjectGeneration()) liveState = { generation, retained, state };
}

function persistState(state: GridWorkbenchState) {
  retainAnalysisProjectSnapshot(stateKey, state);
  rememberState(state);
}

async function persistReferences(generation: number, id: string, ids: readonly string[], state: GridWorkbenchState,
  updates: readonly [string, unknown][] = [], removals: readonly string[] = [], signal?: AbortSignal,
) {
  await setProjectCubeFieldReferences(owner(id), ids, () => {
    signal?.throwIfAborted();
    return [[stateKey, state], ...updates];
  }, removals);
  assertGridProject(generation);
  rememberState(state, generation);
}

async function persistTopologyMaterial(generation: number, id: string, state: GridWorkbenchState,
  updates: readonly [string,unknown][] = [], removals: readonly string[] = [], signal?: AbortSignal) {
  const card = state.cards.find(row=>row.id===id);
  const ids = [...new Set([card?.topology?.materialId,card?.result?.materialId].filter((value):value is string=>!!value))];
  for (const materialId of ids) {
    const material = await readProjectCubeMaterial(materialId);
    assertGridProject(generation);
    if (material?.kind !== 'wavefunction') throw new Error('请从当前材料库选择有效的波函数材料。');
  }
  signal?.throwIfAborted();
  await setProjectCubeMaterialReferences(owner(id), ids, [[stateKey,state],...updates], removals);
  assertGridProject(generation);
  rememberState(state,generation);
}

export const gridProjectGeneration = getAnalysisProjectGeneration;
export function assertGridProject(generation: number): void {
  if (getAnalysisProjectGeneration() !== generation) throw new Error('项目已切换，请在当前项目重新操作。');
}
export function readResidentGridWorkbenchState(generation = getAnalysisProjectGeneration()): GridWorkbenchState | undefined {
  if (generation !== getAnalysisProjectGeneration()) return undefined;
  const stored = readAnalysisProjectSnapshot<StoredGridWorkbenchState>(stateKey);
  if (!stored) return undefined;
  try {
    return normalizeGridWorkbenchState(stored, generation);
  } catch {
    // The asynchronous restore path reports invalid retained project data.
    return undefined;
  }
}

export async function getGridWorkbenchState(generation = getAnalysisProjectGeneration()): Promise<GridWorkbenchState> {
  const state = await loadAnalysisProjectSnapshot<StoredGridWorkbenchState>(stateKey);
  assertGridProject(generation);
  if (!state) { liveState = undefined; return emptyGridWorkbenchState; }
  return normalizeGridWorkbenchState(state, generation);
}

function normalizeGridWorkbenchState(state: StoredGridWorkbenchState, generation: number): GridWorkbenchState {
  if (liveState?.generation === generation && liveState.retained === state) return liveState.state;
  if (state.schema !== 1 || !Array.isArray(state.cards) || !Array.isArray(state.planes) || !Array.isArray(state.lines) || !Array.isArray(state.visibleFieldIds)) {
    throw new Error('格点卡片状态无法读取。');
  }
  const restored = migrateGridSamplingState(withoutGridCloudCards({
    ...state, visibleMaterialIds: state.visibleMaterialIds ?? state.visibleFieldIds,
    recycledCards: state.recycledCards ?? [], snapMode: state.snapMode ?? 'off',
  }));
  liveState = { generation, retained: state, state: restored };
  return restored;
}

/** Older results remain part of the project archive with their original field leases. */
function withoutGridCloudCards(stored: StoredGridWorkbenchState): GridWorkbenchState {
  const retired = [...stored.retiredCloudCards ?? []];
  const cards: GridWorkbenchCard[] = [];
  const recycledCards: GridWorkbenchState['recycledCards'] = [];
  for (const card of stored.cards) {
    if (card.kind === 'cloud') retired.push({ card });
    else cards.push(card);
  }
  for (const { card, recycledAt } of stored.recycledCards) {
    if (card.kind === 'cloud') retired.push({ card, recycledAt });
    else recycledCards.push({ card, recycledAt });
  }
  const selectedId = retired.some(({ card }) => card.id === stored.selectedId) ? cards[0]?.id ?? null : stored.selectedId;
  return { ...stored, cards, selectedId, recycledCards, ...(retired.length > 0 && { retiredCloudCards: retired }) };
}

function assertGridCardActive(state: GridWorkbenchState, id: string) {
  if (state.retiredCloudCards?.some(({ card }) => card.id === id)) throw new GridCardRetiredError();
}

function withState<T>(work: (state: GridWorkbenchState, generation: number) => Promise<T> | T): Promise<T> {
  const generation = getAnalysisProjectGeneration();
  const next = queue.then(async () => work(await getGridWorkbenchState(generation), generation));
  queue = next.then(() => undefined, () => undefined);
  return next;
}

const {add,sub,scale} = builderVector;
export function gridLineRange(row:Pick<GridLineDefinition,'range'|'value'>):GridSamplingRange {
  return row.range ?? [0,Math.hypot(...sub(row.value[1],row.value[0]))];
}
export function resizeGridLine(row:GridLineDefinition,range:GridSamplingRange):GridLine {
  const direction = sub(row.value[1],row.value[0]);
  const previous = gridLineRange(row);
  const start = row.value[0];
  return gridLineFromDirection(start,direction,range[0]-previous[0],range[1]-previous[0]);
}

const planeKind = (card: GridWorkbenchCard) => card.kind === 'slice' || card.kind === 'projection';
function normalizeGridLineSnap(card:GridWorkbenchCard):GridWorkbenchCard {
  if (card.kind !== 'line') return card;
  const snapMode = card.snapMode === 'bond' || card.snapMode === 'both' ? 'atom' : card.snapMode;
  if (snapMode === card.snapMode && card.snapTargets === undefined) return card;
  return {...card,snapMode,snapTargets:undefined};
}

function migrateGridSamplingState(state:GridWorkbenchState):GridWorkbenchState {
  const ownedPlanes = new Set<string>();
  const planes = [...state.planes];
  const migrateCard = (card:GridWorkbenchCard) => {
    let next = card;
    if ((planeKind(card) || card.kind === 'line') && card.snapMode === undefined) {
      const legacy = state.snapMode;
      const snapMode = card.kind === 'line' ? legacy : legacy === 'both' ? 'atom' : legacy === 'bond' ? 'off' : legacy;
      next = {...card,snapMode};
    }
    if (planeKind(card) && card.planeId) {
      if (ownedPlanes.has(card.planeId)) {
        const original = state.planes.find(row=>row.id===card.planeId);
        if (original) {
          const id = card.planeId + ':' + card.id;
          planes.push({...original,id,value:structuredClone(original.value)});
          next = {...next,planeId:id};
        }
      } else ownedPlanes.add(card.planeId);
    }
    if (card.kind==='rigid' && card.rigid) {
      const rigid=stripLegacyGridRigidSnap(card.rigid);
      if (rigid!==card.rigid) next={...next,rigid};
    }
    return normalizeGridLineSnap(next);
  };
  const cards = state.cards.map(migrateCard);
  const recycledCards = state.recycledCards.map(item=>({...item,card:migrateCard(item.card)}));
  const lines = state.lines.map(line=>{
    if (line.mode === 'direction' && line.pointMode === undefined) return {...line,pointMode:'xyz' as const};
    if (line.mode === 'manual' && line.coordinateMode === undefined) return {...line,coordinateMode:'xyz' as const};
    return line;
  });
  return {...state,cards,planes,lines,recycledCards};
}

function bounds(entry?: ProjectCubeFieldEntry): { center: Vector3; extent: Vector3; pitch: number } {
  if (!entry) return { center: [0, 0, 0], extent: [1, 1, 1], pitch: .1 };
  const points = gridCorners(entry.grid).map(point => convertGridPosition(point, entry.grid.coordinateUnit, 'angstrom'));
  const low = [0, 1, 2].map(i => Math.min(...points.map(p => p[i])));
  const high = [0, 1, 2].map(i => Math.max(...points.map(p => p[i])));
  const pitch = Math.min(...entry.grid.axes.map(v => Math.hypot(...convertGridPosition(v, entry.grid.coordinateUnit, 'angstrom'))));
  return { center: low.map((v, i) => (v + high[i]) / 2) as Vector3, extent: low.map((v, i) => Math.max(pitch, high[i] - v)) as Vector3, pitch };
}
function newPlane(state: GridWorkbenchState, entry?: ProjectCubeFieldEntry, value?: GridPlane): GridPlaneDefinition {
  const { center, extent, pitch } = bounds(entry);
  return { id: crypto.randomUUID(), name: '平面 ' + (state.planes.length + 1), value: value ?? {
    center, normal: [0, 0, 1], offset: 0, width: extent[0], height: extent[1], pitch,
  }, mode: 'XY', atoms: '' };
}
function newLine(state: GridWorkbenchState, entry?: ProjectCubeFieldEntry, value?: GridLine): GridLineDefinition {
  const { center: [x, y, z], extent: [width], pitch } = bounds(entry);
  return { id: crypto.randomUUID(), name: '直线 ' + (state.lines.length + 1),
    value: value ?? [[x - width / 2, y, z], [x + width / 2, y, z]], mode: 'manual', atoms: '', pitch,
    ...(value ? {} : {range:[-width/2,width/2],coordinateMode:'atom' as const}) };
}

export function gridWorkbenchCard(state: GridWorkbenchState, id: string, revision?: number): GridWorkbenchCard {
  assertGridCardActive(state, id);
  const card = state.cards.find(row => row.id === id);
  if (!card) throw new Error('该格点卡片已删除或不在此项目中。');
  if (revision !== undefined && card.revision !== revision) throw new Error('卡片参数已变化，请重新确认。');
  return card;
}
function registrationFieldIds(placements?: Record<string, GridFieldPlacement>) {
  return Object.entries(placements ?? {}).flatMap(([id, value]) => [id, value.targetEntryId]);
}
export function gridCardFieldIds(card: GridWorkbenchCard): string[] {
  const result = card.result;
  return [...new Set([card.fieldId, card.mappingId, card.referenceGridId, ...Object.values(card.formulaFields), ...registrationFieldIds(card.registrations), result?.fieldId,
    ...(result?.fieldIds ?? []), result?.display?.fieldId, result?.display?.mappingId,
    ...registrationFieldIds(result?.display?.registrations)].filter((id): id is string => !!id))];
}
export const defaultGridMappingAppearance = surfaceAppearancePreset('gallery-esp')!;
export const gridMappedAppearanceFamilies = ['esp', 'dual', 'orbital', 'iri', 'igmh', 'hirshfeld'] as const;
const allowedColors = /^#[a-f\d]{6}$/i;

function validMappingColors(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length === 3 && value.every(color => typeof color === 'string' && allowedColors.test(color));
}

export function gridMappedColors(value: Pick<GridWorkbenchDisplay, 'appearancePreset' | 'mappingColors'>): readonly string[] {
  if (validMappingColors(value.mappingColors)) return value.mappingColors;
  const preset = surfaceAppearancePreset(value.appearancePreset) ?? defaultGridMappingAppearance;
  return [preset.lowColor, preset.middleColor, preset.highColor];
}

function defaultCard(kind: GridCardKind, entry?: ProjectCubeFieldEntry): GridWorkbenchCard {
  const palette = surfaceAppearancePreset(kind === 'mapped' ? 'gallery-esp' : kind === 'surface' ? 'gallery-vesta-cyan-yellow' : 'gallery-orbital')!;
  const signed = /自旋密度|轨道振幅|spin density|orbital amplitude/i.test(entry?.functionLabel ?? '');
  return {
    id: crypto.randomUUID(), kind, revision: 1, open: true,
    fieldId: kind === 'math' || kind === 'generate' || kind === 'topology' ? undefined : entry?.id,
    ...(kind === 'region' ? {region:defaultGridRegion} : kind === 'basin' ? {basin:{}} : kind === 'topology' ? {topology:{}} : {}),
    formula: '', formulaFields: {}, resolution: 'fine', resultName: '',
    thickness: [-.5, .5], axis: 2, fraction: .5, measure: 'mean', coordinate: 'distance', outside: 'zero',
    ...(kind === 'line' || kind === 'slice' || kind === 'projection' ? {snapMode:'off' as const} : {}),
    isovalue: entry?.function === 'electron-density' ? .001 : .05, mode: signed && kind === 'surface' ? 'both' : 'positive',
    color: palette.positiveColor, negativeColor: palette.negativeColor, opacity: palette.opacity ?? .75,
    ...(kind === 'surface' || kind === 'mapped' ? { appearancePreset:palette.id, finish:palette.finish } : {}),
    reverse: false, zeroCentered: false, colorScale: 'auto', wrapped: false, sameFrame: false, registrations: {},
  };
}
const vector = (value: unknown): value is Vector3 => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
function verifyCard(card: GridWorkbenchCard, plane?: GridPlane, line?: GridLineDefinition) {
  if (card.rigid !== undefined && (card.kind !== 'rigid' || !validGridRigidSettings(card.rigid)))
    throw new Error('刚体变换的姿态或原子对应无效。');
  if (!Object.hasOwn(gridCardNames, card.kind) || !['fine', 'coarse'].includes(card.resolution)
    || ![0, 1, 2].includes(card.axis) || !['mean','integral'].includes(card.measure)
    || !['distance','fraction'].includes(card.coordinate) || !['valid','zero'].includes(card.outside)
    || !['positive','negative','both'].includes(card.mode) || (card.colorScale!=='auto' && !canonicalHeatmapPalette(card.colorScale))
    || typeof card.open !== 'boolean' || typeof card.formula !== 'string' || typeof card.resultName !== 'string'
    || typeof card.wrapped !== 'boolean' || typeof card.sameFrame !== 'boolean' || typeof card.reverse !== 'boolean' || typeof card.zeroCentered !== 'boolean'
    || !allowedColors.test(card.color) || !allowedColors.test(card.negativeColor)) throw new Error('格点卡片参数无效。');
  if (card.region !== undefined && (card.kind !== 'region' || !validGridRegion(card.region)))
    throw new Error('区域、阈值或分箱参数无效。');
  if (card.cumulative !== undefined && (card.kind !== 'average' || card.cumulative !== null && !validGridCumulative(card.cumulative)))
    throw new Error('累计积分的方向、范围或步长无效。');
  if (card.basin !== undefined && (card.kind !== 'basin' || !validGridBasin(card.basin)))
    throw new Error('盆区参数无效。');
  if (card.topology !== undefined && (card.kind !== 'topology' || !validGridTopology(card.topology)))
    throw new Error('临界点与键径的来源或参数无效。');
  if (!Number.isFinite(card.isovalue) || card.isovalue < 0 || !Number.isFinite(card.opacity) || card.opacity < 0 || card.opacity > 1
    || !Number.isFinite(card.fraction) || card.fraction < 0 || card.fraction > 1
    || card.lineFraction !== undefined && (!Number.isFinite(card.lineFraction) || card.lineFraction<0 || card.lineFraction>1)) {
    throw new Error('等值、透明度或分数坐标超出有效范围。');
  }
  if (!Array.isArray(card.thickness) || card.thickness.length !== 2 || !card.thickness.every(Number.isFinite)
    || card.thickness[0] >= card.thickness[1]) throw new Error('厚度投影终点须大于起点。');
  if (card.averageUnit !== undefined && !['angstrom','bohr'].includes(card.averageUnit)
    || card.snapMode !== undefined && !['off','atom','bond','both'].includes(card.snapMode)
    || card.snapTargets !== undefined && !['atom','bond','both'].includes(card.snapTargets)) throw new Error('取样单位或磁吸设置无效。');
  if (planeKind(card) && (card.snapMode === 'bond' || card.snapMode === 'both' || card.snapTargets && card.snapTargets !== 'atom')) {
    throw new Error('平面和投影仅支持吸附到原子。');
  }
  if (card.mappingRange && (!Array.isArray(card.mappingRange) || card.mappingRange.length !== 2 || !card.mappingRange.every(Number.isFinite) || card.mappingRange[0] >= card.mappingRange[1])) {
    throw new Error('色尺上限须大于下限。');
  }
  if (plane && (!vector(plane.center) || !vector(plane.normal) || !Math.hypot(...plane.normal)
    || ![plane.offset, plane.width, plane.height, plane.pitch].every(Number.isFinite) || Math.min(plane.width, plane.height, plane.pitch) <= 0)) {
    throw new Error('平面坐标、法向或采样范围无效。');
  }
  if (plane) {
    gridPlaneFrame(plane);
    gridPlaneRanges(plane);
  }
  if (line && (!Array.isArray(line.value) || line.value.length !== 2 || !line.value.every(vector) || !Number.isFinite(line.pitch) || line.pitch <= 0)) {
    throw new Error('直线坐标或采样间距无效。');
  }
  if (line?.range && (!Array.isArray(line.range) || line.range.length !== 2 || !(line.range[1]>line.range[0]) || !Number.isFinite(line.range[1]-line.range[0]))) {
    throw new Error('横轴终止位置须大于起始位置，且坐标有限。');
  }
  if (line?.coordinateUnit !== undefined && !['angstrom','bohr'].includes(line.coordinateUnit)) throw new Error('直线取样单位无效。');
}
function gridSurfaceAppearancePatch(card: GridWorkbenchCard, id: NonNullable<GridWorkbenchCard['appearancePreset']>): GridWorkbenchCardPatch {
  if (id === 'custom') return { appearancePreset:id };
  const { color, negativeColor, opacity, finish, appearancePreset } = applySurfaceAppearancePreset(card,id);
  return { color, negativeColor, opacity, finish, appearancePreset,
    ...(card.kind === 'mapped' ? { mappingColors:gridMappedColors({appearancePreset}), reverse:false } : {}) };
}

const viewStyleKeys = ['opacity', 'color', 'negativeColor', 'mappingRange', 'reverse', 'zeroCentered', 'appearancePreset', 'finish', 'mappingColors', 'colorbarLayout'] as const;
const displayKeys = new Set(['open', 'colorScale', 'fraction', 'lineFraction', 'layerPointCleared', 'snapMode', 'snapTargets', 'topologyOverlayId', 'surfaceMarkerScope', ...viewStyleKeys]);
function updateDisplayStyle(display: GridWorkbenchDisplay, card: GridWorkbenchCard, keys: readonly (typeof viewStyleKeys[number])[] = viewStyleKeys): GridWorkbenchDisplay {
  return { ...display, ...Object.fromEntries(keys.map(key => [key, card[key]])) };
}

function gridPlacementIdentity(card: GridWorkbenchCard) {
  const choices = card.kind === 'math' ? [...Object.values(card.formulaFields), card.referenceGridId] : [card.fieldId, card.mappingId];
  return JSON.stringify(choices.map(id => [id, id && card.registrations[id]]));
}
function lineOnPlane(row:GridLineDefinition,plane:GridPlane,range:GridSamplingRange) {
  const {center,normal} = gridPlaneFrame(plane);
  const origin = convertGridPosition(center,plane.coordinateUnit ?? 'angstrom','angstrom');
  return gridLineFromDirection(add(origin,row.planeTranslation ?? [0,0,0]),normal,...range);
}
function followPlaneDefinition(lines:GridLineDefinition[],id:string,plane:GridPlane) {
  const changed = new Set<string>();
  const updated = lines.map(row => {
    if (row.mode !== 'plane-normal' || !row.followPlane || row.planeId !== id) return row;
    const span = Math.hypot(...row.value[1].map((point,i) => point - row.value[0][i]));
    changed.add(row.id);
    return {...row,value:lineOnPlane(row,plane,row.range ?? [row.from ?? -span/2,row.to ?? span/2])};
  });
  return {lines:changed.size ? updated : lines,changed};
}
function stageCard(state: GridWorkbenchState, card: GridWorkbenchCard, patch: GridWorkbenchCardPatch, catalog: readonly ProjectCubeFieldEntry[]) {
  if (patch.appearancePreset !== undefined && card.kind !== 'surface' && card.kind !== 'mapped') throw new Error('外观预设用于等值面。');
  if (card.kind === 'mapped' && patch.appearancePreset && patch.appearancePreset !== 'custom' &&
    !gridMappedAppearanceFamilies.some(family => family === surfaceAppearanceFamily(patch.appearancePreset))) {
    throw new Error('请选择适用于双场着色的外观预设。');
  }
  if (patch.finish !== undefined && card.kind !== 'surface' && card.kind !== 'mapped') throw new Error('材质设置用于等值面。');
  if (card.kind !== 'mapped' && ['mappingRange', 'reverse', 'zeroCentered', 'mappingColors', 'colorbarLayout'].some(key => Object.hasOwn(patch, key))) {
    throw new Error('该色尺设置用于双场着色。');
  }
  if (patch.mappingColors !== undefined && !validMappingColors(patch.mappingColors)) throw new Error('双场色尺需要三个有效颜色。');
  if (patch.colorbarLayout !== undefined) patch = { ...patch, colorbarLayout:normalizeAnalysisColorbarLayout(patch.colorbarLayout) };
  if (patch.appearancePreset !== undefined) patch = { ...gridSurfaceAppearancePatch(card,patch.appearancePreset), ...patch };
  else if (card.kind === 'surface' && ['color','negativeColor','opacity','finish'].some(key=>Object.hasOwn(patch,key))) {
    patch = { ...patch, appearancePreset:'custom' };
  } else if (card.kind === 'mapped' && (patch.mappingColors || patch.finish)) {
    patch = { ...patch, appearancePreset:'custom' };
  }
  const { plane, line, pitch, lineRange, lineCoordinateUnit, ...fields } = patch;
  if ((lineRange !== undefined || lineCoordinateUnit !== undefined || fields.lineFraction !== undefined) && card.kind !== 'line'
    || fields.averageUnit !== undefined && card.kind !== 'average'
    || (fields.snapMode !== undefined || fields.snapTargets !== undefined) && card.kind !== 'line' && !planeKind(card)) {
    throw new Error('该卡片不支持这组取样设置。');
  }
  let next:GridWorkbenchCard = { ...card, ...fields, id: card.id, kind: card.kind, result: card.result, formulaFields: card.formulaFields, revision: card.revision };
  let planes = state.planes, lines = state.lines;
  const entry = catalog.find(row => row.id === next.fieldId);
  if (Object.hasOwn(patch, 'formula')) {
    const previous = card.formulaFields;
    const aliases = [...new Set([...next.formula.matchAll(/\bCUB\d+\b/gi)].map(m => m[0].toUpperCase()))];
    next.formulaFields = Object.fromEntries(aliases.flatMap(alias => {
      const id = catalog.find(row => row.alias === alias)?.id ?? previous[alias];
      return id ? [[alias, id]] : [];
    }));
  }
  if ((card.kind === 'mapped' || card.kind === 'math' || card.kind === 'region' || card.kind === 'basin') && card.sameFrame && fields.sameFrame === undefined
    && gridPlacementIdentity(card) !== gridPlacementIdentity(next)) next = { ...next, sameFrame: false };
  if (card.fieldId !== next.fieldId) {
    if (next.region?.region.kind === 'atoms' && !fields.region) {
      next = {...next,region:{...next.region,region:{...next.region.region,atomIndices:[]}}};
    }
    if (next.cumulative && 'atomIndices' in next.cumulative.direction && !Object.hasOwn(fields,'cumulative')) {
      next = {...next,cumulative:{...next.cumulative,direction:{...next.cumulative.direction,atomIndices:[]}}};
    }
  }
  if (patch.fieldId && !card.fieldId && card.revision === 1 && entry) {
    if (next.planeId && next.planeId === card.planeId && !plane) {
      const initial = newPlane(state, entry).value;
      planes = planes.map(row => row.id === next.planeId ? { ...row, value: initial } : row);
    }
    if (next.lineId && !line) {
      const initial = newLine(state, entry);
      lines = lines.map(row => row.id === next.lineId ? { ...row, value: initial.value, pitch: initial.pitch, range:initial.range } : row);
    }
  }
  if (planeKind(next) && !next.planeId) {
    const row = newPlane(state, entry, plane);
    planes = [...planes, row]; next.planeId = row.id;
  } else if (planeKind(next) && next.planeId && next.planeId !== card.planeId) {
    const source = planes.find(row=>row.id===next.planeId);
    if (source) {
      const fresh = newPlane(state,entry,plane ?? structuredClone(source.value));
      planes = [...planes,{...source,...fresh,mode:source.mode,atoms:source.atoms}]; next.planeId = fresh.id;
    }
  } else if (plane && next.planeId) {
    planes = planes.map(row => row.id === next.planeId ? { ...row, value: plane } : row);
  }
  if (next.kind === 'line' && !next.lineId) {
    const row = newLine(state, entry, line);
    lines = [...lines, row]; next.lineId = row.id;
  }
  const changesLine = line || pitch !== undefined || lineRange !== undefined || lineCoordinateUnit !== undefined;
  if (changesLine && next.lineId) {
    lines = lines.map(row => {
      if (row.id !== next.lineId) return row;
      const current = line ? {...row,value:line,range:undefined} : row;
      return {...current,value:lineRange ? resizeGridLine(current,lineRange) : current.value,
        range:lineRange ?? current.range,pitch:pitch ?? row.pitch,coordinateUnit:lineCoordinateUnit ?? row.coordinateUnit};
    });
  }
  const followers = plane && next.planeId ? followPlaneDefinition(lines,next.planeId,plane) : undefined;
  if (followers) lines = followers.lines;
  const display = next.result?.display;
  const topologyRun = (settings?:GridTopologySettings) => JSON.stringify([settings?.materialId,settings?.atomIndices??[],settings?.pathPitchBohr]);
  const changed = Object.keys(patch).some(key => !displayKeys.has(key) && (key!=='topology' || topologyRun(card.topology)!==topologyRun(next.topology)));
  if (changed) next = { ...next, revision: card.revision + 1 };
  if (next.result && display) {
    const style = viewStyleKeys.filter(key => Object.hasOwn(patch, key));
    if (style.length) {
      const applied = updateDisplayStyle(display, next, style);
      next = { ...next, result: { ...next.result, display: applied } };
    }
  }
  const planeRow = planes.find(row => row.id === next.planeId), lineRow = lines.find(row => row.id === next.lineId);
  if ((next.planeId && !planeRow) || (next.lineId && !lineRow)) throw new Error('取样定义不在此项目中。');
  if (next.kind==='rigid' && next.rigid) next={...next,rigid:stripLegacyGridRigidSnap(next.rigid)};
  verifyCard(next, planeRow?.value, lineRow);
  next = normalizeGridLineSnap(next);
  const others = state.cards.map(row => {
    if (row.id === card.id) return next;
    if ((plane && row.planeId && row.planeId === next.planeId)
      || (row.lineId && (followers?.changed.has(row.lineId) || changesLine && row.lineId === next.lineId))) {
      return { ...row, revision: row.revision + 1 };
    }
    return row;
  });
  return { next, planes, lines, others };
}

export function createGridWorkbenchCard(kind: GridCardKind, patch: GridWorkbenchCardPatch = {}): Promise<GridWorkbenchCard> {
  return withState(async (state, generation) => {
    const catalog = await listProjectCubeFields();
    assertGridProject(generation);
    if (!Object.hasOwn(gridCardNames, kind)) throw new Error('未知的格点卡片类型。');
    assertGridKindExecutable(kind);
    const card = defaultCard(kind, catalog.find(row => row.id === patch.fieldId) ?? catalog[0]);
    const { next, planes, lines } = stageCard(state, card, patch, catalog);
    const updated = {
      ...state, cards: [...state.cards, next], planes, lines, selectedId: next.id,
    };
    if (kind === 'topology') await persistTopologyMaterial(generation,next.id,updated);
    else await persistReferences(generation, next.id, gridCardFieldIds(next), updated);
    return next;
  });
}
export function updateGridWorkbenchCard(id: string, patch: GridWorkbenchCardPatch, revision?: number): Promise<GridWorkbenchCard> {
  return withState(async (state, generation) => {
    const card = gridWorkbenchCard(state, id, revision);
    if (isRetiredGridKind(card.kind) && Object.keys(patch).some(key=>!displayKeys.has(key))) assertGridKindExecutable(card.kind);
    if (card.kind==='rigid' && !patch.rigid && (
      Object.hasOwn(patch,'fieldId') && patch.fieldId!==card.fieldId ||
      Object.hasOwn(patch,'mappingId') && patch.mappingId!==card.mappingId))
      patch={...patch,rigid:defaultGridRigidSettings()};
    const currentIds = gridCardFieldIds(card);
    const catalog = Object.hasOwn(patch, 'formula') ? await listProjectCubeFields()
      : patch.fieldId && patch.fieldId !== card.fieldId ? await listProjectCubeFieldEntries([patch.fieldId]) : [];
    assertGridProject(generation);
    const { next, planes, lines, others } = stageCard(state, card, patch, catalog);
    const nextIds = gridCardFieldIds(next);
    const updated = { ...state, cards: others, planes, lines };
    if (next.kind === 'topology' && next.topology?.materialId !== card.topology?.materialId) {
      await persistTopologyMaterial(generation,id,updated);
    } else if (nextIds.length !== currentIds.length || nextIds.some(value => !currentIds.includes(value))) {
      await persistReferences(generation, id, nextIds, updated);
    } else persistState(updated);
    return next;
  });
}
export function selectGridWorkbenchCard(id: string, revealEditor = false): Promise<GridWorkbenchCard> {
  return withState(state => {
    const card = gridWorkbenchCard(state, id);
    const next = revealEditor && !card.open ? { ...card, open: true } : card;
    if (state.selectedId !== id || card !== next) persistState({ ...state, selectedId: id,
      cards: card === next ? state.cards : state.cards.map(item => item.id === id ? next : item) });
    const fieldId = next.result?.display?.fieldId ?? next.result?.fieldId ?? next.fieldId;
    if (revealEditor && fieldId) requestGridCameraFocus(fieldId, 'field');
    return next;
  });
}
export function selectGridWorkbenchMaterial(id?: string, frameView = true): Promise<void> {
  return withState(async (state,generation) => {
    if (id) {
      const row = await readProjectCubeMaterial(id);
      assertGridProject(generation);
      if (!row || row.recycledAt !== undefined || row.deleted) throw new Error('该材料未在当前材料库中。');
    }
    if (state.selectedMaterialId !== id) persistState({ ...state, selectedMaterialId:id });
    if (frameView) {
      if (id) requestGridCameraFocus(id, 'material');
      else forgetGridCameraFocus();
    }
  });
}
function updateMaterialVisibility(state:GridWorkbenchState,id:string,visible:boolean,isCube:boolean) {
  const toggle = (ids:string[]) => visible
    ? (ids.includes(id) ? ids : [...ids,id]) : (ids.includes(id) ? ids.filter(value=>value!==id) : ids);
  const visibleMaterialIds = toggle(state.visibleMaterialIds);
  const visibleFieldIds = !visible || isCube ? toggle(state.visibleFieldIds) : state.visibleFieldIds;
  if (visibleMaterialIds !== state.visibleMaterialIds || visibleFieldIds !== state.visibleFieldIds) {
    persistState({ ...state, visibleMaterialIds, visibleFieldIds });
  }
}
export function setGridWorkbenchMaterialVisible(id: string, visible: boolean): Promise<void> {
  return withState(async (state,generation) => {
    const row = visible ? await readProjectCubeMaterial(id) : undefined;
    assertGridProject(generation);
    if (visible && (!row || row.recycledAt !== undefined || row.deleted)) throw new Error('该材料未在当前材料库中。');
    updateMaterialVisibility(state,id,visible,row?.kind==='cube');
  });
}
export function setGridFieldRangeVisible(id:string,visible:boolean):Promise<void> {
  return withState(state => updateMaterialVisibility(state,id,visible,true));
}

export function setGridWorkbenchCardOverlay(id: string, visible: boolean): Promise<void> {
  return withState(state => {
    const card = gridWorkbenchCard(state,id);
    if (!card.result?.display) throw new Error('请先完成等值面绘制。');
    const ids = state.visibleCardIds ?? [];
    const visibleCardIds = visible ? [...new Set([...ids,id])] : ids.filter(value=>value!==id);
    persistState({...state,visibleCardIds});
  });
}
export function setGridWorkbenchSnapMode(snapMode: GridSnapMode): Promise<void> {
  return withState(state => {
    if (state.snapMode !== snapMode) persistState({ ...state, snapMode });
  });
}

// Recycle keeps the exact draft, result and input ownership. Permanent removal
// remains available to callers that own the final deletion decision.
export function recycleGridWorkbenchCard(id: string, expectedGeneration?: number): Promise<boolean> {
  if (expectedGeneration !== undefined) assertGridProject(expectedGeneration);
  return withState((state, generation) => {
    if (expectedGeneration !== undefined && generation !== expectedGeneration) throw new Error('格点卡所属项目已切换。');
    const card = state.cards.find(row => row.id === id);
    if (!card) return false;
    const cards = state.cards.filter(row => row.id !== id);
    persistState({ ...state, cards,
      recycledCards: [...state.recycledCards, {card, recycledAt: Date.now()}],
      selectedId: state.selectedId === id ? cards.at(0)?.id ?? null : state.selectedId,
    });
    return true;
  });
}
export function restoreGridWorkbenchCard(id: string): Promise<GridWorkbenchCard> {
  return withState(state => {
    assertGridCardActive(state, id);
    const item = state.recycledCards.find(row => row.card.id === id);
    if (!item) throw new Error('回收站中找不到此格点卡。');
    persistState({ ...state, cards: [...state.cards, item.card],
      recycledCards: state.recycledCards.filter(row => row !== item), selectedId: id,
    });
    return item.card;
  });
}
export function removeGridWorkbenchCard(id: string): Promise<boolean> {
  return withState(async (state, generation) => {
    const card = state.cards.find(row => row.id === id);
    if (!card) return false;
    const cards = state.cards.filter(row => row.id !== id);
    const updated = {
      ...state, cards, selectedId: state.selectedId === id ? cards[0]?.id ?? null : state.selectedId,
    };
    const removals = [...(card.result ? [gridResultKey(card.result.id)] : []), ...(card.kind === 'generate' ? [gridGenerationDraftKey(id)] : [])];
    if (card.kind === 'topology') await persistTopologyMaterial(generation,id,updated,[],removals);
    else await persistReferences(generation, id, [], updated, [], removals);
    bindGridGenerationFile(id);
    return true;
  });
}

export function removeGridWorkbenchItems(input: {
  materialIds: readonly string[];
  cardIds: readonly string[];
  expectedGeneration: number;
  expectedCardRevisions?: Readonly<Record<string,number>>;
  verifyCurrent?: () => void;
}): Promise<{materialIds:string[];cardIds:string[]}> {
  assertGridProject(input.expectedGeneration);
  return withState(async (state,generation) => {
    assertGridProject(input.expectedGeneration);
    const cardIds = new Set(input.cardIds);
    const materialIds = new Set(input.materialIds);
    const oldCards = [...state.cards,...state.recycledCards.map(item=>item.card),...(state.retiredCloudCards??[]).map(item=>item.card)];
    const removed = oldCards.filter(card=>cardIds.has(card.id));
    if (removed.length!==cardIds.size || removed.some(card=>input.expectedCardRevisions &&
      input.expectedCardRevisions[card.id]!==card.revision)) throw new Error('所选卡片已变化，请重新确认删除。');
    const cards = state.cards.filter(card=>!cardIds.has(card.id));
    const recycledCards = state.recycledCards.filter(item=>!cardIds.has(item.card.id));
    const retiredCloudCards = state.retiredCloudCards?.filter(item=>!cardIds.has(item.card.id));
    const retained = [...cards,...recycledCards.map(item=>item.card),...(retiredCloudCards??[]).map(item=>item.card)];
    const planeIds = new Set(retained.flatMap(card=>card.planeId?[card.planeId]:[]));
    const lineIds = new Set(retained.flatMap(card=>card.lineId?[card.lineId]:[]));
    for (const line of state.lines) if (lineIds.has(line.id)&&line.planeId) planeIds.add(line.planeId);
    const updated:GridWorkbenchState = {...state,cards,recycledCards,retiredCloudCards,
      planes:state.planes.filter(plane=>planeIds.has(plane.id)),lines:state.lines.filter(line=>lineIds.has(line.id)),
      selectedId:state.selectedId && cardIds.has(state.selectedId) ? cards[0]?.id??null : state.selectedId,
      selectedMaterialId:state.selectedMaterialId&&materialIds.has(state.selectedMaterialId) ? undefined : state.selectedMaterialId,
      visibleFieldIds:state.visibleFieldIds.filter(id=>!materialIds.has(id)),
      visibleMaterialIds:state.visibleMaterialIds.filter(id=>!materialIds.has(id)),
      visibleCardIds:state.visibleCardIds?.filter(id=>!cardIds.has(id)),
    };
    const removals = removed.flatMap(card=>[
      ...(card.result ? [gridResultKey(card.result.id)] : []),
      ...(card.kind==='generate' ? [gridGenerationDraftKey(card.id),'grid-generation-attempt:'+JSON.stringify([card.id])] : []),
    ]);
    await permanentlyRemoveProjectCubeMaterials({
      materialIds:[...materialIds],cardOwnerIds:[...cardIds].flatMap(id=>[owner(id),gridGenerationDraftMaterialOwner(id),'grid-generation-attempt:'+id]),
      additionalUpdates:[[stateKey,updated]],additionalRemovals:removals,
      expectedGeneration:generation,verifyCurrent:input.verifyCurrent,
    });
    assertGridProject(generation);
    rememberState(updated,generation);
    for (const id of cardIds) bindGridGenerationFile(id);
    for (const id of materialIds) forgetGridCameraFocus(id);
    return {materialIds:[...materialIds],cardIds:[...cardIds]};
  });
}
export function saveGridWorkbenchResult(id: string, revision: number, result: Omit<GridWorkbenchResultReference, 'cardRevision'>, value?: unknown, expectedGeneration?: number, signal?: AbortSignal, replaceVisibleFieldId?:string): Promise<GridWorkbenchCard> {
  if (expectedGeneration !== undefined) assertGridProject(expectedGeneration);
  return withState(async (state, generation) => {
    if (expectedGeneration !== undefined) assertGridProject(expectedGeneration);
    signal?.throwIfAborted();
    const card = gridWorkbenchCard(state, id, revision);
    const display = result.display && updateDisplayStyle(result.display, card);
    const next = { ...card, result: { ...result, display, cardRevision: revision } };
    const newVisibility = (ids: string[]) => replaceVisibleFieldId && result.fieldId && state.selectedId===id
      ? [...new Set([...ids.filter(value=>value!==replaceVisibleFieldId),result.fieldId])]
      : ids;
    const updated = { ...state, cards: state.cards.map(row => row.id === id ? next : row),
      visibleFieldIds:newVisibility(state.visibleFieldIds),visibleMaterialIds:newVisibility(state.visibleMaterialIds),
      selectedMaterialId:replaceVisibleFieldId && result.fieldId && state.selectedId===id ? result.fieldId : state.selectedMaterialId };
    const updates: [string, unknown][] = value === undefined ? [] : [[gridResultKey(result.id), value]];
    const removals = card.result && card.result.id !== result.id ? [gridResultKey(card.result.id)] : [];
    if (card.kind==='topology') await persistTopologyMaterial(generation,id,updated,updates,removals,signal);
    else await persistReferences(generation, id, gridCardFieldIds(next), updated, updates, removals, signal);
    return next;
  });
}

export function editGridPlaneDefinition(id: string, patch: Partial<Omit<GridPlaneDefinition, 'id'>>): Promise<void> {
  return withState(state => {
    const planes = state.planes.map(row => row.id === id ? { ...row, ...patch } : row);
    const followers = patch.value ? followPlaneDefinition(state.lines,id,patch.value) : undefined;
    const lines = followers?.lines ?? state.lines;
    const cards = state.cards.map(card => {
      if (!patch.value || card.planeId !== id && !(card.lineId && followers?.changed.has(card.lineId))) return card;
      verifyCard(card, card.planeId === id ? patch.value : undefined, lines.find(row => row.id === card.lineId));
      return { ...card, revision: card.revision + 1 };
    });
    persistState({ ...state, planes, lines, cards });
  });
}
export function editGridLineDefinition(id: string, patch: Partial<Omit<GridLineDefinition, 'id'>>): Promise<void> {
  return withState(state => {
    const lines = state.lines.map(row => row.id === id ? { ...row, ...patch } : row);
    const cards = state.cards.map(card => {
      if (card.lineId !== id || (!patch.value && patch.pitch === undefined && patch.coordinateUnit === undefined && !Object.hasOwn(patch,'range'))) return card;
      verifyCard(card, undefined, lines.find(row => row.id === id)); return { ...card, revision: card.revision + 1 };
    });
    persistState({ ...state, lines, cards });
  });
}
export function setGridLinePlaneSource(cardId:string,planeId?:string,followPlane = false,expectedRevision?:number):Promise<GridWorkbenchCard> {
  return withState(state=>{
    const card = gridWorkbenchCard(state,cardId,expectedRevision);
    const current = state.lines.find(row=>row.id===card.lineId);
    if (card.kind !== 'line' || !current) throw new Error('请选择直线剖面卡。');
    const source = planeId ? state.planes.find(row=>row.id===planeId && state.cards.some(card=>planeKind(card) && card.planeId===planeId)) : undefined;
    if (planeId && !source) throw new Error('所选来源平面已不可用，请重新选择。');
    const next = {...current,mode:'plane-normal' as const,planeId,followPlane:!!source && followPlane};
    const takePlane = source && (current.mode !== 'plane-normal' || current.planeId !== planeId || followPlane && !current.followPlane);
    if (takePlane) {
      next.range = gridLineRange(current);
      next.planeTranslation = undefined;
      next.value = lineOnPlane(next,source.value,next.range);
    }
    verifyCard(card,undefined,next);
    if (!takePlane && current.mode === next.mode && current.planeId === next.planeId && !!current.followPlane === next.followPlane) return card;
    const revision = card.revision+1;
    const result = !takePlane && card.result?.cardRevision === card.revision ? {...card.result,cardRevision:revision} : card.result;
    const updated = {...card,revision,result};
    persistState({...state,lines:state.lines.map(row=>row.id===next.id ? next : row),
      cards:state.cards.map(row=>row.id===card.id ? updated : row)});
    return updated;
  });
}
export function duplicateGridDefinition(cardId: string, kind: 'plane' | 'line'): Promise<void> {
  return withState(state => {
    const card = gridWorkbenchCard(state, cardId);
    if (kind === 'plane') {
      const previous = state.planes.find(row => row.id === card.planeId);
      const fresh = newPlane(state, undefined, previous?.value);
      const row = { ...fresh, ...previous, id:fresh.id, name:fresh.name } satisfies GridPlaneDefinition;
      persistState({ ...state, planes: [...state.planes, row], cards: state.cards.map(c => c.id === cardId ? { ...c, planeId: row.id } : c) });
    } else {
      const previous = state.lines.find(row => row.id === card.lineId);
      const fresh = newLine(state, undefined, previous?.value);
      const row = { ...fresh, ...previous, id:fresh.id, name:fresh.name };
      persistState({ ...state, lines: [...state.lines, row], cards: state.cards.map(c => c.id === cardId ? { ...c, lineId: row.id } : c) });
    }
  });
}
