import type { Structure } from '../../core/types';
import { electronicStateError } from '../../core/elements';
import { coordinatesFingerprint, graphFingerprint } from '../../core/modeling/graph';
import { validateAdvancedXtbResult } from '../../modeling/advanced/xtb-result';
import type { DesktopBridge } from '../../modeling/contracts';
import type { XtbElectronicArtifactBundle, XtbEvent, XtbRequest } from '../../modeling/xtb/contracts';
import { findProjectCubeMaterialByReuseKey, registerProjectCubeMaterial } from '../../projects/cube-material-registry';
import { getAnalysisProjectGeneration } from '../../projects/analysis-state';
import type { GridGenerationSource } from '../../results/grid-processing/generation-contracts';
import type { SurfaceProvenance } from '../../results/surface-contracts';
import { advancedMethodSolvents } from '../advanced/solvation';
import { resolveGridGenerationMaterial } from './grid-generation-material';

export interface GridXtbWavefunctionOptions {
  method: 'gfn2'|'gxtb';
  charge: number;
  multiplicity: number;
  solvation?: {model:'alpb';solvent:string};
  threads: number;
  maxSccIterations?: number;
}
export type GridGenerationPhase = 'xtb'|'molden'|'multiwfn';

const equivalent = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
async function sha256(bytes: Uint8Array<ArrayBuffer>) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),byte=>byte.toString(16).padStart(2,'0')).join('');
}
function fallbackStructure(source: Extract<GridGenerationSource,{kind:'structure'}>): Structure {
  return {id:source.context.sourceId,name:'结构',format:'xyz',atoms:source.atoms.map(({element,position:[x,y,z]},index)=>({id:`a${index+1}`,element,x,y,z})),
    charge:null,multiplicity:null,notes:[],cell:source.cell};
}
function validateOptions(structure:Structure, options:GridXtbWavefunctionOptions) {
  if (structure.cell?.pbc.some(Boolean) || structure.periodicSource) throw Error('当前 xTB 波函数入口只支持孤立分子。周期材料可选择已有波函数。');
  if (options.method !== 'gfn2' && options.method !== 'gxtb') throw Error('请选择可生成 Molden 的 xTB 方法。');
  const stateError=electronicStateError(structure.atoms,options.charge,options.multiplicity);
  if (stateError) throw Error(stateError);
  if (!Number.isSafeInteger(options.threads) || options.threads < 1 ||
    options.maxSccIterations !== undefined && (!Number.isSafeInteger(options.maxSccIterations) || options.maxSccIterations < 1))
    throw Error('xTB 线程与 SCC 迭代设置须为正整数。');
  if (options.solvation && (options.solvation.model !== 'alpb' || !advancedMethodSolvents(options.method,'alpb').includes(options.solvation.solvent)))
    throw Error('所选 xTB 波函数方法没有该 ALPB 溶剂参数。');
}

async function executeGridXtb(
  desktop: DesktopBridge, request: XtbRequest, signal: AbortSignal,
  onStatus?: (message: string) => void, onCleanupError?: (error: unknown) => void,
): Promise<{bundle: XtbElectronicArtifactBundle; structure: Structure}> {
  const { startXtb, onXtbEvent, commandXtb, readXtbElectronicArtifacts } = desktop;
  if (!startXtb || !onXtbEvent || !commandXtb || !readXtbElectronicArtifacts)
    throw Error('当前窗口缺少受管 xTB 波函数运行入口。');
  signal.throwIfAborted();
  const sessionId=crypto.randomUUID();
  let terminal: XtbEvent | undefined, accept!: (event:XtbEvent)=>void, stop: Promise<unknown> | undefined, seq=-1;
  const completion=new Promise<XtbEvent>(resolve=>{accept=resolve;});
  const unsubscribe=onXtbEvent(event=>{
    if (terminal || event.schema!==1 || event.sessionId!==sessionId || event.method!==request.method ||
      event.operation!=='xtb-singlepoint' || !equivalent(event.stamp,request.stamp) || !equivalent(event.runIdentity,request.runIdentity) ||
      !Number.isSafeInteger(event.seq) || event.seq<=seq) return;
    seq=event.seq;
    if (event.event==='completed' || event.event==='error' || event.event==='stopped') {
      terminal=event; accept(event);
    } else if (event.status) onStatus?.(event.status);
  });
  const cancel=()=>{ if (!terminal) stop??=commandXtb(sessionId,{command:'stop'}).catch(onCleanupError); };
  try {
    const starting=startXtb(request,sessionId);
    signal.addEventListener('abort',cancel,{once:true});
    if (signal.aborted) cancel();
    await starting;
    const event=await completion;
    if (event.event!=='completed') signal.throwIfAborted();
    if (event.event!=='completed' || event.exit?.code!==0 || event.exit.signal!==null || !event.electronicArtifacts)
      throw Error(event.error?.message ?? event.reason ?? 'xTB 未正常完成可用的 Molden 波函数。');
    const {artifactId,files}=event.electronicArtifacts;
    const structure=validateAdvancedXtbResult(request,event.coordinates!,event.metadata!,event.effectiveResources);
    const bundle=await readXtbElectronicArtifacts(artifactId);
    if (bundle.artifactId!==artifactId || bundle.sessionId!==sessionId || !equivalent(bundle.stamp,request.stamp) ||
      !equivalent(bundle.runIdentity,request.runIdentity) || !equivalent(bundle.files.map(({text:_text,...file})=>file),files) ||
      !bundle.files.some(file=>file.role==='molden') || !bundle.files.some(file=>file.role==='stdout') ||
      bundle.metadata.energyHartree!==event.metadata!.energyHartree)
      throw Error('xTB 波函数及原生作业回执没有匹配，已保留受管原件。');
    validateAdvancedXtbResult(request,bundle.metadata.orderedAtoms,bundle.metadata);
    return {bundle,structure};
  } finally {
    signal.removeEventListener('abort',cancel);
    await stop;
    unsubscribe();
  }
}

interface PrepareGridXtbOptions {
  desktop: DesktopBridge;
  options: GridXtbWavefunctionOptions;
  source: Extract<GridGenerationSource,{kind:'structure'}>;
  sourceStructure?: Structure;
  runtimeDocumentId?: string;
  runtimeRevision?: number;
  runIdentity: NonNullable<XtbRequest['runIdentity']>;
  signal: AbortSignal;
  onPhase?(phase: GridGenerationPhase, message?: string, materialId?: string): void;
  onCleanupError?(error: unknown): void;
}

export async function prepareGridXtbWavefunction({
  desktop, options, source, sourceStructure, runtimeDocumentId, runtimeRevision=0, runIdentity, signal, onPhase, onCleanupError,
}: PrepareGridXtbOptions) {
  const project=getAnalysisProjectGeneration();
  const current=()=>{
    signal.throwIfAborted();
    if (project!==getAnalysisProjectGeneration()) throw Error('格点材料所属项目已切换。');
  };
  const structure=structuredClone(sourceStructure ?? fallbackStructure(source));
  structure.charge=options.charge;
  structure.multiplicity=options.multiplicity;
  for (const [index,atom] of structure.atoms.entries()) atom.id??=`cub-atom-${index+1}`;
  validateOptions(structure,options);
  if (!desktop.gridXtbProviderInfo) throw Error('当前环境缺少 xTB 求值器身份核验入口。');
  const provider=await desktop.gridXtbProviderInfo(options.method);
  current();
  const identity={source:[source.context.sourceId,source.context.sourceRevision,source.context.jobIndex,source.context.sourceFrameIndex],
    atoms:structure.atoms.map(({element,x,y,z})=>[element,x,y,z]),method:options.method,charge:options.charge,
    multiplicity:options.multiplicity,solvation:options.solvation?.solvent??null,threads:options.threads,maxSccIterations:options.maxSccIterations??250};
  const keyFor=async(fingerprint:string)=>'grid-xtb-molden:'+await sha256(new TextEncoder().encode(JSON.stringify([identity,fingerprint])));
  const matched=await findProjectCubeMaterialByReuseKey(await keyFor(provider.fingerprint));
  current();
  if (matched) {
    onPhase?.('molden','已复用相同结构快照和计算设置的 Molden',matched.id);
    const resolved=await resolveGridGenerationMaterial(desktop,matched.id,signal);
    return {...resolved,reused:true};
  }
  if (!runtimeDocumentId) throw Error('请打开此项目的格点处理标签，再运行 xTB 波函数。');
  const request:XtbRequest={
    stamp:{documentId:runtimeDocumentId,revision:runtimeRevision,graphFingerprint:graphFingerprint(structure),
      coordinatesFingerprint:coordinatesFingerprint(structure),constraintsFingerprint:JSON.stringify({frozenAtomIds:[],coordinates:[]})},
    structure,method:options.method,charge:options.charge,uhf:options.multiplicity-1,calculation:'singlepoint',
    electronicProperties:true,runIdentity,threads:options.threads,maxSccIterations:options.maxSccIterations??250,
    solvation:options.solvation,frozenAtomIds:[],constraints:[],internalConstraintsConfirmed:false,
  };
  onPhase?.('xtb','正在准备原生 xTB 单点');
  const {bundle,structure:calculated}=await executeGridXtb(desktop,request,signal,message=>onPhase?.('xtb',message),onCleanupError);
  // An already completed wavefunction is an independent scientific material.
  // Keep it even if a stop was requested during the return of the closed job.
  if (getAnalysisProjectGeneration()!==project) throw Error('项目已切换，原生波函数仍保有受管来源。');
  const providerId=bundle.metadata.engineIdentity?.sha256;
  if (typeof providerId!=='string' || !/^[a-f0-9]{64}$/.test(providerId)) throw Error('已完成 xTB 计算缺少实际求值器身份。');
  const original=bundle.files.find(file=>file.role==='molden')!;
  const derived=bundle.files.find(file=>file.role==='analysis-molden');
  if (options.method==='gxtb' && (!derived || bundle.metadata.moldenConversion?.originalSha256!==original.sha256 ||
    bundle.metadata.moldenConversion?.derivedSha256!==derived.sha256))
    throw Error('g-xTB 原件缺少与其严格匹配的 Multiwfn 分析表示。原生文件已保留。');
  const provenance:SurfaceProvenance={
    backend:{name:options.method==='gfn2'?'GFN2-xTB':'g-xTB',version:bundle.metadata.version},
    sourceIds:[source.context.sourceId],
    parameters:{charge:options.charge,multiplicity:options.multiplicity,sccIterations:bundle.metadata.sccIterations!,
      maxSccIterations:request.maxSccIterations!,threads:bundle.metadata.threads,energyHartree:bundle.metadata.energyHartree,
      solvent:options.solvation?.solvent??'none',engineFingerprint:providerId,sourceRevision:source.context.sourceRevision},
    rawArtifacts:bundle.files.map(file=>({role:file.role,name:file.name,revision:file.sha256})),notices:[],
  };
  let originalMaterialId:string|undefined;
  async function registerFile(file:typeof original, reusable:boolean) {
    const bytes=new TextEncoder().encode(file.text);
    if (bytes.byteLength!==file.bytes || await sha256(bytes)!==file.sha256) throw Error('Molden 内容与原生 SHA-256 回执不符。');
    if (getAnalysisProjectGeneration()!==project) throw Error('项目已切换，原生波函数仍保有受管来源。');
    return registerProjectCubeMaterial({
      kind:reusable?'wavefunction':'file',source:{id:`xtb-molden:${file.sha256}`,name:file.name,revision:file.sha256,format:'molden',
        program:provenance.backend.name,programVersion:provenance.backend.version,
        jobIndex:source.context.jobIndex,frameIndex:source.context.sourceFrameIndex},
      original:{bytes:bytes.byteLength,sourceRevision:file.sha256,async readRange(offset,length){return bytes.subarray(offset,offset+length);}},
      structure:calculated,
      provenance:{...provenance,parameters:{...provenance.parameters,...(originalMaterialId?{originalMaterialId}:{})}},
      ...(reusable?{reuseKey:await keyFor(providerId as string)}:{}),
    });
  }
  onPhase?.('molden','正在接管原生 Molden');
  const raw=await registerFile(original,!derived);
  originalMaterialId=raw.id;
  const usable=derived?await registerFile(derived,true):raw;
  onPhase?.('molden','Molden 已加入材料库',usable.id);
  try {
    const release=await desktop.releaseXtbElectronicArtifacts?.(bundle.artifactId);
    if (!release?.released) throw Error('原生 xTB 临时副本尚未确认释放。');
  } catch (error) { onCleanupError?.(error); }
  current();
  const resolved=await resolveGridGenerationMaterial(desktop,usable.id,signal);
  return {...resolved,reused:false};
}
