import CellOptSettingsSection,{CellOptAdvancedFields,cellOptimizerLabels,type SurfaceAxis} from './CellOptSettingsSection';
import {supportsCellOpt,validCellOpt} from '../../modeling/pes/cell-opt';
import type {NetDispersionSettings} from '../../modeling/pes/dispersion';
import {NetDispersionFields} from './NetDispersionFields';
import {NetSolvationFields} from './NetSolvationFields';
import type {NetSolvation} from '../../modeling/pes/net-solvation';
import {DismissibleNotice} from '../DismissibleNotice';
import {GxtbAvailability,useGxtbBackend,gxtbMethodLabel,gxtbRunBlocked} from '../results/GxtbPathControl';
import NumericInput from '../NumericInput';
import ElectronicStateWarning from '../ElectronicStateWarning';
import {electronicStateIntegerInput} from '../BaseElectronicStateFields';
import ConformerSolventField from '../advanced/ConformerSolventField';
import {ConformerDeviceField} from '../advanced/ConformerMethodFields';
import {InputSettingsField,InputSettingsRow,InputSettingsStack} from '../InputSettingsFields';
import {InputSettingsAction,InputSettingsCheckbox,InputSettingsAccordionItem,InputSettingsLayout} from '../InputSettingsLayout';
import {ScientificDataTable} from '../results/ScientificDataTable';
import { useRef, type ReactNode } from 'react';
import type { XtbMetadata, XtbOptimizationScope } from '../../modeling/xtb/contracts';
import { XTB_METHOD_IDS, XTB_METHOD_LABELS, usesXtbSccIterations, xtbSolvents, type XtbNativeMethod } from '../../core/xtb-capabilities';

import { XTB_INTERNAL_CONSTRAINT_POLICY, xtbPreoptimizationSolvationIssue, type XtbPreoptimizationSolvation } from '../../modeling/xtb/accept-result';
import {FOUR_KEYS,OPT_CONVERGENCE_PRESETS} from '../../modeling/pes/defaults';
import {isPesNetMethod,isPesTrainedStateNetMethod} from '../../modeling/pes/contracts';
import {validXtbResourceOverride,type XtbResourceOverrides} from '../../modeling/resource-preferences';
import {XtbResourceOverrideField} from '../TaskResourceFields';
import {availableOrdinaryOptimizer,molecularNetMethods,ordinaryOptimizers,ORDINARY_OPTIMIZATION_DEFAULT_MAX_STEPS,periodicNetMethods,resolveOrdinaryOptimizer,validCustomOptimizationLimits,workspaceOptimizationMethodAvailable,type GeometryLimits,type OptimizationSettings,type OrdinaryOptimizer} from './tool-session';
import {NET_PICKER_LABEL,NET_PICKER_OPTION,useNetModelPicker} from './NetModelPicker';
import { useNetPrewarm } from './net-prewarm';
import { trainedElectronicStateNotice } from './net-diagnostic-format';
import './xtb-optimization.css';

export { xtbPreoptimizationSolvationIssue };
export type XtbPanelMethod = XtbNativeMethod|'mcgfnff';

export interface XtbPanelOptions extends OptimizationSettings {
  automaticOptimizer?:boolean;
  method: XtbPanelMethod;
  charge: number;
  /** GFN-FF retains this form value but does not consume spin. */
  multiplicity: number;
  rebuildBonds: boolean;
  threads?: number;
  resourceOverrides?: Pick<XtbResourceOverrides,'xtbSingleTaskThreads'>;
  maxSccIterations?:number;
  scope?:XtbOptimizationScope;
  solvation?:XtbPreoptimizationSolvation;
}
export interface OrdinaryRunSettings extends OptimizationSettings {
  maxSccIterations?: number;
}
interface XtbOptimizationPanelProps extends Pick<XtbChargeMultiplicityProps,'charge'|'multiplicity'|'electronicRawText'|
  'onElectronicRawTextChange'|'onElectronicRawTextCommit'|'electronicDisabled'|'electronicWarning'|'onElectronicStateChange'> {
  documentKey: string;
  documentRevision?: number;
  fixedCellOnly?: boolean;
  surfaceAxis?: SurfaceAxis;
  surfaceIssue?: string;
  method: string;
  onMethodChange(method:string): void;
  scope: XtbOptimizationScope;
  onScopeChange(scope:XtbOptimizationScope): void;
  device?: 'gpu'|'cpu';
  netSolvation?: NetSolvation;
  onNetSolvationChange?(value?: NetSolvation): void;
  onDeviceChange(device:'gpu'|'cpu'): void;
  dispersion?: NetDispersionSettings;
  onDispersionChange?(dispersion: NetDispersionSettings): void;
  solvation?: XtbPreoptimizationSolvation;
  onSolvationChange(solvation:XtbPreoptimizationSolvation|undefined): void;
  rebuildBonds: boolean;
  onRebuildBondsChange(rebuild:boolean): void;
  runtimeSettings: OrdinaryRunSettings;
  onRuntimeSettingsChange(settings:OrdinaryRunSettings): void;
  xtbSingleTaskThreads?: number;
  onXtbSingleTaskThreadsChange?(threads:number|undefined): void;
  selectionCount: number;
  atomCount: number;
  requireMultiplicity?: boolean;
  periodic: boolean;
  disabled: boolean;
  running: boolean;
  canOptimize: boolean;
  status?: string;
  error?: string;
  gpuFailure?: boolean;
  outcomeIdentity?: string;
  metadata?: XtbMetadata | null;
  ordinaryEvidence?: ReactNode;
  atomLabels?: Readonly<Record<string, string | number>>;
  onOptimize(): void | Promise<void>;
  onStop(): void | Promise<void>;
  curveMonitor?: ReactNode;
  footer?: ReactNode;
}
const shown = (value: number | undefined) => value!==undefined&&Number.isFinite(value) ? value : '';
const edited = (value: string) => value.trim() ? Number(value) : Number.NaN;

interface XtbChargeMultiplicityProps {
  prefix:string; charge:number; multiplicity:number; method:string; disabled?:boolean; requireMultiplicity?:boolean;
  multiplicityLabel?:string;
  trainedState?:boolean;
  periodic?:boolean;
  electronicRawText?:{charge:string;multiplicity:string};
  onElectronicRawTextChange?(field:'charge'|'multiplicity',text:string):void;
  onElectronicRawTextCommit?(field:'charge'|'multiplicity',text:string):void;
  electronicDisabled?:boolean;
  electronicWarning?:string|null;
  onElectronicStateChange(value:{charge:number;multiplicity:number}):void;
}
interface XtbSolvationProps {
  prefix:string; method:string; periodic:boolean; solvation?:XtbPreoptimizationSolvation; disabled?:boolean;
  onSolvationChange(value:XtbPreoptimizationSolvation|undefined):void;
}

export function XtbChargeMultiplicityFields({prefix, charge, multiplicity, method, disabled, requireMultiplicity=false,
  multiplicityLabel='多重度', trainedState=false, onElectronicStateChange,electronicRawText,onElectronicRawTextChange,onElectronicRawTextCommit,electronicDisabled,electronicWarning}: XtbChargeMultiplicityProps) {
  const unusedSpin=method==='gfnff'&&!requireMultiplicity;
  const fieldDisabled=electronicDisabled??disabled;
  const chargeTextLabel=trainedState?'来源电荷':'电荷';
  const spinTextLabel=trainedState?'来源多重度':multiplicityLabel;
  const trainedTip=trainedState?'当前模型按固定训练态求值，不随电荷或自旋多重度改变能量；此处仅记录结构来源':undefined;
  return <>
    <InputSettingsField label={chargeTextLabel} controlWidth="short">
      {electronicRawText?electronicStateIntegerInput({text:electronicRawText.charge,field:'charge',label:`${prefix}电荷`,disabled:fieldDisabled,onChange:text=>onElectronicRawTextChange?.('charge',text),onCommit:text=>onElectronicRawTextCommit?.('charge',text)}):<NumericInput aria-label={`${prefix}电荷`} title={trainedTip} stepper step="1" value={shown(charge)} disabled={fieldDisabled}
        onChange={event=>onElectronicStateChange({charge:edited(event.target.value),multiplicity})}/>}
    </InputSettingsField>
    <InputSettingsField label={spinTextLabel} controlWidth="short">
      {electronicRawText?electronicStateIntegerInput({text:electronicRawText.multiplicity,field:'multiplicity',label:`${prefix}多重度`,disabled:fieldDisabled,onChange:text=>onElectronicRawTextChange?.('multiplicity',text),onCommit:text=>onElectronicRawTextCommit?.('multiplicity',text)}):<NumericInput aria-label={`${prefix}多重度`} title={trainedTip??(unusedSpin?'GFN-FF不使用自旋多重度；保留输入值':undefined)}
        stepper step="1" min="1" value={shown(multiplicity)} disabled={fieldDisabled}
        onChange={event=>onElectronicStateChange({charge,multiplicity:edited(event.target.value)})}/>}
    </InputSettingsField>
    <ElectronicStateWarning message={electronicWarning}/>
  </>;
}

export function XtbSolvationField({prefix, method, periodic, solvation, disabled, onSolvationChange}: XtbSolvationProps) {
  if(periodic&&!solvation)return null;
  const issue=solvation&&(!XTB_METHOD_IDS.includes(method as XtbNativeMethod)||xtbPreoptimizationSolvationIssue(method as XtbNativeMethod,solvation,periodic))?'当前方法或周期条件不支持所选溶剂，请明确选择气相或有效介质。':undefined;
  return <ConformerSolventField method={periodic?'periodic':method} ariaLabel={`${prefix}溶剂`} disabled={disabled}
    value={solvation?{solvationModel:solvation.model,solvent:solvation.solvent}:{solvationModel:'none',solvent:''}} validationIssue={issue}
    onChange={value=>onSolvationChange(value.solvationModel==='alpb'?{model:'alpb',solvent:value.solvent}:undefined)}/>;
}

export function XtbElectronicFields(props: XtbChargeMultiplicityProps & XtbSolvationProps & {solventControl?:ReactNode;suppressNotice?:boolean}) {
  const notice=props.trainedState&&!props.suppressNotice?trainedElectronicStateNotice(props.charge,props.multiplicity,props.periodic):null;
  return <>
    <InputSettingsLayout className="xtb-electronic-fields">
      <div className="model-electronic-pair" data-trained-state={props.trainedState?'true':undefined}><XtbChargeMultiplicityFields {...props}/></div>
      {props.solventControl===undefined?<XtbSolvationField {...props}/>:props.solventControl}
    </InputSettingsLayout>
    {notice&&<p className="trained-electronic-state-note" data-nonstandard={notice.nonstandard?'true':undefined} role="status">{notice.text}</p>}
  </>;
}

export function xtbPanelSubmission(draft: XtbPanelOptions,periodic=false): XtbPanelOptions | null {
  if(!supportsXtbPanelOptimization(draft.method,periodic,draft.optimizer))return null;
  if (!Number.isSafeInteger(draft.charge) || draft.method !== 'gfnff' && (!Number.isSafeInteger(draft.multiplicity) || draft.multiplicity < 1)) return null;
  if (draft.method!=='mcgfnff'&&xtbPreoptimizationSolvationIssue(draft.method,draft.solvation,periodic)) return null;
  if (!validConvergence(draft))return null;
  const xtbSingleTaskThreads=draft.resourceOverrides?.xtbSingleTaskThreads;
  if(!validXtbResourceOverride(xtbSingleTaskThreads))return null;
  const maxSccIterations=validStepSetting(draft.maxSccIterations)?draft.maxSccIterations??250:250;if(usesScc(draft.method)&&!validStepSetting(draft.maxSccIterations))return null;
  const maxSteps=draft.maxSteps??ORDINARY_OPTIMIZATION_DEFAULT_MAX_STEPS;if(!Number.isSafeInteger(maxSteps)||maxSteps<1)return null;
  const scope=draft.scope??'all';if(!['all','selection','unselected'].includes(scope))return null;
  return { method:draft.method, charge:draft.charge, multiplicity:draft.multiplicity, rebuildBonds:draft.rebuildBonds,scope,maxSteps,
    ...(xtbSingleTaskThreads===undefined?{}:{resourceOverrides:{xtbSingleTaskThreads}}),
    ...(usesScc(draft.method)?{maxSccIterations}:{}),
    ...(periodic&&supportsCellOpt(draft.method)&&draft.cellOpt?{cellOpt:draft.cellOpt}:{}),
    ...(draft.optimizer&&!draft.automaticOptimizer?{optimizer:draft.optimizer}:{}),...(draft.convergencePreset?{convergencePreset:draft.convergencePreset}:{}),...(draft.convergenceLimits?{convergenceLimits:draft.convergenceLimits}:{}),
    ...(draft.method!=='mcgfnff'&&draft.solvation?{solvation:{...draft.solvation}}:{}) };
}

export const defaultGeometryLimits: GeometryLimits=OPT_CONVERGENCE_PRESETS.medium;
const limitLabels={maxForceHartreePerBohr:'最大力 (Eh/Bohr)',rmsForceHartreePerBohr:'RMS 力 (Eh/Bohr)',maxDisplacementBohr:'最大位移 (Bohr)',rmsDisplacementBohr:'RMS 位移 (Bohr)'};
export function validConvergence(settings:OptimizationSettings):boolean {
  return settings.convergencePreset!=='custom'||validCustomOptimizationLimits(settings.convergenceLimits);
}
export function OptimizerField({value,disabled,onChange,available}:{value:OrdinaryOptimizer;disabled?:boolean;onChange(value:OrdinaryOptimizer):void;available?:(value:OrdinaryOptimizer)=>boolean}){
  return <label><span>优化算法</span><select aria-label="优化算法" value={value} disabled={disabled} onChange={event=>onChange(event.target.value as OrdinaryOptimizer)}>{Object.entries(ordinaryOptimizers).filter(([key])=>!['sella-ric','sella-xyz'].includes(key)&&(!available||available(key as OrdinaryOptimizer))).map(([key,label])=><option key={key} value={key} disabled={available&&!available(key as OrdinaryOptimizer)}>{label}</option>)}</select></label>;
}
export function ConvergenceField({settings,disabled,onChange}:{settings:OptimizationSettings;disabled?:boolean;onChange(value:OptimizationSettings):void}){
  return <label><span>收敛限度</span><select aria-label="收敛限度" value={settings.convergencePreset??'medium'} disabled={disabled} onChange={event=>{const convergencePreset=event.target.value as OptimizationSettings['convergencePreset'];onChange({convergencePreset,...(convergencePreset==='custom'?{convergenceLimits:settings.convergencePreset==='custom'?settings.convergenceLimits??defaultGeometryLimits:OPT_CONVERGENCE_PRESETS[settings.convergencePreset??'medium']}:{})});}}><option value="loose">Loose</option><option value="medium">Normal</option><option value="tight">Tight</option><option value="custom">自定义</option></select></label>;
}
export function CustomConvergenceFields({settings,disabled,onChange}:{settings:OptimizationSettings;disabled?:boolean;onChange(value:OptimizationSettings):void}){
  if(settings.convergencePreset!=='custom')return null;
  const saved=settings.convergenceLimits;
  const limits:GeometryLimits=Object.fromEntries(FOUR_KEYS.map(key=>[key,saved?.[key]??defaultGeometryLimits[key]]));
  return <div className="xtb-run-settings-fields">{saved?.energyDifferenceHartree!==undefined && saved.gradientNormHartreePerBohr!==undefined &&
    <small>已存能量差 {saved.energyDifferenceHartree} Eh，梯度范数 {saved.gradientNormHartreePerBohr} Eh/Bohr。</small>}{Object.entries(limitLabels).map(([field,label])=><label key={field}><span>{label}</span><NumericInput aria-label={label} value={Number.isFinite(limits[field as keyof GeometryLimits])?limits[field as keyof GeometryLimits]:''} step="any" min="0" disabled={disabled} onChange={event=>onChange({convergenceLimits:{...limits,[field]:Number(event.target.value)}})}/></label>)}</div>;
}

export function OrdinaryConstraintDetails({rows}:{rows:readonly {id:string;type:string;target:number;residual:number;atoms:string}[]}){
  if(!rows.length)return null;
  const format=(value:number)=>Number(value.toPrecision(8)).toString();
  const title='精确内坐标冻结目标与残差';
  return <InputSettingsAccordionItem itemKey="exact-constraints" title={`精确 B/A/D 冻结（${rows.length}）`} className="xtb-constraint-results">
    <ScientificDataTable title={title} tableAriaLabel={title} hideTitle fillWidth projection={{columns:constraintColumns,rows:rows.map(row=>{
      const unit=row.type==='B'?'Å':'°';
      return {key:row.id,cells:[row.type,row.atoms,`${format(row.target)} ${unit}`,`${format(row.target+row.residual)} ${unit}`,`${format(row.residual)} ${unit}`]};
    })}}/>
  </InputSettingsAccordionItem>;
}

const constraintColumns = ['类型','原子','目标','实际','残差'].map((label,index)=>({key:String(index),label}));
const nativeConstraintTitle = 'xTB内坐标强约束目标与残差';

export function ordinaryRunSettingsValid(method:string,settings:OrdinaryRunSettings):boolean {
  return validStepSetting(settings.maxSteps)&&(!usesScc(method)||validStepSetting(settings.maxSccIterations))&&validConvergence(settings)&&(!settings.cellOpt?.enabled||!supportsCellOpt(method)||validCellOpt(settings.cellOpt));
}

export default function XtbOptimizationPanel(props:XtbOptimizationPanelProps) {
  const {method, scope, periodic, disabled, running, canOptimize, status, error, metadata, runtimeSettings:settings}=props;
  const trainedState=isPesTrainedStateNetMethod(method,periodic);
  useNetPrewarm(method, props.device, props.multiplicity, !disabled && isPesNetMethod(method));
  const optimizer=settings.optimizer&&availableOrdinaryOptimizer(method,periodic,settings.optimizer)?settings.optimizer:'auto';
  const backend=useGxtbBackend();
  const root=useRef<HTMLElement>(null);
  const inactive=()=>disabled||Boolean(root.current?.closest('[hidden], [aria-hidden="true"]'));
  const block=disabled||running;
  const methods=XTB_METHOD_IDS.filter(value=>workspaceOptimizationMethodAvailable(value,periodic));
  const net=Object.entries(periodic?periodicNetMethods:molecularNetMethods).filter(([value])=>workspaceOptimizationMethodAvailable(value,periodic));
  const picker=useNetModelPicker({ownerKey:JSON.stringify([props.documentKey,props.documentRevision,props.device,scope,props.charge,props.multiplicity]),
    periodic,method,multiplicity:props.multiplicity,device:props.device,disabled:block,allowed:net.map(([id])=>id),onApply:props.onMethodChange});
  const activeMethod=net.find(([id])=>id===method);
  const hasScc=usesScc(method);
  const variable=periodic&&settings.cellOpt?.enabled===true&&supportsCellOpt(method);
  const cellProps={value:settings.cellOpt,method,disabled:block,fixedOnly:props.fixedCellOnly,surfaceAxis:props.surfaceAxis,
    surfaceIssue:props.surfaceIssue,onChange:(cellOpt:NonNullable<OptimizationSettings['cellOpt']>)=>props.onRuntimeSettingsChange({cellOpt})};
  const submissionBlocked=block||!canOptimize||Boolean(props.surfaceIssue)||gxtbRunBlocked(backend,method);
  const trainedNotice=trainedState?trainedElectronicStateNotice(props.charge,props.multiplicity,periodic):undefined;
  const algorithm=variable?cellOptimizerLabels[settings.cellOpt?.optimizer??'relay']:optimizer==='auto'?'自动':ordinaryOptimizers[optimizer];
  const convergence=({loose:'Loose',medium:'Normal',tight:'Tight',custom:'自定义'})[settings.convergencePreset??'medium'];
  const steps=settings.maxSteps??ORDINARY_OPTIMIZATION_DEFAULT_MAX_STEPS;
  const netSolvent=!periodic&&isPesNetMethod(method)&&props.onNetSolvationChange?<NetSolvationFields compactReview method={method}
    periodic={periodic} value={props.netSolvation} disabled={block} onChange={props.onNetSolvationChange}/>:null;
  const finiteNumber=(value:number)=>Number.isFinite(value)?String(Number(value.toPrecision(12))):'未知';
  return <section ref={root} className="model-simulation-card xtb-optimization-panel" aria-label="预优化" data-testid="preoptimization-panel" data-running={running}>
    <header className="optimization-panel-header model-simulation-heading"><strong>预优化</strong></header>
    <InputSettingsLayout className="compact-opt-fields"><InputSettingsStack>
    <div className="optimization-primary-row dynamics-md-primary">
      <label className="xtb-optimization-method"><span>计算级别</span><select aria-label="预优化方法" title={activeMethod?.[1]} value={method} disabled={block} onChange={event=>{
        if(event.target.value===NET_PICKER_OPTION)void picker.open();else props.onMethodChange(event.target.value);
      }}>
        <optgroup label="xTB">{methods.map(value=><option key={value} value={value}>{value==='gxtb'?gxtbMethodLabel(backend):XTB_METHOD_LABELS[value]}</option>)}</optgroup>
        {net.length>0&&(picker.available?<>{activeMethod&&<option value={activeMethod[0]}>{activeMethod[1]}</option>}
          <option value={NET_PICKER_OPTION}>{NET_PICKER_LABEL}</option></>:<optgroup label="NET">{net.map(([value,label])=><option key={value} value={value}>{label}</option>)}</optgroup>)}
      </select></label>
      <label><span>范围</span><select aria-label="预优化范围" value={scope} disabled={block}
        onChange={event=>props.onScopeChange(event.target.value as XtbOptimizationScope)}>
        <option value="all">全体</option><option value="selection" disabled={props.selectionCount===0}>选区</option>
        <option value="unselected" disabled={props.selectionCount===props.atomCount}>非选区</option>
      </select></label>
      <div className="model-simulation-actions">
        <InputSettingsAction ariaLabel="优化" variant="primary" className="opt-start" disabled={submissionBlocked} onClick={()=>{if(!inactive()&&!submissionBlocked)void props.onOptimize();}}>优化</InputSettingsAction>
        <InputSettingsAction ariaLabel="停止" className="optimization-stop" disabled={disabled||!running} onClick={()=>{if(!inactive()&&running)void props.onStop();}}>停止</InputSettingsAction>
      </div>
    </div>
    {picker.issue&&<DismissibleNotice identity={picker.issue}>{picker.issue}</DismissibleNotice>}
    <GxtbAvailability method={method}/>
    {!trainedState&&<XtbElectronicFields {...props} prefix="预优化" disabled={block}
      multiplicityLabel="自旋多重度" solventControl={isPesNetMethod(method)?netSolvent:!periodic&&xtbSolvents(method,'alpb',periodic).length?undefined:null}/>}
    {trainedState&&netSolvent}
    {trainedNotice?.nonstandard&&<p className="trained-electronic-state-note" data-nonstandard="true" role="status">{trainedNotice.text}</p>}
    <InputSettingsRow className="compact-flags">
      {props.device&&<ConformerDeviceField ariaLabel="NET设备" device={props.device} disabled={block} onChange={props.onDeviceChange}/>}
      {isPesNetMethod(method)&&props.onDispersionChange&&<NetDispersionFields variant="toggle" method={method} value={props.dispersion} disabled={block} onChange={props.onDispersionChange}/>}
      <InputSettingsCheckbox ariaLabel="优化后更新成键" className="xtb-rebuild-bonds" checked={props.rebuildBonds} disabled={block}
        label={<span title={!periodic&&method==='gfn2'?'优化正常结束后优先使用最后有效帧的 MBO 更新成键':'优化收敛后用最后有效帧的坐标按经验距离更新'}>优化后更新成键</span>}
        onChange={props.onRebuildBondsChange}/>
    </InputSettingsRow>
      {error?<DismissibleNotice identity={`${props.documentKey}:${props.outcomeIdentity??method}:${error}`} className={props.gpuFailure?'net-device-warning':'xtb-optimization-error'}>
        {props.gpuFailure?'⚠ ':''}{error}{props.gpuFailure&&' 可手动选择 CPU 后重新提交。'}
      </DismissibleNotice>:<p className="xtb-optimization-status" role="status">{status||(running?'正在优化':'待启动')}</p>}
    {props.curveMonitor}
    {periodic&&<CellOptSettingsSection {...cellProps}/>}
    <InputSettingsAccordionItem itemKey="run-settings" title="运行设置" className="xtb-constraint-results xtb-run-settings"
      actions={<span className="opt-summary">{algorithm} · {!variable&&convergence+' · '}{validStepSetting(steps)?steps:'—'} 步</span>}>
      <div className="xtb-run-settings-fields optimization-limit-row">
        {variable?<CellOptAdvancedFields {...cellProps}/>:<>
          <OptimizerField value={optimizer} disabled={block} available={value=>availableOrdinaryOptimizer(method,periodic,value)} onChange={optimizer=>props.onRuntimeSettingsChange({optimizer})}/>
          <ConvergenceField settings={settings} disabled={block} onChange={props.onRuntimeSettingsChange}/>
        </>}
        <label><span>最大步数</span><NumericInput aria-label="最大优化步数" aria-invalid={!validStepSetting(settings.maxSteps)||undefined}
          min="1" step="1" stepper value={shown(settings.maxSteps??ORDINARY_OPTIMIZATION_DEFAULT_MAX_STEPS)} disabled={block} onChange={event=>props.onRuntimeSettingsChange({maxSteps:edited(event.target.value)})}/></label>
        {!isPesNetMethod(method)&&props.onXtbSingleTaskThreadsChange&&<XtbResourceOverrideField label="本任务 xTB 线程"
          disabled={block} value={props.xtbSingleTaskThreads} onChange={props.onXtbSingleTaskThreadsChange}/>}
        {hasScc&&<label><span>SCC迭代上限</span><NumericInput aria-label="SCC迭代上限" aria-invalid={!validStepSetting(settings.maxSccIterations)||undefined}
          min="1" step="1" stepper value={shown(settings.maxSccIterations??250)} disabled={block} onChange={event=>props.onRuntimeSettingsChange({maxSccIterations:edited(event.target.value)})}/></label>}
      </div>
      {trainedState&&<XtbElectronicFields {...props} prefix="预优化" trainedState suppressNotice={trainedNotice?.nonstandard} disabled={block}
        electronicWarning={undefined} solventControl={null}/>}
      {isPesNetMethod(method)&&props.onDispersionChange&&<NetDispersionFields variant="settings" method={method} value={props.dispersion} disabled={block} onChange={props.onDispersionChange}/>}
      {!variable&&<CustomConvergenceFields settings={settings} disabled={block} onChange={props.onRuntimeSettingsChange}/>}
      {!ordinaryRunSettingsValid(method,settings)&&<DismissibleNotice identity={`${props.documentKey}:runtime-settings`}>请填写正整数步数及适用的 SCC 上限，收敛限度须为正数。</DismissibleNotice>}
    </InputSettingsAccordionItem>
    {metadata?.trajectoryWarning&&<InputSettingsAccordionItem itemKey="trajectory-warning" title="轨迹提示" className="xtb-constraint-results">
      <DismissibleNotice identity={`${props.documentKey}:${metadata.trajectoryWarning.code}`}>{metadata.trajectoryWarning.message}</DismissibleNotice>
    </InputSettingsAccordionItem>}
    {metadata?.periodic&&'gradientTargetHartreePerBohr' in metadata.periodic&&Number.isFinite(metadata.periodic.gradientTargetHartreePerBohr)&&
      <InputSettingsAccordionItem itemKey="periodic-precision" title="周期优化精度" className="xtb-constraint-results">
        <p>原生几何优化：{metadata.converged?'已收敛':'未收敛'}</p>
        <p>可动自由度梯度范数 {finiteNumber(metadata.periodic.movableGradientNormHartreePerBohr??NaN)} Eh/Bohr，目标 {finiteNumber(metadata.periodic.gradientTargetHartreePerBohr!)} Eh/Bohr</p>
        {metadata.periodic.gradientTargetMet===false&&<p>未达到周期梯度目标</p>}
      </InputSettingsAccordionItem>}
    {!!metadata?.internalConstraints.length&&<InputSettingsAccordionItem itemKey="native-constraints" title={`内坐标强约束（${metadata.internalConstraints.length}）`}
      className="xtb-constraint-results" testId="xtb-constraint-results">
      <p>约束力常数 {XTB_INTERNAL_CONSTRAINT_POLICY.forceConstant} Hartree/Bohr²。偏差参考值为键长 {XTB_INTERNAL_CONSTRAINT_POLICY.bondToleranceAngstrom} Å，键角或二面角 {XTB_INTERNAL_CONSTRAINT_POLICY.angleToleranceDegree}°。</p>
      <ScientificDataTable title={nativeConstraintTitle} tableAriaLabel={nativeConstraintTitle} hideTitle fillWidth projection={{columns:constraintColumns,
        rows:metadata.internalConstraints.map((constraint,index)=>{
          const unit=constraint.unit==='angstrom'?'Å':'°';
          const labels=constraint.atomIds.map(id=>props.atomLabels?.[id]??id).join(' – ');
          return {key:`${constraint.type}:${constraint.atomIds.join(':')}:${index}`,
            cellTitles:[undefined,constraint.atomIds.join(' – ')],cells:[constraint.type,labels,
            `${finiteNumber(constraint.target)} ${unit}`,`${finiteNumber(constraint.actual)} ${unit}`,`${finiteNumber(constraint.residual)} ${unit}`]};
        })}}/>
    </InputSettingsAccordionItem>}
    {props.ordinaryEvidence}
    {props.footer&&<div className="model-simulation-footer">{props.footer}</div>}
    </InputSettingsStack></InputSettingsLayout>
  </section>;
}

const usesScc=usesXtbSccIterations;
const supportsXtbPanelOptimization=(method:XtbPanelMethod,periodic:boolean,optimizer:OrdinaryOptimizer=resolveOrdinaryOptimizer(method,periodic))=>
  method!=='mcgfnff'&&workspaceOptimizationMethodAvailable(method,periodic)&&availableOrdinaryOptimizer(method,periodic,optimizer);
const validStepSetting=(value:number|undefined)=>value===undefined||Number.isSafeInteger(value)&&value>0;
