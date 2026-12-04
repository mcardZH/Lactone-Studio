import { X } from 'lucide-react';
import { InputSettingsField, InputSettingsRow } from '../InputSettingsFields';
import { ELEMENTS } from '../../core/elements';
import type { ProjectCubeMaterialEntry } from '../../projects/cube-material-registry';
import { gridRecipeAttachmentId, type GridRecipeAttachment } from '../../results/grid-processing/generation-contracts';
import { gridAttachmentLocalName, gridAttachmentWorkingPath } from './grid-generation-material';

type Placement = Exclude<GridRecipeAttachment, string>;
export function usesAtomicReferenceFiles(catalogueId:string) {
  return catalogueId==='promolecule-property' || catalogueId==='deformation-property';
}

function currentWorkingPath(name:string,index:number,selection:GridRecipeAttachment) {
  try {return gridAttachmentWorkingPath(name,index,selection);}
  catch {return undefined;}
}

export default function GridRecipeAttachmentFields({materials,selections,onChange,atomicReferences=false}:{
  materials:readonly ProjectCubeMaterialEntry[];
  selections:readonly GridRecipeAttachment[];
  onChange(next:GridRecipeAttachment[]):void;
  atomicReferences?:boolean;
}) {
  const selectedIds=selections.map(gridRecipeAttachmentId);
  const materialsWithBytes=materials.filter(material=>material.original&&!material.recycledAt);
  const placements=new Map(selections.map(selection=>[gridRecipeAttachmentId(selection),selection]));
  const replace=(id:string,value:GridRecipeAttachment)=>onChange(selections.map(selection=>
    gridRecipeAttachmentId(selection)===id?value:selection));
  return <section className="grid-generation-attachments" aria-label="原生附件">
    <details className="grid-generation-disclosure">
      <summary>选择附件{selections.length ? ' · 已绑定 '+selections.length+' 项' : ''}</summary>
      <InputSettingsField label="附件材料" controlWidth="full">
        <select aria-label="附件材料" multiple size={Math.min(5, Math.max(2, materialsWithBytes.length))}
          value={selectedIds} onChange={event=>onChange(Array.from(event.target.selectedOptions,option=>placements.get(option.value)??option.value))}>
          {materialsWithBytes.map(material=><option key={material.id} value={material.id}>{material.name}</option>)}
          {selectedIds.filter(id=>!materialsWithBytes.some(material=>material.id===id)).map(id=>
            <option key={id} value={id}>{materials.find(material=>material.id===id)?.name??'此附件需从回收站恢复'}</option>)}
        </select>
      </InputSettingsField>
      {atomicReferences&&<p className="grid-generation-note grid-generation-muted">Multiwfn 按元素读取原子参考目录下的 WFN。</p>}
    </details>
    {!!selections.length&&<ul className="grid-generation-attachment-list">{selections.map((selection,index)=>{
      const id=gridRecipeAttachmentId(selection), material=materialsWithBytes.find(entry=>entry.id===id);
      const title=material?.name??'此附件需从回收站恢复';
      const placement:Placement|undefined=typeof selection==='string'?undefined:selection;
      const atomic=placement?.folder==='atomwfn';
      const candidate=!!material&&Boolean(/\.wfn$/i.test(material.source.name)||material.source.format?.toLowerCase()==='wfn');
      const path=material&&currentWorkingPath(material.source.name,index,selection);
      const element=material&&atomic&&path?gridAttachmentLocalName(material.source.name,index,selection).slice(0,-4):'';
      return <li className="grid-generation-attachment-row" key={id}>
        <div className="grid-generation-inline-status">
          <h5>{title}</h5>
          <button type="button" className="grid-generation-close" aria-label={'移除附件 '+title}
            onClick={()=>onChange(selections.filter(value=>gridRecipeAttachmentId(value)!==id))}><X size={14} aria-hidden="true"/></button>
        </div>
        {!!material&&<InputSettingsRow className="grid-generation-pair">
          {atomicReferences&&(candidate||atomic)&&<InputSettingsField label="附件位置" controlWidth="select">
            <select aria-label="附件位置" value={atomic?'atomwfn':'ordinary'} onChange={event=>
              replace(id,event.target.value==='atomwfn'?{materialId:id,folder:'atomwfn'}:id)}>
              <option value="ordinary">普通工作目录</option><option value="atomwfn">原子参考目录</option>
            </select>
          </InputSettingsField>}
          {atomic&&<InputSettingsField label="参考元素" controlWidth="select">
            <select aria-label="参考元素" value={element} onChange={event=>replace(id,{
              materialId:id,folder:'atomwfn',...(event.target.value?{fileName:`${event.target.value}.wfn`}:{}),
            })}>
              <option value="">选择元素</option>{ELEMENTS.map(symbol=><option key={symbol} value={symbol}>{symbol}</option>)}
            </select>
          </InputSettingsField>}
        </InputSettingsRow>}
        {path&&<output className="grid-generation-note grid-generation-muted">{path}</output>}
      </li>;
    })}</ul>}
  </section>;
}
