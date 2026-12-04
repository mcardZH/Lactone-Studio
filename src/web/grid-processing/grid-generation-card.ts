import { loadAnalysisProjectSnapshot, subscribeAnalysisProjectState, updateRetainedAnalysisProjectSnapshots } from '../../projects/analysis-state';
import type { Structure } from '../../core/types';
import type { DesktopBridge } from '../../modeling/contracts';
import { readProjectCubeMaterial, setProjectCubeMaterialReferences } from '../../projects/cube-material-registry';
import { gridRecipeAttachmentId, type GridGenerationParameters, type GridGenerationSource, type GridRecipeAttachment } from '../../results/grid-processing/generation-contracts';
import { generateProjectCubeFields } from './grid-generation';
import { resolveGridGenerationAttachments, resolveGridGenerationMaterial, type GridGenerationAttachment, type GridGenerationMaterial } from './grid-generation-material';
import { prepareGridXtbWavefunction, type GridGenerationPhase, type GridXtbWavefunctionOptions } from './grid-generation-xtb';
import type { GridWorkbenchResult } from './grid-workbench-actions';
import { getGridWorkbenchState, gridProjectGeneration, gridWorkbenchCard, saveGridWorkbenchResult } from './grid-workbench-state';

export type GridGenerationCardRequest = Omit<Parameters<typeof generateProjectCubeFields>[0],
  'desktop'|'source'|'parameters'|'batchFunctionCount'|'previousOutputs'|'sourceMaterialId'|'sourceModel'|'attachments'|'attachmentFailures'> & {
  desktop: DesktopBridge;
  source?: GridGenerationSource;
  sourceStructure?: Structure;
  parameters?: GridGenerationParameters;
  materialId?: string;
  attachmentIds?: GridRecipeAttachment[];
  recipeAttachments?: Record<string,GridRecipeAttachment[]>;
  xtb?: GridXtbWavefunctionOptions;
  runtimeDocumentId?: string;
  runtimeRevision?: number;
  retry?: boolean;
};
type GenerationRequest = GridGenerationCardRequest & { cardId: string; expectedRevision?: number };
interface AcceptedCubeOutput {
  functionIndex:number; fieldId:string; sourceRevision:string; filename:string; datasetOrdinal?:number;
}
export interface GridGenerationAttempt {
  schema: 1;
  executionId:string;
  materialId?:string;
  materialRevision?:string;
  sourceMaterialName?:string;
  attachmentIds?:GridRecipeAttachment[];
  recipeAttachments?:Record<string,GridRecipeAttachment[]>;
  parameters:GridGenerationParameters;
  resultName?:string;
  xtb?:GridXtbWavefunctionOptions;
  wavefunctionMaterialId?:string;
  status:'running'|'completed'|'partial'|'failed'|'stopped'|'interrupted';
  settled: Record<number, {error?:string}>;
  outputs: AcceptedCubeOutput[];
  error?:string;
}
const attemptKey = (cardId:string)=>'grid-generation-attempt:'+JSON.stringify([cardId]);
export const gridGenerationAttemptKey=attemptKey;
export const gridGenerationAttemptMaterialOwner=(cardId:string)=>'grid-generation-attempt:'+cardId;
export async function readGridGenerationAttempt(cardId:string) {
  const saved=await loadAnalysisProjectSnapshot<GridGenerationAttempt>(attemptKey(cardId));
  return saved?.status==='running' && readGridGenerationCardRun(cardId)?.executionId!==saved.executionId
    ? {...saved,status:'interrupted' as const} : saved;
}
export interface GridGenerationCardRun {
  executionId: string;
  status: 'starting' | 'running' | 'stopping';
  sessionId?: string;
  runId?: string;
  registered: number;
  phase?: GridGenerationPhase;
  message?: string;
  wavefunctionMaterialId?: string;
  completed?: number;
  failed?: number;
  total?: number;
}
interface ActiveRun {
  generation: number;
  snapshot: GridGenerationCardRun;
  controller: AbortController;
  settled: Promise<void>;
}
const activeCards = new Map<string, ActiveRun>();
const listeners = new Set<() => void>();
const notify = () => { for (const listener of listeners) listener(); };

subscribeAnalysisProjectState(() => {
  const generation = gridProjectGeneration();
  for (const run of activeCards.values()) {
    if (run.generation !== generation) run.controller.abort();
  }
});

export function subscribeGridGenerationCardRuns(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function readGridGenerationCardRun(cardId: string): GridGenerationCardRun | null {
  const run = activeCards.get(cardId);
  return run?.generation === gridProjectGeneration() ? run.snapshot : null;
}

export function stopGridGenerationCard(cardId: string, executionId?: string): boolean {
  const run = activeCards.get(cardId);
  if (!run || run.generation !== gridProjectGeneration() || executionId && run.snapshot.executionId !== executionId) return false;
  run.controller.abort();
  return true;
}

export async function stopAndWaitGridGenerationCard(cardId:string, executionId?:string):Promise<boolean> {
  const run=activeCards.get(cardId);
  if (!run || !stopGridGenerationCard(cardId,executionId)) return false;
  await run.settled;
  return true;
}

export async function runGridGenerationCard({ cardId, expectedRevision, ...request }: GenerationRequest) {
  const generation = gridProjectGeneration();
  const card = gridWorkbenchCard(await getGridWorkbenchState(generation), cardId, expectedRevision);
  if (card.kind !== 'generate') throw Error('请选择生成 CUB 卡片。');
  const previous=request.retry ? await readGridGenerationAttempt(cardId) : undefined;
  if (generation!==gridProjectGeneration()) throw Error('格点卡片所属项目已切换。');
  if (request.retry && (!previous || !previous.materialId)) throw Error('上次运行没有可重试的材料来源。');
  const parameters=structuredClone(previous?.parameters ?? request.parameters);
  if (!parameters?.functions.length) throw Error('请选择待生成的格点函数。');
  const materialId=previous?.materialId ?? request.materialId, xtbOptions=structuredClone(previous?.xtb ?? request.xtb);
  const resultName=previous?.resultName ?? request.resultName;
  const attachmentIds=structuredClone(previous?.attachmentIds ?? request.attachmentIds ?? []);
  const recipeAttachments=structuredClone(previous?.recipeAttachments ?? request.recipeAttachments ?? {});
  const pending=parameters.functions.map((_spec,index)=>index).filter(index=>!previous?.settled[index] || previous.settled[index].error);
  if (!pending.length) throw Error('上次运行的格点函数均已完成。');
  if (!materialId && !request.source) throw Error('请选择此项目材料库中的结构或波函数。');
  if (readGridGenerationCardRun(cardId)) throw Error('此卡片已有正在进行的 Multiwfn 格点生成。');
  request.signal?.throwIfAborted();
  const controller = new AbortController();
  const signal = request.signal ? AbortSignal.any([controller.signal, request.signal]) : controller.signal;
  const executionId=crypto.randomUUID();
  let confirmSettled!:()=>void;
  const settled=new Promise<void>(resolve=>{confirmSettled=resolve;});
  let attempt: GridGenerationAttempt = {schema:1,executionId,parameters,materialId,resultName,xtb:xtbOptions,attachmentIds,recipeAttachments,
    materialRevision:previous?.materialRevision,wavefunctionMaterialId:previous?.wavefunctionMaterialId,
    settled:{...previous?.settled},outputs:[...previous?.outputs??[]],status:'running'};
  const run: ActiveRun = { generation, snapshot: { executionId, status:'starting',registered:attempt.outputs.length,
    total:parameters.functions.length,wavefunctionMaterialId:attempt.wavefunctionMaterialId }, controller, settled };
  const update = (patch: Partial<GridGenerationCardRun>) => { run.snapshot = { ...run.snapshot, ...patch }; notify(); };
  const activeProject = ()=>generation===gridProjectGeneration();
  const checkpoint = (patch:Partial<GridGenerationAttempt>) => {
    attempt={...attempt,...patch};
    if (activeProject()) updateRetainedAnalysisProjectSnapshots(new Map([[attemptKey(cardId),attempt]]));
  };
  const phase = (value:GridGenerationPhase,message?:string,wavefunctionMaterialId?:string) => {
    if (wavefunctionMaterialId && wavefunctionMaterialId!==attempt.wavefunctionMaterialId) checkpoint({wavefunctionMaterialId});
    update({phase:value,message,...(wavefunctionMaterialId?{wavefunctionMaterialId}:{}),...(signal.aborted?{}:{status:'running'})});
  };
  const retainMaterials=async()=>{
    const ids=[...new Set([materialId,attempt.wavefunctionMaterialId,
      ...(parameters.grid.mode==='reference'?[parameters.grid.fieldId]:[]),...attachmentIds.map(gridRecipeAttachmentId),
      ...Object.values(recipeAttachments).flatMap(rows=>rows.map(gridRecipeAttachmentId)),
    ].filter((id):id is string=>!!id))];
    const found=await Promise.all(ids.map(readProjectCubeMaterial));
    if (activeProject()) await setProjectCubeMaterialReferences(gridGenerationAttemptMaterialOwner(cardId),
      found.flatMap(entry=>entry?[entry.id]:[]));
  };
  const stopping = () => update({ status: 'stopping' });
  signal.addEventListener('abort', stopping, { once: true });
  activeCards.set(cardId, run);
  checkpoint({});
  notify();
  let input:GridGenerationMaterial|undefined, generated:GridGenerationMaterial|undefined;
  const attachmentSources=new Map<string,GridGenerationAttachment[]>(), attachmentFailures=new Map<string,unknown>();
  const attachmentLeases:Awaited<ReturnType<typeof resolveGridGenerationAttachments>>[]=[];
  let completed=card, result:Awaited<ReturnType<typeof generateProjectCubeFields>>={entries:[],errors:[]};
  let failure:unknown;
  try {
    if (materialId) await retainMaterials();
    signal.throwIfAborted();
    input=materialId ? await resolveGridGenerationMaterial(request.desktop,materialId,signal) : undefined;
    let source=input?.source ?? request.source!;
    const revision=source.context.sourceRevision;
    if (previous?.materialRevision && previous.materialRevision!==revision)
      throw Error('上次运行的来源材料修订已经变化，请重新发起。');
    const sourceMaterialName=previous?.sourceMaterialName??input?.material.name;
    checkpoint({materialRevision:revision,sourceMaterialName});
    if (xtbOptions) {
      if (source.kind!=='structure') throw Error('xTB 波函数需要结构来源。');
      if (previous?.wavefunctionMaterialId) {
        phase('molden','正在恢复上次运行已验证的 Molden',previous.wavefunctionMaterialId);
        generated=await resolveGridGenerationMaterial(request.desktop,previous.wavefunctionMaterialId,signal);
        if (generated.source.kind!=='wavefunction') throw Error('上次运行的波函数材料不可用。');
      } else {
        generated=await prepareGridXtbWavefunction({desktop:request.desktop,options:xtbOptions,source,sourceStructure:input?.structure??request.sourceStructure,
          runtimeDocumentId:request.runtimeDocumentId,runtimeRevision:request.runtimeRevision,runIdentity:{taskId:cardId,runId:executionId},
          signal,onPhase:phase,onCleanupError:request.onCleanupError});
      }
      source=generated.source;
      await retainMaterials();
    }
    phase('multiwfn','正在准备 Multiwfn 格点');
    const filtered=parameters.functions.filter((_spec,index)=>pending.includes(index));
    for (const spec of filtered) {
      if (spec.route!=='custom') continue;
      const recipe=spec.catalogueId??'custom', ids=recipeAttachments[recipe]??attachmentIds;
      if (!ids.length || attachmentSources.has(recipe) || attachmentFailures.has(recipe)) continue;
      try {
        const loaded=await resolveGridGenerationAttachments(request.desktop,ids,signal);
        attachmentLeases.push(loaded);
        attachmentSources.set(recipe,loaded.attachments);
      } catch(error) {signal.throwIfAborted();attachmentFailures.set(recipe,error);}
    }
    const known=attempt.outputs.filter(output=>pending.includes(output.functionIndex))
      .map(output=>({...output,functionIndex:pending.indexOf(output.functionIndex)}));
    const sourceStructure = input?.structure ?? generated?.structure ?? request.sourceStructure;
    const structuralName = input?.material.kind==='structure'
      ? sourceMaterialName?.replace(/ · 模型结构$/,'') : sourceStructure?.name;
    const structureSourceId = input?.material.source.id ?? (request.sourceStructure ? request.source?.context.sourceId : sourceStructure?.id);
    const roundingAngstrom = input?.material.provenance?.coordinateRoundingAngstrom;
    result = await generateProjectCubeFields({ ...request, signal, source, resultName,batchFunctionCount:parameters.functions.length,
      sourceMaterialId:generated?.material.id ?? input?.material.id,
      inputMaterial:input&&sourceMaterialName?{id:input.material.id,name:sourceMaterialName}:undefined,
      ...(structureSourceId && structuralName?.trim() ? { sourceModel:{
        id:structureSourceId,name:structuralName.trim(),structure:sourceStructure,
        ...(typeof roundingAngstrom==='number' ? {roundingAngstrom} : {}),
      }} : {}),
      attachments:attachmentSources,attachmentFailures,
      parameters:{...parameters,functions:filtered},previousOutputs:known,
      onSession(sessionId, runId) {
        update({ status:'running',phase:'multiwfn',sessionId,runId });
        request.onSession?.(sessionId, runId);
      },
      onRegistered(entry, index) {
        checkpoint({outputs:[...attempt.outputs,{functionIndex:pending[index],fieldId:entry.id,
          sourceRevision:entry.source.revision,filename:entry.source.name,datasetOrdinal:entry.datasetOrdinal}]});
        update({ registered:attempt.outputs.length });
        request.onRegistered?.(entry,pending[index]);
      },
      onFunctionSettled(index,error) {
        checkpoint({settled:{...attempt.settled,[pending[index]]:{error}}});
        const rows=Object.values(attempt.settled);
        update({completed:rows.filter(row=>!row.error).length,failed:rows.filter(row=>!!row.error).length});
        request.onFunctionSettled?.(pending[index],error);
      },
    });
  } catch(error) {
    failure=error;
    if (!signal.aborted) result.errors.push(error instanceof Error ? error.message : String(error));
  } finally {
    try {
      if (activeProject()) {
        const fields=attempt.outputs.map(output=>output.fieldId);
        const failureMessage=failure && !signal.aborted ? result.errors.at(-1) : undefined;
        checkpoint({status:signal.aborted?'stopped':result.errors.length ? fields.length?'partial':'failed':'completed',error:failureMessage});
        if (fields.length) {
          const current=gridWorkbenchCard(await getGridWorkbenchState(generation),cardId,card.revision);
          completed=await saveGridWorkbenchResult(cardId,current.revision,
            {id:crypto.randomUUID(),kind:'field',fieldId:fields.at(-1),fieldIds:fields},
            {kind:'field',fields} satisfies GridWorkbenchResult,generation);
        }
      }
    } finally {
      try { for (const lease of [...attachmentLeases,generated,input]) await lease?.release().catch(request.onCleanupError??(()=>{})); }
      finally {
        signal.removeEventListener('abort', stopping);
        if (activeCards.get(cardId) === run) activeCards.delete(cardId);
        notify();
        confirmSettled();
      }
    }
  }
  signal.throwIfAborted();
  return {...result,card:completed,executionId,attempt,wavefunctionMaterialId:attempt.wavefunctionMaterialId};
}
