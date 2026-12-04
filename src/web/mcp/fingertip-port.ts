import type { Vector3 } from '../../core/types';
import {
  FINGERTIP_PRESETS, fingertipFrameRef, fingertipFrameRequest, fingertipRunLive,
  type FingertipAction, type FingertipCard, type FingertipFrameRef, type FingertipMdRestart, type FingertipMeasurement,
  type FingertipRequest, type FingertipRun, type FingertipState,
} from '../../modeling/fingertip/contracts';
import { toolError, type McCall } from './types';
import { fingertipCollectionRef } from './frame-shell';
import { netRunEvidence } from './pes-evidence';

export interface FingertipMcpModelRef {
  modelRef: string;
  documentEpoch: string;
  revision: number;
}

type Targeted = { target: FingertipMcpModelRef };
type Configured = Targeted & { expectedConfigurationRevision: number };
type OwnedRun = Targeted & { runId: string };

export interface FingertipMcpRead {
  modelRef?: string;
  documentEpoch?: string;
  runId?: string;
  frameIndex?: number;
  sourceFrame?: FingertipFrameRef;
  offset?: number;
  limit?: number;
}

type ConfigurationEdit = Extract<FingertipAction, { type: 'add-card' | 'set-preset' | 'edit-card' | 'edit-finger' | 'enable-finger' }>
  | { type: 'remove-card' | 'activate'; taskId: string }
  | { type: 'undo' | 'redo' | 'undo-drag' };

export type FingertipMcpConfigure = Configured & { edit: ConfigurationEdit };

export type FingertipMcpRun =
  | ({ action: 'start'; taskId: string } & Configured)
  | ({ action: 'continue' | 'recalculate'; card?: FingertipCard; sourceFrame?: FingertipFrameRef } & OwnedRun & Configured)
  | ({ action: 'edit-next-run'; card: FingertipCard; sourceFrame?: FingertipFrameRef } & OwnedRun & Configured)
  | ({ action: 'set-measurements'; measurements: FingertipMeasurement[] } & OwnedRun)
  | ({ action: 'stop' } & OwnedRun);

export interface FingertipMcpDragStart {
  atomIds?: string[];
  images?: Vector3[];
  target: Vector3;
}

export type FingertipMcpDrag =
  | ({ action: 'start'; positionAngstrom: Vector3 } & Configured & Omit<FingertipMcpDragStart, 'target'>)
  | ({ action: 'target'; positionAngstrom: Vector3; gestureId?: string } & OwnedRun)
  | ({ action: 'release' | 'cancel'; gestureId?: string } & OwnedRun);

export type FingertipMcpAdopt = OwnedRun & ({ frameIndex: number; sourceFrame?: FingertipFrameRef }
  | { frameIndex?: number; sourceFrame: FingertipFrameRef });

export type FingertipMcpPurpose =
  | 'read' | 'configure' | 'run-start' | 'run-restart' | 'run-draft' | 'run-stop' | 'observations'
  | 'drag-start' | 'drag-track' | 'adopt';

type RunStart = { runId: string; documentId?: string; segmentId?: string; gestureId?: string };

export interface FingertipMcpWaitTarget {
  modelRef: string;
  documentEpoch?: string;
  runId: string;
  segmentId?: string;
  gestureId?: string;
}

/** Live operations supplied by the same per-model workbench that owns pointer and button actions. */
export interface FingertipMcpRuntime {
  getState(): FingertipState;
  /** Observe published state without building frame payloads for the renderer. */
  observeState?(): FingertipState;
  subscribe?(notify: () => void): () => void;
  dispatch(action: FingertipAction, call?: McCall): unknown;
  /** Opens the dedicated workbench through the same document action as the visible controls. */
  openFinger?(): FingertipMcpModelRef | Promise<FingertipMcpModelRef>;
  beginDrag(request: FingertipMcpDragStart, call?: McCall): RunStart | Promise<RunStart>;
  targetDrag(runId: string, point: Vector3): unknown;
  endDrag(runId: string, mode: 'release' | 'cancel', call?: McCall): unknown;
}

interface FingertipMcpWorkspace {
  resolveModel(modelRef: string | undefined, purpose: FingertipMcpPurpose, call?: McCall): FingertipMcpModelRef;
  resolveRuntime(model: FingertipMcpModelRef): FingertipMcpRuntime | undefined | Promise<FingertipMcpRuntime | undefined>;
  prepareRun?(model: FingertipMcpModelRef, purpose: FingertipMcpPurpose, call?: McCall): void | Promise<void>;
}

function readAction(model: FingertipMcpModelRef, runId?: string) {
  return { tool: 'es_fingertip_read', arguments: { modelRef: model.modelRef, documentEpoch: model.documentEpoch, ...(runId === undefined ? {} : { runId }) } };
}

function sourceChanged(model: FingertipMcpModelRef) {
  return toolError('SCIENCE_SOURCE_CHANGED', '指尖建模的模型来源或修订已变化，请重新读取。', {
    target: model, submitted: false, recovery: readAction(model),
  });
}

async function getOwner(
  workspace: FingertipMcpWorkspace,
  request: { modelRef?: string; documentEpoch?: string; revision?: number },
  purpose: FingertipMcpPurpose,
  call?: McCall,
  prepareRun = false,
) {
  function checkedModel(ref = request.modelRef, documentEpoch = request.documentEpoch) {
    call?.signal.throwIfAborted();
    const model = workspace.resolveModel(ref, purpose, call);
    if ((ref !== undefined && ref !== model.modelRef) ||
        (documentEpoch !== undefined && documentEpoch !== model.documentEpoch) ||
        (request.revision !== undefined && request.revision !== model.revision)) {
      throw sourceChanged(model);
    }
    return model;
  }
  const source = checkedModel();
  const runtime = await workspace.resolveRuntime(source);
  let model = checkedModel(source.modelRef, source.documentEpoch);
  if (!runtime) {
    throw toolError('FINGERTIP_VIEW_UNAVAILABLE', '目标模型的指尖建模工作台尚未就绪。请在当前窗口打开该模型和指尖建模。', {
      target: model, submitted: false,
      recovery: { tool: 'es_show', arguments: { target: { kind: 'model', ref: model.modelRef }, module: 'advanced-modeling' } },
    });
  }
  if (prepareRun && workspace.prepareRun) {
    await workspace.prepareRun(model, purpose, call);
    model = checkedModel(source.modelRef, source.documentEpoch);
  }
  return { model, runtime };
}

function assertConfiguration(model: FingertipMcpModelRef, state: FingertipState, expected: number) {
  if (state.revision !== expected) {
    throw toolError('FINGERTIP_CONFIGURATION_CHANGED', '指尖建模设置已变化，请重新读取。', {
      target: model, configurationRevision: state.revision, submitted: false, recovery: readAction(model),
    });
  }
}

function configuration(model: FingertipMcpModelRef, state: FingertipState) {
  const { revision, runs, ...editable } = state;
  return { target: model, configurationRevision: revision, presets: FINGERTIP_PRESETS, ...editable,
    runs: runs.map(run => runSummary(run, state)) };
}

function runSummary(run: FingertipRun, state: FingertipState) {
  const { id, taskId, operation, status, message, backend, resourceGrant, frames, segments, gestures, gestureCursor, restoration } = run;
  const segment = segments?.at(-1);
  return { runId: id, taskId, operation, status, message, backend, resourceGrant, frameCount: frames.length,
    ...(operation === 'finger' && taskId === state.finger.id && fingertipRunLive(run) && state.finishingGesture &&
      { finishingGesture: true as const }),
    ...(restoration && { restoration }),
    ...(segments && { segmentCount: segments.length, latestSegmentId: segment?.id }),
    ...(gestures && { gestureCount: gestures.length, gestureCursor }),
  };
}

function checkpoint(restart: FingertipMdRestart | undefined) {
  return restart && { schemaVersion: restart.schemaVersion, steps: restart.steps, timeFs: restart.timeFs };
}

function runInput(request: FingertipRequest) {
  const { structure, restart, ...input } = request;
  return { ...input, ...(restart && { restart: checkpoint(restart) }) };
}

function findRun(model: FingertipMcpModelRef, state: FingertipState, runId: string) {
  const run = state.runs.find(row => row.id === runId && row.request.documentId === model.modelRef);
  if (!run) throw toolError('TARGET_MISSING', '该指尖建模运行已关闭或不属于目标模型。', {
    target: model, runId, recovery: readAction(model),
  });
  return run;
}

function findFrame(model: FingertipMcpModelRef, run: FingertipRun, index?: number, sourceFrame?: FingertipFrameRef) {
  const frame = sourceFrame ? run.frames.find(row => {
    const actual = fingertipFrameRef(run, row);
    return actual.runId === sourceFrame.runId && actual.frameId === sourceFrame.frameId &&
      (sourceFrame.segmentId === undefined || actual.segmentId === sourceFrame.segmentId) &&
      (index === undefined || row.index === index) && !row.pendingObservation;
  }) : run.frames.find(row => row.index === index);
  if (!frame) throw toolError(sourceFrame ? 'FINGERTIP_FRAME_CHANGED' : 'TARGET_MISSING',
    sourceFrame ? '该指尖源帧已变化，请重新读取。' : '该帧尚未保留，或不属于指定运行。', {
      target: model, runId: run.id, frameIndex: index, sourceFrame, recovery: readAction(model, run.id),
    });
  return frame;
}

function isRunStart(result: unknown): result is RunStart {
  return Boolean(result && typeof result === 'object' && 'runId' in result &&
    typeof result.runId === 'string' && result.runId);
}

async function started(workspace: FingertipMcpWorkspace, owner: Awaited<ReturnType<typeof getOwner>>, result: unknown, call?: McCall) {
  const { model } = owner;
  if (!isRunStart(result)) {
    throw toolError('FINGERTIP_RECEIPT_UNCONFIRMED', '尚未取得指尖建模运行身份，请先读取工作台以核对是否已经提交。', {
      target: model, completion: 'unknown', recovery: readAction(model),
    });
  }
  // Starting or recalculating can create a new trajectory document. Its
  // real controller owns the receipt and subsequent operations.
  const modelRef = result.documentId ?? model.modelRef;
  try {
    const target = modelRef === model.modelRef ? owner : await getOwner(workspace, { modelRef }, 'read', call);
    return runReceipt(target.model, target.runtime, result.runId, result.gestureId, result.segmentId);
  } catch {
    throw toolError('FINGERTIP_RECEIPT_UNCONFIRMED', '已取得运行身份，请核对其所属轨迹和状态。', {
      modelRef, runId: result.runId, completion: 'unknown',
      recovery: { tool: 'es_fingertip_read', arguments: { modelRef, runId: result.runId } },
    });
  }
}

function waitAction(model: FingertipMcpModelRef, runId: string, segmentId: string, gestureId?: string) {
  return { tool: 'es_run_wait', arguments: { modelRef: model.modelRef, documentEpoch: model.documentEpoch,
    runId, segmentId, ...(gestureId && { gestureId }), waitMs: 5000 } };
}

function runReceipt(model: FingertipMcpModelRef, runtime: FingertipMcpRuntime, runId: string, gestureId?: string, segmentId?: string) {
  const state = runtime.getState(), run = findRun(model, state, runId);
  const segment = segmentId ? run.segments?.find(row => row.id === segmentId) : undefined;
  return { target: model, ...runSummary(run, state), ...(gestureId && { gestureId }),
    ...(segment?.notSubmitted && { submitted: false }),
    ...(segmentId && { segmentId, wait: waitAction(model, runId, segmentId, gestureId) }), next: readAction(model, runId) };
}

function terminal(status: FingertipRun['status']) {
  return status === 'completed' || status === 'stopped' || status === 'failed';
}

function observedRun(model: FingertipMcpModelRef, state: FingertipState, scope: FingertipMcpWaitTarget) {
  const run = findRun(model, state, scope.runId);
  const { segmentId, gestureId } = scope;
  const segment = run.segments?.find(row => (segmentId === undefined || row.id === segmentId) &&
    (gestureId === undefined || row.request.gestureId === gestureId));
  // Pre-segment project snapshots retain just the initial request and result.
  const legacy = !run.segments?.length && (segmentId === undefined || segmentId === run.request.runId) &&
    (gestureId === undefined || gestureId === run.request.gestureId);
  if (!segment && !legacy) throw toolError('TARGET_MISSING', '该运行段或手势未在目标轨迹中保留。', {
    target: model, runId: run.id, segmentId, gestureId, recovery: readAction(model, run.id),
  });
  const id = segment?.id ?? run.request.runId;
  const gesture = segment?.request.gestureId ?? (legacy ? run.request.gestureId : undefined);
  const latest = !segment || run.segments?.at(-1)?.id === id;
  const notSubmitted = segment?.notSubmitted === true;
  const workerSettled = !notSubmitted && terminal(segment?.status ?? run.status);
  const endedWithoutSubmission = notSubmitted && terminal(segment.status);
  const historyOnly = endedWithoutSubmission || latest && !workerSettled && !fingertipRunLive(run);
  const status = endedWithoutSubmission ? segment.status :
    historyOnly ? 'interrupted' : segment && (workerSettled || !latest) ? segment.status : run.status;
  const frameIndex = segment?.endFrame ?? (legacy ? run.frames.at(-1)?.index : undefined);
  const frame = frameIndex === undefined ? undefined : run.frames[frameIndex];
  const sourceFrame = frame && !frame.pendingObservation ? fingertipFrameRef(run, frame) : undefined;
  const settledFrame = sourceFrame?.segmentId === id ? sourceFrame : undefined;
  const provenance = workerSettled ? segment?.provenance ?? (legacy ? run.provenance : undefined) : undefined;
  const next = settledFrame ? { tool: 'frames_select', arguments: {
    targetRef: fingertipCollectionRef(model.modelRef, run.id), frameIds: [settledFrame.frameId],
  } } : readAction(model, run.id);
  return { kind: 'fingertip' as const, target: model, taskId: run.taskId, runId: run.id, operation: run.operation,
    status, segmentId: id, ...(gesture && { gestureId: gesture }), workerSettled,
    ...(segment?.preemptedByGestureId && { preemptedByGestureId: segment.preemptedByGestureId }),
    ...(notSubmitted && { submitted: false }),
    ...(provenance && { actual: netRunEvidence(provenance) }),
    ...(historyOnly && { historyOnly: true }),
    ...(segment?.message ? { message: segment.message } : latest ? { message: run.message } : {}),
    ...(latest && gesture && state.finishingGesture && !workerSettled && { finishingGesture: true }),
    ...(settledFrame && { sourceFrame: settledFrame, frameIndex, resultAdoption: 'applied',
      energyHartree: frame?.energyHartree, ...(frame?.relaxationStage && { relaxationStage: frame.relaxationStage }) }),
    next, wait: waitAction(model, run.id, id, gesture) };
}

export type FingertipMcpObservedRun = ReturnType<typeof observedRun>;

export interface FingertipMcpObservation {
  read(): FingertipMcpObservedRun;
  subscribe?(notify: () => void): () => void;
}

function dragIdentity(model: FingertipMcpModelRef, run: FingertipRun, requested?: string) {
  const expected = run.segments?.at(-1)?.request.gestureId ?? run.id;
  if ((requested ?? run.id) === expected) return expected;
  throw toolError('FINGERTIP_GESTURE_CHANGED', '请提供本次指尖拖动回执中的手势身份。', {
    target: model, runId: run.id, submitted: false, recovery: readAction(model, run.id),
  });
}

export interface FingertipMcpPort {
  read(request: FingertipMcpRead, call?: McCall): unknown;
  observe(request: FingertipMcpWaitTarget, call?: McCall): Promise<FingertipMcpObservation>;
  configure(request: FingertipMcpConfigure, call?: McCall): unknown;
  run(request: FingertipMcpRun, call?: McCall): unknown;
  drag(request: FingertipMcpDrag, call?: McCall): unknown;
  snapshot(request: FingertipMcpAdopt, call?: McCall): unknown;
  adopt(request: FingertipMcpAdopt, call?: McCall): unknown;
}

export function createFingertipMcpPort(workspace: FingertipMcpWorkspace): FingertipMcpPort {
  async function snapshot(request: FingertipMcpAdopt, call?: McCall) {
    const { model, runtime } = await getOwner(workspace, request.target, 'adopt', call);
    const run = findRun(model, runtime.getState(), request.runId);
    const frame = findFrame(model, run, request.frameIndex, request.sourceFrame);
    if (frame.pendingObservation || !request.sourceFrame && run.operation === 'finger' && run.gestures !== undefined)
      throw toolError('FINGERTIP_FRAME_CHANGED', '请读取已接收帧并附上 sourceFrame，再创建快照。', {
        target: model, runId: run.id, frameIndex: frame.index, recovery: readAction(model, run.id),
      });
    const sourceFrame = fingertipFrameRef(run, frame);
    const receipt = await runtime.dispatch({ type: 'adopt', sourceFrame }, call);
    return { runId: run.id, frameIndex: frame.index, sourceFrame, snapshot: receipt };
  }

  return {
    async observe(request, call) {
      const { model, runtime } = await getOwner(workspace, request, 'read', call);
      return {
        subscribe: runtime.subscribe?.bind(runtime),
        read() {
          call?.signal.throwIfAborted();
          let current: FingertipMcpModelRef;
          try { current = workspace.resolveModel(model.modelRef, 'read', call); }
          catch (cause) {
            call?.signal.throwIfAborted();
            throw toolError('TARGET_MISSING', cause instanceof Error ? cause.message : String(cause), { target: model });
          }
          if (current.modelRef !== model.modelRef || current.documentEpoch !== model.documentEpoch) throw sourceChanged(current);
          return observedRun(current, runtime.observeState?.() ?? runtime.getState(), request);
        },
      };
    },
    async read(request, call) {
      const { model, runtime } = await getOwner(workspace, request, 'read', call);
      const state = runtime.getState();
      if (request.runId === undefined) return configuration(model, state);

      const run = findRun(model, state, request.runId);
      const { structure } = run.request;
      const segments = run.segments?.map(({ request, restart, ...segment }) => ({
        ...segment, input: runInput(request), ...(restart && { restart: checkpoint(restart) }),
      }));
      const evidence = { target: model, ...runSummary(run, state), input: runInput(run.request), sourceCell: structure.cell,
        atomIds: structure.atoms.map(atom => atom.id), configurationRevision: state.revision,
        ...(segments && { segments }),
        ...(run.gestures && { gestures: run.gestures }),
        ...(run.measurements && { measurements: run.measurements }),
        ...(run.nextRunDraft && { nextRunDraft: run.nextRunDraft }),
        ...('provenance' in run ? { provenance: run.provenance } : {}) };
      if (request.frameIndex !== undefined || request.sourceFrame) {
        const frame = findFrame(model, run, request.frameIndex, request.sourceFrame);
        const frameRequest = fingertipFrameRequest(run, frame);
        const sourceFrame = fingertipFrameRef(run, frame);
        const segment = run.segments?.find(item => item.id === sourceFrame.segmentId);
        const frameProvenance = segment?.provenance ?? (!run.segments?.length ? run.provenance : undefined);
        return { ...evidence, frame, frameSourceCell: frameRequest.structure.cell, frameInput: runInput(frameRequest),
          ...(frameProvenance && { frameProvenance }),
          ...(!frame.pendingObservation && { sourceFrame }) };
      }

      const offset = request.offset ?? 0;
      const end = offset + (request.limit ?? 50);
      const frames = run.frames.slice(offset, end).map(row => {
        const { coordinates, ...frame } = row;
        return { ...frame, ...(!row.pendingObservation && { sourceFrame: fingertipFrameRef(run, row) }) };
      });
      return { ...evidence, frames, offset, nextOffset: end < run.frames.length ? end : undefined };
    },
    async configure(request, call) {
      const enabling = request.edit.type === 'enable-finger' && request.edit.enabled;
      const { model, runtime } = await getOwner(workspace, request.target, 'configure', call, enabling);
      assertConfiguration(model, runtime.getState(), request.expectedConfigurationRevision);
      if (enabling && runtime.openFinger) {
        const target = await runtime.openFinger();
        const finger = await getOwner(workspace, target, 'read', call);
        return configuration(finger.model, finger.runtime.getState());
      }
      await runtime.dispatch(request.edit, call);
      return configuration(model, runtime.getState());
    },
    async run(request, call) {
      const purpose = {
        start: 'run-start', stop: 'run-stop', continue: 'run-restart',
        recalculate: 'run-restart', 'edit-next-run': 'run-draft', 'set-measurements': 'observations',
      } as const;
      const prepares = request.action === 'start' || request.action === 'continue' || request.action === 'recalculate';
      const owner = await getOwner(workspace, request.target, purpose[request.action], call, prepares);
      const { model, runtime } = owner;
      const state = runtime.getState();
      if (request.action === 'start') {
        assertConfiguration(model, state, request.expectedConfigurationRevision);
        return started(workspace, owner, await runtime.dispatch({ type: 'start-md', taskId: request.taskId }, call), call);
      }
      const run = findRun(model, state, request.runId);
      if (request.action === 'edit-next-run') {
        assertConfiguration(model, state, request.expectedConfigurationRevision);
        if (request.sourceFrame) findFrame(model, run, undefined, request.sourceFrame);
        await runtime.dispatch({ type: 'edit-next-run', runId: run.id, card: request.card, sourceFrame: request.sourceFrame }, call);
        const updated = runtime.getState();
        return { target: model, runId: run.id, configurationRevision: updated.revision,
          nextRunDraft: findRun(model, updated, run.id).nextRunDraft };
      }
      if (request.action === 'continue' || request.action === 'recalculate') {
        assertConfiguration(model, state, request.expectedConfigurationRevision);
        if (request.sourceFrame) findFrame(model, run, undefined, request.sourceFrame);
        return started(workspace, owner, await runtime.dispatch({
          type: request.action, runId: run.id, card: request.card, ...(request.sourceFrame && { sourceFrame: request.sourceFrame }),
        }, call), call);
      }
      if (request.action === 'set-measurements') {
        await runtime.dispatch({ type: 'set-measurements', runId: run.id, measurements: request.measurements }, call);
        return { ...runReceipt(model, runtime, run.id), measurements: findRun(model, runtime.getState(), run.id).measurements };
      }
      await runtime.dispatch({ type: 'stop', runId: run.id }, call);
      return runReceipt(model, runtime, run.id);
    },
    async drag(request, call) {
      const starting = request.action === 'start';
      const owner = await getOwner(workspace, request.target, starting ? 'drag-start' : 'drag-track', call);
      const { model, runtime } = owner;
      const state = runtime.getState();
      if (starting) {
        assertConfiguration(model, state, request.expectedConfigurationRevision);
        return started(workspace, owner, await runtime.beginDrag({ atomIds: request.atomIds, images: request.images, target: request.positionAngstrom }, call), call);
      }

      const run = findRun(model, state, request.runId);
      if (run.operation !== 'finger') throw toolError('INVALID_ARGUMENT', '此运行不是指尖拖动。', {
        target: model, runId: run.id, recovery: readAction(model, run.id),
      });
      const gestureId = dragIdentity(model, run, request.gestureId);
      const segmentId = run.segments?.find(row => row.request.gestureId === gestureId)?.id;
      if (request.action === 'target') await runtime.targetDrag(gestureId, request.positionAngstrom);
      else await runtime.endDrag(gestureId, request.action, call);
      return runReceipt(model, runtime, run.id, gestureId, segmentId);
    },
    snapshot,
    async adopt(request, call) {
      const { snapshot: adoption, ...source } = await snapshot(request, call);
      return { ...source, adoption };
    },
  };
}
