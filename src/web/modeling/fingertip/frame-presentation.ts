import { DEFAULT_EMPIRICAL_BOND_PARAMETERS } from '../../../core/bond-perception-parameters';
import { validateBondPerceptionIssues, validateBondSemantics } from '../../../core/bond-semantics';
import { sha256Utf8 } from '../../../core/file-identity';
import { canonicalPeriodicBond } from '../../../core/periodic';
import type { Bond, Structure } from '../../../core/types';
import { fingertipFrameRef, fingertipFrameRequest, type FingertipFrame, type FingertipRun } from '../../../modeling/fingertip/contracts';
import { fingertipFrameStructure } from '../../../modeling/fingertip/controller';
import { fingertipFrameSharedPrefix } from '../../../modeling/fingertip/frame-sequence';
import { createChemistryPort } from '../../../modeling/chemistry';
import { EmpiricalFrameBonds, empiricalFrameBondDisplayStructure, empiricalFrameBondDisplayWarnings } from '../../../results/empirical-frame-bonds';
import { assertResultNotAborted, type ResultFrameSummary, type TrajectoryResult } from '../../../results/contracts';
import { inheritPreparedTrajectoryPrefix, preparedTrajectoryView, registerPreparedTrajectoryFrameIdentities,
  registerRetainedTrajectoryFrames, type PreparedTrajectoryView } from '../../../results/prepared-trajectory';

export interface ObservedFingertipFrame {
  run: FingertipRun;
  frame: FingertipFrame;
  structure: Structure;
  warnings: string[];
  bondGraph: 'preview' | 'exact' | 'unavailable';
}
export interface FingertipPlaybackBatch {
  frames: readonly FingertipFrame[];
  view: PreparedTrajectoryView;
}
/** Optional project drawing evidence. The scientific frame remains in the trajectory. */
export interface SavedFingertipFrameGraph {
  schema: 1;
  frameIdentity: string;
  geometrySha256: string;
  sourceGraphSha256: string;
  bonds: Bond[];
  bondSource?: Structure['bondSource'];
  bondPerceptionIssues?: Structure['bondPerceptionIssues'];
}

interface OwnedBatch extends FingertipPlaybackBatch { source: TrajectoryResult; run: FingertipRun }
type FrameDrawing = Pick<ObservedFingertipFrame, 'structure' | 'warnings' | 'bondGraph'>;
type DrawingMetadata = Omit<FrameDrawing, 'structure'> & { key: string };

function drawingIdentity(run: FingertipRun, frame: FingertipFrame) {
  const source = fingertipFrameRequest(run, frame);
  const ref = fingertipFrameRef(run, frame);
  return JSON.stringify([source.documentId, source.modelId, source.sourceKey, source.sourceRevision,
    ref.runId, ref.segmentId, ref.frameId, frame.index]);
}

function frameGeometrySha256(structure: Structure) {
  const cell = structure.cell;
  return sha256Utf8(JSON.stringify([structure.atoms.map(a => [a.id, a.element, a.x, a.y, a.z, a.formalCharge ?? null]),
    structure.charge ?? null, structure.multiplicity ?? null,
    cell ? [cell.vectors, cell.pbc, cell.origin ?? null, cell.pbcProvenance?.kind ?? null] : null]));
}

function frameSourceGraphSha256(structure: Structure) {
  const bonds = structure.bonds?.map(b => [b.a, b.b, b.order, b.image ?? null, b.kind ?? null,
    b.orderKnown ?? null, b.aromatic ?? null, b.fractional ?? null, b.stereo ?? null, b.perception ?? null]);
  return sha256Utf8(JSON.stringify([structure.bondSource ?? null, bonds ?? null]));
}

function drawingBonds(bonds: readonly Bond[]): Bond[] {
  return bonds.map(({ mbo, perception, ...bond }) => ({ ...bond,
    ...(perception && perception !== 'gfn2-mbo' && perception !== 'periodic-gfn2' ? { perception } : {}) }));
}

function bondDistanceSquared(structure: Structure, bond: Bond) {
  const a = structure.atoms[bond.a], b = structure.atoms[bond.b];
  if (!a || !b) return NaN;
  let x = b.x - a.x, y = b.y - a.y, z = b.z - a.z;
  if (bond.image && structure.cell) for (let axis = 0; axis < 3; axis++) {
    const [dx, dy, dz] = structure.cell.vectors[axis], shift = bond.image[axis];
    x += shift * dx; y += shift * dy; z += shift * dz;
  }
  return x * x + y * y + z * z;
}

/** A drag preview only tests the starting edges. It keeps their exact periodic
 * images and never claims new bond orders or chemical connectivity. */
function previewBonds(source: Structure, structure: Structure): Bond[] {
  const { minDistanceFactor, maxDistanceFactor } = DEFAULT_EMPIRICAL_BOND_PARAMETERS;
  const visible: Bond[] = [];
  for (const bond of source.bonds ?? []) {
    const base = bondDistanceSquared(source, bond), current = bondDistanceSquared(structure, bond);
    if (!(base > 0 && current >= base * minDistanceFactor ** 2 && current <= base * maxDistanceFactor ** 2)) continue;
    visible.push({ a: bond.a, b: bond.b, order: 1, orderKnown: false, perception: 'empirical-distance',
      ...(bond.image ? { image: bond.image } : {}), ...(bond.kind ? { kind: bond.kind } : {}) });
  }
  return visible;
}

export function fingertipPreparedPrefix(prepared: readonly FingertipFrame[], current: readonly FingertipFrame[], count = prepared.length) {
  if (count > prepared.length || count > current.length) return false;
  const certified = fingertipFrameSharedPrefix(prepared, current);
  if (certified !== undefined) return certified >= count;
  for (let i = 0; i < count; i++) if (prepared[i] !== current[i]) return false;
  return true;
}

/** Display connectivity is scoped to a run and the exact frame carrying the coordinates. */
export class FingertipFramePresentation {
  private providers = new Map<string, EmpiricalFrameBonds>();
  // The trajectory retains its scientific frames. Keep opportunistic display
  // copies reclaimable until the shared batch takes ownership of their storage.
  private views = new WeakMap<FingertipFrame, DrawingMetadata & { structure: WeakRef<Structure> }>();
  private restoredViews = new WeakMap<FingertipFrame, DrawingMetadata & { structure: Structure }>();
  private pendingDrawings = new WeakMap<FingertipFrame, { key: string; promise: Promise<FrameDrawing> }>();
  private batches = new Map<string, OwnedBatch>();
  private drawingMetadata = new WeakMap<FingertipFrame, DrawingMetadata>();
  private drawingTokens = new WeakMap<FingertipFrame, { key: string; token: object }>();
  private frameSummaries = new WeakMap<FingertipFrame, ResultFrameSummary>();
  private retired = new Set<OwnedBatch>();
  private closing = new Map<OwnedBatch, Promise<void>>();
  private currentRuns?: Map<string, FingertipRun>;
  private disposed = false;

  private current(run: FingertipRun, frame: FingertipFrame, key: string) {
    const actual = this.currentRuns ? this.currentRuns.get(run.id) : run;
    return Boolean(!this.disposed && actual?.frames[frame.index] === frame && drawingIdentity(actual, frame) === key);
  }

  private assertCurrent(run: FingertipRun, frame: FingertipFrame, key: string) {
    if (!this.current(run, frame, key)) throw new DOMException('已切换显示帧。', 'AbortError');
  }

  private batchFrame(batch: OwnedBatch | undefined, frame: FingertipFrame, key: string): batch is OwnedBatch {
    return batch?.frames[frame.index] === frame && drawingIdentity(batch.run, frame) === key;
  }

  cached(run: FingertipRun, frame: FingertipFrame) {
    const key = drawingIdentity(run, frame);
    const batch = this.batches.get(run.id);
    return this.current(run, frame, key) && (Boolean(this.recent(frame, key)) ||
      (this.batchFrame(batch, frame, key) && Boolean(batch.view.get(frame.index))));
  }

  peekSync(run: FingertipRun, frame: FingertipFrame): ObservedFingertipFrame | undefined {
    const key = drawingIdentity(run, frame);
    if (!this.current(run, frame, key)) return undefined;
    const batch = this.batches.get(run.id);
    if (this.batchFrame(batch, frame, key)) {
      const prepared = batch.view.get(frame.index);
      if (prepared) {
        const meta = this.drawingMetadata.get(frame);
        return {
          run,
          frame,
          structure: prepared.structure,
          warnings: meta?.key === key ? meta.warnings : [],
          bondGraph: meta?.key === key ? meta.bondGraph : 'unavailable',
        };
      }
    }
    const cached = this.recent(frame, key);
    if (cached) return { run, frame, ...cached };
    return undefined;
  }

  preview(run: FingertipRun, frame: FingertipFrame): ObservedFingertipFrame {
    this.assertCurrent(run, frame, drawingIdentity(run, frame));
    const structure = fingertipFrameStructure(run, frame, false);
    const source = fingertipFrameRequest(run, frame).structure;
    return { run, frame, warnings: [], bondGraph: 'preview',
      structure: { ...structure, bonds: previewBonds(source, structure), bondSource: undefined } };
  }

  exactFor(run: FingertipRun, frame: FingertipFrame): ObservedFingertipFrame | undefined {
    const key = drawingIdentity(run, frame);
    if (!this.current(run, frame, key)) return;
    const recent = this.recent(frame, key);
    if (recent?.bondGraph === 'exact') return { run, frame, ...recent };
    const batch = this.batches.get(run.id), metadata = this.drawingMetadata.get(frame);
    if (!this.batchFrame(batch, frame, key) || metadata?.key !== key || metadata.bondGraph !== 'exact') return;
    const prepared = batch.view.get(frame.index);
    if (prepared) return { run, frame, structure: prepared.structure, warnings: metadata.warnings, bondGraph: 'exact' };
  }

  async captureExactGraph(run: FingertipRun, frame: FingertipFrame, displayedExact?: Structure,
    guard?: () => void): Promise<SavedFingertipFrameGraph> {
    const key = drawingIdentity(run, frame);
    const check = () => {
      guard?.();
      if (this.disposed || run.frames[frame.index] !== frame || frame.pendingObservation)
        throw Error('所保存的指尖帧已失去原始来源，请重新保存。');
    };
    check();
    const raw = fingertipFrameStructure(run, frame, false);
    const view = displayedExact || this.exactFor(run, frame)?.structure;
    let drawing: Pick<FrameDrawing, 'structure' | 'bondGraph'> | undefined = view && { structure: view, bondGraph: 'exact' };
    const pending = this.pendingDrawings.get(frame);
    if (!drawing && pending?.key === key) {
      try { drawing = await pending.promise; }
      catch (error) { if (!(error instanceof Error) || error.name !== 'AbortError') throw error; }
    }
    if (!drawing) drawing = await this.prepareDrawing(run, frame, key, raw, undefined, check);
    check();
    if (drawing.bondGraph !== 'exact' || !Array.isArray(drawing.structure.bonds))
      throw Error('点击保存时显示的指尖帧未得到精确连接。原项目未覆盖，请重试成键后再保存。');
    const geometrySha256 = frameGeometrySha256(raw);
    if (frameGeometrySha256(drawing.structure) !== geometrySha256)
      throw Error('精确连接与同次保存捕获的指尖帧不一致。原项目未覆盖，请重新保存。');
    const { bonds, bondSource, bondPerceptionIssues } = drawing.structure;
    return { schema: 1, frameIdentity: key, geometrySha256, sourceGraphSha256: frameSourceGraphSha256(raw),
      bonds: structuredClone(drawingBonds(bonds)),
      ...(bondSource ? { bondSource } : {}), ...(bondPerceptionIssues ? { bondPerceptionIssues: structuredClone(bondPerceptionIssues) } : {}) };
  }

  restoreSavedGraph(run: FingertipRun, frame: FingertipFrame, value: unknown): boolean {
    const row = value as Partial<SavedFingertipFrameGraph> | undefined;
    if (this.disposed || !row || row.schema !== 1 || run.frames[frame.index] !== frame || !Array.isArray(row.bonds)) return false;
    const key = drawingIdentity(run, frame), raw = fingertipFrameStructure(run, frame, false);
    if (row.frameIdentity !== key || row.geometrySha256 !== frameGeometrySha256(raw) ||
        row.sourceGraphSha256 !== frameSourceGraphSha256(raw) ||
        row.bondSource !== undefined && !['file', 'drawn', 'inferred'].includes(row.bondSource)) return false;
    const structure = { ...raw, bonds: structuredClone(row.bonds), bondSource: row.bondSource,
      bondPerceptionIssues: structuredClone(row.bondPerceptionIssues) };
    try {
      const seen = new Set<string>();
      for (const bond of structure.bonds) {
        if (!bond || !Number.isInteger(bond.a) || !Number.isInteger(bond.b) || !raw.atoms[bond.a] || !raw.atoms[bond.b] ||
          bond.mbo !== undefined || bond.a === bond.b && !bond.image?.some(Boolean) ||
          bond.image && (!Array.isArray(bond.image) || bond.image.length !== 3 || bond.image.some((i, axis) =>
            !Number.isSafeInteger(i) || i !== 0 && !raw.cell?.pbc[axis]))) return false;
        validateBondSemantics(bond, structure);
        const edge = canonicalPeriodicBond(bond.a, bond.b, bond.image).key;
        if (seen.has(edge)) return false;
        seen.add(edge);
      }
      validateBondPerceptionIssues(structure);
    } catch { return false; }
    this.restoredViews.set(frame, { key, structure, warnings: [], bondGraph: 'exact' });
    return true;
  }

  playback(run: FingertipRun): FingertipPlaybackBatch {
    const previous = this.batches.get(run.id);
    const frames = run.frames;
    if (previous?.frames === frames && previous.run.request === run.request && previous.run.segments === run.segments) return previous;
    const initial = frames[0];
    if (!initial) throw new Error('轨迹暂无可播放的帧。');
    // Borrow the immutable source held by the run. The shared preparation
    // owner, including its memory and paging policy, owns the display copy.
    const raw = (index: number) => fingertipFrameStructure(run, frames[index], false);
    const source: TrajectoryResult = {
      id: run.id, source: { id: run.id, name: run.id, size: 0 }, label: run.id,
      kind: 'trajectory', engine: 'structure', jobIndex: 0, status: 'incomplete', messages: [],
      initialStructure: raw(0),
      frames: frames.map(frame => {
        let summary = this.frameSummaries.get(frame);
        if (!summary) {
          summary = { index: frame.index, sourceFrameIndex: frame.index, sourceLine: 0,
            sourceStep: frame.steps ?? null, time: frame.timeFs === undefined ? null : { value: frame.timeFs, unit: 'fs' },
            energy: frame.energyHartree === null ? null : { value: frame.energyHartree, unit: 'hartree' }, convergence: [] };
          this.frameSummaries.set(frame, summary);
        }
        return summary;
      }),
      getFrame: async (index, signal) => { assertResultNotAborted(signal); return raw(index); },
      dispose() {},
    };
    registerPreparedTrajectoryFrameIdentities(source, frames.map(frame => {
      const key = drawingIdentity(run, frame), known = this.drawingTokens.get(frame);
      if (known?.key === key) return known.token;
      const token = {};
      this.drawingTokens.set(frame, { key, token });
      return token;
    }));
    registerRetainedTrajectoryFrames(source, raw);
    const view = preparedTrajectoryView(source, (_source, warn) => ({
      reuseContract: this,
      prepareFrame: async (structure, index, signal) => {
        const frame = frames[index];
        const key = drawingIdentity(run, frame);
        const drawing = this.recent(frame, key) ?? await this.prepareVisibleDrawing(run, frame, key, structure, signal);
        this.drawingMetadata.set(frame, { key, warnings: drawing.warnings, bondGraph: drawing.bondGraph });
        for (const warning of drawing.warnings) warn(warning);
        this.views.delete(frame);
        return drawing.structure;
      },
    }));
    const batch = { source, frames, view, run };
    if (previous) {
      inheritPreparedTrajectoryPrefix(previous.view, view);
      this.release(previous);
    }
    this.batches.set(run.id, batch);
    return batch;
  }

  retainRuns(runs: readonly FingertipRun[]) {
    this.currentRuns = new Map(runs.map(run => [run.id, run]));
    for (const [id, batch] of this.batches) {
      const frames = runs.find(run => run.id === id)?.frames;
      const sharedCount = Math.min(frames?.length ?? 0, batch.frames.length);
      // Appends and undo/redo preserve the existing frame objects. A replaced
      // tail or a removed run must release the superseded preparation owner.
      if (frames && sharedCount && fingertipPreparedPrefix(batch.frames, frames, sharedCount)) continue;
      this.batches.delete(id);
      this.release(batch);
    }
    for (const [id, provider] of this.providers) if (!runs.some(run => run.id === id)) {
      provider.dispose();
      this.providers.delete(id);
    }
  }

  private recent(frame: FingertipFrame, key: string): FrameDrawing | undefined {
    const cached = this.views.get(frame), structure = cached?.structure.deref();
    if (cached?.key === key && structure) return { structure, warnings: cached.warnings, bondGraph: cached.bondGraph };
    const restored = this.restoredViews.get(frame);
    if (restored?.key === key) return { structure: restored.structure, warnings: restored.warnings, bondGraph: 'exact' };
  }

  async prepare(run: FingertipRun, frame: FingertipFrame, signal?: AbortSignal, retry = false): Promise<ObservedFingertipFrame> {
    signal?.throwIfAborted();
    const key = drawingIdentity(run, frame);
    this.assertCurrent(run, frame, key);
    const batch = this.batches.get(run.id);
    if (this.batchFrame(batch, frame, key)) {
      if (retry) this.views.delete(frame);
      const prepared = retry
        ? await batch.view.retryFrame(frame.index, signal)
        : batch.view.get(frame.index) ?? await batch.view.prioritizePreparation(frame.index, signal ?? new AbortController().signal);
      this.assertCurrent(run, frame, key);
      const meta = this.drawingMetadata.get(frame);
      return { run, frame, structure: prepared.structure, warnings: meta?.key === key ? meta.warnings : [],
        bondGraph: meta?.key === key ? meta.bondGraph : 'unavailable' };
    }
    const cached = this.recent(frame, key);
    if (cached && !(retry && cached.bondGraph !== 'exact')) return { run, frame, ...cached };
    const view = await this.prepareVisibleDrawing(run, frame, key, fingertipFrameStructure(run, frame, false), signal);
    this.assertCurrent(run, frame, key);
    this.views.set(frame, { key, structure: new WeakRef(view.structure), warnings: view.warnings, bondGraph: view.bondGraph });
    return { run, frame, ...view };
  }

  private prepareVisibleDrawing(run: FingertipRun, frame: FingertipFrame, key: string, structure: Structure, signal?: AbortSignal) {
    const promise = this.prepareDrawing(run, frame, key, structure, signal).finally(() => {
      if (this.pendingDrawings.get(frame)?.promise === promise) this.pendingDrawings.delete(frame);
    });
    this.pendingDrawings.set(frame, { key, promise });
    return promise;
  }

  private async prepareDrawing(run: FingertipRun, frame: FingertipFrame, key: string, structure: Structure,
    signal?: AbortSignal, guard = () => this.assertCurrent(run, frame, key)): Promise<FrameDrawing> {
    guard();
    const request = fingertipFrameRequest(run, frame), original = request.structure;
    const exactSource = original.bonds !== undefined && original.cell?.pbcProvenance?.kind !== 'unconfirmed' &&
      original.atoms.every((a, i) => a.x === frame.coordinates[i][0] && a.y === frame.coordinates[i][1] && a.z === frame.coordinates[i][2]);
    if (exactSource) return { structure: { ...structure, bonds: drawingBonds(original.bonds!),
      ...(original.bondPerceptionIssues ? { bondPerceptionIssues: original.bondPerceptionIssues } : {}) },
      warnings: [], bondGraph: 'exact' };
    let provider = this.providers.get(run.id);
    if (!provider) {
      provider = new EmpiricalFrameBonds({ sourceId: run.id, sourceRevision: run.request.sourceRevision,
        port: createChemistryPort(), retainCache: false });
      this.providers.set(run.id, provider);
    }
    // Each frame's coordinate and topology blocks already belong to the sealed
    // run. Freeze the new header so the shared port can return just the graph.
    const source = Object.isFrozen(structure) ? structure : Object.freeze({ ...structure });
    const graph = await provider.resolve(source, frame.index, { signal, immutableSource: true, inheritedSourceGraph: true,
      frameIdentity: key, guard });
    if (graph.status === 'cancelled' || graph.status === 'stale') throw new DOMException('已切换显示帧。', 'AbortError');
    return { structure: empiricalFrameBondDisplayStructure(graph), warnings: empiricalFrameBondDisplayWarnings(graph),
      bondGraph: graph.status === 'inferred' && !graph.preview ? 'exact' : 'unavailable' };
  }

  private close(batch: OwnedBatch) {
    const pending = this.closing.get(batch);
    if (pending) return pending;
    const done = Promise.resolve().then(() => batch.source.dispose())
      .then(() => { this.retired.delete(batch); })
      .finally(() => { this.closing.delete(batch); });
    this.closing.set(batch, done);
    return done;
  }

  private release(batch: OwnedBatch) {
    batch.view.release();
    this.retired.add(batch);
    void this.close(batch).catch(error => console.warn('指尖轨迹预备资源释放失败。', error));
  }

  async dispose() {
    this.disposed = true;
    for (const batch of this.batches.values()) this.release(batch);
    this.batches.clear();
    for (const provider of this.providers.values()) provider.dispose();
    this.providers.clear();
    await Promise.all([...this.retired].map(batch => this.close(batch)));
  }
}
