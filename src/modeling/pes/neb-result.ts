import type { PesHessianReference, PesPathRecord, PesRun } from './contracts';

const objectRows = (value: unknown): Record<string,unknown>[] => Array.isArray(value)
  ? value.filter((item): item is Record<string,unknown> => !!item && typeof item==='object' && !Array.isArray(item))
  : [];
const number = (value: unknown) => typeof value==='number'&&Number.isFinite(value)?value:undefined;
const bead = (value:unknown) => typeof value==='number'&&Number.isSafeInteger(value)&&value>0?value:undefined;

export function nebResultEvidence(provenance:Record<string,unknown>) {
  if(provenance.nebV2!==true)return undefined;
  const stationaryPoints=objectRows(provenance.stationaryPoints).flatMap(row=>{
    const n=bead(row.bead),label=row.label,energyHartree=number(row.energyHartree);
    if(n===undefined||typeof label!=='string'||!(/^(TS|Int|peak)\d+$/.test(label))||energyHartree===undefined)return [];
    const verificationMode=row.verificationMode==='full-hessian'||row.verificationMode==='lanczos-3mode-check'
      ?row.verificationMode:undefined;
    const count=number(row.imaginaryCount);
    const imaginaryCount=count!==undefined&&Number.isSafeInteger(count)&&count>=0?count:undefined;
    return [{bead:n,label,energyHartree,verificationMode,imaginaryCount,climbingImage:row.climbingImage===true,
      principalImaginaryCm1:number(row.principalImaginaryCm1)}];
  });
  const zoomWindows=objectRows(provenance.zoomWindows).flatMap(row=>{
    const start=bead(row.finalFirstBead),end=bead(row.finalLastBead);
    return start!==undefined&&end!==undefined&&end>=start?[{firstBead:start,lastBead:end,beforeBeads:bead(row.beforeBeads),afterBeads:bead(row.afterBeads)}]:[];
  });
  const segmentBarriers=objectRows(provenance.segmentBarriers).flatMap(row=>{
    const n=bead(row.segment),peakBead=bead(row.peakBead),forward=number(row.forwardKcalMol),reverse=number(row.reverseKcalMol);
    if(n===undefined||peakBead===undefined||forward===undefined||reverse===undefined)return [];
    return [{segment:n,peakBead,forwardKcalMol:forward,reverseKcalMol:reverse}];
  });
  const ociHandoffs=objectRows(provenance.ociHandoffs).flatMap(row=>{
    if(typeof row.status!=='string')return [];
    return [{status:row.status,imaginaryCount:number(row.imaginaryCount),
      verificationMode:typeof row.verificationMode==='string'?row.verificationMode:undefined}];
  });
  const endpoints=objectRows([provenance.endpointBarrierReference])[0];
  const adjustedEndpoints=Array.isArray(endpoints?.actualHartree)&&Array.isArray(endpoints.effectiveHartree)&&
    endpoints.actualHartree.some((value,index)=>value!==(endpoints.effectiveHartree as unknown[])[index]);
  return {stationaryPoints,zoomWindows,segmentBarriers,ociHandoffs,adjustedEndpoints,
    initializer:provenance.pathInitializer,asnebSurvey:provenance.asnebSurvey===true};
}

export type NebPathEvidence = NonNullable<ReturnType<typeof nebResultEvidence>>;

export function nebStationaryLabel(point:NebPathEvidence['stationaryPoints'][number], single=false, climbingImage=point.climbingImage) {
  if(point.label.startsWith('Int'))return point.label;
  if(point.label.startsWith('peak'))return climbingImage?(single?'CI':'CI'+point.label.slice(4)):'峰 '+point.label.slice(4);
  return point.verificationMode==='full-hessian'&&point.imaginaryCount===1?(single?'TS':point.label):'候选鞍点 '+point.label.slice(2);
}

export function nebEvidenceFrameIndex(record:PesPathRecord,n:number) {
  return record.frames.findIndex(frame=>frame.bead===n);
}

export function nebTerminalLanding(record:PesPathRecord, provenance:Record<string,unknown>) {
  if(record.phase!=='ci-neb-v2-final')return;
  const saddle=nebResultEvidence(provenance)?.stationaryPoints.find(point=>point.label==='TS1');
  if(saddle){
    const frame=record.frames.find(item=>item.bead===saddle.bead);
    if(frame)return frame;
  }
  return record.frames.reduce<PesPathRecord['frames'][number]|undefined>((best,item)=>
    Number.isFinite(item.energyHartree)&&(!best||item.energyHartree!>best.energyHartree!)?item:best,undefined);
}

export function retainedOciVibrations(run:PesRun,recordId:string,frameId:string) {
  const result=run.result;
  if(run.request.operation!=='path'||result?.lastPathRecordId!==recordId||
    !result.pathRecords?.some(record=>record.id===recordId&&record.phase==='ci-neb-v2-final'))return;
  const entry=result.ociVibrations?.find(item=>item.frameId===frameId);
  if(!entry)return;
  const primary=result.hessian as PesHessianReference|undefined;
  const hessian=entry.hessian??(primary?.frameId===entry.frameId?primary:undefined);
  const frequencies=entry.frequencies??(primary?.frameId===entry.frameId?result.frequencies:undefined);
  const frame=result.frames.find(item=>item.id===entry.frameId&&item.bead===entry.bead);
  if(!frame||hessian?.frameId!==entry.frameId||!Array.isArray(hessian.matrixHartreePerBohr2)||
    !Array.isArray(frequencies)||!frequencies.length||frequencies.some(mode=>!Array.isArray(mode?.displacements)))return;
  return {...entry,frame,hessian,frequencies};
}
