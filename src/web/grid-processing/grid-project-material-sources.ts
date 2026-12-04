import type { Structure } from '../../core/types';
import { applyFrameBondOverride, frameBondIdentityKey, type FrameBondIdentity } from '../../core/modeling/frame-bond-overrides';
import type { ModelDocument } from '../../modeling/contracts';
import type { TrajectoryResult } from '../../results/contracts';
import { readPostprocessFileSourceBytes, type PostprocessFileAttachment, type PostprocessFileExtraSource } from '../../results/postprocess-document';
import { isScientificFileSource } from '../../results/postprocess-sources';
import { snapshotProjectCubeMaterialOriginal } from '../../projects/cube-material-registry';
import { getPreparedTrajectoryFrame } from '../../results/prepared-trajectory';
import { trajectoryViewDocument } from '../../results/playback';
import { scientificFrameForModel } from '../modeling/scientific-frame-source';
import type { AnalysisCanvas, SubmittedScientificFrame } from '../results/analysis-canvas';
import { gridStructureSource } from './grid-generation';
import type { GridProjectMaterialCandidate } from './grid-workbench-material-actions';

type ProjectCandidateBase = Pick<GridProjectMaterialCandidate,'sourceDocumentId'|'label'>;
type OriginalReader = (start:number,end:number,signal?:AbortSignal)=>Promise<Uint8Array>;
export type GridProjectStructureCandidate = GridProjectMaterialCandidate & { assertCurrent():void };
export interface GridSubmittedTrajectoryFrame {
  submitted: SubmittedScientificFrame;
  bondIdentity?: FrameBondIdentity;
}

/** The older submitted scene is usable while its successor is preparing. */
export function readGridSubmittedTrajectoryFrame(canvas?:AnalysisCanvas, retained?:GridSubmittedTrajectoryFrame):GridSubmittedTrajectoryFrame|undefined {
  const submitted=canvas?.displayOnlySourcePreview?undefined:canvas?.readSubmittedScientificFrame?.();
  if(!submitted)return retained;
  if(canvas?.result===submitted.result&&canvas.frameIndex===submitted.index)return {submitted,bondIdentity:canvas.frameBondIdentity};
  return retained?.submitted===submitted?retained:{submitted};
}

/** Send the native geometry contract and retain the full source for renderer-side provenance. */
export async function gridGenerationFromProjectStructure(candidate:GridProjectStructureCandidate,documentRevision:number,signal?:AbortSignal){
  const {structure}=await candidate.acquire(signal);
  if(!structure)throw Error('当前项目来源没有所选帧的原子坐标。');
  const source=await gridStructureSource(structure,candidate.sourceDocumentId,documentRevision);
  signal?.throwIfAborted();
  candidate.assertCurrent();
  return {source:{...source,context:{...source.context,sourceId:candidate.sourceId??source.context.sourceId,
    sourceRevision:candidate.sourceRevision,jobIndex:candidate.jobIndex??null,sourceFrameIndex:candidate.frameIndex??null}},sourceStructure:structure};
}

function displayedSourceFrame(structure:Structure,result?:TrajectoryResult,index?:number,bondOwner?:ModelDocument,identity?:FrameBondIdentity) {
  const prepared=result&&index!==undefined ? getPreparedTrajectoryFrame(result,index) : undefined;
  const model=scientificFrameForModel(structure,prepared);
  return result&&index!==undefined&&bondOwner&&identity
    ? applyFrameBondOverride(bondOwner,trajectoryViewDocument(result,model,index),identity).draft.structure : model;
}

/** Acquire the exact byte source into the material's independent paged lease. */
async function snapshotOriginal(name:string, size:number, read:OriginalReader, assertCurrent:()=>void, signal?:AbortSignal) {
  return snapshotProjectCubeMaterialOriginal({name,bytes:size,read,assertCurrent,signal});
}

export function gridProjectStructureCandidate(base:ProjectCandidateBase, options:{
  sourceId:string; sourceRevision:string; frameIndex?:number; result?:TrajectoryResult;
  structure?:Structure; electronicStateConfirmed?:boolean; index?:number;
  bondOwner?:ModelDocument; frameBondIdentity?:FrameBondIdentity; assertCurrent():void;
}):GridProjectStructureCandidate {
  const {result, sourceId, index, frameIndex, bondOwner, frameBondIdentity}=options;
  const override=frameBondIdentity && bondOwner?.frameBondOverrides?.[frameBondIdentityKey(frameBondIdentity)];
  // A new confirmed display graph is a distinct material snapshot of the same
  // frame. Keeping the graph revision in the identity avoids reopening an older
  // material that no longer reflects the user's confirmed bonds.
  const sourceRevision=override?.graph
    ? JSON.stringify([options.sourceRevision,frameBondIdentity,bondOwner?.revision]) : options.sourceRevision;
  return {...base,id:JSON.stringify(['structure',base.sourceDocumentId,sourceId,sourceRevision,result?.id??null,frameIndex??null]),
    kind:'structure',sourceId,sourceRevision,resultId:result?.id,jobIndex:result?.jobIndex,frameIndex,
    format:options.structure?.format,program:result?.source.software,assertCurrent:options.assertCurrent,
    async acquire(signal){
      signal?.throwIfAborted();options.assertCurrent();
      const structure=options.structure??(result&&index!==undefined?await result.getFrame(index,signal):undefined);
      signal?.throwIfAborted();options.assertCurrent();
      if(!structure?.atoms.length)throw new Error('当前项目来源没有所选帧的原子坐标。');
      const frame=displayedSourceFrame(structure,result,index,bondOwner,frameBondIdentity);
      return {structure:structuredClone(frame),electronicStateConfirmed:options.electronicStateConfirmed===true};
    },
  };
}

export function gridProjectAttachmentCandidate(base:ProjectCandidateBase, attachment:PostprocessFileAttachment, options:{
  result?:TrajectoryResult; frameIndex?:number; assertCurrent():void;
  pairedFrame?:{ index:number; bondOwner?:ModelDocument; identity?:FrameBondIdentity };
}):GridProjectMaterialCandidate {
  const source=attachment.source, fileOnly=isScientificFileSource(source);
  const result=options.result??(fileOnly?undefined:source.result);
  const identity=fileOnly?source.identity:source.result.source, metadata=fileOnly?undefined:source.metadata;
  const kind=source.kind==='fchk'||source.kind==='molden'||attachment.role==='wavefunction'?'wavefunction':'output';
  const frameIndex=options.frameIndex??(metadata && result?.frames.length===1 ? result.frames[0].sourceFrameIndex??0 : undefined);
  const sourceRevision=metadata?.sourceRevision??identity.sha256??identity.id;
  return {...base,id:JSON.stringify([kind,base.sourceDocumentId,identity.id,sourceRevision,result?.id??null,frameIndex??null,attachment.role??null]),
    kind,sourceId:identity.id,sourceRevision,resultId:result?.id,jobIndex:result?.jobIndex,frameIndex,
    format:source.kind,role:attachment.role,program:source.software,
    async acquire(signal){
      options.assertCurrent();
      let structure = metadata?.structure;
      const pair = options.pairedFrame;
      if (structure && pair && result) {
        const frame = await result.getFrame(pair.index,signal)
          .then(raw=>displayedSourceFrame(raw,result,pair.index,pair.bondOwner,pair.identity)).catch(()=>undefined);
        signal?.throwIfAborted();
        options.assertCurrent();
        const corresponding=frame?.atoms.length===structure.atoms.length
          && frame.atoms.every((atom,index)=>atom.element===structure!.atoms[index].element);
        const usesPeriodicImages=frame?.bonds?.some(bond=>bond.image?.some(Boolean));
        if (frame && corresponding && frame.bonds !== undefined
          && (!usesPeriodicImages || structure.cell && JSON.stringify(frame.cell)===JSON.stringify(structure.cell))) {
          structure={...structure,bonds:frame.bonds,bondSource:frame.bondSource};
        }
      }
      await readPostprocessFileSourceBytes(attachment,0,0,signal);
      const original=await snapshotOriginal(identity.name,identity.size,(start,end,guard)=>readPostprocessFileSourceBytes(attachment,start,end,guard),options.assertCurrent,signal);
      return {original,originalName:identity.name,...(structure?{structure:structuredClone(structure)}:{})};
    },
  };
}

export function gridProjectExtraSourceCandidate(base:ProjectCandidateBase, source:PostprocessFileExtraSource, assertCurrent:()=>void):GridProjectMaterialCandidate {
  return {...base,id:JSON.stringify(['file',base.sourceDocumentId,source.sourceId,source.revision,source.role??null]),
    kind:'output',sourceId:source.sourceId,sourceRevision:source.revision,format:source.format,role:source.role,
    async acquire(signal){
      const original=await snapshotOriginal(source.name,source.byteSize,source.readRange.bind(source),assertCurrent,signal);
      return {original,originalName:source.name};
    },
  };
}
