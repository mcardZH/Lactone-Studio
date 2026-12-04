import { useEffect, useRef, useState } from 'react';
import { getAnalysisProjectGeneration, subscribeAnalysisProjectEntry, subscribeAnalysisProjectState } from '../../projects/analysis-state';
import { listProjectCubeFields, subscribeProjectCubeBook, type ProjectCubeFieldEntry } from '../../projects/cube-field-registry';
import {
  borrowSurfaceMaterialPair, loadSurfaceMaterialSelection, saveSurfaceMaterialSelection,
  surfaceMaterialEligible, surfaceMaterialSelectionKey, type SurfaceMaterialIds, type SurfaceMaterialPairLease, type SurfaceMaterialSelection,
} from '../../projects/surface-project-materials';
import type { SurfaceContext, SurfaceFunction, SurfaceScalarField } from '../../results/surface-contracts';
import { InputSettingsField } from '../InputSettingsFields';
import { InputSettingsAction } from '../InputSettingsLayout';
import WorkspaceChoiceDialog from '../WorkspaceChoiceDialog';

export function useProjectSurfaceMaterials({analysisId,context,fn,geometry,active}: {
  analysisId?:string; context:SurfaceContext; fn:SurfaceFunction; active:boolean;
  geometry?:(field:SurfaceScalarField)=>string|null;
}) {
  const key=analysisId&&context.documentId&&geometry ? surfaceMaterialSelectionKey(analysisId,context,fn) : undefined;
  const [stored,setStored]=useState<{key:string;selection:SurfaceMaterialSelection|undefined;error?:string}>();
  const [loaded,setLoaded]=useState<{key:string;selection:SurfaceMaterialSelection;lease?:SurfaceMaterialPairLease;error?:string}>();
  const [retry,setRetry]=useState(0);
  const [generation,setGeneration]=useState(getAnalysisProjectGeneration);
  useEffect(()=>subscribeAnalysisProjectState(()=>setGeneration(getAnalysisProjectGeneration())),[]);
  const selection=stored?.key===key ? stored?.selection : undefined;
  const contextEpoch=context.activationEpoch;
  const current=useRef({key,context,fn,active,contextEpoch,geometry});current.current={key,context,fn,active,contextEpoch,geometry};
  useEffect(()=>{
    if (!key) return;
    let attached=true, serial=0;
    const refresh=()=>{
      const request=++serial,generation=getAnalysisProjectGeneration();
      void loadSurfaceMaterialSelection(key).then(selection=>{
        if(attached&&request===serial&&generation===getAnalysisProjectGeneration())setStored({key,selection});
      },error=>{if(attached&&request===serial)setStored({key,selection:undefined,error:String(error?.message??error)});});
    };
    const off=subscribeAnalysisProjectEntry(key,refresh);refresh();
    return()=>{attached=false;off();};
  },[key,generation]);
  useEffect(()=>{
    if(!key||!selection||!active||!current.current.geometry)return;
    let attached=true, retained:SurfaceMaterialPairLease|undefined;
    const {context,fn,geometry}=current.current, generation=getAnalysisProjectGeneration();
    const ids={shape:selection.shape.materialId,mapping:selection.mapping.materialId};
    void borrowSurfaceMaterialPair(ids,context,fn,geometry,{expected:selection}).then(lease=>{
      if(!attached||generation!==getAnalysisProjectGeneration()){lease.release();return;}
      retained=lease;setLoaded({key,selection,lease});
    },error=>{if(attached&&generation===getAnalysisProjectGeneration())setLoaded({key,selection,error:String(error?.message??error)});});
    return()=>{attached=false;if(retained){retained.release();setLoaded(value=>value?.lease===retained?undefined:value);}};
  },[key,selection,active,contextEpoch,retry,generation]);
  const activeLoad=active&&loaded?.key===key&&loaded?.selection===selection ? loaded : undefined;

  async function select(ids:SurfaceMaterialIds,isovalue:number) {
    const state=current.current;
    if(!state.key||!state.geometry||!state.active)throw Error('当前来源未开放同项目 CUB 选择。');
    const generation=getAnalysisProjectGeneration();
    const verify=()=>{
      if(generation!==getAnalysisProjectGeneration()||current.current.key!==state.key||!current.current.active
        ||current.current.contextEpoch!==state.contextEpoch)throw Error('选择 CUB 时当前项目或来源已切换。');
    };
    const lease=await borrowSurfaceMaterialPair(ids,state.context,state.fn,state.geometry,{selecting:true});
    try {
      verify();lease.pair(isovalue);
      await saveSurfaceMaterialSelection(state.key,lease.selection,verify);
    } finally {lease.release();}
  }
  async function clear() {
    const state=current.current, generation=getAnalysisProjectGeneration();
    if(!state.key||!state.active)return;
    await saveSurfaceMaterialSelection(state.key,undefined,()=>{
      if(generation!==getAnalysisProjectGeneration()||current.current.key!==state.key||!current.current.active)
        throw Error('清除 CUB 时当前项目或来源已切换。');
    });
  }
  return {available:!!key,selection,lease:activeLoad?.lease,loading:!!selection&&!activeLoad,
    error:activeLoad?.error??(stored?.key===key?stored?.error:undefined),retry:()=>setRetry(value=>value+1),select,clear};
}

export function ProjectCubeMaterialPicker({context,fn,selection,onConfirm,onCancel}: {
  context:SurfaceContext; fn:SurfaceFunction; selection?:SurfaceMaterialSelection;
  onConfirm(ids:SurfaceMaterialIds):Promise<void>; onCancel():void;
}) {
  const [entries,setEntries]=useState<readonly ProjectCubeFieldEntry[]|null>(null);
  const [shape,setShape]=useState(selection?.shape.materialId??''),[mapping,setMapping]=useState(selection?.mapping.materialId??'');
  const [pending,setPending]=useState(false),[error,setError]=useState('');
  useEffect(()=>{
    let attached=true, serial=0;
    const refresh=()=>{
      const request=++serial,generation=getAnalysisProjectGeneration();
      void listProjectCubeFields().then(rows=>{
        if(attached&&request===serial&&generation===getAnalysisProjectGeneration())setEntries(rows);
      },reason=>{if(attached&&request===serial)setError(String(reason?.message??reason));});
    };
    const off=subscribeProjectCubeBook(refresh);refresh();return()=>{attached=false;off();};
  },[]);
  const density=entries?.filter(row=>surfaceMaterialEligible(row,context,'electron-density'))??[];
  const maps=entries?.filter(row=>surfaceMaterialEligible(row,context,fn))??[];
  const choice=(label:string,value:string,rows:readonly ProjectCubeFieldEntry[],set:(value:string)=>void)=><InputSettingsField label={label}>
    <select aria-label={label} value={value} disabled={pending} onChange={event=>set(event.currentTarget.value)}>
      <option value="">选择 CUB</option>{rows.map(row=><option key={row.id} value={row.id}>{row.alias} · {row.name}</option>)}
    </select>
  </InputSettingsField>;
  async function confirm() {
    setPending(true);setError('');
    try {await onConfirm({shape,mapping});}
    catch(reason){setError(reason instanceof Error?reason.message:String(reason));setPending(false);}
  }
  return <WorkspaceChoiceDialog title="从材料库选用" onCancel={()=>{if(!pending)onCancel();}} actions={<>
    <InputSettingsAction disabled={pending} onClick={onCancel}>取消</InputSettingsAction>
    <InputSettingsAction variant="primary" disabled={pending||!density.some(row=>row.id===shape)||!maps.some(row=>row.id===mapping)} onClick={()=>void confirm()}>选用</InputSettingsAction>
  </>}>
    {choice('电子密度 CUB',shape,density,setShape)}{choice(`${fn.toUpperCase()} 映射 CUB`,mapping,maps,setMapping)}
    {entries===null&&!error&&<output role="status">正在加载本项目 CUB。</output>}
    {entries!==null&&(!density.length||!maps.length)&&<output role="status">当前来源与帧缺少可选用的一对 CUB。</output>}
    {error&&<p role="alert" className="postprocess-warning">{error}</p>}
  </WorkspaceChoiceDialog>;
}
