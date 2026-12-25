import type { ObservedNetModelIdentity } from '../pes/dispersion';
import type { Structure, Vector3 } from '../../core/types';
import type { ModelCoordinate } from '../contracts';
import type { PesConvergencePreset, PesMethodDraft } from '../pes/contracts';

export type FingertipPreset = 'pull' | 'compress' | 'flatten' | 'extend' | 'compact';
export type FingertipShape = 'plane' | 'sphere' | 'cylinder';
export type FingertipHydrogenTreatment = 'mass-4' | 'shake-xh' | 'natural';
export type FingertipDeformationMode = 'md' | 'optimize';
export type FingertipOptimizer = 'lbfgs' | 'fire2' | 'tric-rfo' | 'tric' | 'sqnm' | 'bfgs' | 'precon-exp';
export type FingertipLoadingSchedule = 'staged-v1';
export type FingertipThermostat = 'v-rescale' | 'off';
export const FINGERTIP_DEFAULT_COUPLING_TIME_FS = 500;
export const FINGERTIP_DEFAULT_PULL_STIFFNESS = 4;
export const FINGERTIP_DEFAULT_INTERACTIVE_RELAX_STEPS = 15;
export const FINGERTIP_DEFAULT_INTERACTIVE_BUDGET_MS = 40;
export const FINGERTIP_DEFAULT_FINAL_RELAX_STEPS = 500;
export const FINGERTIP_DEFAULT_OPTIMIZER_STEP_ANGSTROM = .1;
export interface FingertipGroup {
  id: string;
  name: string;
  color?: string;
  atoms: string[];
  /** Integer images in atom order, on the source cell coordinate chart. */
  images?: Vector3[];
}
export interface FingertipLoad {
  id: string;
  name?: string;
  color?: string;
  group: string;
  direction: Vector3;
  /** Total force in pN, or the total spring-force limit for a target load. */
  force: number;
  kind: 'constant' | 'target' | 'displacement' | 'spring';
  stiffness?: number; // eV/Å² for MD spring traction
  /** Signed displacement in Å and time to reach the target in ps. */
  target: number;
  ramp: number;
}
export interface FingertipWall {
  id: string;
  name?: string;
  color?: string;
  shape: FingertipShape;
  /** Inward plane normal or cylinder axis. */
  direction: Vector3;
  /** Signed initial plane offset in Å from center in the specified image. */
  position: number;
  speed: number; // Å/ps
  travel: number; // Å
  force: number; // target/limit, pN
  stiffness: number; // eV/Å²
  radius: number; // Å
  mode: 'speed' | 'force' | 'distance' | 'static';
  duration?: number; // ps
  targetRadius?: number; // Å
  repeat: 'local' | 'lattice';
  center: Vector3;
  image: Vector3;
  miller: Vector3;
  /** Use the selected slab's extremum for the initial plane position. */
  snapToAtoms?: boolean;
  /** Empty means all atoms. */
  atoms: string[];
  images?: Vector3[];
}
export interface FingertipSpring {
  id: string;
  name: string;
  color?: string;
  atoms: string[];
  images?: Vector3[];
  mode?: 'per-atom' | 'centroid';
  anchor?: Vector3;
  /** Distinguishes an explicitly edited origin from an empty selection’s default. */
  anchorExplicit?: boolean;
  /** Sealed Cartesian references in atoms order on an executed segment. */
  referencePositions?: Vector3[];
  stiffness: number; // eV/Å²
}
export interface FingertipMeasurement {
  id: string;
  label?: string;
  type: 'B' | 'A' | 'D';
  atomIds: string[];
  images?: Vector3[];
}
export interface FingertipRestraint extends FingertipMeasurement {
  value: number; // Å or degrees
  stiffness: number; // eV/Å² or eV/rad²
}
export interface FingertipCard {
  automaticOptimizer?: boolean;
  adaptiveBudget?: boolean;
  id: string;
  preset: FingertipPreset;
  /** Absent on legacy preset cards. */
  mode?: FingertipDeformationMode;
  loadingSchedule?: FingertipLoadingSchedule;
  steps?: number;
  optimizer?: FingertipOptimizer;
  relax?: number;
  groups: FingertipGroup[];
  loads: FingertipLoad[];
  walls: FingertipWall[];
  springs?: FingertipSpring[];
  restraints?: FingertipRestraint[];
  frozen: string[];
  temperature: number; // K
  thermostat?: FingertipThermostat;
  thermostatTimeConstantFs?: number;
  /** Omitted for an automatically generated initial seed. */
  seed?: number;
  duration: number; // ps
  /** Integration step in fs. Earlier project and request snapshots omitted this field. */
  integrationStepFs?: number;
  /** Reproduce the old recording-aligned integrator with a 1 fs maximum step. */
  legacyOutputAligned?: true;
  /** Requested recording interval in fs. */
  intervalFs: number;
  hydrogenTreatment?: FingertipHydrogenTreatment;
}
export const FINGERTIP_DEFAULT_INTEGRATION_STEP_FS = 2;
export const FINGERTIP_DEFAULT_HYDROGEN_TREATMENT: FingertipHydrogenTreatment = 'mass-4';
export const FINGERTIP_LEGACY_STEP_LIMIT_FS = 1;
export const isPositiveFingertipTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;
export const isFingertipHydrogenTreatment = (value: unknown): value is FingertipHydrogenTreatment =>
  value === 'mass-4' || value === 'shake-xh' || value === 'natural';

export const FINGERTIP_HYDROGEN_LABELS: Readonly<Record<FingertipHydrogenTreatment, string>> = {
  'mass-4': '4 amu，X–H 自由', 'shake-xh': '1 amu，X–H 键长约束', natural: '自然质量，X–H 自由',
};

type FingertipMdSettings = Pick<FingertipCard, 'duration' | 'integrationStepFs' | 'intervalFs' | 'temperature' |
  'hydrogenTreatment' | 'loadingSchedule' | 'thermostat' | 'thermostatTimeConstantFs' | 'seed'>;
export function fingertipMdSettingsIssue(card: FingertipMdSettings, previous?: FingertipMdSettings): string | undefined {
  // Older drafts can contain invalid numbers. Allow their independent repair before launch.
  const changed = (key: keyof FingertipMdSettings) => !previous || !Object.is(card[key], previous[key]);
  if (changed('temperature') && (typeof card.temperature !== 'number' || !Number.isFinite(card.temperature) || card.temperature < 0))
    return '温度须为非负的有限数值。';
  if (changed('thermostat') && card.thermostat !== undefined && card.thermostat !== 'off' && card.thermostat !== 'v-rescale')
    return '温控方式无效。';
  if ((changed('temperature') || changed('thermostat') || changed('loadingSchedule')) &&
      card.loadingSchedule === 'staged-v1' && card.thermostat !== 'off' && card.temperature <= 0)
    return 'V-rescale 的目标温度须大于 0 K。';
  if (changed('thermostatTimeConstantFs') && card.thermostatTimeConstantFs !== undefined &&
      !isPositiveFingertipTime(card.thermostatTimeConstantFs)) return '温控耦合时间须为正的有限数值。';
  if (changed('seed') && card.seed !== undefined &&
      (!Number.isInteger(card.seed) || card.seed < 0 || card.seed > 0xffffffff)) return '随机种子须为 0 至 4294967295 的整数。';
  if (changed('duration') && (typeof card.duration !== 'number' || !isPositiveFingertipTime(card.duration * 1000)))
    return '持续时间须为正的有限数值。';
  if (changed('integrationStepFs') && card.integrationStepFs !== undefined && !isPositiveFingertipTime(card.integrationStepFs))
    return '积分步长须为正的有限数值。';
  if (changed('intervalFs') && !isPositiveFingertipTime(card.intervalFs)) return '记录间隔须为正的有限数值。';
  if (changed('hydrogenTreatment') && card.hydrogenTreatment !== undefined && !isFingertipHydrogenTreatment(card.hydrogenTreatment))
    return '含氢处理设置无效。';
}
export interface FingertipSettings {
  automaticOptimizer?: boolean;
  follow: 'fixed' | 'spring' | 'internal';
  motion: 'move' | 'turn';
  guide: 'free' | 'axis' | 'plane';
  axis: 'x' | 'y' | 'z';
  step: number; // Å
  angle: number; // degrees
  relax: number;
  /** Present on the new default drag recipe. Checked only after an accepted optimization point. */
  interactiveBudgetMs?: number;
  adaptiveBudget?: boolean;
  optimizer?: FingertipOptimizer;
  convergencePreset?: PesConvergencePreset;
  fmaxHartreePerBohr?: number;
  maxOptimizerStep?: number; // Å
  releaseOptimizer?: FingertipOptimizer;
  finalRelax?: number;
  grip: string[];
  gripImages?: Vector3[];
  stiffness: number; // eV/Å²
  coordinate: 'B' | 'A' | 'D';
  target: number;
  coordinateIds: string[];
  coordinateImages?: Vector3[];
  ccd: boolean;
}
export interface FingertipTask {
  id: string;
  settings: FingertipSettings;
  frozen: string[];
  springs?: FingertipSpring[];
  restraints?: FingertipRestraint[];
  walls?: FingertipWall[];
}
export interface FingertipIdentity { documentId: string; runId: string }
export interface FingertipFrameRef {
  /** Stable trajectory ID. A native execution ID belongs in segmentId. */
  runId: string;
  frameId: string;
  segmentId?: string;
}
export interface FingertipMdRestart {
  schemaVersion: 1;
  steps: number;
  timeFs: number;
  velocitiesAngstromPerFs: Vector3[];
  integratorState?: Record<string, unknown>;
}
export interface FingertipRequest extends FingertipIdentity {
  schemaVersion: 1;
  modelId: string;
  sourceRevision: number;
  sourceKey: string;
  taskId: string;
  operation: FingertipDeformationMode | 'finger';
  loadingSchedule?: FingertipLoadingSchedule;
  /** Stable trajectory and gesture identity. A fresh native runId owns each execution. */
  trajectoryId?: string;
  gestureId?: string;
  sourceDocumentId?: string;
  /** Non-owning identity of the frame used as input when starting from a result. */
  sourceFrame?: FingertipFrameRef;
  structure: Structure;
  level: PesMethodDraft;
  expectedNetModel?: ObservedNetModelIdentity;
  charge: number;
  multiplicity: number;
  frozenAtomIds: string[];
  constraints: ModelCoordinate[];
  card?: FingertipCard;
  finger?: FingertipSettings;
  springs?: FingertipSpring[];
  restraints?: FingertipRestraint[];
  walls?: FingertipWall[];
  restart?: FingertipMdRestart;
}
export interface FingertipStep {
  sequence: number;
  atomIds: string[];
  images?: Vector3[];
  /** Target positions on the same Cartesian chart as the source atom coordinates. */
  targets: Vector3[];
  axis: 'distance' | 'angle' | 'internal';
  increment: number;
  pivot?: Vector3;
  rotationAxis?: Vector3;
  coordinate?: { type: 'B' | 'A' | 'D'; atomIds: string[]; images?: Vector3[]; value: number };
}
export interface FingertipFrame {
  index: number;
  /** Original input coordinates shown before the worker observes frame zero. */
  pendingObservation?: true;
  id?: string;
  segmentId?: string;
  gestureId?: string;
  coordinates: Vector3[];
  energyHartree: number | null;
  externalEnergyHartree?: number | null;
  energyDefinition?: string;
  timeFs?: number;
  abscissa: number;
  abscissaUnit: 'fs' | 'angstrom' | 'degree' | 'step';
  converged?: boolean;
  steps?: number;
  stepSequence?: number;
  /** Final relaxation at the last accepted target after the pointer was released. */
  relaxationStage?: 'release';
  measures?: Record<string, number>;
  objects?: Record<string, FingertipObjectFrame>;
}
export interface FingertipObjectFrame {
  position?: number;
  center?: Vector3;
  radius?: number;
  centroid?: Vector3;
  direction?: Vector3;
  metrics?: Record<string, number>;
}
export interface FingertipEvent extends FingertipIdentity {
  type: 'ready' | 'frame' | 'frames' | 'completed' | 'stopped' | 'failed';
  frame?: FingertipFrame;
  frames?: FingertipFrame[];
  message?: string;
  errorCode?: string;
  backend?: string;
  resourceGrant?: unknown;
  provenance?: Record<string, unknown>;
  gestureId?: string;
  trajectoryId?: string;
  restart?: FingertipMdRestart;
}
export interface FingertipSegment {
  id: string;
  request: FingertipRequest;
  startFrame: number;
  endFrame?: number;
  status: FingertipRun['status'];
  /** The replacement gesture which stopped this segment's final relaxation. */
  preemptedByGestureId?: string;
  /** A queued gesture ended before the native launch. */
  notSubmitted?: true;
  message?: string;
  provenance?: Record<string, unknown>;
  restart?: FingertipMdRestart;
}
export interface FingertipGesture {
  id: string;
  segmentId: string;
  startFrame: number;
  endFrame: number;
}
export interface FingertipRun {
  id: string;
  taskId: string;
  operation: FingertipRequest['operation'];
  status: 'starting' | 'ready' | 'running' | 'stopping' | 'stopped' | 'completed' | 'failed';
  request: FingertipRequest;
  frames: FingertipFrame[];
  segments?: FingertipSegment[];
  gestures?: FingertipGesture[];
  /** Number of gestures currently applied. Inactive frames are kept separately for redo. */
  gestureCursor?: number;
  redoFrames?: FingertipFrame[];
  measurements?: FingertipMeasurement[];
  /** An external asset read retained only the verified prefix of this trajectory. */
  restoration?: 'partial';
  /** Confirmed controls for a future calculation. Existing frames retain their segment settings. */
  nextRunDraft?: { card: FingertipCard; sourceFrame?: FingertipFrameRef };
  message?: string;
  backend?: string;
  resourceGrant?: unknown;
  provenance?: Record<string, unknown>;
}
export type FingertipFlexibleConstraints = Pick<FingertipTask, 'springs' | 'restraints'>;
export interface FingertipSharedConstraints {
  frozenAtomIds: readonly string[];
  coordinates: readonly ModelCoordinate[];
  springs?: readonly FingertipSpring[];
  restraints?: readonly FingertipRestraint[];
}

export interface FingertipState {
  /** Revision of editable configuration, independent of live frames and browsing. */
  revision: number;
  cards: FingertipCard[];
  finger: FingertipTask;
  activeTaskId: string;
  runs: FingertipRun[];
  selectedRunId: string | null;
  selectedFrame: number;
  fingerEnabled: boolean;
  /** Transient state of the native gesture, excluded from project snapshots. */
  finishingGesture?: true;
  canUndo: boolean;
  canRedo: boolean;
  /** Transient viewport retry notification. */
  frameViewRevision?: number;
  issue?: string;
}
export function fingertipFlexibleConstraints(state: FingertipState, card?: FingertipCard) {
  const active = card ?? state.cards.find(item => item.id === state.activeTaskId);
  return {
    springs: active?.springs ?? state.finger.springs ?? state.cards[0]?.springs ?? [],
    restraints: active?.restraints ?? state.finger.restraints ?? state.cards[0]?.restraints ?? [],
  };
}

export type FingertipAction =
  | { type: 'add-card'; preset?: FingertipPreset; mode?: FingertipDeformationMode }
  | { type: 'remove-card' | 'activate' | 'start-md' | 'start-optimize'; taskId: string }
  | { type: 'set-preset'; taskId: string; preset: FingertipPreset }
  | { type: 'edit-card'; card: FingertipCard }
  | { type: 'upgrade-loading'; cardId: string }
  | { type: 'edit-finger'; finger: FingertipTask }
  | { type: 'edit-shared-flexible-constraints'; constraints: FingertipFlexibleConstraints }
  | { type: 'enable-finger'; enabled: boolean }
  | { type: 'stop'; runId: string }
  | { type: 'continue' | 'recalculate' | 'recover-continue'; runId: string; card?: FingertipCard; sourceFrame?: FingertipFrameRef }
  | { type: 'edit-next-run'; runId: string; card: FingertipCard; sourceFrame?: FingertipFrameRef }
  | { type: 'set-measurements'; runId: string; measurements: FingertipMeasurement[] }
  | { type: 'seek' | 'adopt'; runId: string; index: number }
  | { type: 'seek' | 'adopt'; sourceFrame: FingertipFrameRef }
  | { type: 'undo' | 'redo' | 'undo-drag' | 'dismiss-issue' | 'retry-frame-bonds' };
export interface FingertipDragInput {
  atomIds: string[];
  images?: Vector3[];
  centroid: Vector3;
  target: Vector3;
}
export const FINGERTIP_PRESETS: Readonly<Record<FingertipPreset, string>> = {
  pull: '拉伸', compress: '压缩', flatten: '摊平', extend: '伸展', compact: '缩成团',
};
export const fingertipRunLive = (run: FingertipRun) =>
  ['starting', 'ready', 'running', 'stopping'].includes(run.status);

type FrameIdentity = Pick<FingertipFrame, 'segmentId' | 'id' | 'index'>;
const segmentsById = new WeakMap<FingertipSegment[], Map<string, FingertipSegment>>();

function fingertipOwningSegment(run: FingertipRun, frame: FrameIdentity): FingertipSegment | undefined {
  if (!run.segments) return;
  if (frame.segmentId) {
    let index = segmentsById.get(run.segments);
    if (!index) {
      index = new Map(run.segments.map(segment => [segment.id, segment]));
      segmentsById.set(run.segments, index);
    }
    return index.get(frame.segmentId);
  }
  const generated = run.segments?.find(segment => frame.id?.startsWith(segment.id + ':'));
  // A continuation shares its start index with the previous segment's endpoint.
  return generated ?? run.segments?.find(segment => frame.index >= segment.startFrame &&
    (segment.endFrame !== undefined ? frame.index <= segment.endFrame :
      frame.index === segment.startFrame && segment.id === run.request.runId));
}

export function fingertipFrameRef(run: FingertipRun, frame: FrameIdentity): FingertipFrameRef {
  const segmentId = frame.segmentId ?? fingertipOwningSegment(run, frame)?.id ?? run.request.runId;
  return { runId: run.id, segmentId, frameId: frame.id ?? `${segmentId}:legacy:${frame.index}` };
}

export function fingertipFrameRequest(run: FingertipRun, frame: FrameIdentity | Pick<FingertipFrame, 'segmentId'>): FingertipRequest {
  const identity: FrameIdentity = 'index' in frame ? frame : { ...frame, index: 0 };
  const segment = fingertipOwningSegment(run, identity);
  if (frame.segmentId && !segment && frame.segmentId !== run.request.runId)
    throw Error('此轨迹帧缺少所属计算段。');
  return segment?.request ?? run.request;
}
