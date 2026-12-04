import { useEffect, useState } from 'react';
import { borrowProjectCubeField, type ProjectCubeFieldEntry } from '../../projects/cube-field-registry';
import WorkspaceChoiceDialog from '../WorkspaceChoiceDialog';
import { DismissibleNotice } from '../DismissibleNotice';
import { InputSettingsAction } from '../InputSettingsLayout';
import OpusInfoBadge from '../OpusInfoBadge';
import type { GridAlignmentSide } from './grid-alignment-capture';
import { GridFieldChoice, GridText } from './GridWorkbenchControls';

export interface GridPlacementDraft {
  cardId:string;
  moving?:string;
  target?:string;
  movingAtoms:string;
  targetAtoms:string;
  error?:string;
}
type GeometryCheck = {id:string;count?:number;error?:string};
const atomOrdinals=(text:string)=>text.trim().split(/[,，\s]+/).filter(Boolean).map(Number);
const usableOrdinals=(ids:number[])=>ids.length>=3&&new Set(ids).size===ids.length&&ids.every(id=>Number.isSafeInteger(id)&&id>0);
function useAlignmentGeometry(id:string|undefined) {
  const [loaded,setLoaded] = useState<GeometryCheck>();
  useEffect(()=>{
    if (!id) return;
    let live=true;
    void borrowProjectCubeField(id).then(lease=>{
      try {
        if (live) setLoaded({id,count:lease.field.atoms.filter(atom=>atom.atomicNumber>0).length});
      } finally { lease.release(); }
    },cause=>{
      if (live) setLoaded({id,error:cause instanceof Error?cause.message:String(cause)});
    });
    return ()=>{live=false;};
  },[id]);
  return id && loaded?.id===id ? loaded : undefined;
}

export default function GridRegistrationDialog({draft,entries,busy,onChange,onCancel,onApply,onPick}: {
  draft:GridPlacementDraft;
  entries:readonly ProjectCubeFieldEntry[];
  busy:boolean;
  onChange(value:GridPlacementDraft):void;
  onCancel():void;
  onApply():void;
  onPick(side:GridAlignmentSide):void;
}) {
  const moving=useAlignmentGeometry(draft.moving), target=useAlignmentGeometry(draft.target);
  const same=Boolean(draft.moving&&draft.moving===draft.target);
  const unavailable=[moving,target].find(row=>row&&(row.error||row.count!==undefined&&row.count<3));
  const entry=unavailable&&entries.find(row=>row.id===unavailable.id);
  const loading=Boolean(draft.moving&&!moving||draft.target&&!target);
  const movingIds=atomOrdinals(draft.movingAtoms), targetIds=atomOrdinals(draft.targetAtoms);
  const mismatched=movingIds.length>=3&&targetIds.length>=3&&movingIds.length!==targetIds.length;
  const ready=Boolean(moving&&target&&!same&&!unavailable&&!mismatched&&usableOrdinals(movingIds)&&usableOrdinals(targetIds));
  return <WorkspaceChoiceDialog title="对齐 CUB 坐标" className="grid-alignment-dialog"
    onCancel={()=>{if(!busy)onCancel();}} actions={<>
    <InputSettingsAction onClick={onCancel} disabled={busy}>取消</InputSettingsAction>
    <InputSettingsAction variant="primary" disabled={busy||!ready} onClick={onApply}>{busy?'正在对齐…':'应用对齐'}</InputSettingsAction>
  </>}>
      <div className="opus-inline-label-group">
        <span className="grid-note">按相同顺序填写至少 3 对非共线共同原子</span>
        <OpusInfoBadge label="对齐原理说明" items={[
          '两个 CUB 的结构发生整体平移或旋转时，可用共同原子对齐坐标。',
          '两边按相同顺序填写至少 3 对非共线的对应原子。',
        ]} />
      </div>
      <fieldset className="grid-alignment-fields" disabled={busy}>
        <GridFieldChoice label="待对齐 CUB" value={draft.moving} entries={entries}
          onChange={moving=>onChange({...draft,moving,movingAtoms:'',error:undefined})}/>
        <GridFieldChoice label="参考 CUB" value={draft.target} entries={entries}
          onChange={target=>onChange({...draft,target,targetAtoms:'',error:undefined})}/>
        <div className="grid-alignment-number">
          <GridText label="待对齐原子编号" value={draft.movingAtoms} placeholder="按对应顺序输入"
            onChange={movingAtoms=>onChange({...draft,movingAtoms,error:undefined})}/>
          <InputSettingsAction variant="surface" className="opus-param-add" ariaLabel="交互式选择待对齐原子" disabled={(moving?.count??0)<3}
            onClick={()=>onPick('moving')}>交互式选择原子</InputSettingsAction>
        </div>
        <div className="grid-alignment-number">
          <GridText label="参考原子编号" value={draft.targetAtoms} placeholder="按对应顺序输入"
            onChange={targetAtoms=>onChange({...draft,targetAtoms,error:undefined})}/>
          <InputSettingsAction variant="surface" className="opus-param-add" ariaLabel="交互式选择参考原子" disabled={(target?.count??0)<3}
            onClick={()=>onPick('target')}>交互式选择原子</InputSettingsAction>
        </div>
      </fieldset>
      {same&&<p className="grid-note" role="status">待对齐 CUB 和参考 CUB 须分别选择。</p>}
      {mismatched&&<p className="grid-note" role="status">两侧原子数量须相同。</p>}
      {loading&&!same&&<p className="grid-note" role="status">正在读取所选 CUB 的原子坐标…</p>}
      {entry&&unavailable?.count!==undefined&&<p className="grid-note" role="status">
        {entry.alias} · {entry.name} 的可用原子少于 3 个，请选择含更多共同原子的场。
      </p>}
      {(draft.error||unavailable?.error)&&<DismissibleNotice identity={draft.error??unavailable?.error} role="alert">
        {draft.error??unavailable?.error}
      </DismissibleNotice>}
  </WorkspaceChoiceDialog>;
}
