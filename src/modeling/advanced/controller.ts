import { deepJsonEqual } from '../../core/deep-equal';
import { dispersionForNewNetRun } from '../pes/dispersion';
import { appliedNetSolvation, checkedNetSolvation, netMethodSupportsSolvation } from '../pes/net-solvation';
import type { Structure } from '../../core/types';
import { sha256Utf8 } from '../../core/file-identity';
import { captureAdvancedProjectSnapshot, isImmutableAdvancedProjectStructure, restoreAdvancedProjectSnapshot, type AdvancedProjectSnapshot } from '../../projects/advanced-snapshot';
import { effectiveSharedFreezes } from '../constraints';
import type { DocumentStamp } from '../../core/modeling/contracts';
import { isPeriodic } from '../../core/periodic';
import { createPesFfModel } from '../pes/ff-model';
import { PES_SCHEMA, isPesNetMethod } from '../pes/contracts';
import { readNetSinglepointEvidence, startNetSinglepointSession, type NetSinglepointRequest } from './singlepoint';
import { NET_PERIODIC_SAMPLING_METHODS, NET_SAMPLING_METHODS, netMethodMatchesScope, netMethodOffered } from '../pes/net-model-settings';
import { builderCoordinateValue } from '../../core/builder-geometry';
import { assertBuilderStereoPreserved } from '../../core/builder-stereo';
import { automaticStem } from '../../core/naming';
import { coordinatesFingerprint, graphFingerprint } from '../../core/modeling/graph';
import {baseElectronicStateError as physicalElectronicStateError,baseElectronicStateParameterError as baseElectronicStateError} from '../../core/base-electronic-state';
import { XTB_METHOD_LABELS, type XtbEvent, type XtbRequest, type XtbElectronicArtifactReceipt,
  type XtbElectronicArtifactBundle } from '../xtb/contracts';
import { createConformerSnapshot, generateConformerGuesses, selectConformerRepresentatives,
  prepareSameFrameDocking, DEFAULT_CONFORMER_CLUSTERING_POLICY, type ConformerOptimizationResult } from '../conformers';
import { captureAdvancedFrame, advancedFrameWorkingCopy, assertAdvancedIsolated, assertFixedCellConformerSource, isCapturedAdvancedStructure, sameAdvancedFrame, type AdvancedFrameSource, type AdvancedFrameRef } from './frame-source';
import { DEFAULT_ADVANCED_RUN_BUDGET, type AdvancedCalculationResult, type AdvancedControllerDependencies,
  type AdvancedControllerState, type AdvancedOptimizationMethod, type AdvancedOptimizationStageConfig,
  type AdvancedResultFrame, type AdvancedRunBudget, type AdvancedStageRun, type AdvancedTaskRecord,
  type AdvancedTaskRun, type AdvancedTaskSpec, type AdvancedXtbOptions, type AdvancedSamplingConfiguration,
  type AdvancedMixedSamplingDefinition, type AdvancedSamplingTaskOptions } from './contracts';
import type {AdvancedSamplingBatch,AdvancedSamplingCardState,AdvancedSamplingSegment,AdvancedDiscardConformerPlan,AdvancedMixedSamplingExecution} from './contracts';
import {mixedCardScienceKey,mixedCardTargetTimeFs,mixedCardTargetCount,makeSamplingCardState,samplingCardNeedsWork,syncSamplingBatch} from './mixed-workflow';
import { captureMixedInitial } from './mixed-sampling';
import { applyNativeTemperatureObservations } from './native-temperature-observations';
import { assertConformerGeometryProtected } from '../conformers/geometry';
import { advancedXtbCoordinates, validateAdvancedXtbResult } from './xtb-result';
import { conformerCoordinateImages, conformerOptimizerAvailable, LEGACY_CONFORMER_CONVERGENCE, matchesCurrentConformerNetModel, normalizeConformerOptimizationMethod, usesNativeConformerOptimizer, validConformerOptimizer, type ConformerOptimizationRequest } from './conformer-shared-optimization';
import type { ConformerBatchIdentity, ConformerBatchInput, ConformerBatchProgress } from './batch-contracts';
import { ConformerBatchIntegrityError, isAdoptedConformerCandidateDiscard, isConformerBatchTerminal, isHistoricalConformerCandidateFault, isRetainedNativeFixedAtomRejection,
  matchesConformerBatch, readConformerBatch, savedConformerEvidenceSession, uncommittedConformerBatchRecord, validateConformerBatchEntry } from './batch-adoption';
import type { AdvancedPathRequest, AdvancedPathFrameData, AdvancedPathEvent } from './path-contracts';
import { CONFORMER_SAMPLING_CAPABILITIES, getConformerSamplingCapability, selectConformerSamplingDriver, NATIVE_CONFORMER_SEED_MAX, type ConformerSamplingRequest, type ConformerSamplingFramePayload, type ConformerSamplingEvent } from './sampling-contracts';
import {conformerSamplingBudgetPlan, conformerSamplingSchedule} from './sampling-progress';
import { startOwnedPath, startOwnedSampling } from './route-session';
import { startOwnedDocking } from './route-session';
import type { AissRequest, AissEvent } from './docking-contracts';
import type { ComputeResourceEvidence } from '../resource-preferences';
import {prepareSamplingOptimization,prepareFixedCellSamplingOptimization,SamplingCandidatePreparationError} from '../conformers/sampling-preparation';
import { startSamplingWork, type SamplingWorkRequest, type SamplingDeduplicationResult } from './sampling-work';
import { advancedElectronicConfirmationMatches,advancedElectronicSourceConfirmationKey,inheritAdvancedElectronicConfirmation } from './electronic-confirmation';
import {normalizeConformerStageConfigs,selectAdvancedClusterInputs,selectConformerInputsByStride,conformerSelectionDigest} from './conformer-cluster-collection';
import {resolveConformerProtection,conformerProtectionKey,conformerSamplingProtectionOptions,sharedFreezeRunDefinition,type ConformerProtectionSnapshot} from './conformer-protection';
import type {AdvancedStageInputSelection} from './contracts';
import { routePayload, retainSamplingPayload, sealSamplingVectors, isSealedSamplingVectorArray,
  validatePathFrame, validatePathCompletion, validateSamplingFrame, validateSamplingCompletion, pathScanPointCount,
  dockingSettings, validateDockingCompletion, validateDockingSearchCheckpoint, routeStructure } from './route-data';

interface CandidateInput { candidateId: string; source: AdvancedFrameSource; preparationError?: string }
type OptimizationReferences = Map<AdvancedFrameSource, { reference: AdvancedFrameSource; protection: ConformerProtectionSnapshot }>;
interface RunPlan { stageIndex: number; inputs?: CandidateInput[]; reuse?: AdvancedCalculationResult[]; electronic?: ElectronicPending; samplingFromRunId?: string; dockingFromRunId?: string;
  projectRecovery?: { stageIds: string[]; reuse: { result: AdvancedCalculationResult; runId: string }[] };
  protection?:ConformerProtectionSnapshot;
  optimizationSource?: AdvancedFrameSource;
  inputSelection?:AdvancedStageInputSelection;
  reclusterOnly?:boolean;reclusterCompleted?:boolean;
  configurations?:AdvancedOptimizationStageConfig[];
  reorganizeOnly?:boolean;
  samplingMode?: 'replace' | 'append'|'continue';batchId?:string;forceRecalculate?:boolean;
    intent?: 'sampling' | 'stage' | 'batch'; endStageIndex?: number; inputCollectionId?: string;inputCollectionRevision?:number }
interface ElectronicPending { receipt: XtbElectronicArtifactReceipt; request: XtbRequest; sessionId: string; result: AdvancedCalculationResult }
interface NativeJob {
  task: AdvancedTaskRecord; run: AdvancedTaskRun; stage: AdvancedStageRun; input: CandidateInput;
  sessionId: string; request: XtbRequest; lastSequence: number; lastStep: number; stopPending?: Promise<void>;
  observedFrames: number;
  protocolError?: string; terminal: boolean; resolve(event: XtbEvent): void; reject(error: Error): void;
}
const same = (a: unknown, b: unknown) => a === b || deepJsonEqual(a, b);
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const withoutDeadline = <T extends { maxWallTimeSeconds?: number }>(value: T): T => {
  const { maxWallTimeSeconds: _legacyDeadline, ...rest } = value; return rest as T;
};
const isStopping = (run: AdvancedTaskRun) => run.status === 'stopping';
const terminalStatuses = new Set(['completed', 'failed', 'stopped', 'checkpoint']);
const closedExit = (event: XtbEvent) => !!event.exit && (event.exit.code === null || Number.isSafeInteger(event.exit.code))
  && (event.exit.signal === null || typeof event.exit.signal === 'string');
function frozen<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) { for (const part of Object.values(value)) frozen(part); Object.freeze(value); }
  return value;
}
class RunStopped extends Error {}

/** Owns in-memory task runs, never a mutable model or a global native scheduler.
 * One controller executes one run at a time with a managed candidate pool; event ownership is
 * bound to issued task/run/session/stamp, independent of the active page. */
export class AdvancedController {
  private tasks = new Map<string, AdvancedTaskRecord>();
  private plans = new Map<string, RunPlan>();
  private queue: { taskId: string; runId: string }[] = [];
  private state: AdvancedControllerState = { tasks: [], activeNative: null, queue: [], ignoredEvents: 0, disposed: false };
  private listeners = new Set<() => void>();
  private activeJobs = new Map<string, NativeJob>();
  private cacheReleases: Promise<void>[] = [];
  private activeRun?: { task: AdvancedTaskRecord; run: AdvancedTaskRun; started: number };
  private waiters = new Map<string, (() => void)[]>();
  private electronicPending = new Map<string, ElectronicPending>();
  private disposed = false;
  private deletingTasks = new Set<string>();
  private pumping = false;
  private unsubscribe?: () => void;
  private issuedSessions = new Set<string>();
  private frameSerial = 0;
  private activeRoute?: { info: NonNullable<AdvancedControllerState['activeNative']>; stop(): Promise<void> };
  private activeSamplingWork?: { runId: string; stop(): void };
  private samplingFrameIndex = new Map<string, Map<number, AdvancedResultFrame>>();
  private pathFrameIndex = new Map<string, Map<number, AdvancedResultFrame>>();
  private progressTimer?: ReturnType<typeof setTimeout>;
  private assetSnapshots = new WeakMap<object, unknown>();
  private sealedBatchFingerprints = new WeakMap<Structure, Pick<DocumentStamp, 'graphFingerprint' | 'coordinatesFingerprint'>>();
  private activeBatch?:{runId:string;batchId:string;stop?:()=>Promise<ConformerBatchProgress>};
  private batchReloads = new Map<string, { stageId: string; completion: Promise<void> }>();
  private projectContinuationChecks = new WeakMap<AdvancedStageRun, { receipt: NonNullable<AdvancedStageRun['projectResultContinuation']>; valid: boolean }>();
  /** Sources, result frames and generated structures are immutable assets. Only
   * small lifecycle metadata is copied when a progress counter changes. */
  private snapshot<T>(value:T,key=''):T {
    if(!value||typeof value!=='object')return value;
    if(key==='structure'&&(isCapturedAdvancedStructure(value)||isImmutableAdvancedProjectStructure(value)))return value;
    if(isSealedSamplingVectorArray(value))return value;
    const asset=key==='source'||key==='input'||key==='originalInput'||key==='structure'
      || ('parentRef' in value && 'candidateId' in value && 'source' in value);
    if(asset){const cached=this.assetSnapshots.get(value);if(cached)return cached as T;}
    const copy=Array.isArray(value)?value.map(part=>this.snapshot(part)):Object.fromEntries(Object.entries(value).map(([name,part])=>[name,this.snapshot(part,name)]));
    const result=frozen(copy) as T;
    if(asset){this.assetSnapshots.set(value,result);this.assetSnapshots.set(result as object,result);}
    return result;
  }
  private snapshotCandidateInputs(inputs: readonly CandidateInput[]): CandidateInput[] {
    return inputs.map(input => ({ ...input, source: this.snapshot(input.source, 'source') }));
  }
  private publishProgress() {
    this.progressTimer ??= setTimeout(() => { this.progressTimer = undefined;
      if(this.activeBatch&&this.activeRun){const {task,run}=this.activeRun,stage=run.stages.find(stage=>stage.batchId===this.activeBatch!.batchId);
        if(stage){this.publishBatchProgress(task,run,stage);return;}}
      this.publish(); }, 250);
  }
  private publishBatchProgress(task:AdvancedTaskRecord,run:AdvancedTaskRun,stage:AdvancedStageRun):void {
    this.state=frozen({...this.state,tasks:this.state.tasks.map(previous=>previous.id!==task.id?previous:{...previous,
      conformerWorkflow:previous.conformerWorkflow?{...previous.conformerWorkflow,stages:previous.conformerWorkflow.stages.map(item=>item.stageRunId===stage.id?{...item,progress:this.snapshot(stage.progress)}:item)}:undefined,
      runs:previous.runs.map(item=>item.id===run.id?{...item,status:run.status,stages:item.stages.map(item=>item.id===stage.id?{...item,batchId:stage.batchId,progress:this.snapshot(stage.progress)}:item)}:item)})});
    for(const listener of this.listeners)listener();
  }
  private publishGenerationProgress(task:AdvancedTaskRecord,run:AdvancedTaskRun):void {
    const progress=this.snapshot(run.backgroundProgress),generation=progress?.generation;
    this.state=frozen({...this.state,tasks:this.state.tasks.map(previous=>previous.id!==task.id?previous:{...previous,
      mixedSampling:previous.mixedSampling&&generation?{...previous.mixedSampling,batches:previous.mixedSampling.batches?.map(batch=>batch.id!==generation.batchId?batch:{...batch,cards:batch.cards.map(card=>card.id!==generation.cardId?card:{...card,receivedFrameCount:generation.received})})}:previous.mixedSampling,
      runs:previous.runs.map(item=>item.id===run.id?{...item,backgroundProgress:progress}:item)})});
    for(const listener of this.listeners)listener();
  }
  private async background<T>(run: AdvancedTaskRun, request: SamplingWorkRequest, cancellable = true,stageId?:string): Promise<T> {
    let started=this.now();
    const mixed=request.kind==='generate'?run.mixedSampling:undefined,card=mixed?.definition.cards[mixed.currentCardIndex];
    const generationOwner=mixed&&card&&mixed.batchId&&mixed.currentSegmentId?{taskId:run.taskId,runId:run.id,cardId:card.id,batchId:mixed.batchId,segmentId:mixed.currentSegmentId}:undefined;
    run.backgroundProgress = { phase: request.kind,stageId, completed: 0, total: request.kind === 'deduplicate' ? request.candidates.length : null,elapsedMs:0,etaMs:null };
    if(request.kind==='generate'&&generationOwner&&card){const baselineReceived=request.options.resume?.accepted.length??0,baselineAttempts=request.options.resume?.continuation.attempts??0,target=mixedCardTargetCount(card);
      run.backgroundProgress={...run.backgroundProgress,completed:baselineReceived,total:target,valid:baselineReceived,generation:{...generationOwner,received:baselineReceived,target,baselineReceived,attempts:baselineAttempts,baselineAttempts,startedAt:started,elapsedMs:0,etaMs:null}};}
    this.publish();
    if(cancellable&&isStopping(run)){
      run.backgroundProgress=undefined;this.publish();
      if(request.kind==='deduplicate')return {acceptedIndices:request.candidates.map((_,index)=>index),processed:0,completed:request.candidates.length===0} as T;
      throw new RunStopped('后台采样已停止，未启动新的几何工作。');
    }
    const bridge=this.deps.workerResourceBridge,id=bridge?this.nextSession():undefined;
    let grant:ComputeResourceEvidence|undefined,work:ReturnType<typeof startSamplingWork<T>>|undefined;
    const stop=()=>{if(work)work.stop();else if(bridge&&id)void bridge.cancelWorkerResources(id).catch(error=>{run.error=`后台资源等待取消尚未确认：${message(error)}`;this.publish();});};
    if (cancellable) this.activeSamplingWork = { runId: run.id, stop };
    try {
      if(bridge&&id){
        grant=await bridge.acquireWorkerResources({id,stamp:structuredClone(this.task(run.taskId).spec.source.stamp)});
        if(!Number.isSafeInteger(grant.threads)||grant.threads<1||!Number.isSafeInteger(grant.memoryBudgetBytes)||grant.memoryBudgetBytes<1)throw new Error('后台几何任务缺少有效全局资源grant。');
      }
      if(cancellable&&isStopping(run)){
        if(request.kind==='deduplicate')return {acceptedIndices:request.candidates.map((_,index)=>index),processed:0,completed:false} as T;
        throw new RunStopped('后台采样在开始工作前已停止。');
      }
      started=this.now();
      work=startSamplingWork<T>(request, progress => {
        if(progress.phase&&progress.phase!==run.backgroundProgress?.phase)started=this.now();
        const elapsedMs=Math.max(0,this.now()-started),count=progress.generation,delta=count?count.received-count.baselineReceived:progress.completed;
        const etaMs=progress.total!==null&&delta>0?elapsedMs/delta*Math.max(0,progress.total-progress.completed):null;
        const generation=count&&generationOwner?{...generationOwner,...count,startedAt:started,elapsedMs,etaMs}:undefined;
        run.backgroundProgress={phase:progress.phase??request.kind,stageId,completed:progress.completed,total:progress.total,valid:progress.valid,elapsedMs,etaMs,...(generation?{generation}:{})};
        if(generation){const task=this.task(run.taskId),state=task.mixedSampling?.batches?.find(batch=>batch.id===generation.batchId)?.cards.find(card=>card.id===generation.cardId);if(state)state.receivedFrameCount=generation.received;this.publishGenerationProgress(task,run);}
        else this.publishProgress();
      },grant);
      return await work.promise;
    } finally {
      work?.stop();
      // Every worker has terminated before its shared scheduler lease is freed.
      if(bridge&&id&&grant)await bridge.releaseWorkerResources(id);
      if (this.activeSamplingWork?.runId === run.id) this.activeSamplingWork = undefined;
      run.backgroundProgress = undefined; this.publish();
    }
  }
  constructor(private readonly deps: AdvancedControllerDependencies) {
    this.unsubscribe = deps.bridge?.onXtbEvent(event => this.handleEvent(event));
    this.publish();
  }
  getSnapshot = (): AdvancedControllerState => this.state;
  exportProjectSnapshot(options?:{shareImmutableScience?:boolean}): AdvancedProjectSnapshot { return captureAdvancedProjectSnapshot([...this.tasks.values()],options); }
  /** Restore only into an empty, idle owner; no queue/grant/process is revived. */
  restoreProjectSnapshot(snapshot: AdvancedProjectSnapshot, options?:{adoptDecodedScience?:boolean}): void {
    if (this.disposed || this.tasks.size || this.queue.length || this.activeRun || this.activeJobs.size || this.activeRoute) throw new Error('高级任务恢复要求空闲且未装载任务的控制器。');
    const tasks = restoreAdvancedProjectSnapshot(snapshot,options);
    for (const task of tasks) this.tasks.set(task.id, task);
    for(const task of tasks)if(task.mixedSampling){
      const state=task.mixedSampling,source=state.initialGuesses.find(row=>row.id===state.selectedInitialGuessId)?.source;
      if(source&&state.electronicConfirmation){
        const pair={charge:source.structure.charge!,multiplicity:source.structure.multiplicity!};
        if(advancedElectronicConfirmationMatches(state.electronicConfirmation,source,pair,source))
          state.electronicConfirmation=advancedElectronicSourceConfirmationKey(source,pair);
      }
      this.ensureSamplingBatches(task);
    }
    // Frame IDs carry a serial suffix; fresh frames must not reuse saved IDs.
    this.frameSerial = tasks.reduce((maximum, task) => [...task.guessFrames, ...task.runs.flatMap(run => run.frames)]
      .reduce((serial, frame) => Math.max(serial, Number(frame.id.match(/-(\d+)$/)?.[1]) || 0), maximum), 0);
    this.publish();
  }
  canDeleteTask(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    return !!task && !this.deletingTasks.has(taskId) && !this.busy(task) && !this.queue.some(item => item.taskId === taskId)
      && this.activeRun?.task.id !== taskId && ![...this.activeJobs.values()].some(job => job.task.id === taskId)
      && this.activeRoute?.info.taskId !== taskId;
  }
  async deleteTask(taskId: string): Promise<void> {
    const task = this.task(taskId);
    if (!this.canDeleteTask(taskId)) throw new Error('请先停止任务并等待原生进程实际关闭，再删除整个组。');
    this.deletingTasks.add(taskId);
    try {
      const artifacts = new Set(task.runs.flatMap(run => { const pending = this.electronicPending.get(run.id); return pending ? [pending.receipt.artifactId] : []; }));
      for (const artifactId of artifacts) {
        if (!this.deps.bridge?.releaseXtbElectronicArtifacts || !(await this.deps.bridge.releaseXtbElectronicArtifacts(artifactId)).released) throw new Error('任务电子来源缓存尚未确认释放，未删除任务。');
      }
      const sessions = task.runs.flatMap(run => run.results.filter(result => result.diagnosticDirectory).flatMap(result => result.sessionId ? [result.sessionId] : []));
      this.releaseOptimizationCaches(sessions); await this.settleCacheReleases();
      if (this.tasks.get(taskId) !== task || this.busy(task)) throw new Error('任务状态在删除期间改变，未移除任务。');
      for (const run of task.runs) { this.plans.delete(run.id); this.electronicPending.delete(run.id); this.finishWaiters(run.id); }
      this.tasks.delete(taskId); this.publish();
    } finally { this.deletingTasks.delete(taskId); }
  }
  private discardRevision(task:AdvancedTaskRecord):string {
    return JSON.stringify([task.id,task.conformerWorkflow,task.mixedSampling?.selectedInitialGuessId,task.mixedSampling?.draft,
      task.mixedSampling?.initialGuesses.map(initial=>[initial.id,initial.source.stamp]),task.mixedSampling?.batches?.map(batch=>[batch.id,batch.sealed,batch.cards.map(card=>[card.id,card.configurationRevision,card.frameIds,card.mergedFrameIds])]),
      task.guessFrames.map(frame=>frame.id),task.runs.map(run=>[run.id,run.status,run.frames.map(frame=>frame.id),run.stages.map(stage=>[stage.id,stage.inputCandidateIds,stage.results.map(result=>[result.candidateId,result.status,result.frameId])])]),this.stageConfigs(task)]);
  }
  planDiscardConformer(selection:{taskId:string;initialId?:string;collectionId?:string;stageId?:string}):AdvancedDiscardConformerPlan {
    if(selection.collectionId?.endsWith(':interrupted'))selection={...selection,collectionId:selection.collectionId.slice(0,-':interrupted'.length)};
    const task=this.task(selection.taskId),frames=[...task.guessFrames,...task.runs.flatMap(run=>run.frames)],configs=this.stageConfigs(task),states=[...task.conformerWorkflow?.stages??[],...task.conformerWorkflow?.history??[]];
    let scope:AdvancedDiscardConformerPlan['scope']='task',initialIds:string[]=[],index=-1;
    if(selection.initialId){if(!task.mixedSampling?.initialGuesses.some(initial=>initial.id===selection.initialId))throw new Error('待丢弃初猜身份不存在。');initialIds=[selection.initialId];scope=task.mixedSampling.initialGuesses.length===1?'task':'initial';}
    else if(selection.collectionId===task.conformerWorkflow?.candidateSet?.id)scope='sampling';
    else if(selection.collectionId||selection.stageId){
      const state=states.find(state=>state.collectionId===selection.collectionId||state.stageId===selection.stageId||state.stageRunId===selection.stageId);
      const stage=task.runs.flatMap(run=>run.stages).find(stage=>stage.id===selection.stageId||stage.configurationId===selection.stageId||stage.collectionId===selection.collectionId);
      index=state?configs.findIndex(config=>config.id===state.stageId):stage?.index??-1;if(index<0)throw new Error('待丢弃优化集合身份不存在。');scope='stage';
    }
    const stageRecords=task.runs.flatMap(run=>run.stages),removed=new Set<string>();
    if(scope==='task'||scope==='sampling')for(const frame of frames)removed.add(frame.id);
    else if(scope==='stage'){const ids=new Set(stageRecords.filter(stage=>stage.index>=index).map(stage=>stage.id));for(const frame of frames)if(ids.has(frame.stageId))removed.add(frame.id);}
    else for(const frame of frames)if(frame.samplingOrigin&&initialIds.includes(frame.samplingOrigin.initialGuessId))removed.add(frame.id);
    let changed=true;while(changed){changed=false;for(const frame of frames)if(!removed.has(frame.id)&&!frame.samplingOrigin&&frame.parentRef.frameId&&removed.has(frame.parentRef.frameId)){removed.add(frame.id);changed=true;}
      for(const stage of stageRecords)for(const result of stage.results){const inputs=[result.originalInput?.ref.frameId,result.input.ref.frameId];if(inputs.some(id=>id&&removed.has(id))&&result.frameId&&!removed.has(result.frameId)){removed.add(result.frameId);changed=true;}}
    }
    const affected=scope==='task'||scope==='sampling'?stageRecords:scope==='stage'?stageRecords.filter(stage=>stage.index>=index):stageRecords.filter(stage=>(stage.inputs??[]).some(input=>input.source.ref.frameId&&removed.has(input.source.ref.frameId))||Object.values(stage.resumeFrameIds??{}).some(id=>removed.has(id))||stage.results.some(result=>result.frameId&&removed.has(result.frameId)));
    const collectionIds=new Set<string>();if(scope!=='stage'&&task.conformerWorkflow?.candidateSet)collectionIds.add(task.conformerWorkflow.candidateSet.id);
    for(const stage of affected)if(stage.collectionId){collectionIds.add(stage.collectionId);collectionIds.add(`${stage.collectionId}:interrupted`);}
    // Removing an initial changes the shared global ranking, although unrelated
    // calculated structures remain available as scientific cache/history.
    for(const state of states)if(scope!=='stage'||configs.findIndex(config=>config.id===state.stageId)>=index)collectionIds.add(state.collectionId);
    return frozen({taskId:task.id,revision:this.discardRevision(task),scope,initialIds:scope==='task'?task.mixedSampling?.initialGuesses.map(initial=>initial.id)??[]:initialIds,collectionIds:[...collectionIds],stageIds:[...new Set([...affected.flatMap(stage=>[stage.id,...(stage.configurationId?[stage.configurationId]:[])]),...(scope==='stage'?configs.slice(index).map(config=>config.id):[])])],frameIds:[...removed]});
  }
  assertDiscardConformer(plan:AdvancedDiscardConformerPlan):void {
    const task=this.task(plan.taskId);if(this.discardRevision(task)!==plan.revision)throw new Error('构象内容在确认期间改变；未执行旧丢弃计划。');
    if(!this.canDeleteTask(task.id))throw new Error('构象任务或所属资源仍在运行；未丢弃内容。');
  }
  async prepareDiscardConformer(plan:AdvancedDiscardConformerPlan):Promise<{assertCurrent():void;commit():void;release():Promise<void>}> {
    this.assertDiscardConformer(plan);const task=this.task(plan.taskId),removed=new Set(plan.frameIds);let remainingCandidates:string[]=[];
    if(plan.scope==='initial'){
      const candidates=(task.mixedSampling?.batches??[]).filter(batch=>!plan.initialIds.includes(batch.initialGuessId)).flatMap(batch=>batch.cards.flatMap(card=>card.frameIds)).map(id=>this.findFrame(task,id)!).filter(frame=>frame&&!removed.has(frame.id));
      const transient:AdvancedTaskRun={id:this.id('run'),taskId:task.id,mode:'start',status:'running',createdAt:this.now(),stages:[],frames:[],results:[],subjobCount:0,elapsedMs:0};
      this.deletingTasks.add(task.id);
      try{const result=await this.background<SamplingDeduplicationResult>(transient,{kind:'deduplicate',candidates:candidates.map(frame=>frame.source.structure),retained:[],threshold:task.mixedSampling?.draft.dedupRmsdAngstrom??.01,
        ...(isPeriodic(task.spec.source.structure) ? { frozenAtomIds: effectiveSharedFreezes(task.spec.source.constraints).frozenAtomIds } : {})});remainingCandidates=result.acceptedIndices.map(index=>candidates[index].id);}
      finally{this.deletingTasks.delete(task.id);}
      this.assertDiscardConformer(plan);
    }
    const sessions=[...new Set(task.runs.flatMap(run=>run.results.filter(result=>result.diagnosticDirectory&&(plan.scope==='task'||plan.scope==='sampling'||Boolean(result.frameId&&removed.has(result.frameId))||plan.stageIds.includes(result.stageId))).flatMap(result=>result.sessionId?[result.sessionId]:[])))];
    const artifacts=task.runs.flatMap(run=>{const pending=this.electronicPending.get(run.id);return pending&&plan.scope==='task'?[pending.receipt.artifactId]:[];});
    let committed=false,released=false;
    const assertCurrent=()=>{if(!committed)this.assertDiscardConformer(plan);};
    return{assertCurrent,commit:()=>{
      if(committed)return;this.assertDiscardConformer(plan);
      if(plan.scope==='task'){for(const run of task.runs){this.plans.delete(run.id);this.electronicPending.delete(run.id);this.finishWaiters(run.id);}this.tasks.delete(task.id);}
      else if(plan.scope==='sampling')this.clearWorkflowResults(task,undefined,false);
      else if(plan.scope==='stage'){const indices=task.runs.flatMap(run=>run.stages.filter(stage=>plan.stageIds.includes(stage.id)).map(stage=>stage.index));const first=this.stageConfigs(task).findIndex(config=>plan.stageIds.includes(config.id));this.clearWorkflowResults(task,indices.length?Math.min(...indices):first,false);}
      else{
        const state=task.mixedSampling!;state.initialGuesses=state.initialGuesses.filter(initial=>!plan.initialIds.includes(initial.id));state.batches=(state.batches??[]).filter(batch=>!plan.initialIds.includes(batch.initialGuessId));
        if(plan.initialIds.includes(state.selectedInitialGuessId)){state.selectedInitialGuessId=state.initialGuesses[0].id;state.electronicConfirmation=undefined;}task.spec.source=state.initialGuesses[0].source;
        if(!state.batches.some(batch=>batch.id===state.currentBatchId))state.currentBatchId=state.batches.at(-1)?.id;
        for(const run of task.runs){run.frames=run.frames.filter(frame=>!removed.has(frame.id));run.results=run.results.filter(result=>!result.frameId||!removed.has(result.frameId));
          if(run.sampling)run.sampling.candidateFrameIds=run.sampling.candidateFrameIds.filter(id=>!removed.has(id));
          for(const stage of run.stages){
            const discarded=new Set((stage.inputs??[]).filter(input=>input.source.ref.frameId&&removed.has(input.source.ref.frameId)).map(input=>input.candidateId));
            for(const [candidateId,frameId] of Object.entries(stage.resumeFrameIds??{}))if(removed.has(frameId))discarded.add(candidateId);
            stage.inputs=stage.inputs?.filter(input=>!discarded.has(input.candidateId));stage.inputCandidateIds=stage.inputCandidateIds.filter(id=>!discarded.has(id));
            stage.results=stage.results.filter(result=>!discarded.has(result.candidateId)&&(!result.frameId||!removed.has(result.frameId)));
            if(discarded.size){for(const id of discarded)if(stage.resumeFrameIds)delete stage.resumeFrameIds[id];stage.clustering=undefined;stage.promotedCandidateIds=[];stage.status='stopped';}
          }
        }
        task.runs=task.runs.filter(run=>!run.mixedSampling||!plan.initialIds.includes(run.mixedSampling.initialGuessId));
        const workflow=task.conformerWorkflow!;workflow.revision++;workflow.candidateSet={id:workflow.candidateSet?.id??`${task.id}-candidates`,revision:workflow.revision,frameIds:remainingCandidates,valid:remainingCandidates.length>0};
        for(const stage of [...workflow.stages,...workflow.history??[]]){stage.resultFrameIds=stage.resultFrameIds?.filter(id=>!removed.has(id));stage.representativeFrameIds=stage.representativeFrameIds.filter(id=>!removed.has(id));stage.promotedFrameIds=[];stage.valid=false;stage.completed=false;}
        task.usage.retainedFrames=task.guessFrames.length+task.runs.reduce((sum,run)=>sum+run.frames.length,0);task.usage.retainedCoordinates=[...task.guessFrames,...task.runs.flatMap(run=>run.frames)].reduce((sum,frame)=>sum+frame.source.structure.atoms.length,0);
      }
      committed=true;this.publish();
    },release:async()=>{if(!committed)throw new Error('丢弃尚未提交，不能释放有效来源。');if(released)return;
      for(const artifact of artifacts)if(!this.deps.bridge?.releaseXtbElectronicArtifacts||!(await this.deps.bridge.releaseXtbElectronicArtifacts(artifact)).released)throw new Error('构象内容已丢弃，电子来源缓存仍待收尾。');
      this.releaseOptimizationCaches(sessions);await this.settleCacheReleases();released=true;
    }};
  }
  async discardConformer(plan:AdvancedDiscardConformerPlan):Promise<void>{const transaction=await this.prepareDiscardConformer(plan);transaction.commit();await transaction.release();}
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private now() { return this.deps.now?.() ?? Date.now(); }
  private id(kind: 'task' | 'run' | 'session') {
    const id = this.deps.createId?.(kind) ?? `${kind}-${crypto.randomUUID()}`;
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw new Error('高级任务身份无效。');
    return id;
  }
  private publish() {
    if (this.progressTimer) { clearTimeout(this.progressTimer); this.progressTimer = undefined; }
    const job = this.activeJobs.values().next().value as NativeJob | undefined;
    const activeNative = job ? { taskId: job.task.id, runId: job.run.id,
      sessionId: job.sessionId, stageId: job.stage.id, candidateId: job.input.candidateId } : this.activeRoute?.info ?? null;
    // Retained frames are immutable. Reuse their frozen buffers between UI
    // snapshots instead of recopying the whole growing native trajectory on
    // every progress event; mutable lifecycle/result metadata stays detached.
    const tasks=[...this.tasks.values()].map(task=>this.snapshot(task));
    this.state = frozen({ tasks, activeNative, queue: structuredClone(this.queue),
      ignoredEvents: this.state.ignoredEvents, disposed: this.disposed });
    for (const listener of this.listeners) listener();
  }
  private task(taskId: string) { const task = this.tasks.get(taskId); if (!task) throw new Error('高级任务不存在。'); return task; }
  private nextSession() { const id = this.id('session'); if (this.issuedSessions.has(id)) throw new Error('原生会话身份不得复用。'); this.issuedSessions.add(id); return id; }
  private run(task: AdvancedTaskRecord, runId: string) { const run = task.runs.find(r => r.id === runId); if (!run) throw new Error('高级运行不存在。'); return run; }
  private explicit(_task: AdvancedTaskRecord) {
    // A captured task owns its immutable source independently of any current
    // document/activation. Only createTask captures a new source and invokes
    // the Shell's source guard; start/resume/retry act on the retained task.
    if (this.disposed) throw new Error('高级任务控制器已关闭。');
    if (this.deletingTasks.has(_task.id)) throw new Error('高级任务正在删除。');
  }
  private busy(task: AdvancedTaskRecord) { return this.batchReloads.has(task.id) || task.runs.some(r => !terminalStatuses.has(r.status)); }
  private budget(input: Partial<AdvancedRunBudget> | undefined): AdvancedRunBudget {
    const budget = { ...DEFAULT_ADVANCED_RUN_BUDGET, ...input };
    if (![budget.maxCandidates, budget.maxStages, budget.maxNativeJobs, budget.maxRetainedFrames, budget.maxRetainedCoordinates, budget.maxProcessStages, budget.maxBiasHistoryEntries]
        .every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('高级任务容量必须为有效正整数。');
    return budget;
  }
  /** Capacity follows the accepted workload, including preserved earlier runs.
   * This is an admission estimate, not allocation or a claim of an RSS hard limit. */
  private workflowCapacity(spec: AdvancedTaskSpec, budget: AdvancedRunBudget, usage?: AdvancedTaskRecord['usage'],
    request: { candidates?: number; samplingRecords?: number; stageIndex?: number; endStageIndex?: number } = {}): AdvancedRunBudget {
    if (!['sampling', 'conformer-search'].includes(spec.kind)) return budget;
    const schedule = spec.kind === 'sampling' ? conformerSamplingSchedule(spec.sampling) : null;
    const mixedCards = spec.kind === 'sampling' ? spec.mixedSampling?.cards : undefined;
    const checkedSchedule = (options: AdvancedSamplingTaskOptions) => {
      const value = conformerSamplingSchedule(options); if (!value) throw new Error('采样卡时间须对应完整积分步。'); return value;
    };
    const mixedSchedules = mixedCards?.filter(card => card.kind === 'sampling').map(card => ({ options: card.sampling, schedule: checkedSchedule(card.sampling) }));
    const mixedTarget = mixedCards?.reduce((sum, card) => sum + (card.kind === 'sampling' ? checkedSchedule(card.sampling).candidateCount
      : card.search.quantity.mode === 'total-effective' ? card.search.quantity.targetCount : card.search.torsions.reduce((count, row) => count * (row.pointCount ?? card.search.quantity.pointsPerTorsion), 1)), 0);
    const target = (mixedTarget === 0 ? 1 : mixedTarget) ?? (spec.kind === 'conformer-search' ? spec.search.quantity.mode === 'total-effective' ? spec.search.quantity.targetCount
      : spec.search.torsions.reduce((count, item) => count * (item.pointCount ?? spec.search.quantity.pointsPerTorsion), 1) : schedule?.candidateCount);
    const retainedCandidates=usage?[...this.tasks.values()].find(task=>task.usage===usage)?.conformerWorkflow?.candidateSet?.frameIds.length??0:0;
    const candidates = request.candidates ?? (target===undefined?undefined:target+retainedCandidates);
    if (!Number.isSafeInteger(candidates) || candidates! < 1) throw new Error('本次候选数量必须是可精确表示的正整数。');
    const stages = spec.kind === 'conformer-search' ? spec.search.stages : spec.kind === 'sampling' ? spec.optimizationStages : [];
    let count = candidates!, jobs = request.stageIndex === undefined && spec.kind === 'sampling' ? mixedSchedules?.length ?? 1 : 0, stageFrames = 0;
    for (let index = request.stageIndex ?? 0; index < stages.length && index <= (request.endStageIndex ?? stages.length); index++) {
      jobs += count; stageFrames += count * 2; count = Math.min(count, stages[index+1]?.inputClusterCount??stages[index].advanceCount??count);
    }
    const mixedRecords = mixedCards?.reduce((sum, card) => sum + (card.kind === 'sampling' ? checkedSchedule(card.sampling).recordCount
      : card.search.quantity.mode === 'total-effective' ? card.search.quantity.targetCount : card.search.torsions.reduce((count, row) => count * (row.pointCount ?? card.search.quantity.pointsPerTorsion), 1)), 0);
    const records = request.samplingRecords ?? (request.stageIndex === undefined ? mixedRecords ?? schedule?.recordCount ?? candidates! : 0);
    const sampling = spec.kind === 'sampling' && request.stageIndex === undefined ? spec.sampling : undefined;
    const biasFor = (options: AdvancedSamplingTaskOptions, steps: number) => options.operation === 'metadynamics' ? Math.floor(steps * (options.dtFs ?? .5) / (options.metadynamics?.depositEveryFs ?? 100)) + 1 : 0;
    const biasCount = mixedSchedules && request.stageIndex === undefined ? mixedSchedules.reduce((sum, card) => sum + biasFor(card.options, card.schedule.totalSteps), 0)
      : sampling && schedule ? biasFor(sampling, schedule.totalSteps) : 0;
    const biasCoordinates = mixedSchedules && request.stageIndex === undefined ? mixedSchedules.reduce((sum, card) => sum + biasFor(card.options, card.schedule.totalSteps)
      * (card.options.operation === 'metadynamics' ? card.options.metadynamics?.atomIds?.length ?? spec.source.structure.atoms.length : 0), 0)
      : biasCount * (sampling?.operation === 'metadynamics' ? sampling.metadynamics?.atomIds?.length ?? spec.source.structure.atoms.length : 0);
    const annealing = sampling?.operation === 'anneal' ? sampling.annealing : undefined;
    const legacyAnnealing = annealing && [annealing.heatingFs, annealing.highHoldFs, annealing.coolingFs, annealing.lowHoldFs].some(value => value !== undefined);
    const processStages = sampling?.operation === 'anneal' ? (annealing?.cycles ?? 5) * (legacyAnnealing ? 4 : 3) : sampling ? 1 : 0;
    const frames = (usage?.retainedFrames ?? 0) + records + stageFrames;
    const coordinates = (usage?.retainedCoordinates ?? 0) + (records + stageFrames) * spec.source.structure.atoms.length + biasCoordinates;
    if (![coordinates, frames, jobs].every(Number.isSafeInteger)) throw new Error('任务规模超过可精确表示的整数范围。');
    return { ...budget, maxCandidates: Math.max(budget.maxCandidates, candidates!), maxNativeJobs: Math.max(budget.maxNativeJobs, (usage?.nativeJobs ?? 0) + jobs),
      maxRetainedFrames: Math.max(budget.maxRetainedFrames, frames), maxRetainedCoordinates: Math.max(budget.maxRetainedCoordinates, coordinates),
      maxProcessStages: Math.max(budget.maxProcessStages, (usage?.processStages ?? 0) + processStages),
      maxBiasHistoryEntries: Math.max(budget.maxBiasHistoryEntries, (usage?.biasHistoryEntries ?? 0) + biasCount) };
  }
  private validateOptions(options: AdvancedXtbOptions, conformer = false, singlepoint = false) {
    const validSteps = options.optimizationStepPolicy === 'native-default'
      ? conformer && options.maxSteps === undefined
      : options.optimizationStepPolicy === undefined && (singlepoint&&options.maxSteps===undefined||Number.isSafeInteger(options.maxSteps)&&options.maxSteps!>=1);
    if (!['gfn0', 'gfn1', 'gfn2', 'gfnff','gxtb'].includes(options.method) || !Number.isSafeInteger(options.threads) || options.threads < 1
      || !validSteps || !options.solvent
      || typeof options.internalConstraintsConfirmed !== 'boolean') throw new Error('高级xTB方法、核数、步数或约束确认无效。');
    if (options.solvation && (!['alpb', 'gbsa'].includes(options.solvation.model) || !options.solvation.solvent
      || ['gfn0','gxtb'].includes(options.method) || options.method === 'gfnff' && options.solvation.model !== 'alpb')) throw new Error('所选xTB方法没有该隐式溶剂模型，未更换方法或回退气相。');
    if (options.solvation && !['none', 'gas', '', options.solvation.solvent, `${options.solvation.model}:${options.solvation.solvent}`].includes(options.solvent)) throw new Error('溶剂名称与显式模型配置冲突。');
  }
  private validateMethod(method: AdvancedOptimizationMethod, conformer = false, structure?: Structure) {
    const periodic = isPeriodic(structure);
    if (method.backend === 'net') {
      const { method: selected, device, threads, maxSteps, internalConstraintsConfirmed, netSolvation } = method.options;
      if (!conformer || !isPesNetMethod(selected) || !netMethodOffered(selected) || !['cpu', 'gpu'].includes(device)
        || !Number.isSafeInteger(threads) || threads < 1 || !Number.isSafeInteger(maxSteps) || maxSteps < 1
        || (internalConstraintsConfirmed !== undefined && typeof internalConstraintsConfirmed !== 'boolean')
        || !method.optimizer || !validConformerOptimizer(method.optimizer)
        || !conformerOptimizerAvailable(selected, periodic, method.optimizer.algorithm)) throw new Error('构象 NET 方法、设备或优化设置无效。');
      if (netSolvation && !netMethodSupportsSolvation(selected, periodic)) throw new Error('当前构象优化方法或周期条件不支持该NET溶剂。');
      appliedNetSolvation(netSolvation);
      return;
    }
    if (method.backend !== 'xtb') throw new Error('此优化方法已停用；可查看已有结果或另选计算级别。');
    if (periodic && !structure?.cell?.pbc.every(Boolean)) throw new Error('固定晶胞 xTB 构象优化需要 XYZ 周期，请改用周期 NET。');
    if (method.optimizer && (!conformer || !validConformerOptimizer(method.optimizer)
      || !conformerOptimizerAvailable(method.options.method, periodic, method.optimizer.algorithm)
      || periodic && method.options.solvation || method.options.optimizationStepPolicy
      || method.options.solvation && method.options.solvation.model !== 'alpb')) throw new Error('构象共用优化设置无效。');
    this.validateOptions(method.options, conformer);
  }
  createTask(spec: AdvancedTaskSpec): string {
    if(spec.kind==='sampling')spec={...spec,optimizationStages:normalizeConformerStageConfigs(spec.optimizationStages.map(stage=>
      ({...stage,method:normalizeConformerOptimizationMethod(stage.method,undefined,isPeriodic(spec.source.structure),spec.source.structure,effectiveSharedFreezes(spec.source.constraints).frozenAtomIds)})))};
    else if(spec.kind==='conformer-search')spec={...spec,search:{...spec.search,stages:normalizeConformerStageConfigs(spec.search.stages.map(stage=>
      ({...stage,method:normalizeConformerOptimizationMethod(stage.method,undefined,isPeriodic(spec.source.structure),spec.source.structure,effectiveSharedFreezes(spec.source.constraints).frozenAtomIds)})))}};
    if (this.disposed) throw new Error('高级任务控制器已关闭。');
    this.deps.currentSourceGuard?.(spec.source);
    const isSinglepoint = spec.kind === 'singlepoint';
    const periodic = (spec.kind === 'sampling' || isSinglepoint) && isPeriodic(spec.source.structure);
    if (periodic) assertFixedCellConformerSource(spec.source);
    else assertAdvancedIsolated(spec.source);
    const normalizedConstraints = isSinglepoint ? structuredClone(spec.source.constraints) : { ...structuredClone(spec.source.constraints), coordinates: spec.source.constraints.coordinates.map(row => ({
      ...structuredClone(row), ...(spec.source.constraints.enabled===false?{}:{value: row.value ?? builderCoordinateValue(spec.source.structure, row.type, row.atomIds, conformerCoordinateImages(spec.source.structure, row))}),
    })) };
    if (spec.kind !== 'singlepoint' && effectiveSharedFreezes(normalizedConstraints).coordinates.some(row => row.action !== 'freeze')) throw new Error('高级优化不能将扫描定义当成冻结。');
    if (!isSinglepoint && !periodic && effectiveSharedFreezes(normalizedConstraints).coordinates.some(row => row.images?.some(image => image.some(Boolean)))) throw new Error('孤立高级任务不能解释带非零晶胞图像的冻结坐标。');
    const source = captureAdvancedFrame(spec.source.structure, spec.source.ref, spec.source.stamp, spec.source.label, normalizedConstraints, spec.source.electronicStateConfirmed);
    const budget = this.workflowCapacity(spec, this.budget(spec.kind === 'path' ? { maxCandidates: 128, ...spec.budget } : spec.budget)), id = this.id('task');
    if (this.tasks.has(id)) throw new Error('高级任务身份重复。');
    if (spec.kind === 'singlepoint') {
      if (spec.backend === 'net') {
        if (!isPesNetMethod(spec.options.method) || !netMethodMatchesScope(spec.options.method, periodic)
            || !['cpu', 'gpu'].includes(spec.options.device)) throw new Error('所选 NET 或设备不适用于当前结构。');
      } else {
        if (periodic && !source.structure.cell?.pbc.every(Boolean)) throw new Error('固定晶胞 xTB 单点需要 XYZ 周期，请改用周期 NET。');
        this.validateOptions(spec.options, false, true);
        if (!['gfn2', 'gxtb'].includes(spec.options.method) || periodic && (spec.options.method !== 'gfn2' || spec.options.solvation))
          throw new Error('固定晶胞使用气相 GFN2-xTB，孤立体系支持 GFN2-xTB 与 g-xTB。');
      }
    }
    else if (spec.kind === 'optimization') this.validateMethod(spec.method);
    else if (spec.kind === 'path') {
      this.validateRouteOptions(spec.path);
      if (spec.path.operation === 'scan') budget.maxCandidates=Math.max(budget.maxCandidates,pathScanPointCount(spec.path.scan));
      if (spec.path.operation === 'ci-neb-ts') {
        if (!spec.productSource) throw new Error('双端路径需要完整产品端来源快照。');
        this.deps.currentSourceGuard?.(spec.productSource); assertAdvancedIsolated(spec.productSource);
        if (graphFingerprint(spec.productSource.structure) !== graphFingerprint(spec.path.neb.product)
          || coordinatesFingerprint(spec.productSource.structure) !== coordinatesFingerprint(spec.path.neb.product)) throw new Error('路径产品端结构与所捕获来源不一致。');
      }
    } else if (spec.kind === 'conformer-search' || spec.kind === 'sampling' || spec.kind === 'docking') {
      const stages = spec.kind === 'conformer-search' ? spec.search.stages : spec.optimizationStages;
      if (spec.kind === 'docking') {
        if (spec.fragments && spec.partnerSource) throw new Error('同帧A/B与旧双来源模式不能混用。');
        if (!spec.fragments) { if (!spec.partnerSource) throw new Error('请定义同帧A/B片段。'); this.deps.currentSourceGuard?.(spec.partnerSource); assertAdvancedIsolated(spec.partnerSource); }
        const settings = dockingSettings(spec.docking);
        const pair = spec.fragments ? prepareSameFrameDocking(source, spec.fragments).sources : [source, spec.partnerSource!];
        for (const input of pair) {
          if (input.structure.charge !== 0 || input.structure.multiplicity !== 1) throw new Error('首批aISS需要两个显式中性闭壳层完整来源，未改变电荷或自旋。');
          if (input.constraints.frozenAtomIds.length || input.constraints.coordinates.length || input.structure.modelLayers?.some(layer => layer.frozen)) throw new Error('aISS尚无来源冻结适配，不能静默丢弃XYZ、B/A/D或冻结层。');
        }
        if (pair.reduce((n, s) => n + s.structure.atoms.length, 0) > 500 || settings.refinement.candidateCount > budget.maxCandidates) throw new Error('aISS合并原子或候选数超过本任务有界预算。');
      }
      if (spec.kind === 'sampling' && !spec.mixedSampling) {
        this.validateRouteOptions(spec.sampling);
        conformerSamplingBudgetPlan(spec.sampling,source.structure.atoms.length,budget);
        this.validateSamplingRoute(spec.sampling, source);
      }
      if (stages.length > budget.maxStages) throw new Error('构象优化级数超出本任务预算。');
      const ids = new Set<string>();
      for (const [index,stage] of stages.entries()) {
        this.validateMethod(stage.method, spec.kind !== 'docking', source.structure);
        const count=spec.kind==='docking'?stage.advanceCount:index?stage.inputClusterCount:1;
        if (!stage.id || ids.has(stage.id) || !Number.isSafeInteger(count) || count! < 1) throw new Error('构象级次身份或输入簇数无效。');
        if(!Number.isSafeInteger(stage.inputStride??1)||(stage.inputStride??1)<1)throw Error('抽帧间隔须为正整数。');
        if(stage.clustering?.rmsdMatching!==undefined&&!['fixed','symmetry'].includes(stage.clustering.rmsdMatching))throw Error('RMSD匹配方式无效。');
        ids.add(stage.id);
      }
    } else throw new Error('未知高级任务类型。');
    const storedSpec: AdvancedTaskSpec = spec.kind === 'docking' ? { ...structuredClone(spec), source,
      partnerSource: spec.partnerSource ? captureAdvancedFrame(spec.partnerSource.structure, spec.partnerSource.ref, spec.partnerSource.stamp, spec.partnerSource.label, spec.partnerSource.constraints, spec.partnerSource.electronicStateConfirmed) : undefined,
      docking: { ...dockingSettings(spec.docking), threads: spec.docking.threads } } : spec.kind === 'sampling'
      ? { ...structuredClone(spec), source, sampling: withoutDeadline(structuredClone(spec.sampling)) }
      : { ...structuredClone(spec), source };
    if (spec.kind === 'sampling' && spec.mixedSampling) this.validateMixedDefinition({ spec: storedSpec }, spec.mixedSampling);
    this.tasks.set(id, { id, createdAt: this.now(), spec: storedSpec, budget,
      guessFrames: [], runs: [], ...(['sampling','docking','conformer-search'].includes(spec.kind) ? { conformerWorkflow: { revision: 0, stages: [],...(spec.kind!=='docking'?{inputSemantics:2 as const}:{}) } } : {}),
      usage: { elapsedMs: 0, nativeJobs: 0, retainedFrames: 0, retainedCoordinates: 0, processStages: 0, biasHistoryEntries: 0 } });
    if (spec.kind === 'sampling' && spec.mixedSampling) {
      const task = this.task(id), initialId = `${id}-initial-1`;
      task.mixedSampling = { initialGuesses: [{ id: initialId, label: 'initial', source,
        atomMapping: source.structure.atoms.map(atom => ({ sourceAtomId: atom.id!, taskAtomId: atom.id! })) }],
      selectedInitialGuessId: initialId, draft: structuredClone(spec.mixedSampling),batches:[],
      ...(source.electronicStateConfirmed ? { electronicConfirmation: advancedElectronicSourceConfirmationKey(source, {
        charge: source.structure.charge!, multiplicity: source.structure.multiplicity!,
      }) } : {}) };
    }
    this.publish(); return id;
  }
  generateGuesses(taskId: string): void {
    const task = this.task(taskId); this.explicit(task);
    if (task.spec.kind !== 'conformer-search' || this.busy(task) || task.guesses) throw new Error('仅空闲且尚无初猜的构象任务可生成；新配置请创建新任务。');
    if (typeof Worker !== 'undefined') { this.enqueue(task, 'start', { stageIndex: 0, intent: 'sampling' }); return; }
    const { spec } = task, snapshot = createConformerSnapshot(spec.source.structure, spec.source.ref, spec.source.constraints);
    const guesses = generateConformerGuesses(snapshot, spec.search.torsions, spec.search.quantity, {
      limits: { ...spec.search.samplingLimits, maxCandidates: Math.min(task.budget.maxCandidates, spec.search.samplingLimits?.maxCandidates ?? task.budget.maxCandidates) },
      clashPolicy: spec.search.clashPolicy,
    });
    if (task.usage.retainedFrames + guesses.guesses.length > task.budget.maxRetainedFrames
      || task.usage.retainedCoordinates + guesses.guesses.length * spec.source.structure.atoms.length > task.budget.maxRetainedCoordinates) throw new Error('初猜集合超过本任务完整帧保留预算，未发布部分集合。');
    const frames = guesses.guesses.map(guess => this.makeFrame(task, undefined, 'guesses', guess.id, guess.structure, 'guess', spec.source));
    task.guesses = guesses; task.guessFrames.push(...frames); this.setCandidateSet(task, frames); this.publish();
  }
  private preflight(task: AdvancedTaskRecord, methodsOverride?: AdvancedOptimizationMethod[], skipRoute = false, currentSource = task.spec.source) {
    if (task.spec.kind === 'singlepoint' && task.spec.backend === 'net') {
      if (!this.deps.netSinglepointBridge) throw new Error('当前没有受管 NET 单点执行入口。');
      return;
    }
    if (task.spec.kind === 'path') { if (!this.deps.pathBridge) throw new Error('当前没有受管路径执行入口。'); return; }
    if (!skipRoute && task.spec.kind === 'sampling' && !this.deps.samplingBridge
      && (!task.mixedSampling || task.mixedSampling.draft.cards.some(card => card.kind === 'sampling'))) throw new Error('当前没有受管构象采样入口。');
    if (!skipRoute && task.spec.kind === 'docking' && !this.deps.aissBridge) throw new Error('当前没有受管aISS对接入口。');
    const methods = methodsOverride ?? (task.spec.kind === 'singlepoint' ? [{ backend: 'xtb' as const, options: task.spec.options }]
      : task.spec.kind === 'optimization' ? [task.spec.method] : task.spec.kind === 'sampling' || task.spec.kind === 'docking' ? task.spec.optimizationStages.map(s => s.method) : task.spec.search.stages.map(s => s.method));
    for (const method of methods) {
      if (method.backend === 'forcefield') throw new Error('此优化方法已停用；可查看已有结果或另选计算级别。');
      if (method.backend === 'xtb' && !method.options.solvation && !['none', 'gas', ''].includes(method.options.solvent)) throw new Error('请显式提供含模型与规范名称的溶剂配置，未猜测溶剂。');
      if (method.optimizer && ['native-rf','sella-ric','sella-xyz'].includes(method.optimizer.algorithm))
        throw new Error('此历史优化级可查看。新计算请选择当前可用的优化器。');
      if (method.optimizer && (task.spec.kind !== 'sampling' && task.spec.kind !== 'conformer-search' || !this.deps.conformerBatchBridge))
        throw new Error('当前没有受管构象共用优化入口。');
      if (!method.optimizer && !this.deps.bridge) throw new Error('当前没有随包xTB执行入口。');
      const constraints = task.spec.kind === 'docking' && task.spec.fragments ? [] : effectiveSharedFreezes(currentSource.constraints).coordinates;
      if (task.spec.kind !== 'singlepoint' && constraints.length && !method.options.internalConstraintsConfirmed) throw new Error('请明确确认本次 B/A/D 冻结。');
    }
    if (task.spec.kind === 'singlepoint' && !isPeriodic(task.spec.source.structure) && (!this.deps.bridge?.readXtbElectronicArtifacts
      || !this.deps.bridge.releaseXtbElectronicArtifacts || !this.deps.onElectronicResult)) throw new Error('xTB 单点尚缺受管电子来源交接入口。');
  }
  private conformerTask(taskId: string) {
    const task = this.task(taskId); this.explicit(task);
    if (!task.conformerWorkflow) throw new Error('此任务不是构象采样/优化工作流。');
    if (this.busy(task)) throw new Error('构象任务正在运行，不能改变或并发提交同一任务。');
    return task;
  }
  private stageConfigKey(config: AdvancedOptimizationStageConfig): string {
    const method = this.calculationMethodIdentity(config.method);
    return JSON.stringify({ method, clustering: { rmsdThresholdAngstrom: config.clustering?.rmsdThresholdAngstrom ?? DEFAULT_CONFORMER_CLUSTERING_POLICY.rmsdThresholdAngstrom,
      maxDeltaEnergyHartree: config.clustering && 'maxDeltaEnergyHartree' in config.clustering ? config.clustering.maxDeltaEnergyHartree : DEFAULT_CONFORMER_CLUSTERING_POLICY.maxDeltaEnergyHartree,
      ...(config.clustering?.rmsdMatching==='symmetry'?{rmsdMatching:'symmetry'}:{}),...(config.clustering?.eliminateEquivalent!==undefined?{eliminateEquivalent:config.clustering.eliminateEquivalent}:{}) },...(config.advanceCount!==undefined?{advanceCount:config.advanceCount}:{}),...(config.inputClusterCount!==undefined?{inputClusterCount:config.inputClusterCount}:{}),...((config.inputStride??1)!==1?{inputStride:config.inputStride}:{}) });
  }
  private calculationMethodIdentity(method:AdvancedOptimizationMethod) {
    return method.backend==='xtb'?{backend:'xtb',method:method.options.method,solvent:method.options.solvent,solvation:method.options.solvation,internalConstraintsConfirmed:method.options.internalConstraintsConfirmed,
      ...(method.optimizer?{optimizer:method.optimizer,maxSteps:method.options.maxSteps,maxSccIterations:method.options.maxSccIterations??250}:{})}
      : method.backend === 'net' ? { backend: method.backend, method: method.options.method, device: method.options.device,
        ...(method.options.dispersion && { dispersion: method.options.dispersion }),
        ...(method.options.netSolvation && { netSolvation: checkedNetSolvation(method.options.netSolvation) }),
        maxSteps: method.options.maxSteps, internalConstraintsConfirmed: method.options.internalConstraintsConfirmed, optimizer: method.optimizer }
      : {backend:'forcefield',forcefield:method.forcefield,solvent:method.solvent};
  }
  private calculationMethodKey(method:AdvancedOptimizationMethod):string {
    return JSON.stringify(this.calculationMethodIdentity(method));
  }
  private comparableStageKey(task: AdvancedTaskRecord, config: AdvancedOptimizationStageConfig, index: number): string {
    const receivingStage = task.conformerWorkflow?.inputSemantics === 2;
    // Exact persisted keys identify their original run. Comparisons use the
    // settings the current workflow would consume, including legacy defaults.
    return this.stageConfigKey({
      ...config,
      clustering: { ...config.clustering, eliminateEquivalent: config.clustering?.eliminateEquivalent ?? false },
      ...(receivingStage ? { advanceCount: undefined } : {}),
      ...(receivingStage && index > 0 ? { inputStride: undefined } : {}),
    });
  }
  private sameInput(a:CandidateInput,b:CandidateInput):boolean {
    return a.candidateId===b.candidateId&&a.source.ref.frameId===b.source.ref.frameId&&coordinatesFingerprint(a.source.structure)===coordinatesFingerprint(b.source.structure)
      &&graphFingerprint(a.source.structure)===graphFingerprint(b.source.structure)&&same(a.source.constraints,b.source.constraints)
      &&a.preparationError===b.preparationError;
  }
  previewStageConfiguration(taskId:string,configs:AdvancedOptimizationStageConfig[]) {
    const task=this.task(taskId),old=this.stageConfigs(task);
    let boundary=Math.min(configs.length,old.length);
    for(const [index,config]of configs.entries()){
      const previous=old[index];if(!previous)continue;
      if(config.id!==previous.id||this.calculationMethodKey(config.method)!==this.calculationMethodKey(previous.method))boundary=Math.min(boundary,index);
      else if(this.comparableStageKey(task,config,index)!==this.comparableStageKey(task,previous,index)){
        // Retained calculations at this level can be reorganized/reselected.
        // Changing their resulting collection invalidates downstream results.
        boundary=Math.min(boundary,index+1);
      }
    }
    const affectedStageIds=old.slice(boundary).map(config=>config.id);
    const stages=new Set(task.runs.flatMap(run=>run.stages.filter(stage=>stage.index>=boundary).map(stage=>stage.id)));
    const affectedFrameCount=task.runs.reduce((sum,run)=>sum+run.frames.filter(frame=>stages.has(frame.stageId)).length,0);
    return{requiresConfirmation:affectedFrameCount>0,affectedStageIds,affectedFrameCount};
  }
  private captureResources(run: AdvancedTaskRun, stageId: string, candidateId: string) {
    const configured = this.deps.resolveResources?.(); if (!configured) return;
    if (!Number.isSafeInteger(configured.effective.threads) || configured.effective.threads < 1
      || !Number.isSafeInteger(configured.effective.memoryBudgetBytes) || configured.effective.memoryBudgetBytes < 1) throw new Error('全局计算资源快照无效。');
    const record = { stageId, candidateId, configured: structuredClone(configured),
      requested: { threads: configured.effective.threads, memoryBudgetBytes: configured.effective.memoryBudgetBytes } } as NonNullable<AdvancedTaskRun['resourceRequests']>[number];
    (run.resourceRequests ??= []).push(record); return record;
  }
  confirmMixedElectronicState(taskId: string, source: AdvancedFrameSource, electronic: {charge:number;multiplicity:number}): void {
    const task=this.conformerTask(taskId), state=task.mixedSampling;
    const selected=state?.initialGuesses.find(row=>row.id===state.selectedInitialGuessId)?.source;
    if(!state || !selected || !sameAdvancedFrame(selected.ref, source.ref)
      || !same(selected.structure.atoms, source.structure.atoms) || baseElectronicStateError(selected.structure,electronic)
      || selected.structure.charge!==electronic.charge || selected.structure.multiplicity!==electronic.multiplicity) throw new Error('电子态确认与任务实际电荷/多重度不一致。');
    state.electronicConfirmation=advancedElectronicSourceConfirmationKey(selected,electronic);this.publish();
  }
  clearMixedElectronicConfirmation(taskId:string):void {
    const task=this.conformerTask(taskId);if(task.mixedSampling?.electronicConfirmation){task.mixedSampling.electronicConfirmation=undefined;this.publish();}
  }
  private setCandidateSet(task: AdvancedTaskRecord, frames: AdvancedResultFrame[], producerRunId?: string) {
    const workflow = task.conformerWorkflow!;
    workflow.candidateSet = { id: task.mixedSampling ? `${task.id}-candidates` : `${task.id}-candidates-${workflow.revision}`, revision: workflow.revision,
      frameIds: frames.map(frame => frame.id), producerRunId, valid: frames.length > 0 };
    for (const stage of workflow.stages) stage.valid = false;
  }
  /** Four stage controls; operational resources never become scientific keys. */
  configureStages(taskId: string, configs: AdvancedOptimizationStageConfig[]): void {
    const task = this.conformerTask(taskId);
    if(task.conformerWorkflow?.inputSemantics===2)configs=normalizeConformerStageConfigs(configs);
    if (configs.length > task.budget.maxStages || new Set(configs.map(config => config.id)).size !== configs.length) throw new Error('优化级数或级次身份无效。');
    const old = this.rawStageConfigs(task);
    const normalized = configs.map((config,index) => {
      const proposed=structuredClone(config.method), previous=old.find(stage=>stage.id===config.id)?.method;
      const fallback=previous&&(previous.backend!=='forcefield'&&previous.optimizer?.convergencePreset!==undefined?previous.optimizer:
        {algorithm:'lbfgs' as const,convergencePreset:LEGACY_CONFORMER_CONVERGENCE});
      const method = task.spec.kind === 'docking' ? proposed : normalizeConformerOptimizationMethod(proposed,fallback,isPeriodic(task.spec.source.structure),task.spec.source.structure,effectiveSharedFreezes(task.spec.source.constraints).frozenAtomIds);
      this.validateMethod(method, task.spec.kind !== 'docking', task.spec.source.structure);
      const count=task.conformerWorkflow?.inputSemantics===2?index?config.inputClusterCount:1:config.advanceCount;
      if (!config.id || !Number.isSafeInteger(count) || count! < 1) throw new Error('选取上一级簇数须为正整数。');
      if(!Number.isSafeInteger(config.inputStride??1)||(config.inputStride??1)<1)throw Error('抽帧间隔须为正整数。');
      const clustering = { ...DEFAULT_CONFORMER_CLUSTERING_POLICY, ...config.clustering };
      if (!Number.isFinite(clustering.rmsdThresholdAngstrom) || clustering.rmsdThresholdAngstrom < 0
        || clustering.rmsdMatching!==undefined&&!['fixed','symmetry'].includes(clustering.rmsdMatching)
        || clustering.maxDeltaEnergyHartree !== undefined && (!Number.isFinite(clustering.maxDeltaEnergyHartree) || clustering.maxDeltaEnergyHartree < 0)) throw new Error('归簇双阈值无效。');
      return { ...structuredClone(config), method, clustering };
    });
    const firstChanged = normalized.findIndex((config, index) => config.id !== old[index]?.id || this.comparableStageKey(task,config,index) !== this.comparableStageKey(task,old[index],index));
    const methodChanged=normalized.findIndex((config,index)=>!old[index]||config.id!==old[index].id||this.calculationMethodKey(config.method)!==this.calculationMethodKey(old[index].method));
    const clearFrom=methodChanged>=0?methodChanged:normalized.length<old.length?normalized.length:undefined;
    if(clearFrom!==undefined)this.clearWorkflowResults(task,clearFrom);
    const boundary = firstChanged < 0 ? Math.min(old.length, normalized.length) : firstChanged;
    if (boundary === old.length && boundary === normalized.length) {
      if (task.spec.kind === 'conformer-search') task.spec.search.stages = normalized;
      else if (task.spec.kind === 'sampling' || task.spec.kind === 'docking') task.spec.optimizationStages = normalized;
      this.publish(); return;
    }
    task.conformerWorkflow!.revision++;
    for (const stage of task.conformerWorkflow!.stages) if (normalized.findIndex(config => config.id === stage.stageId) >= boundary || !normalized.some(config => config.id === stage.stageId)) stage.valid = false;
    if (task.spec.kind === 'conformer-search') task.spec.search.stages = normalized;
    else if (task.spec.kind === 'sampling' || task.spec.kind === 'docking') task.spec.optimizationStages = normalized;
    this.publish();
  }
  private ensureSamplingBatches(task:AdvancedTaskRecord):AdvancedSamplingBatch[] {
    const state=task.mixedSampling!;if(state.batches)return state.batches;
    state.batches=[];state.batchSerial=0;
    // Older projects retain their scientific prefix but did not save a valid
    // torsion cursor. Import those records as immutable historical batches.
    for(const run of task.runs){const mixed=run.mixedSampling;if(!mixed)continue;
      const batch:AdvancedSamplingBatch={id:`${task.id}-batch-${++state.batchSerial}`,initialGuessId:mixed.initialGuessId,source:mixed.source,definition:structuredClone(mixed.definition),createdAt:run.createdAt,sealed:true,sealedReason:'legacy',cards:[],mergedFrameIds:mixed.cards.flatMap(card=>card.frameIds)};
      for(const configuration of mixed.definition.cards){const prior=mixed.cards.find(card=>card.id===configuration.id),card=makeSamplingCardState(configuration,mixed.definition,mixed.source);
        card.frameIds=run.frames.filter(frame=>frame.samplingOrigin?.cardId===card.id&&(frame.kind==='guess'||frame.kind==='sampled-candidate')).map(frame=>frame.id);
        card.mergedFrameIds=prior?.frameIds??[];card.generated=card.frameIds.length;card.accepted=card.mergedFrameIds.length;card.duplicates=card.generated-card.accepted;card.status=prior?.status??'stopped';
        if(configuration.kind==='sampling'){const frames=run.frames.filter(frame=>frame.samplingOrigin?.cardId===card.id&&frame.process?.kind==='sampling');card.completedTimeFs=Math.max(0,...frames.map(frame=>frame.process?.kind==='sampling'?frame.process.data.timeFs:0));}
        batch.cards.push(card);
      }
      mixed.batchId=batch.id;state.batches.push(batch);state.currentBatchId=batch.id;
    }
    return state.batches;
  }
  private selectedMixedSource(task:AdvancedTaskRecord,definition=task.mixedSampling!.draft,baseSource?:AdvancedFrameSource) {
    const state=task.mixedSampling!,selected=state.initialGuesses.find(initial=>initial.id===state.selectedInitialGuessId)!;
    let source=baseSource??selected.source;
    const electronic={charge:source.structure.charge!,multiplicity:source.structure.multiplicity!};
    if(!source.electronicStateConfirmed && state.electronicConfirmation && !physicalElectronicStateError(source.structure,electronic)
      && advancedElectronicConfirmationMatches(state.electronicConfirmation,source,electronic)) source=Object.freeze({...source,electronicStateConfirmed:true as const});
    // F/shared constraints belong to the document. Soft-core definitions never
    // overwrite them; a run resolves their union in its own snapshot.
    resolveConformerProtection(source,definition);
    return {initialId:selected.id,source};
  }
  private mixedDispersion(definition: AdvancedMixedSamplingDefinition, batch?: AdvancedSamplingBatch): AdvancedMixedSamplingDefinition {
    const settings = this.deps.projectNetDispersion?.();
    return { ...definition, cards: definition.cards.map(card => {
      if (card.kind !== 'sampling') return card;
      const prior = batch?.cards.find(row => row.id === card.id)?.configuration;
      const { dispersion: draftDispersion, ...sampling } = card.sampling;
      const dispersion = draftDispersion !== undefined ? dispersionForNewNetRun(sampling.method, draftDispersion)
        : prior?.kind === 'sampling' && prior.sampling.method === sampling.method
          ? prior.sampling.dispersion : dispersionForNewNetRun(sampling.method, settings);
      return { ...card, sampling: { ...sampling, ...(dispersion && { dispersion }) } };
    }) };
  }
  private newSamplingBatch(task:AdvancedTaskRecord):AdvancedSamplingBatch {
    const state=task.mixedSampling!,batches=this.ensureSamplingBatches(task),definition=this.mixedDispersion(sharedFreezeRunDefinition(state.draft)),selected=this.selectedMixedSource(task,definition);
    state.batchSerial=(state.batchSerial??batches.length)+1;
    const batch:AdvancedSamplingBatch={id:`${task.id}-batch-${state.batchSerial}`,initialGuessId:selected.initialId,source:selected.source,definition:structuredClone(definition),createdAt:this.now(),sealed:false,cards:[],mergedFrameIds:[]};
    batch.cards=batch.definition.cards.map(card=>makeSamplingCardState(card,batch.definition,batch.source));batches.push(batch);state.currentBatchId=batch.id;return batch;
  }
  private sealSamplingBatches(task:AdvancedTaskRecord,reason:'append'|'optimization') {
    if(!task.mixedSampling)return;for(const batch of this.ensureSamplingBatches(task))if(!batch.sealed){batch.sealed=true;batch.sealedReason=reason;}
  }
  previewMixedConfiguration(taskId:string,definition:AdvancedMixedSamplingDefinition) {
    const task=this.task(taskId);this.validateMixedDefinition(task,definition);const batches=task.mixedSampling?.batches??[],batch=batches.find(batch=>batch.id===task.mixedSampling?.currentBatchId);
    const source=task.mixedSampling?this.selectedMixedSource(task,definition).source:task.spec.source;
    definition=this.mixedDispersion(definition,batch);
    const affected=batch&&!batch.sealed?batch.cards.filter(card=>card.frameIds.length&&(!definition.cards.some(next=>next.id===card.id)||definition.cards.some(next=>next.id===card.id&&mixedCardScienceKey(next,definition,source)!==card.scienceKey))):[];
    const sealed=batch?.sealed??Boolean(!task.mixedSampling?.batches&&task.runs.some(run=>run.mixedSampling));
    const pendingCardIds=definition.cards.filter(configuration=>{const old=batch?.cards.find(card=>card.id===configuration.id);return!old||old.scienceKey!==mixedCardScienceKey(configuration,definition,source)||samplingCardNeedsWork({...old,configuration});}).map(card=>card.id);
    return {requiresConfirmation:affected.length>0,affectedCardIds:affected.map(card=>card.id),affectedFrameCount:affected.reduce((sum,card)=>sum+card.frameIds.length,0),sealed,pendingCardIds,canContinue:!sealed&&pendingCardIds.length>0};
  }
  continueSampling(taskId:string):string{return this.startSampling(taskId,'continue');}
  appendSampling(taskId:string):string{return this.startSampling(taskId,'append');}
  restartSampling(taskId:string):string{return this.startSampling(taskId,'replace');}
  reorganizeSampling(taskId:string):string {
    const task=this.conformerTask(taskId);this.preflight(task,[]);const state=task.mixedSampling;
    if(!state?.currentBatchId)throw Error('没有可整理的采样批。');
    return this.enqueue(task,'start',{stageIndex:0,intent:'sampling',batchId:state.currentBatchId,reorganizeOnly:true});
  }
  startSampling(taskId: string, mode: 'replace' | 'append'|'continue' = 'continue'): string {
    const task = this.conformerTask(taskId); this.preflight(task, []);
    if (task.mixedSampling) {
      const currentBatch=task.mixedSampling.batches?.find(batch=>batch.id===task.mixedSampling!.currentBatchId);
      const fresh=this.deps.resolveInitialSource?.(task.id,task.spec.source);if(fresh)this.updateInitialSource(task.id,fresh);
      const definition=sharedFreezeRunDefinition(task.mixedSampling.draft);
      this.validateMixedDefinition(task, definition, true);
      if (mode === 'replace') this.clearWorkflowResults(task);
      const batches=this.ensureSamplingBatches(task);
      if(mode==='append')this.sealSamplingBatches(task,'append');
      let batch=mode==='continue'?batches.find(batch=>batch.id===task.mixedSampling!.currentBatchId):undefined;
      // A next-run F/enable change creates a new owner instead of rewriting
      // the stopped batch and dropping its raw frames or completion ledger.
      if(batch&&!batch.sealed&&conformerProtectionKey(resolveConformerProtection(batch.source,batch.definition))!==conformerProtectionKey(resolveConformerProtection(this.selectedMixedSource(task,definition).source,definition))){
        this.sealSamplingBatches(task,'append');batch=undefined;
      }
      if(batch?.sealed)throw new Error('本批采样已封存；请追加新批次，不能继续或回改旧批。');
      if(!batch)batch=this.newSamplingBatch(task);
      else syncSamplingBatch(batch,this.mixedDispersion(definition,batch),this.selectedMixedSource(task,definition).source,batch.initialGuessId);
      return this.enqueue(task, 'start', { stageIndex: 0, intent: 'sampling', samplingMode: mode,batchId:batch.id });
    }
    if (mode === 'replace') this.clearWorkflowResults(task);
    return this.enqueue(task, 'start', { stageIndex: 0, intent: 'sampling' });
  }
  private validateMixedDefinition(task: Pick<AdvancedTaskRecord, 'spec'>, definition: AdvancedMixedSamplingDefinition, requireCards = false): void {
    if (!Array.isArray(definition.cards) || requireCards && !definition.cards.length || definition.cards.length > 64
      || definition.cards.some(card => !card.id) || new Set(definition.cards.map(card => card.id)).size !== definition.cards.length)
      throw new Error('请添加有效且身份唯一的采样卡，最多64张。');
    if (!Number.isFinite(definition.dedupRmsdAngstrom ?? .01) || (definition.dedupRmsdAngstrom ?? .01) < 0) throw new Error('采样去重阈值无效。');
    const ids = new Set(task.spec.source.structure.atoms.map(atom => atom.id));
    if(definition.protectionMode!==undefined&&definition.protectionMode!=='shared-freeze')throw Error('构象保护模式不受支持。');
    if(definition.protectionMode!=='shared-freeze'&&definition.coreProtectionEnabled!==undefined&&typeof definition.coreProtectionEnabled!=='boolean')throw Error('保护核心启用状态无效。');
    const active=definition.protectionMode!=='shared-freeze'&&definition.coreProtectionEnabled!==false;
    for (const id of active?[...(definition.protectedAtomIds ?? []), ...(definition.coreProtection?.atomIds ?? []), ...(definition.nativeProtection?.core?.atomIds ?? [])]:[]) if (!ids.has(id)) throw new Error('共享保护核心不匹配搜索原子身份。');
    if (active&&definition.protectedAtomIds && new Set(definition.protectedAtomIds).size !== definition.protectedAtomIds.length) throw new Error('共享保护核心存在重复原子。');
    if (active&&definition.protectedAtomIds !== undefined && [...(definition.coreProtection?.atomIds ?? []), ...(definition.nativeProtection?.core?.atomIds ?? [])]
      .some(id => !definition.protectedAtomIds!.includes(id))) throw new Error('共享保护核心与当前原子范围不一致，请更新保护设置。');
    if (isPeriodic(task.spec.source.structure) && (definition.sphere || definition.cards.some(card => card.kind !== 'sampling')
      || active && (definition.coreProtection || definition.nativeProtection || definition.protectedAtomIds?.length)))
      throw new Error('固定晶胞构象搜索使用普通 MD 与实际冻结定义。');
    for (const card of definition.cards) if (card.kind === 'sampling') {
      this.validateSamplingRoute(card.sampling, task.spec.source);
      this.validateRouteOptions(card.sampling);
      if(requireCards&&card.sampling.metadynamics?.atomIds?.some(id=>!ids.has(id)))throw Error('RMSD 偏置原子配置已失效，需重新指定；原草稿已保留。');
    }
    if(requireCards)for(const card of definition.cards)if(card.kind==='conformer-search'&&card.search.torsions.some(row=>[...row.torsion.atomIds,...row.torsion.movingAtomIds].some(id=>!ids.has(id))))throw Error('柔性键原子配置已失效，需重新指定；原草稿已保留。');
  }
  configureMixedSampling(taskId: string, definition: AdvancedMixedSamplingDefinition): void {
    const task = this.conformerTask(taskId);
    if (!task.mixedSampling) throw new Error('此任务不是混合采样搜索。');
    this.validateMixedDefinition(task, definition);
    if(same(task.mixedSampling.draft,definition))return;
    task.mixedSampling.draft = structuredClone(definition);
    if (task.spec.kind === 'sampling') task.spec.mixedSampling = structuredClone(definition);
    task.revision=(task.revision??0)+1;
    this.publish();
  }
  setCoreProtectionEnabled(taskId:string,enabled:boolean):void {
    if(typeof enabled!=='boolean')throw Error('保护核心启用状态无效。');
    const task=this.conformerTask(taskId),state=task.mixedSampling;if(!state)throw Error('此任务不是混合采样搜索。');
    if(state.draft.protectionMode==='shared-freeze')throw Error('当前冻结由初始模型统一管理，请通过初始页修改。');
    state.draft={...state.draft,coreProtectionEnabled:enabled};
    if(task.spec.kind==='sampling')task.spec.mixedSampling=structuredClone(state.draft);
    task.revision=(task.revision??0)+1;this.publish();
  }
  updateInitialSource(taskId:string,source:AdvancedFrameSource,publish=true):void {
    const task=this.conformerTask(taskId),state=task.mixedSampling;
    if(!state)throw Error('此任务不是混合采样搜索。');
    const hasResults=task.guessFrames.length>0||task.runs.some(run=>run.frames.length>0)||state.batches?.some(batch=>batch.cards.some(card=>card.frameIds.length>0));
    // An empty search owns an editable canonical source. Never reuse an old
    // index mapping after atoms were added/deleted/replaced; atom-bound drafts
    // stay intact and are validated against the new IDs before use.
    const editableCanonical=!hasResults&&!this.busy(task);
    const parent=editableCanonical?{...task.spec.source,structure:{...task.spec.source.structure,charge:source.structure.charge,multiplicity:source.structure.multiplicity}}:task.spec.source;
    const captured=captureMixedInitial(source,parent,editableCanonical),initial=state.initialGuesses.find(row=>row.id===state.selectedInitialGuessId)!;
    if(same(initial.source,captured.source))return;
    const previous=initial.source,qm={charge:captured.source.structure.charge!,multiplicity:captured.source.structure.multiplicity!};
    const previousPair={charge:previous.structure.charge!,multiplicity:previous.structure.multiplicity!};
    const unchanged=source.structure.charge===previousPair.charge&&source.structure.multiplicity===previousPair.multiplicity;
    const previousKey=advancedElectronicConfirmationMatches(state.electronicConfirmation,previous,previousPair,previous)
      ? advancedElectronicSourceConfirmationKey(previous,previousPair) : undefined;
    const confirmed=advancedElectronicConfirmationMatches(unchanged?previousKey:undefined,captured.source,qm);
    initial.source=captured.source;initial.atomMapping=captured.atomMapping;initial.revision=(initial.revision??1)+1;
    task.spec.source=captured.source;state.electronicConfirmation=confirmed?advancedElectronicSourceConfirmationKey(captured.source,qm):undefined;task.revision=(task.revision??0)+1;if(publish)this.publish();
  }
  /** One synchronous source + electronic confirmation transaction. The caller
   * has just re-read the real initial owner after applying its numeric draft. */
  confirmMixedInitialSource(taskId:string,source:AdvancedFrameSource,electronic:{charge:number;multiplicity:number}):string {
    const task=this.conformerTask(taskId),state=task.mixedSampling;
    if(!state||this.busy(task))throw Error('当前构象任务不可更改初猜。');
    if(!Number.isSafeInteger(electronic.charge)||!Number.isSafeInteger(electronic.multiplicity)||electronic.multiplicity<1)throw Error('搜索电荷或多重度无效。');
    const electronicIssue=baseElectronicStateError(source.structure,electronic);if(electronicIssue)throw Error(electronicIssue);
    const current=this.deps.resolveInitialSource?.(taskId,task.spec.source);
    if(current&&!same(current,source))throw Error('初始帧在确认期间已变化，请重新确认。');
    const hasResults=task.guessFrames.length>0||task.runs.some(run=>run.frames.length>0)||state.batches?.some(batch=>batch.cards.some(card=>card.frameIds.length>0));
    // Validate before either controller-owned value is changed.
    captureMixedInitial(source,task.spec.source,!hasResults);
    this.setMixedElectronicState(taskId,electronic,false);
    this.updateInitialSource(taskId,source,false);
    const key=advancedElectronicSourceConfirmationKey(task.spec.source,electronic);
    state.electronicConfirmation=key;this.publish();return key;
  }
  prepareProtectionChange(taskId:string,ids:string[]):{assertCurrent():void;commit():void;release():Promise<void>} {
    const task=this.conformerTask(taskId),state=task.mixedSampling;if(!state)throw Error('此任务不是混合采样搜索。');
    if(state.draft.protectionMode==='shared-freeze')throw Error('当前冻结由初始模型统一管理，请通过初始页修改。');
    const atomIds=new Set(task.spec.source.structure.atoms.map(atom=>atom.id));
    if(new Set(ids).size!==ids.length||ids.some(id=>!atomIds.has(id)))throw Error('保护集合原子身份无效。');
    const revision=this.discardRevision(task);let committed=false;
    const changed=!same([...(state.draft.protectedAtomIds??effectiveSharedFreezes(task.spec.source.constraints).frozenAtomIds)].sort(),[...ids].sort());
    const sessions=task.runs.flatMap(run=>run.results.filter(result=>result.diagnosticDirectory).flatMap(result=>result.sessionId?[result.sessionId]:[]));
    const assertCurrent=()=>{if(this.discardRevision(task)!==revision||!this.canDeleteTask(taskId))throw Error('构象任务在确认期间改变；未更改保护集合。');};
    const draft=structuredClone(state.draft);draft.protectedAtomIds=[...ids];
    if(draft.coreProtection)draft.coreProtection=ids.length?{...draft.coreProtection,atomIds:[...ids]}:undefined;
    if(draft.nativeProtection?.core)draft.nativeProtection.core=ids.length?{...draft.nativeProtection.core,atomIds:[...ids]}:undefined;
    this.validateMixedDefinition(task,draft);assertCurrent();
    return {assertCurrent,commit:()=>{if(committed)throw Error('保护事务已提交。');assertCurrent();
      if(changed)this.clearWorkflowResults(task,undefined,false);state.draft=draft;if(task.spec.kind==='sampling')task.spec.mixedSampling=structuredClone(draft);
      task.revision=(task.revision??0)+1;committed=true;this.publish();},release:async()=>{if(committed&&changed){this.releaseOptimizationCaches(sessions);await this.settleCacheReleases();}}};
  }
  addInitialGuess(taskId: string, source: AdvancedFrameSource): string {
    this.updateInitialSource(taskId,source);return this.task(taskId).mixedSampling!.selectedInitialGuessId;
  }
  selectInitialGuess(taskId: string, initialGuessId: string): void {
    const task = this.conformerTask(taskId), state = task.mixedSampling;
    if (!state?.initialGuesses.some(initial => initial.id === initialGuessId)) throw new Error('搜索初猜不存在。');
    if (state.selectedInitialGuessId === initialGuessId) return;
    state.selectedInitialGuessId = initialGuessId;
    // A sphere center is an absolute geometry draft; selecting another initial must re-establish it.
    state.draft.sphere = undefined;
    if (state.draft.nativeProtection) state.draft.nativeProtection.sphere = undefined;
    this.publish();
  }
  clearSampling(taskId: string): Promise<void> {
    const task = this.conformerTask(taskId);
    if (!task.mixedSampling) throw new Error('此任务不是混合采样搜索。');
    this.clearWorkflowResults(task); this.publish();const released=this.settleCacheReleases();void released.catch(()=>{});return released;
  }
  /** Discard only this stopped workflow's runtime caches. Native hosts already
   * clean owned work directories after actual child close; exported files and
   * recovery evidence are never addressed by this in-memory transaction. */
  private clearWorkflowResults(task: AdvancedTaskRecord, fromStage?: number,releaseCaches=true): void {
    if (this.busy(task)) throw new Error('请先停止并等待所有原生子任务实际关闭。');
    const configs = this.stageConfigs(task);
    const removedStages = new Set(task.runs.flatMap(run => run.stages.filter(stage => fromStage === undefined || stage.index >= fromStage).map(stage => stage.id)));
    if(releaseCaches)this.releaseOptimizationCaches(task.runs.flatMap(run => run.results.filter(result => (fromStage === undefined || removedStages.has(result.stageId)) && result.diagnosticDirectory).flatMap(result => result.sessionId ? [result.sessionId] : [])));
    if (fromStage === undefined) {
      for (const run of task.runs) { this.plans.delete(run.id); this.electronicPending.delete(run.id); }
      task.runs = []; task.guesses = undefined; task.guessFrames = [];
      if(task.mixedSampling){task.mixedSampling.batches=[];task.mixedSampling.currentBatchId=undefined;}
      task.conformerWorkflow!.candidateSet = { id: task.conformerWorkflow!.candidateSet?.id ?? `${task.id}-candidates`,
        revision: task.conformerWorkflow!.revision + 1, frameIds: [], valid: false };
    } else for (const run of task.runs) {
      run.stages = run.stages.filter(stage => stage.index < fromStage);
      run.results = run.results.filter(result => !removedStages.has(result.stageId));
      run.frames = run.frames.filter(frame => !removedStages.has(frame.stageId));
      if (run.resourceRequests) run.resourceRequests = run.resourceRequests.filter(row => !removedStages.has(row.stageId));
      run.intermediateCache = undefined;
      if (run.checkpoint?.kind === 'stage' && run.checkpoint.nextStageIndex > fromStage) run.checkpoint = undefined;
      this.plans.delete(run.id);
    }
    task.conformerWorkflow!.stages = task.conformerWorkflow!.stages.filter(stage => fromStage !== undefined && configs.findIndex(config => config.id === stage.stageId) < fromStage);
    task.conformerWorkflow!.history=task.conformerWorkflow!.history?.filter(stage=>fromStage!==undefined&&configs.findIndex(config=>config.id===stage.stageId)<fromStage);
    task.conformerWorkflow!.revision++;
    const retained = [...task.guessFrames, ...task.runs.flatMap(run => run.frames)];
    task.usage.retainedFrames = retained.length;
    task.usage.retainedCoordinates = retained.reduce((sum, frame) => sum + frame.source.structure.atoms.length, 0);
  }
  private releaseOptimizationCaches(sessionIds: string[]): void {
    const release = this.deps.bridge?.releaseXtbOptimizationCaches;
    if (!release || !sessionIds.length) return;
    const unique = [...new Set(sessionIds)];
    const pending = release(unique).then(receipt => { if (!unique.every(id => receipt.released.includes(id))) throw new Error('旧优化原始缓存尚未确认释放。'); });
    void pending.catch(() => {}); this.cacheReleases.push(pending);
  }
  private async settleCacheReleases(): Promise<void> {
    const pending = this.cacheReleases.splice(0); await Promise.all(pending);
  }
  /** Caller performs the visible data-impact confirmation before invoking this transaction. */
  setMixedElectronicState(taskId: string, electronic: { charge: number; multiplicity: number },publish=true): void {
    const task = this.conformerTask(taskId), state = task.mixedSampling;
    if (!state || task.spec.kind !== 'sampling') throw new Error('此任务不是混合采样搜索。');
    if (!Number.isSafeInteger(electronic.charge) || !Number.isSafeInteger(electronic.multiplicity) || electronic.multiplicity < 1) throw new Error('搜索电荷或多重度无效。');
    if (task.spec.source.structure.charge === electronic.charge && task.spec.source.structure.multiplicity === electronic.multiplicity) return;
    state.electronicConfirmation=undefined;
    const update = (source: AdvancedFrameSource) => {
      const structure = { ...structuredClone(source.structure), ...electronic };
      return captureAdvancedFrame(structure, source.ref, { ...source.stamp, graphFingerprint: graphFingerprint(structure) }, source.label, source.constraints);
    };
    task.spec.source = update(task.spec.source);
    state.initialGuesses = state.initialGuesses.map(initial => ({ ...initial, source: update(initial.source) }));
    const workflow=task.conformerWorkflow!;workflow.history??=[];
    for(const stage of workflow.stages)if(!workflow.history.some(old=>old.stageRunId===stage.stageRunId))workflow.history.push(structuredClone(stage));
    this.publishMixedCandidates(task, [], undefined, false);workflow.stages=[];if(publish)this.publish();
  }
  /** Editing only the sampling source/config invalidates all successors, while
   * retaining old runs/frames and their original configuration snapshots. */
  configureSampling(taskId: string, configuration: AdvancedSamplingConfiguration): void {
    const task = this.conformerTask(taskId);
    if (configuration.kind !== task.spec.kind) throw new Error('切换采样方式请建立新任务，不重绑旧任务身份。');
    if (configuration.kind === 'sampling' && task.spec.kind === 'sampling') {
      this.validateRouteOptions(configuration.sampling);
      const capacity = this.workflowCapacity({ ...task.spec, sampling: configuration.sampling }, task.budget, task.usage);
      conformerSamplingBudgetPlan(configuration.sampling,task.spec.source.structure.atoms.length,capacity);
      this.validateSamplingRoute(configuration.sampling, task.spec.source);
      if (same(task.spec.sampling, configuration.sampling)) return;
      task.spec.sampling = withoutDeadline(structuredClone(configuration.sampling)); task.budget = capacity;
    } else if (configuration.kind === 'conformer-search' && task.spec.kind === 'conformer-search') {
      const { stages: _stages, checkpointAfterGuesses: _checkpoint, ...old } = task.spec.search;
      if (same(old, configuration.search)) return;
      const next = { ...task.spec, search: { ...structuredClone(configuration.search), stages: task.spec.search.stages, checkpointAfterGuesses: task.spec.search.checkpointAfterGuesses } };
      const capacity = this.workflowCapacity(next, task.budget, task.usage);
      task.spec.search = next.search; task.budget = capacity;
    } else if (configuration.kind === 'docking' && task.spec.kind === 'docking') {
      if (!task.spec.fragments) throw new Error('旧双来源任务请保留原记录，并新建同帧A/B任务。');
      prepareSameFrameDocking(task.spec.source, configuration.fragments); const docking = dockingSettings(configuration.docking);
      if (same(task.spec.fragments, configuration.fragments) && same(task.spec.docking, docking)) return;
      task.spec.fragments = structuredClone(configuration.fragments); task.spec.partnerSource = undefined; task.spec.docking = { ...docking, threads: configuration.docking.threads };
    }
    task.conformerWorkflow!.revision++;
    if (task.conformerWorkflow!.candidateSet) task.conformerWorkflow!.candidateSet!.valid = false;
    for (const stage of task.conformerWorkflow!.stages) stage.valid = false;
    task.guesses = undefined; this.publish();
  }
  private optimizationSource(task: AdvancedTaskRecord): AdvancedFrameSource | undefined {
    if (task.spec.kind !== 'sampling' && task.spec.kind !== 'conformer-search') return;
    const current = this.deps.resolveInitialSource?.(task.id, task.spec.source) ?? task.spec.source;
    const source = captureMixedInitial(current, task.spec.source).source;
    if (source.constraints.enabled === false || source.constraints.coordinates.every(row => row.value !== undefined)) return source;
    const constraints = { ...source.constraints, coordinates: source.constraints.coordinates.map(row => ({ ...row,
      value: row.value ?? builderCoordinateValue(source.structure, row.type, row.atomIds, conformerCoordinateImages(source.structure, row)),
    })) };
    return frozen({ ...source, constraints, stamp: { ...source.stamp, constraintsFingerprint: JSON.stringify(constraints) } });
  }
  private optimizationClusterInputs(task: AdvancedTaskRecord, previousId: string, count: number, source?: AdvancedFrameSource) {
    const selected = selectAdvancedClusterInputs(task, previousId, count);
    if (!source) return selected;
    const references: OptimizationReferences = new Map();
    const inputs = selected.inputs.map(input => this.nextOptimizationInput(task, input, source, undefined, references));
    return { inputs, selection: { ...selected.selection, collectionSignature: conformerSelectionDigest(['cluster-preparation',selected.selection.collectionSignature],
      inputs.map(input => [input.source.stamp, input.source.constraints])) } };
  }
  private workflowStageInput(task: AdvancedTaskRecord, index: number,freshInitial?:AdvancedFrameSource): { inputs: CandidateInput[]; collectionId: string;revision:number;selection?:AdvancedStageInputSelection } {
    const workflow = task.conformerWorkflow!, candidates = workflow.candidateSet;
    if (!candidates?.valid) throw new Error('缺少当前配置的有效采样候选。');
    const previous = index ? workflow.stages.find(stage => stage.stageId === this.stageConfigs(task)[index - 1].id && stage.valid) : undefined;
    if (index && !previous) throw new Error('本级上游尚未完成或已失效。');
    if(index&&task.conformerWorkflow?.inputSemantics===2){
      const {inputs,selection}=this.optimizationClusterInputs(task,this.stageConfigs(task)[index-1].id,this.stageConfigs(task)[index].inputClusterCount!,freshInitial);
      return {inputs,collectionId:selection.collectionId,revision:selection.collectionRevision,selection};}
    const inputStride=this.stageConfigs(task)[index].inputStride??1;
    const ids = selectConformerInputsByStride(previous?.promotedFrameIds ?? candidates.frameIds,inputStride);
    const frames = new Map<string, AdvancedResultFrame>();
    for (const group of [task.guessFrames, ...task.runs.map(run => run.frames)])
      for (const frame of group) if (!frames.has(frame.id)) frames.set(frame.id, frame);
    const references: OptimizationReferences = new Map();
    const inputs = ids.map(id => { const frame = frames.get(id); if (!frame) throw new Error('候选来源完整帧缺失。');
      if(freshInitial)return this.nextOptimizationInput(task,{candidateId:frame.candidateId,source:frame.source},freshInitial,frame,references);
      return task.mixedSampling && !index && frame.samplingOrigin ? this.preparedSamplingInput(frame, frame.samplingOrigin.source, frame.samplingOrigin.protectedAtomIds,frame.samplingOrigin.protection)
        : { candidateId: frame.candidateId, source: frame.source }; });
    if (!inputs.length) throw new Error('上游没有可晋级代表。');
    const collectionId=previous?.collectionId??candidates.id,revision=previous?.revision??candidates.revision;
    return { inputs, collectionId,revision,...(!index&&task.conformerWorkflow?.inputSemantics===2?{selection:{schema:1 as const,mode:'sampling-all' as const,collectionId,collectionRevision:revision,inputStride,collectionSignature:conformerSelectionDigest(['sampling',collectionId,revision,inputStride],inputs.map(input=>[input.candidateId,input.source.ref,input.source.stamp,input.source.constraints,input.source.structure.charge,input.source.structure.multiplicity])),actualCount:inputs.length,clusterIds:[],representativeFrameIds:inputs.flatMap(input=>input.source.ref.frameId?[input.source.ref.frameId]:[])}}:{}) };
  }
  private submitStage(taskId:string,stageId:string,force=false,batch=false,retryFromRunId?:string,projectRecovery?:RunPlan['projectRecovery']):string {
    const task=this.conformerTask(taskId);const configs=this.stageConfigs(task),index=configs.findIndex(config=>config.id===stageId);
    if (task.spec.kind !== 'docking' && (batch ? configs.slice(index) : [configs[index]]).some(config => config?.method.backend === 'xtb' && !config.method.optimizer))
      throw new Error('请确认构象级的共用优化设置后重新运行；旧结果仍可查看。');
    if(index<0)throw new Error('优化级不存在。');
    if((batch?configs.slice(index):[configs[index]]).some(config=>config.clustering?.rmsdMatching==='symmetry'))throw Error('此级保留旧图同构归簇结果；请确认当前固定对应与等价消除设置后显式重新整理，再开始或继续。');
    const submitted = new Map((batch ? configs.slice(index) : [configs[index]]).map(config => [config.id, config]));
    if (!force && task.runs.some(run => run.stages.some(stage => {
      const current = stage.configurationId ? submitted.get(stage.configurationId) : undefined;
      if (!current || !stage.adoptionError || projectRecovery?.stageIds.includes(stage.id) || this.hasProjectResultContinuation(task,stage)) return false;
      // A historical CLI freeze discrepancy must not block a new shared-solver request.
      return !(isRetainedNativeFixedAtomRejection(stage) && current.method.backend !== 'forcefield' && current.method.optimizer
        && !usesNativeConformerOptimizer(current.method));
    }))) throw Error('所选优化级存在后台结果接管异常；请先处理保留的规范结果，或显式重新开始，未重新提交候选。');
    const fresh=this.optimizationSource(task);
    this.preflight(task,batch?configs.slice(index).map(config=>config.method):[configs[index].method],true,fresh);
    const input=this.workflowStageInput(task,index,fresh);
    this.sealSamplingBatches(task,'optimization');
    if(force)this.clearWorkflowResults(task,index);
    return this.enqueue(task,retryFromRunId?'retry':force?'start':'resume',{stageIndex:index,endStageIndex:batch?undefined:index,intent:batch?'batch':'stage',inputs:input.inputs,inputSelection:input.selection,inputCollectionId:input.collectionId,inputCollectionRevision:input.revision,forceRecalculate:force,
      ...(projectRecovery?{projectRecovery}:{}),...(fresh?{optimizationSource:fresh,protection:resolveConformerProtection(fresh,{protectionMode:'shared-freeze'})}:{})},retryFromRunId);
  }
  startStage(taskId:string,stageId:string):string{return this.submitStage(taskId,stageId);}
  continueStage(taskId:string,stageId:string):string{return this.submitStage(taskId,stageId);}
  private projectResultSignature(stage:AdvancedStageRun):string {
    return sha256Utf8(JSON.stringify([stage.id,stage.configuration,stage.inputCollectionId,stage.inputCollectionRevision,
      stage.inputs,stage.inputCandidateIds,stage.results,stage.adoptionError,stage.batchProgress]));
  }
  private hasProjectResultContinuation(task:AdvancedTaskRecord,stage:AdvancedStageRun):boolean {
    const receipt=stage.projectResultContinuation;
    if(!receipt)return false;
    // Historical stage assets stay immutable after explicit continuation.
    // Avoid rehashing the entire fixed input set for every candidate/render.
    const cached=this.projectContinuationChecks.get(stage);
    if(cached?.receipt===receipt)return cached.valid;
    const valid=receipt.signature===this.projectResultSignature(stage)
      && task.runs.some(run=>run.id===receipt.runId && run.stages.some(next=>next.configurationId===stage.configurationId));
    this.projectContinuationChecks.set(stage,{receipt,valid});return valid;
  }
  /** Only project-owned, already accepted members are considered. This does
   * not restore, read, transfer, stop or destroy the former host batch. */
  private projectConformerRecovery(taskId:string,runId:string,stageId:string) {
    const task=this.conformerTask(taskId),run=this.run(task,runId),stage=run.stages.find(row=>row.id===stageId);
    if(this.disposed||this.busy(task)||!stage?.adoptionError||!stage.configurationId||this.hasProjectResultContinuation(task,stage))
      throw Error('当前级没有可从项目内结果继续的历史批。');
    const config=this.stageConfigs(task).find(config=>config.id===stage.configurationId),index=this.stageConfigs(task).findIndex(config=>config.id===stage.configurationId);
    if(!config||config.method.backend==='forcefield'||!same(config.method,stage.configuration?.method))throw Error('当前方法配置与历史批不符。');
    const fresh=this.optimizationSource(task);
    const current=this.workflowStageInput(task,index,fresh),blockers=task.runs.flatMap(prior=>prior.stages
      .filter(row=>row.configurationId===config.id&&row.adoptionError&&!this.hasProjectResultContinuation(task,row)).map(row=>({run:prior,stage:row})));
    const reuse=new Map<string,{result:AdvancedCalculationResult;runId:string}>();
    for(const prior of blockers){
      const old=prior.stage,progress=old.batchProgress,error=progress?.error;
      const registered=this.retainedBatchInputs(old);
      const uncommitted=uncommittedConformerBatchRecord(old.adoptionError?.message??'');
      const uncommittedIndex=uncommitted?.[1]===undefined?undefined:Number(uncommitted[1]);
      const observedCause=uncommitted&&old.adoptionError!.message.slice(uncommitted[0].length).trim();
      const localCause=error&&isHistoricalConformerCandidateFault(error)
        && [error.code,error.message,`${error.code}: ${error.message}`].includes(observedCause??'');
      if(!terminalStatuses.has(prior.run.status)||!['failed','stopped'].includes(old.status)||!progress||progress.phase!=='error'||!localCause
        ||!uncommitted
        ||uncommittedIndex!==undefined&&(!Number.isSafeInteger(uncommittedIndex)||uncommittedIndex<0||uncommittedIndex>=registered.length
          ||old.results.some(result=>result.candidateId===registered[uncommittedIndex].candidateId))
        ||!same(config.method,old.configuration?.method)||!old.inputs||old.inputs.length!==current.inputs.length
        ||!same(old.inputCandidateIds,current.inputs.map(input=>input.candidateId))||!old.inputs.every((input,i)=>same(input,current.inputs[i]))
        ||!matchesConformerBatch(progress,old.adoptionError!.batchId,this.batchIdentity(task,prior.run,old),registered.length)||progress.running!==0)
        throw new ConformerBatchIntegrityError('历史批的终态、来源、输入配置或未提交原因无法核对；未重新提交。');
      const ids=new Set(old.inputCandidateIds),seen=new Set<string>();
      for(const result of old.results){
        if(!ids.has(result.candidateId)||seen.has(result.candidateId)||result.stageId!==old.id)throw new ConformerBatchIntegrityError('项目内已接管成员的身份或顺序不符。');
        seen.add(result.candidateId);
        const input=old.inputs.find(input=>input.candidateId===result.candidateId)!;
        if(!same(result.originalInput??result.input,input.source))throw new ConformerBatchIntegrityError('项目内已接管成员的原始来源不符。');
        // Old CANCELLED rows were collateral cancellation. They and every
        // member without a reliable native terminal must be run again.
        const stepLimit=result.status==='unconverged'&&(result.metadata?.converged===false&&result.metadata.convergenceStatus==='step-limit'
          || result.sharedOptimization?.converged === false);
        const localDiscard=isAdoptedConformerCandidateDiscard(result);
        if(result.status!=='completed'&&!stepLimit&&!localDiscard)continue;
        const execution=this.executionCandidate(task,old,input);
        if(localDiscard){
          if(!same(result.input,execution.source))throw new ConformerBatchIntegrityError('项目内已丢弃候选缺少匹配的执行来源。');
          reuse.set(input.candidateId,{result,runId:prior.run.id});continue;
        }
        const frame=result.frameId?this.findFrame(task,result.frameId):undefined;
        if(!frame||frame.taskId!==task.id||frame.candidateId!==result.candidateId||frame.energyHartree!==result.energyHartree
          ||frame.source.ref.taskId!==frame.taskId||frame.source.ref.runId!==frame.runId||frame.source.ref.stageId!==frame.stageId||frame.source.ref.frameId!==frame.id
          ||!same(frame.parentRef,execution.source.ref))throw new ConformerBatchIntegrityError('项目内已接管结果缺少匹配的完整帧。');
        const grant = prior.run.resourceRequests?.find(row => row.stageId === old.id && row.candidateId === result.candidateId)?.actualGrant ?? result.metadata?.resourceGrant;
        const request = this.batchOptimizationRequest(task, prior.run, old, execution, config.method, grant?.requested.memoryBudgetBytes);
        const validated=validateConformerBatchEntry({index:old.inputCandidateIds.indexOf(result.candidateId),candidateId:result.candidateId,source:execution.source,originalInput:input.source,
          status:stepLimit?'discarded':'succeeded',...(stepLimit?{reason:{code:result.sharedOptimization?'PES_OPT_NOT_CONVERGED':'XTB_STEP_LIMIT',message:result.error??'Step limit'}}:{}),request,
          result:{structure:frame.source.structure,energyHartree:result.energyHartree!,metadata:result.metadata,identity:result.identity,sessionId:savedConformerEvidenceSession(result),
            resourceGrant:grant,sharedOptimization:result.sharedOptimization}},execution.source,old.id,config.method,request.request,input.source);
        if(!validated||validated.status!==result.status||!same(validated.identity,result.identity))throw new ConformerBatchIntegrityError('项目内结果的方法、收敛或计算身份无法核对。');
        reuse.set(input.candidateId,{result,runId:prior.run.id});
      }
    }
    const completed=[...reuse.values()].filter(row=>row.result.status==='completed').map(row=>row.result.candidateId),discarded=[...reuse.values()].filter(row=>row.result.status!=='completed').map(row=>row.result.candidateId);
    return {task,stage,config,blockers,reuse:[...reuse.values()],completedCandidateIds:completed,discardedCandidateIds:discarded,
      recalculateCandidateIds:current.inputs.filter(input=>!reuse.has(input.candidateId)).map(input=>input.candidateId)};
  }
  projectConformerRecoveryPreview(taskId:string,runId:string,stageId:string) {
    try {const value=this.projectConformerRecovery(taskId,runId,stageId);return {method:value.config.method.backend==='forcefield'?value.config.method.forcefield:value.config.method.options.method,completed:value.completedCandidateIds.length,discarded:value.discardedCandidateIds.length,recalculate:value.recalculateCandidateIds.length};}
    catch{return undefined;}
  }
  continueConformerFromProject(taskId:string,runId:string,stageId:string):string {
    const value=this.projectConformerRecovery(taskId,runId,stageId);
    const next=this.submitStage(taskId,value.config.id,false,false,undefined,{stageIds:value.blockers.map(prior=>prior.stage.id),reuse:value.reuse});
    for(const prior of value.blockers)prior.stage.projectResultContinuation={runId:next,signature:this.projectResultSignature(prior.stage),
      completedCandidateIds:value.completedCandidateIds,discardedCandidateIds:value.discardedCandidateIds,recalculateCandidateIds:value.recalculateCandidateIds};
    this.publish();return next;
  }
  /** Explicit organization of retained optimized assets; never submits a native
   * candidate or treats an interrupted stage as formally completed. */
  organizeStage(taskId:string,stageId:string):string {
    const task=this.conformerTask(taskId),configs=this.stageConfigs(task),index=configs.findIndex(config=>config.id===stageId);
    if(task.conformerWorkflow?.inputSemantics!==2||index<0||this.busy(task))throw Error('当前级次不可整理。');
    if(configs[index].clustering?.rmsdMatching==='symmetry')throw Error('请先确认当前固定对应与等价消除设置，再显式重新整理；旧结果保持原算法身份。');
    const state=task.conformerWorkflow.stages.find(stage=>stage.stageId===stageId),run=task.runs.find(run=>run.id===state?.producerRunId),stage=run?.stages.find(stage=>stage.id===state?.stageRunId);
    if(!stage?.results.some(result=>result.status==='completed')||!stage.configuration||this.calculationMethodKey(stage.configuration.method)!==this.calculationMethodKey(configs[index].method))throw Error('没有可按当前方法整理的完整有效结果。');
    const current=this.workflowStageInput(task,index);
    return this.enqueue(task,'resume',{stageIndex:index,endStageIndex:index,intent:'stage',inputs:current.inputs,inputSelection:current.selection,
      inputCollectionId:current.collectionId,inputCollectionRevision:current.revision,reclusterOnly:true,reclusterCompleted:!!state?.completed});
  }
  restartStage(taskId:string,stageId:string):string{return this.submitStage(taskId,stageId,true);}
  pauseOptimization(taskId:string,runId:string):Promise<void>{return this.stop(taskId,runId);}
  runAllStages(taskId:string):string {
    const task=this.conformerTask(taskId),first=this.stageConfigs(task)[0];if(!first)throw new Error('请先配置优化级。');return this.submitStage(taskId,first.id,false,true);
  }
  restartAllStages(taskId:string):string {
    const task=this.conformerTask(taskId),first=this.stageConfigs(task)[0];if(!first)throw new Error('请先配置优化级。');return this.submitStage(taskId,first.id,true,true);
  }
  start(taskId: string): string {
    const task = this.task(taskId);
    if (task.mixedSampling) return this.startSampling(taskId);
    this.explicit(task); this.preflight(task);
    if (this.busy(task) || task.runs.length) throw new Error('任务已有运行；请显式继续或重试并保留原运行记录。');
    return this.enqueue(task, 'start', { stageIndex: 0, optimizationSource: this.optimizationSource(task) });
  }
  resume(taskId: string, runId: string): string {
    const task = this.task(taskId), previous = this.run(task, runId); this.explicit(task); this.preflight(task);
    if (this.busy(task) || previous.status !== 'checkpoint' || !previous.checkpoint) throw new Error('只能显式继续检查停点。');
    if(task.mixedSampling){const config=this.stageConfigs(task)[previous.checkpoint.nextStageIndex];if(!config)throw new Error('没有后续优化级。');return this.submitStage(taskId,config.id,false,true);}
    if (task.conformerWorkflow?.candidateSet && !task.conformerWorkflow.candidateSet.valid) throw new Error('上游采样配置已变，旧停点不可作为新来源。');
    if (previous.checkpoint.kind === 'stage' && task.conformerWorkflow) {
      const priorConfig = this.stageConfigs(task)[previous.checkpoint.nextStageIndex - 1];
      const priorIndex = previous.checkpoint.nextStageIndex - 1;
      const priorStage = previous.stages.find(stage => stage.index === priorIndex);
      if (!priorConfig || !priorStage?.configuration || !task.conformerWorkflow.stages.some(stage => stage.stageId === priorConfig.id
        && stage.valid && stage.configKey === this.stageConfigKey(priorStage.configuration!))
        || this.comparableStageKey(task, priorStage.configuration, priorIndex) !== this.comparableStageKey(task, priorConfig, priorIndex))
        throw new Error('上游级次配置已变，旧晋级停点不可继续。');
    }
    const index = previous.checkpoint.nextStageIndex;
    const inputs = index === 0 ? task.spec.kind === 'docking' ? this.dockedInputs(task, previous) : task.spec.kind === 'sampling' ? this.sampledInputs(task, previous) : task.guessFrames.map(f => ({ candidateId: f.candidateId, source: f.source }))
      : this.promotedInputs(task, previous.stages.at(-1)!);
    const optimizationSource = this.optimizationSource(task);
    if (task.conformerWorkflow?.inputSemantics === 2) {
      const selected = this.workflowStageInput(task, index, optimizationSource);
      // A receiving stage carries the selection and the original sampling receipt.
      // The selection alone would enter the fresh sampling path on resume.
      const producer = task.conformerWorkflow.candidateSet?.producerRunId;
      if (task.spec.kind === 'sampling' && previous.checkpoint.kind === 'sampling' && producer && producer !== runId)
        throw new Error('采样候选已变，旧停点不能继续。');
      return this.enqueue(task, 'resume', {
        stageIndex: index, inputs: selected.inputs, inputSelection: selected.selection,
        inputCollectionId: selected.collectionId, inputCollectionRevision: selected.revision, optimizationSource,
        ...(task.spec.kind === 'sampling' ? { samplingFromRunId: producer ?? runId } : {}),
      }, runId);
    }
    return this.enqueue(task, 'resume', { stageIndex: index, optimizationSource,
      inputs: optimizationSource ? inputs.map(input => this.nextOptimizationInput(task,input,optimizationSource)) : inputs,
      ...(task.spec.kind === 'sampling' ? { samplingFromRunId: runId } : task.spec.kind === 'docking' ? { dockingFromRunId: runId } : {}) }, runId);
  }
  private unfinishedStage(task: AdvancedTaskRecord, index: number, collectionId: string) {
    const config = this.stageConfigs(task)[index];
    return [...task.runs].reverse().find(run => ['stopped', 'failed'].includes(run.status) && run.stages.some(stage => stage.index === index
      && stage.status !== 'completed' && stage.inputCollectionId === collectionId && stage.configuration
      && this.comparableStageKey(task,stage.configuration,index) === this.comparableStageKey(task,config,index)));
  }
  retry(taskId: string, runId: string, intent?: 'stage' | 'batch'): string {
    const task = this.task(taskId), previous = this.run(task, runId); this.explicit(task); this.preflight(task);
    if (this.busy(task) || !terminalStatuses.has(previous.status) || previous.status === 'checkpoint') throw new Error('只能重试已结束运行的失败项。');
    if(task.mixedSampling&&previous.intent==='sampling'&&!previous.stages.length)return this.continueSampling(taskId);
    const electronic = this.electronicPending.get(runId);
    if (electronic) return this.enqueue(task, 'retry', { stageIndex: 0, electronic }, runId);
    if (task.spec.kind === 'path') {
      if (!['failed', 'stopped'].includes(previous.status)) throw new Error('已完成路径没有失败路线可重试。');
      return this.enqueue(task, 'retry', { stageIndex: 0 }, runId);
    }
    if (task.spec.kind === 'sampling' && !previous.sampling?.acceptedCompletion && !previous.stages.length) throw new Error('采样终止后不能续跑同次任务；请使用追加采样开始新运行。');
    if (task.spec.kind === 'docking' && !previous.docking?.acceptedCompletion && !previous.docking?.acceptedSearchCheckpoint) return this.enqueue(task, 'retry', { stageIndex: 0 }, runId);
    if (task.spec.kind === 'docking' && !previous.stages.length) return this.enqueue(task, 'retry', {
      stageIndex: 0, dockingFromRunId: runId, inputs: this.dockedInputs(task, previous),
    }, runId);
    if (task.spec.kind === 'sampling' && !previous.stages.length) return this.enqueue(task, 'retry', {
      stageIndex: 0, samplingFromRunId: runId, inputs: this.sampledInputs(task, previous),
    }, runId);
    if (previous.status === 'stopped' && !previous.stages.length) return this.enqueue(task, 'retry', { stageIndex: 0 }, runId);
    // A view-preparation failure can follow a scientifically completed level.
    // Retry that publication explicitly; S and terminal D remain accepted data.
    if(previous.status==='failed'&&task.conformerWorkflow&&!previous.stages.some(stage=>stage.adoptionError)){
      const completed=previous.stages.find(stage=>stage.status==='completed'&&stage.configurationId
        &&previous.stages.every(later=>later.index<=stage.index||later.status==='completed'||!later.inputCandidateIds.length&&!later.results.length)
        &&task.conformerWorkflow!.stages.some(state=>state.stageRunId===stage.id&&state.valid&&state.completed));
      if(completed){
        const config=this.stageConfigs(task)[completed.index];
        if(!config||!completed.configuration||this.comparableStageKey(task,config,completed.index)!==this.comparableStageKey(task,completed.configuration,completed.index))throw Error('优化级科学配置已变，请从当前有效上游开始该级。');
        return this.submitStage(taskId,completed.configurationId!,false,(intent??previous.intent)!=='stage');
      }
    }
    const stage = previous.stages.find(s => s.results.some(r => r.status !== 'completed') || s.status !== 'completed');
    if (!stage) throw new Error('该运行没有可重试失败项。');
    if(stage.adoptionError)throw Error('后台结果接管异常尚未处理；未按普通失败重新提交候选。');
    const currentConfig = this.stageConfigs(task)[stage.index];
    if (!currentConfig || stage.configuration && this.comparableStageKey(task,stage.configuration,stage.index) !== this.comparableStageKey(task,currentConfig,stage.index)) throw new Error('优化级科学配置已变，请从当前有效上游开始该级。');
    if(task.conformerWorkflow?.inputSemantics===2)
      return this.submitStage(taskId,currentConfig.id,false,(intent??previous.intent)==='batch',runId);
    const independentCandidates = task.spec.kind === 'sampling' || task.spec.kind === 'conformer-search';
    const inputs = stage.results.map(r => ({ candidateId: r.candidateId,
      source: independentCandidates ? r.originalInput ?? r.input : r.status === 'completed' ? r.input
        : [...previous.frames].reverse().find(frame => frame.stageId === stage.id && frame.candidateId === r.candidateId && frame.kind === 'intermediate')?.source ?? r.input }));
    // If stop occurred before some candidates were submitted, recover their original input identity too.
    const all = this.inputsForStage(task, previous, stage.index);
    for (const item of all) if (!inputs.some(i => i.candidateId === item.candidateId)) inputs.push(item);
    const resumedById=new Map(inputs.map(input=>[input.candidateId,input]));
    const resumedInputs=all.map(input=>resumedById.get(input.candidateId)??input);
    return this.enqueue(task, 'retry', { stageIndex: stage.index, inputs:resumedInputs, reuse: stage.results.filter(r => r.status === 'completed'),
      intent: intent ?? previous.intent, endStageIndex: (intent ?? previous.intent) === 'stage' ? stage.index : undefined, inputCollectionId: stage.inputCollectionId,
      inputSelection:stage.inputSelection,inputCollectionRevision:stage.inputCollectionRevision,
      ...(task.spec.kind === 'sampling' ? { samplingFromRunId: runId } : task.spec.kind === 'docking' ? { dockingFromRunId: runId } : {}) }, runId);
  }
  private enqueue(task: AdvancedTaskRecord, mode: AdvancedTaskRun['mode'], plan: RunPlan, fromRunId?: string) {
    plan={...plan,configurations:structuredClone(plan.configurations ?? this.submittedStageConfigs(task, plan, fromRunId)), ...(plan.inputs ? {inputs:this.snapshotCandidateInputs(plan.inputs)} : {})};
    if(plan.intent!=='sampling')for(const config of plan.configurations!.slice(plan.stageIndex,plan.endStageIndex===undefined?undefined:plan.endStageIndex+1)){
      if(!Number.isSafeInteger(config.inputStride??1)||(config.inputStride??1)<1)throw Error('抽帧间隔须为正整数。');
      if(config.clustering?.rmsdMatching!==undefined&&!['fixed','symmetry'].includes(config.clustering.rmsdMatching))throw Error('此优化级的RMSD匹配方式不受支持，原结果保留；未启动运行。');
      if(config.clustering?.rmsdMatching==='symmetry')throw Error('旧图同构归簇不再执行；请确认当前归簇设置并显式重新整理。');
      if(config.clustering?.eliminateEquivalent!==undefined&&typeof config.clustering.eliminateEquivalent!=='boolean')throw Error('等价构象消除设置无效。');
    }
    if (task.conformerWorkflow && ['sampling', 'conformer-search'].includes(task.spec.kind)) task.budget = this.workflowCapacity(task.spec, task.budget, task.usage,
      plan.inputs ? { candidates: plan.inputs.length, stageIndex: plan.stageIndex, endStageIndex: plan.endStageIndex } : {});
    if (!plan.reclusterOnly&&task.usage.nativeJobs >= task.budget.maxNativeJobs) throw new Error('本任务累计原生子作业容量已耗尽。');
    const id = this.id('run');
    if ([...this.tasks.values()].some(t => t.runs.some(r => r.id === id))) throw new Error('高级运行身份重复。');
    const samplingSpec = task.spec.kind === 'sampling' && !task.mixedSampling ? task.spec.sampling : undefined;
    const samplingDispersion = samplingSpec && dispersionForNewNetRun(samplingSpec.method,
      samplingSpec.dispersion ?? this.deps.projectNetDispersion?.());
    const sourceConfiguration: AdvancedSamplingConfiguration | undefined = samplingSpec
      ? { kind: 'sampling', sampling: structuredClone({ ...samplingSpec, dispersion: samplingDispersion }) }
      : task.spec.kind === 'conformer-search' ? { kind: 'conformer-search', search: { torsions: structuredClone(task.spec.search.torsions), quantity: structuredClone(task.spec.search.quantity), samplingLimits: structuredClone(task.spec.search.samplingLimits), clashPolicy: structuredClone(task.spec.search.clashPolicy) } }
      : task.spec.kind === 'docking' && task.spec.fragments ? { kind: 'docking', fragments: structuredClone(task.spec.fragments), docking: structuredClone(task.spec.docking) } : undefined;
    const run: AdvancedTaskRun = { id, taskId: task.id, mode, fromRunId, status: 'queued', createdAt: this.now(),
      ...(plan.protection?{protection:structuredClone(plan.protection)}:{}),
      stages: plan.intent === 'stage' || plan.intent === 'batch' ? plan.configurations!.flatMap((config, index) => index < plan.stageIndex || index > (plan.endStageIndex ?? Infinity) ? [] : [{
        id: `${id}-stage-${index + 1}`, index, status: 'pending' as const, configurationId: config.id, configuration: structuredClone(config),
        inputs:index===plan.stageIndex?plan.inputs:undefined,inputSelection:index===plan.stageIndex?plan.inputSelection:undefined,inputCollectionRevision:index===plan.stageIndex?plan.inputCollectionRevision:undefined,inputCollectionId: index === plan.stageIndex ? plan.inputCollectionId : undefined, inputCandidateIds: index === plan.stageIndex ? (plan.inputs?.map(input => input.candidateId) ?? []) : [], results: [], promotedCandidateIds: [],
      }]) : [], frames: [], results: [], subjobCount: 0, elapsedMs: 0,
      sourceIdentity:{ref:task.spec.source.ref,origin:task.spec.originFrame,charge:task.spec.source.structure.charge,multiplicity:task.spec.source.structure.multiplicity},
      ...(sourceConfiguration ? { sourceConfiguration } : {}),
      ...(plan.intent ? { intent: plan.intent, workflowRevision: task.conformerWorkflow!.revision } : {}) };
    if (task.mixedSampling && plan.intent === 'sampling') {
      const batch=this.ensureSamplingBatches(task).find(batch=>batch.id===plan.batchId)!;
      if(!batch)throw new Error('采样批次身份缺失。');
      const definition=structuredClone(batch.definition),source=batch.source;
      run.protection=resolveConformerProtection(source,definition);
      run.mixedSampling = { batchId:batch.id,mode: plan.samplingMode ?? 'continue', initialGuessId: batch.initialGuessId, source,
        definition, action:plan.reorganizeOnly?'reorganize':'sample', executions:[], currentCardIndex: -1, generated: 0, duplicates: 0, coreRejected: 0, accepted: 0,
        cards: batch.cards.map(card => ({ id:card.id,status:card.status,generated:card.generated,duplicates:card.duplicates,coreRejected:card.coreRejected,accepted:card.accepted,frameIds:[...card.mergedFrameIds] })) };
    }
    task.runs.push(run); this.plans.set(id, plan); this.queue.push({ taskId: task.id, runId: id }); this.publish();
    queueMicrotask(() => { void this.pump(); }); return id;
  }
  waitForRun(taskId: string, runId: string): Promise<void> {
    const run = this.run(this.task(taskId), runId);
    if (terminalStatuses.has(run.status)) return Promise.resolve();
    return new Promise(resolve => { const list = this.waiters.get(runId) ?? []; list.push(resolve); this.waiters.set(runId, list); });
  }
  async stop(taskId: string, runId: string): Promise<void> {
    const task = this.task(taskId), run = this.run(task, runId);
    if (terminalStatuses.has(run.status)) return;
    run.stopReason ??= 'user-stop';
    if (run.status === 'queued') {
      this.queue = this.queue.filter(item => item.runId !== runId); run.status = 'stopped'; run.finishedAt = this.now();
      for (const stage of run.stages) { stage.status = 'stopped'; stage.outcome = { processed: 0, valid: 0, failed: 0,
        target: stage.configuration?.advanceCount ?? 1, actual: 0, reason: '用户在原生作业提交前取消排队。' }; }
      this.finishWaiters(runId); this.publish(); return;
    }
    run.status = 'stopping'; this.publish();
    if (this.activeSamplingWork?.runId === runId) this.activeSamplingWork.stop();
    if(this.activeBatch?.runId===runId)await this.activeBatch.stop?.();
    await Promise.all([...this.activeJobs.values()].filter(job => job.run === run).map(job => this.requestStop(job)));
    if (this.activeRoute?.info.runId === runId) await this.activeRoute.stop();
    await this.waitForRun(taskId, runId);
  }
  private finishWaiters(runId: string) { for (const resolve of this.waiters.get(runId) ?? []) resolve(); this.waiters.delete(runId); }
  private async pump() {
    if (this.pumping || this.disposed) return; this.pumping = true;
    try {
      while (this.queue.length && !this.disposed) {
        const item = this.queue.shift()!, task = this.task(item.taskId), run = this.run(task, item.runId);
        if (run.status !== 'queued') continue;
        this.activeRun = { task, run, started: this.now() }; run.startedAt = this.now(); run.status = 'running'; this.publish();
        try {
          await this.execute(task, run, this.plans.get(run.id)!);
          if (isStopping(run)) run.status = 'stopped';
          else if (run.status === 'running') run.status = 'completed';
        } catch (error) {
          run.error = message(error); run.status = error instanceof RunStopped || isStopping(run) ? 'stopped' : 'failed';
          for (const stage of run.stages) if (stage.status !== 'completed') {
            stage.status = run.status === 'stopped' ? 'stopped' : 'failed';
            stage.outcome = { processed: stage.results.length, valid: stage.results.filter(row => row.status === 'completed').length,
              failed: stage.results.filter(row => row.status !== 'completed').length, target: stage.configuration?.advanceCount ?? 1,
              actual: stage.promotedCandidateIds.length, reason: run.error };
          }
        } finally {
          run.elapsedMs = Math.max(0, this.now() - this.activeRun.started); task.usage.elapsedMs += run.elapsedMs;
          run.finishedAt = this.now(); this.plans.delete(run.id); this.activeRun = undefined; this.finishWaiters(run.id); this.publish();
        }
      }
    } finally { this.pumping = false; }
  }
  private checkRun(task: AdvancedTaskRecord, run: AdvancedTaskRun) {
    if (run.status === 'stopping' || this.disposed) throw new RunStopped('高级任务已停止；完整中间帧已保留。');
  }
  private submittedStageConfigs(task: AdvancedTaskRecord, plan: RunPlan, fromRunId?: string): AdvancedOptimizationStageConfig[] {
    const settings = this.deps.projectNetDispersion?.();
    return this.rawStageConfigs(task).map((config, index) => {
      if (config.method.backend !== 'net') return config;
      const draftDispersion = config.method.options.dispersion;
      const prior = plan.forceRecalculate || draftDispersion !== undefined ? undefined : this.matchingStageRecipe(task, config, index, fromRunId);
      const dispersion = prior?.backend === 'net' ? prior.options.dispersion
        : dispersionForNewNetRun(config.method.options.method, draftDispersion ?? settings);
      const { dispersion: _ignored, netRecipeVersion: _draftVersion, netSolvation, ...options } = config.method.options;
      const medium = appliedNetSolvation(netSolvation);
      const netRecipeVersion = prior?.backend === 'net' ? prior.options.netRecipeVersion : 1;
      return { ...config, method: { ...config.method, options: { ...options, ...(dispersion && { dispersion }),
        ...(medium && { netSolvation: medium }), ...(netRecipeVersion && { netRecipeVersion }) } } };
    });
  }
  private matchingStageRecipe(task: AdvancedTaskRecord, config: AdvancedOptimizationStageConfig, index: number, fromRunId?: string) {
    const effective = (method: AdvancedOptimizationMethod) => method.backend === 'net'
      ? this.calculationMethodKey({ ...method, options: { ...method.options, dispersion: undefined } })
      : this.calculationMethodKey(method);
    const target = effective(config.method);
    const runs = fromRunId ? task.runs.filter(run => run.id === fromRunId) : [...task.runs].reverse();
    return runs.flatMap(run => run.stages).find(stage => stage.index === index && stage.configurationId === config.id &&
      stage.configuration && effective(stage.configuration.method) === target)?.configuration?.method;
  }
  private stageConfigs(task: AdvancedTaskRecord): AdvancedOptimizationStageConfig[] {
    return this.submittedStageConfigs(task, { stageIndex: 0 });
  }
  private rawStageConfigs(task: AdvancedTaskRecord): AdvancedOptimizationStageConfig[] {
    if (task.spec.kind === 'conformer-search') return task.spec.search.stages;
    if (task.spec.kind === 'sampling' || task.spec.kind === 'docking') return task.spec.optimizationStages;
    if (task.spec.kind === 'path' || task.spec.kind === 'singlepoint' && task.spec.backend === 'net') return [];
    return [{ id: task.spec.kind, method: task.spec.kind === 'singlepoint' ? { backend: 'xtb', options: task.spec.options } : task.spec.method,
      advanceCount: 1, checkpointAfter: false }];
  }
  private reusableCalculation(task: AdvancedTaskRecord, config: AdvancedOptimizationStageConfig, input: CandidateInput) {
    for (const prior of [...task.runs].reverse()) for (const stage of [...prior.stages].reverse()) {
      if (stage.configurationId !== config.id || !stage.configuration || this.calculationMethodKey(stage.configuration.method) !== this.calculationMethodKey(config.method)) continue;
      const result = stage.results.find(row => (!stage.adoptionError || this.hasProjectResultContinuation(task,stage)&&stage.projectResultContinuation!.completedCandidateIds.includes(row.candidateId)) && row.candidateId === input.candidateId && row.status === 'completed' && row.frameId
        && this.findFrame(task, row.frameId) && this.sameInput({candidateId:row.candidateId,source:row.originalInput??row.input},input));
      if (result && (config.method.backend !== 'net' || matchesCurrentConformerNetModel(config.method.options.method,
        input.source.structure.multiplicity!, result.sharedOptimization?.provenance))) return { result, runId: prior.id };
    }
  }
  private interruptedCalculation(task:AdvancedTaskRecord,config:AdvancedOptimizationStageConfig,input:CandidateInput,excludeRunId:string) {
    for(const prior of [...task.runs].reverse())for(const stage of [...prior.stages].reverse()){
      if(prior.id===excludeRunId||stage.configurationId!==config.id||!stage.configuration||this.calculationMethodKey(stage.configuration.method)!==this.calculationMethodKey(config.method))continue;
      const result=stage.results.find(result=>(!stage.adoptionError||this.hasProjectResultContinuation(task,stage)&&stage.projectResultContinuation!.discardedCandidateIds.includes(result.candidateId))&&result.status!=='completed'&&this.sameInput({candidateId:result.candidateId,source:result.originalInput??result.input},input));
      if(!result)continue;
      const last=[...prior.frames].reverse().find(frame=>frame.stageId===stage.id&&frame.candidateId===input.candidateId&&frame.kind==='intermediate'&&(!result.sessionId||frame.sessionId===result.sessionId));
      return{result,source:last?.source??result.input,runId:prior.id};
    }
  }
  private completedWorkflowStage(task:AdvancedTaskRecord,config:AdvancedOptimizationStageConfig,inputs:CandidateInput[],collectionId:string,revision:number) {
    const state=task.conformerWorkflow?.stages.find(state=>state.stageId===config.id&&state.valid&&state.completed
      &&state.inputCollectionId===collectionId&&state.inputCollectionRevision===revision);
    if(!state)return;
    const run=task.runs.find(run=>run.id===state.producerRunId),stage=run?.stages.find(stage=>stage.id===state.stageRunId);
    if(!run||!stage||stage.status!=='completed'||stage.adoptionError||!stage.clustering||!stage.configuration
      ||stage.inputCollectionId!==collectionId||stage.inputCollectionRevision!==revision||this.stageConfigKey(stage.configuration)!==state.configKey
      ||this.comparableStageKey(task,stage.configuration,stage.index)!==this.comparableStageKey(task,config,stage.index)
      ||stage.inputs?.length!==inputs.length||stage.results.length!==inputs.length||new Set(stage.results.map(result=>result.candidateId)).size!==inputs.length
      ||!same(stage.inputCandidateIds,inputs.map(input=>input.candidateId)))return;
    if(!inputs.every((input,index)=>{const old=stage.inputs![index];return this.sameInput(old,input)&&same(old.source.ref,input.source.ref)
      &&same(old.source.stamp,input.source.stamp)&&old.source.structure.charge===input.source.structure.charge&&old.source.structure.multiplicity===input.source.structure.multiplicity;}))return;
    const inputById=new Map(inputs.map(input=>[input.candidateId,input]));
    if(!stage.results.every(result=>{const input=inputById.get(result.candidateId);return input&&this.sameInput(input,{candidateId:result.candidateId,
      source:result.originalInput??result.input, ...(input.preparationError&&result.status==='failed'?{preparationError:result.error}:{})});}))return;
    const results=stage.results.filter(result=>result.status==='completed'),resultById=new Map(results.map(result=>[result.candidateId,result]));
    const frameIds=new Set([...task.guessFrames,...task.runs.flatMap(run=>run.frames)].map(frame=>frame.id));
    if(!results.every(result=>result.frameId&&frameIds.has(result.frameId))
      ||!same(state.resultFrameIds,results.map(result=>result.frameId))
      ||!same(state.promotedFrameIds,stage.promotedCandidateIds.map(id=>resultById.get(id)?.frameId)))return;
    return{run,stage,state};
  }
  private publishStageResults(task:AdvancedTaskRecord,run:AdvancedTaskRun,stage:AdvancedStageRun,completed:boolean):void {
    if(!task.conformerWorkflow||!stage.configuration)return;
    const workflow=task.conformerWorkflow,old=workflow.stages.find(value=>value.stageId===stage.configurationId),ids=new Set(stage.inputCandidateIds);
    const valid=stage.results.filter(result=>ids.has(result.candidateId)&&result.status==='completed'&&result.frameId&&this.findFrame(task,result.frameId));
    if(old&&old.stageRunId!==stage.id){workflow.history??=[];if(!workflow.history.some(value=>value.stageRunId===old.stageRunId))workflow.history.push(structuredClone(old));}
    workflow.revision++;
    const frameId=(candidateId:string)=>valid.find(result=>result.candidateId===candidateId)?.frameId;
    const currentConfiguration=this.stageConfigs(task).find(config=>config.id===stage.configurationId);
    const state={stageId:stage.configurationId??stage.configuration.id,configKey:this.stageConfigKey(stage.configuration),inputCollectionId:stage.inputCollectionId??'source',collectionId:stage.collectionId??`${task.id}:stage-${stage.configuration.id}:representatives`,producerRunId:run.id,stageRunId:stage.id,valid:completed&&!!currentConfiguration&&this.comparableStageKey(task,currentConfiguration,stage.index)===this.comparableStageKey(task,stage.configuration,stage.index),completed,revision:workflow.revision,
      inputFrameIds:(stage.inputs??[]).flatMap(input=>input.source.ref.frameId?[input.source.ref.frameId]:[]),inputCollectionRevision:stage.inputCollectionRevision,resultFrameIds:valid.map(result=>result.frameId!),
      representativeFrameIds:completed?stage.clustering?.groups.flatMap(group=>group.clusters.flatMap(cluster=>frameId(cluster.representative.candidateId)?[frameId(cluster.representative.candidateId)!]:[]))??valid.map(result=>result.frameId!):[],
      promotedFrameIds:completed?stage.promotedCandidateIds.flatMap(id=>frameId(id)?[frameId(id)!]:[]):[],progress:stage.progress??{total:stage.inputCandidateIds.length,completed:valid.length,interrupted:0,failed:stage.results.filter(result=>result.status!=='completed').length,succeeded:valid.length,discarded:stage.results.filter(result=>result.status!=='completed').length,pending:Math.max(0,stage.inputCandidateIds.length-stage.results.length)}};
    workflow.stages=[...workflow.stages.filter(value=>value.stageId!==state.stageId),state];
    if(workflow.inputSemantics===2){const configs=this.stageConfigs(task),index=configs.findIndex(config=>config.id===state.stageId);for(const downstream of workflow.stages)if(configs.findIndex(config=>config.id===downstream.stageId)>index)downstream.valid=false;}
  }
  private publishMixedCandidates(task: AdvancedTaskRecord, frames: AdvancedResultFrame[], producerRunId?: string, append = false) {
    const workflow = task.conformerWorkflow!;
    const ids=frames.map(frame=>frame.id),changed=!same(workflow.candidateSet?.frameIds??[],ids);
    if(changed)workflow.revision++;
    workflow.candidateSet = { id: `${task.id}-candidates`, revision:changed?workflow.revision:workflow.candidateSet?.revision??workflow.revision,frameIds:ids,producerRunId,valid:frames.length>0 };
    if(!changed)return;
    for (const stage of workflow.stages) {
      stage.valid = false;stage.completed=false;
      if(stage.stageId===this.stageConfigs(task)[0]?.id&&stage.progress)stage.progress={...stage.progress,total:ids.length,pending:Math.max(0,ids.length-stage.progress.completed-stage.progress.interrupted-stage.progress.failed)};
      if (!append) { stage.representativeFrameIds = []; stage.promotedFrameIds = []; }
    }
  }
  private attachSamplingOrigin(frame: AdvancedResultFrame, run: AdvancedTaskRun) {
    const mixed = run.mixedSampling!, definition = mixed.definition;
    frame.samplingOrigin = { initialGuessId: mixed.initialGuessId, cardId: definition.cards[mixed.currentCardIndex].id,
      batchId:mixed.batchId,segmentId:mixed.currentSegmentId,cardRevision:this.task(run.taskId).mixedSampling?.batches?.find(batch=>batch.id===mixed.batchId)?.cards[mixed.currentCardIndex]?.configurationRevision,
      source: mixed.source, protectedAtomIds:[...(run.protection??resolveConformerProtection(mixed.source,definition)).restorationAtomIds],
      protection:run.protection??resolveConformerProtection(mixed.source,definition)};
  }
  private mixedCardOptions(options: AdvancedSamplingTaskOptions, definition: AdvancedMixedSamplingDefinition,source:AdvancedFrameSource): AdvancedSamplingTaskOptions {
    return conformerSamplingProtectionOptions(options,definition,source).options;
  }
  private async rebuildMixedCandidates(task:AdvancedTaskRecord,run:AdvancedTaskRun):Promise<void> {
    const accepted:AdvancedResultFrame[]=[],mixed=run.mixedSampling!;
    let completed=true;
    mixed.deduplicationCompleted=undefined;mixed.deduplicationProcessed=0;mixed.deduplicationTotal=0;
    const draft = task.mixedSampling!.draft, periodic = isPeriodic(task.spec.source.structure);
    mixed.deduplication={enabled:draft.deduplicationEnabled!==false,rmsdAngstrom:draft.dedupRmsdAngstrom??.01};
    const frozenAtomIds = periodic ? effectiveSharedFreezes(mixed.source.constraints).frozenAtomIds : undefined;
    const dedupKey = JSON.stringify([draft.deduplicationEnabled !== false, draft.dedupRmsdAngstrom ?? .01,
      ...(frozenAtomIds ? [frozenAtomIds.slice().sort()] : [])]);
    const reuseSealed=task.mixedSampling!.lastDeduplicationKey===dedupKey;
    for(const batch of this.ensureSamplingBatches(task)){
      if(batch.source.structure.charge!==task.spec.source.structure.charge||batch.source.structure.multiplicity!==task.spec.source.structure.multiplicity)continue;
      if(batch.sealed&&reuseSealed){accepted.push(...batch.mergedFrameIds.map(id=>this.findFrame(task,id)!).filter(Boolean));continue;}
      const merged:string[]=[];
      for(const card of batch.cards){
        const candidates=card.frameIds.map(id=>this.findFrame(task,id)!).filter(Boolean);
        let result:SamplingDeduplicationResult;
        try{result=!candidates.length||draft.deduplicationEnabled===false?{acceptedIndices:candidates.map((_,index)=>index),processed:candidates.length,completed:true}:await this.background(run,{kind:'deduplicate',candidates:candidates.map(frame=>frame.source.structure),retained:accepted.map(frame=>frame.source.structure),threshold:draft.dedupRmsdAngstrom??.01,frozenAtomIds});}
        catch(error){result={acceptedIndices:candidates.map((_,index)=>index),processed:0,completed:false};mixed.deduplicationCompleted=false;run.error=`有效轨迹已保留，汇总去重未完成：${message(error)}`;}
        completed=completed&&result.completed;if(!completed)mixed.deduplicationCompleted=false;
        mixed.deduplicationProcessed+=result.processed;mixed.deduplicationTotal+=candidates.length;
        card.mergedFrameIds=result.acceptedIndices.map(index=>candidates[index].id);card.accepted=card.mergedFrameIds.length;card.duplicates=card.frameIds.length-card.accepted;
        accepted.push(...result.acceptedIndices.map(index=>candidates[index]));merged.push(...card.mergedFrameIds);
      }
      batch.mergedFrameIds=merged;
    }
    task.budget.maxCandidates=Math.max(task.budget.maxCandidates,accepted.length);
    mixed.deduplicationCompleted=completed;
    task.mixedSampling!.lastDeduplicationKey=completed?dedupKey:undefined;
    this.publishMixedCandidates(task,accepted,run.id,true);
    const batch=this.ensureSamplingBatches(task).find(batch=>batch.id===mixed.batchId)!;
    mixed.cards=batch.cards.map(card=>({id:card.id,status:card.status,error:card.error,generated:card.generated,duplicates:card.duplicates,coreRejected:card.coreRejected,accepted:card.accepted,frameIds:[...card.mergedFrameIds],sampling:card.sampling}));
    mixed.generated=batch.cards.reduce((sum,card)=>sum+card.generated,0);mixed.accepted=batch.mergedFrameIds.length;mixed.duplicates=batch.cards.reduce((sum,card)=>sum+card.duplicates,0);mixed.coreRejected=batch.cards.reduce((sum,card)=>sum+card.coreRejected,0);
    this.publish();
  }
  private async executeMixedSampling(task: AdvancedTaskRecord, run: AdvancedTaskRun): Promise<void> {
    const mixed=run.mixedSampling!,batch=this.ensureSamplingBatches(task).find(batch=>batch.id===mixed.batchId);
    if(!batch||batch.sealed)throw new Error('当前采样批次已封存或不存在。');
    let failure:unknown;
    for(let index=0;index<batch.cards.length;index++){
      this.checkRun(task,run);mixed.currentCardIndex=index;const state=batch.cards[index],card=state.configuration;
      if(!samplingCardNeedsWork(state)){state.status='completed';mixed.cards[index].status='completed';continue;}
      state.status='running';state.error=undefined;mixed.cards[index].status='running';run.sampling=undefined;this.publish();
      const firstFrame=run.frames.length;let segment:AdvancedSamplingSegment|undefined,execution:AdvancedMixedSamplingExecution|undefined;
      try{
        if(card.kind==='sampling'){
          const options=this.mixedCardOptions(card.sampling,batch.definition,batch.source),remaining=mixedCardTargetTimeFs(card)-state.completedTimeFs,dt=options.dtFs??2;
          const previous=state.segments.at(-1),last=previous?.frameIds.at(-1),start=last?this.findFrame(task,last)?.source:undefined;
          segment={id:`${run.id}-card-${index+1}-segment-${state.segments.length+1}`,runId:run.id,source:start??batch.source,targetTimeFs:remaining,completedTimeFs:0,completedTimeBeforeFs:state.completedTimeFs,frameIds:[],candidateFrameIds:[],status:'running'};
          state.segments.push(segment);mixed.currentSegmentId=segment.id;
          execution={cardId:card.id,cardRevision:state.configurationRevision,segmentId:segment.id,source:segment.source.ref,kind:'sampling',status:'running',
            frameIds:segment.frameIds,candidateFrameIds:segment.candidateFrameIds};
          mixed.executions?.push(execution);
          if(options.operation==='md')options.molecularMD={...options.molecularMD,durationFs:remaining};
          else if(options.operation==='metadynamics')options.metadynamics={...options.metadynamics,durationFs:remaining};
          else options.sphericalMD={...options.sphericalMD,durationFs:remaining};
          options.maxSteps = Math.round(remaining / dt);
          options.maxEvaluations = getConformerSamplingCapability({ ...options, structure: batch.source.structure }).driver === 'native-xtb-md'
            ? options.maxSteps + 2 : options.maxSteps + 1;
          const requested={...options,...(['md','metadynamics'].includes(options.operation)?{segment:{id:segment.id,...(previous?{previousSegmentId:previous.id}:{}),completedStepsBefore:Math.round(state.completedTimeFs/dt)}}:{})};
          await this.executeSampling(task,run,segment.source,requested,execution);
          segment.status='completed';
          execution.status='completed';
        }else{
          const snapshot=createConformerSnapshot(batch.source.structure,batch.source.ref,{frozenAtomIds:[],coordinates:[]});
          const constraints=structuredClone(batch.source.constraints);constraints.enabled=true;constraints.frozenAtomIds=[...(run.protection??resolveConformerProtection(batch.source,batch.definition)).restorationAtomIds];
          const protectedSnapshot=createConformerSnapshot(batch.source.structure,batch.source.ref,constraints);
          let generationSegment=0;
          do {
          const prior=state.guesses;
          mixed.currentSegmentId=`${run.id}-card-${index+1}-generate-${++generationSegment}`;
          execution={cardId:card.id,cardRevision:state.configurationRevision,segmentId:mixed.currentSegmentId,source:batch.source.ref,kind:'conformer-search',status:'running'};
          mixed.executions?.push(execution);
          const firstGuess=run.frames.length;
          const options={limits:{...card.search.samplingLimits,maxCandidates:Math.max(task.budget.maxCandidates,mixedCardTargetCount(card)),maxAtoms:snapshot.structure.atoms.length},clashPolicy:card.search.clashPolicy,
            countMode:'received' as const,protection:{snapshot:protectedSnapshot,manualAxisBonds:card.search.torsions.filter(row=>row.torsion.origin==='manual').map(row=>[row.torsion.atomIds[1],row.torsion.atomIds[2]] as [string,string])},
            ...(prior?.continuation?{resume:{continuation:prior.continuation,accepted:prior.guesses}}:{})};
          const guesses=await this.background<NonNullable<AdvancedTaskRecord['guesses']>>(run,{kind:'generate',snapshot,entries:card.search.torsions,quantity:card.search.quantity,options});
          const oldIds=new Set(prior?.guesses.map(guess=>guess.id)??[]);
          for(const guess of guesses.guesses){if(oldIds.has(guess.id))continue;
            assertConformerGeometryProtected(protectedSnapshot,guess.structure,options.protection.manualAxisBonds);
            const frame=this.makeFrame(task,run,card.id,`${batch.id}-${card.id}-v${state.configurationRevision}-${guess.id}`,guess.structure,'guess',batch.source,undefined,undefined,undefined,{collectionId:`${batch.id}:${card.id}`,sourceFrameIndex:guess.attempt});
            this.attachSamplingOrigin(frame,run);
            frame.samplingOrigin!.discreteTorsions=guess.torsions.flatMap(row=>row.pointIndex!==undefined&&row.pointCount!==undefined?[{atomIds:[...row.atomIds] as [string,string,string,string],pointIndex:row.pointIndex,pointCount:row.pointCount,targetDegrees:row.targetDegrees}]:[]);
            run.frames.push(frame);state.frameIds.push(frame.id);
          }
          state.guesses=guesses;state.torsionContinuation=guesses.continuation;state.coreRejected=guesses.rejected.coreProtection??0;state.exhausted=guesses.stopReason==='combination-space-exhausted';
          execution.candidateFrameIds=run.frames.slice(firstGuess).map(frame=>frame.id);
          execution.generation={attempts:guesses.attempts-(prior?.attempts??0),received:execution.candidateFrameIds.length,
            coreRejected:(guesses.rejected.coreProtection??0)-(prior?.rejected.coreProtection??0),stopReason:guesses.stopReason};
          execution.status=isStopping(run)?'stopped':'completed';
          if(state.exhausted&&state.frameIds.length<mixedCardTargetCount(card))state.error=`允许的组合已耗尽；本卡有效${state.frameIds.length}/${mixedCardTargetCount(card)}帧。`;
          if(isStopping(run))break;
          if(samplingCardNeedsWork(state)&&guesses.attempts<=(prior?.attempts??0))throw new Error('二面角遍历未前进，已保留完整游标；未自动重复尝试同一组合。');
          this.publishProgress();
          }while(samplingCardNeedsWork(state));
        }
        state.status=samplingCardNeedsWork(state)?'stopped':'completed';
      }catch(error){
        const stopped=isStopping(run)||error instanceof RunStopped;state.status=stopped?'stopped':'failed';state.error=message(error);if(segment)segment.status=state.status;
        if(execution){execution.status=state.status;execution.error=state.error;}if(!stopped)failure??=error;
      }finally{
        if(segment){
          const frames=run.frames.slice(firstFrame).filter(frame=>frame.process?.kind==='sampling');segment.frameIds=frames.map(frame=>frame.id);segment.candidateFrameIds=frames.filter(frame=>frame.kind==='sampled-candidate').map(frame=>frame.id);
          segment.completedTimeFs=Math.max(0,...frames.map(frame=>frame.process?.kind==='sampling'?frame.process.data.timeFs:0));state.completedTimeFs=(segment.completedTimeBeforeFs??0)+segment.completedTimeFs;
          if(execution){execution.frameIds=segment.frameIds;execution.candidateFrameIds=segment.candidateFrameIds;execution.completedTimeFs=segment.completedTimeFs;}
          for(const id of segment.candidateFrameIds)if(!state.frameIds.includes(id))state.frameIds.push(id);state.sampling=run.sampling?structuredClone(run.sampling):undefined;
          if(segment.status==='completed'&&!samplingCardNeedsWork(state))state.status='completed';
        }
        state.generated=state.frameIds.length;state.receivedFrameCount=state.generated;state.accepted=state.mergedFrameIds.length;
        mixed.cards[index]={id:state.id,status:state.status,error:state.error,generated:state.generated,duplicates:state.duplicates,coreRejected:state.coreRejected,accepted:state.accepted,frameIds:[...state.mergedFrameIds],sampling:state.sampling};this.publish();
      }
      if(isStopping(run)){await this.rebuildMixedCandidates(task,run);await this.conformerResultsReady(task);throw new RunStopped('采样已终止；完整有效前缀和分卡进度已保留。');}
    }
    await this.rebuildMixedCandidates(task,run);
    await this.conformerResultsReady(task);
    this.checkRun(task,run);
    if(failure){
      const candidates=task.conformerWorkflow?.candidateSet;
      if(!candidates?.valid||!candidates.frameIds.length)throw failure;
      const summary=`部分采样卡失败；已保留 ${candidates.frameIds.length} 个有效候选，可继续优化。${message(failure)}`;
      run.error=run.error?`${run.error}\n${summary}`:summary;
    }
    run.status='checkpoint';run.checkpoint={kind:'sampling',nextStageIndex:0};
  }
  private async execute(task: AdvancedTaskRecord, run: AdvancedTaskRun, plan: RunPlan) {
    await this.settleCacheReleases();
    if (task.mixedSampling && plan.intent === 'sampling') {
      if(plan.reorganizeOnly){await this.rebuildMixedCandidates(task,run);await this.conformerResultsReady(task);this.checkRun(task,run);run.status='checkpoint';run.checkpoint={kind:'sampling',nextStageIndex:0};}
      else await this.executeMixedSampling(task, run);return;
    }
    if (task.spec.kind === 'path') { await this.executePath(task, run); return; }
    if (task.spec.kind === 'singlepoint' && task.spec.backend === 'net') { await this.executeNetSinglepoint(task, run, task.spec.options); return; }
    if (plan.electronic) {
      const result = structuredClone(plan.electronic.result); result.reusedFromRunId = run.fromRunId; result.error = undefined;
      const stage: AdvancedStageRun = { id: `${run.id}-stage-1`, index: 0, status: 'running', inputCandidateIds: [result.candidateId], results: [], promotedCandidateIds: [] };
      result.stageId = stage.id; run.stages.push(stage); stage.results.push(result); run.results.push(result);
      this.electronicPending.set(run.id, { ...plan.electronic, result });
      await this.deliverElectronic(task, run, { ...plan.electronic, result }); stage.status = 'completed'; return;
    }
    let inputs = plan.inputs;
    if (plan.intent === 'sampling' && task.spec.kind === 'conformer-search' && task.guesses) {
      const candidate = task.conformerWorkflow!.candidateSet;
      if (!candidate?.valid) throw new Error('没有有效柔性键初猜。');
      candidate.producerRunId = run.id; run.status = 'checkpoint'; run.checkpoint = { kind: 'guesses', nextStageIndex: 0 }; return;
    }
    if (task.spec.kind === 'docking' && plan.intent !== 'stage' && plan.intent !== 'batch') {
      if (plan.dockingFromRunId) {
        const origin = this.run(task, plan.dockingFromRunId);
        if (!origin.docking?.acceptedCompletion && !origin.docking?.acceptedSearchCheckpoint) throw new Error('缺少已完成且映射核对的aISS候选来源。');
        run.docking = { ...structuredClone(origin.docking), reusedFromRunId: origin.id }; inputs ??= this.dockedInputs(task, origin);
      } else {
        inputs = await this.executeDocking(task, run);
        this.setCandidateSet(task, inputs.map(input => this.findFrame(task, input.source.ref.frameId!)!), run.id);
        if (task.spec.checkpointAfterDocking || plan.intent === 'sampling') { run.status = 'checkpoint'; run.checkpoint = { kind: 'docking', nextStageIndex: 0 }; return; }
      }
    }
    if (task.spec.kind === 'sampling' && plan.intent !== 'stage' && plan.intent !== 'batch') {
      if (plan.samplingFromRunId) {
        const origin = this.run(task, plan.samplingFromRunId);
        if (!origin.sampling?.acceptedCompletion) throw new Error('缺少已完成的无回填采样来源。');
        run.sampling = { ...structuredClone(origin.sampling), reusedFromRunId: origin.id };
        inputs ??= this.sampledInputs(task, origin);
      } else {
        try { inputs = await this.executeSampling(task, run, task.spec.source, run.sourceConfiguration?.kind === 'sampling' ? run.sourceConfiguration.sampling : undefined); }
        catch (error) {
          const prefix = (run.sampling?.candidateFrameIds ?? []).map(id => this.findFrame(task, id)!).filter(Boolean);
          if (prefix.length) this.setCandidateSet(task, prefix, run.id);
          throw error;
        }
        this.setCandidateSet(task, inputs.map(input => this.findFrame(task, input.source.ref.frameId!)!), run.id);
        await this.conformerResultsReady(task);
        if (task.spec.checkpointAfterSampling || plan.intent === 'sampling') { run.status = 'checkpoint'; run.checkpoint = { kind: 'sampling', nextStageIndex: 0 }; return; }
      }
    }
    if (task.spec.kind === 'conformer-search' && !task.guesses) {
      // Internal generation uses the already captured task. No current/activation guard.
      const s = task.spec, snapshot = createConformerSnapshot(s.source.structure, s.source.ref, s.source.constraints);
      const guesses = await this.background<NonNullable<AdvancedTaskRecord['guesses']>>(run, { kind: 'generate', snapshot, entries: s.search.torsions, quantity: s.search.quantity, options: {
        limits: { ...s.search.samplingLimits, maxCandidates: task.budget.maxCandidates, maxAtoms: snapshot.structure.atoms.length }, clashPolicy: s.search.clashPolicy } });
      if (task.usage.retainedFrames + guesses.guesses.length > task.budget.maxRetainedFrames
        || task.usage.retainedCoordinates + guesses.guesses.length * s.source.structure.atoms.length > task.budget.maxRetainedCoordinates) throw new Error('初猜集合超过完整帧保留预算，未发布部分集合。');
      const frames = guesses.guesses.map(g => this.makeFrame(task, undefined, 'guesses', g.id, g.structure, 'guess', s.source));
      task.guessFrames.push(...frames); this.setCandidateSet(task, frames, run.id);
      task.guesses = guesses; this.publish();
      this.checkRun(task, run);
      if (s.search.checkpointAfterGuesses || plan.intent === 'sampling') { run.status = 'checkpoint'; run.checkpoint = { kind: 'guesses', nextStageIndex: 0 }; return; }
    }
    inputs ??= task.spec.kind === 'conformer-search' ? (task.conformerWorkflow!.candidateSet?.frameIds.map(id => this.findFrame(task, id)!) ?? task.guessFrames).map(f => ({ candidateId: f.candidateId, source: f.source }))
      : [{ candidateId: 'source', source: task.spec.source }];
    const configs = plan.configurations??this.stageConfigs(task);
    if(!plan.inputs&&task.conformerWorkflow?.inputSemantics===2){
      const selected=this.workflowStageInput(task,plan.stageIndex,plan.optimizationSource);inputs=selected.inputs;
      plan={...plan,inputSelection:selected.selection,inputCollectionId:selected.collectionId,inputCollectionRevision:selected.revision};
    }
    let inputCollectionId = plan.inputCollectionId ?? task.conformerWorkflow?.candidateSet?.id ?? 'source';
    let inputCollectionRevision=plan.inputCollectionRevision??task.conformerWorkflow?.candidateSet?.revision??0;
    // Reopened collections have scientific assets but no prepared view cache.
    // Settle their owner preparation before any optimization can claim a lease.
    // The Shell reuses prepared collections by their stable result signature.
    await this.conformerResultsReady(task);
    for (let index = plan.stageIndex; index < configs.length && index <= (plan.endStageIndex ?? configs.length); index++) {
      this.checkRun(task, run);
      let inputSelection=index===plan.stageIndex?plan.inputSelection:undefined;
      if(index>plan.stageIndex&&task.conformerWorkflow?.inputSemantics===2){
        const selected=this.optimizationClusterInputs(task,configs[index-1].id,configs[index].inputClusterCount!,plan.optimizationSource);
        inputs=selected.inputs;inputCollectionId=selected.selection.collectionId;inputCollectionRevision=selected.selection.collectionRevision;inputSelection=selected.selection;
      } else if (index > plan.stageIndex && plan.optimizationSource) {
        inputs = inputs.map(input => this.nextOptimizationInput(task, input, plan.optimizationSource!));
      }
      if (!inputs.length || inputs.length > task.budget.maxCandidates) throw new Error('没有有效级次输入或输入数量超过候选预算。');
      const config = configs[index],completed=!plan.forceRecalculate&&!plan.reclusterOnly?this.completedWorkflowStage(task,config,inputs,inputCollectionId,inputCollectionRevision):undefined;
      if(completed){
        // Keep the scientific collection's original owner/revision and frame
        // IDs. This new run is only a receipt for explicit preparation/reuse.
        const id=`${run.id}-stage-${index+1}`,succeeded=completed.stage.results.filter(result=>result.status==='completed').length;
        const { batchId: _batchId, batchProgress: _batchProgress, batchCandidateIds: _batchCandidateIds, ...completedStage } = completed.stage;
        const stage:AdvancedStageRun={...completedStage,id,results:completed.stage.results.map(result=>({...result,stageId:id,reusedFromRunId:completed.run.id})),
          progress:completed.stage.progress?{...completed.stage.progress,actualGpuBatchWidth:undefined,
            startedAt:this.now(),baselineSucceeded:succeeded,baselineDiscarded:completed.stage.results.length-succeeded,elapsedMs:0,etaMs:0}:undefined};
        const pendingIndex=run.stages.findIndex(item=>item.index===index);if(pendingIndex>=0)run.stages[pendingIndex]=stage;else run.stages.push(stage);
        run.results.push(...stage.results);await this.conformerResultsReady(task,stage.id);
        await this.releaseAdoptedBatch(completed.stage);
        this.checkRun(task,run);
        inputs=this.promotedInputs(task,stage);inputCollectionId=completed.state.collectionId;inputCollectionRevision=completed.state.revision??inputCollectionRevision;
        if(!inputs.length)return;
        if(!plan.intent&&config.checkpointAfter&&index+1<configs.length){run.status='checkpoint';run.checkpoint={kind:'stage',nextStageIndex:index+1};return;}
        continue;
      }
      const stage: AdvancedStageRun = { id: `${run.id}-stage-${index + 1}`, index, status: 'running',
        inputs:this.snapshotCandidateInputs(inputs),inputSelection,inputCollectionRevision,configurationId: config.id, inputCollectionId, collectionId: task.mixedSampling ? `${task.id}:stage-${config.id}:representatives` : `${run.id}:stage-${index + 1}:representatives`,
        configuration: structuredClone(config), inputCandidateIds: inputs.map(i => i.candidateId), results: [], promotedCandidateIds: [] };
      const pendingIndex = run.stages.findIndex(item => item.index === index);
      if (pendingIndex >= 0) run.stages[pendingIndex] = stage; else run.stages.push(stage);
      this.publish();
      const stageInputs = inputs, ordered = new Map(stageInputs.map((input, ordinal) => [input.candidateId, ordinal]));
      const pendingInputs:CandidateInput[]=[];
      for(const input of stageInputs){
        if (input.preparationError) {
          stage.results.push({candidateId:input.candidateId,stageId:stage.id,input:input.source,originalInput:input.source,status:'failed',error:input.preparationError});
          continue;
        }
        const recovery=plan.projectRecovery&&index===plan.stageIndex;
        const recovered=recovery?plan.projectRecovery!.reuse.find(row=>row.result.candidateId===input.candidateId):undefined;
        const cached=recovery?recovered?.result.status==='completed'?recovered:undefined:!plan.forceRecalculate?this.reusableCalculation(task,config,input):undefined;
        if(cached)stage.results.push({...cached.result,stageId:stage.id,reusedFromRunId:cached.runId,originalInput:input.source});
        else{
          const discarded=recovery?recovered:!plan.forceRecalculate?this.interruptedCalculation(task,config,input,run.id):undefined;
          if(discarded&&(task.spec.kind==='sampling'||task.spec.kind==='conformer-search')){
            stage.results.push({...discarded.result,stageId:stage.id,reusedFromRunId:discarded.runId,originalInput:input.source});
          }else pendingInputs.push(input);
        }
      }
      run.results=[...run.results.filter(result=>result.stageId!==stage.id),...stage.results];
      this.updateStageProgress(task,stage);this.publishStageResults(task,run,stage,false);this.publish();
      const pooled = ['conformer-search', 'sampling', 'docking'].includes(task.spec.kind);
      const parallel = pooled && this.deps.optimizationScheduling !== 'serial' && (!!this.deps.resolveResources || this.deps.optimizationScheduling === 'parallel') && stageInputs.length > 1;
      const effective = this.deps.resolveResources?.().effective;
      const threads = config.method.backend === 'net'
        ? config.method.options.device === 'gpu' ? (typeof config.method.options.netGpuBatchLimit === 'number' ? config.method.options.netGpuBatchLimit : 8) : 1
        : (config.method.backend === 'xtb' ? config.method.options.resourceOverrides?.xtbBatchParallelism : undefined)
          ?? effective?.xtbBatchParallelism ?? effective?.threads ?? (config.method.backend === 'xtb' ? config.method.options.threads : 1);
      const width = parallel ? Math.min(threads, Math.max(1,pendingInputs.length)) : 1;
      let cursor = 0, failure: unknown;
      const worker = async () => {
        while (cursor < pendingInputs.length && !failure && run.status !== 'stopping') {
          const input = pendingInputs[cursor++];
          try {
            this.checkRun(task, run);
            const conformer=task.spec.kind==='sampling'||task.spec.kind==='conformer-search';
            const interrupted=!conformer&&!plan.forceRecalculate?this.interruptedCalculation(task,config,input,run.id):undefined;
            const result=await this.calculate(task,run,stage,interrupted?{...input,source:interrupted.source}:this.executionCandidate(task,stage,input),config.method,pooled);
            if(conformer&&result.status==='stopped')result.status='failed';
            result.originalInput=input.source;
            stage.results=stage.results.filter(row=>row.candidateId!==input.candidateId);stage.results.push(result);stage.results.sort((a,b)=>ordered.get(a.candidateId)!-ordered.get(b.candidateId)!);
            run.results = [...run.results.filter(row => row.stageId !== stage.id), ...stage.results];
            const stageFrames = run.frames.filter(frame => frame.stageId === stage.id);
            stageFrames.sort((a, b) => ordered.get(a.candidateId)! - ordered.get(b.candidateId)!);
            run.frames = [...run.frames.filter(frame => frame.stageId !== stage.id), ...stageFrames];
            stage.resultRevision=(stage.resultRevision??0)+1;this.updateStageProgress(task,stage);this.publish();
            if (isStopping(run)||result.status==='stopped') { stage.status = 'stopped'; failure = new RunStopped('高级任务已停止；停止项未标为收敛。'); }
          } catch (error) { failure ??= error; }
        }
      };
      // Host admission owns the native group lease and partitions the grant.
      // Await every submitted child before letting this stage/run finish.
      if(!plan.reclusterOnly){
        if((task.spec.kind==='sampling'||task.spec.kind==='conformer-search')&&this.deps.conformerBatchBridge)await this.executeBatchStage(task,run,stage,pendingInputs,config.method);
        else await Promise.all(Array.from({ length: width }, worker));
      }
      stage.results.sort((a,b)=>ordered.get(a.candidateId)!-ordered.get(b.candidateId)!);
      run.results=[...run.results.filter(result=>result.stageId!==stage.id),...stage.results];
      if (failure || isStopping(run)) {
        stage.status = 'stopped';
        this.publishStageResults(task, run, stage, false);
        await this.prepareAdoptedStage(task, stage);
        if (failure) throw failure;
        this.checkRun(task, run);
      }
      this.checkRun(task, run);
      const conformer = ['conformer-search', 'sampling', 'docking'].includes(task.spec.kind);
      if (conformer) {
        try { await this.clusterStage(task, run, stage, config); }
        catch (error) { this.publishStageResults(task, run, stage, false); throw error; }
        inputs = this.promotedInputs(task, stage);
      } else {
        if (stage.results[0]?.status !== 'completed') { stage.status = 'failed'; throw new Error(stage.results[0]?.error ?? '高级任务没有有效完成结果。'); }
        if (stage.results[0].electronic?.status === 'retained' && stage.results[0].error) { stage.status = 'failed'; throw new Error(stage.results[0].error); }
        stage.promotedCandidateIds = [stage.results[0].candidateId];
      }
      const formallyCompleted = !plan.reclusterOnly || !!plan.reclusterCompleted && stage.results.length === stage.inputCandidateIds.length;
      this.settleStage(task, run, stage, config, formallyCompleted);
      if (task.conformerWorkflow && stage.clustering) {
        const state = task.conformerWorkflow.stages.find(state => state.stageId === config.id)!;
        inputCollectionId = state.collectionId;
        inputCollectionRevision = state.revision ?? inputCollectionRevision;
      }
      await this.prepareAdoptedStage(task, stage);
      this.publish();
      if (conformer && !stage.clustering?.groups.length) return;
      if(plan.reclusterOnly){if(!formallyCompleted)run.status='stopped';return;}
      if (!plan.intent && config.checkpointAfter && index + 1 < configs.length) { run.status = 'checkpoint'; run.checkpoint = { kind: 'stage', nextStageIndex: index + 1 }; return; }
    }
  }
  private methodLabel(method: AdvancedOptimizationMethod) { return method.backend === 'xtb' ? XTB_METHOD_LABELS[method.options.method] : method.backend === 'net' ? method.options.method : method.forcefield; }
  private async clusterStage(task: AdvancedTaskRecord, run: AdvancedTaskRun, stage: AdvancedStageRun,
    config: AdvancedOptimizationStageConfig): Promise<void> {
    const frames = new Map(run.frames.map(frame => [frame.id, frame]));
    const records: ConformerOptimizationResult[] = stage.results.map(result => {
      const frame = result.frameId ? frames.get(result.frameId) ?? this.findFrame(task, result.frameId) : undefined;
      return { candidateId: result.candidateId, source: { documentId: result.input.ref.documentId, revision: result.input.ref.revision,
        frameId: result.input.ref.frameId, sourceId: result.input.ref.sourceId }, structure: frame?.source.structure ?? result.input.structure,
        identity: result.identity ?? { method: this.methodLabel(config.method), solvent: 'none', charge: task.spec.source.structure.charge!, multiplicity: task.spec.source.structure.multiplicity! },
        constraints: result.input.constraints, converged: result.status === 'completed', energyHartree: result.energyHartree ?? null, failureReason: result.error };
    });
    stage.clustering = await this.background<NonNullable<AdvancedStageRun['clustering']>>(run,
      { kind: 'cluster', records, policy: { ...config.clustering, maxRecords: Math.max(task.budget.maxCandidates, records.length) } }, true, stage.id);
    if (!stage.clustering.groups.length && stage.results.every(result => result.status !== 'completed')) return;
    if (stage.clustering.groups.length !== 1) throw Error('级次产生多个不可比科学身份，未混排晋级。');
    const group = stage.clustering.groups[0];
    const selected = selectConformerRepresentatives(group, task.conformerWorkflow?.inputSemantics === 2 ? group.clusters.length : config.advanceCount ?? 1);
    stage.promotedCandidateIds = selected.map(result => result.representativeCandidateId);
  }
  private settleStage(task: AdvancedTaskRecord, run: AdvancedTaskRun, stage: AdvancedStageRun,
    config: AdvancedOptimizationStageConfig, completed: boolean): void {
    stage.status = completed ? 'completed' : 'stopped';
    const valid = stage.results.filter(result => result.status === 'completed').length;
    const actual = stage.promotedCandidateIds.length;
    const reason = completed && stage.clustering && !valid ? '全部候选已丢弃。'
      : config.advanceCount !== undefined && actual < config.advanceCount ? '有效收敛结果归簇后的不同代表少于目标晋级数。' : undefined;
    stage.outcome = { processed: stage.results.length, valid, failed: stage.results.length - valid,
      target: config.advanceCount ?? stage.inputs?.length ?? 0, actual, ...(reason ? { reason } : {}) };
    if (stage.clustering) this.publishStageResults(task, run, stage, completed);
  }
  private async prepareAdoptedStage(task: AdvancedTaskRecord, stage: AdvancedStageRun): Promise<void> {
    await this.conformerResultsReady(task, stage.id);
    await this.releaseAdoptedBatch(stage);
  }
  private async conformerResultsReady(task:AdvancedTaskRecord,stageId?:string):Promise<void> {
    if(task.conformerWorkflow&&this.deps.onConformerResultsReady){
      // Preparation checks the public task/source/collection identity again
      // after awaiting its work. Commit the terminal collection before that
      // boundary, so the guard observes the same revision as the request.
      const run=this.activeRun?.task===task?this.activeRun.run:undefined;
      if(run)run.backgroundProgress={phase:'prepare-results',stageId,completed:0,total:null};
      this.publish();
      const started = this.now();
      let firstCompleted = 0;
      let firstCompletedAt: number | undefined;
      try {
        await this.deps.onConformerResultsReady(this.state.tasks.find(value=>value.id===task.id)!, (completed,total) => {
          if (!run || this.activeRun?.run !== run || run.backgroundProgress?.phase !== 'prepare-results') return;
          if (run.backgroundProgress.completed === completed && run.backgroundProgress.total === total) return;
          const elapsedMs = Math.max(0, this.now() - started);
          if (firstCompletedAt === undefined) {
            firstCompletedAt = elapsedMs;
            firstCompleted = completed;
          }
          const advanced = completed - firstCompleted;
          const etaMs = completed === total ? 0 : advanced > 0
            ? Math.max(0, elapsedMs - firstCompletedAt) / advanced * (total - completed)
            : null;
          run.backgroundProgress = {phase:'prepare-results',stageId,completed,total,elapsedMs,etaMs};
          const progress = this.snapshot(run.backgroundProgress);
          this.state = frozen({...this.state,tasks:this.state.tasks.map(previous => previous.id !== task.id ? previous : {
            ...previous,runs:previous.runs.map(value => value.id !== run.id ? value : {...value,backgroundProgress:progress}),
          })});
          for (const listener of this.listeners) listener();
        });
      }
      finally{if(run){run.backgroundProgress=undefined;this.publish();}}
    }
  }
  private updateStageProgress(task:AdvancedTaskRecord,stage:AdvancedStageRun,values?:Partial<NonNullable<AdvancedStageRun['progress']>>):void {
    const succeeded=stage.results.filter(result=>result.status==='completed').length,discarded=stage.results.length-succeeded;
    const previous=stage.progress,startedAt=previous?.startedAt??this.now(),baselineSucceeded=previous?.baselineSucceeded??succeeded,baselineDiscarded=previous?.baselineDiscarded??discarded;
    const elapsedMs=Math.max(0,this.now()-startedAt),delta=succeeded-baselineSucceeded+discarded-baselineDiscarded;
    stage.progress={total:stage.inputCandidateIds.length,completed:succeeded,interrupted:0,failed:discarded,succeeded,discarded,running:0,pending:Math.max(0,stage.inputCandidateIds.length-succeeded-discarded),
      startedAt,baselineSucceeded,baselineDiscarded,elapsedMs,etaMs:delta>0?elapsedMs/delta*(stage.inputCandidateIds.length-succeeded-discarded):null,
      ...(previous?.actualGpuBatchWidth===undefined?{}:{actualGpuBatchWidth:previous.actualGpuBatchWidth}),...values};
    const state=task.conformerWorkflow?.stages.find(state=>state.stageRunId===stage.id);if(state)state.progress={...stage.progress};
  }
  private batchIdentity(task: AdvancedTaskRecord, run: AdvancedTaskRun, stage: AdvancedStageRun): ConformerBatchIdentity {
    return { taskId: task.id, runId: run.id, stageId: stage.id, revision: stage.inputCollectionRevision ?? 0 };
  }
  private executionCandidate(task:AdvancedTaskRecord,stage:AdvancedStageRun,input:CandidateInput):CandidateInput {
    const resumeId=stage.resumeFrameIds?.[input.candidateId];
    if(!resumeId)return input;
    const frame=this.findFrame(task,resumeId);
    if(!frame||frame.candidateId!==input.candidateId||frame.kind!=='intermediate')throw Error('继续优化所需的未收敛来源帧已不可用。');
    return {...input,source:frame.source};
  }
  private batchOptimizationRequest(task: AdvancedTaskRecord, run: AdvancedTaskRun, stage: AdvancedStageRun,
    input: CandidateInput, method: Exclude<AdvancedOptimizationMethod, { backend: 'forcefield' }>,
    memoryBudgetBytes?: number): NonNullable<ConformerBatchInput['request']> {
    const resources = { threads: 1, ...(memoryBudgetBytes === undefined ? {} : { memoryBudgetBytes }) };
    const runPool = { stageId: stage.id, candidateId: input.candidateId };
    if (method.backend === 'net') {
      const { device, dispersion, netSolvation, netRecipeVersion, ...netOptions } = method.options;
      const request = this.request(task, run, input, { ...netOptions, ...resources, solvent: 'none',
        internalConstraintsConfirmed: !!method.options.internalConstraintsConfirmed }, true);
      return { backend: 'net', request: { ...request, optimizationPool: runPool, device, ...(dispersion && { dispersion }),
        ...(netRecipeVersion ? { netRecipeVersion } : {}), ...(netSolvation ? { netSolvation: appliedNetSolvation(netSolvation) } : {}),
        ...(netOptions.netGpuBatchLimit === undefined ? {} : { netGpuBatchLimit: netOptions.netGpuBatchLimit }) } };
    }
    const request = this.request(task, run, input, { ...method.options, ...resources }, true);
    const ffModel = request.method === 'gfnff' && isPeriodic(request.structure)
      ? createPesFfModel(`${task.id}-fixed-cell-ff`, task.spec.source.structure, request.charge, request.structure.multiplicity!)
      : undefined;
    return { backend: 'xtb', request: { ...request, optimizationPool: runPool,
      ...(method.options.resourceOverrides ? { resourceOverrides: { ...method.options.resourceOverrides } } : {}),
      ...(ffModel ? { ffModel } : {}) } };
  }
  private async executeBatchStage(task: AdvancedTaskRecord, run: AdvancedTaskRun, stage: AdvancedStageRun,
    inputs: CandidateInput[], method: AdvancedOptimizationMethod): Promise<void> {
    if (!inputs.length) return;
    if (method.backend === 'forcefield') throw Error('此优化方法已停用。');
    this.checkRun(task, run);
    const bridge = this.deps.conformerBatchBridge!, resources = this.deps.resolveResources?.();
    const identity = this.batchIdentity(task, run, stage);
    const baselineSucceeded = stage.results.filter(row => row.status === 'completed').length;
    const baselineDiscarded = stage.results.length - baselineSucceeded;
    stage.batchCandidateIds = inputs.map(input => input.candidateId);
    const { batchId } = await bridge.begin({ identity, total: inputs.length, method, resources });
    stage.batchId = batchId;
    const active: NonNullable<AdvancedController['activeBatch']> = { runId: run.id, batchId };
    this.activeBatch = active;
    let sequence = -1, settled: ConformerBatchProgress | undefined, cleaningUp = false;
    let finish!: (progress: ConformerBatchProgress) => void;
    const terminal = new Promise<ConformerBatchProgress>(resolve => { finish = resolve; });
    const accept = (event: ConformerBatchProgress) => {
      if (!matchesConformerBatch(event, batchId, identity, inputs.length) || event.seq <= sequence) return;
      sequence = event.seq;
      this.updateStageProgress(task, stage, {
        succeeded: baselineSucceeded + event.succeeded, discarded: baselineDiscarded + event.discarded,
        completed: baselineSucceeded + event.succeeded, failed: baselineDiscarded + event.discarded,
        pending: event.pending, running: event.running, elapsedMs: event.elapsedMs, etaMs: event.etaMs,
        actualGpuBatchWidth: method.backend==='net'&&method.options.device==='gpu'?event.actualGpuBatchWidth:undefined,
      });
      this.publishProgress();
      if (event.phase === 'stopped' && !cleaningUp) run.status = 'stopping';
      if (isConformerBatchTerminal(event)) finish(event);
    };
    const commandReceipt = (event: ConformerBatchProgress) => {
      if (!matchesConformerBatch(event, batchId, identity, inputs.length)) throw new ConformerBatchIntegrityError('后台批回执归属或统计不符。');
      accept(event);
      return event;
    };
    const unsubscribe = bridge.onProgress(accept);
    try {
      const encoder = new TextEncoder(), packetBytes = 8 * 1024 * 1024;
      let deferredInput: { entry: ConformerBatchInput; bytes: number } | undefined;
      for (let offset = 0; offset < inputs.length && !isStopping(run);) {
        const packet: ConformerBatchInput[] = [];
        const turnStarted = performance.now();
        let bytes = 2;
        while (offset + packet.length < inputs.length && packet.length < 32) {
          if (packet.length && performance.now() - turnStarted >= 16) break;
          if (!deferredInput) {
            const input = inputs[offset + packet.length];
            const execution = this.executionCandidate(task, stage, input);
            // The host encodes the canonical JSON. Keep the sealed frame as a
            // shared reference through IPC and include both sources only on a resume.
            const request = this.batchOptimizationRequest(task, run, stage, execution, method, resources?.effective.memoryBudgetBytes);
            const entry = { ...execution, ...(execution.source === input.source ? {} : { originalInput: input.source }), request };
            deferredInput = { entry, bytes: encoder.encode(JSON.stringify(entry)).length };
          }
          if (packet.length && bytes + deferredInput.bytes + 1 > packetBytes) break;
          bytes += deferredInput.bytes + (packet.length ? 1 : 0);
          packet.push(deferredInput.entry);
          deferredInput = undefined;
        }
        const receipt = await bridge.upload(batchId, { offset, inputs: packet });
        offset += packet.length;
        if (receipt.received !== offset) throw new ConformerBatchIntegrityError('后台批注册候选数量不符。');
        if (offset < inputs.length && !isStopping(run)) await new Promise<void>(resolve => setTimeout(resolve, 0));
      }
      if (!isStopping(run)) commandReceipt(await bridge.seal(batchId));
      if (isStopping(run)) {
        const stopped = commandReceipt(await bridge.stop(batchId));
        if (stopped.phase !== 'stopped' || stopped.succeeded || stopped.discarded || stopped.running)
          throw new ConformerBatchIntegrityError('后台批未能确认原生提交前停止。');
        return;
      }
      // Register Stop only after start has been invoked. Before this point the
      // registration loop owns cancellation, including an outstanding begin.
      const starting = bridge.start(batchId);
      let stopping: Promise<ConformerBatchProgress> | undefined;
      active.stop = () => stopping ??= bridge.stop(batchId).then(commandReceipt);
      commandReceipt(await starting);
      settled = await terminal;
      this.recordBatchTerminal(task, run, stage, settled);
      await this.adoptBatchResults(task, run, stage, inputs, settled, resources);
    } catch (error) {
      if (!settled) {
        cleaningUp = true;
        try {
          const stopped = commandReceipt(await (active.stop?.() ?? bridge.stop(batchId)));
          if (isConformerBatchTerminal(stopped) && stopped.succeeded + stopped.discarded + stopped.running > 0) {
            settled = stopped;
            this.recordBatchTerminal(task, run, stage, settled);
          }
        } catch (stopError) {
          throw Error(`${message(error)}；后台批停止尚未确认：${message(stopError)}`);
        }
      }
      if (!settled) throw error;
      this.retainBatchAdoptionError(task, run, stage, error);
      await this.conformerResultsReady(task, stage.id);
      throw Error(`后台规范结果接管失败，已保留规范结果 ${batchId}：${message(error)}`);
    } finally {
      unsubscribe();
      if (this.activeBatch === active) this.activeBatch = undefined;
    }
    if (settled.phase === 'error') {
      // All readable results are already accepted. Keep the underlying
      // execution failure and its canonical records as separate evidence.
      this.publishStageResults(task, run, stage, false);
      await this.conformerResultsReady(task, stage.id);
      throw Error(settled.error?.message ?? '后台批任务失败。');
    }
  }
  private recordBatchTerminal(task: AdvancedTaskRecord, run: AdvancedTaskRun, stage: AdvancedStageRun, settled: ConformerBatchProgress): void {
    // Legacy snapshots with an adoption error have already charged their
    // terminal native jobs. A reload only verifies and adopts their records.
    if (!stage.batchProgress && !stage.adoptionError) {
      task.usage.nativeJobs += settled.succeeded + settled.discarded;
      run.subjobCount += settled.succeeded + settled.discarded;
    }
    stage.batchProgress = settled;
  }
  private async adoptBatchResults(task: AdvancedTaskRecord, run: AdvancedTaskRun, stage: AdvancedStageRun,
    inputs: readonly CandidateInput[], settled: ConformerBatchProgress, resources = settled.requestedResources): Promise<void> {
    const inputsById = new Map(inputs.map(input => [input.candidateId, input]));
    const resultsById = new Map(stage.results.map(result => [result.candidateId, result]));
    const framesById = new Map(run.frames.map(frame => [frame.id, frame]));
    const resourceCandidates = new Set(run.resourceRequests?.filter(row => row.stageId === stage.id).map(row => row.candidateId));
    const method = stage.configuration!.method;
    if (method.backend === 'forcefield') throw new ConformerBatchIntegrityError('此优化方法已停用。');
    let changed = false;
    try {
      await readConformerBatch(this.deps.conformerBatchBridge!, settled, inputs.map(input => input.candidateId), entry => {
        const input = inputsById.get(entry.candidateId)!;
        const execution=this.executionCandidate(task,stage,input);
        const existing = resultsById.get(entry.candidateId);
        const recordedRequest = entry.request?.request;
        const expectedRequest = entry.status !== 'pending'
          ? this.batchOptimizationRequest(task, run, stage, execution, method, resources?.effective.memoryBudgetBytes ?? recordedRequest?.memoryBudgetBytes).request
          : undefined;
        const result = validateConformerBatchEntry(entry, execution.source, stage.id, method, expectedRequest,input.source);
        if (existing) {
          const frame = existing.frameId ? framesById.get(existing.frameId) : undefined;
          if (!result || existing.status !== result.status || !same(existing.originalInput ?? existing.input, input.source)
            || (existing.failureCode && existing.failureCode !== result.failureCode)
            || (existing.diagnosticWarning && !same(existing.diagnosticWarning,result.diagnosticWarning))
            || (result.structure && (!frame || frame.candidateId !== entry.candidateId || frame.stageId !== stage.id
              || !same(frame.source.structure.atoms, result.structure!.atoms) || graphFingerprint(frame.source.structure) !== graphFingerprint(result.structure!)
              || existing.energyHartree !== result.energyHartree || !same(existing.identity, result.identity) || !same(existing.metadata, result.metadata)
              || !same(existing.sharedOptimization,result.sharedOptimization))))
            throw new ConformerBatchIntegrityError('已接管的候选与保留终态不一致。');
          if (!existing.failureCode && result.failureCode) { existing.failureCode = result.failureCode; changed = true; }
          if (!existing.diagnosticWarning && result.diagnosticWarning) { existing.diagnosticWarning = result.diagnosticWarning; changed = true; }
          return;
        }
        if (!result) return;
        const { structure, ...record } = result;
        if (structure) {
          const frame = this.makeFrame(task, run, stage.id, entry.candidateId, structure, record.status==='unconverged'?'intermediate':'optimized', execution.source, record.sessionId, undefined, record.energyHartree);
          run.frames.push(frame);
          record.frameId = frame.id;
          const grant = entry.result?.resourceGrant;
          if (grant && resources && !resourceCandidates.has(entry.candidateId)) {
            (run.resourceRequests ??= []).push({ stageId: stage.id, candidateId: entry.candidateId,
              configured: structuredClone(resources), requested: structuredClone(grant.requested), actualThreads: grant.threads, actualGrant: structuredClone(grant) });
            resourceCandidates.add(entry.candidateId);
          }
        }
        stage.results.push(record);
        resultsById.set(entry.candidateId, record);
        changed = true;
      });
    } finally {
      if (changed) {
        const order = new Map(stage.inputCandidateIds.map((id, ordinal) => [id, ordinal]));
        stage.results.sort((a, b) => order.get(a.candidateId)! - order.get(b.candidateId)!);
        const stageFrames = run.frames.filter(frame => frame.stageId === stage.id).sort((a, b) => order.get(a.candidateId)! - order.get(b.candidateId)!);
        run.frames = [...run.frames.filter(frame => frame.stageId !== stage.id), ...stageFrames];
        run.results = [...run.results.filter(result => result.stageId !== stage.id), ...stage.results];
        stage.resultRevision = (stage.resultRevision ?? 0) + 1;
      }
      this.updateStageProgress(task, stage, {
        running: 0, pending: settled.pending, elapsedMs: settled.elapsedMs, etaMs: settled.pending ? null : 0,
        ...(settled.actualGpuBatchWidth===undefined?{}:{actualGpuBatchWidth:settled.actualGpuBatchWidth}),
      });
    }
  }
  private retainBatchAdoptionError(task: AdvancedTaskRecord, run: AdvancedTaskRun, stage: AdvancedStageRun, error: unknown): void {
    const batchId = stage.batchProgress!.batchId;
    stage.adoptionError = { code: 'BATCH_RESULT_ADOPTION_FAILED', batchId,
      kind: error instanceof ConformerBatchIntegrityError ? 'integrity' : 'read', message: message(error) };
    if (stage.status !== 'completed') {
      stage.status = 'failed';
      this.publishStageResults(task, run, stage, false);
    }
  }
  private async releaseAdoptedBatch(stage: AdvancedStageRun): Promise<void> {
    if (!stage.batchId) return;
    const batchId = stage.batchId;
    const receipt = await this.deps.conformerBatchBridge!.destroy(batchId);
    if (!receipt.destroyed) {
      if (!receipt.retained || receipt.cleanupWarning?.code !== 'CONFORMER_BATCH_CLEANUP_FAILED')
        throw Error('规范结果已接管，后台批句柄尚未确认释放。');
      stage.batchCleanupWarning = { batchId, code: 'CONFORMER_BATCH_CLEANUP_FAILED', message: receipt.cleanupWarning.message };
    } else {
      delete stage.batchCleanupWarning;
    }
    delete stage.batchId;
    delete stage.batchProgress;
    delete stage.batchCandidateIds;
  }
  private retainedBatchInputs(stage: AdvancedStageRun): CandidateInput[] {
    const stageInputs = stage.inputs ?? [];
    const reused = new Set(stage.results.filter(result => result.reusedFromRunId).map(result => result.candidateId));
    const ids = stage.batchCandidateIds ?? stageInputs.filter(input => !reused.has(input.candidateId)).map(input => input.candidateId);
    const inputById = new Map(stageInputs.map(input => [input.candidateId, input]));
    if (!ids.length || new Set(ids).size !== ids.length || ids.some(id => !inputById.has(id) || reused.has(id)))
      throw new ConformerBatchIntegrityError('当前级缺少可验证的原始注册候选。');
    return ids.map(id => inputById.get(id)!);
  }
  private async ownedRetainedBatch(task: AdvancedTaskRecord, run: AdvancedTaskRun, stage: AdvancedStageRun,
    inputs: readonly CandidateInput[]): Promise<ConformerBatchProgress> {
    const bridge = this.deps.conformerBatchBridge, batchId = stage.adoptionError?.batchId;
    if (!bridge || !batchId || !stage.configuration || !terminalStatuses.has(run.status)
      || task.conformerWorkflow?.stages.find(state => state.stageId === stage.configurationId)?.stageRunId !== stage.id)
      throw Error('当前级没有归属已确认的保留批。');
    const progress = await bridge.restore(batchId);
    const previous = stage.batchProgress;
    if (!matchesConformerBatch(progress, batchId, this.batchIdentity(task, run, stage), inputs.length)
      || !isConformerBatchTerminal(progress) || progress.running !== 0
      || previous && (progress.phase !== previous.phase || progress.succeeded !== previous.succeeded
        || progress.discarded !== previous.discarded || progress.pending !== previous.pending))
      throw new ConformerBatchIntegrityError('保留批的来源、归属或终态统计无法核对。');
    return progress;
  }
  async canReloadConformerBatch(taskId: string, runId: string, stageId: string): Promise<boolean> {
    try {
      const task = this.task(taskId), run = this.run(task, runId), stage = run.stages.find(row => row.id === stageId);
      if (this.disposed || !stage || this.busy(task) || this.hasProjectResultContinuation(task,stage)) return false;
      await this.ownedRetainedBatch(task, run, stage, this.retainedBatchInputs(stage));
      return !this.disposed && this.tasks.get(taskId) === task && !this.busy(task);
    } catch { return false; }
  }
  isConformerBatchReloading(taskId?: string): boolean { return !!taskId && this.batchReloads.has(taskId); }
  reloadConformerBatch(taskId: string, runId: string, stageId: string): Promise<void> {
    const active = this.batchReloads.get(taskId);
    if (active?.stageId === stageId) return active.completion;
    const task = this.conformerTask(taskId), run = this.run(task, runId), stage = run.stages.find(row => row.id === stageId);
    if (!stage) throw Error('保留批所属优化级不存在。');
    if(this.hasProjectResultContinuation(task,stage))throw Error('本级已显式从项目内结果继续；旧批报错与原始记录保留。');
    if (!stage.adoptionError) return Promise.resolve();
    const completion = Promise.resolve().then(async () => {
      try {
        const inputs = this.retainedBatchInputs(stage);
        const progress = await this.ownedRetainedBatch(task, run, stage, inputs);
        this.recordBatchTerminal(task, run, stage, progress);
        await this.adoptBatchResults(task, run, stage, inputs, progress);
        const config = stage.configuration!;
        if (progress.phase === 'completed') {
          if (!stage.clustering) await this.clusterStage(task, run, stage, config);
          this.settleStage(task, run, stage, config, true);
        } else {
          stage.status = progress.phase === 'stopped' ? 'stopped' : 'failed';
          this.publishStageResults(task, run, stage, false);
        }
        if (progress.phase === 'error') {
          await this.conformerResultsReady(task, stage.id);
        } else {
          stage.batchId = progress.batchId;
          await this.prepareAdoptedStage(task, stage);
        }
        delete stage.adoptionError;
        run.error = progress.error?.message;
        run.status = progress.phase === 'error' ? 'failed' : run.stages.every(row => row.status === 'completed') ? 'completed' : 'stopped';
      } catch (error) {
        if (stage.batchProgress) this.retainBatchAdoptionError(task, run, stage, error);
        else stage.adoptionError = { ...stage.adoptionError!, message: message(error) };
        throw error;
      }
    }).finally(() => { this.batchReloads.delete(taskId); this.publish(); });
    this.batchReloads.set(taskId, { stageId, completion });
    this.publish();
    return completion;
  }
  private promotedInputs(task: AdvancedTaskRecord, stage: AdvancedStageRun): CandidateInput[] {
    return stage.promotedCandidateIds.map(candidateId => {
      const result = stage.results.find(r => r.candidateId === candidateId && r.status === 'completed');
      const frame = result?.frameId ? this.findFrame(task, result.frameId) : undefined;
      if (!frame) throw new Error('晋级代表缺少完整来源帧。');
      return { candidateId, source: frame.source };
    });
  }
  private inputsForStage(task: AdvancedTaskRecord, run: AdvancedTaskRun, index: number): CandidateInput[] {
    const fixed=run.stages.find(stage=>stage.index===index)?.inputs;if(fixed)return fixed.map(input=>({...input}));
    if (index === 0) return task.spec.kind === 'docking' ? this.dockedInputs(task, run) : task.spec.kind === 'sampling' ? this.sampledInputs(task, run) : task.spec.kind === 'conformer-search' ? task.guessFrames.map(f => ({ candidateId: f.candidateId, source: f.source }))
      : [{ candidateId: 'source', source: task.spec.source }];
    const prior = run.stages.find(s => s.index === index - 1);
    if (prior) return this.promotedInputs(task, prior);
    if (run.fromRunId) return this.inputsForStage(task, this.run(task, run.fromRunId), index);
    throw new Error('不能恢复缺少谱系的级次输入。');
  }
  private findFrame(task: AdvancedTaskRecord, id: string) { return task.guessFrames.find(f => f.id === id) ?? task.runs.flatMap(r => r.frames).find(f => f.id === id); }
  private validateSamplingRoute(options: AdvancedSamplingTaskOptions, source: AdvancedFrameSource): void {
    const periodic = isPeriodic(source.structure);
    const capability = getConformerSamplingCapability({ ...options, periodic });
    const { method } = options;
    const net = isPesNetMethod(method);
    if (periodic && !net && !source.structure.cell?.pbc.every(Boolean)) throw new Error('固定晶胞 xTB 构象采样需要 XYZ 周期，请改用周期 NET。');
    const netMethods: readonly string[] = periodic ? NET_PERIODIC_SAMPLING_METHODS : NET_SAMPLING_METHODS;
    if ((net ? !netMethods.includes(method) || options.operation !== 'md' || !['cpu', 'gpu'].includes(options.device ?? '')
      : options.device !== undefined)
      || options.integrator !== undefined && options.integrator !== capability.integrator
      || !net && !CONFORMER_SAMPLING_CAPABILITIES.implementedMethods.includes(method)
      || capability.driver !== 'native-xtb-md' && capability.driver !== 'ase-bussi')
      throw new Error('当前构象采样方法或驱动不可用。');
    if (net && options.solvation) {
      const medium = checkedNetSolvation(options.solvation);
      if (!medium || !netMethodSupportsSolvation(method, periodic)) throw new Error('当前构象采样方法或周期条件不支持该NET溶剂。');
      appliedNetSolvation(medium);
    }
    if (capability.driver === 'ase-bussi' && (options.nativeProtection || options.coreProtection
      || options.method === 'gxtb' || options.dtFs !== undefined && options.dtFs !== 2))
      throw new Error('ASE 普通 MD 需要可用的计算方法、2 fs 步长和精确冻结定义。');
    if (periodic && (capability.driver !== 'ase-bussi' || options.operation !== 'md' || options.sphere || options.nativeProtection
      || options.coreProtection || options.solvation))
      throw new Error('固定晶胞构象搜索使用气相设置下的 ASE 普通 MD、已定义的 XYZ 和 B/A/D 冻结。');
  }
  private validateRouteOptions(options: { threads: number; maxSteps: number; maxEvaluations: number }) {
    if (![options.threads, options.maxSteps, options.maxEvaluations].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('路径/采样资源必须显式、有限且为有效正值。');
  }
  private reserveRoute(task: AdvancedTaskRecord, run: AdvancedTaskRun, _legacyConfiguredSeconds?: number) {
    this.checkRun(task, run);
    if (this.activeJobs.size || this.activeRoute) throw new Error('高级控制器原生槽尚未关闭。');
    if (task.usage.nativeJobs >= task.budget.maxNativeJobs) throw new Error('累计原生子作业预算已耗尽。');
    task.usage.nativeJobs++; run.subjobCount++; return { sessionId: this.nextSession() };
  }
  private routeCallbacks<E>(task: AdvancedTaskRecord, run: AdvancedTaskRun, onEvent: (event: E) => void) {
    return { onEvent, onIgnored: () => { this.state = { ...this.state, ignoredEvents: this.state.ignoredEvents + 1 }; this.publish(); },
      onProtocolError: (error: Error) => { run.error = error.message; run.status = 'stopping'; run.stopReason ??= 'route-protocol-or-budget'; this.publish(); } };
  }
  private processStage(task: AdvancedTaskRecord, prior: readonly { stageId: string }[], stageId: string) {
    if (prior.some(e => e.stageId === stageId)) return;
    if (task.spec.kind==='path')task.budget.maxProcessStages=Math.max(task.budget.maxProcessStages,task.usage.processStages+1);
    if (task.usage.processStages >= task.budget.maxProcessStages) throw new Error('原生过程阶段预算已耗尽。');
    task.usage.processStages++;
  }
  private retainPathFrame(task: AdvancedTaskRecord, run: AdvancedTaskRun, request: AdvancedPathRequest, sessionId: string, raw: AdvancedPathFrameData) {
    const data = routePayload(raw);let index=this.pathFrameIndex.get(sessionId);if(!index){index=new Map();this.pathFrameIndex.set(sessionId,index);}
    const existing = index.get(data.frameIndex);
    if (existing) { if (!same(existing.process!.data, data)) throw new Error('路径终态帧与已保留完整帧冲突。'); return existing; }
    const count = index.size;
    if (data.frameIndex !== count) throw new Error('路径帧源编号不连续，不能伪补中间帧。');
    const structure = validatePathFrame(request, data);
    const kind = data.role === 'initial-path' ? 'path-preview' : data.role === 'candidate' ? 'ts-candidate' : data.role === 'point-result' ? 'path-point' : 'path-optimizer';
    const candidateId = data.pointIndex === undefined ? data.imageIndex === undefined ? data.stageId : `${data.stageId}-image-${data.imageIndex}` : `scan-point-${data.pointIndex}`;
    const frame = this.makeFrame(task, run, data.stageId, candidateId, structure, kind, task.spec.source, sessionId, undefined, undefined,
      { collectionId: `${run.id}:${data.collectionId}`, sourceFrameIndex: data.frameIndex });
    frame.process = { kind: 'path', data }; run.frames.push(frame);index.set(data.frameIndex,frame);this.publishProgress(); return frame;
  }
  private dockedInputs(task: AdvancedTaskRecord, run: AdvancedTaskRun): CandidateInput[] {
    if (!run.docking?.acceptedCompletion && !run.docking?.acceptedSearchCheckpoint) throw new Error('aISS没有完整有效候选来源，不能启动无偏优化。');
    const kind = run.docking.acceptedSearchCheckpoint ? 'docking-screened' : 'docking-refined';
    return (run.docking.acceptedSearchCheckpoint ? run.docking.screenedFrameIds : run.docking.refinedFrameIds).map(id => {
      const frame = this.findFrame(task, id);
      if (!frame || frame.kind !== kind) throw new Error('aISS候选完整来源缺失。');
      return { candidateId: frame.candidateId, source: frame.source };
    });
  }
  private async executeDocking(task: AdvancedTaskRecord, run: AdvancedTaskRun): Promise<CandidateInput[]> {
    if (task.spec.kind !== 'docking') throw new Error('aISS任务身份不符。');
    const spec = task.spec, settings = dockingSettings(spec.docking), count = settings.refinement.candidateCount;
    const sourcePair = spec.fragments ? prepareSameFrameDocking(spec.source, spec.fragments).sources : [spec.source, spec.partnerSource!] as const;
    if (!sourcePair[1]) throw new Error('对接第二来源缺失。');
    const atomCount = sourcePair.reduce((n, source) => n + source.structure.atoms.length, 0);
    if (task.usage.retainedFrames + 2 * count > task.budget.maxRetainedFrames
      || task.usage.retainedCoordinates + 2 * count * atomCount > task.budget.maxRetainedCoordinates) throw new Error('aISS两姿态集合超过剩余完整帧保留预算，未提交或静默抽样。');
    const resources = this.captureResources(run, 'aiss', 'source-pair');
    const owned = this.reserveRoute(task, run, spec.docking.maxWallTimeSeconds); if (resources) resources.sessionId = owned.sessionId;
    const request: AissRequest = { ...settings, schema: 1, operation: 'aiss-docking', stamp: structuredClone(spec.source.stamp),
      ...(resources ? resources.requested : {}),
      runIdentity: { taskId: task.id, runId: run.id }, sources: sourcePair.map(source => ({
        stamp: structuredClone(source.stamp), structure: advancedFrameWorkingCopy(source), charge: 0 as const, uhf: 0 as const,
      })) as AissRequest['sources'] };
    run.docking = { phaseEvents: [], acceptedCompletion: false, sourceRefs: [structuredClone(sourcePair[0].ref), structuredClone(sourcePair[1].ref)],
      sourceAtomMapping: [], screenedFrameIds: [], refinedFrameIds: [] };
    const callbacks = this.routeCallbacks(task, run, (event: AissEvent) => {
      if (event.event === 'progress') {
        if (!['monomer-precomputation', 'screening', 'stack-search', 'angular-search', 'genetic-search', 'native-refinement'].includes(event.phase) || event.evaluations !== null
          || task.usage.processStages >= task.budget.maxProcessStages) throw new Error('aISS过程阶段身份或累计预算无效。');
        task.usage.processStages++; run.docking!.phaseEvents.push(event); this.publish();
      }
    });
    const session = startOwnedDocking(this.deps.aissBridge!, request, owned.sessionId, callbacks);
    this.activeRoute = { info: { taskId: task.id, runId: run.id, sessionId: owned.sessionId, stageId: 'aiss', candidateId: 'source-pair' },
      stop: () => session.stop().catch(error => { run.error = `aISS停止尚未确认，原生槽继续保留：${message(error)}`; this.publish(); throw error; }) }; this.publish();
    try {
      const { event, protocolError } = await session.terminal;
      if (event.event !== 'completed' && event.event !== 'search-checkpoint') {
        run.docking.terminal = event;
        if (run.status === 'stopping' || event.event === 'stopped') throw new RunStopped(protocolError ?? 'aISS已停止，没有接受原生候选为收敛结果。');
        throw new Error(protocolError ?? event.error.message);
      }
      let combined: Structure;
      try { combined = event.event === 'search-checkpoint' ? validateDockingSearchCheckpoint(request, event) : validateDockingCompletion(request, event); }
      catch (error) { run.docking.rejectedCompletion = { reason: message(error), diagnosticDirectory: event.diagnosticDirectory, artifacts: structuredClone(event.artifacts) }; throw error; }
      run.docking.terminal = event; run.docking.sourceAtomMapping = structuredClone(event.sourceAtomMapping);
      const scientificStructure = (structure: Structure): Structure => !spec.fragments ? structure : {
        ...structure, atoms: structure.atoms.map((atom, index) => {
          const originalId = event.sourceAtomMapping[index].sourceAtomId, original = spec.source.structure.atoms.find(a => a.id === originalId)!;
          return { ...structuredClone(original), x: atom.x, y: atom.y, z: atom.z };
        }), sourceAtomIds: event.sourceAtomMapping.map(row => row.sourceAtomId),
      };
      const scienceCombined = scientificStructure(combined);
      const parent = captureAdvancedFrame(scienceCombined, { ...spec.source.ref, taskId: task.id, runId: run.id, stageId: 'aiss', collectionId: `${run.id}:source-pair`, frameId: `${run.id}-source-pair` },
        { ...spec.source.stamp, graphFingerprint: graphFingerprint(scienceCombined), coordinatesFingerprint: coordinatesFingerprint(scienceCombined), constraintsFingerprint: JSON.stringify({ frozenAtomIds: [], coordinates: [] }) }, `${automaticStem(sourcePair[0].label)}-${automaticStem(sourcePair[1].label)}-model`);
      const retain = (kind: 'docking-screened' | 'docking-refined', data: import('./docking-contracts').AissScreenedPose | import('./docking-contracts').AissRefinedCandidate, index: number) => {
        const structure = scientificStructure(routeStructure(combined, data.coordinates, []));
        assertBuilderStereoPreserved(scienceCombined, structure);
        const frame = this.makeFrame(task, run, 'aiss', `${kind}-${index + 1}`, structure, kind, parent, owned.sessionId, undefined, undefined,
          { collectionId: `${run.id}:${kind}`, sourceFrameIndex: index });
        frame.parentRef = structuredClone(spec.source.ref); frame.parentRefs = [structuredClone(sourcePair[0].ref), structuredClone(sourcePair[1].ref)];
        frame.process = kind === 'docking-screened' ? { kind, data: structuredClone(data as typeof event.screenedPoses[number]) }
          : { kind, data: structuredClone(data as import('./docking-contracts').AissRefinedCandidate) };
        run.frames.push(frame); (kind === 'docking-screened' ? run.docking!.screenedFrameIds : run.docking!.refinedFrameIds).push(frame.id);
      };
      event.screenedPoses.forEach((data, index) => retain('docking-screened', data, index));
      if (event.event === 'completed') event.refinedCandidates.forEach((data, index) => retain('docking-refined', data, index));
      if (event.event === 'search-checkpoint') run.docking.nativeRefinement = structuredClone(event.nativeRefinement);
      if (run.status === 'stopping' || protocolError) throw new RunStopped(protocolError ?? 'aISS停止时保留完整原生姿态，但没有接受或继续无偏优化。');
      run.docking.acceptedCompletion = event.event === 'completed'; run.docking.acceptedSearchCheckpoint = event.event === 'search-checkpoint'; this.publish();
      const last = run.frames.at(-1)!;
      try { await this.deps.onFrameResult?.(structuredClone(last), { taskId: task.id, runId: run.id, activate: false }); }
      catch (error) { run.error = `aISS姿态已保留，显示交接失败：${message(error)}`; }
      this.checkRun(task, run); return this.dockedInputs(task, run);
    } finally { this.activeRoute = undefined; this.publish(); }
  }
  private async executeNetSinglepoint(task: AdvancedTaskRecord, run: AdvancedTaskRun,
    options: import('./singlepoint').AdvancedNetSinglepointOptions) {
    const source = task.spec.source, structure = advancedFrameWorkingCopy(source);
    const stageId = 'singlepoint', candidateId = 'source';
    const { sessionId } = this.reserveRoute(task, run);
    const request: NetSinglepointRequest = {
      schema: PES_SCHEMA, id: sessionId, runIdentity: { groupId: sessionId, taskId: task.id, runId: run.id },
      operation: 'singlepoint', algorithm: 'energy', method: options.method,
      sourceDocumentId: source.ref.documentId, structure, charge: structure.charge!, uhf: structure.multiplicity! - 1,
      parameters: { device: options.device }, constraints: { frozenAtomIds: [], coordinates: [] }, coordinates: [],
      ...(options.dispersion ? { dispersion: structuredClone(options.dispersion) } : {}),
      ...(options.netSolvation ? { solvation: structuredClone(options.netSolvation) } : {}),
    };
    const session = startNetSinglepointSession(this.deps.netSinglepointBridge!, request);
    this.activeRoute = { info: { taskId: task.id, runId: run.id, sessionId, stageId, candidateId }, stop: session.stop };
    this.publish();
    try {
      const { event, resourceGrant } = await session.terminal;
      this.checkRun(task, run);
      if (event.status === 'stopped') throw new RunStopped('NET 单点已停止。');
      const netSinglepoint = readNetSinglepointEvidence(request, options, event, resourceGrant);
      const { energyHartree } = netSinglepoint;
      const frame = this.makeFrame(task, run, stageId, candidateId, structure, 'singlepoint', source, sessionId, undefined, energyHartree);
      run.frames.push(frame);
      run.results.push({ candidateId, stageId, status: 'completed', input: source, sessionId, frameId: frame.id, energyHartree, netSinglepoint });
      try { await this.deps.onFrameResult?.(structuredClone(frame), { taskId: task.id, runId: run.id, activate: false }); }
      catch (error) { run.error = `单点结果已保留，显示交接失败：${message(error)}`; }
    } finally {
      this.activeRoute = undefined;
      this.publish();
    }
  }
  private async executePath(task: AdvancedTaskRecord, run: AdvancedTaskRun) {
    if (task.spec.kind !== 'path') throw new Error('路径任务身份不符。');
    const resources = this.captureResources(run, 'path', 'source');
    const owned = this.reserveRoute(task, run, task.spec.path.maxWallTimeSeconds), source = task.spec.source;
    if (resources) resources.sessionId = owned.sessionId;
    const request = { ...withoutDeadline(structuredClone(task.spec.path)), schema: 1, stamp: structuredClone(source.stamp), runIdentity: { taskId: task.id, runId: run.id },
      ...(resources ? resources.requested : {}),
      structure: advancedFrameWorkingCopy(source), charge: source.structure.charge!, uhf: source.structure.multiplicity! - 1,
      frozenAtomIds: [...effectiveSharedFreezes(source.constraints).frozenAtomIds], constraints: effectiveSharedFreezes(source.constraints).coordinates.map(row => ({ id: row.id, objectId: row.objectId,
        type: row.type, atomIds: [...row.atomIds], action: 'freeze' as const, value: row.value, source: row.source, steps: 1 as const, increment: null })) } as AdvancedPathRequest;
    run.path = { stageEvents: [], acceptedCompletion: false };
    const callbacks = this.routeCallbacks(task, run, (event: AdvancedPathEvent) => {
      if (event.event === 'frame') this.retainPathFrame(task, run, request, owned.sessionId, event);
      else if (event.event === 'stage') { this.processStage(task, run.path!.stageEvents, event.stageId); run.path!.stageEvents.push(event); this.publish(); }
    });
    const session = startOwnedPath(this.deps.pathBridge!, request, owned.sessionId, callbacks);
    this.activeRoute = { info: { taskId: task.id, runId: run.id, sessionId: owned.sessionId, stageId: 'path', candidateId: 'source' },
      stop: () => session.stop().catch(error => { run.error = `路径停止尚未确认，原生槽继续保留：${message(error)}`; this.publish(); throw error; }) }; this.publish();
    try {
      const { event, protocolError } = await session.terminal; run.path.terminal = event;
      if (event.lastFrame) this.retainPathFrame(task, run, request, owned.sessionId, event.lastFrame);
      if (run.status === 'stopping' || event.event === 'stopped') throw new RunStopped(protocolError ?? '路径运行已停止，完整过程帧已保留。');
      if (event.event === 'error' || protocolError) throw new Error(protocolError ?? (event.event === 'error' ? event.error.message : '路径协议失败。'));
      validatePathCompletion(request, event);
      run.path.acceptedCompletion = true;
      const frame = run.frames.at(-1)!;
      try { await this.deps.onFrameResult?.(structuredClone(frame), { taskId: task.id, runId: run.id, activate: false }); }
      catch (error) { run.error = `路径结果已保留，显示交接失败：${message(error)}`; }
    } finally { this.pathFrameIndex.delete(owned.sessionId);this.activeRoute = undefined; this.publish(); }
  }
  private retainSamplingFrame(task: AdvancedTaskRecord, run: AdvancedTaskRun, request: ConformerSamplingRequest, sessionId: string, raw: ConformerSamplingFramePayload, source = task.spec.source,notify=true) {
    const data = retainSamplingPayload(raw);
    let index = this.samplingFrameIndex.get(sessionId); if (!index) { index = new Map(); this.samplingFrameIndex.set(sessionId, index); }
    const existing = index.get(data.frameIndex);
    if (existing) { if (!same(existing.process!.data, data)) throw new Error('采样终态帧与已保留速度/坐标/偏置帧冲突。'); return existing; }
    const count = index.size;
    if (data.frameIndex !== count) throw new Error('采样完整帧源编号不连续，不能伪补。');
    if (data.biasHistoryCount !== run.sampling!.biasEvents.length) throw new Error('采样帧与实际RMSD偏置历史归属不一致。');
    const structure = validateSamplingFrame(request, data), sampled = data.role === 'sampled-candidate';
    if (sampled && run.sampling!.candidateFrameIds.length >= task.budget.maxCandidates) throw new Error('有效采样候选超过本任务候选预算。');
    sealSamplingVectors(data);
    const frame = this.makeFrame(task, run, data.stageId, `${run.mixedSampling ? sessionId + '-' : ''}${sampled ? 'sample' : 'trajectory'}-${data.frameIndex + 1}`, structure,
      sampled ? 'sampled-candidate' : 'sampling-trajectory', source, sessionId, data.step, undefined,
      { collectionId: `${run.id}:${data.collectionId}`, sourceFrameIndex: data.frameIndex });
    if (run.mixedSampling) this.attachSamplingOrigin(frame, run);
    frame.process = { kind: 'sampling', data }; run.frames.push(frame); index.set(data.frameIndex, frame);
    if(run.mixedSampling?.batchId&&run.mixedSampling.currentSegmentId){
      const batch=task.mixedSampling?.batches?.find(batch=>batch.id===run.mixedSampling!.batchId),card=batch?.cards[run.mixedSampling.currentCardIndex],segment=card?.segments.find(segment=>segment.id===run.mixedSampling!.currentSegmentId);
      if(card&&segment){segment.frameIds.push(frame.id);if(sampled){segment.candidateFrameIds.push(frame.id);card.frameIds.push(frame.id);}segment.completedTimeFs=Math.max(segment.completedTimeFs,data.timeFs);card.completedTimeFs=(segment.completedTimeBeforeFs??0)+segment.completedTimeFs;card.generated=card.frameIds.length;card.sampling=run.sampling;}
    }
    if (sampled) run.sampling!.candidateFrameIds.push(frame.id);if(notify)this.publishProgress();return frame;
  }
  private sampledInputs(task: AdvancedTaskRecord, run: AdvancedTaskRun): CandidateInput[] {
    if (!run.sampling?.acceptedCompletion && !run.mixedSampling) throw new Error('采样尚未完全完成，不能启动候选优化。');
    if(task.spec.kind!=='sampling')throw Error('采样任务身份不符。');
    const initial=task.spec.source,options=task.spec.sampling;
    const protectedIds=[...new Set([...effectiveSharedFreezes(initial.constraints).frozenAtomIds,
      ...(options.nativeProtection?.core?.atomIds??options.coreProtection?.atomIds??[])])];
    return (run.sampling?.candidateFrameIds ?? []).map(id => {
      const frame=this.findFrame(task,id);if(!frame||frame.kind!=='sampled-candidate')throw Error('采样候选来源帧缺失。');
      return this.preparedSamplingInput(frame, frame.samplingOrigin?.source ?? initial, frame.samplingOrigin?.protectedAtomIds ?? protectedIds);
    });
  }
  private nextOptimizationInput(task:AdvancedTaskRecord,input:CandidateInput,fresh:AdvancedFrameSource,frame?:AdvancedResultFrame,references?:OptimizationReferences):CandidateInput {
    frame??=input.source.ref.frameId?this.findFrame(task,input.source.ref.frameId):undefined;
    const initial=frame?.samplingOrigin?.source??input.source.protection?.reference??input.source.samplingPreparation?.protection?.reference??task.spec.source;
    let prepared = references?.get(initial);
    if (!prepared) {
      const constraints=structuredClone(fresh.constraints);
      const reference=frozen({...initial,stamp:{...initial.stamp,constraintsFingerprint:JSON.stringify(constraints)},constraints});
      prepared = { reference, protection: frozen(resolveConformerProtection(reference,{protectionMode:'shared-freeze'})) };
      references?.set(initial, prepared);
    }
    const { reference, protection } = prepared;
    const projected=frame??{candidateId:input.candidateId,source:input.source} as AdvancedResultFrame;
    return this.preparedSamplingInput({...projected,source:input.source},reference,protection.restorationAtomIds,protection);
  }
  private preparedSamplingInput(frame: AdvancedResultFrame, initial: AdvancedFrameSource, protectedIds: string[],protection?:ConformerProtectionSnapshot): CandidateInput {
      const liveConstraints = protection?.mode === 'shared-freeze' ? initial.constraints : undefined;
      if (isPeriodic(initial.structure)) {
        try {
          const prepared = prepareFixedCellSamplingOptimization(frame.source.structure, initial.structure, protectedIds);
          const constraints = liveConstraints ?? { ...structuredClone(initial.constraints), enabled: true, frozenAtomIds: [...protectedIds],
            coordinates: structuredClone(effectiveSharedFreezes(initial.constraints).coordinates) };
          const changed = prepared.maxResidualAngstrom > 0;
          const source = captureAdvancedFrame(prepared.structure, frame.source.ref, { ...frame.source.stamp,
            coordinatesFingerprint: coordinatesFingerprint(prepared.structure), constraintsFingerprint: JSON.stringify(constraints) }, frame.source.label, constraints,
            inheritAdvancedElectronicConfirmation(frame.source,prepared.structure));
          return { candidateId: frame.candidateId, source: frozen({ ...source, ...(protection ? { protection } : {}),
            ...(changed ? { samplingPreparation: { kind: 'fixed-cell-exact-core-restore' as const,
              rawFrame: frame.source.ref, referenceFrame: initial.ref, protectedAtomIds: [...protectedIds],
              maxResidualAngstrom: prepared.maxResidualAngstrom, ...(protection ? { protection } : {}) } } : {}) }) };
        } catch (error) {
          if (!(error instanceof SamplingCandidatePreparationError)) throw error;
          return { candidateId: frame.candidateId, source: frame.source, preparationError: error.message };
        }
      }
      if(!protectedIds.length){
        if(!protection)return{candidateId:frame.candidateId,source:frame.source};
        const constraints=liveConstraints??{...structuredClone(frame.source.constraints),frozenAtomIds:[],coordinates:structuredClone(effectiveSharedFreezes(frame.source.constraints).coordinates),enabled:true};
        const source=captureAdvancedFrame(frame.source.structure,frame.source.ref,{...frame.source.stamp,constraintsFingerprint:JSON.stringify(constraints)},frame.source.label,constraints,frame.source.electronicStateConfirmed);
        return{candidateId:frame.candidateId,source:frozen({...source,protection})};
      }
      let prepared: ReturnType<typeof prepareSamplingOptimization>;
      try { prepared=prepareSamplingOptimization(frame.source.structure,initial.structure,protectedIds); }
      catch (error) {
        if (!(error instanceof SamplingCandidatePreparationError)) throw error;
        return { candidateId:frame.candidateId, source:frame.source, preparationError:error.message };
      }
      const constraints=liveConstraints??{...structuredClone(frame.source.constraints),enabled:true,frozenAtomIds:protectedIds};
      const source=captureAdvancedFrame(prepared.structure,{...frame.source.ref,stageId:'sampling-initial-restored'},
        {...frame.source.stamp,coordinatesFingerprint:coordinatesFingerprint(prepared.structure),constraintsFingerprint:JSON.stringify(constraints)},
        `${automaticStem(frame.source.label)}-initial`,constraints,inheritAdvancedElectronicConfirmation(frame.source,prepared.structure));
      return{candidateId:frame.candidateId,source:frozen({...source,...(protection?{protection}:{}),samplingPreparation:{kind:'rigid-fit-then-exact-core-restore' as const,...(protection?{protection}:{}),
        rawFrame:frame.source.ref,referenceFrame:initial.ref,protectedAtomIds:protectedIds,fitRmsdAngstrom:prepared.fitRmsdAngstrom,
        maxResidualAngstrom:prepared.maxResidualAngstrom,rotationAmbiguous:prepared.rotationAmbiguous}})};
  }
  private async executeSampling(task: AdvancedTaskRecord, run: AdvancedTaskRun, source = task.spec.source,
    options?: AdvancedSamplingTaskOptions, execution?: AdvancedMixedSamplingExecution): Promise<CandidateInput[]> {
    if (task.spec.kind !== 'sampling') throw new Error('采样任务身份不符。');
    const sampling = options ?? task.spec.sampling;
    const shared = effectiveSharedFreezes(source.constraints);
    this.validateSamplingRoute(sampling, source);
    const periodic = isPeriodic(source.structure);
    const { driver, reason } = selectConformerSamplingDriver({ ...sampling, periodic });
    const nativeMD = driver === 'native-xtb-md';
    const explicitMd = driver === 'ase-bussi' || sampling.integrator !== undefined;
    const shakeHydrogenBonds = sampling.shakeHydrogenBonds === true;
    const bounds = explicitMd ? { ...sampling, dtFs: sampling.dtFs ?? 2 } : sampling;
    const constraints = shared.coordinates.map(row => ({id:row.id,...(row.objectId?{objectId:row.objectId}:{}),type:row.type,
      atomIds:[...row.atomIds], ...(periodic ? { images: conformerCoordinateImages(source.structure, row) } : {}),
      value:row.value ?? builderCoordinateValue(source.structure,row.type,row.atomIds,conformerCoordinateImages(source.structure, row))}));
    const {seedMode,seedDraft:_seedDraft,seed:savedSeed,...integration}=withoutDeadline(structuredClone(sampling));
    const seedMax = nativeMD ? NATIVE_CONFORMER_SEED_MAX : 0xffffffff;
    if(sampling.method!=='gxtb'&&seedMode==='explicit'&&(!Number.isInteger(savedSeed)||savedSeed!<0||savedSeed!>seedMax))
      throw Error(`随机种子须为 0–${seedMax} 的整数。`);
    const seed = sampling.method==='gxtb' ? undefined : (seedMode==='auto'||savedSeed===undefined)
      ? crypto.getRandomValues(new Uint32Array(1))[0] % (seedMax + 1) : savedSeed;
    conformerSamplingBudgetPlan(bounds,source.structure.atoms.length,{
      maxCandidates:task.budget.maxCandidates,maxRetainedFrames:task.budget.maxRetainedFrames-task.usage.retainedFrames,
      maxRetainedCoordinates:task.budget.maxRetainedCoordinates-task.usage.retainedCoordinates});
    const frameSpace = Math.min(task.budget.maxRetainedFrames - task.usage.retainedFrames,
      Math.floor((task.budget.maxRetainedCoordinates - task.usage.retainedCoordinates) / source.structure.atoms.length));
    if (frameSpace < 1) throw new Error('本任务没有剩余完整帧保留空间。');
    const protectedIds = shared.frozenAtomIds;
    const nativeProtection = sampling.nativeProtection;
    if(nativeMD&&protectedIds.length===1&&!nativeProtection?.core?.atomIds.includes(protectedIds[0]))throw Error('原生 MD／MTD 的原子组保护至少需要两个不同原子。');
    if (nativeMD && protectedIds.length>1&&protectedIds.some(id => !nativeProtection?.core?.atomIds.includes(id))) throw new Error('原生MD的保护原子需要明确的原子对约束定义，未静默丢弃坐标保护。');
    if (!run.protection) run.protection = resolveConformerProtection(source, nativeMD
      ? { nativeProtection: sampling.nativeProtection, coreProtection: sampling.coreProtection } : { protectionMode: 'shared-freeze' });
    const resources = this.captureResources(run, 'sampling', 'source');
    const netSolvation = isPesNetMethod(sampling.method) ? appliedNetSolvation(checkedNetSolvation(sampling.solvation)) : undefined;
    const request = { ...integration, ...(netSolvation ? { solvation: netSolvation } : {}),
      ...(nativeMD ? {} : { integrator: 'ase', driver, driverReason: reason }),
      ...(explicitMd ? { shakeHydrogenBonds, hydrogenMassAmu: sampling.hydrogenMassAmu ?? (shakeHydrogenBonds ? 1 : 4), dtFs: bounds.dtFs } : {}),
      ...(seed===undefined?{}:{seed}), schema: 1, stamp: structuredClone(source.stamp), runIdentity: { taskId: task.id, runId: run.id },
      ...(resources ? resources.requested : {}),
      structure: advancedFrameWorkingCopy(source), charge: source.structure.charge!,
      ...(sampling.method==='gfnff'?{}:{uhf:source.structure.multiplicity!-1}),
      frozenAtomIds: nativeMD ? [] : [...protectedIds], constraints,
      maxFrames: conformerSamplingSchedule(bounds)!.recordCount } as ConformerSamplingRequest;
    const owned = this.reserveRoute(task, run, sampling.maxWallTimeSeconds);
    if(execution){
      const {structure: _structure,frictionPerFs: _friction,...submitted}=request;
      execution.request=structuredClone(submitted);execution.nativeSessionId=owned.sessionId;execution.stages=[];
    }
    if (resources) resources.sessionId = owned.sessionId;
    run.sampling = { stageEvents: [], biasEvents: [], candidateFrameIds: [], acceptedCompletion: false,
      startedAt: this.now() };
    // OwnedRouteSession checks session/stamp/run/sequence before this callback.
    // Resource admission is host evidence, not part of a frame's scientific payload.
    const acceptResources = (event: ConformerSamplingEvent) => {
      const value = event.effectiveResources;
      if (!resources && !value) return;
      const positive = (n: unknown) => Number.isSafeInteger(n) && (n as number) > 0;
      if (!value || typeof value.version !== 'string' || !/^[a-f0-9]{64}$/.test(value.version)
        || typeof value.source !== 'string' || !value.source.trim() || value.memoryEnforced !== false
        || !positive(value.threads) || !positive(value.memoryBudgetBytes)
        || !positive(value.configured?.threads) || !positive(value.configured?.memoryBudgetBytes)
        || !positive(value.requested?.threads) || !positive(value.requested?.memoryBudgetBytes)
        || value.requested?.threads !== request.threads || value.requested?.memoryBudgetBytes !== request.memoryBudgetBytes
        || value.threads > value.configured!.threads
        || value.threads < value.configured!.threads && !value.threadLimitReason?.trim()
        || !Number.isSafeInteger(value.reservedBytes) || value.reservedBytes! < 0
        || value.memoryBudgetBytes! + value.reservedBytes! !== value.configured!.memoryBudgetBytes
        || value.actual && (value.actual.threads !== value.threads || value.actual.memoryBudgetBytes !== value.memoryBudgetBytes)
        || event.event === 'stage' && event.configuration && (event.configuration.method !== request.method
          || event.configuration.threads !== value.threads || event.configuration.memoryBudgetBytes !== value.memoryBudgetBytes)) throw new Error('采样缺少匹配的受管全局资源授权回执。');
      const grant: ComputeResourceEvidence = { threads: value.threads, memoryBudgetBytes: value.memoryBudgetBytes!, version: value.version,
        source: value.source, configured: { threads: value.configured!.threads, memoryBudgetBytes: value.configured!.memoryBudgetBytes! },
        requested: { threads: value.requested!.threads!, memoryBudgetBytes: value.requested!.memoryBudgetBytes! }, reservedBytes: value.reservedBytes!,
        memoryEnforced: false, ...(value.threadLimitReason ? { threadLimitReason: value.threadLimitReason } : {}) };
      if (resources) {
        if (resources.actualGrant && !same(resources.actualGrant, grant)) throw new Error('采样同一子作业的资源授权回执发生冲突。');
        resources.actualGrant = structuredClone(grant); resources.actualThreads = grant.threads;
      }
    };
    const callbacks = this.routeCallbacks(task, run, (event: ConformerSamplingEvent) => {
      acceptResources(event);
      if(execution&&(event.event==='started'||event.event==='native-started')){
        if(event.event==='started')execution.workerStarted=true;
        else execution.nativeStarted=true;
        this.publish();
      }
      if (event.event === 'frame') this.retainSamplingFrame(task, run, request, owned.sessionId, event, source);
      else if(event.event==='progress'){
        if(event.step<(run.sampling!.progress?.step??0))throw new Error('采样实际步数倒退。');
        run.sampling!.progress=event;
        if(execution){execution.progress={step:event.step,frameCount:event.frameCount,candidateCount:event.candidateCount};if(event.step>0)execution.nativeStarted=true;}
        if(run.mixedSampling){const mixed=run.mixedSampling,batch=task.mixedSampling?.batches?.find(batch=>batch.id===mixed.batchId),card=batch?.cards[mixed.currentCardIndex],segment=card?.segments.find(segment=>segment.id===mixed.currentSegmentId);
          if(card&&segment){segment.completedTimeFs=Math.max(segment.completedTimeFs,event.step*(request.dtFs??2));card.completedTimeFs=(segment.completedTimeBeforeFs??0)+segment.completedTimeFs;
            card.receivedFrameCount=card.frameIds.length+(event.candidateCount??0);}}
        this.publishProgress();
      }
      else if (event.event === 'stage') {
        this.processStage(task, run.sampling!.stageEvents, event.stageId); run.sampling!.stageEvents.push(event);
        if(execution){
          const {stageId,status,step,integration,steps,startTemperatureK,endTemperatureK,candidates,effectiveResources,configuration,nativeSolvation,nativeProtection}=event;
          const {structure: _structure,frictionPerFs: _friction,...actual}=configuration??{};
          execution.stages!.push({stageId,status,step,integration,steps,startTemperatureK,endTemperatureK,candidates,effectiveResources,nativeSolvation,nativeProtection,
            ...(configuration?{configuration:actual as Omit<ConformerSamplingRequest,'structure'|'frictionPerFs'>}:{})});
        }
        this.publish();
      }
      else if (event.event === 'bias') {this.retainSamplingBias(task,run,request,event);this.publish();}
    });
    const session = startOwnedSampling(this.deps.samplingBridge!, request, owned.sessionId, callbacks);
    this.activeRoute = { info: { taskId: task.id, runId: run.id, sessionId: owned.sessionId, stageId: 'sampling', candidateId: 'source' },
      stop: () => session.stop().catch(error => { run.error = `采样停止尚未确认，原生槽继续保留：${message(error)}`; this.publish(); throw error; }) }; this.publish();
    try {
      const { event, protocolError } = await session.terminal; run.sampling.terminal = event;
      if(event.resultHandle){
        const handle=event.resultHandle,bridge=this.deps.samplingBridge!;
        if(!bridge.readConformerSamplingResult||!Number.isSafeInteger(handle.frameCount)||handle.frameCount<0)throw Error('采样规范结果句柄不可读取。');
        for(let offset=0;offset<handle.frameCount;){const page=await bridge.readConformerSamplingResult(handle.id,offset,64);
          if(page.offset!==offset||page.total!==handle.frameCount||!page.frames.length||page.frames.length>64||offset+page.frames.length>handle.frameCount)throw Error('采样规范结果分页不完整。');
          for(const frame of page.frames){if(frame.sessionId!==owned.sessionId||!same(frame.stamp,request.stamp)||!same(frame.runIdentity,request.runIdentity)||frame.operation!==request.operation||frame.method!==request.method)throw Error('采样规范结果归属不符。');
            while(run.sampling.biasEvents.length<frame.biasHistoryCount){const index=run.sampling.biasEvents.length,entry=event.biasHistory?.[index];if(!entry||entry.index!==index||request.operation!=='metadynamics')throw Error('采样规范结果缺少对应偏置历史。');
              this.retainSamplingBias(task,run,request,{schema:1,sessionId:owned.sessionId,stamp:request.stamp,runIdentity:request.runIdentity,operation:request.operation,method:request.method,seq:frame.seq,event:'bias',stageId:'metadynamics',historyEntry:entry});}
            this.retainSamplingFrame(task,run,request,owned.sessionId,frame,source,false);}
          offset+=page.frames.length;if(page.done!==(offset===handle.frameCount))throw Error('采样规范结果分页终点不符。');
        }
        if((this.samplingFrameIndex.get(owned.sessionId)?.size??0)!==handle.frameCount)throw Error('采样规范结果接收计数不符。');
      }
      if (event.lastFrame) this.retainSamplingFrame(task, run, request, owned.sessionId, event.lastFrame, source);
      if (!protocolError) {
        if (Array.isArray(event.optionalDiagnostics) && event.optionalDiagnostics.every(item => typeof item === 'string'))
          (run.sampling.optionalDiagnostics ??= []).push(...event.optionalDiagnostics);
        const observation = applyNativeTemperatureObservations(run.frames, owned.sessionId, request, event.nativeTemperatureObservations);
        if(observation.applied)for(const frame of run.frames)if(frame.sessionId===owned.sessionId)this.assetSnapshots.delete(frame);
        if (observation.diagnostic) (run.sampling.optionalDiagnostics ??= []).push(observation.diagnostic);
      }
      if (run.status === 'stopping' || event.event === 'stopped') throw new RunStopped(protocolError ?? '采样已停止；已保留候选仍为未优化状态。');
      if (event.event === 'error' || protocolError) throw new Error(protocolError ?? (event.event === 'error' ? event.error.message : '采样协议失败。'));
      acceptResources(event);
      const frames = run.frames.filter(frame => frame.sessionId === owned.sessionId && frame.process?.kind === 'sampling').length;
      validateSamplingCompletion(request, event, frames, run.sampling.candidateFrameIds.length);
      if (!same(event.biasHistory, run.sampling.biasEvents.map(e => e.historyEntry))) throw new Error('完成事件与实际偏置历史不一致。');
      run.sampling.acceptedCompletion = true;
      if(execution)execution.nativeStarted=true;
      if(event.resultHandle)await this.deps.samplingBridge?.releaseConformerSamplingResult?.(event.resultHandle.id);
      // Mixed cards publish raw candidates here. Core restoration is deferred
      // until the user starts an optimization stage with its own input policy.
      return run.mixedSampling?[]:this.sampledInputs(task, run);
    } finally {
      const event=run.sampling.terminal;
      if(execution&&event)execution.terminal={event:event.event,workerSettled:event.workerSettled,nativeClosed:event.nativeClosed,exit:event.exit,
        ...(event.event==='completed'?{step:event.step,frameCount:event.frameCount,candidateCount:event.candidateCount,evaluations:event.evaluations,evaluationCountSource:event.evaluationCountSource}:
          {reason:event.event==='stopped'?event.reason:event.error.message,...(event.event==='error'?{errorCode:event.error.code}:{})}),
        acceptedCompletion:run.sampling.acceptedCompletion,optionalDiagnostics:run.sampling.optionalDiagnostics,diagnosticDirectory:event.diagnosticDirectory};
      this.samplingFrameIndex.delete(owned.sessionId); this.activeRoute = undefined; this.publish();
    }
  }
  private retainSamplingBias(task:AdvancedTaskRecord,run:AdvancedTaskRun,request:ConformerSamplingRequest,event:Extract<ConformerSamplingEvent,{event:'bias'}>):void {
    const entry=event.historyEntry;
    if(request.operation!=='metadynamics'||entry.index!==run.sampling!.biasEvents.length||task.usage.biasHistoryEntries>=task.budget.maxBiasHistoryEntries
      ||!Array.isArray(entry.coordinatesAngstrom)||entry.coordinatesAngstrom.length!==entry.atomIds.length
      ||entry.coordinatesAngstrom.some(p=>p.length!==3||!p.every(Number.isFinite))
      ||task.usage.retainedCoordinates+entry.coordinatesAngstrom.length>task.budget.maxRetainedCoordinates)throw Error('RMSD偏置历史身份、坐标或累计保留预算无效。');
    task.usage.biasHistoryEntries++;task.usage.retainedCoordinates+=entry.coordinatesAngstrom.length;run.sampling!.biasEvents.push(event);
  }
  private makeFrame(task: AdvancedTaskRecord, run: AdvancedTaskRun | undefined, stageId: string, candidateId: string,
    structure: Structure, kind: AdvancedResultFrame['kind'], parent: AdvancedFrameSource, sessionId?: string, step?: number, energyHartree?: number, refPatch?: Partial<AdvancedFrameRef>): AdvancedResultFrame {
    if(task.spec.kind==='path'){
      task.budget.maxRetainedFrames=Math.max(task.budget.maxRetainedFrames,task.usage.retainedFrames+1);
      task.budget.maxRetainedCoordinates=Math.max(task.budget.maxRetainedCoordinates,task.usage.retainedCoordinates+structure.atoms.length);
    }
    if (task.usage.retainedFrames >= task.budget.maxRetainedFrames || task.usage.retainedCoordinates + structure.atoms.length > task.budget.maxRetainedCoordinates) throw new Error('完整帧保留预算已达上限；未静默丢帧。');
    const id = `${task.id}-frame-${++this.frameSerial}`;
    const stamp: DocumentStamp = { ...structuredClone(parent.stamp), graphFingerprint: graphFingerprint(structure), coordinatesFingerprint: coordinatesFingerprint(structure) };
    const capturedSource = captureAdvancedFrame(structure, { ...parent.ref, taskId: task.id, runId: run?.id, stageId,
      collectionId: `${run?.id ?? task.id}-${stageId}-${kind === 'intermediate' ? candidateId : 'results'}`, frameId: id, ...refPatch }, stamp, `${automaticStem(parent.label)}-frame-${this.frameSerial}`, parent.constraints,inheritAdvancedElectronicConfirmation(parent,structure));
    const protection=['sampled-candidate','sampling-trajectory'].includes(kind)?run?.protection??parent.protection:parent.protection;
    const source=parent.samplingPreparation||protection?frozen({...capturedSource,...(parent.samplingPreparation?{samplingPreparation:parent.samplingPreparation}:{}),...(protection?{protection}:{})}):capturedSource;
    const frame: AdvancedResultFrame = { id, taskId: task.id, runId: run?.id, stageId, candidateId, kind, source,
      parentRef: structuredClone(parent.ref), sessionId, step, energyHartree };
    task.usage.retainedFrames++; task.usage.retainedCoordinates += structure.atoms.length; return frame;
  }
  private request(task: AdvancedTaskRecord, run: AdvancedTaskRun, input: CandidateInput, options: AdvancedXtbOptions, reuseSealed?: boolean): XtbRequest;
  private request(task: AdvancedTaskRecord, run: AdvancedTaskRun, input: CandidateInput,
    options: Omit<AdvancedXtbOptions, 'method'> & { method: ConformerOptimizationRequest['method'] }, reuseSealed?: boolean): ConformerOptimizationRequest;
  private request(task: AdvancedTaskRecord, run: AdvancedTaskRun, input: CandidateInput,
    options: Omit<AdvancedXtbOptions, 'method'> & { method: ConformerOptimizationRequest['method'] }, reuseSealed = false): ConformerOptimizationRequest {
    const source = input.source.structure;
    const sealed = reuseSealed && (isCapturedAdvancedStructure(source) || isImmutableAdvancedProjectStructure(source));
    const structure = sealed
      ? source.preparation === undefined ? source : { ...source, preparation: undefined }
      : advancedFrameWorkingCopy(input.source);
    const singlepoint = task.spec.kind === 'singlepoint', freezes = effectiveSharedFreezes(input.source.constraints);
    const constraints = singlepoint ? [] : freezes.coordinates.map(row => ({
      id: row.id, objectId: row.objectId, type: row.type, atomIds: [...row.atomIds], action: 'freeze' as const,
      steps: row.steps, increment: row.increment, source: row.source,
      ...(row.images ? { images: row.images.map(image => [...image] as [number, number, number]) } : {}),
      value: row.value ?? builderCoordinateValue(input.source.structure, row.type, row.atomIds, conformerCoordinateImages(input.source.structure, row)) }));
    const frozenAtomIds = singlepoint ? [] : [...freezes.frozenAtomIds];
    let fingerprints = sealed ? this.sealedBatchFingerprints.get(source) : undefined;
    if (!fingerprints) {
      fingerprints = { graphFingerprint: graphFingerprint(structure), coordinatesFingerprint: coordinatesFingerprint(structure) };
      if (sealed) this.sealedBatchFingerprints.set(source, fingerprints);
    }
    const stamp: DocumentStamp = { ...structuredClone(input.source.stamp), ...fingerprints,
      constraintsFingerprint: JSON.stringify({ frozenAtomIds, coordinates: constraints }) };
    return { stamp, structure, method: options.method, calculation: singlepoint ? 'singlepoint' : 'optimize',
      runIdentity: { taskId: task.id, runId: run.id }, electronicProperties: singlepoint && !isPeriodic(structure),
      ...(options.solvation ? { solvation: structuredClone(options.solvation) } : {}),
      ...(options.memoryBudgetBytes !== undefined ? { memoryBudgetBytes: options.memoryBudgetBytes } : {}),
      charge: structure.charge!, ...(options.method === 'gfnff' || options.method==='gxtb'&&structure.multiplicity===1 ? {} : { uhf: structure.multiplicity! - 1 }),
      frozenAtomIds, constraints, internalConstraintsConfirmed: !singlepoint && !!constraints.length && options.internalConstraintsConfirmed,
      threads: options.threads, ...(singlepoint?{}:options.optimizationStepPolicy==='native-default'?{optimizationStepPolicy:options.optimizationStepPolicy}:{maxSteps:options.maxSteps}),
      ...(options.maxSccIterations===undefined?{}:{maxSccIterations:options.maxSccIterations}) };
  }
  private async calculate(task: AdvancedTaskRecord, run: AdvancedTaskRun, stage: AdvancedStageRun, input: CandidateInput,
    method: AdvancedOptimizationMethod, pooled = false): Promise<AdvancedCalculationResult> {
    if (task.usage.nativeJobs >= task.budget.maxNativeJobs) throw new Error('本任务累计原生子作业预算已耗尽。');
    if (method.backend !== 'xtb') throw new Error('此优化方法已停用。');
    const resources = this.captureResources(run, stage.id, input.candidateId);
    if (resources && pooled) resources.requested.threads = 1;
    const options = { ...method.options, ...resources?.requested, ...(pooled ? { threads: 1 } : {}) };
    const request = this.request(task, run, input, options), sessionId = this.nextSession();
    if (pooled) request.optimizationPool = { stageId: stage.id, candidateId: input.candidateId };
    if (resources) resources.sessionId = sessionId;
    task.usage.nativeJobs++; run.subjobCount++;
    let resolve!: (event: XtbEvent) => void, reject!: (error: Error) => void;
    const terminal = new Promise<XtbEvent>((yes, no) => { resolve = yes; reject = no; });
    const job: NativeJob = { task, run, stage, input, sessionId, request, lastSequence: -1, lastStep: -1, observedFrames: 0, terminal: false, resolve, reject };
    if (!pooled && this.activeJobs.size) throw new Error('高级控制器原生槽仍被占用。');
    this.activeJobs.set(sessionId, job); this.publish();
    let diagnosticDirectory: string | undefined;
    try {
      void this.deps.bridge!.startXtb(request, sessionId).catch(error => {
        // The current host emits terminal errors after a session was registered;
        // a rejected submission with no event means admission itself failed.
        if (job.lastSequence < 0) { job.terminal = true; job.reject(new Error(message(error))); }
        else { job.protocolError = message(error); void this.requestStop(job).catch(failure => { run.error = message(failure); this.publish(); }); }
      });
      const event = await terminal;
      diagnosticDirectory = event.diagnosticDirectory;
      if (event.event !== 'completed' || run.status === 'stopping') return { candidateId: input.candidateId, stageId: stage.id,
        status: event.event === 'stopped' || run.status === 'stopping' ? 'stopped' : 'failed', input: input.source, sessionId,
        diagnosticDirectory: event.diagnosticDirectory,
        error: job.protocolError ?? event.error?.message ?? event.reason ?? '原生任务没有有效完成。' };
      const structure = validateAdvancedXtbResult(request, event.coordinates!, event.metadata!, event.effectiveResources);
      if (resources) { resources.actualThreads = event.metadata!.threads; resources.actualGrant = structuredClone(event.metadata!.resourceGrant!); }
      const converged=event.metadata!.converged;
      const frame = this.makeFrame(task, run, stage.id, input.candidateId, structure,
        request.calculation === 'singlepoint' ? 'singlepoint' : converged?'optimized':'intermediate', input.source, sessionId, undefined, event.metadata!.energyHartree);
      run.frames.push(frame);
      const result: AdvancedCalculationResult = { candidateId: input.candidateId, stageId: stage.id, status: converged?'completed':'unconverged',
        input: input.source, frameId: frame.id, energyHartree: event.metadata!.energyHartree, metadata: structuredClone(event.metadata), sessionId,
        diagnosticDirectory: event.diagnosticDirectory,...(converged?{}:{error:'达到最大优化步数，保留未收敛结构与能量。'}),
        identity: { method: `${XTB_METHOD_LABELS[request.method]}:${event.metadata!.version}`, solvent: request.solvation ? `${request.solvation.model}:${request.solvation.solvent}` : 'none',
          energyKind: request.method === 'gfnff' ? 'forcefield-potential' : 'electronic',
          charge: request.charge, multiplicity: structure.multiplicity!, settingsKey: JSON.stringify({ constraints: request.constraints, frozenAtomIds: request.frozenAtomIds, runtime:event.metadata!.engineIdentity }) } };
      if (job.observedFrames > 1 && !diagnosticDirectory?.trim() && !result.metadata!.trajectoryWarning)
        result.metadata!.trajectoryWarning = { code:'XTB_OPTIMIZATION_CACHE_UNAVAILABLE', message:'已保留最终结构和能量，未取得完整原生优化轨迹。' };
      if (request.electronicProperties) {
        if (!event.electronicArtifacts) { result.error = 'xTB 单点未返回受管电子来源回执。'; result.electronic = undefined; return { ...result, status: 'failed' }; }
        const pending = { receipt: event.electronicArtifacts, request, sessionId, result };
        this.electronicPending.set(run.id, pending);
        try { await this.deliverElectronic(task, run, pending); }
        catch (error) { result.error = message(error); result.electronic = { artifactId: pending.receipt.artifactId, status: 'retained', error: result.error }; }
      }
      try { await this.deps.onFrameResult?.(structuredClone(frame), { taskId: task.id, runId: run.id, activate: false }); }
      catch (error) { result.error = `完整结果已保留，显示来源交接失败：${message(error)}`; }
      return result;
    } catch (error) { return { candidateId: input.candidateId, stageId: stage.id, status: 'failed', input: input.source, sessionId, diagnosticDirectory, error: message(error) }; }
    finally { this.activeJobs.delete(sessionId); this.publish(); }
  }
  private async deliverElectronic(task: AdvancedTaskRecord, run: AdvancedTaskRun, pending: ElectronicPending) {
    const bridge = this.deps.bridge!;
    if (pending.result.electronic?.status === 'release-failed' || pending.result.electronic?.status === 'transferred') {
      if (!(await bridge.releaseXtbElectronicArtifacts!(pending.receipt.artifactId)).released) throw new Error('已交接电子来源仍未确认释放。');
      pending.result.electronic.status = 'transferred'; pending.result.electronic.error = undefined;
      this.electronicPending.delete(run.id); if (run.fromRunId) this.electronicPending.delete(run.fromRunId); return;
    }
    const bundle = await bridge.readXtbElectronicArtifacts!(pending.receipt.artifactId);
    this.validateBundle(bundle, pending, task.id, pending.request.runIdentity!.runId);
    if (run.status === 'stopping') throw new RunStopped('已停止后续交接，原始电子来源已保留。');
    pending.result.electronic = { artifactId: bundle.artifactId, status: 'retained' };
    await this.deps.onElectronicResult!(bundle, { sessionId: pending.sessionId, request: structuredClone(pending.request), taskId: task.id,
      runId: pending.request.runIdentity!.runId, ...(pending.request.runIdentity!.runId !== run.id ? { deliveryRunId: run.id } : {}), activate: false });
    pending.result.electronic.status = 'transferred';
    try {
      if (!(await bridge.releaseXtbElectronicArtifacts!(bundle.artifactId)).released) throw new Error('电子来源已接收，但原始受管副本未确认释放。');
      this.electronicPending.delete(run.id); if (run.fromRunId) this.electronicPending.delete(run.fromRunId);
    } catch (error) { pending.result.electronic = { artifactId: bundle.artifactId, status: 'release-failed', error: message(error) }; }
  }
  private validateBundle(bundle: XtbElectronicArtifactBundle, pending: ElectronicPending, taskId: string, runId: string) {
    if (bundle.artifactId !== pending.receipt.artifactId || bundle.sessionId !== pending.sessionId || !same(bundle.stamp, pending.request.stamp)
      || !same(bundle.runIdentity, { taskId, runId }) || !bundle.files.some(f => f.role === 'molden') || !bundle.files.some(f => f.role === 'stdout')
      || !same(bundle.files.map(({ text: _text, ...file }) => file), pending.receipt.files) || bundle.files.some(f => typeof f.text !== 'string')) throw new Error('受管电子来源身份或文件清单不匹配，未释放。');
    validateAdvancedXtbResult(pending.request, bundle.metadata.orderedAtoms, bundle.metadata);
    if (bundle.metadata.energyHartree !== pending.result.energyHartree) throw new Error('受管电子来源能量与完成事件不匹配。');
  }
  private handleEvent(event: XtbEvent) {
    const job = this.activeJobs.get(event.sessionId);
    if (!job || job.terminal || event.sessionId !== job.sessionId) return;
    if (event.schema !== 1 || event.method !== job.request.method || event.operation !== (job.request.calculation === 'singlepoint' ? 'xtb-singlepoint' : 'xtb-optimize')
      || !same(event.stamp, job.request.stamp) || !same(event.runIdentity, job.request.runIdentity)
      || !Number.isSafeInteger(event.seq) || event.seq <= job.lastSequence) {
      this.state = { ...this.state, ignoredEvents: this.state.ignoredEvents + 1 }; this.publish(); return;
    }
    job.lastSequence = event.seq;
    if (['completed', 'stopped', 'error'].includes(event.event)) {
      if (!closedExit(event)) { job.protocolError = '原生终态缺少实际退出回执。'; void this.requestStop(job).catch(error => { job.run.error = message(error); this.publish(); }); return; }
      if (event.event === 'completed' && (event.exit!.code !== 0 || event.exit!.signal !== null)) {
        event = { ...event, event: 'error', error: { code: 'INVALID_COMPLETION_EXIT', message: '原生完成事件不是正常退出。' } };
      }
      if (event.coordinates && (event.event === 'stopped' || job.run.status === 'stopping') && job.request.calculation === 'optimize') {
        try {
          const shouldKeep = event.step === undefined || (Number.isSafeInteger(event.step) && event.step >= 0 && event.step > job.lastStep);
          if (shouldKeep) {
            const structure = advancedXtbCoordinates(job.request, event.coordinates);
            this.retainIntermediate(job, structure, event.step);
          }
        } catch (error) { job.protocolError ??= message(error); }
      }
      job.terminal = true; job.resolve(structuredClone(event)); return;
    }
    if (event.event === 'frame') {
      if(job.request.optimizationPool&&(job.task.spec.kind==='sampling'||job.task.spec.kind==='conformer-search'))return;
      if (job.run.status === 'stopping') return;
      try {
        if (job.request.calculation !== 'optimize' || event.stepKind !== 'native-log-frame'
          || !Number.isSafeInteger(event.step) || event.step! <= job.lastStep) throw new Error('原生中间帧过程或步序无效。');
        const structure = advancedXtbCoordinates(job.request, event.coordinates!);
        this.retainIntermediate(job, structure, event.step);
        job.lastStep = event.step!; this.publishProgress();
      } catch (error) { job.protocolError = message(error); job.run.error = job.protocolError; job.run.status = 'stopping';
        job.run.stopReason = 'frame-validation-or-budget'; this.publish(); void this.requestStop(job).catch(failure => { job.run.error = message(failure); this.publish(); }); }
    } else this.publishProgress();
  }
  /** Display cache only. The native directory is the original trajectory source;
   * final accepted frames are separately retained and never evicted here. */
  private retainIntermediate(job: NativeJob, structure: Structure, step?: number) {
    const index = job.run.frames.findIndex(frame => frame.kind === 'intermediate' && frame.sessionId === job.sessionId);
    const prior = index < 0 ? undefined : job.run.frames[index];
    if (prior) { job.task.usage.retainedFrames--; job.task.usage.retainedCoordinates -= prior.source.structure.atoms.length; }
    let frame: AdvancedResultFrame;
    try { frame = this.makeFrame(job.task, job.run, job.stage.id, job.input.candidateId, structure, 'intermediate', job.input.source, job.sessionId, step); }
    catch (error) { if (prior) { job.task.usage.retainedFrames++; job.task.usage.retainedCoordinates += prior.source.structure.atoms.length; } throw error; }
    if (index < 0) job.run.frames.push(frame); else job.run.frames[index] = frame;
    const cache = job.run.intermediateCache ??= { policy: 'latest-per-candidate', observedFrameCount: 0, cachedFrameCount: 0 };
    job.observedFrames++; cache.observedFrameCount++; cache.cachedFrameCount = job.run.frames.filter(item => item.kind === 'intermediate').length;
  }
  private async requestStop(job: NativeJob): Promise<void> {
    if (job.terminal) return;
    if (job.stopPending) return job.stopPending;
    job.stopPending = this.deps.bridge!.commandXtb(job.sessionId, { command: 'stop' }).then(value => {
      // Current host command resolves after closeTask. It can confirm termination
      // if a terminal event was lost, but never creates a successful result.
      const receipt = value as { sessionId?: string; status?: string } | undefined;
      if (!job.terminal && receipt?.sessionId === job.sessionId && receipt.status === 'stopped') {
        job.terminal = true; job.resolve({ schema: 1, sessionId: job.sessionId, stamp: job.request.stamp,
          runIdentity: job.request.runIdentity, seq: job.lastSequence + 1, method: job.request.method,
          operation: job.request.calculation === 'singlepoint' ? 'xtb-singlepoint' : 'xtb-optimize', event: 'stopped',
          reason: 'confirmed-stop-command', exit: { code: null, signal: null } });
      }
    }).catch(error => { job.stopPending = undefined; job.run.error = `停止请求未确认，原生槽保持占用：${message(error)}`; this.publish(); throw new Error(job.run.error); });
    return job.stopPending;
  }
  async dispose(): Promise<void> {
    if (this.disposed) return; this.disposed = true;
    for (const item of [...this.queue]) await this.stop(item.taskId, item.runId);
    if (this.activeRun) await this.stop(this.activeRun.task.id, this.activeRun.run.id);
    try {
      await Promise.allSettled([...this.batchReloads.values()].map(reload => reload.completion));
      this.releaseOptimizationCaches([...this.tasks.values()].flatMap(task => task.runs.flatMap(run => run.results.filter(result => result.diagnosticDirectory).flatMap(result => result.sessionId ? [result.sessionId] : []))));
      await this.settleCacheReleases();
    } finally {
      this.unsubscribe?.(); this.unsubscribe = undefined; this.publish();
    }
  }
}
