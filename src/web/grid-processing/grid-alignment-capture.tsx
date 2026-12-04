import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Structure } from '../../core/types';
import { borrowProjectCubeField, type ProjectCubeFieldEntry } from '../../projects/cube-field-registry';
import type { SurfaceScalarField } from '../../results/surface-contracts';
import { InputSettingsSection } from '../InputSettingsLayout';
import { DismissibleNotice } from '../DismissibleNotice';
import { AtomChoice } from './GridWorkbenchControls';
import type { GridViewportScene } from './grid-view';
import { gridProjectGeneration } from './grid-workbench-state';

export type GridAlignmentSide = 'moving'|'target';
interface PickRequest {
  id:string;
  cardId:string;
  side:GridAlignmentSide;
  fieldId:string;
  text:string;
  serial:number;
}
interface PickSource {
  requestId:string;
  structure:Structure;
  field:SurfaceScalarField;
  entry:ProjectCubeFieldEntry;
}
let cameraSerial = Date.now();
const atomIndices = (text:string) => text.trim().split(/[,，\s]+/).filter(Boolean).map(Number);

export function useGridAlignmentCapture({active,generation,makeStructure,fieldColor,onUse}: {
  active:boolean;
  generation:number;
  makeStructure(field:SurfaceScalarField,entry:ProjectCubeFieldEntry):Structure|undefined;
  fieldColor(entry:ProjectCubeFieldEntry):string;
  onUse(info:{cardId:string;side:GridAlignmentSide;fieldId:string;text:string}):void;
}) {
  const [request,setRequest] = useState<PickRequest>();
  const [source,setSource] = useState<PickSource>();
  const [error,setError] = useState('');
  useEffect(()=>{if(!active)setRequest(undefined);},[active]);
  useEffect(()=>{setRequest(undefined);setSource(undefined);setError('');},[generation]);
  const requestId=request?.id, fieldId=request?.fieldId;
  useEffect(()=>{
    if(!requestId||!fieldId)return;
    let live=true;
    let release:(()=>void)|undefined;
    void borrowProjectCubeField(fieldId).then(lease=>{
      if(!live||gridProjectGeneration()!==generation){lease.release();return;}
      release=lease.release;
      const structure=makeStructure(lease.field,lease.entry);
      if(!structure||structure.atoms.length<3) {
        setError('可用原子少于 3 个，请换用含共同原子的 CUB。');
        setRequest(undefined);
      } else setSource({requestId,structure,field:lease.field,entry:lease.entry});
    },reason=>{
      if(live) {
        setError(reason instanceof Error?reason.message:String(reason));
        setRequest(undefined);
      }
    });
    return ()=>{live=false;release?.();};
  },[requestId,fieldId,generation,makeStructure]);

  const ready=request&&source?.requestId===request.id?source:undefined;
  const choices=useMemo(()=>new Map(ready?.structure.atoms.flatMap((atom,index)=>atom.id?[[atom.sourceIndex??index+1,atom.id] as const]:[])??[]),[ready]);
  const indices=useMemo(()=>request ? atomIndices(request.text) : [],[request?.text]);
  const valid=indices.length>=3&&new Set(indices).size===indices.length&&indices.every(index=>choices.has(index));
  const label=request?.side==='moving'?'待对齐原子编号':'参考原子编号';
  const cancel=useCallback(()=>{setRequest(undefined);setSource(undefined);setError('');},[]);
  function begin(cardId:string,side:GridAlignmentSide,fieldId:string,text:string) {
    setError('');setRequest({id:crypto.randomUUID(),cardId,side,fieldId,text,serial:++cameraSerial});
  }
  function updateText(text:string) {
    setError('');setRequest(current=>current&&({...current,text}));
  }
  function confirm() {
    if(!valid||!request||!ready) {
      setError('请按对应顺序选用至少 3 个不同且有效的原子。');return;
    }
    onUse({cardId:request.cardId,side:request.side,fieldId:request.fieldId,text:indices.join(', ')});
    cancel();
  }
  const panel=request&&<InputSettingsSection title={request.side==='moving'?'选择待对齐原子':'选择参考原子'}
    className="grid-alignment-capture" stack>
    <p className="grid-note">{ready ? ready.entry.alias+' · '+ready.entry.name+'。按对应顺序点选至少 3 个原子。':'正在读取当前 CUB 的原子坐标…'}</p>
    <AtomChoice label={label} text={request.text} onText={updateText} onCapture={()=>{}} capturing allowCapture={!!ready}
      captureAtomText={request.text} onCaptureAtomTextChange={updateText} onConfirmCapture={confirm} onCancelCapture={cancel} confirmDisabled={!valid}/>
    {error&&<DismissibleNotice identity={error}>{error}</DismissibleNotice>}
  </InputSettingsSection>;

  const project=useCallback((scene:GridViewportScene|undefined):GridViewportScene|undefined=>{
    if(!scene||!request||!ready)return scene;
    const {structure,field,entry}=ready;
    const materialId=entry.id, sourceRevision=entry.source.revision, frameIndex=entry.context.sourceFrameIndex??null;
    const acceptPick=(atomId:string)=>{
      const index=structure.atoms.findIndex(atom=>atom.id===atomId);
      if(index<0)return;
      const sourceIndex=structure.atoms[index].sourceIndex??index+1;
      setError('');
      setRequest(current=>{
        if(current?.id!==request.id)return current;
        const selected=atomIndices(current.text).filter(index=>choices.has(index));
        return {...current,text:(selected.includes(sourceIndex)?selected.filter(index=>index!==sourceIndex):[...selected,sourceIndex]).join(', ')};
      });
    };
    return {
      documentId:scene.documentId,geometryRevision:scene.geometryRevision,viewCache:scene.viewCache,
      contextKey:JSON.stringify([scene.contextKey,'grid-alignment',request.side,request.id]),
      structure,structures:[{materialId,name:entry.name,sourceRevision,frameIndex,structure}],focusedMaterialId:materialId,
      fields:[{id:materialId,materialId,grid:field.grid,color:fieldColor(entry)}],
      cameraFocus:{materialId,kind:'field',request:request.serial},
      atomCapture:{requestId:request.id,materialId,sourceRevision,frameIndex,
        atomIds:indices.flatMap(index=>choices.has(index)?[choices.get(index)!]:[]),
        onPick:acceptPick,
        onMaterialPick:identity=>{
          if(identity.materialId===materialId&&identity.sourceRevision===sourceRevision&&identity.frameIndex===frameIndex)acceptPick(identity.atomId);
        },
        onCancel:cancel},
    };
  },[request,ready,choices,indices,cancel,fieldColor]);
  return {begin,project,panel,active:!!request,error};
}
