import type { ProjectCubeMaterialEntry } from '../../projects/cube-material-registry';
import type { GridCatalogueItem } from '../../results/grid-processing/grid-generation-catalogue';
import type { GridFunctionRequest } from '../../results/grid-processing/generation-contracts';
import { InputSettingsField, InputSettingsRow } from '../InputSettingsFields';
import { InputSettingsCheckbox } from '../InputSettingsLayout';
import OpusInfoBadge from '../OpusInfoBadge';
import type { GuidedGridRecipeDraft } from './grid-generation-draft';
import GridRecipeAttachmentFields, {usesAtomicReferenceFiles} from './GridRecipeAttachmentFields';

const nativeFileNames = (value:string)=>value.split(/[\s,，]+/).filter(Boolean);
const answers = (value:string)=>value ? value.replace(/\r/g,'').split('\n') : [];

export function defaultGuidedGridRecipe(item:GridCatalogueItem):GuidedGridRecipeDraft {
  return {beforeGrid:item.defaultNativePrefix?.join('\n')??'',afterGrid:'',outputs:'',workFiles:'',
    useGrid:item.grid==='shared',valueUnit:'',fullGrid:false,attachmentIds:[]};
}

export function compileGuidedGridRecipe(item:GridCatalogueItem, value:GuidedGridRecipeDraft):GridFunctionRequest {
  const outputs=nativeFileNames(value.outputs);
  if (!value.beforeGrid.trim() || !outputs.length) throw Error(`${item.label} 需要原生答复和实际输出 CUBE 文件名。`);
  if (['attached-files','wavefunction-and-output','cube'].includes(item.source) && !value.attachmentIds.length)
    throw Error(`${item.label} 需要从材料库绑定原生附件。`);
  if (usesAtomicReferenceFiles(item.id) && !value.attachmentIds.some(item=>typeof item!=='string'&&item.folder==='atomwfn'))
    throw Error(`${item.label} 需要将相应的元素 WFN 放入原子参考目录。`);
  return {route:'custom',label:item.label,catalogueId:item.id,beforeGrid:answers(value.beforeGrid),
    afterGrid:answers(value.afterGrid),outputs,workFiles:nativeFileNames(value.workFiles),useGrid:value.useGrid,
    valueUnit:value.valueUnit.trim(),fullGrid:value.fullGrid};
}

export default function GuidedGridRecipe({item,value,materials,onChange,open,onOpenChange}:{
  item:GridCatalogueItem; value:GuidedGridRecipeDraft; materials:readonly ProjectCubeMaterialEntry[];
  onChange(value:GuidedGridRecipeDraft):void; open:boolean; onOpenChange(open:boolean):void;
}) {
  function patch<K extends keyof GuidedGridRecipeDraft>(key:K, next:GuidedGridRecipeDraft[K]) {
    onChange({...value,[key]:next});
  }
  return <details className="grid-generation-recipe grid-generation-disclosure grid-generation-options" open={open}
    onToggle={event=>{if(event.currentTarget.open!==open)onOpenChange(event.currentTarget.open);}}>
    <summary><span>{item.label}</span><small>原生参数</small></summary>
    <div className="grid-generation-recipe-body">
      <div className="opus-inline-label-group">
        <span className="grid-generation-note grid-generation-muted">Multiwfn {item.menu}</span>
        <OpusInfoBadge label="原生参数说明" items={[
          `Multiwfn ${item.menu}${item.requirement ? ' · ' + item.requirement : ''}`,
          item.outputs.length ? `候选输出 ${item.outputs.join('、')}` : null,
          '原生答复中可用附件名，主来源和参考网格分别用 @source、@reference。',
        ]} />
      </div>
      <InputSettingsRow className="grid-generation-pair">
        <InputSettingsField label="前置原生答复（每行一项）">
          <textarea aria-label="前置原生答复（每行一项）" rows={3} value={value.beforeGrid}
            onChange={event=>patch('beforeGrid',event.target.value)}/>
        </InputSettingsField>
        <InputSettingsField label="后续原生答复（每行一项）">
          <textarea aria-label="后续原生答复（每行一项）" rows={3} value={value.afterGrid}
            onChange={event=>patch('afterGrid',event.target.value)}/>
        </InputSettingsField>
      </InputSettingsRow>
      <GridRecipeAttachmentFields materials={materials} selections={value.attachmentIds}
        atomicReferences={usesAtomicReferenceFiles(item.id)} onChange={next=>patch('attachmentIds',next)}/>
      <InputSettingsRow className="grid-generation-pair">
        <InputSettingsField label="输出 Cube 文件名" className="grid-generation-full">
          <input aria-label="输出 Cube 文件名" value={value.outputs} onChange={event=>patch('outputs',event.target.value)}/>
        </InputSettingsField>
        <InputSettingsField label="原生中间文件名">
          <input aria-label="原生中间文件名" value={value.workFiles} onChange={event=>patch('workFiles',event.target.value)}/>
        </InputSettingsField>
        <InputSettingsField label="取值单位">
          <input aria-label="取值单位" value={value.valueUnit} onChange={event=>patch('valueUnit',event.target.value)}/>
        </InputSettingsField>
      </InputSettingsRow>
      <InputSettingsRow>
        <InputSettingsCheckbox label="插入共用格点设置" checked={value.useGrid} onChange={next=>patch('useGrid',next)}/>
        <InputSettingsCheckbox label="确认整张格点均为有效样值" checked={value.fullGrid} onChange={next=>patch('fullGrid',next)}/>
      </InputSettingsRow>
    </div>
  </details>;
}
