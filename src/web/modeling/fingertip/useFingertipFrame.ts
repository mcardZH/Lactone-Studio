import { useEffect, useRef, useState } from 'react';
import type { FingertipController, FingertipFrameView } from '../../../modeling/fingertip/controller';
import { fingertipRunLive, type FingertipFrame, type FingertipState } from '../../../modeling/fingertip/contracts';
import type { FingertipFramePresentation, ObservedFingertipFrame } from './frame-presentation';

/** Prepare one scene at a time. Live native trajectories may arrive much faster than a viewport can draw. */
export function useFingertipFrame(controller: FingertipController | null | undefined, state: FingertipState, visible: boolean,
  presentation?: FingertipFramePresentation, onLiveFrame?: (data: ObservedFingertipFrame, revision: number) => void) {
  const [view, setView] = useState<{ controller: FingertipController; data: FingertipFrameView }>();
  const liveFrame = useRef(onLiveFrame);
  liveFrame.current = onLiveFrame;
  useEffect(() => {
    if (!controller || !visible) { setView(undefined); return; }
    let alive = true;
    let inFlight: { id: string; frame: FingertipFrame; revision: number; abort: AbortController } | undefined;
    let last: { frame: FingertipFrame; revision: number; preview: boolean } | undefined;
    let lastWarning: { runId: string; text: string } | undefined;
    const reportWarnings = (runId: string, warnings: readonly string[]) => {
      if (warnings.length) {
        const text = warnings.join(' ');
        if (lastWarning?.runId !== runId || lastWarning.text !== text) controller.report(text);
        lastWarning = { runId, text };
      } else lastWarning = undefined;
    };
    const refresh = () => {
      if (!alive) return;
      const current = controller.getState(), run = current.runs.find(r => r.id === current.selectedRunId);
      const frame = run?.frames[current.selectedFrame], revision = current.frameViewRevision ?? 0;
      if (!frame || !run) { inFlight?.abort.abort(); last = undefined; return; }
      // An active pointer owns the approximation. A live worker can also be
      // draining after the pointer was released, when the same frame needs its
      // genuine graph even if its coordinate identity did not change.
      if (presentation && run.operation === 'finger' && controller.isDragging() && !current.finishingGesture &&
          !frame.pendingObservation && current.selectedFrame === run.frames.length - 1) {
        inFlight?.abort.abort();
        if (last?.frame === frame && last.revision === revision && last.preview) return;
        last = { frame, revision, preview: true };
        try {
          const data = presentation.preview(run, frame);
          if (liveFrame.current) liveFrame.current(data, revision);
          else setView({ controller, data });
        } catch (error) { controller.report(error); }
        return;
      }
      if (inFlight) {
        const following = fingertipRunLive(run) && current.selectedFrame === run.frames.length - 1;
        const replaced = inFlight.frame !== frame && inFlight.frame.index === frame.index;
        if (inFlight.id !== run.id || inFlight.revision !== revision || replaced || (!following && inFlight.frame !== frame))
          inFlight.abort.abort();
        return;
      }
      if (last?.frame === frame && last.revision === revision && !last.preview) return;
      // Fast synchronous cache hit during prepared playback/scrubbing when no
      // manual retry (frameViewRevision bump) is pending: batches with the
      // controller state render in React 18 with zero async roundtrip.
      const retryPending = last !== undefined ? revision !== last.revision : revision > 0;
      const syncHit = !retryPending ? presentation?.peekSync?.(run, frame) : undefined;
      if (syncHit && syncHit.bondGraph !== 'preview') {
        last = { frame, revision, preview: false };
        setView({ controller, data: syncHit });
        reportWarnings(run.id, syncHit.warnings);
        return;
      }
      const abort = new AbortController();
      inFlight = { id: run.id, frame, revision, abort };
      void controller.prepareView(run, frame, abort.signal).then(data => {
        if (!alive || abort.signal.aborted) return;
        const latest = controller.getState(), sameRun = latest.runs.find(item => item.id === latest.selectedRunId);
        if (sameRun?.id !== run.id) return;
        if (sameRun.frames[latest.selectedFrame] !== frame &&
          !(fingertipRunLive(sameRun) && latest.selectedFrame === sameRun.frames.length - 1 && frame.index < latest.selectedFrame)) return;
        setView({ controller, data });
        reportWarnings(run.id, data.warnings);
      }).catch(error => { if (alive && !abort.signal.aborted) controller.report(error); }).finally(() => {
        if (!abort.signal.aborted) last = { frame, revision, preview: false };
        inFlight = undefined;
        refresh();
      });
    };
    const unsubscribe = controller.subscribe(refresh);
    refresh();
    return () => { alive = false; unsubscribe(); inFlight?.abort.abort(); };
  }, [controller, visible, presentation]);
  return visible && state.selectedRunId && view?.controller === controller ? view?.data : undefined;
}
