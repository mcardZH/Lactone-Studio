import type { SurfaceContext, SurfaceLengthUnit, SurfaceScalarField } from '../../results/surface-contracts';
import type { DesktopBridge } from '../../modeling/contracts';
import { ELEMENTS } from '../../core/elements';
import { CubeReadError, type KnownCubeDomain } from '../../results/cube-reader';
import type { ScientificSourceFile } from '../../results/input-file';
import { loadAnalysisProjectSnapshot, readAnalysisProjectSnapshot, retainAnalysisOriginalCube, subscribeAnalysisProjectState } from '../../projects/analysis-state';
import { borrowProjectCubeField, listProjectCubeFieldEntries, registerProjectCubeField, retainProjectCubeOriginal, type ProjectCubeFieldEntry, type ProjectCubeFieldLease } from '../../projects/cube-field-registry';
import { permanentlyRemoveProjectCubeMaterials } from '../../projects/cube-material-registry';
import { calculateCubeExpression, compileCubeExpression } from '../../results/grid-processing/arithmetic';
import type { GridIntegralBalance } from '../../results/grid-processing/grid-integrals';
import { applyCubeGridRegistration, convertGridPosition, fitCubeGridRegistration, resolveCubeGridPeriodicity, type CubeGridPeriodicity } from '../../results/grid-processing/grid-geometry';
import { readGridFile } from './grid-file-reader';
import { cubeDatasetField } from '../../results/grid-processing/grid-io';
import { indexQuickstepFrames, quickstepFrameFile } from '../../results/grid-processing/quickstep-frames';
import type { GridSampleRequest, GridSampleResult } from '../../results/grid-processing/sampling';
import { gridPlaneFrame, gridPlaneRanges, type GridPlane } from '../../results/grid-processing/sampling-geometry';
import { sampleCubeGridForDisplay, type GridPlotSampler } from './GridPlotSampling';
import { cubeRigidPoint, fitCubeRigidPose, deriveCubeRigidField, gridRigidCenterAngstrom, readCubeRigidCell,
  rotateCubeRigidPose, rotateCubeRigidPoseByMatrix, translateCubeRigidPose, type CubeRigidPose } from '../../results/grid-processing/grid-rigid';
import { defaultGridRigidSettings, orderedGridRigidIndices, type GridRigidTransform } from './grid-rigid-settings';
import type { GridAnalysisPayload } from './grid-analysis-result';
import { runGridCumulative } from './grid-workbench-analysis';
import {
  assertGridKindExecutable, assertGridProject, getGridWorkbenchState, gridArithmeticName, gridProjectGeneration, gridResultKey, gridWorkbenchCard, saveGridWorkbenchResult,
  updateGridWorkbenchCard, type GridWorkbenchCard, type GridWorkbenchDisplay, type GridWorkbenchState,
} from './grid-workbench-state';

export interface GridResultProjectedAtom { id: string; x: number; y: number; element: string; label?: string }
export type GridWorkbenchResult =
  | { kind: 'sample'; data: GridSampleResult; projectedAtoms?: GridResultProjectedAtom[]; slicePlane?: GridPlane }
  | { kind: 'field'; fields: string[]; statistics?: unknown; integrals?: GridIntegralBalance; summaryUnavailable?: true }
  | { kind: 'view'; display: GridWorkbenchDisplay }
  | { kind: 'quantitative'; payload: GridAnalysisPayload };

const stopIfAborted = (signal?: AbortSignal) => signal?.throwIfAborted();
function checkCurrent(generation: number, signal?: AbortSignal) {
  assertGridProject(generation); stopIfAborted(signal);
}

function sourceProducer(comments: readonly string[]): SurfaceScalarField['source']['producer'] {
  const text = comments.join('\n');
  if (/\bmultiwfn\b/i.test(text)) return 'multiwfn';
  if (/\bcubegen\b|\bgaussian\s+(?:16|09|03)\b/i.test(text)) return 'gaussian';
  if (/\borca(?:_plot)?\b/i.test(text)) return 'orca';
  if (/\bcp2k\b|-quickstep-/i.test(text)) return 'cp2k';
  if (/\bquantum\s+espresso\b|\bpp\.x\b|\bcubefile created from pwscf calculation\b/i.test(text)) return 'quantum-espresso';
  return 'unknown';
}

interface GridImportOptions {
  documentId?: string; coordinateUnit?: SurfaceLengthUnit; signal?: AbortSignal; generation?: number; desktop?: DesktopBridge; knownDomain?: KnownCubeDomain;
}
export async function importGridWorkbenchFile(file: ScientificSourceFile & { lastModified?: number }, options: GridImportOptions = {}): Promise<ProjectCubeFieldEntry[]> {
  const generation = options.generation ?? gridProjectGeneration();
  try { return await importSingleGrid(file, { ...options, generation }); }
  catch (error) { if (!(error instanceof CubeReadError && error.code === 'appended-frames')) throw error; }
  const { starts, sourceRevision } = await indexQuickstepFrames(file, options.signal);
  const rows: ProjectCubeFieldEntry[] = [];
  for (const [index, start] of starts.entries()) {
    checkCurrent(generation, options.signal);
    const end = starts[index + 1] ?? file.size;
    // Each complete frame is its own exportable original. Its context still
    // identifies the complete source, with zero-based frame and byte interval.
    const part = quickstepFrameFile(file, start, end);
    try {
      rows.push(...await importSingleGrid(part, { ...options, generation, desktop: undefined, knownDomain: undefined },
        { index, sourceRevision, start, end }));
    } catch (error) {
      checkCurrent(generation, options.signal);
      throw new Error(file.name + ' 的第 ' + (index + 1) + ' 帧无法读取。此前已入库 ' + rows.length + ' 个场。'
        + (error instanceof Error ? error.message : String(error)), { cause: error });
    }
  }
  return rows;
}
async function importSingleGrid(file: ScientificSourceFile & { lastModified?: number }, options: GridImportOptions,
  frame?: { index: number; sourceRevision: string; start: number; end: number }): Promise<ProjectCubeFieldEntry[]> {
  const { documentId, coordinateUnit, signal } = options;
  const generation = options.generation ?? gridProjectGeneration();
  checkCurrent(generation, signal);
  if (!/\.cube?$/i.test(file.name)) throw new Error('请选择 .cub 或 .cube 文件。');
  const desktop = options.desktop;
  const receipt = desktop?.importSurfaceCube && desktop.releaseSurfaceCube && typeof File !== 'undefined' && file instanceof File
    ? await desktop.importSurfaceCube(file) : null;
  const knownDomain = options.knownDomain ?? receipt?.knownDomain;
  let cube: Awaited<ReturnType<typeof readGridFile>>;
  try {
    const knownUnit = knownDomain?.coordinateUnit;
    const selectedUnit = coordinateUnit ?? knownUnit;
    cube = await readGridFile(file, { signal, yieldToHost: true,
      ...(selectedUnit ? { coordinateUnit: selectedUnit, coordinateUnitEvidence: coordinateUnit
        ? '用户按原程序约定确认坐标单位' : '与文件内容绑定的原有坐标单位记录' } : {}),
    });
    if ((receipt && receipt.sourceRevision !== cube.sourceRevision) || (knownDomain && knownDomain.sourceRevision !== cube.sourceRevision)) throw new Error('CUB 文件内容与读取回执不一致。');
  } finally {
    if (receipt) await desktop!.releaseSurfaceCube!(receipt.token);
  }
  const { sourceRevision } = cube;
  const sourceId = 'cube-sha256-' + sourceRevision;
  const producer = sourceProducer(cube.comments);
  const context: SurfaceContext = { sourceId: frame ? 'cube-sha256-' + frame.sourceRevision : sourceId,
    sourceRevision: frame?.sourceRevision ?? sourceRevision, jobIndex: null, sourceFrameIndex: frame?.index ?? null, generation: 0, documentId };
  const entries: ProjectCubeFieldEntry[] = [];
  for (const dataset of cube.datasets) {
    checkCurrent(generation, signal);
    const basename = file.name.replace(/\.cube?$/i, '') || file.name;
    const frameName = frame ? basename + ' · 帧 ' + (frame.index + 1) : basename;
    const name = cube.datasets.length > 1 ? frameName + ' · 数据集 ' + dataset.ordinal : frameName;
    const quickstep = cube.comments[0].trim() === '-Quickstep-' ? cube.comments[1].trim() : '';
    const density = /^ELECTRON DENSITY$/i.test(quickstep), spinDensity = /^SPIN DENSITY$/i.test(quickstep);
    const originalLabel = density ? '电子密度' : spinDensity ? '自旋密度' : /^ELF\s+spin\s+\d+$/i.test(quickstep) ? 'ELF' : undefined;
    const unitHeader = /^valueUnit=([^;]+);\s*validDomain=(?:full-grid|node-mask|unknown)(?:;\s*see \.(?:metadata|sciyue-domain)\.json)?\s*$/i.exec(cube.comments[1].trim());
    const valueUnit = density || spinDensity ? 'e/bohr^3' : originalLabel === 'ELF' ? '1'
      : unitHeader && unitHeader[1].trim() !== 'unknown' ? unitHeader[1].trim() : null;
    const functionLabel = originalLabel ?? (cube.datasets.length > 1 ? '外部格点 · 数据集 ' + dataset.ordinal : '外部格点');
    const field = cubeDatasetField(cube, dataset.ordinal, {
      id: crypto.randomUUID(), context, function: density ? 'electron-density' : 'external', functionLabel, valueUnit,
      source: { id: sourceId, revision: sourceRevision, name: file.name, kind: 'external-cube', producer,
        comments: cube.comments, datasetId: dataset.id, datasetOrdinal: dataset.ordinal },
      definitionEvidence: originalLabel ? { kind: 'native-output', description: cube.comments[1].trim() }
        : { kind: 'unknown', description: valueUnit ? '原文件声明标量单位，未验证场定义。' : '原文件未验证场定义及标量单位。' },
      validDomain: { kind: 'full-grid', evidence: '原文件给出的规则格点范围。' },
    }, cube.datasetCount === 1 ? knownDomain : undefined);
    const provenance = {
      backend: { name: 'CUBE reader', version: '1' }, sourceIds: [sourceId],
      parameters: { coordinateUnit: cube.grid.coordinateUnit, coordinateEvidence: cube.coordinateUnitEvidence,
        datasetOrdinal: dataset.ordinal, inputBytes: file.size, ...(frame ? { sourceFrameIndex: frame.index,
          parentSourceRevision: frame.sourceRevision, byteOffset: frame.start, byteEnd: frame.end } : {}),
        ...(file.lastModified === undefined ? {} : { lastModified: file.lastModified }) },
      rawArtifacts: [{ role: 'cube-source', name: file.name, revision: sourceRevision }], notices: [],
    };
    const entry = await registerProjectCubeField(field, {
      name: cube.datasets.length === 1 ? name : name + ' · ' + dataset.ordinal,
      datasetOrdinal: dataset.ordinal, provenance,
    });
    checkCurrent(generation, signal);
    retainProjectCubeOriginal(entry, key => {
      const release = file.retain?.();
      const { values: _values, ...fieldMetadata } = field;
      try {
        retainAnalysisOriginalCube(key, {
          bytes: file.size, name: file.name, sourceRevision, fieldMetadata,
          readRange: async (offset, size) => new Uint8Array(await file.slice(offset, offset + size).arrayBuffer()),
        }, () => { void release?.(); });
      } catch (error) {
        void release?.();
        throw error;
      }
    });
    entries.push(entry);
  }
  return entries;
}

async function withFields<T>(ids: string[], work: (fields: Map<string, ProjectCubeFieldLease>) => Promise<T>): Promise<T> {
  const leases = new Map<string, ProjectCubeFieldLease>();
  try {
    for (const id of new Set(ids)) leases.set(id, await borrowProjectCubeField(id));
    return await work(leases);
  } finally {
    for (const lease of leases.values()) lease.release();
  }
}
function exactCartesianSource(a: SurfaceScalarField, b: SurfaceScalarField): boolean {
  const left = a.context, right = b.context;
  return left.sourceId === right.sourceId && left.sourceRevision === right.sourceRevision
    && left.jobIndex === right.jobIndex && left.sourceFrameIndex === right.sourceFrameIndex;
}
export function gridCartesianFrameIssue(reference: ProjectCubeFieldLease, moving: ProjectCubeFieldLease,
  registrations: GridWorkbenchCard['registrations']): string | undefined {
  const registered = registrations[moving.entry.id];
  const refPlacement = registrations[reference.entry.id];
  const leftBase = refPlacement?.target ?? { id: reference.field.id, revision: reference.field.source.revision };
  const rightBase = registered?.target ?? { id: moving.field.id, revision: moving.field.source.revision };
  if (leftBase.id === rightBase.id && leftBase.revision === rightBase.revision) return;
  if (registered || refPlacement) return '两个 CUB 的放置指向不同参考场。';
  if (exactCartesianSource(reference.field, moving.field)) return;
  const left = reference.field, right = moving.field;
  // CUBE lattice vectors and fragment bounds may legitimately differ. Raise
  // an alignment decision only for matching ordered atoms in different positions.
  if (!left.atoms.length || left.atoms.length !== right.atoms.length ||
    !left.atoms.every((atom, i) => atom.atomicNumber === right.atoms[i].atomicNumber && atom.sourceIndex === right.atoms[i].sourceIndex)) return;
  const conflicting = left.atoms.some((atom, i) => {
    const unit = right.grid.coordinateUnit;
    const p = convertGridPosition(atom.position, left.grid.coordinateUnit, unit), q = right.atoms[i].position;
    const ep = convertGridPosition(left.precision.atomCoordinates[i], left.grid.coordinateUnit, unit);
    const eq = right.precision.atomCoordinates[i];
    return p.some((v, j) => Math.abs(v - q[j]) > ep[j] + eq[j] + 64 * Number.EPSILON * Math.max(1, Math.abs(v), Math.abs(q[j])));
  });
  return conflicting ? moving.entry.alias + ' 与 ' + reference.entry.alias + ' 的对应原子坐标不同。' : undefined;
}
function checkCartesianFrame(reference: ProjectCubeFieldLease, moving: ProjectCubeFieldLease, card: GridWorkbenchCard) {
  if (card.sameFrame) return;
  const issue = gridCartesianFrameIssue(reference, moving, card.registrations);
  if (issue) throw new Error(issue + '请对齐 CUB 坐标，或确认按当前放置继续。');
}
export function positionedGridField(field: SurfaceScalarField, entryId: string, placements: GridWorkbenchCard['registrations']): SurfaceScalarField {
  const registration = placements[entryId];
  return registration ? applyCubeGridRegistration(field, registration) : field;
}
export async function registerGridWorkbenchPlacement(
  cardId: string, movingId: string, targetId: string, movingAtoms: readonly number[], targetAtoms: readonly number[],
) {
  if (movingId === targetId) throw new Error('待配准场和参考场须分别选择。');
  const generation = gridProjectGeneration();
  const card = gridWorkbenchCard(await getGridWorkbenchState(generation), cardId);
  return withFields([movingId, targetId], async fields => {
    assertGridProject(generation);
    const registration = fitCubeGridRegistration(fields.get(movingId)!.field, fields.get(targetId)!.field, movingAtoms, targetAtoms);
    const updated = await updateGridWorkbenchCard(cardId,
      { registrations: { ...card.registrations, [movingId]: { ...registration, targetEntryId: targetId } } }, card.revision);
    return { registration, card: updated };
  });
}

export async function fitGridWorkbenchRigid(cardId: string, sourceIndices: readonly number[], targetIndices: readonly number[], revision?: number) {
  const generation=gridProjectGeneration();
  const card=gridWorkbenchCard(await getGridWorkbenchState(generation),cardId,revision);
  if (card.kind!=='rigid' || !card.fieldId || !card.mappingId || card.fieldId===card.mappingId)
    throw new Error('请分别选择待移动 CUB 和参考 CUB。');
  if (sourceIndices.length!==targetIndices.length) throw new Error('两侧的对应原子数量须一致。');
  const previous=card.rigid??defaultGridRigidSettings();
  const movingOrder=orderedGridRigidIndices(sourceIndices);
  const referenceOrder=orderedGridRigidIndices(targetIndices);
  return withFields([card.fieldId,card.mappingId], async fields=>{
    const pairs=movingOrder.map((sourceIndex,i)=>({sourceIndex,targetIndex:referenceOrder[i]}));
    const output=fitCubeRigidPose(fields.get(card.fieldId!)!.field,fields.get(card.mappingId!)!.field,pairs,previous.pose);
    assertGridProject(generation);
    return updateGridWorkbenchCard(cardId,{rigid:{...previous,pose:output.registration.transform,
      sourceIndices:movingOrder,targetIndices:referenceOrder,fit:{
        beforeRmsdAngstrom:output.beforeRmsdAngstrom,rmsdAngstrom:output.registration.rmsdAngstrom,
        maxDeviationAngstrom:output.registration.maxDeviationAngstrom,
      }}},card.revision);
  });
}

export async function applyGridWorkbenchRigidTransform(cardId:string, transform:GridRigidTransform, revision?:number) {
  const generation=gridProjectGeneration();
  const card=gridWorkbenchCard(await getGridWorkbenchState(generation),cardId,revision);
  if (card.kind!=='rigid' || !card.fieldId) throw new Error('请选择待移动的 CUB。');
  const fieldId=card.fieldId;
  const settings=card.rigid??defaultGridRigidSettings();
  const commit=(pose:CubeRigidPose)=>{
    assertGridProject(generation);
    return updateGridWorkbenchCard(cardId,{rigid:{...settings,pose,fit:undefined}},card.revision);
  };
  if (transform.kind==='translate') return commit(translateCubeRigidPose(settings.pose,transform.deltaAngstrom));
  return withFields([fieldId],async fields=>{
    const moving=fields.get(fieldId)!.field;
    const center=cubeRigidPoint(settings.pose,gridRigidCenterAngstrom(moving));
    return commit(transform.kind==='matrix'
      ? rotateCubeRigidPoseByMatrix(settings.pose,transform.matrix,center)
      : rotateCubeRigidPose(settings.pose,transform.axis,transform.degrees,center));
  });
}

export function gridSampleRequest(card: GridWorkbenchCard, state: GridWorkbenchState): GridSampleRequest {
  switch (card.kind) {
    case 'line': {
      const line = state.lines.find(row => row.id === card.lineId);
      if (!line) throw new Error('请先定义直线。');
      const coordinateUnit = line.coordinateUnit ?? 'angstrom';
      return { kind: 'line', endpoints: [
        convertGridPosition(line.value[0],'angstrom',coordinateUnit),convertGridPosition(line.value[1],'angstrom',coordinateUnit),
      ], pitch:convertGridPosition([line.pitch,0,0],'angstrom',coordinateUnit)[0], coordinateUnit,
        startPosition:line.range && convertGridPosition([line.range[0],0,0],'angstrom',coordinateUnit)[0] };
    }
    case 'average':
      return { kind: 'average', axis: card.axis, measure: card.measure, coordinate: card.coordinate,
        outside: card.outside, coordinateUnit: card.averageUnit ?? 'angstrom' };
    case 'slice':
    case 'projection': {
      const plane = state.planes.find(row => row.id === card.planeId)?.value;
      if (!plane) throw new Error('请先定义平面。');
      if (card.kind === 'slice') return { kind: 'slice', plane };
      const [start,end] = convertGridPosition([card.thickness[0],card.thickness[1],0],'angstrom',plane.coordinateUnit ?? 'angstrom');
      return { kind: 'projection', plane, thickness:[start,end], measure:card.measure, outside:card.outside };
    }
    default: throw new Error('该卡片不进行一维或二维格点取样。');
  }
}
export function gridWorkbenchPeriodicity(card: GridWorkbenchCard, field?: SurfaceScalarField): CubeGridPeriodicity | undefined {
  if (!card.wrapped) return undefined;
  if (!card.periodicity) throw new Error('跨胞取样需要已确认晶胞和周期轴。');
  if (field) resolveCubeGridPeriodicity(field, card.periodicity);
  return card.periodicity;
}
export const isGridSampleCard = (kind: GridWorkbenchCard['kind']) => ['line', 'average', 'slice', 'projection'].includes(kind);
export const isGridViewCard = (kind: GridWorkbenchCard['kind']) => kind === 'surface' || kind === 'mapped';
export const isGridQuantitativeCard = (card: GridWorkbenchCard) =>
  card.kind === 'region' || card.kind === 'basin' || card.kind === 'topology' || card.kind === 'average' && Boolean(card.cumulative);

export function projectGridSliceAtoms(field: SurfaceScalarField, plane: GridPlane): GridResultProjectedAtom[] {
  const frame = gridPlaneFrame(plane);
  const range = gridPlaneRanges(plane);
  const projected: GridResultProjectedAtom[] = [];
  for (const atom of field.atoms) {
    const element = ELEMENTS[atom.atomicNumber - 1];
    if (!element) continue;
    const position = convertGridPosition(atom.position,field.grid.coordinateUnit,plane.coordinateUnit ?? 'angstrom');
    const delta = position.map((coordinate,index) => coordinate - frame.center[index]);
    const component = (axis: readonly number[]) => delta.reduce((sum,value,index) => sum + value * axis[index],0);
    const x = component(frame.u), y = component(frame.v);
    if (x >= range.x[0] && x <= range.x[1] && y >= range.y[0] && y <= range.y[1]) {
      projected.push({id:String(atom.sourceIndex),x,y,element,label:element + atom.sourceIndex});
    }
  }
  return projected;
}

export class GridResultUnavailableError extends Error {
  constructor(readonly resultId: string, message: string, cause?: unknown) { super(message, { cause }); }
}

export function readResidentGridWorkbenchResult(card: GridWorkbenchCard | undefined): GridWorkbenchResult | undefined {
  const result = card?.result;
  if (!result) return undefined;
  if (result.kind === 'view' && result.display) return { kind: 'view', display: result.display };
  const saved = readAnalysisProjectSnapshot<GridWorkbenchResult>(gridResultKey(result.id));
  return saved?.kind === result.kind ? saved : undefined;
}

export async function readGridWorkbenchResult(card: GridWorkbenchCard): Promise<GridWorkbenchResult | undefined> {
  const result = card.result;
  if (!result) return undefined;
  if (result.kind === 'view' && result.display) return { kind: 'view', display: result.display };
  const generation = gridProjectGeneration();
  let cause: unknown;
  try {
    const saved = await loadAnalysisProjectSnapshot<GridWorkbenchResult>(gridResultKey(result.id));
    assertGridProject(generation);
    if (saved?.kind === result.kind) return saved;
  } catch (error) {
    assertGridProject(generation);
    cause = error;
  }
  if (result.kind === 'field') {
    const entries = await listProjectCubeFieldEntries(result.fieldIds ?? (result.fieldId ? [result.fieldId] : []));
    assertGridProject(generation);
    if (entries.length) return { kind: 'field', fields: entries.map(({id}) => id), summaryUnavailable: true };
  }
  const message = result.kind === 'sample' ? '这张卡的已保存取样无法读取。可用本卡当前设置重新取样。' : '这张卡的已保存结果无法读取。';
  throw new GridResultUnavailableError(result.id, message, cause);
}

interface CardRun {
  executionId: string; cardId: string; revision: number; generation: number;
  controller: AbortController; done: Promise<void>;
}
const activeCardRuns = new Map<string, CardRun>();
const runKey = (id: string, generation = gridProjectGeneration()) => JSON.stringify([generation, id]);
export function getGridWorkbenchCardRun(cardId: string) {
  const run = activeCardRuns.get(runKey(cardId));
  if (!run) return null;
  const { executionId, revision, generation } = run;
  return { executionId, cardId, revision, generation, state: run.controller.signal.aborted ? 'stopping' as const : 'running' as const };
}
export function stopGridWorkbenchCard(cardId: string, executionId: string): boolean {
  const run = activeCardRuns.get(runKey(cardId));
  if (!run || run.executionId !== executionId) return false;
  run.controller.abort();
  return true;
}
export async function waitForGridWorkbenchCardIdle(cardId: string): Promise<void> {
  await activeCardRuns.get(runKey(cardId))?.done;
}
export async function runGridWorkbenchCard(id: string, signal?: AbortSignal, expectedRevision?: number, sampler?: GridPlotSampler,
  onStarted?: (executionId: string) => void, _desktop?: DesktopBridge): Promise<GridWorkbenchCard> {
  const generation = gridProjectGeneration(), key = runKey(id, generation);
  const state = await getGridWorkbenchState(generation), card = gridWorkbenchCard(state, id, expectedRevision);
  checkCurrent(generation, signal);
  assertGridKindExecutable(card.kind);
  if (activeCardRuns.has(key)) throw new Error('该格点卡片已有正在进行的任务。');
  const controller = new AbortController(), abort = () => controller.abort(signal?.reason);
  let complete!: () => void;
  const done = new Promise<void>(resolve => { complete = resolve; });
  const executionId = crypto.randomUUID();
  activeCardRuns.set(key, { executionId, cardId: id, revision: card.revision, generation, controller, done });
  const unsubscribe = subscribeAnalysisProjectState(() => {
    if (gridProjectGeneration() !== generation) controller.abort();
  });
  signal?.addEventListener('abort', abort, { once: true });
  try {
    onStarted?.(executionId);
    return await executeGridWorkbenchCard(card, state, generation, controller.signal, sampler);
  }
  finally {
    signal?.removeEventListener('abort', abort); unsubscribe();
    activeCardRuns.delete(key); complete();
  }
}

async function publishDerivedGridField(card:GridWorkbenchCard, generation:number, signal:AbortSignal,
  resultId:string, field:SurfaceScalarField, options:Parameters<typeof registerProjectCubeField>[1],
  detail:Omit<Extract<GridWorkbenchResult,{kind:'field'}>,'kind'|'fields'> = {}, replaceVisibleFieldId?:string) {
  checkCurrent(generation,signal);
  gridWorkbenchCard(await getGridWorkbenchState(generation),card.id,card.revision);
  checkCurrent(generation,signal);
  const entry=await registerProjectCubeField(field,options);
  try {
    return await saveGridWorkbenchResult(card.id,card.revision,{id:resultId,kind:'field',fieldId:entry.id},
      {kind:'field',fields:[entry.id],...detail} satisfies GridWorkbenchResult,generation,signal,replaceVisibleFieldId);
  } catch (error) {
    if (generation===gridProjectGeneration()) await permanentlyRemoveProjectCubeMaterials({
      materialIds:[entry.id],cardOwnerIds:[],additionalUpdates:[],additionalRemovals:[],expectedGeneration:generation,
    }).catch(()=>undefined);
    throw error;
  }
}

async function executeGridWorkbenchCard(card: GridWorkbenchCard, state: GridWorkbenchState, generation: number, signal: AbortSignal,
  sampler?: GridPlotSampler): Promise<GridWorkbenchCard> {
  const id = card.id;
  const resultId = crypto.randomUUID();
  if (card.kind === 'generate') throw new Error('请从生成卡选择波函数、格点函数及 Multiwfn 参数。');
  if (card.kind==='rigid') {
    if (!card.fieldId) throw new Error('请选择待移动的 CUB。');
    const sourceId=card.fieldId, settings=card.rigid??defaultGridRigidSettings();
    return withFields([sourceId,...(card.mappingId?[card.mappingId]:[])], async fields=>{
      const source=fields.get(sourceId)!;
      const target=card.mappingId ? fields.get(card.mappingId)?.field : undefined;
      const name=card.resultName.trim()||source.entry.name+' · 几何变换';
      const pairs=settings.sourceIndices?.map((sourceIndex,index)=>({sourceIndex,targetIndex:settings.targetIndices?.[index]}))
        .filter((pair):pair is {sourceIndex:number;targetIndex:number}=>pair.targetIndex!==undefined);
      const transformed=deriveCubeRigidField(source.field,settings.pose,{
        name,target,pairs,fit:settings.fit,sourceMaterialId:sourceId,targetMaterialId:card.mappingId,
        cell:source.entry.displayBonds?.cell??readCubeRigidCell(source.entry.provenance),
      });
      return publishDerivedGridField(card,generation,signal,resultId,transformed.field,{name,provenance:transformed.provenance,
        displayBonds:source.entry.displayBonds ? {...source.entry.displayBonds,cell:transformed.cell} : undefined},undefined,sourceId);
    });
  }
  if (card.kind === 'math') {
    const expression = compileCubeExpression(card.formula), refs = expression.ids.map(index => ({
      index, id: card.formulaFields['CUB' + index],
    }));
    if (!refs.length || refs.some(row => !row.id)) throw new Error('公式包含未找到的 CUB 场。');
    const name = gridArithmeticName(card);
    const operandIds = refs.map(row => row.id);
    return withFields(card.referenceGridId ? [...operandIds, card.referenceGridId] : operandIds, async fields => {
      checkCurrent(generation, signal);
      const ref = fields.get(refs[0].id)!, context = ref.field.context;
      const inputs = refs.map(({ id: assetId, index }) => {
        const item = fields.get(assetId)!;
        checkCartesianFrame(ref, item, card);
        return { index, field: item.field, registration: card.registrations[assetId],
          periodic: gridWorkbenchPeriodicity(card, item.field) };
      });
      const target = card.referenceGridId ? fields.get(card.referenceGridId) : undefined;
      if (target) checkCartesianFrame(ref, target, card);
      const referenceGrid = target && positionedGridField(target.field, target.entry.id, card.registrations);
      const data = await calculateCubeExpression({
        expression: card.formula, inputs, resolution: card.resolution, referenceGrid,
        identity: { id: resultId, name, context }, signal,
      });
      return publishDerivedGridField(card,generation,signal,resultId,data.field,{name,provenance:data.provenance},
        {statistics:data.statistics,integrals:data.integrals});
    });
  }
  const fieldId = card.fieldId;
  if (!fieldId) throw new Error('请先在卡片中选择数据场。');
  if (card.kind === 'mapped' && !card.mappingId) throw new Error('请选择取色场。');
  const secondId = card.kind === 'mapped' ? card.mappingId : undefined;
  return withFields([fieldId, ...(secondId ? [secondId] : [])], async fields => {
    checkCurrent(generation, signal);
    const chosen = fields.get(fieldId)!;
    if (isGridViewCard(card.kind)) {
      if (card.isovalue <= 0) throw new Error('等值面的等值须为正数。');
      const mappingId = card.kind === 'mapped' ? card.mappingId : undefined;
      let periodicity: CubeGridPeriodicity | undefined;
      if (mappingId) {
        const mapping = fields.get(mappingId)!;
        checkCartesianFrame(chosen, mapping, card);
        periodicity = gridWorkbenchPeriodicity(card, positionedGridField(mapping.field, mappingId, card.registrations));
      }
      const display: GridWorkbenchDisplay = { fieldId, mappingId, isovalue: card.isovalue, mode: card.mode,
        opacity: card.opacity, color: card.color, negativeColor: card.negativeColor, mappingRange: card.mappingRange,
        reverse: card.reverse, zeroCentered: card.zeroCentered, registrations: card.registrations, periodicity,
        appearancePreset:card.appearancePreset, finish:card.finish };
      return saveGridWorkbenchResult(id, card.revision, { id: resultId, kind: 'view', display }, undefined, generation, signal);
    }
    const field = positionedGridField(chosen.field, fieldId, card.registrations);
    const periodicity = gridWorkbenchPeriodicity(card, field);
    if (card.kind === 'average' && card.cumulative) {
      const {direction}=card.cumulative;
      const plane=direction.kind==='plane' ? state.planes.find(row=>row.id===direction.planeId)?.value : undefined;
      const data = await runGridCumulative(field,card.cumulative,periodicity,signal,plane);
      return saveGridWorkbenchResult(id,card.revision,{id:resultId,kind:'quantitative',fieldId},
        {kind:'quantitative',payload:{analysis:'charge',data}} satisfies GridWorkbenchResult,generation,signal);
    }
    const request = gridSampleRequest(card, state);
    const data = sampler
      ? await sampler.sample(field, request, periodicity, signal)
      : await sampleCubeGridForDisplay(field, request, periodicity, signal);
    checkCurrent(generation, signal);
    return saveGridWorkbenchResult(id, card.revision, { id: resultId, kind: 'sample', fieldId },
      { kind: 'sample', data, ...(request.kind === 'slice' ? {projectedAtoms:projectGridSliceAtoms(field,request.plane),slicePlane:request.plane} : {}) } satisfies GridWorkbenchResult, generation, signal);
  });
}
