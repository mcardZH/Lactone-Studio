import type { ProjectCubeFieldEntry } from '../../projects/cube-field-registry';
import { InputSettingsField } from '../InputSettingsFields';
import OpusInfoBadge from '../OpusInfoBadge';
import { formatGeometryDisplay } from '../geometry-number-format';
import { adaptiveNumericStep } from '../numeric-step';
import type { GridGenerationDraft } from './grid-generation-draft';

type GridMode = GridGenerationDraft['mode'];
const qualities = [
  {mode:'low', label:'粗糙', points:'12.5万点', cellStep:'0.40 Bohr'},
  {mode:'medium', label:'中等', points:'51.2万点', cellStep:'0.25 Bohr'},
  {mode:'high', label:'精细', points:'172.8万点', cellStep:'0.15 Bohr'},
] as const;
const manualGridModes = [
  {mode:'dimensions',label:'指定点数'},
  {mode:'spacing',label:'指定间距'},
  {mode:'box',label:'固定盒范围'},
  {mode:'periodic-cell',label:'周期晶胞'},
  {mode:'reference',label:'沿用已有 CUB'},
] as const;

function gridAxes(text: string) {
  const entries=text.split(/[,，]/).map(part=>part.trim());
  return entries.length===3 && entries.every(part=>!/\s/.test(part)) ? entries : text.trim().split(/[\s,，]+/);
}

function explicitBoxPreview({origin,spacingAxes,dimensions}:GridGenerationDraft) {
  const axes=[origin,spacingAxes,dimensions].map(gridAxes);
  if (axes.some(parts=>parts.length!==3 || parts.some(value=>!value || !Number.isFinite(Number(value))))) return null;
  const [start,steps,counts]=axes.map(parts=>parts.map(Number));
  if (steps.some(value=>value<=0)||counts.some(value=>!Number.isSafeInteger(value)||value<1)) return null;
  const end=start.map((value,index)=>Number((value+steps[index]*(counts[index]-1)).toPrecision(9)));
  return {counts,start,steps,end};
}

export default function GridGenerationGridFields({draft,fields,lastResultFields,knownPeriodic,allowPeriodicCell,onChange}: {
  draft: GridGenerationDraft;
  fields: readonly ProjectCubeFieldEntry[];
  lastResultFields: readonly ProjectCubeFieldEntry[];
  knownPeriodic: boolean;
  allowPeriodicCell: boolean;
  onChange<K extends keyof GridGenerationDraft>(key: K, value: GridGenerationDraft[K]): void;
}) {
  const {mode,reference,spacing,origin,dimensions,spacingAxes}=draft;
  const referenceField=mode==='reference'?fields.find(field=>field.id===reference):undefined;
  const box=mode==='box'?explicitBoxPreview(draft):null;
  const isAvailable=(value: GridMode) => value==='dimensions'?!knownPeriodic:value!=='periodic-cell'||allowPeriodicCell;
  const isCustom=manualGridModes.some(item=>item.mode===mode);
  const referenceLost=mode==='reference'&&reference&&!referenceField;
  const activeQuality = qualities.find(q => q.mode === mode);
  const pillText = activeQuality
    ? (knownPeriodic ? `≈ ${activeQuality.cellStep}` : `≈ ${activeQuality.points}`)
    : box ? `≈ ${(box.counts[0] * box.counts[1] * box.counts[2] / 1e4).toFixed(1)}万点`
    : referenceField ? `${referenceField.grid.dimensions.join('×')}`
    : undefined;
  const tooltipItems = [
    activeQuality
      ? (knownPeriodic ? `Multiwfn 晶胞原生预设，参考步长约 ${activeQuality.cellStep}。` : `Multiwfn 分子原生预设，目标总点数约 ${activeQuality.points}（步长按分子包络盒自动换算）。`)
      : '使用自定义格点参数。',
    ...lastResultFields.map(field => `上次实测：${field.alias} · ${field.grid.dimensions.join(' × ')}`),
  ];
  return <>
    <div className="grid-generation-quality-row">
      <InputSettingsField label="质量" controlWidth="select">
        <select aria-label="格点质量" value={mode} onChange={event=>onChange('mode',event.target.value as GridMode)}>
          <optgroup label={knownPeriodic?'晶胞原生预设':'分子原生预设'}>
            {qualities.map(quality=><option key={quality.mode} value={quality.mode}>
              {quality.label}
            </option>)}
          </optgroup>
          <optgroup label="高级格点设置">
            {manualGridModes.filter(item=>isAvailable(item.mode)||item.mode===mode).map(item=>
              <option key={item.mode} value={item.mode} disabled={!isAvailable(item.mode)}>{item.label}</option>)}
          </optgroup>
        </select>
      </InputSettingsField>
      {pillText && (
        <span className="grid-generation-quality-pill">
          <span>{pillText}</span>
          <OpusInfoBadge label="格点质量与上次实测" items={tooltipItems} align="right"/>
        </span>
      )}
    </div>
    {isCustom && <details key={mode} className="grid-generation-disclosure grid-generation-grid-details" open>
      <summary>{manualGridModes.find(item=>item.mode===mode)?.label}参数</summary>
      <div className="grid-generation-draft">
        {mode==='reference' && <InputSettingsField label="参考格点" controlWidth="select">
          <select aria-label="参考格点" value={reference} onChange={event=>onChange('reference',event.target.value)}>
            <option value="">选择 CUB</option>
            {referenceLost&&<option value={reference} disabled>上次选用的 CUB 当前不可用</option>}
            {fields.map(field=><option key={field.id} value={field.id}>{field.alias} · {field.name}</option>)}
          </select>
        </InputSettingsField>}
        {(mode==='spacing'||mode==='periodic-cell') && <InputSettingsField label="格距（Bohr）" controlWidth="number">
          <GridTextStepper ariaLabel="格距（Bohr）" value={spacing} step={0.05} positive onChange={value=>onChange('spacing',value)}/>
        </InputSettingsField>}
        {(mode==='box'||mode==='periodic-cell') && <GridGenerationAxes label="格点原点（Bohr）" axes={['X','Y','Z']}
          value={origin} step={0.1} onChange={value=>onChange('origin',value)}/>}
        {mode==='box' && <GridGenerationAxes label="三轴步长（Bohr）" axes={['ΔX','ΔY','ΔZ']}
          value={spacingAxes} step={0.05} positive onChange={value=>onChange('spacingAxes',value)}/>}
        {(mode==='dimensions'||mode==='box') && <GridGenerationAxes label="三轴点数" axes={['Nx','Ny','Nz']}
          value={dimensions} step={1} integer min={1} onChange={value=>onChange('dimensions',value)}/>}
        {referenceField && <output className="grid-generation-note grid-generation-muted">
          {referenceField.grid.dimensions.join(' × ')} 格点 · 原点 ({referenceField.grid.origin.map(v => formatGeometryDisplay(v)).join(', ')}) {referenceField.grid.coordinateUnit}
          {' · 步进 '}{referenceField.grid.axes.map(axis => axis.map(v => formatGeometryDisplay(v)).join(', ')).join(' / ')}
        </output>}
        {box && <output className="grid-generation-note grid-generation-muted">
          {box.counts.join(' × ')} 格点 · 盒从 ({box.start.map(v => formatGeometryDisplay(v)).join(', ')}) 到 ({box.end.map(v => formatGeometryDisplay(v)).join(', ')}) Bohr · 步进 {box.steps.map(v => formatGeometryDisplay(v)).join(', ')} Bohr
        </output>}
      </div>
    </details>}
  </>;
}

function GridTextStepper({ariaLabel,value,onChange,step,integer=false,min,positive=false}: {
  ariaLabel:string; value:string; onChange(value:string):void; step:number; integer?:boolean; min?:number; positive?:boolean;
}) {
  const nudge=(direction:1|-1)=>{
    if(positive&&direction<0&&!value.trim())return;
    const next=adaptiveNumericStep(value,direction,step,min??(positive&&integer?1:undefined));
    if(next===null)return;
    const numeric=Number(next);
    if(!Number.isFinite(numeric)||(positive&&numeric<=0)||(integer&&!Number.isSafeInteger(numeric)))return;
    onChange(next);
  };
  return <span className="numeric-adaptive">
    <input type="text" className="numeric-input-direct" aria-label={ariaLabel} inputMode={integer?'numeric':'decimal'} value={value}
      onChange={event=>onChange(event.target.value)}
      onKeyDown={event=>{
        if(!event.nativeEvent.isComposing&&(event.key==='ArrowUp'||event.key==='ArrowDown')){
          event.preventDefault();
          nudge(event.key==='ArrowUp'?1:-1);
        }
      }}/>
    <span className="numeric-adaptive-arrows">
      <button type="button" tabIndex={-1} aria-label={`增大${ariaLabel}`} onPointerDown={event=>event.preventDefault()} onClick={()=>nudge(1)}>
        <span className="numeric-stepper-chevron is-up" aria-hidden="true"/>
      </button>
      <button type="button" tabIndex={-1} aria-label={`减小${ariaLabel}`} onPointerDown={event=>event.preventDefault()} onClick={()=>nudge(-1)}>
        <span className="numeric-stepper-chevron is-down" aria-hidden="true"/>
      </button>
    </span>
  </span>;
}

function GridGenerationAxes({label,axes,value,onChange,step=0.1,integer=false,min,positive=false}: {
  label:string; axes:readonly string[]; value:string; onChange(value:string):void; step?:number; integer?:boolean; min?:number; positive?:boolean;
}) {
  const tokens=gridAxes(value);
  const parts=axes.map((_,index)=>index===2?tokens.slice(2).join(' '):tokens[index]??'');
  const updatePart=(index:number,partValue:string)=>{
    const next=parts.map((text,position)=>position===index?partValue:text);
    onChange(next.some(Boolean)?next.join(','):'');
  };
  return <div className="grid-generation-axis-group" role="group" aria-label={label}>
    <span className="grid-generation-label">{label}</span>
    <div className="grid-generation-axis-fields">
      {axes.map((axis,index)=><InputSettingsField key={axis} label={axis} controlWidth="number">
        <GridTextStepper ariaLabel={axis} value={parts[index]} step={step} integer={integer} min={min} positive={positive}
          onChange={partValue=>updatePart(index,partValue)}/>
      </InputSettingsField>)}
    </div>
  </div>;
}
