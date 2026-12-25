import type { AdvancedTaskRecord } from '../../modeling/advanced/contracts';
import type { AdvancedFrameSource } from '../../modeling/advanced/frame-source';
import { makeDocumentStamp } from '../../core/modeling';
import type { Structure } from '../../core/types';
import { fingertipFrameRef, fingertipFrameRequest, type FingertipFrame,
  type FingertipFrameRef, type FingertipRun, type FingertipState } from '../../modeling/fingertip/contracts';
import { fingertipFrameStructure } from '../../modeling/fingertip/controller';
import type { WorkspaceDocumentEntry, WorkspaceRegistry } from '../../modeling/workspace-registry';
import type { PesFrame, PesPathRecord, PesRun } from '../../modeling/pes/contracts';
import { pesRecordedTrajectory, pesResultSeries, pesSeriesForFrame, pesTrajectory } from '../../modeling/pes/result-adapter';
import { structureForPesFrame } from '../../modeling/pes/controller';
import { assertResultNotAborted, type PesResultFrameOrigin, type TrajectoryResult } from '../../results/contracts';
import { trajectoryViewDocument } from '../../results/playback';
import type { PostprocessDocument, PostprocessScientificFileDocument } from '../../results/postprocess-document';
import { postprocessFileJob } from '../../results/postprocess-sources';
import { boundAdvancedCanvasResult, captureAdvancedFrameWithConfirmation } from '../advanced/capture-source';
import type { AnalysisCanvas } from '../results/analysis-canvas';
import type { PublicTrajectoryPlaybackCommand, TrajectoryPlaybackBridge } from '../results/trajectory-playback-bridge';
import type { FrameOwner, FrameToolContext } from './frame-tools';
import { isStageCollectionId, viewTrajectoryCanvas } from './frame-tools';
import { toolError } from './types';

type ViewReceipt = ReturnType<typeof viewTrajectoryCanvas>;
export interface FingertipFrameAccess {
  state: FingertipState;
  submitted?: { run: FingertipRun; frame: FingertipFrame; readonly structure?: Structure };
  readStructure?(run: FingertipRun, frame: FingertipFrame, signal?: AbortSignal): Promise<Structure>;
  snapshot?(reference: FingertipFrameRef, label?: string): unknown;
  view?(command?: PublicTrajectoryPlaybackCommand, requestId?: string, signal?: AbortSignal,
    waitFor?: 'selected' | 'scene', runId?: string): unknown | Promise<unknown>;
}
export interface FrameShellPorts extends Pick<FrameToolContext, 'captureCurrent' | 'extract' | 'derive'> {
  registry: WorkspaceRegistry;
  projectEpoch(): string | number;
  activeTarget(): string | undefined;
  file(id: string): PostprocessScientificFileDocument | undefined;
  fileIds?(): readonly string[];
  binding(id: string): PostprocessDocument | undefined;
  /** Only the viewport that currently owns presentation, including file-owned and legacy players. */
  canvas(id: string): AnalysisCanvas | undefined;
  /** Hidden retained panes may provide an existing stage; this callback never steers their player. */
  retainedCanvas?(id: string): AnalysisCanvas | undefined;
  cursor?(id: string): { resultId: string; frameIndex: number } | undefined;
  fingertip?(id: string): FingertipFrameAccess | undefined;
  warmFingertip?(id: string, signal?: AbortSignal): void | Promise<void>;
  conformerTask?(id: string): AdvancedTaskRecord | undefined;
  resolveTarget?(ref: string): { targetId: string; collectionId?: string } | undefined;
  /** Materialize a real retained run collection without selecting a view or computing. */
  prepareRetainedCollection?(ref: string, signal?: AbortSignal): Promise<{ targetId: string; collectionId: string } | undefined>;
  pesRecord?(targetId: string, recordId: string): { run: PesRun; record: PesPathRecord;
    readFrame(frameId: string, seriesId: string, signal?: AbortSignal): Promise<PesFrame> } | undefined;
  retainedOptimization?(targetId: string, collectionId: string): PesRun | undefined;
  retainedPesRuns?(targetId: string): readonly PesRun[];
  isClosing?(id: string): boolean;
  activate(owner: FrameOwner, frameIndex?: number): void | Promise<void>;
}

export const pesRecordRef = (targetId: string, recordId: string) => JSON.stringify(['es-pes-record-v1', targetId, recordId]);
export function retainedOptimizationCollection(run: PesRun) {
  if(!run.retainTrajectory||run.request.operation!=='opt'||run.workerSettled!==true||
    !['completed','stopped','failed'].includes(run.status)||!run.result?.frames.some(frame=>frame.seriesId==='opt'))return;
  const {groupId,runId}=run.request.runIdentity;
  return {collectionRef:JSON.stringify(['es-retained-opt-v1',groupId,runId]),collectionId:`${runId}:opt`};
}
export function parseOptimizationCollectionRef(ref: string): { groupId: string; runId: string } | undefined {
  if(!ref.startsWith('["es-retained-opt-v1",'))return;
  let value:unknown;
  try{value=JSON.parse(ref);}catch{throw Error('保留优化集合引用无效。');}
  if(!Array.isArray(value)||value.length!==3||typeof value[1]!=='string'||typeof value[2]!=='string')throw Error('保留优化集合引用无效。');
  return {groupId:value[1],runId:value[2]};
}

export function retainedPesSeriesCollections(run: PesRun) {
  if (!run.workerSettled || !run.result?.frames.length || run.request.operation === 'opt') return [];
  const { groupId, runId } = run.request.runIdentity;
  return pesResultSeries(run).map(series => ({
    ...series, seriesId: series.id, collectionId: `${runId}:${series.id}`,
    collectionRef: JSON.stringify(['es-pes-series-v1', groupId, runId, series.id]),
  }));
}

export function parsePesSeriesCollectionRef(ref: string): { groupId: string; runId: string; seriesId: string } | undefined {
  if (!ref.startsWith('["es-pes-series-v1",')) return;
  let value: unknown;
  try { value = JSON.parse(ref); } catch { throw Error('保留势能面序列引用无效。'); }
  if (!Array.isArray(value) || value.length !== 4 || value.slice(1).some(id => typeof id !== 'string' || !id.trim()))
    throw Error('保留势能面序列引用无效。');
  return { groupId: value[1], runId: value[2], seriesId: value[3] };
}
export const conformerRunCollectionId = (runId: string) => `${runId}:retained`;
export const conformerRunCollectionRef = (taskId: string, runId: string) => JSON.stringify(['es-conformer-run-v1', taskId, runId]);
export function parseConformerRunCollectionRef(ref: string): { taskId: string; runId: string } | undefined {
  if (!ref.startsWith('["es-conformer-run-v1",')) return;
  let value: unknown;
  try { value = JSON.parse(ref); } catch { throw Error('保留构象运行集合引用无效。'); }
  if (!Array.isArray(value) || value.length !== 3 || value[0] !== 'es-conformer-run-v1' ||
    typeof value[1] !== 'string' || !value[1].trim() || typeof value[2] !== 'string' || !value[2].trim())
    throw Error('保留构象运行集合引用无效。');
  return { taskId: value[1], runId: value[2] };
}
function namedScientificCollection(ref: string) {
  if (!ref.startsWith('["es-pes-record-v1",') && !ref.startsWith('["es-file-job",') &&
      !ref.startsWith('["es-fingertip-collection-v1",')) return undefined;
  let value: unknown;
  try { value = JSON.parse(ref); } catch { throw Error('科学集合引用无效。'); }
  if (!Array.isArray(value) || value.length !== 3 || typeof value[1] !== 'string' || typeof value[2] !== 'string')
    throw Error('科学集合引用无效。');
  return { targetId: value[1] as string, collectionId: value[2] as string,
    kind: value[0] === 'es-file-job' ? 'file-job' as const :
      value[0] === 'es-fingertip-collection-v1' ? 'fingertip' as const : 'pes-record' as const };
}

export const fingertipCollectionRef = (targetId: string, runId: string) => JSON.stringify(['es-fingertip-collection-v1', targetId, runId]);
const fingertipResultDocument = (entry: WorkspaceDocumentEntry | undefined) =>
  entry?.fingertipGroup?.role === 'trajectory' || entry?.fingertipGroup?.role === 'finger';

function samePesOwner(a?: PesResultFrameOrigin, b?: PesResultFrameOrigin) {
  return !!a && !!b && a.groupId === b.groupId && a.nodeId === b.nodeId && a.taskId === b.taskId && a.runId === b.runId && a.recordId === b.recordId;
}
function samePesRecord(a?: PesResultFrameOrigin, b?: PesResultFrameOrigin) {
  return !!a?.recordId && samePesOwner(a, b);
}

function sameSource(base: TrajectoryResult, view: TrajectoryResult): boolean {
  return base.source.id === view.source.id && base.source.sha256 === view.source.sha256
    && base.source.size === view.source.size && base.jobIndex === view.jobIndex;
}

function displayedFrameIndex(canvas: AnalysisCanvas | undefined, result: TrajectoryResult) {
  if (canvas?.result !== result) return undefined;
  if (canvas.readSubmittedScientificFrame) {
    const submitted = canvas.readSubmittedScientificFrame();
    return submitted?.result === result ? submitted.index : undefined;
  }
  return canvas.scientificFrameReady === false ? undefined : canvas.frameIndex;
}

function displayedPesOrigin(canvas?: AnalysisCanvas) {
  const result = canvas?.result;
  if (!result) return undefined;
  const index = displayedFrameIndex(canvas, result);
  return index === undefined ? undefined : result.frames[index]?.pesOrigin;
}

function selectedIndex(entry: WorkspaceDocumentEntry, result: TrajectoryResult, canvas?: AnalysisCanvas, cursor?: { resultId: string; frameIndex: number }) {
  if (canvas?.result === result) return displayedFrameIndex(canvas, result);
  if (entry.trajectory && entry.legacyResult === result) {
    const index = entry.trajectory.frameIds.indexOf(entry.trajectory.currentFrameId);
    return index < 0 ? undefined : index;
  }
  if (cursor?.resultId === result.id) return cursor.frameIndex;
  return result.frames.length === 1 ? 0 : undefined;
}

function sameOwner(a: FrameOwner, b: FrameOwner) {
  return a.targetId === b.targetId && a.document.id === b.document.id && a.documentEpoch === b.documentEpoch
    && a.document.revision === b.document.revision && a.sourceEpoch === b.sourceEpoch
    && a.collection?.revision === b.collection?.revision && a.result === b.result;
}

const viewObservationMs = 1200;
const viewObservationStepMs = 25;
function waitForViewportTick(signal?: AbortSignal) {
  signal?.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, viewObservationStepMs);
    const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(signal?.reason); };
    signal?.addEventListener('abort', abort, { once: true });
  });
}

/** Frame targets use scientific owner versions. Viewport identity and cursor are independent. */
export function createFrameShell(getPorts: () => FrameShellPorts): FrameToolContext {
  const objectIds = new WeakMap<object, string>();
  const conformerIndex = new WeakMap<AdvancedTaskRecord, Map<string, AdvancedFrameSource>>();
  const fileDocuments = new WeakMap<TrajectoryResult, ReturnType<typeof trajectoryViewDocument>>();
  const recordResults = new WeakMap<PesPathRecord, TrajectoryResult>();
  const seriesResults = new WeakMap<NonNullable<PesRun['result']>, Map<string, TrajectoryResult>>();
  const nativeSeriesFrames = new WeakMap<NonNullable<PesRun['result']>, Map<string,PesFrame>>();
  const fingertipResults = new WeakMap<FingertipRun, { frames: FingertipFrame[]; result: TrajectoryResult }>();
  const conformerAliases = new Map<string,{targetId:string;collectionId:string}>();
  let aliasEpoch: ReturnType<FrameShellPorts['projectEpoch']>|undefined;
  let projectionCache = new WeakMap<object, { epoch: string; versions: Map<string, TrajectoryResult> }>();
  let projectEpoch: string | number | undefined;

  function token(object: object) {
    let id = objectIds.get(object);
    if (!id) { id = crypto.randomUUID(); objectIds.set(object, id); }
    return id;
  }
  function conformerFrames(task: AdvancedTaskRecord) {
    let frames = conformerIndex.get(task);
    if (!frames) {
      frames = new Map();
      for (const frame of task.guessFrames) frames.set(frame.id, frame.source);
      for (const run of task.runs) for (const frame of run.frames) frames.set(frame.id, frame.source);
      conformerIndex.set(task, frames);
    }
    return frames;
  }
  function assertCollection(result: TrajectoryResult | undefined, targetId: string, requested?: string) {
    if (requested && !result) throw toolError('collection_unavailable', '指定轨迹集合已关闭、未准备或来源已变化。', {
      targetId, collectionId: requested, committed: false,
      recovery: { tool: 'es_targets', arguments: { kind: 'collection' } },
    });
    return result;
  }
  function collectionFor(targetId: string, result: TrajectoryResult, sourceRevision: string, collectionId = result.id, stageId?: string) {
    return { ownerId: targetId, collectionId, sourceId: result.source.id, sourceGeneration: 0,
      revision: sourceRevision, stageId: stageId ?? (result.stages?.length === 1 ? result.stages[0].id : result.frames[0]?.stageId ?? 'trajectory') };
  }

  function fingertipCoordinates(run: FingertipRun, frame: FingertipFrame, observation?: Structure): Structure {
    const raw = fingertipFrameStructure(run, frame, false);
    if (!observation) return raw;
    if (raw.atoms.length !== observation.atoms.length ||
        raw.atoms.some((atom, index) => atom.id !== observation.atoms[index].id || atom.element !== observation.atoms[index].element))
      throw Error('指尖轨迹的显示键图与原始帧原子身份不符。');
    return { ...raw, bonds: observation.bonds, bondPerceptionIssues: observation.bondPerceptionIssues };
  }

  function submittedFingertipStructure(entry: WorkspaceDocumentEntry, run: FingertipRun, frame: FingertipFrame) {
    const ports = getPorts();
    if (ports.activeTarget() !== entry.id) return;
    const held = ports.registry.getSnapshot().documents.find(document => document.id === entry.id);
    if (held?.epoch !== entry.epoch) return;
    const submitted = ports.fingertip?.(entry.id)?.submitted;
    // Never retain a getter from a previous viewport submission in the raw
    // collection. Compare the retained frame object before invoking it.
    if (submitted?.run.id === run.id && submitted.frame === frame) return submitted.structure;
  }

  function fingertipOwner(entry: WorkspaceDocumentEntry, access: FingertipFrameAccess | undefined,
    epoch: string | number, requested: string | undefined, required: boolean): FrameOwner | undefined {
    const state = access?.state;
    if (!required && !requested && !access?.submitted) return;
    const runId = requested ?? access?.submitted?.run.id ?? state?.selectedRunId ??
      (state?.runs.length === 1 ? state.runs[0].id : undefined);
    const run = state?.runs.find(candidate => candidate.id === runId && candidate.request.documentId === entry.id);
    if (!run && !required) return;
    let retained = run && fingertipResults.get(run);
    if (run && !retained) {
      const frames = run.frames.filter(frame => !frame.pendingObservation);
      if (frames.length) {
        const result: TrajectoryResult = {
          id: run.id, label: entry.label, source: { id: run.id, name: entry.label, size: 0 },
          kind: 'trajectory', engine: 'structure', jobIndex: 0,
          status: run.status === 'completed' || run.status === 'failed' ? run.status : 'incomplete', messages: [],
          get initialStructure() { return fingertipFrameStructure(run, frames[0], false); },
          frames: frames.map((frame, index) => ({
            index, sourceFrameIndex: frame.index, sourceLine: 0, stageId: fingertipFrameRef(run, frame).segmentId,
            sourceStep: frame.steps ?? null, convergence: [],
            energy: frame.energyHartree === null ? null : { value: frame.energyHartree, unit: 'hartree' },
            ...(frame.energyHartree !== null && { energyQuantity: 'potential' as const }),
            time: frame.timeFs === undefined ? null : { value: frame.timeFs, unit: 'fs' },
          })),
          async getFrame(index, signal) {
            assertResultNotAborted(signal);
            const frame = frames[index];
            if (!frame) throw Error('指尖轨迹没有指定帧。');
            return fingertipCoordinates(run, frame, submittedFingertipStructure(entry, run, frame));
          },
          dispose() {},
        };
        retained = { frames, result };
        fingertipResults.set(run, retained);
      }
    }
    if (!run || !retained) throw toolError('FINGERTIP_FRAME_UNAVAILABLE', '此指尖轨迹暂无可读取的已接收科学帧。', {
      targetId: entry.id, runId, committed: false,
      recovery: { tool: 'es_fingertip_read', arguments: { modelRef: entry.id, ...(runId && { runId }) } },
    });
    const { frames, result } = retained, document = entry.store.getSnapshot();
    const submitted = access?.submitted;
    const current = submitted?.run.id === run.id ? frames.indexOf(submitted.frame) : -1;
    const revision = JSON.stringify([epoch, entry.epoch, run.id, run.request.sourceKey]);
    return {
      targetId: entry.id, document, documentEpoch: entry.epoch, sourceEpoch: revision, label: entry.label,
      result, collection: collectionFor(entry.id, result, revision, run.id, 'fingertip'),
      collectionRef: fingertipCollectionRef(entry.id, run.id), currentIndex: current < 0 ? undefined : current,
      fingertip: {
        sourceRevision: run.request.sourceRevision, taskId: run.taskId,
        sourceFrame: index => frames[index] && fingertipFrameRef(run, frames[index]),
        snapshot: access?.snapshot,
      },
      async readAdvancedFrame(index, signal) {
        const frame = frames[index];
        if (!frame) return;
        signal?.throwIfAborted();
        const observed = submittedFingertipStructure(entry, run, frame) ?? await access?.readStructure?.(run, frame, signal);
        signal?.throwIfAborted();
        const request = fingertipFrameRequest(run, frame);
        const structure = fingertipCoordinates(run, frame, observed);
        const ref = fingertipFrameRef(run, frame);
        const frozen = { canonical: true as const, frozenAtomIds: request.frozenAtomIds,
          coordinates: request.constraints.filter(row => row.action === 'freeze') };
        const actual = { ...document, draft: { ...document.draft, structure }, sharedConstraints: frozen };
        return captureAdvancedFrameWithConfirmation(structure, {
          documentId: entry.id, documentEpoch: entry.epoch, revision: document.revision, sourceId: run.id,
          sourceRevision: request.sourceKey, runId: run.id, taskId: run.taskId, collectionId: run.id,
          stageId: ref.segmentId, sourceFrameIndex: frame.index, frameId: ref.frameId,
        }, makeDocumentStamp(actual), entry.label, frozen,
        Number.isSafeInteger(request.charge) && Number.isSafeInteger(request.multiplicity)
          && structure.charge === request.charge && structure.multiplicity === request.multiplicity);
      },
    };
  }
  function pickResult(target: object, epoch: string, base: TrajectoryResult | undefined, displayed: TrajectoryResult | undefined,
    requested?: string, alternateId?: string) {
    let cache = projectionCache.get(target);
    if (cache?.epoch !== epoch) {
      cache = { epoch, versions: new Map() };
      projectionCache.set(target, cache);
    }
    if (displayed && displayed !== base) cache.versions.set(displayed.id, displayed);
    if (!requested) return displayed ?? base;
    if (requested === base?.id || requested === alternateId) return base;
    return cache.versions.get(requested);
  }

  function stageTarget(ports: FrameShellPorts, ref: string) {
    const documents = new Set(ports.registry.getSnapshot().documents.map(entry => entry.id));
    const ids = new Set(documents);
    for (const id of ports.fileIds?.() ?? []) ids.add(id);
    const active = ports.activeTarget();
    if (active) ids.add(active);
    const matches = [...ids].filter(id => {
      if (ports.isClosing?.(id)) return false;
      const file = ports.file(id);
      const entry = !file && documents.has(id) ? ports.registry.document(id) : undefined;
      const visible = ports.canvas(id), retained = ports.retainedCanvas?.(id);
      if (visible?.result?.id !== ref && retained?.result?.id !== ref && file?.displayResult?.id !== ref
        && !file?.output.source.jobs.some(job => job.id === ref) && entry?.result?.id !== ref
        && entry?.legacyResult?.id !== ref && ports.binding(id)?.result?.id !== ref
        && !(file && projectionCache.get(file)?.versions.has(ref)) && !(entry && projectionCache.get(entry)?.versions.has(ref))) return false;
      try {
        // Recheck the live owner and source version. A display ID alone cannot establish ownership.
        return owner(id, ref).collection?.collectionId === ref;
      } catch { return false; }
    });
    if (matches.length === 1) return { targetId: matches[0], collectionId: ref };
    throw toolError(matches.length ? 'collection_conflict' : 'collection_unavailable',
      matches.length ? '多个对象拥有同名阶段集合，请同时提供确切的 targetRef。' : '这个阶段集合已关闭、未准备或来源已变化。', {
        collectionRef: ref, candidateTargets: matches, committed: false,
        recovery: { tool: 'es_targets', arguments: { kind: 'collection' } },
      });
  }

  function locate(ports: FrameShellPorts, targetId?: string, collectionId?: string) {
    if (aliasEpoch!==ports.projectEpoch()) { aliasEpoch=ports.projectEpoch(); conformerAliases.clear(); }
    const input = targetId ?? ports.activeTarget();
    if (!input) throw Error('当前窗口没有结构或科学来源。');
    const named = namedScientificCollection(input);
    const knownOwner = ports.registry.getSnapshot().documents.some(row => row.id === input) || !!ports.file(input);
    const retained = conformerAliases.get(input);
    const exact = named ?? retained ?? (parsePesSeriesCollectionRef(input) || parseOptimizationCollectionRef(input) ? ports.resolveTarget?.(input) : undefined)
      ?? (!knownOwner && isStageCollectionId(input) ? stageTarget(ports, input) : undefined);
    const found = exact ?? (knownOwner ? undefined : ports.resolveTarget?.(input));
    if (exact?.collectionId && collectionId && exact.collectionId !== collectionId)
      throw toolError('collection_conflict', '对象引用与指定科学集合不一致。', {
        targetRef: input, collectionId, expectedCollectionId: exact.collectionId, committed: false,
        recovery: { tool: 'frames_select', arguments: { targetRef: input } },
      });
    return { targetId: found?.targetId ?? input, collectionId: collectionId ?? found?.collectionId, kind: named?.kind };
  }

  function selectedPesRecord(ports: FrameShellPorts, targetId: string, collectionId?: string) {
    const canvas = ports.canvas(targetId) ?? ports.retainedCanvas?.(targetId);
    const selectedId = canvas?.result?.frames[canvas.frameIndex ?? 0]?.pesOrigin?.recordId;
    const id = collectionId ?? selectedId;
    return id ? ports.pesRecord?.(targetId, id) : undefined;
  }

  function seriesResult(run: PesRun, seriesId: string, projection?: TrajectoryResult) {
    const native = run.result;
    if (!native) return;
    let versions = seriesResults.get(native);
    if (!versions) { versions = new Map(); seriesResults.set(native, versions); }
    const resultId=projection?.id??`${run.request.id}:${seriesId}`;
    const cached = versions.get(resultId);
    if (cached) return cached;
    const adapted = pesTrajectory(run, seriesId);
    if (adapted?.seriesId !== seriesId) return;
    const base=adapted.result;
    if(projection){
      const prefix=`${base.id}:stage:`;
      const indices=projection.id===base.id?base.frames.map(frame=>frame.index):
        base.stages?.find(stage=>projection.id===prefix+stage.id)?.frameIndices;
      if(indices?.length!==projection.frames.length||indices.some((source,index)=>{
        const original=base.frames[source]?.pesOrigin,shown=projection.frames[index]?.pesOrigin;
        return !samePesOwner(original,shown)||original?.seriesId!==shown?.seriesId||original?.frameId!==shown?.frameId;
      }))return;
    }
    const membership=projection??base;
    let frames=nativeSeriesFrames.get(native);
    if(!frames){frames=new Map(native.frames.map(frame=>[JSON.stringify([frame.seriesId,frame.id]),frame]));nativeSeriesFrames.set(native,frames);}
    const nativeFrames=frames;
    // The renderer disposes its own projection on tab/series changes. Retain
    // only the native frame membership and scientific reader here.
    const result: TrajectoryResult = { ...membership,
      async getFrame(index,signal) {
        signal?.throwIfAborted();
        const origin = membership.frames[index]?.pesOrigin;
        const frame = origin && nativeFrames.get(JSON.stringify([origin.seriesId,origin.frameId]));
        if (!frame) throw Error('该科学帧已不在保留的势能面序列中。');
        return structureForPesFrame(run.request.structure,frame);
      },
      dispose() {},
    };
    versions.set(resultId,result);
    return result;
  }

  function retainedSeries(ports: FrameShellPorts,target: string,requested: string|undefined,canvas?:AnalysisCanvas) {
    if (!requested && !canvas?.result?.frames[0]?.pesOrigin) return;
    const shown = canvas?.result, origin = shown?.frames[0]?.pesOrigin;
    for (const run of ports.retainedPesRuns?.(target) ?? []) {
      if (!run.result || (requested ? !requested.startsWith(run.request.id+':') : run.request.id!==origin?.runId)) continue;
      const previous=requested&&seriesResults.get(run.result)?.get(requested);
      if(previous)return {run,result:previous};
      const collections = retainedPesSeriesCollections(run);
      if (requested) {
        const item=collections.find(row=>row.collectionId===requested);
        const result=item&&seriesResult(run,item.seriesId);
        if (result) return { run, result };
      } else if (origin && !origin.recordId && run.request.id === origin.runId) {
        const seriesId=pesSeriesForFrame(run,origin.frameId);
        if (!seriesId || !collections.some(row=>row.seriesId===seriesId)) continue;
        const result=seriesResult(run,seriesId,shown);
        if (result) return { run, result };
      }
    }
  }

  function prepareOwner(targetId?: string, collectionId?: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const ports = getPorts(), epoch = ports.projectEpoch();
    const retained = targetId && parseConformerRunCollectionRef(targetId);
    if (retained) {
      if (collectionId && collectionId !== conformerRunCollectionId(retained.runId)) throw Error('对象引用与指定保留运行集合不一致。');
      if (!ports.prepareRetainedCollection) throw Error('当前窗口尚未接入保留构象集合。');
      return ports.prepareRetainedCollection(targetId!, signal).then(prepared => {
        signal?.throwIfAborted();
        if (getPorts().projectEpoch() !== epoch) throw Error('准备期间所属项目已变化。');
        if (!prepared || prepared.collectionId !== conformerRunCollectionId(retained.runId)) throw Error('保留构象运行已关闭或集合尚不可用。');
        // Read the actual registered owner now. A callback receipt alone cannot
        // make a missing, replaced or unrelated collection available.
        const current = owner(prepared.targetId, prepared.collectionId);
        if (!current.result || current.collection?.collectionId !== prepared.collectionId) throw Error('保留构象集合尚未由工作台实际接管。');
        conformerAliases.set(targetId!,prepared);
        return prepared;
      });
    }
    const target = locate(ports, targetId, collectionId);
    if (ports.isClosing?.(target.targetId)) throw Error('目标正在关闭。');
    const entry = ports.registry.getSnapshot().documents.find(row => row.id === target.targetId);
    if (entry && ports.warmFingertip && (target.kind === 'fingertip' || fingertipResultDocument(entry))) {
      return Promise.resolve(ports.warmFingertip(entry.id, signal)).then(() => {
        signal?.throwIfAborted();
        if (getPorts().projectEpoch() !== epoch || getPorts().registry.document(entry.id).epoch !== entry.epoch)
          throw Error('读取期间指尖轨迹的所属文档已变化。');
        const current = owner(entry.id, target.collectionId);
        if (!current.fingertip || !current.collection) throw Error('准备期间指尖轨迹来源已变化。');
        return { targetId: entry.id, collectionId: current.collection.collectionId };
      });
    }
    const selected = selectedPesRecord(ports, target.targetId, target.collectionId);
    if (target.kind === 'pes-record' && !selected) throw Error('指定的原生路径轮已关闭或不属于此节点。');
    const first = selected?.record.frames[0];
    if (!selected || !first) return;
    const prepared = { targetId: target.targetId, collectionId: selected.record.id };
    if (recordResults.has(selected.record)) return prepared;
    return selected.readFrame(first.id, first.seriesId, signal).then(frame => {
      signal?.throwIfAborted();
      const latest = getPorts();
      if (latest.projectEpoch() !== epoch || latest.pesRecord?.(target.targetId, selected.record.id)?.record !== selected.record)
        throw Error('读取期间路径轮的所有者或版本已变化。');
      if (!recordResults.has(selected.record)) recordResults.set(selected.record, pesRecordedTrajectory(selected.run, selected.record, frame, selected.readFrame));
      return prepared;
    });
  }

  function owner(targetId?: string, requestedCollection?: string): FrameOwner {
    const ports = getPorts(), epoch = ports.projectEpoch();
    if (projectEpoch !== epoch) { projectEpoch = epoch; projectionCache = new WeakMap(); }
    const located = locate(ports, targetId, requestedCollection);
    const target = located.targetId;
    requestedCollection = located.collectionId;
    if (ports.isClosing?.(target)) throw Error('目标正在关闭。');
    const activeCanvas = ports.canvas(target);
    const candidateCanvas = activeCanvas ?? ports.retainedCanvas?.(target);
    const canvas = candidateCanvas?.displayOnlySourcePreview ? undefined : candidateCanvas;
    const file = ports.file(target);
    if (located.kind === 'file-job' && !file) throw Error('指定的文件来源已关闭。');
    if (file) {
      const chosen = requestedCollection && file.output.source.jobs.find(job => job.id === requestedCollection);
      if (located.kind === 'file-job' && !chosen) throw Error('指定的 Job 已关闭或来源已变化。');
      if (chosen && (chosen.kind === 'diagnostic' || !chosen.frames.length)) throw Error('所选文件 Job 没有完整科学结构。');
      const selectedJob = postprocessFileJob(file.output.source);
      const declaredJob = chosen || selectedJob;
      const outputJob = declaredJob && { id: declaredJob.id, index: declaredJob.jobIndex,
        sourceId: file.output.source.identity.id, sourceRevision: file.output.source.identity.sha256 };
      const displayedBase = file.displayResult;
      const fileToken = token(file), fileSourceEpoch = JSON.stringify([epoch, fileToken, displayedBase ? token(displayedBase) : null]);
      const displayed = displayedBase && canvas?.result && sameSource(displayedBase, canvas.result) ? canvas.result : undefined;
      const picked = chosen || pickResult(file, fileSourceEpoch, displayedBase, displayed, requestedCollection);
      const candidate = assertCollection(picked, target, requestedCollection);
      if (!candidate) throw Error('当前科学文件的作业没有可靠的完整结构。');
      const exactJob = declaredJob && declaredJob.kind !== 'diagnostic' && candidate.id === declaredJob.id ? declaredJob : undefined;
      const result = exactJob ?? candidate;
      const fileEpoch = exactJob ? file.id : fileToken;
      const sourceEpoch = exactJob ? JSON.stringify([epoch, file.id, file.output.source.identity.sha256, token(result)]) : fileSourceEpoch;
      let viewDocument = fileDocuments.get(result);
      if (!viewDocument) {
        viewDocument = trajectoryViewDocument(result, result.initialStructure, 0);
        fileDocuments.set(result, viewDocument);
      }
      const document = { ...viewDocument, id: file.id };
      return {
        targetId: target, document, documentEpoch: fileEpoch, sourceEpoch, result, outputJob, selectOutputJob: !!exactJob,
        label: file.output.source.identity.name, collection: collectionFor(target, result, token(result)),
        currentIndex: displayedFrameIndex(activeCanvas,result),
      };
    }

    const entry = ports.registry.document(target);
    const access = ports.fingertip?.(target);
    const isFingertip = located.kind === 'fingertip' || fingertipResultDocument(entry);
    const finger = fingertipOwner(entry, access, epoch, requestedCollection, isFingertip);
    if (finger) return finger;
    const optimization = requestedCollection && ports.retainedOptimization?.(target,requestedCollection);
    const retained = optimization ? {run:optimization,result:seriesResult(optimization,'opt')} :
      entry.pesGroup ? retainedSeries(ports,target,requestedCollection,canvas) : undefined;
    if(retained){
      const {run,result}=retained;
      if(!result)throw Error('保留的势能面轨迹不可用。');
      const visible=displayedPesOrigin(activeCanvas);
      const index=visible&&samePesOwner(result.frames[0]?.pesOrigin,visible)?result.frames.findIndex(frame=>frame.pesOrigin?.frameId===visible.frameId):-1;
      let snapshot=fileDocuments.get(result);
      if(!snapshot){snapshot=trajectoryViewDocument(result,result.initialStructure,0);fileDocuments.set(result,snapshot);}
      return {targetId:target,document:{...snapshot,id:entry.id,revision:run.source.revision},documentEpoch:entry.epoch,retainedPesSeries:true,
        sourceEpoch:JSON.stringify([epoch,entry.epoch,run.request.id,token(result)]),label:result.label,result,
        collection:collectionFor(target,result,token(result)),currentIndex:index<0?undefined:index};
    }
    const record = selectedPesRecord(ports, target, requestedCollection);
    const recordResult = record && recordResults.get(record.record);
    if (recordResult) {
      const pes = recordResult.frames[0].pesOrigin!;
      const visible = displayedPesOrigin(activeCanvas);
      const index = samePesRecord(pes, visible)
        ? recordResult.frames.findIndex(frame => frame.pesOrigin?.frameId === visible?.frameId) : -1;
      let snapshot = fileDocuments.get(recordResult);
      if (!snapshot) {
        snapshot = trajectoryViewDocument(recordResult, recordResult.initialStructure, 0);
        fileDocuments.set(recordResult, snapshot);
      }
      return {
        targetId: target, document: { ...snapshot, id: entry.id, revision: entry.store.getSnapshot().revision }, documentEpoch: entry.epoch,
        sourceEpoch: JSON.stringify([epoch, entry.epoch, pes.runId, pes.recordId, token(recordResult)]),
        label: recordResult.label, result: recordResult,
        collection: collectionFor(target, recordResult, token(recordResult), pes.recordId),
        currentIndex: index < 0 ? undefined : index,
      };
    }
    if (record && requestedCollection) throw Error('路径轮正在准备。');
    const document = entry.store.getSnapshot();
    const analysisAvailable = ports.registry.analysisAvailable(target);
    const binding = analysisAvailable ? ports.binding(target) : undefined;
    const registered = entry.result ?? (analysisAvailable ? entry.legacyResult ?? binding?.result ?? entry.analysisBinding?.result : undefined);
    const separatePes = entry.pesGroup && !registered && canvas?.result && !canvas.displayOnlySourcePreview ? canvas.result : undefined;
    const displayed = canvas?.result && (registered && sameSource(registered, canvas.result) || boundAdvancedCanvasResult(binding, canvas) || separatePes)
      ? canvas.result : undefined;
    const base = registered ?? separatePes;
    const sourceEpoch = JSON.stringify([epoch, entry.epoch, entry.sourceEpoch, base ? token(base) : null, binding ? token(binding) : null]);
    const result = assertCollection(pickResult(entry, sourceEpoch, base, displayed, requestedCollection, entry.trajectory?.identity.collectionId), target, requestedCollection);
    if (!result && (entry.result || entry.legacyResult || entry.trajectory))
      throw Error('当前结果因模型来源已修改而不可用。');
    if (!result && (entry.store.hasTransaction?.() || entry.store.isRuntimeSessionActive?.()
      || ['starting', 'running', 'pausing', 'paused', 'stopping'].includes(entry.runtime.phase))) throw Error('当前模型正在运行或编辑，请先结束后读取完整结构。');
    const conformer = result && entry.trajectory && entry.legacyResult === result ? entry.trajectory : undefined;
    const task = conformer && ports.conformerTask?.(conformer.identity.taskId);
    const originalFrames = task ? conformerFrames(task) : undefined;
    const output = binding?.output?.source;
    const resultJob = result && output && [output.result, ...output.results].find(job =>
      job.jobIndex === result.jobIndex && job.source.id === result.source.id);
    const outputJob = resultJob && { id: resultJob.id, index: resultJob.jobIndex,
      sourceId: resultJob.source.id, sourceRevision: resultJob.source.sha256 };
    return {
      targetId: target, document, documentEpoch: entry.epoch, sourceEpoch, label: entry.label, result, outputJob,
      collection: result && collectionFor(target, result, token(result), conformer?.identity.collectionId, conformer?.identity.stageId),
      currentIndex: result && selectedIndex(entry, result, canvas, ports.cursor?.(target)),
      ...(conformer && originalFrames ? { advancedFrame: (index: number) => originalFrames.get(conformer.frameIds[index]) } : {}),
    };
  }

  function nativeCanvas(expected: FrameOwner): AnalysisCanvas | undefined {
    const canvas = getPorts().canvas(expected.targetId);
    if (canvas?.result && canvas.trajectoryPlayback && !canvas.displayOnlySourcePreview) return canvas;
  }
  function activeCanvas(expected: FrameOwner, stageResultId?: string): AnalysisCanvas | undefined {
    const canvas = nativeCanvas(expected);
    const source = expected.result, shown = canvas?.result;
    if (source && shown && (!stageResultId || shown.id === stageResultId) && (shown === source ||
      samePesRecord(source.frames[0]?.pesOrigin, shown.frames[0]?.pesOrigin) ||
      sameSource(source, shown) && (shown.id === source.id || shown.id.startsWith(`${source.id}:stage:`)))) return canvas;
  }
  function presentationIndex(expected: FrameOwner, canvas: AnalysisCanvas | undefined, index: number) {
    const source = expected.result, shown = canvas?.result;
    if (source && source === shown) return index;
    const original = source?.frames[index];
    if (!original || !shown) return undefined;
    const ordinal = original.sourceFrameIndex ?? original.index, pes = original.pesOrigin;
    const mapped = shown.frames.findIndex(frame => pes
      ? samePesOwner(pes, frame.pesOrigin) && frame.pesOrigin?.frameId === pes.frameId && frame.pesOrigin?.seriesId === pes.seriesId
      : (frame.sourceFrameIndex ?? frame.index) === ordinal && frame.sourceLine === original.sourceLine);
    return mapped < 0 ? undefined : mapped;
  }
  const superseded = (expected: FrameOwner, requestId?: string) => ({
    status: 'superseded', requestId: requestId ?? null, targetId: expected.targetId,
    collectionId: expected.collection?.collectionId ?? null,
  });
  const targeted = (expected: FrameOwner, receipt: ViewReceipt) => ({
    ...receipt, targetId: expected.targetId, collectionId: expected.collection?.collectionId ?? null,
  });
  function stillOwned(expected: FrameOwner) {
    try { return sameOwner(expected, owner(expected.targetId, expected.collection?.collectionId)); }
    catch { return false; }
  }

  return {
    referenceEpoch: () => getPorts().projectEpoch(),
    owner,
    prepareOwner,
    captureCurrent: () => getPorts().captureCurrent(),
    extract: (...args) => getPorts().extract(...args),
    derive: result => getPorts().derive(result),
    async view(expected, command, requestId, signal, waitFor = 'scene') {
      signal?.throwIfAborted();
      if (expected.fingertip) {
        let current: FrameOwner;
        try { current = owner(expected.targetId, expected.collection?.collectionId); }
        catch { return superseded(expected, requestId); }
        if (!current.fingertip || current.documentEpoch !== expected.documentEpoch || current.sourceEpoch !== expected.sourceEpoch)
          return superseded(expected, requestId);
        const ports = getPorts(), access = ports.fingertip?.(expected.targetId);
        const result = expected.result;
        const mapped = command?.action === 'seek' ? result?.frames[command.index]?.sourceFrameIndex : undefined;
        if (command?.action === 'seek' && mapped === undefined) return superseded(expected, requestId);
        if (command?.action === 'seek') {
          const wanted = expected.fingertip.sourceFrame(command.index);
          const actual = current.fingertip.sourceFrame(command.index);
          if (!wanted || JSON.stringify(wanted) !== JSON.stringify(actual)) return superseded(expected, requestId);
        }
        if (access?.view) return access.view(command?.action === 'seek' ? { ...command, index: mapped! } : command,
          requestId, signal, waitFor, expected.collection?.collectionId);
        return { status: 'view-unavailable', targetId: expected.targetId, collectionId: expected.collection?.collectionId ?? null };
      }
      if (!command) {
        const canvas = activeCanvas(expected);
        if (requestId && (!canvas || getPorts().activeTarget() !== expected.targetId)) return superseded(expected, requestId);
        return targeted(expected, viewTrajectoryCanvas(canvas, undefined, requestId));
      }
      if (!stillOwned(expected)) return superseded(expected);
      const deadline = performance.now() + viewObservationMs;
      if (!nativeCanvas(expected) || getPorts().activeTarget() !== expected.targetId ||
        (expected.selectOutputJob || expected.retainedPesSeries) && !activeCanvas(expected))
        await getPorts().activate(expected,command.action==='seek'?command.index:undefined);
      const activationEpoch = getPorts().registry.getSnapshot().activationEpoch;
      const sameActivation = () => getPorts().registry.getSnapshot().activationEpoch === activationEpoch && getPorts().activeTarget() === expected.targetId;
      let route: ReturnType<NonNullable<TrajectoryPlaybackBridge['routeFrame']>>;
      let recordRoute: { current(): boolean } | undefined;
      let attemptedRoute: TrajectoryResult | undefined, mappedResult: TrajectoryResult | undefined;
      let canvas = activeCanvas(expected), nativeIndex: number | undefined;
      const mapIndex = () => {
        if (command.action === 'seek' && canvas?.result !== mappedResult) {
          mappedResult = canvas?.result;
          nativeIndex = presentationIndex(expected, canvas, command.index);
        }
      };
      mapIndex();
      const awaiting = () => !canvas || command.action === 'seek' && (nativeIndex === undefined || canvas.trajectoryPlayback?.state.seekDisabled);
      while (awaiting() && performance.now() < deadline) {
        const pes = command.action === 'seek' ? expected.result?.frames[command.index]?.pesOrigin : undefined;
        if (!recordRoute && !canvas && pes?.recordId) recordRoute = getPorts().canvas(expected.targetId)?.selectPesRecord?.(pes);
        if (!route && command.action === 'seek' && nativeIndex === undefined && expected.result) {
          const live = nativeCanvas(expected);
          if (live?.result && live.result !== attemptedRoute) {
            attemptedRoute = live.result;
            route = live.trajectoryPlayback?.routeFrame?.(expected.result, command.index);
          }
        }
        await waitForViewportTick(signal);
        if (!sameActivation() || !stillOwned(expected) || route && !route.current() || recordRoute && !recordRoute.current()) return superseded(expected);
        canvas = activeCanvas(expected, route?.resultId);
        mapIndex();
      }
      signal?.throwIfAborted();
      if (!sameActivation() || !stillOwned(expected) || route && !route.current() || recordRoute && !recordRoute.current()) return superseded(expected);
      if (command.action === 'seek' && nativeIndex === undefined)
        return { status: route || recordRoute ? 'preparing-stage' : 'view-unavailable', targetId: expected.targetId,
          collectionId: expected.collection?.collectionId ?? null, requestedIndex: command.index,
          reason: route || recordRoute ? '原生视图正在准备目标阶段。' : '目标帧未关联到当前可用的原生阶段。' };
      const applied = command.action === 'seek' ? { ...command, index: nativeIndex! } : command;
      let result: ViewReceipt = viewTrajectoryCanvas(canvas, applied);
      const navigationRequest = 'requestId' in result ? result.requestId : undefined;
      if (!navigationRequest || command.action !== 'seek') return targeted(expected, result);
      while (result.status === 'preparing' || result.status === 'awaiting-scene' && waitFor === 'scene') {
        if (performance.now() >= deadline) break;
        await waitForViewportTick(signal);
        if (!sameActivation() || !stillOwned(expected) || route && !route.current() || recordRoute && !recordRoute.current()) return superseded(expected, navigationRequest);
        const current = activeCanvas(expected, route?.resultId);
        if (!current || current.result !== canvas?.result) return superseded(expected, navigationRequest);
        result = viewTrajectoryCanvas(current, undefined, navigationRequest);
      }
      if (waitFor === 'selected' && result.status === 'awaiting-scene' && 'current' in result &&
        result.current.index === nativeIndex && result.current.scientificFrameReady)
        return { ...targeted(expected, result), status: 'selected' };
      return targeted(expected, result);
    },
  };
}
