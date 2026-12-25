import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { electronicStateError, electronicStateWarning } from '../../../core/elements';
import { getFrozenAtomIds } from '../../../core/modeling';
import type { Structure } from '../../../core/types';
import { effectiveModelCoordinates } from '../../../modeling/constraints';
import type { ModelDocument, ModelStore, TaskSelectionHandle } from '../../../modeling/contracts';
import { fingertipFrameRef, fingertipFrameRequest, fingertipRunLive, type FingertipAction, type FingertipFrame, type FingertipRun, type FingertipState } from '../../../modeling/fingertip/contracts';
import { emptyFingertipState } from '../../../modeling/fingertip/controller';
import { desktopBridge } from '../../../modeling/platform/desktop';
import { defaultPesMethod } from '../../../modeling/pes/defaults';
import { isPesNetMethod, type PesMethodDraft } from '../../../modeling/pes/contracts';
import { useNetGpuPrewarmOptIn } from '../net-prewarm';
import type { BaseElectronicStateFieldsProps } from '../../BaseElectronicStateFields';
import { useModelElectronicDraft } from '../../useModelElectronicDraft';
import { useAnalysisAtomCapture } from '../../results/useAnalysisAtomCapture';
import { emitTrajectoryObservation, emitTrajectoryRenderCompletion, useTrajectoryObservationEnabled } from '../../results/trajectory-observation';
import { checkedProjectCalculationLevel, ProjectOptimizationContext } from '../project-calculation-level';
import { sameViewportRenderIdentity, type ViewportRenderCompletion, type ViewportRenderIdentity } from '../render/render-completion';
import { createLatestMoveScheduler } from '../viewport-move-scheduler';
import type { FingertipCanvasFocus } from './FingertipPanel';
import type { RequestFingertipSelection } from './forms';
import { fingertipCanvasOptions } from './canvas-options';
import { createFingertipObjectPreview } from './CanvasGeometry';
import { useFingertipFrame } from './useFingertipFrame';
import type { ObservedFingertipFrame } from './frame-presentation';
import { createFingertipPublication, type FingertipLiveScene } from './live-scene';
import { useFingertipPlayback } from './useFingertipPlayback';
import { fingertipFrameAlignment } from './frame-alignment';
import { FingertipWorkspaceContext } from './workspace-owner';
import type { FingertipDocumentActions } from './workspace-source';

interface Options {
  model: ModelDocument;
  store: ModelStore;
  electronicDraft: ReturnType<typeof useModelElectronicDraft>;
  active: boolean;
  open: boolean;
  documentEpoch: string;
  activationEpoch: number;
  actions?: FingertipDocumentActions;
  fingerDraftInvalid?: boolean;
  onError(message: string): void;
}

const noSubscribe = () => () => {};
const emptyState = emptyFingertipState();
const noSnapshot = () => emptyState;
const issueText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);
type PresentedFrame = { identity: ViewportRenderIdentity & { requestId: string }; structure: Structure; run: FingertipRun; frame: FingertipFrame;
  bondGraph?: 'preview' | 'exact' | 'unavailable' };

type VisibleReadout = { state: FingertipState; runId: string; index: number; frameId?: string; warnings: readonly string[] };

function matchingAtoms(a: Structure, b: Structure) {
  return a.atoms.length === b.atoms.length && a.atoms.every((atom, index) =>
    atom.id === b.atoms[index].id && atom.element === b.atoms[index].element);
}

function followingFrameAppended(previous: FingertipState, next: FingertipState) {
  if (previous.revision !== next.revision || previous.activeTaskId !== next.activeTaskId ||
      previous.fingerEnabled !== next.fingerEnabled || previous.finishingGesture !== next.finishingGesture ||
      previous.canUndo !== next.canUndo || previous.canRedo !== next.canRedo || previous.issue !== next.issue ||
      previous.frameViewRevision !== next.frameViewRevision || previous.selectedRunId !== next.selectedRunId ||
      previous.runs.length !== next.runs.length) return false;
  const before = previous.runs.find(run => run.id === previous.selectedRunId);
  const after = next.runs.find(run => run.id === next.selectedRunId);
  return Boolean(before && after && fingertipRunLive(after) && before.status === after.status &&
    before.segments === after.segments && before.message === after.message && before.measurements === after.measurements &&
    before.frames.length > 0 && before.frames.length < after.frames.length &&
    previous.selectedFrame === before.frames.length - 1 && next.selectedFrame === after.frames.length - 1 &&
    before.frames.at(-1) === after.frames[before.frames.length - 1] &&
    previous.runs.every((run, index) => run === before || run === next.runs[index]));
}

export function useFingertipSurface(options: Options) {
  const { model, store, electronicDraft, active, open, documentEpoch, activationEpoch, actions, fingerDraftInvalid, onError } = options;
  const owner = useContext(FingertipWorkspaceContext);
  const project = useContext(ProjectOptimizationContext);
  const projectLevel = project?.preferences.calculationLevel;
  const current = useRef({ store, project, electronicDraft, actions });
  const presentedSource = useRef<PresentedFrame | undefined>(undefined);
  const pendingSource = useRef<PresentedFrame | undefined>(undefined);
  current.current = { store, project, electronicDraft, actions };
  const controller = useMemo(() => owner?.attach(model.id, documentEpoch, {
    source() {
      const live = current.current;
      const document = live.store.getSnapshot(), base = document.draft.structure, electronic = live.electronicDraft.read();
      if (document.id !== model.id) throw Error('指尖建模的结构来源已变化。');
      if (live.store.hasTransaction?.()) throw Error('请先结束当前模型编辑。');
      const presented = presentedSource.current;
      const frame = presented?.run.request.documentId === document.id && matchingAtoms(presented.structure, base) ? presented : undefined;
      // A live visual graph never becomes input topology. The displayed
      // accepted coordinates still identify the same ordered source atoms.
      const structure = frame ? { ...frame.structure, ...(frame.bondGraph === 'preview' && {
        bonds: base.bonds, bondPerceptionIssues: base.bondPerceptionIssues,
      }), charge: base.charge, multiplicity: base.multiplicity } : base;
      return {
        documentId: document.id, modelId: structure.id, sourceRevision: document.revision,
        sourceKey: JSON.stringify([document.id, documentEpoch, structure.id, document.revision, frame?.run.id, frame?.frame.index]),
        structure, level: live.actions?.level ?? live.project?.read().calculationLevel ?? defaultPesMethod(),
        charge: base.charge ?? NaN, multiplicity: base.multiplicity ?? NaN,
        confirmed: document.electronicStateConfirmed === true && !electronic.deferred && !electronic.pairingError,
        frozenAtomIds: getFrozenAtomIds(document), constraints: effectiveModelCoordinates(document), selectedAtomIds: document.selection.atomIds,
      };
    },
    openTrajectory(request: import('../../../modeling/fingertip/contracts').FingertipRequest) {
      return current.current.actions?.openTrajectory(request);
    },
    adoptCreatesSnapshot: () => Boolean(current.current.actions),
    adopt(structure, run, frame) {
      const target = current.current.store;
      const snapshot = target.getSnapshot();
      if (snapshot.id !== model.id || run.request.documentId !== snapshot.id) throw Error('构型来源已变化，请重新选择。');
      if (current.current.actions) return current.current.actions.snapshot({ structure, run, frame });
      target.execute({ type: 'apply-optimization-geometry', structure, documentId: snapshot.id,
        expectedRevision: run.request.sourceRevision });
    },
  }), [owner, model.id, documentEpoch, store]);
  const presentationOwner = useMemo(() => ({}), [controller, model.id, documentEpoch, store]);
  const previewReadout = useMemo(createFingertipPublication<VisibleReadout>, [presentationOwner]);
  const previewScene = useMemo(createFingertipPublication<FingertipLiveScene>, [presentationOwner]);
  const previewPublisher = useRef<(data: ObservedFingertipFrame, revision: number) => void>(() => {});
  const lastPresented = useRef<(Omit<PresentedFrame,'run'> & { owner: object; runId: string }) | undefined>(undefined);
  const showing = Boolean(open && active && controller);
  const activeScope = useRef({ presentationOwner, showing });
  activeScope.current = { presentationOwner, showing };
  useEffect(() => {
    activeScope.current = { presentationOwner, showing };
    return () => { if (activeScope.current.presentationOwner === presentationOwner) activeScope.current.showing = false; };
  }, [presentationOwner, showing]);
  const visibleController = showing ? controller : undefined;
  const controllerPublication = useMemo(() => {
    if (!visibleController) return { subscribe: noSubscribe, getSnapshot: noSnapshot };
    let published = visibleController.getState();
    return { getSnapshot: () => published, subscribe(notify: () => void) {
      let previous = visibleController.getState();
      published = previous;
      const publish = () => { published = visibleController.getState(); notify(); };
      const frameUpdates = createLatestMoveScheduler<null>(
        callback => window.requestAnimationFrame(callback), id => window.cancelAnimationFrame(id), publish);
      const off = visibleController.subscribe(() => {
        const next = visibleController.getState();
        const liveAppend = followingFrameAppended(previous, next);
        previous = next;
        if (liveAppend && visibleController.isDragging()) { frameUpdates.cancel(); return; }
        if (liveAppend) frameUpdates.schedule(null);
        else { frameUpdates.cancel(); publish(); }
      });
      return () => { frameUpdates.cancel(); off(); };
    } };
  }, [visibleController]);
  const layoutState = useSyncExternalStore(controllerPublication.subscribe, controllerPublication.getSnapshot, noSnapshot);
  // During a drag, the prepared scene already invalidates the consumer once.
  // Avoid scheduling another workspace pass solely for the raw append.
  const state = visibleController?.getState() ?? layoutState;
  const recordedFinger = actions?.role==='finger' ? state.runs.find(run=>run.operation==='finger'&&run.frames[0]&&!run.frames[0].pendingObservation) : undefined;
  const level = recordedFinger ? fingertipFrameRequest(recordedFinger,recordedFinger.frames[0]).level
    : actions?.level ?? projectLevel ?? defaultPesMethod();
  useEffect(() => {
    if (!open || !active || !owner) return;
    const reading = new AbortController();
    void owner.warm(model.id, documentEpoch, reading.signal).catch(cause => {
      if (!reading.signal.aborted) onError(issueText(cause));
    });
    return () => reading.abort();
  }, [active, open, model.id, documentEpoch, owner, onError]);

  const periodic = model.draft.structure.cell?.pbc.some(Boolean) ?? false;
  const preparationMultiplicity = model.draft.structure.multiplicity;
  const baseStructure = model.draft.structure;
  const recipeLevel = actions?.level ?? projectLevel;
  const recipeKey = useMemo(() => JSON.stringify([recipeLevel ?? defaultPesMethod(), baseStructure.id,
    baseStructure.atoms.map(atom => [atom.id,atom.element]), baseStructure.cell, baseStructure.charge, baseStructure.multiplicity]),
  [recipeLevel, baseStructure.id, baseStructure.atoms, baseStructure.cell, baseStructure.charge, baseStructure.multiplicity]);
  useEffect(() => { owner?.syncNativeRecipe(model.id, documentEpoch, recipeKey); }, [owner, model.id, documentEpoch, recipeKey]);
  const [gpuPrewarmOptIn] = useNetGpuPrewarmOptIn();
  const activePreparationRef = useRef<{ documentId: string; token: string } | null>(null);
  const canPrepare = showing && model.draft.structure.atoms.length > 0;
  useEffect(() => {
    const bridge = desktopBridge();
    if (!canPrepare || actions?.role === 'trajectory' || !visibleController || !bridge?.prepareFingertip || !preparationMultiplicity || !Number.isSafeInteger(preparationMultiplicity)) return;
    const netGpu = isPesNetMethod(level.method) && (level.device ?? 'gpu') === 'gpu';
    const controller = visibleController, prepare = bridge.prepareFingertip.bind(bridge);
    const fingerCard = (snapshot: FingertipState) => snapshot.activeTaskId === snapshot.finger.id;
    const warm = (snapshot: FingertipState) => {
      const isFinger = fingerCard(snapshot);
      if (isFinger && !snapshot.fingerEnabled) return;
      const token = crypto.randomUUID();
      activePreparationRef.current = { documentId: model.id, token };
      const allowGpuWake = netGpu && (gpuPrewarmOptIn || (isFinger && snapshot.fingerEnabled));
      const payload = {
        documentId: model.id,
        token,
        method: level.method,
        device: level.device,
        periodic,
        multiplicity: preparationMultiplicity,
        ...(isFinger ? { purpose: 'finger' as const } : {}),
        ...(allowGpuWake ? { allowGpuWake: true } : {}),
      };
      void prepare(payload as Parameters<typeof prepare>[0]).catch(() => {});
    };
    const initial = controller.getState();
    let wasRunning = initial.runs.some(fingertipRunLive), wasEnabled = initial.fingerEnabled, wasFinger = fingerCard(initial);
    const unsubscribe = controller.subscribe(() => {
      const current = controller.getState(), running = current.runs.some(fingertipRunLive), finger = fingerCard(current);
      if (!running && (wasRunning || finger !== wasFinger || current.fingerEnabled && !wasEnabled)) warm(current);
      wasRunning = running;
      wasEnabled = current.fingerEnabled;
      wasFinger = finger;
    });
    if (!wasRunning) warm(initial);
    return () => { unsubscribe(); };
  }, [canPrepare, actions?.role, visibleController, model.id, documentEpoch, level.method, level.device, periodic, preparationMultiplicity, gpuPrewarmOptIn]);
  useEffect(() => {
    const bridge = desktopBridge();
    if (!canPrepare || actions?.role === 'trajectory' || !bridge?.prepareFingertip) return;
    return () => {
      const current = activePreparationRef.current;
      activePreparationRef.current = null;
      if (current) {
        void bridge.prepareFingertip!({ documentId: current.documentId, token: current.token, cancel: true }).catch(() => {});
      }
    };
  }, [canPrepare, actions?.role, model.id, documentEpoch]);

  const framePresentation = owner?.presentationFor(model.id,documentEpoch);
  const newestPrepared = useFingertipFrame(controller ?? null, state, showing, framePresentation,
    (data,revision) => previewPublisher.current(data,revision));
  const [captureAnchor, setCaptureAnchor] = useState<NonNullable<typeof newestPrepared> & Pick<PresentedFrame,'identity'>>();
  const prepared = captureAnchor ?? newestPrepared;
  const selected = state.runs.find(run => run.id === state.selectedRunId);
  const liveScene = showing && !captureAnchor && (controller?.isDragging() ||
    previewScene.getSnapshot()?.run.id === selected?.id && prepared?.frame !== selected?.frames[state.selectedFrame])
    ? previewScene : undefined;
  const { frame: visibleFrame, structure: candidate } = prepared ?? {};
  const visibleRun = state.runs.find(run => run.id === prepared?.run.id);
  const frameOwner = visibleFrame && visibleRun?.frames[visibleFrame.index] === visibleFrame ? visibleRun : prepared?.run;
  const frameRequest = frameOwner && visibleFrame ? fingertipFrameRequest(frameOwner,visibleFrame) : undefined;
  const source = model.draft.structure;
  const atomsMatch = useMemo(() => candidate && matchingAtoms(candidate, source), [candidate?.atoms, source.atoms]);
  const displayed = atomsMatch ? candidate : undefined;
  const drawn = showing ? captureAnchor ?? presentedSource.current : undefined;
  const captureStructure = drawn?.structure ?? displayed ?? model.draft.structure;
  const capture = useAnalysisAtomCapture({
    ownerId: 'fingertip:' + model.id, structure: captureStructure, documentId: model.id, revision: model.revision,
    sourceId: drawn?.run.id ?? model.id, frameIndex: drawn?.frame.index ?? 0, sourceRevision:drawn?.identity.requestId,
    activationEpoch: JSON.stringify([activationEpoch, state?.activeTaskId, state?.revision]), lazyStructureIdentity: Boolean(visibleFrame),
    purpose: 'advanced-region', active: showing, onError,
  });
  const selectionHandle = useRef<TaskSelectionHandle | undefined>(undefined);
  const requestSelection: RequestFingertipSelection = intent => {
    const shown = prepared ? capturePresented() : undefined;
    if (shown && shown.structure !== captureStructure) throw Error('当前构型帧正在载入，请等画布显示完成。');
    const seal = capture.selectionPort;
    const handle = capture.requestSelection({
      ...intent, origin: intent.origin ?? 'interactive', initialAtomIds: intent.initialAtomIds ?? [], contextKey: seal.contextKey, owner: seal.owner,
      purpose: 'advanced-region', kind: intent.kind === 'atoms' ? 'atoms' : 'coordinate',
      onEnd(result) { selectionHandle.current = undefined; setCaptureAnchor(undefined); intent.onEnd?.(result); },
    }, { contextKey: seal.contextKey, structure: captureStructure, assertCurrent: seal.assertCurrent,
      periodicImages: Boolean(captureStructure.cell?.pbc.some(Boolean)), initialImages:intent.initialImages,
      orderedAtoms: intent.orderedAtoms });
    selectionHandle.current = handle;
    if (shown) setCaptureAnchor({...shown,warnings:prepared?.frame===shown.frame ? prepared.warnings : []});
    return handle;
  };
  function confirmSelection() {
    try { selectionHandle.current?.confirm(); }
    catch (cause) { onError(issueText(cause)); }
  }

  const objectPreview = useMemo(createFingertipObjectPreview, [model.id, documentEpoch]);
  const [canvasFocus, setCanvasFocus] = useState<FingertipCanvasFocus>();
  const focusObject = useCallback((focus: Omit<FingertipCanvasFocus, 'serial'>) =>
    setCanvasFocus(previous => ({ ...focus, serial:(previous?.serial??0)+1 })), []);
  const visibleRunId = visibleRun?.id;
  const bondGraph = prepared?.bondGraph;
  const identity = useMemo<PresentedFrame['identity'] | undefined>(() => atomsMatch && visibleRunId && visibleFrame && frameRequest ? {
    sourceId: visibleRunId, sourceRevision: frameRequest.sourceKey, frameIndex: visibleFrame.index,
    requestId: JSON.stringify([model.id, documentEpoch, visibleRunId, visibleFrame.index, state.frameViewRevision ?? 0, visibleFrame.id ?? null, bondGraph]),
  } : undefined, [atomsMatch, visibleRunId, visibleFrame, frameRequest, model.id, documentEpoch, state.frameViewRevision, bondGraph]);
  const submitted = useRef<ViewportRenderIdentity | undefined>(undefined);
  pendingSource.current = identity && displayed && visibleRun && visibleFrame
    ? { identity, structure: displayed, run: visibleRun, frame: visibleFrame, bondGraph } : undefined;
  if (!showing || !prepared) presentedSource.current = undefined;
  const [submittedIdentity, setSubmittedIdentity] = useState<ViewportRenderIdentity>();
  const noteSubmission = useCallback((received: ViewportRenderIdentity) => {
    const live = previewScene.getSnapshot();
    const next = sameViewportRenderIdentity(live?.identity,received) ? live : pendingSource.current;
    if (!next || !sameViewportRenderIdentity(next.identity, received)) return;
    const previous = presentedSource.current;
    presentedSource.current = next;
    if (!next.frame.pendingObservation && next.bondGraph !== 'preview' && next.bondGraph !== 'unavailable') {
      const { identity, structure, run, frame, bondGraph } = next;
      lastPresented.current = { owner: presentationOwner, identity, structure, runId: run.id, frame, bondGraph };
    }
    if (sameViewportRenderIdentity(submitted.current, received)) return;
    submitted.current = received;
    if (next.bondGraph === 'preview' && controller) {
      previewReadout.publish({ state: controller.getState(), runId: next.run.id, index: next.frame.index,
        frameId: next.frame.id, warnings: [] });
      // Pointer previews already updated the canvas. Only the pane that reads
      // the submitted frame needs each acknowledgement. The first usable
      // frame still opens the workspace snapshot/structure actions.
      if (previous?.run.id === next.run.id && !previous.frame.pendingObservation) return;
    }
    setSubmittedIdentity(received);
  }, [controller, presentationOwner, previewReadout, previewScene]);
  const warnings = prepared?.warnings;
  const presentation = useMemo(() => visibleRunId && visibleFrame && identity && sameViewportRenderIdentity(identity, submittedIdentity)
    ? { runId: visibleRunId, index: visibleFrame.index, frameId: visibleFrame.id, warnings: warnings ?? [] } : undefined,
  [visibleRunId, visibleFrame, identity, submittedIdentity, warnings]);
  if (presentation && pendingSource.current) presentedSource.current = pendingSource.current;
  const frameKey = identity?.requestId;
  function displayedFrame(): PresentedFrame {
    const captured = presentedSource.current;
    const current = controller?.getState();
    const run = current?.runs.find(item => item.id === captured?.run.id);
    if (!showing || !captured || !run || run.frames[captured.frame.index] !== captured.frame ||
      !sameViewportRenderIdentity(submitted.current, captured.identity)) {
      throw Error('当前构型帧正在载入，请等画布显示完成。');
    }
    return { ...captured, run };
  }
  function readDisplayed(): PresentedFrame | undefined {
    try { return displayedFrame(); } catch { return; }
  }
  function capturePresented(): PresentedFrame {
    const captured = displayedFrame();
    if (captured.bondGraph !== 'preview' && captured.bondGraph !== 'unavailable') return captured;
    const exact = framePresentation?.exactFor(captured.run, captured.frame);
    if (!exact) throw Error('当前构型帧的精确键图正在准备，请稍后重试。');
    return { ...captured, structure: exact.structure, bondGraph: exact.bondGraph };
  }
  async function captureExactDisplayed(captured = displayedFrame(), signal?: AbortSignal): Promise<PresentedFrame> {
    if (captured.frame.pendingObservation) throw Error('当前构型尚在等待首帧，请等画布显示完成。');
    const needsExact = captured.bondGraph === 'preview' || captured.bondGraph === 'unavailable';
    const result = needsExact ? await framePresentation?.prepare(captured.run,captured.frame,signal,captured.bondGraph === 'unavailable') : undefined;
    if (needsExact && result?.bondGraph !== 'exact') throw Error('当前构型帧的精确键图不可用。');
    const scope = activeScope.current;
    const run = controller?.getState().runs.find(item => item.id === captured.run.id);
    if (!scope.showing || scope.presentationOwner !== presentationOwner || !run || run.frames[captured.frame.index] !== captured.frame)
      throw Error('当前构型帧所属来源已变化，请重新选择。');
    return result ? { ...captured, run, structure: result.structure, bondGraph: result.bondGraph } : { ...captured, run };
  }
  // Project material selection can read the last submitted geometry after the
  // tab is hidden. Keep the existing active-view gates for edit and snapshot.
  function readLastPresented(): PresentedFrame | undefined {
    const captured = lastPresented.current;
    if (captured?.owner !== presentationOwner) return;
    const run = controller?.getState().runs.find(item => item.id === captured.runId);
    if (run?.request.documentId !== model.id || run.frames[captured.frame.index] !== captured.frame) return;
    return { identity: captured.identity, structure: captured.structure, run, frame: captured.frame, bondGraph: captured.bondGraph };
  }
  function captureFrame({ displayed: acceptDisplayed = false }: { displayed?: boolean } = {}) {
    const captured = capturePresented();
    if (!acceptDisplayed && (!sameViewportRenderIdentity(identity,captured.identity) ||
      !captureAnchor && (captured.run.id !== state.selectedRunId || captured.frame.index !== state.selectedFrame))) {
      throw Error('当前构型帧正在载入，请等画布显示完成。');
    }
    return captured.structure;
  }
  const playableRun = state.runs.find(run=>run.id===state.selectedRunId);
  const observeFrames = useTrajectoryObservationEnabled() && showing;
  const seekFromPlayback = useCallback((action:FingertipAction) => {
    try {
      if (observeFrames && action.type === 'seek' && 'index' in action) {
        emitTrajectoryObservation({ type: 'fingertip-request', documentId: model.id, runId: action.runId,
          index: action.index, at: performance.now() });
      }
      controller?.dispatch(action);
    }
    catch(cause) { onError(issueText(cause)); }
  },[controller, model.id, observeFrames, onError]);
  const followingLatest = Boolean(controller?.isFollowingLatest());
  const renderedPlayback = controller?.isDragging() ? presentedSource.current?.frame : presentation ? visibleFrame : undefined;
  const player = useFingertipPlayback(playableRun, state.selectedFrame, renderedPlayback,
    showing && !capture.viewportCapture, followingLatest, seekFromPlayback, framePresentation, onError,
    controller?.getState);
  const playbackActivity = useRef({ playing: false, previewing: false });
  playbackActivity.current = { playing: player?.playing === true, previewing: followingLatest };
  const observeCompletion = useCallback((event: ViewportRenderCompletion) =>
    emitTrajectoryRenderCompletion(event, { ...playbackActivity.current, prepared: true }), []);
  const playback = player && { ...player,
    onPlay: () => { controller?.setFollowingLatest(false); player.onPlay(); },
    onPause: () => { controller?.setFollowingLatest(false); player.onPause(); },
  };
  function snapshotSource(current: FingertipState, following: boolean) {
    const captured = presentedSource.current;
    const run = captured?.run.id === current.selectedRunId
      ? current.runs.find(item => item.id === current.selectedRunId) : undefined;
    if (!showing || !captured || !run || captured.frame.pendingObservation ||
        run.frames[captured.frame.index] !== captured.frame ||
        !sameViewportRenderIdentity(submitted.current, captured.identity)) return;
    // Continuous viewing may already have requested its next frame. Capture the
    // complete scene still on the canvas. A manual seek must reach its target.
    if (player?.playing || following && fingertipRunLive(run) || current.selectedFrame === captured.frame.index)
      return { ...captured, run };
  }
  const [superposePullingMd, setSuperposePullingMd] = useState(false);
  const snapshotReady = Boolean(snapshotSource(state, followingLatest));
  const transform = displayed && visibleRun && visibleFrame &&
    !(visibleRun.operation === 'finger' && state.fingerEnabled)
    ? fingertipFrameAlignment(displayed, visibleRun, visibleFrame, { forceSuperpose: superposePullingMd }) : undefined;
  const observed = useMemo(() => displayed && visibleRunId && visibleFrame && frameRequest
    ? { request: frameRequest, frame: visibleFrame, ownerKey: visibleRunId } : undefined, [displayed, visibleRunId, visibleFrame, frameRequest]);
  const canvasAvailable = showing && !capture.viewportCapture;
  const canvasMode = actions?.role === 'finger' || state.activeTaskId === state.finger.id ? 'fingertip' : 'deformation';
  const activeCard = state.cards.find(card => card.id === state.activeTaskId);
  const canvasTaskId = canvasMode === 'fingertip' ? state.finger.id : state.activeTaskId;
  const canvasTaskLive = state.runs.some(run => run.taskId === canvasTaskId && fingertipRunLive(run));
  const displayedTail = Boolean(visibleFrame && visibleFrame === visibleRun?.frames.at(-1) &&
    visibleRun?.id === state.selectedRunId && visibleFrame.index === state.selectedFrame);
  const editableFingerFrame = actions?.role === 'finger' && Boolean(presentation) && !player?.playing && displayedTail;
  const measurements = visibleRun?.measurements;
  const canvasStructure = displayed ?? model.draft.structure;
  const canvas = useMemo(() => {
    if (!canvasAvailable || !controller) return;
    const next = fingertipCanvasOptions({
      controller, structure: canvasStructure, active: true,
      mode: canvasMode, cardId: canvasTaskId,
      observed, fingerDraft: editableFingerFrame,
      measurements: measurements?.map(row => ({ ...row, label: row.label ?? row.type })),
      allowPreview: !observed, previewSerial: canvasFocus?.serial,
      selectedObject: canvasFocus, onSelectObject: focusObject,
    });
    return next && { ...next, onObjectPreview: objectPreview.set, dragEnabled: next.dragEnabled && !fingerDraftInvalid };
  }, [canvasAvailable, controller, canvasStructure, canvasMode, canvasTaskId, activeCard, canvasTaskLive,
    state.revision, state.finger, state.fingerEnabled, observed, editableFingerFrame, measurements,
    canvasFocus, focusObject, objectPreview, fingerDraftInvalid]);
  previewPublisher.current = (data,revision) => {
    if (!controller || !canvasAvailable || !matchingAtoms(data.structure,model.draft.structure)) return;
    const {run,frame,structure}=data;
    const snapshot=controller.getState();
    const next=fingertipCanvasOptions({controller,structure,active:true,mode:'fingertip',cardId:snapshot.finger.id,
      observed:{request:fingertipFrameRequest(run,frame),frame,ownerKey:run.id},fingerDraft:false,
      measurements:run.measurements?.map(row=>({...row,label:row.label??row.type})),allowPreview:false,
      previewSerial:canvasFocus?.serial,selectedObject:canvasFocus,onSelectObject:focusObject});
    if (!next) return;
    previewScene.publish({ documentId:model.id, structure, run, frame, bondGraph:'preview',
      identity:{sourceId:run.id,sourceRevision:fingertipFrameRequest(run,frame).sourceKey,frameIndex:frame.index,
        requestId:JSON.stringify([model.id,documentEpoch,run.id,frame.index,revision,frame.id??null,'preview'])},
      canvas:{...next,dragEnabled:next.dragEnabled&&!fingerDraftInvalid,onObjectPreview:objectPreview.set} });
  };
  useEffect(() => {
    if (liveScene) return;
    previewScene.publish(undefined);
    previewReadout.publish(undefined);
  }, [liveScene,previewScene,previewReadout]);

  const rawText = electronicDraft.draft;
  const values = electronicDraft.values;
  const electronicAtoms = model.draft.structure.atoms;
  const charge = values?.charge ?? NaN, multiplicity = values?.multiplicity ?? NaN;
  const electronicIssue = electronicAtoms.length
    ? values ? electronicStateError(electronicAtoms, charge, multiplicity) : '请填写整数电荷及正整数多重度。'
    : null;
  function electronicEdit(operation: () => void) {
    try { operation(); }
    catch (cause) { onError(issueText(cause)); }
  }
  const electronic: BaseElectronicStateFieldsProps = {
    charge, multiplicity, confirmed: model.electronicStateConfirmed === true && !rawText.deferred && !electronicIssue,
    disabled: !showing || !electronicAtoms.length || actions?.role==='trajectory' || Boolean(recordedFinger), confirmationDisabled: store.isRuntimeSessionActive?.() || Boolean(rawText.pairingError),
    error: electronicIssue, warning: rawText.pairingError || (values && electronicStateWarning(electronicAtoms, charge, multiplicity)),
    rawText: { charge: rawText.chargeText, multiplicity: rawText.multiplicityText },
    rawInvalid: { charge: !/^[+-]?\d+$/.test(rawText.chargeText) || !Number.isSafeInteger(Number(rawText.chargeText)),
      multiplicity: !/^\+?\d+$/.test(rawText.multiplicityText) || !Number.isSafeInteger(Number(rawText.multiplicityText)) || Number(rawText.multiplicityText) < 1 },
    onChargeChange: value => electronicEdit(() => electronicDraft.change('charge', String(value))),
    onMultiplicityChange: value => electronicEdit(() => electronicDraft.change('multiplicity', String(value))),
    onRawTextChange: (field, text) => electronicEdit(() => electronicDraft.change(field, text)),
    onRawTextCommit: (field, text) => electronicEdit(() => { electronicDraft.commit(field, text); }),
    onConfirm: () => electronicEdit(() => {
      const pair = electronicDraft.commit();
      if (pair?.error) throw Error(pair.error);
      if (!electronicDraft.flush(true)) throw Error('当前模型电子态尚未确认。');
    }),
  };
  function updateLevel(patch: Partial<PesMethodDraft>) {
    if (!project || actions?.role==='trajectory' || recordedFinger) return;
    try {
      const next = project.read();
      const calculationLevel = checkedProjectCalculationLevel({ ...level, ...patch });
      if (calculationLevel) {
        const applied=project.write({ ...next, calculationLevel });
        actions?.setLevel?.(applied.calculationLevel);
      }
    } catch (cause) { onError(issueText(cause)); }
  }
  async function dispatch(action: FingertipAction) {
    try {
      if (action.type === 'activate' || action.type === 'set-preset' || action.type === 'remove-card' ||
          action.type === 'undo-drag' || action.type === 'redo') capture.cancel();
      if (action.type === 'undo-drag' || action.type === 'redo') player?.onPause();
      if (action.type === 'enable-finger' && action.enabled && actions && actions.role !== 'finger') {
        await actions.openFinger(state); return;
      }
      const launchesRun = action.type === 'start-md' || action.type === 'start-optimize' ||
        action.type === 'continue' || action.type === 'recover-continue' || action.type === 'recalculate';
      if (launchesRun || action.type === 'enable-finger' && action.enabled) await project?.prepare();
      if (launchesRun) player?.onPause();
      if (action.type === 'adopt') {
        const captured = capturePresented();
        const ref = fingertipFrameRef(captured.run, captured.frame);
        const matches = 'sourceFrame' in action ? ref.runId === action.sourceFrame.runId && ref.frameId === action.sourceFrame.frameId &&
          (action.sourceFrame.segmentId === undefined || ref.segmentId === action.sourceFrame.segmentId)
          : ref.runId === action.runId && captured.frame.index === action.index;
        if (!matches)
          throw Error('当前构型帧正在载入，请等画布显示完成。');
        if(actions){actions.snapshot(captured);return;}
      }
      await controller?.dispatch(action);
    } catch (cause) { onError(issueText(cause)); }
  }
  return { showing, state, resolveFrame: controller?.resolveFrame, level: actions?.role==='trajectory' ? frameRequest?.level??level : level, levelReadOnly:Boolean(recordedFinger),
    electronic, updateLevel, dispatch, canvasFocus, focusObject, canvas, objectPreview, capture, requestSelection, presentation,
    confirmSelection, displayed, identity, noteSubmission, observeCompletion: observeFrames ? observeCompletion : undefined,
    frameKey, captureFrame, capturePresented, captureExactDisplayed, bondGraph, readLastPresented, readDisplayed,
    liveScene, previewReadout: liveScene ? previewReadout : undefined,
    visibleRun, visibleFrame, frameRequest, playback, transform, snapshotReady,
    superposePullingMd, setSuperposePullingMd,
    takeSnapshot:()=>{
      const current = controller?.getState();
      const captured = current && snapshotSource(current, Boolean(controller?.isFollowingLatest()));
      if (!captured) { onError('当前构型帧正在载入，请等画布显示完成。'); return; }
      if ((captured.bondGraph === 'preview' || captured.bondGraph === 'unavailable') && actions) {
        void captureExactDisplayed(captured).then(source => actions.snapshot(source)).catch(cause => onError(issueText(cause)));
      } else void dispatch({ type:'adopt', sourceFrame:fingertipFrameRef(captured.run,captured.frame) });
    },
    takeModelSnapshot:()=>{try{actions?.snapshotModel(state);}catch(cause){onError(issueText(cause));}},
    followingLatest,
    followLatest:()=>{player?.onPause();controller?.setFollowingLatest(!followingLatest);},
    live: showing && state?.runs.some(fingertipRunLive) === true };
}
