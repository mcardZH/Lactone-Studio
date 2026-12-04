import { useEffect, useRef, useState } from 'react';
import { fingertipRunLive, type FingertipAction, type FingertipFrame, type FingertipRun, type FingertipState } from '../../../modeling/fingertip/contracts';
import type { TrajectoryRange } from '../../../results/contracts';
import { advancePlayback, playbackRange, type PlaybackDirection, type PlaybackMode } from '../../../results/playback';
import type { PreparationSnapshot } from '../../../results/prepared-trajectory';
import type { TrajectoryControlsProps } from '../../results/TrajectoryControls';
import { fingertipPreparedPrefix, type FingertipFramePresentation, type FingertipPlaybackBatch } from './frame-presentation';

type Playback = { runId: string; segmentId: string; batch: FingertipPlaybackBatch };
type Preparation = Playback & { phase: 'loading' | 'cancelled' | 'failed'; snapshot: PreparationSnapshot };
type Load = Playback & { abort: AbortController; play: boolean };
type PlaybackState = Pick<FingertipState, 'runs' | 'selectedRunId' | 'selectedFrame'>;

function selectedRange(range: TrajectoryRange | undefined, count: number): TrajectoryRange {
  return range && count > Math.max(range.start, range.end) ? range : { start: 0, end: Math.max(0, count - 1), stride: 1 };
}

function latestSegment(run: FingertipRun) { return run.segments?.at(-1)?.id ?? run.request.runId; }

function isCurrentBatch(run: FingertipRun | undefined, playback: Playback) {
  return run?.id === playback.runId && latestSegment(run) === playback.segmentId &&
    fingertipPreparedPrefix(playback.batch.frames, run.frames);
}

/** The common bar and the result curves navigate the same source frames. */
export function useFingertipPlayback(run: FingertipRun | undefined, index: number, rendered: FingertipFrame | undefined,
  active: boolean, followingLatest: boolean, dispatch: (action: FingertipAction) => unknown, presentation: FingertipFramePresentation | undefined,
  onError: (message: string) => void, readState?: () => PlaybackState): TrajectoryControlsProps | undefined {
  const [playback, setPlayback] = useState<Playback>();
  const activePlayback = useRef<Playback | undefined>(undefined);
  const [preparation, setPreparation] = useState<Preparation>();
  const [fps, setFps] = useState(15);
  const [direction, setDirection] = useState<PlaybackDirection>(1);
  const [mode, setMode] = useState<PlaybackMode>('once');
  const [configuredRange, setRange] = useState<{ runId: string; value: TrajectoryRange }>();
  const loading = useRef<Load | undefined>(undefined);
  const frameStartedAt = useRef(0);
  const preparedBatches = useRef(new WeakSet<FingertipPlaybackBatch>());
  const count = run?.frames.length ?? 0;
  const runId = run?.id;
  const requested = run?.frames[index];
  const range = selectedRange(configuredRange?.runId === runId ? configuredRange?.value : undefined, count);
  const selectedPreparation = preparation && isCurrentBatch(run, preparation) ? preparation : undefined;
  const playing = Boolean(active && playback && isCurrentBatch(run, playback));
  const current = useRef({ run, index, active, range, direction, mode, dispatch, onError, readState });
  current.current = { run, index, active, range, direction, mode, dispatch, onError, readState };

  const readCurrent = () => {
    const live = current.current, state = live.readState?.();
    return state ? { ...live, index: state.selectedFrame,
      run: state.runs.find(item => item.id === state.selectedRunId) } : live;
  };
  const pause = () => {
    activePlayback.current = undefined;
    if (loading.current) loading.current.play = false;
    setPlayback(undefined);
  };

  useEffect(() => {
    setPlayback(undefined);
    setPreparation(undefined);
    return () => {
      activePlayback.current = undefined;
      const request = loading.current;
      loading.current = undefined;
      request?.abort.abort();
    };
  }, [active, runId, presentation]);

  useEffect(() => {
    if (playback && !playing) pause();
    const request = loading.current;
    if (request && !isCurrentBatch(run, request)) {
      loading.current = undefined;
      request.abort.abort();
      setPreparation(undefined);
    }
  }, [playing, playback, run]);

  useEffect(() => {
    if (!playing || !playback || rendered !== requested) return;
    const { batch } = playback;
    const length = batch.frames.length;
    const interval = 1000 / fps;
    const deadline = frameStartedAt.current + interval;
    const timer = setTimeout(() => {
      if (activePlayback.current !== playback) return;
      const next = advancePlayback(index, selectedRange(range, length), length, direction, mode);
      const live = readCurrent();
      if (!live.active || !isCurrentBatch(live.run, playback)
        || next.stopped || live.run?.frames[next.index] !== batch.frames[next.index]) {
        pause();
        return;
      }
      if (live.index !== index) return;
      // Pace start to start, while requiring the previous scene's ack. After
      // a stall, discard excess accumulated lateness instead of skipping frames.
      frameStartedAt.current = Math.max(deadline, performance.now() - interval);
      live.dispatch({ type: 'seek', runId: playback.runId, index: next.index });
      if (next.direction !== direction) setDirection(next.direction);
    }, Math.max(0, deadline - performance.now()));
    return () => clearTimeout(timer);
  }, [playing, playback, rendered, requested, index, range.start, range.end, range.stride, direction, mode, fps]);

  const beginPlayback = (playback: Playback) => {
    const live = readCurrent();
    if (!live.active || !isCurrentBatch(live.run, playback)) return;
    const { batch, runId } = playback;
    const bounds = playbackRange(selectedRange(live.range, batch.frames.length), batch.frames.length);
    if (bounds.length < 2) return;
    const destination = live.direction === 1 ? bounds.first : bounds.last;
    const terminal = live.direction === 1 ? bounds.last : bounds.first;
    frameStartedAt.current = performance.now();
    if (live.index < Math.min(bounds.first, bounds.last) || live.index > Math.max(bounds.first, bounds.last)
      || (live.mode === 'once' && live.index === terminal)) {
      live.dispatch({ type: 'seek', runId, index: destination });
    }
    activePlayback.current = playback;
    setPlayback(playback);
  };

  const prepare = async (play: boolean) => {
    const {run,active}=readCurrent();
    if (!active || !run || run.frames.length < 2 || !presentation || loading.current) return;
    let batch: FingertipPlaybackBatch;
    try { batch = presentation.playback(run); }
    catch (cause) { onError(cause instanceof Error ? cause.message : String(cause)); return; }
    const source = { runId: run.id, segmentId: latestSegment(run), batch };
    const initial = batch.view.snapshot();
    if (preparedBatches.current.has(batch) || initial.completed === initial.total && !initial.paged) {
      setPreparation(undefined);
      if (play) beginPlayback(source);
      return;
    }
    const request = { ...source, abort: new AbortController(), play };
    loading.current = request;
    const report = (phase: Preparation['phase']) => setPreparation({ ...source, phase, snapshot: batch.view.snapshot() });
    const update = batch.view.subscribe(() => {
      if (loading.current === request) report('loading');
    });
    report('loading');
    try {
      await batch.view.prepare(request.abort.signal);
      if (loading.current !== request || !isCurrentBatch(readCurrent().run, request)) return;
      preparedBatches.current.add(batch);
      setPreparation(undefined);
      if (request.play) beginPlayback(source);
    } catch (cause) {
      if (loading.current !== request || !isCurrentBatch(readCurrent().run, request)) return;
      report(request.abort.signal.aborted ? 'cancelled' : 'failed');
      if (!request.abort.signal.aborted) current.current.onError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      update();
      if (loading.current === request) loading.current = undefined;
    }
  };

  if (!run || !count) return;
  const seek = (next: number) => {
    pause();
    dispatch({ type: 'seek', runId: run.id, index: next });
  };
  // Renderer acknowledgement paces playback. The loading label is reserved
  // for a cold, manually requested frame, never for submitting a ready scene.
  const liveFollow = followingLatest && Boolean(rendered) && fingertipRunLive(run) && index === count - 1;
  const busy = active && !liveFollow && !playing && !selectedPreparation && rendered !== requested
    && (!requested || !presentation?.cached(run, requested));
  return {
    resultId: run.id, projectionKey: run.id, count, index, playing, busy,
    preparation: selectedPreparation?.snapshot,
    loading: selectedPreparation?.phase === 'loading',
    loadCancelled: selectedPreparation?.phase === 'cancelled',
    loadFailed: selectedPreparation?.phase === 'failed',
    onCancelPreparation: () => loading.current?.abort.abort(),
    onPrepare: () => void prepare(false),
    disabled: !active || selectedPreparation?.phase === 'loading', seekDisabled: !active,
    fps, direction, mode, range,
    onPlay: () => void prepare(true), onPause: pause, onSeek: seek,
    onStep: next => {
      const live = readCurrent(), count = live.run?.frames.length ?? 0;
      if (count) seek(advancePlayback(live.index, { start: 0, end: count - 1, stride: 1 }, count, next, 'once').index);
    },
    onFps: value => { if (Number.isFinite(value) && value > 0 && Number.isFinite(1000 / value)) setFps(value); },
    onDirection: setDirection, onMode: setMode,
    onRange: value => {
      const live = readCurrent().run;
      if (live) { playbackRange(value, live.frames.length); setRange({ runId: live.id, value }); }
    },
  };
}
