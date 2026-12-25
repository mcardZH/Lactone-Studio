import type { FingertipCard, FingertipFrame, FingertipRequest, FingertipRun, FingertipState } from '../modeling/fingertip/contracts';
import { validatePeriodicEndpointImages } from '../core/periodic';
import { FINGERTIP_LEGACY_STEP_LIMIT_FS, fingertipRunLive, isFingertipHydrogenTreatment, isPositiveFingertipTime } from '../modeling/fingertip/contracts';
import { appendFingertipFrames, fingertipFrameRange } from '../modeling/fingertip/frame-sequence';
import { projectAssetSha256 } from './desktop-bridge';
import type { ProjectAssetReader, ProjectAssetWriter } from './result-snapshot';
import { isProjectAssetId, type WorkspaceRestoreIssue } from './workspace-shell-restore';
import { collectFingertipRunCitationFacts, fingertipCitationIndices } from '../citations/fingertip-facts';
import type { CitationFact } from '../citations/types';
import { requiresProjectFormat24 } from './format23';

interface RunAssets { id: string; assetId: string; frameAssets: string[]; hasStagedLoading?: true }
interface ModelAssets { assetId: string; runs: RunAssets[]; archivedDrafts?: string[]; hasNextRunDrafts?: true; hasStagedLoading?: true }
export type FingertipAssetIndex = Record<string, ModelAssets>;
type Draft = Pick<FingertipState, 'revision' | 'cards' | 'finger' | 'activeTaskId' | 'selectedRunId' | 'selectedFrame'>;
type NextRunDraft = NonNullable<FingertipRun['nextRunDraft']>;
type SavedDraft = Draft & { nextRunDrafts?: Record<string, NextRunDraft> };
interface RunCapture {
  header: Omit<FingertipRun, 'frames' | 'redoFrames' | 'restoration' | 'nextRunDraft'>;
  frames: readonly FingertipFrame[];
  redoFrames?: readonly FingertipFrame[];
  visibleCount: number;
  redoCount: number;
}
interface DocumentCapture { draft: SavedDraft; runs: RunCapture[] }
type AssetWriter = ProjectAssetWriter & { hasAsset?(id: string): boolean };
export interface FingertipProjectRestore { state?: FingertipState; issues: WorkspaceRestoreIssue[] }

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);
const number = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const positive = (value: unknown) => number(value) && value > 0;
const oneOf = (value: unknown, ...options: string[]) => typeof value === 'string' && options.includes(value);
const rows = (value: unknown, check: (item: unknown) => boolean): boolean => Array.isArray(value) && value.every(check);
const tuple = (value: unknown, check: (item: unknown) => boolean): boolean => Array.isArray(value) && value.length === 3 && value.every(check);
const images = (value: unknown) => value === undefined || rows(value, image => tuple(image, integer));
const vector = (value: unknown) => tuple(value, number);
const idRow = (value: unknown): value is Record<string, unknown> & { id: string } => record(value) && text(value.id);
const member = (value: unknown) => idRow(value) && rows(value.atoms, text) && images(value.images);
const status = (value: unknown) => oneOf(value, 'starting', 'ready', 'running', 'stopping', 'stopped', 'completed', 'failed');
const optional = (value: unknown, check: (item: unknown) => boolean) => value === undefined || check(value);
const ordinal = (value: unknown): value is number => integer(value) && value >= 0;
const nonnegative = (value: unknown) => number(value) && value >= 0;
const wall = (value: unknown) => member(value) && record(value) && oneOf(value.shape, 'plane', 'sphere', 'cylinder') &&
  oneOf(value.mode, 'speed', 'force', 'distance', 'static') && oneOf(value.repeat, 'local', 'lattice') &&
  [value.direction, value.center, value.image, value.miller].every(vector) &&
  [value.position, value.speed, value.travel, value.force, value.stiffness, value.radius].every(number) &&
  optional(value.duration, number) && optional(value.targetRadius, number) &&
  optional(value.snapToAtoms, item => typeof item === 'boolean');
const measurement = (value: unknown): boolean => idRow(value) && oneOf(value.type, 'B', 'A', 'D') &&
  rows(value.atomIds, text) && images(value.images);
const extras = (value: Record<string, unknown>) =>
  optional(value.springs, item => rows(item, spring => member(spring) && record(spring) &&
    typeof spring.name === 'string' && optional(spring.mode, mode => oneOf(mode, 'centroid', 'per-atom')) &&
    optional(spring.anchorExplicit, flag => typeof flag === 'boolean') &&
    (spring.mode === 'per-atom' ? optional(spring.anchor, vector) : vector(spring.anchor)) && nonnegative(spring.stiffness) &&
    optional(spring.referencePositions, refs => spring.mode === 'per-atom' && Array.isArray(spring.atoms) &&
      Array.isArray(refs) && refs.length === spring.atoms.length && refs.every(vector)))) &&
  optional(value.restraints, item => rows(item, restraint => record(restraint) && measurement(restraint) &&
    number(restraint.value) && number(restraint.stiffness)));

function card(value: unknown): boolean {
  return idRow(value) && oneOf(value.preset, 'pull', 'compress', 'flatten', 'extend', 'compact') &&
    optional(value.mode, mode => oneOf(mode, 'md', 'optimize')) &&
    optional(value.loadingSchedule, mode => mode === 'staged-v1') &&
    optional(value.thermostat, mode => oneOf(mode, 'v-rescale', 'off')) &&
    optional(value.thermostatTimeConstantFs, positive) && optional(value.seed, seed => ordinal(seed) && seed <= 0xffffffff) &&
    optional(value.steps, steps => ordinal(steps) && steps > 0) && optional(value.relax, steps=>ordinal(steps) && steps>0) &&
    optional(value.optimizer, name=>oneOf(name,'lbfgs','fire2','tric-rfo','tric','sqnm','bfgs')) && extras(value) &&
    rows(value.groups, group => member(group) && record(group) && typeof group.name === 'string') &&
    rows(value.loads, load => idRow(load) && text(load.group) && vector(load.direction) &&
      oneOf(load.kind, 'constant', 'target', 'displacement', 'spring') && [load.force, load.target, load.ramp].every(number) &&
      (load.kind === 'spring' ? nonnegative(load.stiffness) : optional(load.stiffness, nonnegative))) &&
    rows(value.walls, wall) &&
    rows(value.frozen, text) && [value.temperature, value.duration, value.intervalFs].every(number) &&
    (value.integrationStepFs === undefined || isPositiveFingertipTime(value.integrationStepFs)) &&
    (value.hydrogenTreatment === undefined || isFingertipHydrogenTreatment(value.hydrogenTreatment)) &&
    (value.legacyOutputAligned === undefined || value.legacyOutputAligned === true && value.integrationStepFs === FINGERTIP_LEGACY_STEP_LIMIT_FS);
}

function frameReference(value: unknown, runId?: string): boolean {
  return record(value) && text(value.runId) && (runId === undefined || value.runId === runId) &&
    text(value.frameId) && optional(value.segmentId, text);
}

function nextRunDraft(value: unknown, runId: string): value is NextRunDraft {
  return record(value) && card(value.card) && optional(value.sourceFrame, ref => frameReference(ref, runId));
}

function settings(value: unknown): boolean {
  return record(value) && oneOf(value.follow, 'fixed', 'spring', 'internal') && oneOf(value.motion, 'move', 'turn') &&
    oneOf(value.guide, 'free', 'axis', 'plane') && oneOf(value.axis, 'x', 'y', 'z') && oneOf(value.coordinate, 'B', 'A', 'D') &&
    rows(value.grip, text) && rows(value.coordinateIds, text) && images(value.gripImages) && images(value.coordinateImages) &&
    [value.step, value.angle, value.relax, value.stiffness, value.target].every(number) && typeof value.ccd === 'boolean' &&
    optional(value.interactiveBudgetMs, positive) && optional(value.adaptiveBudget, flag=>typeof flag==='boolean') &&
    optional(value.optimizer, optimizer => oneOf(optimizer,'lbfgs','fire2','tric','tric-rfo','bfgs','sqnm')) &&
    optional(value.convergencePreset, preset => oneOf(preset, 'loose', 'medium', 'tight', 'custom')) &&
    (value.convergencePreset !== 'custom' || value.fmaxHartreePerBohr !== undefined) &&
    optional(value.fmaxHartreePerBohr, positive) &&
    optional(value.maxOptimizerStep, positive) &&
    optional(value.finalRelax, steps => ordinal(steps) && steps > 0);
}

function draft(value: unknown): value is Draft & { nextRunDrafts?: unknown } {
  return record(value) && integer(value.revision) && value.revision >= 0 && rows(value.cards, card) &&
    idRow(value.finger) && settings(value.finger.settings) && rows(value.finger.frozen, text) && extras(value.finger) &&
    optional(value.finger.walls, item => rows(item, wall)) &&
    text(value.activeTaskId) && (value.selectedRunId === null || text(value.selectedRunId)) && integer(value.selectedFrame);
}

function source(value: unknown): boolean {
  if (!idRow(value) || !Array.isArray(value.atoms) || !value.atoms.length ||
      !value.atoms.every(atom => idRow(atom) && text(atom.element) && [atom.x, atom.y, atom.z].every(number)) ||
      new Set(value.atoms.map(atom => atom.id)).size !== value.atoms.length) return false;
  const cell = value.cell;
  return cell === undefined || record(cell) && tuple(cell.vectors, vector) &&
    tuple(cell.pbc, axis => typeof axis === 'boolean') && (cell.origin === undefined || vector(cell.origin));
}

function restart(value: unknown, count: number): boolean {
  return record(value) && value.schemaVersion === 1 && ordinal(value.steps) && number(value.timeFs) && value.timeFs >= 0 &&
    Array.isArray(value.velocitiesAngstromPerFs) && value.velocitiesAngstromPerFs.length === count &&
    value.velocitiesAngstromPerFs.every(vector) && optional(value.integratorState, record);
}

function request(value: unknown, documentId: string, runId: string): value is FingertipRequest {
  return record(value) && value.schemaVersion === 1 && value.documentId === documentId && value.runId === runId &&
    [value.trajectoryId, value.gestureId, value.sourceDocumentId].every(item => optional(item, text)) &&
    optional(value.loadingSchedule, mode => mode === 'staged-v1') &&
    text(value.modelId) && integer(value.sourceRevision) && text(value.sourceKey) && text(value.taskId) &&
    source(value.structure) && record(value.level) && text(value.level.method) &&
    oneOf(value.level.solvationModel, 'none', 'alpb', 'gbsa') && typeof value.level.solvent === 'string' &&
    integer(value.charge) && integer(value.multiplicity) && value.multiplicity > 0 && rows(value.frozenAtomIds, text) &&
    rows(value.constraints, item => record(item) && oneOf(item.type, 'B', 'A', 'D') && rows(item.atomIds, text) &&
      images(item.images) && oneOf(item.action, 'freeze', 'scan')) &&
    (oneOf(value.operation, 'md', 'optimize') && card(value.card) ||
      value.operation === 'finger' && settings(value.finger) && extras(value) && optional(value.walls, item => rows(item, wall))) &&
    optional(value.restart, item => value.operation === 'md' && restart(item, (value.structure as FingertipRequest['structure']).atoms.length)) &&
    optional(value.sourceFrame, item => frameReference(item));
}

function runAttachments(value: Record<string, unknown>, documentId: string, runId: string, count: number, visibleCount: number) {
  const segments = value.segments, gestures = value.gestures;
  const source = (value.request as FingertipRequest).structure;
  const atoms = source.atoms.length;
  if (segments !== undefined && (!Array.isArray(segments) || segments.some(item => !idRow(item) ||
    !request(item.request, documentId, item.id) || item.request.trajectoryId !== undefined && item.request.trajectoryId !== runId ||
    item.request.taskId !== value.taskId || item.request.operation !== value.operation ||
    item.request.structure.atoms.length !== atoms || item.request.structure.atoms.some((atom, index) =>
      atom.id !== source.atoms[index].id || atom.element !== source.atoms[index].element) ||
    !status(item.status) || !ordinal(item.startFrame) || item.startFrame > count ||
    !optional(item.preemptedByGestureId, text) || !optional(item.message, text) ||
    !optional(item.notSubmitted, flag => flag === true && item.endFrame === undefined) ||
    item.endFrame !== undefined && (!ordinal(item.endFrame) || item.endFrame < item.startFrame || item.endFrame >= count) ||
    !optional(item.restart, checkpoint => restart(checkpoint, atoms))) ||
    new Set(segments.map(item => item.id)).size !== segments.length)) return false;
  if (gestures !== undefined && (!Array.isArray(gestures) || !ordinal(value.gestureCursor) || value.gestureCursor > gestures.length ||
    gestures.some((item, index) => !idRow(item) || !text(item.segmentId) ||
      !Array.isArray(segments) || !segments.some(segment => segment.id === item.segmentId) ||
      !ordinal(item.startFrame) || !ordinal(item.endFrame) || item.endFrame <= item.startFrame ||
      item.endFrame >= count || item.startFrame !== (index ? gestures[index - 1].endFrame : 0)) ||
    new Set(gestures.map(item => item.id)).size !== gestures.length)) return false;
  if (Array.isArray(gestures) && (visibleCount !== (value.gestureCursor ? gestures[Number(value.gestureCursor) - 1].endFrame + 1 : Math.min(count, 1)) ||
      gestures.length > 0 && gestures.at(-1).endFrame + 1 !== count)) return false;
  if (count !== visibleCount && !Array.isArray(gestures)) return false;
  const observations = value.measurements;
  if (observations === undefined) return true;
  if (!Array.isArray(observations) || observations.some(item => !measurement(item)) ||
      new Set(observations.map(item => item.id)).size !== observations.length) return false;
  for (const row of observations) {
    if (row.atomIds.length !== ({ B: 2, A: 3, D: 4 })[row.type as 'B' | 'A' | 'D']) return false;
    validatePeriodicEndpointImages(source, row.atomIds, row.images);
  }
  return true;
}

function frame(value: unknown, atomCount: number): value is FingertipFrame {
  const energy = (v: unknown) => v === null || number(v);
  return record(value) && integer(value.index) && value.index >= 0 &&
    Array.isArray(value.coordinates) && value.coordinates.length === atomCount && value.coordinates.every(vector) &&
    energy(value.energyHartree) && (value.externalEnergyHartree === undefined || energy(value.externalEnergyHartree)) &&
    number(value.abscissa) && oneOf(value.abscissaUnit, 'fs', 'angstrom', 'degree', 'step') &&
    optional(value.pendingObservation, item => item === true && value.index === 0 && value.energyHartree === null) &&
    optional(value.relaxationStage, item => item === 'release' && ordinal(value.stepSequence) && value.stepSequence > 0) &&
    [value.id, value.segmentId, value.gestureId].every(item => optional(item, text)) &&
    optional(value.objects, item => record(item) && Object.values(item).every(pose => record(pose) &&
      [pose.position, pose.radius].every(field => optional(field, number)) &&
      [pose.center, pose.centroid, pose.direction].every(field => optional(field, vector)) &&
      optional(pose.metrics, metrics => record(metrics) && Object.values(metrics).every(number)))) &&
    (value.timeFs === undefined || number(value.timeFs)) &&
    (value.measures === undefined || record(value.measures) && Object.values(value.measures).every(number));
}

const references = (row: ModelAssets) => [
  row.assetId, ...row.runs.flatMap(run => [run.assetId, ...run.frameAssets]), ...row.archivedDrafts ?? [],
];

export function validateFingertipAssets(value: unknown, allAssets: readonly string[] = []): asserts value is FingertipAssetIndex {
  if (!record(value)) throw Error('指尖建模索引格式无效，原项目未改变。');
  const declared = new Set(allAssets);
  if (Object.entries(value).some(([id, row]) =>
    !id || !record(row) || !isProjectAssetId(row.assetId) || !Array.isArray(row.runs) ||
    row.runs.some(run => !idRow(run) || !isProjectAssetId(run.assetId) || !rows(run.frameAssets, isProjectAssetId) ||
      run.hasStagedLoading !== undefined && run.hasStagedLoading !== true) ||
    new Set(row.runs.map(run => run.id)).size !== row.runs.length ||
    row.archivedDrafts !== undefined && !rows(row.archivedDrafts, isProjectAssetId) ||
    row.hasNextRunDrafts !== undefined && row.hasNextRunDrafts !== true ||
    row.hasStagedLoading !== undefined && row.hasStagedLoading !== true ||
    references(row as unknown as ModelAssets).some(id => !declared.has(id)))) {
    throw Error('指尖建模资产引用无效，原项目未改变。');
  }
}

/** The controller's published frame views and objects are immutable. Keep the
 * two ranges separate and seal their lengths before asynchronous asset IO. */
export function snapshotFingertipStates(states: ReadonlyMap<string, FingertipState> | undefined) {
  const snapshots = new Map<string, DocumentCapture>();
  for (const [id, state] of states ?? []) {
    const { revision, cards, finger, activeTaskId, selectedRunId, selectedFrame, runs } = state;
    const nextRunDrafts = runs.flatMap(run => run.nextRunDraft ? [[run.id, run.nextRunDraft] as const] : []);
    snapshots.set(id, {
      draft: structuredClone({ revision, cards, finger, activeTaskId, selectedRunId, selectedFrame,
        ...(nextRunDrafts.length ? { nextRunDrafts: Object.fromEntries(nextRunDrafts) } : {}) }),
      runs: runs.map(({ frames, redoFrames, restoration: _restoration, nextRunDraft: _next, ...header }) => ({
        header, frames, redoFrames, visibleCount: frames.length, redoCount: redoFrames?.length ?? 0,
      })),
    });
  }
  return snapshots;
}

const decoder = new TextDecoder('utf-8', { fatal: true });
async function verifyAssetBytes(bytes: Uint8Array, id: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (await projectAssetSha256(bytes) !== id) throw Error('原始资产校验失败。');
  signal?.throwIfAborted();
  return bytes;
}
async function verifiedAsset(reader: ProjectAssetReader, id: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return verifyAssetBytes(await reader.read(id), id, signal);
}
async function readJson(reader: ProjectAssetReader, id: string, signal?: AbortSignal): Promise<unknown> {
  return JSON.parse(decoder.decode(await verifiedAsset(reader, id, signal)));
}

async function* readFramePages(reader: ProjectAssetReader, ids: readonly string[], signal?: AbortSignal) {
  const transient = (reader as ProjectAssetReader & { readManyTransient?: ProjectAssetReader['readMany'] }).readManyTransient;
  const readBatch = transient ?? reader.readMany;
  // JSON pages do not declare byte sizes in old projects. Try a short transfer
  // group, then fall back to individual assets on byte limits or a damaged page.
  for (let start = 0; start < ids.length; start += 4) {
    signal?.throwIfAborted();
    const group = ids.slice(start, start + 4);
    let parts: Uint8Array[] | undefined;
    if (readBatch && group.length > 1) {
      try { parts = await readBatch.call(reader, group); }
      catch { signal?.throwIfAborted(); }
    }
    const complete = parts?.length === group.length;
    for (const [index, id] of group.entries()) {
      const data = complete && parts?.[index] ? JSON.parse(decoder.decode(await verifyAssetBytes(parts[index], id, signal)))
        : await readJson(reader, id, signal);
      yield { id, data: data as unknown };
    }
  }
}
const stopped = <T extends Omit<FingertipRun, 'frames'>>(run: T): T => {
  if (!fingertipRunLive({ ...run, frames: [] })) return run;
  return { ...run, status: 'stopped', message: '项目保存了当时已接收的帧。',
    ...(run.segments ? { segments: run.segments.map(segment => fingertipRunLive({ ...run, frames: [], status: segment.status })
      ? { ...segment, status: 'stopped' as const } : segment) } : {}) };
};
const loadedPages = new WeakMap<FingertipFrame, { end: FingertipFrame; assetId: string }>();
const framePageSize = (atomCount: number) => Math.max(1, Math.min(32, Math.floor(65536 / Math.max(1, 3 * atomCount))));

async function readRunHeader(reader: ProjectAssetReader, documentId: string, runRow: RunAssets, signal?: AbortSignal) {
  const data = await readJson(reader, runRow.assetId, signal);
  if (!record(data) || data.schema !== 1 && data.schema !== 2 || !ordinal(data.count) ||
      !idRow(data.run) || data.run.id !== runRow.id || !request(data.run.request, documentId, runRow.id) ||
      data.run.taskId !== data.run.request.taskId || data.run.operation !== data.run.request.operation ||
      !status(data.run.status)) throw Error('计算来源身份或格式无效。');
  const count = data.count as number;
  const visibleCount = data.schema === 1 ? count : data.visibleCount;
  if (!ordinal(visibleCount) || Number(visibleCount) > count || !runAttachments(data.run, documentId, runRow.id, count, Number(visibleCount)))
    throw Error('计算段或撤回记录无效。');
  const { restoration: _restoration, nextRunDraft: _next, ...storedRun } = data.run;
  return { header: stopped(storedRun as unknown as RunCapture['header']), count, visibleCount: Number(visibleCount),
    citationFrames: data.citationFrames };
}

async function writeRun(writer: AssetWriter, run: RunCapture, reuse: boolean): Promise<RunAssets> {
  const { header, frames, redoFrames = [], visibleCount, redoCount } = run;
  const count = visibleCount + redoCount, segmented = header.segments !== undefined || header.gestures !== undefined || header.measurements !== undefined;
  const frameAt = (index: number) => index < visibleCount ? frames[index] : redoFrames[index - visibleCount];
  const savedHeader = stopped(header);
  const citationFrames = fingertipCitationIndices(savedHeader, visibleCount).filter(index => {
    const local = frameAt(index);
    return local && !local.pendingObservation && Number.isFinite(local.energyHartree);
  });
  const { assetId } = await writer.write('results', 'fingertip-run.json', JSON.stringify({
    schema: segmented ? 2 : 1, run: savedHeader, count, ...(segmented ? { visibleCount } : {}),
    ...(citationFrames.length ? { citationFrames } : {}),
  }));
  const atomCount = header.request.structure.atoms.length;
  // Keep JSON encoding bounded to a page without limiting the run itself.
  const pageSize = framePageSize(atomCount);
  const frameAssets: string[] = [];
  for (let start = 0; start < count; start += pageSize) {
    const end = Math.min(start + pageSize, count) - 1;
    const first = frameAt(start), last = frameAt(end);
    const known = loadedPages.get(first);
    if (reuse && known?.end === last && writer.hasAsset?.(known.assetId)) {
      frameAssets.push(known.assetId);
      continue;
    }
    const saved = await writer.write('trajectories', 'fingertip-frames.json', JSON.stringify({
      schema: 1, frames: Array.from({ length: end - start + 1 }, (_, index) => frameAt(start + index)),
    }));
    loadedPages.set(first, { end: last, assetId: saved.assetId });
    frameAssets.push(saved.assetId);
  }
  const hasStagedLoading = stagedRequest(header.request) || header.segments?.some(item => stagedRequest(item.request));
  return { id: header.id, assetId, frameAssets, ...(hasStagedLoading ? { hasStagedLoading: true } : {}) };
}

function stagedCard(card: FingertipCard | undefined): boolean {
  return card !== undefined && (card.loadingSchedule !== undefined || card.thermostat !== undefined ||
    card.thermostatTimeConstantFs !== undefined || card.seed !== undefined ||
    card.loads.some(load => load.kind === 'spring' || load.stiffness !== undefined));
}
const stagedRequest = (request: FingertipRequest) => request.loadingSchedule !== undefined || stagedCard(request.card);

/** Scope retained assets and lazy reads to one project owner, including Save As. */
export class WorkspaceFingertipAssets {
  private readonly limitedRuns = new Set<string>();
  private readonly limitedDrafts = new Map<string, number | undefined>();
  private readonly netProtection = new Map<string, boolean>();

  constructor(private index: FingertipAssetIndex, private readonly reader?: ProjectAssetReader) {}

  async requiresFormat24(index: FingertipAssetIndex): Promise<boolean> {
    for (const model of Object.values(index)) {
      for (const run of model.runs) {
        const known = this.netProtection.get(run.assetId);
        if (known === true) return true;
        if (known === false || !this.reader) continue;
        try {
          const required = requiresProjectFormat24(await readJson(this.reader, run.assetId));
          this.netProtection.set(run.assetId, required);
          if (required) return true;
        } catch {
          // The original run reference still owns missing or damaged headers.
        }
      }
    }
    return false;
  }

  async read(documentId: string, initial?: FingertipState, signal?: AbortSignal): Promise<FingertipProjectRestore> {
    for (;;) {
      signal?.throwIfAborted();
      const row = Object.hasOwn(this.index, documentId) ? this.index[documentId] : undefined;
      if (!row) return { issues: [] };
      const result = await this.readModel(documentId, row, initial, signal);
      signal?.throwIfAborted();
      if (row === this.index[documentId]) return result;
    }
  }

  /** Citation export validates only pages with a saved segment witness. It
   * neither hydrates controllers nor reads the full trajectory or redo range. */
  async readCitationFacts(documentIds: readonly string[], signal?: AbortSignal): Promise<{ facts: CitationFact[]; warnings: string[] }> {
    const facts: CitationFact[] = [], warnings: string[] = [];
    if (!this.reader) return { facts, warnings };
    const reader = this.reader, index = this.index;
    for (const documentId of documentIds) {
      if (!Object.hasOwn(index, documentId)) continue;
      for (const run of index[documentId].runs) {
        try {
          const { header, count, visibleCount, citationFrames } = await readRunHeader(reader, documentId, run, signal);
          const fallback = fingertipCitationIndices(header, visibleCount);
          const indices = Array.isArray(citationFrames) && citationFrames.every(item => fallback.includes(item))
            ? [...new Set<number>(citationFrames)] : fallback;
          if (!indices.length) continue;
          const atomCount = header.request.structure.atoms.length, size = framePageSize(atomCount);
          if (run.frameAssets.length !== Math.ceil(count / size)) throw Error('轨迹页分布无法定位引用凭据。');
          const wanted = new Map<number, number[]>();
          for (const frameIndex of indices) {
            const pageIndex = Math.floor(frameIndex / size);
            const prior = wanted.get(pageIndex);
            if (prior) prior.push(frameIndex);
            else wanted.set(pageIndex, [frameIndex]);
          }
          const witnesses: FingertipFrame[] = [];
          for (const [pageIndex, frameIndices] of wanted) {
            try {
              const page = await readJson(reader, run.frameAssets[pageIndex], signal);
              const start = pageIndex * size;
              if (!record(page) || page.schema !== 1 || !Array.isArray(page.frames) ||
                  page.frames.length !== Math.min(size, count - start)) throw Error('引用轨迹页格式无效。');
              for (const frameIndex of frameIndices) {
                const observed = page.frames[frameIndex - start];
                if (!frame(observed, atomCount) || observed.index !== frameIndex ||
                    observed.segmentId !== undefined && !header.segments?.some(segment => segment.id === observed.segmentId &&
                      (observed.gestureId === undefined || segment.request.gestureId === observed.gestureId)))
                  throw Error('引用帧或其所属计算段不匹配。');
                witnesses.push(observed);
              }
            } catch (error) {
              signal?.throwIfAborted();
              warnings.push(`指尖建模 ${run.id} 的部分引用凭据不可读取。${error instanceof Error ? error.message : String(error)}`);
            }
          }
          facts.push(...collectFingertipRunCitationFacts(documentId, { ...header, frames: [] }, witnesses));
        } catch (error) {
          signal?.throwIfAborted();
          warnings.push(`指尖建模 ${run.id} 的引用来源不可读取。${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    if (index !== this.index) return this.readCitationFacts(documentIds, signal);
    return { facts, warnings };
  }

  private async readModel(documentId: string, row: ModelAssets, initial: FingertipState | undefined, signal?: AbortSignal): Promise<FingertipProjectRestore> {
    const reader = this.reader!;
    const issues: WorkspaceRestoreIssue[] = [];
    const issue = (assetId: string, target: string, error: unknown) => {
      issues.push({ assetId, message: `指尖建模${target}读取受限，已保留原资产引用。${error instanceof Error ? error.message : String(error)}` });
    };
    let config: Draft;
    const pendingDrafts = new Map<string, NextRunDraft>();
    try {
      const data = await readJson(reader, row.assetId, signal);
      if (!record(data) || data.schema !== 1 || data.documentId !== documentId || !draft(data.draft)) throw Error('模型草稿身份或格式无效。');
      const { revision, cards, finger, activeTaskId, selectedRunId, selectedFrame } = data.draft;
      config = { revision, finger, activeTaskId, selectedRunId, selectedFrame, cards: cards.map(card =>
        card.integrationStepFs === undefined && card.loadingSchedule === undefined ? {
        ...card, integrationStepFs: FINGERTIP_LEGACY_STEP_LIMIT_FS, legacyOutputAligned: true,
        hydrogenTreatment: card.hydrogenTreatment ?? 'natural',
      } : card) };
      const nextDrafts = data.draft.nextRunDrafts;
      if (nextDrafts !== undefined) {
        const badPendingDraft = (message: string) => {
          this.limitedDrafts.set(row.assetId, config.revision);
          issue(row.assetId, '下次运算草稿', message);
        };
        if (!record(nextDrafts)) badPendingDraft('草稿索引格式无效。');
        else for (const [runId, pending] of Object.entries(nextDrafts)) {
          if (nextRunDraft(pending, runId)) pendingDrafts.set(runId, pending);
          else badPendingDraft(`运行 ${runId} 的草稿格式无效。`);
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      this.limitedDrafts.set(row.assetId, initial?.revision);
      issue(row.assetId, '草稿', error);
      if (!initial) return { issues };
      const { revision, cards, finger, activeTaskId, selectedRunId, selectedFrame } = initial;
      config = { revision, cards, finger, activeTaskId, selectedRunId, selectedFrame };
    }

    const runs: FingertipRun[] = [];
    for (const runRow of row.runs) {
      try {
        const { header, count, visibleCount } = await readRunHeader(reader, documentId, runRow, signal);
        if (!this.netProtection.has(runRow.assetId))
          this.netProtection.set(runRow.assetId, requiresProjectFormat24(header));
        const pendingDraft = header.operation === 'finger' ? undefined : pendingDrafts.get(runRow.id);
        const segments = new Map(header.segments?.map(item => [item.id, item]));
        const frameIds = new Set<string>();
        let frames: FingertipFrame[] = [];
        let failed = false;
        try {
          for await (const { id: assetId, data: page } of readFramePages(reader, runRow.frameAssets, signal)) {
            if (!record(page) || page.schema !== 1 || !Array.isArray(page.frames) || !page.frames.length ||
                frames.length + page.frames.length > count ||
                !page.frames.every(value => frame(value, header.request.structure.atoms.length))) throw Error('轨迹页格式或原子数不匹配。');
            const pageFrames = page.frames as FingertipFrame[];
            if (pageFrames.some((value, i) => {
              const owner = value.segmentId === undefined ? undefined : segments.get(value.segmentId);
              if (value.index !== frames.length + i ||
                  value.segmentId !== undefined && !owner ||
                  value.gestureId !== undefined && owner?.request.gestureId !== value.gestureId ||
                  value.id !== undefined && frameIds.has(value.id)) return true;
              if (value.id !== undefined) frameIds.add(value.id);
              return false;
            })) throw Error('结果帧序号不连续或重复。');
            loadedPages.set(pageFrames[0], { end: pageFrames[pageFrames.length - 1], assetId });
            frames = appendFingertipFrames(frames, pageFrames);
          }
          if (frames.length !== count) throw Error('项目轨迹未包含声明的全部帧。');
        } catch (error) {
          signal?.throwIfAborted();
          this.limitedRuns.add(runRow.assetId);
          failed = true;
          issue(runRow.assetId, '轨迹', error);
        }
        const boundary = Math.min(visibleCount, frames.length);
        const visible = fingertipFrameRange(frames, 0, boundary), redo = failed ? [] : fingertipFrameRange(frames, boundary);
        const gestures = failed ? header.gestures?.slice(0, header.gestureCursor).filter(item => item.endFrame < visible.length) : header.gestures;
        runs.push({ ...header, frames: visible, ...(redo.length ? { redoFrames: redo } : {}),
          ...(pendingDraft ? { nextRunDraft: pendingDraft } : {}),
          ...(failed ? { restoration: 'partial' as const, gestures, gestureCursor: gestures?.length, status: 'failed' as const,
            message: '部分轨迹无法读取，已恢复可用帧。' } : {}) });
        if (pendingDraft) pendingDrafts.delete(runRow.id);
      } catch (error) {
        signal?.throwIfAborted();
        this.limitedRuns.add(runRow.assetId);
        issue(runRow.assetId, '运行来源', error);
      }
    }
    // A pending draft for an unreadable run cannot appear in the view state.
    // Preserve its original asset if another edit later replaces the draft.
    if (pendingDrafts.size) this.limitedDrafts.set(row.assetId, config.revision);
    const selectedRun = runs.find(run => run.id === config.selectedRunId);
    const selectedFrame = selectedRun?.frames.some(frame => frame.index === config.selectedFrame)
      ? config.selectedFrame : selectedRun?.frames.at(-1)?.index ?? 0;
    return {
      state: { ...config, runs, selectedRunId: selectedRun?.id ?? null, selectedFrame,
        fingerEnabled: false, canUndo: (selectedRun?.gestureCursor ?? 0) > 0, canRedo: !!selectedRun?.redoFrames?.length },
      issues,
    };
  }

  async capture(
    ids: ReadonlySet<string>, snapshots: ReadonlyMap<string, DocumentCapture>, writer: AssetWriter,
    reuse: boolean, retain: (id: string) => void, reader = this.reader,
  ): Promise<FingertipAssetIndex> {
    const assets = new Map(Object.entries(this.index).filter(([id]) => ids.has(id)));
    const transferred = new Set<string>();
    const keep = async (id: string, category: 'models' | 'results' | 'trajectories') => {
      if (transferred.has(id)) return;
      if (!reuse && writer.hasAsset?.(id) !== true) {
        if (!reader) throw Error('缺少另存指尖建模原始资产的读取入口，原项目已保留。');
        const bytes = await verifiedAsset(reader, id).catch(error => {
          throw Error('指尖建模原始资产无法完整另存，原项目已保留。', { cause: error });
        });
        if ((await writer.write(category, 'fingertip-original.bin', bytes)).assetId !== id) throw Error('指尖建模资产另存回执与原始内容不一致。');
      }
      transferred.add(id);
      retain(id);
    };
    const keepRun = async (run: RunAssets) => {
      await keep(run.assetId, 'results');
      for (const id of run.frameAssets) await keep(id, 'trajectories');
    };
    for (const [id, saved] of snapshots) {
      if (!ids.has(id)) continue;
      const previous = assets.get(id);
      const priorRuns = new Map(previous?.runs.map(run => [run.id, run]));
      for (const run of saved.runs) {
        if (run.header.request.documentId !== id || run.header.request.runId !== run.header.id)
          throw Error('指尖建模运行不属于保存的模型。');
        const original = priorRuns.get(run.header.id);
        if (original && this.limitedRuns.has(original.assetId)) continue;
        const written = await writeRun(writer, run, reuse);
        if (!this.netProtection.has(written.assetId))
          this.netProtection.set(written.assetId, requiresProjectFormat24(run.header));
        priorRuns.set(written.id, written);
        for (const assetId of [written.assetId, ...written.frameAssets]) { transferred.add(assetId); retain(assetId); }
      }
      const preserveDraft = previous && this.limitedDrafts.has(previous.assetId) &&
        this.limitedDrafts.get(previous.assetId) === saved.draft.revision && !saved.draft.nextRunDrafts;
      let assetId: string;
      if (preserveDraft) assetId = previous.assetId;
      else {
        ({ assetId } = await writer.write('models', 'fingertip-model.json', JSON.stringify({ schema: 1, documentId: id, draft: saved.draft })));
        transferred.add(assetId);
        retain(assetId);
      }
      const archivedDrafts = [...previous?.archivedDrafts ?? []];
      if (previous && previous.assetId !== assetId && this.limitedDrafts.has(previous.assetId) && !archivedDrafts.includes(previous.assetId))
        archivedDrafts.push(previous.assetId);
      const hasNextRunDrafts = preserveDraft ? previous.hasNextRunDrafts : Boolean(saved.draft.nextRunDrafts);
      const hasStagedLoading = (preserveDraft || archivedDrafts.length > 0) && previous?.hasStagedLoading ||
        saved.draft.cards.some(stagedCard) || Object.values(saved.draft.nextRunDrafts ?? {}).some(item => stagedCard(item.card));
      assets.set(id, { assetId, runs: [...priorRuns.values()], ...(archivedDrafts.length ? { archivedDrafts } : {}),
        ...(hasNextRunDrafts ? { hasNextRunDrafts: true } : {}), ...(hasStagedLoading ? { hasStagedLoading: true } : {}) });
    }
    for (const row of assets.values()) {
      await keep(row.assetId, 'models');
      for (const run of row.runs) await keepRun(run);
      for (const id of row.archivedDrafts ?? []) await keep(id, 'models');
    }
    return Object.fromEntries(assets);
  }

  commit(index: FingertipAssetIndex) { this.index = index; }
}
