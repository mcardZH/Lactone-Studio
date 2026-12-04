import type { Structure } from '../../core/types';
import { elementSymbol } from '../../core/elements';
import type { DesktopBridge } from '../../modeling/contracts';
import { getAnalysisProjectGeneration } from '../../projects/analysis-state';
import { borrowProjectCubeMaterial, type ProjectCubeMaterialReadSource } from '../../projects/cube-material-registry';
import { createRestoredManagedSource } from '../../projects/managed-source';
import { gridRecipeAttachmentId, type GridGenerationAttachment, type GridGenerationSource, type GridRecipeAttachment } from '../../results/grid-processing/generation-contracts';
import { gridStructureSource } from './grid-generation';

export interface GridGenerationMaterial {
  source: GridGenerationSource;
  material: Awaited<ReturnType<typeof borrowProjectCubeMaterial>>['entry'];
  structure?: Structure;
  release(): Promise<void>;
}
export type { GridGenerationAttachment } from '../../results/grid-processing/generation-contracts';

const nativeBasename=/^[A-Za-z0-9][A-Za-z0-9_.+()-]*$/;
const reservedBasename=/^(?:source(?:\.|$)|reference\.cub$|points\.txt$|point-values\.txt$|menu-input\.txt$|native-.+|settings\.ini$|atomwfn$|(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$))/i;

function managedOriginal(original:ProjectCubeMaterialReadSource,desktop:DesktopBridge,current:()=>void) {
  return createRestoredManagedSource({name:original.name,size:original.bytes,revision:original.sourceRevision,stream() {
    let offset=0;
    return new ReadableStream<Uint8Array>({async pull(controller) {
      current();
      if (offset===original.bytes) {controller.close();return;}
      const size=Math.min(1024**2,original.bytes-offset), bytes=await original.readRange(offset,size);
      current();
      if (bytes.byteLength!==size) throw Error('格点材料的分页内容不完整。');
      offset+=size;
      controller.enqueue(bytes);
    }},{highWaterMark:0});
  }},{
    beginProjectCompanionBundle:desktop.beginProjectCompanionBundle &&
      (request=>desktop.beginProjectCompanionBundle!({files:request.files.map(row=>({...row,revision:original.sourceRevision}))})),
    appendProjectCompanionBundle:desktop.appendProjectCompanionBundle?.bind(desktop),
    commitProjectCompanionBundle:desktop.commitProjectCompanionBundle?.bind(desktop),
    abortProjectCompanionBundle:desktop.abortProjectCompanionBundle?.bind(desktop),
    closeProjectCompanionBundle:desktop.closeProjectCompanionBundle?.bind(desktop),
    describeLaunchSource:desktop.describeLaunchSource?.bind(desktop),
  });
}

export function gridAttachmentLocalName(name:string,index:number,selection?:GridRecipeAttachment):string {
  if(selection && typeof selection!=='string'){
    const explicit=selection.fileName?.trim();
    if(selection.folder==='atomwfn'){
      const candidate=explicit || name;
      const element=/^([A-Za-z]{1,2})\s*\.wfn$/i.exec(candidate)?.[1];
      if(!element)throw Error('原子参考的工作名称需要元素符号及 .wfn，例如 H.wfn。');
      return elementSymbol(element)+'.wfn';
    }
    if(explicit){
      if (explicit.length>256 || !nativeBasename.test(explicit) || explicit.endsWith('.') || reservedBasename.test(explicit))
        throw Error('普通附件名称须为非保留的 ASCII 文件名。');
      return explicit;
    }
  }
  const extension=name.match(/\.[A-Za-z0-9]+$/)?.[0] ?? '.dat';
  return `attachment-${index+1}${extension}`;
}

export function gridAttachmentWorkingPath(name:string,index:number,selection?:GridRecipeAttachment):string {
  const base=gridAttachmentLocalName(name,index,selection);
  if(selection && typeof selection!=='string' && selection.folder==='atomwfn'){
    return 'atomwfn/'+base.slice(0,-4).padEnd(2,' ')+'.wfn';
  }
  return base;
}

export async function resolveGridGenerationAttachments(desktop:DesktopBridge,selections:readonly GridRecipeAttachment[],signal:AbortSignal) {
  const project=getAnalysisProjectGeneration(), releases:(()=>Promise<void>)[]=[], attachments:GridGenerationAttachment[]=[];
  const current=()=>{
    signal.throwIfAborted();
    if (project!==getAnalysisProjectGeneration())throw Error('格点材料所属项目已切换。');
  };
  const release=async()=>{
    const settled=await Promise.allSettled(releases.map(close=>close()));
    const failures=settled.filter(result=>result.status==='rejected').map(result=>result.reason);
    if (failures.length) throw new AggregateError(failures,'部分原生格点附件尚未确认释放。');
  };
  try {
    for (const [index,selection] of selections.entries()) {
      current();
      const lease=await borrowProjectCubeMaterial(gridRecipeAttachmentId(selection),{original:true});
      let managed:ReturnType<typeof managedOriginal>|undefined;
      releases.push(async()=>{try{await managed?.close();}finally{lease.release();}});
      current();
      if (!lease.original) throw Error(`${lease.entry.name} 缺少原生附件字节。`);
      const name=gridAttachmentLocalName(lease.entry.source.name,index,selection);
      const folder=typeof selection==='string'?undefined:selection.folder;
      managed=managedOriginal(lease.original,desktop,current);
      const descriptor=await managed.describe(signal);
      attachments.push({name,sourceToken:descriptor.token,sourceRevision:descriptor.revision,...(folder?{folder}:{})});
    }
    return {attachments,release};
  }catch(error){await release().catch(()=>{});throw error;}
}

export async function resolveGridGenerationMaterial(desktop: DesktopBridge, id: string, signal?: AbortSignal): Promise<GridGenerationMaterial> {
  const generation = getAnalysisProjectGeneration(), lease = await borrowProjectCubeMaterial(id);
  let managed: ReturnType<typeof createRestoredManagedSource> | undefined;
  const current = () => {
    signal?.throwIfAborted();
    if (getAnalysisProjectGeneration() !== generation) throw Error('格点材料所属项目已切换。');
  };
  const release = async () => { try { await managed?.close(); } finally { await lease.release(); } };
  try {
    current();
    const material = lease.entry;
    const context = {
      sourceId: material.source.id, sourceRevision: material.source.revision, generation: 0,
      jobIndex: material.source.jobIndex ?? null, sourceFrameIndex: material.source.frameIndex ?? null,
    };
    if (material.kind === 'structure' && lease.structure) {
      const source = await gridStructureSource(lease.structure);
      current();
      return {source:{...source,context}, material, structure:lease.structure, release};
    }
    if (material.kind !== 'wavefunction' || !lease.original) throw Error('请选择带原件的波函数或完整结构材料。');
    managed = managedOriginal(lease.original,desktop,current);
    const descriptor = await managed.describe(signal);
    current();
    return {material, structure:lease.structure, release, source:{
      kind:'wavefunction', name:descriptor.name, sourceToken:descriptor.token, sourceId:material.source.id,
      sourceRevision:descriptor.revision, context,
    }};
  } catch (error) {
    await release().catch(() => {});
    throw error;
  }
}
