import NumericInput from '../NumericInput';
import {InputSettingsCheckbox} from '../InputSettingsLayout';
import {cellAngles,cellAxes,defaultCellOpt,supportsCellOpt,validCellOpt,type CellOptSettings} from '../../modeling/pes/cell-opt';
import {isPesNetMethod} from '../../modeling/pes/contracts';
import './CellOptSettingsSection.css';

export type SurfaceAxis = typeof cellAxes[number];
type CellProps = {
  value?:CellOptSettings; method:string; disabled:boolean; fixedOnly?:boolean; surfaceAxis?:SurfaceAxis;
  surfaceIssue?:string; onChange(value:CellOptSettings):void;
};
export const cellOptimizerLabels={relay:'自动',lbfgs:'L-BFGS',bfgs:'BFGS',fire2:'FIRE2'} as const;
const locks={alpha:'α',beta:'β',gamma:'γ'} as const;
const toggle=<T,>(values: readonly T[], value: T): T[] => values.includes(value)
  ? values.filter(item=>item!==value) : [...values,value];

function Choice<T extends string>({label,items,selected,disabled,pick}:{
  label:string; items:readonly (readonly [T,string,string?])[]; selected?:T; disabled:boolean; pick(value:T):void;
}){
  return <div className="cell-opt-toggle" role="radiogroup" aria-label={label}>
    {items.map(([key,text,reason],index)=><button key={key} type="button" role="radio" aria-checked={selected===key}
      disabled={disabled||Boolean(reason)} title={reason} tabIndex={(selected??items[0][0])===key?0:-1} onClick={()=>pick(key)}
      onKeyDown={event=>{
        const delta=event.key==='ArrowLeft'||event.key==='ArrowUp'?-1:event.key==='ArrowRight'||event.key==='ArrowDown'?1:0;
        if(!delta)return;
        event.preventDefault();event.stopPropagation();
        const next=(index+delta+items.length)%items.length;
        if(items[next][2])return;
        event.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus();
        pick(items[next][0]);
      }}>{text}</button>)}
  </div>;
}

export default function CellOptSettingsSection({value,method,disabled,onChange,fixedOnly,surfaceAxis,surfaceIssue}:CellProps){
  const settings={...defaultCellOpt,...value};
  const supported=supportsCellOpt(method);
  const enabled=settings.enabled&&supported;
  const reason=fixedOnly||surfaceAxis&&!isPesNetMethod(method)?'当前结构与方法仅支持固定晶胞优化':
    !supported?'仅支持解析应力的周期模型可用于变晶优化':undefined;
  const update=(change:Partial<CellOptSettings>)=>onChange({...settings,...change});
  const surface=(keep:boolean)=>update({enabled:true,preset:keep?'lengths_only':'slab_inplane',
    vacuumAxis:surfaceAxis,fixAxes:keep&&surfaceAxis?[surfaceAxis]:[],fixAngles:[],targetPressureGpa:0});
  const custom=settings.preset==='custom'||settings.preset==='isotropic';
  const axis=settings.vacuumAxis??'auto';
  return <section className="cell-opt-settings" aria-label="晶胞优化">
    <div className="cell-opt-row"><span>晶胞</span>
      <Choice label="晶胞优化方式" items={[['fixed','固定晶胞'],['variable','变晶优化',reason]]} selected={enabled?'variable':'fixed'}
        disabled={disabled} pick={mode=>{
          if(mode==='variable'&&surfaceAxis&&(!enabled||surfaceIssue))surface(settings.preset==='lengths_only');
          else update({enabled:mode==='variable'});
        }}/>
    </div>
    {enabled&&(surfaceIssue||reason)&&<p role="status">{surfaceIssue||reason}</p>}
    {enabled&&!reason&&!surfaceIssue&&<div className="cell-opt-controls">
      {surfaceAxis?<div className="cell-opt-row">
        <strong>冻结 {surfaceAxis} 轴</strong>
        <InputSettingsCheckbox label={'保持面内夹角 '+({a:'α',b:'β',c:'γ'})[surfaceAxis]}
          checked={settings.preset==='lengths_only'} disabled={disabled} onChange={surface}/>
      </div>:<>
        <Choice label="晶胞自由度" items={[['full','自由优化'],['lengths_only','仅优化边长'],['slab_inplane','冻结指定轴']]}
          selected={custom?undefined:settings.preset??'full'} disabled={disabled}
          pick={preset=>update({preset,fixAxes:[],fixAngles:[],vacuumAxis:preset==='slab_inplane'&&axis==='auto'?'c':axis})}/>
        {custom&&<span>当前采用{settings.preset==='isotropic'?'等比例体积松弛':'自定义轴角'}，可在运行设置中调整。</span>}
        {settings.preset==='slab_inplane'&&<div className="cell-opt-row"><span>冻结轴</span>
          <Choice label="冻结轴" items={axis==='auto'?[['auto','自动'],['a','a'],['b','b'],['c','c']]:[['a','a'],['b','b'],['c','c']]}
            selected={axis} disabled={disabled} pick={vacuumAxis=>update({vacuumAxis,fixAxes:[],fixAngles:[]})}/>
        </div>}
      </>}
    </div>}
  </section>;
}

export function CellOptAdvancedFields({value,disabled,onChange,surfaceAxis,fixedOnly,surfaceIssue}:CellProps){
  const settings={...defaultCellOpt,...value};
  const update=(change:Partial<CellOptSettings>)=>onChange({...settings,...change});
  if(fixedOnly||surfaceIssue)return null;
  return <>
    <label><span>变晶算法</span><select aria-label="变晶算法" value={settings.optimizer??'relay'} disabled={disabled}
      onChange={event=>update({optimizer:event.target.value as CellOptSettings['optimizer']})}>
      {Object.entries(cellOptimizerLabels).map(([id,name])=><option key={id} value={id}>{name}</option>)}
    </select></label>
    {!surfaceAxis&&<label><span>外压（GPa）</span><NumericInput aria-label="目标外压（GPa）"
      stepper={false} step="any" size="sm" disabled={disabled} aria-invalid={!validCellOpt(settings)||undefined}
      value={Number.isFinite(settings.targetPressureGpa)?settings.targetPressureGpa:''}
      onChange={event=>update({targetPressureGpa:event.target.valueAsNumber})}/></label>}
    {!surfaceAxis&&<div className="cell-opt-custom">
      <InputSettingsCheckbox label="自定义轴角" disabled={disabled} checked={settings.preset==='custom'}
        onChange={checked=>update({preset:checked?'custom':'full',fixAngles:[],fixAxes:[]})}/>
      <InputSettingsCheckbox label="等比例体积松弛" disabled={disabled} checked={settings.preset==='isotropic'}
        onChange={checked=>update({preset:checked?'isotropic':'full',fixAngles:[],fixAxes:[]})}/>
      {settings.preset==='custom'&&<div className="cell-opt-toggle" role="group" aria-label="锁定轴角">
        {cellAxes.map(axis=><button key={axis} type="button" aria-label={`锁定 ${axis}`} disabled={disabled}
          aria-pressed={settings.fixAxes?.includes(axis)??false} onClick={()=>update({fixAxes:toggle(settings.fixAxes??[],axis)})}>{axis}</button>)}
        {cellAngles.map(angle=><button key={angle} type="button" aria-label={`锁定 ${locks[angle]}`} disabled={disabled}
          aria-pressed={settings.fixAngles?.includes(angle)??false} onClick={()=>update({fixAngles:toggle(settings.fixAngles??[],angle)})}>{locks[angle]}</button>)}
      </div>}
    </div>}
  </>;
}
