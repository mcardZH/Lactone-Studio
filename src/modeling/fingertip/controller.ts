import { isPesNetMethod } from '../pes/contracts';
import { clearBondEvidence } from '../../core/bond-semantics';
import { dispersionForNewNetRun, matchesNetDispersionDevice, observedNetDispersion, observedNetModel, sameNetDispersion } from '../pes/dispersion';
import { appliedNetSolvation, matchesNetSolvationEvidence, netMethodSupportsSolvation } from '../pes/net-solvation';
import type { Structure, Vector3 } from '../../core/types';
import { fractionalToCartesian, validatePeriodicEndpointImages } from '../../core/periodic';
import type { ModelCoordinate } from '../contracts';
import type { PesMethodDraft } from '../pes/contracts';
import {
  FINGERTIP_DEFAULT_FINAL_RELAX_STEPS, FINGERTIP_DEFAULT_HYDROGEN_TREATMENT, FINGERTIP_DEFAULT_INTEGRATION_STEP_FS,
  FINGERTIP_DEFAULT_OPTIMIZER_STEP_ANGSTROM,
  FINGERTIP_DEFAULT_COUPLING_TIME_FS, FINGERTIP_DEFAULT_PULL_STIFFNESS,
  fingertipFlexibleConstraints, fingertipFrameRef, fingertipFrameRequest, fingertipMdSettingsIssue, fingertipRunLive, type FingertipAction, type FingertipCard,
  type FingertipDeformationMode, type FingertipDragInput, type FingertipEvent, type FingertipFrame, type FingertipGesture,
  type FingertipFrameRef, type FingertipMdRestart, type FingertipRequest, type FingertipRun, type FingertipSegment,
  type FingertipSettings, type FingertipState,
} from './contracts';
import { createEmptyFingertipCard, createFingertipPreset, defaultFingertipSettings, fingertipDefaults } from './presets';
import { fingertipCentroid, fingertipImageMap, resolveFingertipAtoms } from './geometry';
import { createFingertipDrag, nextFingertipStep, type FingertipDragPath } from './drag';
import type { FingertipNativeBridge } from './native-port';
import { appendFingertipFrames, fingertipFrameRange, joinFingertipFrameRanges } from './frame-sequence';

export interface FingertipSource {
  documentId: string;
  modelId: string;
  sourceRevision: number;
  sourceKey: string;
  structure: Structure;
  level: PesMethodDraft;
  charge: number;
  multiplicity: number;
  confirmed: boolean;
  frozenAtomIds: string[];
  constraints: ModelCoordinate[];
  selectedAtomIds: string[];
}
export interface FingertipFrameView { structure: Structure; run: FingertipRun; frame: FingertipFrame; warnings: string[];
  bondGraph?: 'preview' | 'exact' | 'unavailable' }
export interface FingertipControllerDependencies {
  prepareFrame?(run: FingertipRun, frame: FingertipFrame, signal?: AbortSignal, retry?: boolean): Promise<FingertipFrameView>;
  source(): FingertipSource;
  adopt(structure: Structure, run: FingertipRun, frame: FingertipFrame): unknown;
  adoptCreatesSnapshot?(): boolean;
  openTrajectory?(request: FingertipRequest): FingertipController | undefined;
  retireFingerMode?(): void;
}
type ViewHistory = Pick<FingertipState, 'cards' | 'finger' | 'activeTaskId' | 'fingerEnabled' | 'selectedRunId' | 'selectedFrame'>;
type ResolvedFrame = { run: FingertipRun; frame: FingertipFrame; ref: FingertipFrameRef };
type ScreenDelta = { x: number; y: number };
interface Gesture {
  path: FingertipDragPath;
  latest: Vector3;
  screen?: ScreenDelta;
  sequence: number;
  pending?: number;
  ready: boolean;
  ended: boolean;
  released?: true;
  cancelled?: boolean;
  undoRequested?: boolean;
  settled?: boolean;
  committed: boolean;
}

interface NativeExecution {
  request: FingertipRequest;
  trajectoryId: string;
  startFrame: number;
  base?: FingertipFrame;
  nextIndex: number;
  dispatched: boolean;
  stopping?: Promise<void>;
  lastFrame?: FingertipFrame;
  timeFs?: number;
  steps?: number;
}

export function emptyFingertipState(): FingertipState {
  const finger = { id: 'finger', settings: defaultFingertipSettings(), frozen: [] };
  return { revision: 0, cards: [], finger, activeTaskId: finger.id, runs: [], selectedRunId: null,
    selectedFrame: 0, fingerEnabled: false, canUndo: false, canRedo: false };
}

const vector = (v: unknown): v is Vector3 => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);
const unique = (ids: string[]) => [...new Set(ids)];
const historyOf = ({ cards, finger, activeTaskId, fingerEnabled, selectedRunId, selectedFrame }: FingertipState): ViewHistory =>
  ({ cards, finger, activeTaskId, fingerEnabled, selectedRunId, selectedFrame });
/** Attach the per-site references to the immutable segment submitted to the host and saved with its frames. */
export function sealSpringReferences(request: FingertipRequest, previous?: FingertipRequest) {
  const settings = request.card ?? request;
  if (!settings.springs?.some(spring => spring.mode === 'per-atom')) return;
  const previousSprings = (previous?.card ?? previous)?.springs;
  const atoms = new Map(request.structure.atoms.map(atom => [atom.id, atom]));
  settings.springs = settings.springs.map(spring => {
    if (spring.mode !== 'per-atom') return spring;
    const prior = previousSprings?.find(item => item.id === spring.id && item.mode === 'per-atom');
    const saved = new Map(prior?.atoms.map((id, index) => [id, prior.referencePositions?.[index]]));
    const referencePositions = spring.atoms.map((id): Vector3 => {
      const kept = saved.get(id);
      if (kept) return [...kept];
      const atom = atoms.get(id);
      if (!atom) throw Error('逐原子约束的原子已不在本段来源结构中。');
      return [atom.x, atom.y, atom.z];
    });
    return { ...spring, referencePositions };
  });
}

const frameGeometries = new WeakMap<FingertipFrame, { request: FingertipRequest; structure: Structure }>();

const lastGesture = (run: FingertipRun) => run.gestures?.[(run.gestureCursor ?? run.gestures.length) - 1];
const gestureAvailability = (run: FingertipRun) => ({
  canUndo: !!lastGesture(run),
  canRedo: (run.gestureCursor ?? 0) < (run.gestures?.length ?? 0),
});

function fingerSettings(settings: FingertipSettings, previous?: FingertipSettings): FingertipSettings {
  const resolve = <K extends keyof FingertipSettings>(key: K) => settings[key] ?? previous?.[key];
  const optimizer = resolve('optimizer') ?? 'lbfgs';
  const convergencePreset = resolve('convergencePreset') ?? 'loose';
  const finalRelax = resolve('finalRelax') ?? FINGERTIP_DEFAULT_FINAL_RELAX_STEPS;
  const maxOptimizerStep = resolve('maxOptimizerStep') ?? FINGERTIP_DEFAULT_OPTIMIZER_STEP_ANGSTROM;
  const fmaxHartreePerBohr = resolve('fmaxHartreePerBohr');
  if (!['lbfgs','fire2','tric-rfo','tric','sqnm','bfgs','precon-exp'].includes(optimizer)) throw Error('请选择可用的指尖优化算法。');
  if (!['loose', 'medium', 'tight', 'custom'].includes(convergencePreset) ||
      (fmaxHartreePerBohr !== undefined && (!Number.isFinite(fmaxHartreePerBohr) || fmaxHartreePerBohr <= 0)) ||
      (convergencePreset === 'custom' && fmaxHartreePerBohr === undefined))
    throw Error('请填写有效的指尖优化收敛标准。');
  if (!Number.isSafeInteger(settings.relax) || settings.relax < 0 ||
      !Number.isSafeInteger(finalRelax) || finalRelax < 1)
    throw Error('请填写有效的指尖优化步数。');
  if (!Number.isFinite(maxOptimizerStep) || maxOptimizerStep <= 0) throw Error('最大单步位移应大于零。');
  const {interactiveBudgetMs, ...draft} = settings;
  if (interactiveBudgetMs !== undefined && (!Number.isFinite(interactiveBudgetMs)||interactiveBudgetMs<=0)) throw Error('交互预算须为正的有限毫秒数。');
  return { ...draft, optimizer, convergencePreset, finalRelax, maxOptimizerStep,
    ...(interactiveBudgetMs !== undefined && {interactiveBudgetMs}),
    ...(fmaxHartreePerBohr === undefined ? {} : { fmaxHartreePerBohr }) };
}

function executableControls(card: FingertipCard, operation: FingertipDeformationMode): FingertipCard {
  if (operation !== 'optimize') return { ...card, mode: 'md',
    ...(card.loadingSchedule === 'staged-v1' && { loads: card.loads.map(load => load.kind === 'constant' ? load :
      { ...load, kind: 'spring' as const, stiffness: load.stiffness ?? FINGERTIP_DEFAULT_PULL_STIFFNESS }) }) };
  return { ...card, mode: operation,
    loads: card.loads.map(load => ({ ...load, kind: 'displacement' })),
    walls: card.walls.map(wall => wall.mode === 'static' ? wall : { ...wall, mode: 'distance',
      ...(wall.shape === 'sphere' && wall.targetRadius === undefined ? { targetRadius: wall.radius - wall.travel } : {}),
    }),
  };
}

function upgradeLoadingCard(card: FingertipCard): FingertipCard {
  if (card.loadingSchedule === 'staged-v1') return card;
  const { legacyOutputAligned: _, ...source } = card;
  return { ...source, loadingSchedule: 'staged-v1', thermostat: card.temperature === 0 ? 'off' : 'v-rescale',
    loads: card.loads.map(load => load.kind === 'constant' ? load :
      { ...load, kind: 'spring', stiffness: load.stiffness ?? FINGERTIP_DEFAULT_PULL_STIFFNESS }),
    walls: card.walls.map(wall => wall.mode === 'static' ? wall :
      { ...wall, mode: 'distance', ...(wall.shape === 'sphere' && wall.targetRadius === undefined
        ? { targetRadius: wall.radius - wall.travel } : {}) }),
  };
}

function matchingContinuationCard(previous: FingertipCard, next: FingertipCard, operation: FingertipDeformationMode) {
  const controls = ({ duration, steps, intervalFs, loads, walls, springs, ...card }: FingertipCard) => ({
    ...card,
    ...(card.loadingSchedule !== 'staged-v1' && { intervalFs }),
    springs: springs?.map(spring => {
      if (spring.mode !== 'per-atom') return spring;
      const { atoms, images, referencePositions, ...settings } = spring;
      return settings;
    }),
    loads: loads.map(({ force, target, ramp, ...load }) => load),
    walls: walls.map(({ force, travel, duration, targetRadius, ...wall }) => wall),
  });
  const signature = (card: FingertipCard) => JSON.stringify(controls(executableControls(card, operation)), (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value);
  return (next.mode ?? operation) === operation && signature(previous) === signature(next);
}

function applyContinuationSettings(origin: FingertipCard, settings: FingertipCard): FingertipCard {
  const loads = new Map(settings.loads.map(load => [load.id, load]));
  const walls = new Map(settings.walls.map(wall => [wall.id, wall]));
  if (origin.loads.some(load => !loads.has(load.id)) || origin.walls.some(wall => !walls.has(wall.id)))
    throw Error('草稿与轨迹对象不匹配。更换对象请先创建快照。');
  const siteDrafts = new Map(settings.springs?.filter(spring => spring.mode === 'per-atom').map(spring => [spring.id, spring]));
  return { ...origin, duration: settings.duration, steps: settings.steps,
    ...(origin.springs && {springs:origin.springs.map(spring => {
      const draft = spring.mode === 'per-atom' ? siteDrafts.get(spring.id) : undefined;
      return draft ? {...spring, atoms:draft.atoms, images:draft.images} : spring;
    })}),
    ...(origin.loadingSchedule === 'staged-v1' && { intervalFs: settings.intervalFs }),
    loads: origin.loads.map(load => {
      const { force, target, ramp } = loads.get(load.id)!;
      return { ...load, force, target, ramp };
    }),
    walls: origin.walls.map(wall => {
      const { force, travel, duration, targetRadius } = walls.get(wall.id)!;
      return { ...wall, force, travel, duration, targetRadius };
    }),
  };
}

export function fingertipCardAtFrame(card: FingertipCard, frame: FingertipFrame, structure: Pick<Structure, 'cell'>): FingertipCard {
  return { ...card, walls: card.walls.map(wall => {
    const pose = frame.objects?.[wall.id];
    let center = pose?.center;
    if (center && wall.image?.some(Boolean)) {
      if (!structure.cell) throw Error('此墙的参考晶格像缺少所属晶胞。');
      // Recorded centers are absolute points in the chosen image. The
      // worker adds wall.image to a card's base-cell center on every run.
      const shift = fractionalToCartesian(structure.cell, wall.image, false);
      center = center.map((value, axis) => value - shift[axis]) as Vector3;
    }
    return { ...wall, ...(pose?.position === undefined ? {} : { position: pose.position }),
      ...(pose?.radius === undefined ? {} : { radius: pose.radius }),
      ...(center === undefined ? {} : { center }) };
  }) };
}

/** Each accepted frame keeps its source atom order, unwrapped coordinates, electronic state and exact working cell. */
export function fingertipFrameStructure(run: FingertipRun, frame: FingertipFrame, retain = true): Structure {
  const request = fingertipFrameRequest(run, frame);
  const present = frameGeometries.get(frame);
  if (present?.request === request) return present.structure;
  const source = request.structure;
  if (frame.coordinates.length !== source.atoms.length) throw Error('轨迹帧与来源原子数不符。');
  const atoms = source.atoms.map((atom, i) => {
    const [x, y, z] = frame.coordinates[i];
    return { ...atom, x, y, z };
  });
  // The source retains the original calculation. A moving frame keeps its graph
  // and drawing order, with the source calculation evidence removed.
  const { molfile, preparation, bondPerceptionIssues, ...base } = source;
  const result: Structure = { ...base, atoms, charge: request.charge, multiplicity: request.multiplicity,
    bonds: source.bonds?.map(bond => ({ ...bond })) };
  clearBondEvidence(result);
  if (retain) frameGeometries.set(frame, { request, structure: result });
  return result;
}

export class FingertipController {
  private state = emptyFingertipState();
  private listeners = new Set<() => void>();
  private past: ViewHistory[] = [];
  private future: ViewHistory[] = [];
  private gestures = new Map<string, Gesture>();
  private readonly executions = new Map<string, NativeExecution>();
  private detachNative?: () => void;
  private retired = false;
  private disposing = false;
  private retireAfterFingerMode = false;
  private readonly incomingMd = new Map<string, FingertipFrame[]>();
  private mdDisplayTimer?: ReturnType<typeof setTimeout>;
  private readonly pausedFollowing = new Set<string>();
  private readonly generatedFrames = new WeakSet<FingertipFrame>();
  private readonly segmentsById = new WeakMap<NonNullable<FingertipRun['segments']>, ReadonlyMap<string, FingertipSegment>>();
  private readonly frameReferences = new WeakMap<readonly FingertipFrame[], {
    segments: FingertipRun['segments']; byId: ReadonlyMap<string, Omit<ResolvedFrame, 'run'>[]>;
  }>();
  private readonly retryViews = new WeakSet<FingertipFrame>();
  private readonly terminalWaiters = new Map<string, Set<() => void>>();
  private hydrating = false;
  constructor(readonly documentId: string, private deps: FingertipControllerDependencies,
    private readonly port: FingertipNativeBridge | null, private readonly changed: (kind?: 'frames') => void = () => {}) {}
  getState = () => this.state;
  isDragging = () => {
    for (const gesture of this.gestures.values()) {
      if (!gesture.ended && !gesture.cancelled) return true;
    }
    return false;
  };
  isFollowingLatest = () => {
    const id = this.state.selectedRunId;
    return id !== null && !this.pausedFollowing.has(id);
  };
  setFollowingLatest = (enabled: boolean) => {
    const run = this.state.runs.find(item => item.id === this.state.selectedRunId);
    if (!run || run.operation === 'finger' || !fingertipRunLive(run)) return;
    if (!enabled) {
      if (this.pausedFollowing.has(run.id)) return;
      this.pausedFollowing.add(run.id);
      this.publish({ ...this.state }, false);
      return;
    }
    const paused = this.pausedFollowing.delete(run.id);
    if (this.incomingMd.has(run.id)) this.flushMd();
    const lastFrame = this.lookup(run.id).frames.at(-1)?.index ?? this.state.selectedFrame;
    if (paused || lastFrame !== this.state.selectedFrame)
      this.publish({ ...this.state, selectedFrame: lastFrame }, false);
  };
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  bind(deps: FingertipControllerDependencies) { this.deps = deps; }
  setHydrating(value: boolean) { this.hydrating = value; }
  hydrate(state: FingertipState) {
    if (this.retired || this.executions.size || this.state.runs.some(fingertipRunLive)) return;
    this.past = []; this.future = [];
    this.pausedFollowing.clear();
    const run = state.runs.find(item => item.id === state.selectedRunId);
    this.publish({ ...state, fingerEnabled: false, ...(run ? gestureAvailability(run) : { canUndo: false, canRedo: false }),
      runs: state.runs.map(run => fingertipRunLive(run)
        ? { ...run, status: 'stopped', message: '已恢复本次保存的轨迹。' } : run) }, false);
  }
  report(cause: unknown) { this.publish({ ...this.state, issue: errorText(cause) }, false); }
  private publish(next: FingertipState, dirty: boolean | 'frames' = true) {
    if (this.retired) return;
    if (next.fingerEnabled) this.retireAfterFingerMode = false;
    else if (this.state.fingerEnabled) this.retireAfterFingerMode = true;
    this.state = next;
    if (dirty === 'frames') this.changed(dirty);
    else if (dirty) this.changed();
    for (const listener of this.listeners) listener();
    if (this.retireAfterFingerMode && !this.disposing &&
      ![...this.executions.values()].some(execution => execution.request.operation === 'finger')) {
      this.retireAfterFingerMode = false;
      this.deps.retireFingerMode?.();
    }
  }
  private remember(before: ViewHistory) {
    this.past.push(before); this.future = [];
  }
  private edit(patch: Partial<ViewHistory>, record = true) {
    if (record) this.remember(historyOf(this.state));
    const next = { ...this.state, ...patch }, fingerRun = next.runs.find(run => run.id === next.selectedRunId);
    const history = next.activeTaskId === next.finger.id && fingerRun?.gestures
      ? gestureAvailability(fingerRun) : { canUndo: this.past.length > 0, canRedo: this.future.length > 0 };
    this.publish({ ...next, ...history, issue: undefined, revision: this.state.revision + 1 });
  }
  private operationAllowed() {
    if (this.retired || this.disposing) throw Error('指尖建模文档已关闭。');
    if (this.hydrating) throw Error('正在从项目恢复此模型的指尖建模数据。');
  }
  private lookup(id: string): FingertipRun {
    const run = this.state.runs.find(v => v.id === id);
    if (!run) throw Error('此模型中没有指定的指尖建模运行。');
    return run;
  }
  /** A reference resolves only to the visible, observed original frame. */
  resolveFrame = (ref: FingertipFrameRef): ResolvedFrame | undefined => {
    const run = this.state.runs.find(item => item.id === ref.runId);
    if (!run) return;
    const separator = ref.frameId.lastIndexOf(':'), segmentId = ref.frameId.slice(0, separator);
    if (separator > 0 && run.segments && (ref.segmentId === undefined || ref.segmentId === segmentId)) {
      let segments = this.segmentsById.get(run.segments);
      if (!segments) {
        segments = new Map(run.segments.map(segment => [segment.id, segment]));
        this.segmentsById.set(run.segments, segments);
      }
      const segment = segments.get(segmentId), local = Number(ref.frameId.slice(separator + 1));
      const frame = segment && Number.isSafeInteger(local) && local >= 0 ? run.frames[segment.startFrame + local] : undefined;
      if (frame && this.generatedFrames.has(frame) && frame.id === ref.frameId)
        return { run, frame, ref: fingertipFrameRef(run, frame) };
    }
    let references = this.frameReferences.get(run.frames);
    if (!references || references.segments !== run.segments) {
      const byId = new Map<string, Omit<ResolvedFrame, 'run'>[]>();
      for (const frame of run.frames) {
        if (frame.pendingObservation) continue;
        const actual = fingertipFrameRef(run, frame);
        const entry = { frame, ref: actual };
        const matches = byId.get(actual.frameId);
        if (matches) matches.push(entry);
        else byId.set(actual.frameId, [entry]);
      }
      this.frameReferences.set(run.frames, references = { segments: run.segments, byId });
    }
    const candidates = references.byId.get(ref.frameId);
    const matching = ref.segmentId === undefined ? candidates : candidates?.filter(item => item.ref.segmentId === ref.segmentId);
    if (matching?.length === 1) return { ...matching[0], run };
  };
  private card(id: string) {
    const card = this.state.cards.find(c => c.id === id);
    if (!card) throw Error('此模型中没有指定的形变卡片。');
    return card;
  }
  private assertIdle(id: string) {
    for (const job of this.executions.values()) {
      if (job.request.taskId === id) throw Error('请先停止此卡片的运行。');
    }
    if (this.state.runs.some(run => run.taskId === id && fingertipRunLive(run))) throw Error('请先停止此卡片的运行。');
  }
  private setRun(run: FingertipRun, patch: Partial<FingertipState> = {}, dirty: boolean | 'frames' = true) {
    this.publish({ ...this.state, ...patch, runs: this.state.runs.map(prev => prev.id === run.id ? run : prev) }, dirty);
  }
  displayedStructure = (): Structure | undefined => {
    const run = this.state.runs.find(r => r.id === this.state.selectedRunId);
    const frame = run?.frames[this.state.selectedFrame];
    return run && frame ? fingertipFrameStructure(run, frame) : undefined;
  };
  prepareView(run: FingertipRun, frame: FingertipFrame, signal?: AbortSignal) {
    const retry = this.retryViews.delete(frame);
    return this.deps.prepareFrame?.(run, frame, signal, retry)
      ?? Promise.resolve({ run, frame, structure: fingertipFrameStructure(run, frame), warnings: [] });
  }
  private taskView(id: string) {
    const run = [...this.state.runs].reverse().find(r => r.taskId === id);
    return { activeTaskId: id, selectedRunId: run?.id ?? this.state.selectedRunId,
      selectedFrame: run ? Math.max(0, run.frames.length - 1) : this.state.selectedFrame,
      ...(run?.operation === 'finger' && gestureAvailability(run)) };
  }
  dispatch = (action: FingertipAction): unknown => {
    this.operationAllowed();
    switch (action.type) {
      case 'add-card':
      case 'set-preset': {
        const added = action.type === 'add-card';
        if (!added) { this.card(action.taskId); this.assertIdle(action.taskId); }
        const source = action.preset ? this.deps.source() : undefined;
        const draft = action.preset && source
          ? upgradeLoadingCard(createFingertipPreset(action.preset, source.structure, source, added ? undefined : action.taskId))
          : createEmptyFingertipCard(added ? action.mode : undefined);
        const inherited = fingertipFlexibleConstraints(this.state);
        const card = added ? {
          ...draft,
          springs: draft.springs?.length ? draft.springs : structuredClone(inherited.springs),
          restraints: draft.restraints?.length ? draft.restraints : structuredClone(inherited.restraints),
        } : draft;
        const cards = added ? [...this.state.cards, card] : this.state.cards.map(c => c.id === card.id ? card : c);
        this.edit({ cards, activeTaskId: card.id });
        return { taskId: card.id };
      }
      case 'remove-card': {
        this.card(action.taskId); this.assertIdle(action.taskId);
        const cards = this.state.cards.filter(c => c.id !== action.taskId);
        const target = this.state.activeTaskId === action.taskId ? cards.at(-1)?.id ?? this.state.finger.id : this.state.activeTaskId;
        this.edit({ cards, ...this.taskView(target) }); break;
      }
      case 'activate':
        if (action.taskId !== this.state.finger.id) this.card(action.taskId);
        if (this.state.activeTaskId !== action.taskId) this.publish({ ...this.state, ...this.taskView(action.taskId) });
        break;
      case 'edit-card': {
        const previous = this.card(action.card.id);
        this.assertIdle(previous.id);
        const card = structuredClone(action.card);
        if (card.optimizer !== previous.optimizer || card.relax !== previous.relax) delete card.automaticOptimizer;
        if (previous.loadingSchedule === 'staged-v1' && card.loadingSchedule === undefined) {
          card.loadingSchedule = previous.loadingSchedule;
          card.thermostat ??= previous.thermostat;
          card.thermostatTimeConstantFs ??= previous.thermostatTimeConstantFs;
          card.seed ??= previous.seed;
        }
        if (card.integrationStepFs === undefined && previous.integrationStepFs !== undefined)
          card.integrationStepFs = previous.integrationStepFs;
        if (card.hydrogenTreatment === undefined && previous.hydrogenTreatment !== undefined)
          card.hydrogenTreatment = previous.hydrogenTreatment;
        if (previous.legacyOutputAligned && card.integrationStepFs === previous.integrationStepFs)
          card.legacyOutputAligned = true;
        else delete card.legacyOutputAligned;
        const issue = fingertipMdSettingsIssue(card, previous);
        if (issue) throw Error(issue);
        this.edit({ cards: this.state.cards.map(c => c.id === card.id ? card : c) });
        break;
      }
      case 'upgrade-loading': {
        const card = this.card(action.cardId);
        this.assertIdle(card.id);
        this.edit({ cards: this.state.cards.map(item => item === card ? upgradeLoadingCard(card) : item) });
        break;
      }
      case 'edit-finger': {
        if (action.finger.id !== this.state.finger.id) throw Error('指尖设置不属于当前模型。');
        this.assertIdle(action.finger.id);
        const finger = structuredClone(action.finger);
        if (finger.settings.optimizer !== this.state.finger.settings.optimizer || finger.settings.relax !== this.state.finger.settings.relax) delete finger.settings.automaticOptimizer;
        finger.settings = fingerSettings(finger.settings, this.state.finger.settings);
        this.edit({ finger }); break;
      }
      case 'edit-shared-flexible-constraints': {
        this.assertIdle(this.state.finger.id);
        for (const card of this.state.cards) this.assertIdle(card.id);
        const constraints = structuredClone(action.constraints);
        this.edit({
          finger: { ...this.state.finger, ...constraints },
          cards: this.state.cards.map(card => ({ ...card, ...constraints })),
        });
        break;
      }
      case 'enable-finger': {
        if (!action.enabled) for (const id of this.gestures.keys()) void this.endDrag(id, 'release').catch(e => this.report(e));
        this.edit({ fingerEnabled: action.enabled, ...(action.enabled ? this.taskView(this.state.finger.id) : {}) });
        break;
      }
      case 'start-md': return this.startDeformation(this.card(action.taskId));
      case 'start-optimize': return this.startDeformation(this.card(action.taskId), 'optimize');
      case 'continue':
      case 'recover-continue':
      case 'recalculate': return this.restartDeformation(action.runId, action.type, action.card, action.sourceFrame);
      case 'edit-next-run': {
        const run = this.lookup(action.runId);
        const sourceFrame = this.draftSource(run, action.card, action.sourceFrame);
        const nextRunDraft = { card: structuredClone(action.card), ...(sourceFrame && { sourceFrame }) };
        this.setRun({ ...run, nextRunDraft }, { revision: this.state.revision + 1, issue: undefined });
        break;
      }
      case 'set-measurements': {
        const run = this.lookup(action.runId);
        const { measurements } = action;
        if (new Set(measurements.map(row => row.id)).size !== measurements.length || measurements.some(row =>
          !row.id || row.atomIds.length !== ({ B: 2, A: 3, D: 4 })[row.type]))
          throw Error('观测内坐标定义与运行来源不符。');
        for (const row of measurements) validatePeriodicEndpointImages(run.request.structure, row.atomIds, row.images);
        this.setRun({ ...run, measurements: structuredClone(measurements) });
        break;
      }
      case 'stop': return this.stopRun(action.runId);
      case 'retry-frame-bonds': {
        const run = this.state.runs.find(row => row.id === this.state.selectedRunId), frame = run?.frames[this.state.selectedFrame];
        if (frame) { this.retryViews.add(frame); this.publish({ ...this.state, issue: undefined, frameViewRevision: (this.state.frameViewRevision ?? 0) + 1 }, false); }
        break;
      }
      case 'dismiss-issue': this.publish({ ...this.state, issue: undefined }, false); break;
      case 'seek':
      case 'adopt': {
        const locate = () => {
          if ('sourceFrame' in action) return this.resolveFrame(action.sourceFrame);
          const run = this.lookup(action.runId), frame = run.frames[action.index];
          if (frame?.index === action.index && !frame.pendingObservation) return { run, frame, ref: fingertipFrameRef(run, frame) };
        };
        const runId = 'sourceFrame' in action ? action.sourceFrame.runId : action.runId;
        let located = locate();
        if (!located && this.incomingMd.has(runId)) {
          this.flushMd();
          located = locate();
        }
        if (!located) throw Error('选定的轨迹帧尚未就绪。');
        const { run, frame, ref } = located;
        if (action.type === 'adopt') {
          const owner = this.deps;
          const request = fingertipFrameRequest(run, frame);
          if (fingertipRunLive(run) && !owner.adoptCreatesSnapshot?.()) throw Error('请等计算完成或停止后采用构型。');
          return this.prepareView(run, frame).then(view => {
            const current = this.resolveFrame(ref);
            if (this.retired || this.disposing || !current || current.frame !== frame ||
              fingertipFrameRequest(current.run, current.frame) !== request)
              throw Error('该轨迹所属文档或来源帧已变化。');
            if ('bondGraph' in view && view.bondGraph === 'preview') throw Error('请等所选帧的精确键图准备好后再创建快照。');
            return owner.adopt(view.structure, run, frame);
          });
        }
        const pause = run.operation !== 'finger' && fingertipRunLive(run) &&
          frame.index < (run.frames.at(-1)?.index ?? frame.index) && !this.pausedFollowing.has(run.id);
        if (pause) this.pausedFollowing.add(run.id);
        if (pause || this.state.selectedRunId !== run.id || this.state.selectedFrame !== frame.index)
          this.publish({ ...this.state, selectedRunId: run.id, selectedFrame: frame.index,
            ...(run.gestures && gestureAvailability(run)) }, false);
        break;
      }
      case 'undo-drag': return this.undoFingerDrag();
      case 'undo':
      case 'redo': {
        for (const run of this.state.runs) if (run.operation === 'finger' && fingertipRunLive(run))
          throw Error('本次拖动结束后可以撤销。');
        const redo = action.type === 'redo';
        const fingerRun = [...this.state.runs].reverse().find(run => run.taskId === this.state.finger.id && run.gestures);
        if (fingerRun && this.state.activeTaskId === this.state.finger.id)
          return this.replayGesture(fingerRun, redo);
        const from = redo ? this.future : this.past, to = redo ? this.past : this.future;
        const target = from.at(-1);
        if (!target) break;
        for (const run of this.state.runs) {
          if (fingertipRunLive(run) && run.operation !== 'finger' &&
            target.cards.find(card => card.id === run.taskId) !== this.state.cards.find(card => card.id === run.taskId))
            throw Error('此撤销会修改正在运行的形变卡片，请先停止该卡片。');
        }
        from.pop(); to.push(historyOf(this.state)); this.edit(target, false);
        break;
      }
    }
  };

  private request(operation: FingertipRequest['operation'], taskId: string, source: FingertipSource,
    frozen: string[], sameRunLevel = false, predecessor?: NativeExecution): FingertipRequest {
    if (!this.port) throw Error('当前窗口缺少指尖建模的原生计算服务。');
    if (!predecessor) this.assertIdle(taskId);
    if (source.documentId !== this.documentId) throw Error('当前计算来源已切换。');
    if (!source.structure.atoms.length) throw Error('请先打开含原子的模型。');
    if (!source.confirmed || !Number.isSafeInteger(source.charge) || !Number.isSafeInteger(source.multiplicity) || source.multiplicity < 1)
      throw Error('请先为当前完整模型确认总电荷与自旋多重度。');
    const members = new Set(source.structure.atoms.map(a => a.id));
    const freezes = unique([...source.frozenAtomIds, ...frozen]);
    if (freezes.some(id => !members.has(id))) throw Error('冻结组包含已移除的原子，请更新该组。');
    const { dispersion: settings, netSolvation: medium, ...method } = source.level;
    const dispersion = sameRunLevel ? settings : dispersionForNewNetRun(method.method, settings);
    const periodic = source.structure.cell?.pbc.some(Boolean) ?? false;
    const net = isPesNetMethod(method.method);
    const netSolvation = sameRunLevel ? medium : netMethodSupportsSolvation(method.method, periodic)
      ? appliedNetSolvation(medium) : undefined;
    const level: PesMethodDraft = { ...method, ...(net && !sameRunLevel && {
      device: method.device ?? 'gpu', solvationModel: 'none', solvent: '',
    }), ...(dispersion && { dispersion }), ...(netSolvation && { netSolvation }) };
    const snapshot: FingertipRequest = { schemaVersion: 1, operation, documentId: this.documentId, modelId: source.modelId,
      taskId, runId: crypto.randomUUID(), sourceRevision: source.sourceRevision, sourceKey: source.sourceKey,
      structure: source.structure, charge: source.charge, multiplicity: source.multiplicity, level,
      frozenAtomIds: freezes, constraints: source.constraints };
    return structuredClone(snapshot);
  }
  private deformationCard(card: FingertipCard, operation: FingertipDeformationMode,
    source: Pick<FingertipRequest, 'structure' | 'frozenAtomIds' | 'constraints'>): FingertipCard {
    if (!card.loads.length && !card.walls.length && !card.springs?.length && !card.restraints?.length &&
        !source.frozenAtomIds.length && !source.constraints.length)
      throw Error('请先为形变卡片添加计算对象。');
    const executable = executableControls(structuredClone(card), operation);
    if (operation === 'optimize' && executable.automaticOptimizer) {
      const {optimizer, relax} = fingertipDefaults(source.structure, source.frozenAtomIds);
      Object.assign(executable, {optimizer, relax});
    }
    if (operation === 'optimize' && executable.optimizer === 'lbfgs' && executable.relax !== undefined) executable.relax = Math.min(15,executable.relax);
    if (operation === 'optimize' || executable.loadingSchedule === 'staged-v1') {
      const longest = Math.max(0, ...executable.loads.filter(load => load.kind !== 'constant').map(load => Math.abs(load.target)),
        ...executable.walls.filter(wall => wall.mode !== 'static').map(wall => wall.shape === 'sphere' && wall.targetRadius !== undefined
          ? Math.abs(wall.radius - wall.targetRadius) : Math.abs(wall.travel)));
      const steps = operation === 'md' && longest === 0 ? 1 : card.steps ?? Math.max(1, Math.ceil(longest / 0.1 - 1e-12));
      if (!Number.isSafeInteger(steps) || steps < 1) throw Error('步进格数须为正整数。');
      executable.steps = steps;
      if (operation === 'optimize') return executable;
    }
    const issue = fingertipMdSettingsIssue(executable);
    if (issue) throw Error(issue);
    return {
      ...executable,
      ...(executable.loadingSchedule === 'staged-v1' && { thermostat: executable.thermostat ?? 'v-rescale',
        thermostatTimeConstantFs: executable.thermostatTimeConstantFs ?? FINGERTIP_DEFAULT_COUPLING_TIME_FS }),
      integrationStepFs: card.integrationStepFs ?? FINGERTIP_DEFAULT_INTEGRATION_STEP_FS,
      hydrogenTreatment: card.hydrogenTreatment ?? FINGERTIP_DEFAULT_HYDROGEN_TREATMENT,
    };
  }
  private startDeformation(card: FingertipCard, operation = card.mode ?? 'md') {
    if (operation === 'optimize' && !card.loadingSchedule && card.walls.length)
      throw Error('请先采用新版加载，再用软边界执行步进优化。');
    const request = this.request(operation, card.id, this.deps.source(), card.frozen);
    request.card = this.deformationCard(card, operation, request);
    return this.openDeformation(request);
  }
  private openDeformation(request: FingertipRequest, previous?: FingertipRequest) {
    const target = this.deps.openTrajectory?.(request);
    if (!target || target === this) return this.launch(request, undefined, undefined, previous);
    target.operationAllowed();
    return target.launch({ ...request, sourceDocumentId: request.sourceDocumentId ?? request.documentId, documentId: target.documentId }, undefined, undefined, previous);
  }
  private draftSource(run: FingertipRun, card: FingertipCard, ref?: FingertipFrameRef): FingertipFrameRef | undefined {
    const operation = run.operation;
    if (operation === 'finger' || !run.request.card) throw Error('此轨迹缺少原运算的形变设置。');
    const matches = (candidate?: FingertipCard) => !!candidate && matchingContinuationCard(candidate, card, operation);
    if (ref) {
      const source = this.resolveFrame(ref);
      if (!source || source.run.id !== run.id) throw Error('草稿的来源帧已不可用。');
      if (matches(fingertipFrameRequest(run, source.frame).card)) return source.ref;
    } else {
      // Older callers supply a card without a frame. Match the sealed recipe,
      // using the newest actual frame of each segment and no browse cursor.
      const seen = new Set<string>();
      for (let i = run.frames.length - 1; i >= 0; --i) {
        const frame = run.frames[i];
        if (frame.pendingObservation) continue;
        const request = fingertipFrameRequest(run, frame);
        if (seen.has(request.runId)) continue;
        seen.add(request.runId);
        if (matches(request.card)) return fingertipFrameRef(run, frame);
      }
      if (matches(run.request.card)) return undefined;
    }
    throw Error('此轨迹只能修改已允许的外载参数与运行长度。更换对象或计算设置时请创建快照。');
  }
  private bindRecordedNetModel(request: FingertipRequest, run: FingertipRun, frame: FingertipFrame | undefined) {
    if (!isPesNetMethod(request.level.method) || !frame || frame.pendingObservation) return;
    const segment = run.segments?.find(row => row.id === fingertipFrameRef(run, frame).segmentId);
    const provenance = segment ? segment.provenance : run.provenance;
    const model = observedNetModel(provenance);
    const device = request.level.device ?? 'gpu';
    const dispersion = provenance?.netDispersion as { device?: unknown } | undefined;
    if (!model || !sameNetDispersion(observedNetDispersion(dispersion), request.level.dispersion) ||
        request.level.dispersion && !matchesNetDispersionDevice(request.level.dispersion, device, dispersion?.device) ||
        !matchesNetSolvationEvidence(request.level.netSolvation, provenance?.netSolvation, device) ||
        provenance?.device !== undefined && provenance.device !== device)
      throw Error('无法核对该运行实际使用的 NET 势能配方。可从所选帧创建快照重新计算。');
    request.expectedNetModel = model;
  }

  private restartDeformation(id: string, kind: 'continue' | 'recalculate' | 'recover-continue',
    draft?: FingertipCard, sourceFrame?: FingertipFrameRef) {
    const run = this.lookup(id);
    if (run.operation === 'finger' || fingertipRunLive(run)) throw Error('请先结束当前形变计算。');
    this.assertIdle(run.taskId);
    const recalculate = kind === 'recalculate';
    const endpoint = run.frames.at(-1);
    const base = recalculate || endpoint?.pendingObservation ? undefined : endpoint;
    if (kind === 'recover-continue' && run.restoration !== 'partial') throw Error('此轨迹没有待恢复的有效前缀。');
    if (!recalculate && !base) throw Error('尚无可用于继续运算的有效帧。');
    const seed = base ? fingertipFrameRequest(run, base) : run.request;
    if (!seed.card) throw Error('此轨迹缺少原运算的形变设置。');
    if (run.operation === 'optimize' && !seed.card.loadingSchedule && seed.card.walls.length)
      throw Error('此轨迹采用旧硬边界。请从所选帧创建快照，采用新版加载。');
    const settings = draft ?? run.nextRunDraft?.card;
    const savedSource = draft === undefined ? run.nextRunDraft?.sourceFrame : undefined;
    const source = sourceFrame ?? (savedSource && this.resolveFrame(savedSource) ? savedSource : undefined);
    if (settings) this.draftSource(run, settings, source);
    else if (sourceFrame && this.resolveFrame(sourceFrame)?.run.id !== run.id) throw Error('选定的来源帧已不可用。');
    const card = this.deformationCard(settings ? applyContinuationSettings(seed.card, settings) : seed.card, run.operation, seed);
    const request: FingertipRequest = { ...seed, documentId: this.documentId, runId: crypto.randomUUID(), card };
    delete request.restart;
    delete request.trajectoryId;
    this.bindRecordedNetModel(request, run, base ?? run.frames[0]);
    if (!base) return this.openDeformation(request);
    request.structure = fingertipFrameStructure(run, base);
    request.sourceFrame = fingertipFrameRef(run, base);
    request.card = fingertipCardAtFrame(card, base, request.structure);
    const segment = run.segments?.find(row => row.id === request.sourceFrame?.segmentId);
    if (run.operation === 'md' && segment?.restart && segment.endFrame === base.index)
      request.restart = segment.restart;
    return run.restoration === 'partial' ? this.openDeformation(request, seed) : this.launch(request, run);
  }
  private launch(request: FingertipRequest, existing?: FingertipRun, predecessor?: NativeExecution, referenceSource?: FingertipRequest) {
    if (!this.port) throw Error('当前窗口缺少指尖建模的原生计算服务。');
    const trajectoryId = existing?.id ?? request.runId;
    this.pausedFollowing.delete(trajectoryId);
    request.trajectoryId = trajectoryId;
    this.detachNative ??= this.port!.onFingertipEvent(this.accept);
    const base = existing?.frames.at(-1), startFrame = base?.index ?? 0;
    sealSpringReferences(request, referenceSource ?? (existing && base ? fingertipFrameRequest(existing, base) : predecessor?.request));
    const execution: NativeExecution = { request, trajectoryId, startFrame, base, nextIndex: 0, dispatched: false };
    this.executions.set(request.runId, execution);
    const segment: FingertipSegment = { id: request.runId, request, startFrame, status: 'starting' };
    const legacy: FingertipSegment[] = existing && !existing.segments ? [{
      id: existing.request.runId, request: existing.request, status: existing.status, startFrame: 0,
      endFrame: base?.index, provenance: existing.provenance,
    }] : [];
    const prior = existing ?? {
      id: trajectoryId, taskId: request.taskId, operation: request.operation, request, frames: [],
      ...(request.operation === 'finger' ? { gestures: [], gestureCursor: 0 } : {}),
    };
    const previous = existing?.segments ?? legacy;
    const segments = predecessor ? previous.map(row => row.id === predecessor.request.runId
      ? { ...row, status: 'stopping' as const, preemptedByGestureId: request.gestureId }
      : row) : previous;
    const run: FingertipRun = { ...prior, status: 'starting', message: undefined, segments: [...segments, segment] };
    if (!existing && (request.card?.mode || request.operation === 'finger')) {
      run.frames = [{
        id: `${request.runId}:pending-start`, segmentId: request.runId, index: 0, pendingObservation: true,
        coordinates: request.structure.atoms.map(atom => [atom.x, atom.y, atom.z]),
        energyHartree: null, abscissa: 0, abscissaUnit: request.operation === 'md' ? 'fs' : request.operation === 'optimize' ? 'step' : 'angstrom',
        ...(request.operation === 'md' ? { timeFs: 0 } : {}),
      }];
    }
    const oldGesture = predecessor && this.gestures.get(predecessor.request.runId);
    if (oldGesture) oldGesture.cancelled = true;
    this.publish({ ...this.state, runs: existing ? this.state.runs.map(item => item.id === run.id ? run : item) : [...this.state.runs, run],
      activeTaskId: run.taskId, selectedRunId: run.id, selectedFrame: startFrame, issue: undefined,
      ...(predecessor && { finishingGesture: undefined }) });
    const startNative = () => {
      if (this.executions.get(request.runId) !== execution) return;
      try {
        if (predecessor) {
          execution.request = { ...request };
          this.bindRecordedNetModel(execution.request, this.lookup(trajectoryId), base);
        }
        execution.dispatched = true;
        void this.port!.startFingertip(execution.request).catch(e => this.markLaunchFailure(request.runId, e));
      } catch (e) { this.markLaunchFailure(request.runId, e); }
    };
    if (predecessor) void this.stopRun(predecessor.request.runId).then(startNative, e => this.markLaunchFailure(request.runId, e));
    else startNative();
    return { runId: run.id, segmentId: request.runId, documentId: this.documentId,
      ...(request.gestureId ? { gestureId: request.gestureId } : {}) };
  }
  private markLaunchFailure(id: string, error: unknown) {
    if (this.executions.has(id)) this.accept({ documentId: this.documentId, runId: id, type: 'failed', message: errorText(error) });
  }
  private replayGesture(run: FingertipRun, redo: boolean) {
    const gestures = run.gestures ?? [], cursor = run.gestureCursor ?? gestures.length;
    const gesture = gestures[redo ? cursor : cursor - 1];
    if (!gesture) return;
    const visibleLength = (redo ? gesture.endFrame : gesture.startFrame) + 1;
    const tail = run.redoFrames ?? [];
    if (visibleLength <= 0 || visibleLength > run.frames.length + tail.length) return;
    const extension = visibleLength - run.frames.length;
    const frames = redo ? joinFingertipFrameRanges(run.frames, fingertipFrameRange(tail, 0, extension))
      : fingertipFrameRange(run.frames, 0, visibleLength);
    const redoFrames = redo ? fingertipFrameRange(tail, extension)
      : joinFingertipFrameRanges(fingertipFrameRange(run.frames, visibleLength), tail);
    const next = { ...run, frames, redoFrames,
      gestureCursor: cursor + (redo ? 1 : -1) };
    this.setRun(next, { selectedRunId: run.id, selectedFrame: visibleLength - 1, ...gestureAvailability(next) });
  }

  private undoFingerDrag() {
    const run = this.state.runs.filter(row => row.operation === 'finger' && row.taskId === this.state.finger.id && row.gestures).at(-1);
    if (!run) return;
    const execution = this.executions.get(run.segments?.at(-1)?.id ?? run.request.runId);
    if (!execution) return this.replayGesture(run, false);
    const gesture = this.gestures.get(execution.request.runId);
    if (!gesture || gesture.undoRequested) return;
    gesture.undoRequested = true;
    // A queued native observation cannot re-append the reverted tail.
    const stopping = this.stopRun(execution.request.runId);
    if (gesture.committed && lastGesture(run)?.id === execution.request.gestureId)
      this.replayGesture(this.lookup(run.id), false);
    return stopping;
  }
  beginDrag = (input: { atomIds?: string[]; images?: Vector3[]; centroid?: Vector3; target: Vector3 }): { runId: string; gestureId?: string } => {
    this.operationAllowed();
    if (!this.state.fingerEnabled) throw Error('请先开启指尖模式。');
    let source = this.deps.source();
    const { finger } = this.state;
    const existing = [...this.state.runs].reverse().find(run => run.taskId === finger.id && run.gestures);
    const base = existing?.frames.at(-1);
    const latest = existing?.segments?.at(-1)?.id;
    const oldExecution = latest ? this.executions.get(latest) : undefined;
    const oldGesture = latest ? this.gestures.get(latest) : undefined;
    const predecessor = oldExecution && oldGesture?.released && !oldGesture.cancelled &&
      !oldGesture.undoRequested && base && !base.pendingObservation ? oldExecution : undefined;
    if (existing && base) {
      const sealed = fingertipFrameRequest(existing, base);
      if (!base.pendingObservation && !sealed.loadingSchedule && sealed.walls?.length)
        throw Error('此指尖轨迹采用旧硬边界。请从当前帧创建快照后使用软边界。');
      if (!base.pendingObservation && (source.charge !== sealed.charge || source.multiplicity !== sealed.multiplicity))
        throw Error('此指尖轨迹的计算条件已封存。更换条件请创建快照。');
      if (this.state.selectedRunId === existing.id && this.state.selectedFrame !== base.index)
        throw Error('请先回到当前手势的结束帧再继续拖动。');
      // A project-level change in a different model must not alter this line
      // of already observed frames. The seed is open until its first E/G.
      source = { ...source,
        structure: base.pendingObservation ? source.structure : fingertipFrameStructure(existing, base),
        level: base.pendingObservation ? source.level : sealed.level,
      };
    }
    const request = this.request('finger', finger.id, source, finger.frozen, !!base && !base.pendingObservation, predecessor);
    if (existing && base && !base.pendingObservation) request.sourceFrame = fingertipFrameRef(existing, base);
    if (existing && !predecessor) this.bindRecordedNetModel(request, existing, base);
    request.loadingSchedule = 'staged-v1';
    request.gestureId = request.runId;
    request.finger = structuredClone(fingerSettings(finger.settings));
    if (request.finger.automaticOptimizer) {
      const {optimizer, relax} = fingertipDefaults(request.structure, request.frozenAtomIds);
      Object.assign(request.finger, {optimizer, relax});
    }
    if (request.finger.optimizer === 'lbfgs') request.finger.relax = Math.min(15,request.finger.relax);
    if (finger.springs?.length) request.springs = structuredClone(finger.springs);
    if (finger.restraints?.length) request.restraints = structuredClone(finger.restraints);
    if (finger.walls?.length) request.walls = structuredClone(finger.walls);
    if (!vector(input.target)) throw Error('拖动目标需要三个有限坐标。');
    const useGrip = Boolean(finger.settings.grip.length && !input.atomIds?.length);
    const ids = input.atomIds?.length ? input.atomIds : useGrip ? finger.settings.grip : source.selectedAtomIds;
    const images = input.images ?? (useGrip ? finger.settings.gripImages : undefined);
    const members = resolveFingertipAtoms(source.structure, ids, fingertipImageMap(ids, images));
    if (!ids.length || members.length !== ids.length) throw Error('请在当前模型上选取拖动原子。');
    const frozen = new Set(request.frozenAtomIds), mobile = members.filter(m => !frozen.has(m.atomId));
    if (!mobile.length) throw Error('抓取的原子已全部冻结。');
    // The viewport can still display the last complete frame during release.
    // Preserve its pointer origin while the drag path uses the accepted geometry.
    const pointerOrigin = predecessor && vector(input.centroid) ? input.centroid : fingertipCentroid(source.structure, mobile);
    const drag: FingertipDragInput = { atomIds: mobile.map(m => m.atomId), images: mobile.map(m => m.image),
      centroid: pointerOrigin, target: [...input.target] };
    const path = createFingertipDrag(request, drag);
    this.gestures.set(request.runId, { path, latest: drag.target,
      sequence: 0, ready: false, ended: false, committed: false });
    return this.launch(request, existing, predecessor);
  };
  targetDrag = (runId: string, point: Vector3, screen?: ScreenDelta) => {
    const g = this.gestures.get(runId);
    if (!g || g.ended) return;
    if (!vector(point)) throw Error('鼠标目标坐标无效。');
    g.latest = [...point]; g.screen = screen;
    this.pump(runId);
  };
  private pump(id: string) {
    const g = this.gestures.get(id), job = this.executions.get(id);
    if (!g || !job?.lastFrame || !g.ready || g.ended || g.pending !== undefined) return;
    try {
      const step = nextFingertipStep(g.path, job.request.structure, g.latest, g.screen, g.sequence + 1, job.lastFrame.coordinates);
      if (!step) return;
      g.pending = g.sequence = step.sequence;
      void this.port!.stepFingertip({ documentId: this.documentId, runId: id }, step).catch(e => this.stepFailure(id, e));
    } catch (e) { this.stepFailure(id, e); }
  }
  private stepFailure(id: string, cause: unknown) {
    this.report(cause);
    void this.stopRun(id).catch(e => this.report(e));
  }
  endDrag = async (id: string, mode: 'release' | 'cancel') => {
    const g = this.gestures.get(id), job = this.executions.get(id);
    if (!g || !job || (g.ended && mode === 'release')) return;
    g.ended = true;
    if (mode === 'cancel' || g.sequence === 0) { await this.stopRun(id); return; }
    const run = this.lookup(job.trajectoryId);
    if (!fingertipRunLive(run)) return;
    g.released = true;
    this.setRun({ ...run, status: 'stopping' },
      { finishingGesture: g.committed || g.pending !== undefined ? true : undefined }, false);
    try { await this.port?.finishFingertip({ documentId: this.documentId, runId: id }); }
    catch (cause) { this.stepFailure(id, cause); }
  };
  private stopRun = (id: string): Promise<void> => {
    const job = this.executions.get(id) ?? [...this.executions.values()].reverse().find(item => item.trajectoryId === id);
    if (!job) return Promise.resolve();
    if (job.stopping) return job.stopping;
    const token = job.request.runId;
    if (!job.dispatched) {
      this.accept({ documentId: this.documentId, runId: token, type: 'stopped' });
      return Promise.resolve();
    }
    const run = this.lookup(job.trajectoryId);
    const gesture = this.gestures.get(token);
    if (gesture) { gesture.ended = true; gesture.cancelled = true; }
    const latest = run.segments?.at(-1)?.id === token || !run.segments?.length;
    if (latest && (run.status !== 'stopping' || gesture && this.state.finishingGesture))
      this.setRun({ ...run, status: 'stopping' }, gesture ? { finishingGesture: undefined } : {}, false);
    job.stopping = (async () => {
      await this.port?.stopFingertip({ documentId: this.documentId, runId: token });
      // The IPC acknowledgement does not replace the native terminal event.
      if (this.executions.get(token) === job) await new Promise<void>(resolve => {
        const listeners = this.terminalWaiters.get(token) ?? new Set<() => void>();
        listeners.add(resolve); this.terminalWaiters.set(token, listeners);
      });
    })().catch(error => { delete job.stopping; throw error; });
    return job.stopping;
  };
  /** Include every native frame received before this call without disturbing the displayed selection or notifying React. */
  captureState = (includeQueued = true): FingertipState => {
    const waiting = includeQueued ? new Set([...this.executions.values()].filter(execution => !execution.dispatched)
      .map(execution => execution.request.runId)) : undefined;
    if (!this.incomingMd.size && !waiting?.size) return this.state;
    let selectedFrame = this.state.selectedFrame;
    const runs = this.state.runs.map(run => {
      const incoming = this.incomingMd.get(run.id);
      const queued = waiting && run.segments?.some(segment => waiting.has(segment.id));
      const segments = queued ? run.segments?.map(segment => waiting.has(segment.id)
        ? { ...segment, notSubmitted: true as const } : segment) : run.segments;
      if (!incoming?.length) return queued ? { ...run, segments } : run;
      if (this.state.selectedRunId === run.id && !this.pausedFollowing.has(run.id) &&
          selectedFrame === Math.max(0, run.frames.length - 1))
        selectedFrame = incoming[incoming.length - 1].index;
      return { ...run, status: run.status === 'stopping' ? 'stopping' as const : 'running' as const,
        frames: incoming, segments };
    });
    return { ...this.state, runs, selectedFrame };
  };
  private flushMd = () => {
    clearTimeout(this.mdDisplayTimer); this.mdDisplayTimer = undefined;
    if (!this.incomingMd.size) return;
    const snapshot = this.captureState(false);
    this.incomingMd.clear();
    this.publish(snapshot, false);
  };
  private receiveDeformationFrames(run: FingertipRun, job: NativeExecution, locals: readonly FingertipFrame[]) {
    let current = this.incomingMd.get(run.id) ?? run.frames;
    const accepted: FingertipFrame[] = [];
    for (const local of locals) {
      if (!local || local.index !== job.nextIndex || local.coordinates.length !== job.request.structure.atoms.length ||
          local.relaxationStage !== undefined) break;
      const frame = this.projectFrame(job, local);
      if (local.index !== 0 && frame.index !== current.length + accepted.length) break;
      this.recordNativeFrame(job, local, frame);
      if (local.index === 0) {
        if (!job.base) {
          current = [frame];
          this.setRun({ ...run, frames: current });
        }
      } else accepted.push(frame);
    }
    if (accepted.length === 0) return;
    this.incomingMd.set(run.id, appendFingertipFrames(current, accepted));
    this.changed('frames');
    if (this.mdDisplayTimer === undefined) {
      // Only display publication is paced. The native cadence, all coordinates
      // and energies, and the exact snapshot available to save remain intact.
      this.mdDisplayTimer = setTimeout(this.flushMd, 33);
    }
  }
  private matchedRestart(restart: FingertipMdRestart | undefined, job: NativeExecution) {
    if (!restart || job.request.operation !== 'md' || !job.lastFrame || job.nextIndex < 1) return;
    if (restart.schemaVersion !== 1 || !Number.isSafeInteger(restart.steps) || restart.steps < 0 ||
      !Number.isFinite(restart.timeFs) || restart.timeFs !== job.timeFs || job.steps !== undefined && job.steps !== restart.steps ||
      restart.velocitiesAngstromPerFs?.length !== job.request.structure.atoms.length ||
      !restart.velocitiesAngstromPerFs.every(vector)) return;
    return restart;
  }
  private projectFrame(job: NativeExecution, local: FingertipFrame): FingertipFrame {
    const { request, base, startFrame } = job;
    const offset = base?.abscissaUnit === local.abscissaUnit ? base.abscissa : 0;
    const frame = { ...local, id: `${request.runId}:${local.index}`, segmentId: request.runId,
      ...(request.gestureId ? { gestureId: request.gestureId } : {}),
      index: startFrame + local.index, abscissa: offset + local.abscissa,
      ...(local.timeFs !== undefined ? { timeFs: (base?.timeFs ?? 0) + local.timeFs } : {}) };
    this.generatedFrames.add(frame);
    return frame;
  }
  private appendGesture(run: FingertipRun, job: NativeExecution, frame: FingertipFrame, gesture: Gesture): FingertipRun {
    const cursor = run.gestureCursor ?? 0, history = run.gestures ?? [];
    if (gesture.committed) {
      const row = history[cursor - 1];
      return { ...run, frames: appendFingertipFrames(run.frames, [frame]),
        gestures: [...history.slice(0, cursor - 1), { ...row, endFrame: frame.index }] };
    }
    gesture.committed = true;
    const retainedGestures = history.slice(0, cursor);
    const visibleSegments = run.redoFrames?.length ? new Set([
      fingertipFrameRef(run, run.frames[0]).segmentId, ...retainedGestures.map(item => item.segmentId),
    ]) : undefined;
    const segments = visibleSegments ? run.segments?.flatMap(item => {
      if (item.id === job.request.runId) return [item];
      if (!visibleSegments.has(item.id)) return [];
      return [{ ...item, ...(item.endFrame !== undefined && item.endFrame > job.startFrame
        ? { endFrame: job.startFrame, restart: undefined } : {}) }];
    }) : run.segments;
    const row: FingertipGesture = { id: job.request.gestureId!, segmentId: job.request.runId, startFrame: job.startFrame, endFrame: frame.index };
    return { ...run, frames: appendFingertipFrames(run.frames, [frame]), redoFrames: undefined, segments,
      gestures: [...retainedGestures, row], gestureCursor: cursor + 1 };
  }
  private recordNativeFrame(job: NativeExecution, local: FingertipFrame, frame: FingertipFrame) {
    job.nextIndex++;
    job.lastFrame = frame;
    job.timeFs = local.timeFs ?? (local.abscissaUnit === 'fs' ? local.abscissa : undefined);
    job.steps = local.steps;
  }
  private accept = (event: FingertipEvent) => {
    if (event.documentId !== this.documentId || this.retired) return;
    const job = this.executions.get(event.runId);
    if (!job || (event.gestureId !== undefined && event.gestureId !== job.request.gestureId) ||
        (event.trajectoryId !== undefined && event.trajectoryId !== job.trajectoryId)) return;
    const terminal = event.type === 'completed' || event.type === 'stopped' || event.type === 'failed';
    if (terminal) this.flushMd();
    const run = this.state.runs.find(r => r.id === job.trajectoryId);
    if (!run) return;
    const latest = run.segments?.at(-1)?.id === event.runId || !run.segments?.length;
    if (!terminal && (!latest || !fingertipRunLive(run))) return;
    const g = this.gestures.get(event.runId);
    const evidence = { ...run, ...(event.provenance && { provenance: event.provenance }),
      ...(event.backend && { backend: event.backend }), ...(event.resourceGrant === undefined ? {} : { resourceGrant: event.resourceGrant }) };
    if (event.type === 'ready') {
      if (g) g.ready = true;
      this.setRun({ ...evidence, status: run.status === 'stopping' ? 'stopping' : g ? 'ready' : 'running' });
    } else if (event.type === 'frame' || event.type === 'frames') {
      if (job.request.operation !== 'finger') {
        this.receiveDeformationFrames(evidence, job, event.type === 'frames' ? event.frames ?? [] : event.frame ? [event.frame] : []);
        return;
      }
      if (!g || event.type !== 'frame') return;
      const local = event.frame;
      if (g?.cancelled || !local || local.index !== job.nextIndex || local.coordinates.length !== job.request.structure.atoms.length) return;
      const settling = local.relaxationStage === 'release';
      if (settling) {
        const last = job.lastFrame;
        const offset = job.base?.abscissaUnit === local.abscissaUnit ? job.base.abscissa : 0;
        if (!g?.ended || !g.committed || g.settled || g.pending !== undefined || !last ||
          last.stepSequence === undefined || last.stepSequence !== local.stepSequence ||
          last.abscissaUnit !== local.abscissaUnit || last.abscissa !== local.abscissa + offset) return;
      }
      if (g && local.index > 0 && ((!settling && (g.pending === undefined || g.pending !== local.stepSequence)) ||
          !local.coordinates.every(vector))) return;
      const frame = this.projectFrame(job, local);
      this.recordNativeFrame(job, local, frame);
      if (local.index === 0 && job.base) {
        if (job.base.pendingObservation && g) this.setRun({ ...evidence, frames: [frame],
          request: { ...job.request, runId: run.id } }, {}, 'frames');
        if (g) this.pump(event.runId);
        return;
      }
      const selected = this.state.selectedRunId === run.id && this.state.selectedFrame === Math.max(0, run.frames.length - 1);
      const next = local.index === 0 ? { ...evidence, frames: [frame] } : this.appendGesture(evidence, job, frame, g);
      if (settling) g.settled = true;
      if (local.index > 0) delete g.pending;
      this.setRun({ ...next, status: run.status === 'stopping' ? 'stopping' : 'running' },
        { ...(selected && { selectedFrame: frame.index }), ...gestureAvailability(next) }, 'frames');
    } else {
      const status = event.type;
      this.executions.delete(event.runId);
      this.gestures.delete(event.runId);
      const waiters = this.terminalWaiters.get(event.runId);
      if (waiters) { this.terminalWaiters.delete(event.runId); for (const release of waiters) release(); }
      const endFrame = job.lastFrame && (job.lastFrame.index > job.startFrame || !job.base) ? job.lastFrame.index : undefined;
      const restart = endFrame === undefined ? undefined : this.matchedRestart(event.restart, job);
      const provenance = event.provenance ?? (job.base && run.operation === 'md' && !job.request.restart
        ? { velocityInitialization: 'fresh' } : undefined);
      const observedSegments = run.segments?.map(segment => segment.id === event.runId ? {
        ...segment, request: job.request, endFrame, status, ...(provenance && { provenance }), ...(restart && { restart }),
        ...(!job.dispatched && { notSubmitted: true as const }), ...(event.message && { message: event.message }),
      } : segment);
      if (!latest) {
        this.setRun({ ...run, segments: observedSegments });
        return;
      }
      const segments = g && job.base && !job.base.pendingObservation && !g.committed
        && job.dispatched
        ? observedSegments?.filter(segment => segment.id !== event.runId) : observedSegments;
      this.setRun({ ...evidence, segments, status: event.type, ...(event.message && { message: event.message }) },
        { ...(g && { finishingGesture: undefined }),
          ...(event.type === 'failed' && this.state.selectedRunId === run.id && { issue: event.message ?? '本次指尖建模计算失败。' }) });
      return;
    }
    if (g) this.pump(event.runId);
  };
  async stop() { await Promise.all([...this.executions.keys()].map(id => this.stopRun(id))); }
  async dispose() {
    this.disposing = true;
    await this.stop();
    this.flushMd(); this.retired = true; this.detachNative?.(); this.gestures.clear(); this.listeners.clear();
  }
}
