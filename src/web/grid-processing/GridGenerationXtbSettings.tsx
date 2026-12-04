import type { ElectronicStateEditField } from '../../core/base-electronic-state';
import type { GxtbBackendInfo } from '../../modeling/xtb/contracts';
import BaseElectronicStateFields from '../BaseElectronicStateFields';
import { DismissibleNotice } from '../DismissibleNotice';
import { InputSettingsField, InputSettingsRow } from '../InputSettingsFields';
import { InputSettingsSection } from '../InputSettingsLayout';
import { adaptiveNumericStep } from '../numeric-step';
import { initialAdvancedMethod, WAVEFUNCTION_METHODS } from '../advanced/AdvancedMethodControls';
import ConformerSolventField from '../advanced/ConformerSolventField';
import { GxtbAvailability, gxtbMethodLabel } from '../results/GxtbPathControl';
import type { GridGenerationDraft } from './grid-generation-draft';
import type { gridElectronicDraft } from './grid-generation-electronic-state';

const emptyText={charge:'',multiplicity:''};
export function gridPositiveInteger(text:string) {
  if(!/^\+?\d+$/.test(text.trim()))return undefined;
  const value=Number(text);
  return Number.isSafeInteger(value)&&value>0?value:undefined;
}
function stepPositiveIntegerText(raw:string,direction:1|-1,step:number,fallback?:number) {
  const base=raw.trim()||(fallback!==undefined?String(fallback):'');
  if(!base&&direction<0)return null;
  const next=adaptiveNumericStep(base,direction,step,1);
  return next!==null&&gridPositiveInteger(next)!==undefined?next:null;
}

export default function GridGenerationXtbSettings({draft,electronic,backend,solvationIssue,knownPeriodic,update,onEdit,onCommit,onConfirm}:{
  draft:GridGenerationDraft;
  electronic?:ReturnType<typeof gridElectronicDraft>;
  backend:GxtbBackendInfo;
  solvationIssue?:string;
  knownPeriodic:boolean;
  update<K extends keyof GridGenerationDraft>(key:K,value:GridGenerationDraft[K]):void;
  onEdit(field:ElectronicStateEditField,text:string):void;
  onCommit(field:ElectronicStateEditField,text:string):void;
  onConfirm():void;
}) {
  const sccInvalid=gridPositiveInteger(draft.xtbScc)===undefined;
  const legacyThreads=Boolean(draft.xtbThreads.trim());
  const threadsInvalid=legacyThreads&&gridPositiveInteger(draft.xtbThreads)===undefined;
  return <InputSettingsSection title="基础设置" sectionKey="grid-xtb-calculation" className="grid-generation-xtb opus-unified-base-settings" stack>
    <InputSettingsRow className="grid-generation-xtb-core">
      <InputSettingsField label="计算级别" controlWidth="select">
        <select aria-label="计算级别" value={draft.xtbMethod} onChange={event=>update('xtbMethod',event.target.value as GridGenerationDraft['xtbMethod'])}>
          {WAVEFUNCTION_METHODS.map(([id,label])=><option key={id} value={id}>{id==='gxtb'?gxtbMethodLabel(backend):label}</option>)}
        </select>
      </InputSettingsField>
      <ConformerSolventField method={draft.xtbMethod} ariaLabel="溶剂"
        value={{solvationModel:draft.xtbSolvent?'alpb':'none',solvent:draft.xtbSolvent}}
        validationIssue={solvationIssue} onChange={value=>update('xtbSolvent',value.solvationModel==='alpb'?value.solvent:'')}/>
    </InputSettingsRow>
    <GxtbAvailability method={draft.xtbMethod}/>
    <BaseElectronicStateFields embedded chargeFieldLabel="电荷" chargeLabel="总电荷" multiplicityLabel="自旋多重度"
      charge={electronic?.values?.charge??NaN} multiplicity={electronic?.values?.multiplicity??NaN}
      rawText={electronic?.value??emptyText}
      onChargeChange={()=>{}} onMultiplicityChange={()=>{}}
      onRawTextChange={onEdit} onRawTextCommit={onCommit}
      onConfirm={onConfirm} confirmationLabel="确认" confirmButtonText="确认" confirmed={electronic?.confirmed}
      disabled={!electronic} confirmationDisabled={knownPeriodic||Boolean(electronic?.problem&&!electronic.value.pairCharge)}
      error={electronic?.problem&&!electronic.value.pairCharge?electronic.problem:null}/>
    {electronic?.suggested && !electronic.confirmed &&
      <p className="grid-generation-note grid-generation-muted">依据原子与电子奇偶给出初值，请确认实际电子态。</p>}
    {knownPeriodic && <p className="grid-generation-note">周期材料可选择结构直接计算或已有适用波函数。</p>}
    <InputSettingsSection title="高级设置" sectionKey="grid-xtb-advanced" level="subcard" collapsible stack>
      <InputSettingsRow className="grid-generation-pair">
        <InputSettingsField label="SCC 迭代上限" controlWidth="number">
          <span className="numeric-adaptive">
            <input type="text" className="numeric-input-direct" aria-label="SCC 迭代上限" inputMode="numeric" value={draft.xtbScc}
              placeholder={String(initialAdvancedMethod.sccIterationLimit)} aria-invalid={sccInvalid||undefined}
              onChange={event=>update('xtbScc',event.target.value)}
              onKeyDown={event=>{
                if(!event.nativeEvent.isComposing&&(event.key==='ArrowUp'||event.key==='ArrowDown')){
                  event.preventDefault();
                  const next=stepPositiveIntegerText(draft.xtbScc,event.key==='ArrowUp'?1:-1,10,initialAdvancedMethod.sccIterationLimit);
                  if(next!==null)update('xtbScc',next);
                }
              }}/>
            <span className="numeric-adaptive-arrows">
              <button type="button" tabIndex={-1} aria-label="增大SCC 迭代上限" onPointerDown={event=>event.preventDefault()}
                onClick={()=>{const next=stepPositiveIntegerText(draft.xtbScc,1,10,initialAdvancedMethod.sccIterationLimit);if(next!==null)update('xtbScc',next);}}>
                <span className="numeric-stepper-chevron is-up" aria-hidden="true"/>
              </button>
              <button type="button" tabIndex={-1} aria-label="减小SCC 迭代上限" onPointerDown={event=>event.preventDefault()}
                onClick={()=>{const next=stepPositiveIntegerText(draft.xtbScc,-1,10,initialAdvancedMethod.sccIterationLimit);if(next!==null)update('xtbScc',next);}}>
                <span className="numeric-stepper-chevron is-down" aria-hidden="true"/>
              </button>
            </span>
          </span>
        </InputSettingsField>
        {legacyThreads
          ? <InputSettingsField label="请求线程数" controlWidth="number">
            <span className="numeric-adaptive">
              <input type="text" className="numeric-input-direct" aria-label="请求线程数" inputMode="numeric" value={draft.xtbThreads}
                aria-invalid={threadsInvalid||undefined} title="清空后沿用全局计算资源"
                onChange={event=>update('xtbThreads',event.target.value)}
                onKeyDown={event=>{
                  if(!event.nativeEvent.isComposing&&(event.key==='ArrowUp'||event.key==='ArrowDown')){
                    event.preventDefault();
                    const next=stepPositiveIntegerText(draft.xtbThreads,event.key==='ArrowUp'?1:-1,1);
                    if(next!==null)update('xtbThreads',next);
                  }
                }}/>
              <span className="numeric-adaptive-arrows">
                <button type="button" tabIndex={-1} aria-label="增大请求线程数" onPointerDown={event=>event.preventDefault()}
                  onClick={()=>{const next=stepPositiveIntegerText(draft.xtbThreads,1,1);if(next!==null)update('xtbThreads',next);}}>
                  <span className="numeric-stepper-chevron is-up" aria-hidden="true"/>
                </button>
                <button type="button" tabIndex={-1} aria-label="减小请求线程数" onPointerDown={event=>event.preventDefault()}
                  onClick={()=>{const next=stepPositiveIntegerText(draft.xtbThreads,-1,1);if(next!==null)update('xtbThreads',next);}}>
                  <span className="numeric-stepper-chevron is-down" aria-hidden="true"/>
                </button>
              </span>
            </span>
          </InputSettingsField>
          : <InputSettingsField label="xTB 线程" controlWidth="text"><output>沿用全局计算资源</output></InputSettingsField>}
      </InputSettingsRow>
      {sccInvalid&&<DismissibleNotice identity={draft.xtbScc}>SCC 迭代上限须为正整数。</DismissibleNotice>}
      {threadsInvalid&&<DismissibleNotice identity={draft.xtbThreads}>线程数须为正整数，清空后沿用全局计算资源。</DismissibleNotice>}
    </InputSettingsSection>
  </InputSettingsSection>;
}
