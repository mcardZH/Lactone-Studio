import { useEffect, useState } from 'react';
import type { Structure, Vector3 } from '../../core/types';
import type { ProjectCubeFieldEntry } from '../../projects/cube-field-registry';
import type { ProjectCubeMaterialEntry } from '../../projects/cube-material-registry';
import { useProjectState } from '../../projects/ui-state';
import { convertGridPosition, gridCorners } from '../../results/grid-processing/grid-geometry';
import type { SurfaceLengthUnit } from '../../results/surface-contracts';
import InteractiveSelectionField from '../InteractiveSelectionField';
import { assertAnalysisSelectionPort, type AnalysisSelectionPort } from '../analysis-selection-intent';
import { InputSettingsField, InputSettingsRow, InputSettingsStack } from '../InputSettingsFields';
import { InputSettingsAction, InputSettingsCheckbox, InputSettingsSection } from '../InputSettingsLayout';
import { adaptiveNumericStep } from '../numeric-step';
import { formatGeometryDisplay } from '../geometry-number-format';
import SpatialDirectionPicker from '../geometry/SpatialDirectionPicker';
import OpusInfoBadge from '../OpusInfoBadge';
import { GridChoice, GridFieldChoice } from './GridWorkbenchControls';
import {
  defaultGridRegion, gridCumulativeDirectionReady, gridCumulativeUsesAtoms, gridTopologyPointTypes, validGridCumulative, validGridRegion,
  type GridAnalysisCaptureKey, type GridBasinSettings, type GridCumulativeDirection, type GridCumulativeSettings,
  type GridRegionDefinition, type GridRegionSettings, type GridTopologyPointType,
  type GridTopologySettings, type GridValueRange,
} from './grid-analysis-configuration';
import type { GridPlaneDefinition, GridWorkbenchCard, GridWorkbenchCardPatch } from './grid-workbench-state';
import './grid-analysis.css';

type AtomSource = { structure: Structure; port: AnalysisSelectionPort };
export interface GridAnalysisControlsProps {
  card: GridWorkbenchCard;
  entries: readonly ProjectCubeFieldEntry[];
  materials: readonly ProjectCubeMaterialEntry[];
  atomSources?: Partial<Record<GridAnalysisCaptureKey, AtomSource>>;
  planes?:readonly Pick<GridPlaneDefinition,'id'|'name'>[];
  disabled?: boolean;
  onPatch(patch: GridWorkbenchCardPatch): void;
  onDraftValidityChange?(valid: boolean): void;
}

export const gridTopologyLabels: Record<GridTopologyPointType, string> = {
  attractor:'吸引子（3, −3）', bond:'键临界点（3, −1）', ring:'环临界点（3, +1）', cage:'笼临界点（3, +3）',
};
const units = [['angstrom','Å'],['bohr','Bohr']] as const;
const unitLabel = (unit:SurfaceLengthUnit) => unit === 'bohr' ? 'Bohr' : 'Å';
const xyz = ['X','Y','Z'] as const;
const directions = [
  ['cell-a','晶胞 a（bc 面法向）'],['cell-b','晶胞 b（ac 面法向）'],['cell-c','晶胞 c（ab 面法向）'],
  ['axis-X','笛卡尔 X'],['axis-Y','笛卡尔 Y'],['axis-Z','笛卡尔 Z'],['atoms','由两个原子定向'],
  ['line-fit','拟合直线方向'],['plane-fit','拟合平面的法向'],['principal','分子主轴'],
  ['vector','自定义向量'],['plane','沿现有平面法向'],
] as const;
type DirectionMode = typeof directions[number][0];

function AnalysisNumber({label,value,onChange,unit,placeholder,required=false,integer=false,min,max,positive=false,invalid=false,step}: {
  label:string; value?:number; onChange(value:number|undefined):void; unit?:string; placeholder?:string;
  required?:boolean; integer?:boolean; min?:number; max?:number; positive?:boolean; invalid?:boolean; step?:number;
}) {
  const [draft,setDraft] = useState<{text:string;basis:number|undefined}>();
  const text = draft && Object.is(draft.basis,value) ? draft.text : value === undefined ? ''
    : integer ? String(value) : formatGeometryDisplay(value, { decimals: 5, zeroEpsilon: 1e-5 });
  const parse = (text:string) => {
    const value = text.trim();
    if (!value) return required ? NaN : undefined;
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u.test(value)) return NaN;
    const number = Number(value);
    return Number.isFinite(number) && (!integer || Number.isSafeInteger(number)) &&
      (min === undefined || number >= min) && (max === undefined || number <= max) && (!positive || number > 0) ? number : NaN;
  };
  const current = parse(text);
  const baseStep = step ?? (integer ? 1 : positive ? 0.05 : 0.1);
  const applyRaw = (raw:string) => {
    const next = parse(raw);
    setDraft({text:raw,basis:Number.isNaN(next) ? value : next});
    if (!Number.isNaN(next) && !Object.is(next,value)) onChange(next);
  };
  const nudge = (direction:1|-1) => {
    if (positive && direction < 0 && !text.trim()) return;
    const next = adaptiveNumericStep(text, direction, baseStep, min ?? (positive && integer ? 1 : undefined), max);
    if (next === null) return;
    const parsed = parse(next);
    if (Number.isNaN(parsed)) return;
    applyRaw(next);
  };
  return <InputSettingsField label={label} controlWidth="number" unit={unit}>
    <span className="numeric-adaptive">
      <input className="numeric-input-direct" type="text" inputMode={integer?'numeric':'decimal'} aria-label={label}
        aria-invalid={invalid || Number.isNaN(current) || undefined} placeholder={placeholder} value={text}
        onChange={event => applyRaw(event.currentTarget.value)}
        onBlur={() => { if (!Number.isNaN(current)) setDraft(undefined); }}
        onKeyDown={event => {
          if (!event.nativeEvent.isComposing && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
            event.preventDefault();
            nudge(event.key === 'ArrowUp' ? 1 : -1);
          }
        }}/>
      <span className="numeric-adaptive-arrows">
        <button type="button" tabIndex={-1} aria-label={`增大${label}`} onPointerDown={event => event.preventDefault()} onClick={() => nudge(1)}>
          <span className="numeric-stepper-chevron is-up" aria-hidden="true"/>
        </button>
        <button type="button" tabIndex={-1} aria-label={`减小${label}`} onPointerDown={event => event.preventDefault()} onClick={() => nudge(-1)}>
          <span className="numeric-stepper-chevron is-down" aria-hidden="true"/>
        </button>
      </span>
    </span>
  </InputSettingsField>;
}

function AnalysisVector({label,value,onChange,unit,invalid}: {label:string;value:Vector3;onChange(value:Vector3):void;unit?:string;invalid?:boolean}) {
  return <div className="grid-analysis-vector">
    <span>{label}</span>
    <div role="group" aria-label={label} className="grid-analysis-vector-components">
      {xyz.map((axis,index)=><AnalysisNumber key={axis} label={label+' '+axis} unit={unit} required invalid={invalid} value={value[index]}
        onChange={number => { if (number !== undefined) { const next:Vector3 = [...value]; next[index]=number; onChange(next); } }}/>)}
    </div>
  </div>;
}

function AnalysisRange({label,range,onChange,unit,strict=false,placeholder='不限'}: {
  label:string; range?:GridValueRange; onChange(value:GridValueRange|undefined):void; unit?:string; strict?:boolean; placeholder?:string;
}) {
  const invalid = range?.min !== undefined && range.max !== undefined && (strict ? range.min >= range.max : range.min > range.max);
  const update = (key:'min'|'max',value:number|undefined) => {
    const next = {...range,[key]:value};
    onChange(next.min === undefined && next.max === undefined ? undefined : next);
  };
  return <InputSettingsRow className="grid-sampling-inline-row">
    <AnalysisNumber label={label+'下限'} value={range?.min} unit={unit} placeholder={placeholder} invalid={invalid} onChange={v=>update('min',v)}/>
    <AnalysisNumber label={label+'上限'} value={range?.max} unit={unit} placeholder={placeholder} invalid={invalid} onChange={v=>update('max',v)}/>
  </InputSettingsRow>;
}

function AnalysisAtoms({label,rowId,source,indices,ordered=false,orderedLimit,required=false,disabled,onChange}: {
  label:string; rowId:GridAnalysisCaptureKey; source?:AtomSource; indices:readonly number[]; ordered?:boolean;
  orderedLimit?:{min:number;max?:number};
  required?:boolean; disabled?:boolean; onChange(indices:number[]):void;
}) {
  if (!source) return <p className="grid-note">需要当前材料的原子坐标才能指定{label}。</p>;
  const {structure,port} = source;
  const byId = new Map(structure.atoms.flatMap((atom,index)=>atom.id ? [[atom.id,atom.sourceIndex ?? index+1] as const] : []));
  const byOrdinal = new Map([...byId].map(([id,index])=>[index,id]));
  const ids = indices.flatMap(index=>byOrdinal.has(index)?[byOrdinal.get(index)!]:[]);
  const stale = ids.length !== indices.length;
  return <>
    <InteractiveSelectionField key={port.contextKey} structure={structure} label={label} rowId={rowId}
      kind={ordered?'coordinate':'atoms'} atomIds={ids} disabled={disabled}
      orderedAtomSelection={orderedLimit}
      captureOwner={port.owner} contextKey={port.contextKey} analysisPurpose={ordered?'advanced-coordinate':'advanced-region'}
      onRequestAnalysisSelection={intent=>{ assertAnalysisSelectionPort(port);return port.requestSelection(intent); }}
      onConfirm={(newIds,assertCurrent)=>{
        assertAnalysisSelectionPort(port);
        assertCurrent();
        const next = newIds.map(id=>byId.get(id));
        if (next.some(index=>index===undefined)) throw Error('选择包含已离开该材料的原子。');
        if (ordered && !orderedLimit && next.length !== 2) throw Error('请按方向选择两个不同原子。');
        if (required && !next.length) throw Error('请至少选择一个原子。');
        onChange(next as number[]);
      }}/>
    {stale && <p className="grid-note" role="status">当前材料缺少已确认的原子，请重新选择。</p>}
  </>;
}

function geometryFor(kind:GridRegionDefinition['kind'], coordinateUnit:SurfaceLengthUnit, field?:ProjectCubeFieldEntry):GridRegionDefinition {
  if (kind==='all') return {kind};
  if (kind==='atoms') return {kind,atomIndices:[],radius:coordinateUnit==='bohr' ? convertGridPosition([1,0,0],'angstrom','bohr')[0] : 1};
  const points = field ? gridCorners(field.grid).map(point=>convertGridPosition(point,field.grid.coordinateUnit,coordinateUnit)) : [];
  const min:Vector3 = [0,0,0], max:Vector3 = [1,1,1];
  if (points.length) xyz.forEach((_,i)=>{
    min[i] = Math.min(...points.map(point=>point[i]));
    max[i] = Math.max(...points.map(point=>point[i]));
    if (min[i]===max[i]) {
      const delta = convertGridPosition([0.5,0,0],'angstrom',coordinateUnit)[0];
      min[i]-=delta;
      max[i]+=delta;
    }
  });
  return kind==='box' ? {kind,min,max} : {kind,normal:[1,0,0],from:min[0],to:max[0]};
}

function convertRegion(settings:GridRegionSettings,to:SurfaceLengthUnit):GridRegionSettings {
  const from=settings.coordinateUnit??'angstrom';
  const vector=(value:Vector3)=>convertGridPosition(value,from,to);
  const length=(value:number)=>vector([value,0,0])[0];
  const region=settings.region;
  if (region.kind==='box') return {...settings,coordinateUnit:to,region:{...region,min:vector(region.min),max:vector(region.max)}};
  if (region.kind==='slab') return {...settings,coordinateUnit:to,region:{...region,from:length(region.from),to:length(region.to)}};
  if (region.kind==='atoms') return {...settings,coordinateUnit:to,region:{...region,radius:length(region.radius)}};
  return {...settings,coordinateUnit:to};
}

function useAnalysisDraft<T>(saved:T) {
  const identity=JSON.stringify(saved);
  const [draft,setDraft]=useState<{basis:string;value:T}>();
  return [draft&&draft.basis===identity?draft.value:saved,
    (value:T|undefined)=>setDraft(value===undefined?undefined:{basis:identity,value})] as const;
}

function RegionControls({card,entries,atomSources,onPatch,disabled}:GridAnalysisControlsProps) {
  const [settings,setDraft]=useAnalysisDraft(card.region??defaultGridRegion);
  const {region,histogram}=settings;
  const primary=entries.find(entry=>entry.id===card.fieldId), threshold=entries.find(entry=>entry.id===card.mappingId);
  const unit=settings.coordinateUnit??'angstrom';
  const submit=(next:GridRegionSettings)=>{
    if (!validGridRegion(next)) { setDraft(next); return; }
    setDraft(undefined);
    onPatch({region:next});
  };
  const change=(patch:Partial<GridRegionSettings>)=>submit({...settings,...patch});
  return <InputSettingsStack>
    <InputSettingsRow className="grid-sampling-inline-row">
      <GridFieldChoice label="统计 CUB" value={card.fieldId} entries={entries} onChange={fieldId=>onPatch({fieldId})}/>
      <GridChoice label="区域范围" value={region.kind} values={[
        ['all','全场'],['box','坐标盒'],['slab','两平面之间'],['atoms','原子球并集'],
      ]} onChange={kind=>change({region:geometryFor(kind,unit,primary)})}/>
      {region.kind!=='all' && <GridChoice label="区域坐标单位" value={unit} values={units} onChange={value=>submit(convertRegion(settings,value))}/>}
    </InputSettingsRow>
    {region.kind==='box' && <>
      <AnalysisVector label="坐标下界" value={region.min} invalid={region.min.some((value,axis)=>value>=region.max[axis])} unit={unitLabel(unit)} onChange={min=>change({region:{...region,min}})}/>
      <AnalysisVector label="坐标上界" value={region.max} invalid={region.min.some((value,axis)=>value>=region.max[axis])} unit={unitLabel(unit)} onChange={max=>change({region:{...region,max}})}/>
    </>}
    {region.kind==='slab' && <>
      <SpatialDirectionPicker
        label="快捷法向"
        structure={atomSources?.['region-centers']?.structure}
        value={region.normal}
        disabled={disabled}
        onChange={normal => change({ region: { ...region, normal } })}
      />
      <AnalysisVector label="共同法向" value={region.normal} invalid={Math.hypot(...region.normal)===0} onChange={normal=>change({region:{...region,normal}})}/>
      <InputSettingsRow className="grid-sampling-inline-row">
        <AnalysisNumber label="第一平面的位置" value={region.from} unit={unitLabel(unit)} required
          invalid={region.from>=region.to} onChange={from=>{if(from!==undefined)change({region:{...region,from}});}}/>
        <AnalysisNumber label="第二平面的位置" value={region.to} unit={unitLabel(unit)} required
          invalid={region.from>=region.to} onChange={to=>{if(to!==undefined)change({region:{...region,to}});}}/>
      </InputSettingsRow>
    </>}
    {region.kind==='atoms' && <>
      <AnalysisAtoms label="区域中心原子" rowId="region-centers" source={atomSources?.['region-centers']}
        indices={region.atomIndices} required disabled={disabled} onChange={atomIndices=>change({region:{...region,atomIndices}})}/>
      <AnalysisNumber label="球半径" value={region.radius} unit={unitLabel(unit)} required positive
        onChange={radius=>{if(radius!==undefined)change({region:{...region,radius}});}}/>
    </>}
    <InputSettingsSection title="场值筛选" level="subcard" stack>
      <AnalysisRange label="统计场值" range={settings.valueRange} unit={primary?.valueUnit??undefined} onChange={valueRange=>change({valueRange})}/>
      <GridFieldChoice label="辅助阈值 CUB" value={card.mappingId} entries={entries}
        onChange={mappingId=>onPatch({mappingId})}/>
      {card.mappingId && <AnalysisRange label="辅助场值" range={settings.secondaryRange} unit={threshold?.valueUnit??undefined}
        onChange={secondaryRange=>change({secondaryRange})}/>}
    </InputSettingsSection>
    <InputSettingsRow>
      <InputSettingsCheckbox label="生成分箱分布" checked={!!histogram} onChange={value=>change({histogram:value?{bins:50}:undefined})}/>
      <InputSettingsCheckbox label="另存区域掩膜 CUB" checked={!!settings.createMask} onChange={createMask=>change({createMask})}/>
    </InputSettingsRow>
    {histogram && <InputSettingsSection title="分箱设置" level="subcard" stack>
      <AnalysisNumber label="分箱数" value={histogram.bins} required integer min={1}
        onChange={bins=>{if(bins!==undefined)change({histogram:{...histogram,bins}});}}/>
      <AnalysisRange label="分箱值" range={histogram} unit={primary?.valueUnit??undefined} strict placeholder="自动"
        onChange={range=>change({histogram:{bins:histogram.bins,...range}})}/>
    </InputSettingsSection>}
  </InputSettingsStack>;
}

function directionMode(direction:GridCumulativeDirection):DirectionMode {
  if(direction.kind==='cell')return (['cell-a','cell-b','cell-c'] as const)[direction.axis];
  if(direction.kind==='axis')return (['axis-X','axis-Y','axis-Z'] as const)[direction.axis];
  return direction.kind;
}
function directionFor(value:DirectionMode):GridCumulativeDirection {
  if(value==='atoms')return {kind:'atoms',atomIndices:[]};
  if(value==='line-fit'||value==='plane-fit')return {kind:value,atomIndices:[]};
  if(value==='principal')return {kind:value,axis:0};
  if(value==='vector')return {kind:value,vector:[0,0,1]};
  if(value==='plane')return {kind:value};
  const choice=directions.findIndex(([mode])=>mode===value);
  const axis=(choice%3) as 0|1|2;
  return choice<3?{kind:'cell',axis}:{kind:'axis',axis};
}

const cumulativeDefault:GridCumulativeSettings={direction:{kind:'axis',axis:2},coordinateUnit:'angstrom'};
function CumulativeControls({card,atomSources,onPatch,disabled,planes=[]}:GridAnalysisControlsProps) {
  const [settings,setDraft]=useAnalysisDraft(card.cumulative);
  const [retained,setRetained]=useProjectState<GridCumulativeSettings|undefined>('grid-analysis.cumulative-draft',undefined,card.id);
  const unit=settings?.coordinateUnit??'angstrom';
  const change=(patch:Partial<GridCumulativeSettings>)=>{
    if (!settings) return;
    const next={...settings,...patch};
    if (!validGridCumulative(next)) { setDraft(next); return; }
    setDraft(undefined);
    onPatch({cumulative:next});
  };
  const changeUnit=(next:SurfaceLengthUnit)=>{
    const convert=(value?:number)=>value===undefined ? value : convertGridPosition([value,0,0],unit,next)[0];
    if(settings)change({coordinateUnit:next,from:convert(settings.from),to:convert(settings.to),step:convert(settings.step),reference:convert(settings.reference)});
  };
  const invalid=settings?.from!==undefined&&settings.to!==undefined&&settings.to<=settings.from;
  const direction=settings?.direction;
  return <InputSettingsSection title="累计曲线" level="subcard" stack>
    <InputSettingsCheckbox label="同时计算累计曲线" checked={!!settings} onChange={on=>{
      if (!on && card.cumulative) setRetained(card.cumulative);
      setDraft(undefined);
      onPatch({cumulative:on?retained??cumulativeDefault:null});
    }}/>
    {settings && direction && <>
      <InputSettingsRow className="grid-sampling-inline-row">
        <GridChoice label="累计方向" value={directionMode(direction)} values={directions}
          onChange={value=>change({direction:directionFor(value)})}/>
        <GridChoice label="累计坐标单位" value={unit} values={units} onChange={changeUnit}/>
      </InputSettingsRow>
      {direction.kind==='principal'&&<>
        <InputSettingsRow>
          <GridChoice label="分子主轴" value={String(direction.axis)} values={[[ '0','长轴' ],[ '1','中轴' ],[ '2','短轴' ]]}
            onChange={axis=>change({direction:{...direction,axis:Number(axis) as 0|1|2}})}/>
          <OpusInfoBadge label="分子主轴说明" items={['默认使用全分子。选择一个原子固定近简并方向，选择多个原子使用片段主轴。']} />
        </InputSettingsRow>
        {!!direction.atomIndices?.length&&<InputSettingsAction onClick={()=>change({direction:{...direction,atomIndices:[]}})}>使用全分子</InputSettingsAction>}
      </>}
      {'atomIndices' in direction||direction.kind==='principal' ? <AnalysisAtoms label="方向原子" rowId="cumulative-direction"
        source={atomSources?.['cumulative-direction']} indices={direction.atomIndices??[]} ordered disabled={disabled}
        orderedLimit={direction.kind==='atoms'?{min:2,max:2}:{min:direction.kind==='principal'?1:direction.kind==='plane-fit'?3:2}}
        onChange={atomIndices=>change({direction:{...direction,atomIndices}})}/> : null}
      {direction.kind==='vector'&&<InputSettingsRow>{xyz.map((key,index)=><AnalysisNumber key={key} label={'方向 '+key}
        value={direction.vector[index]} required onChange={value=>change({direction:{...direction,
          vector:direction.vector.map((previous,i)=>i===index?(value??previous):previous) as Vector3}})}/>)}</InputSettingsRow>}
      {direction.kind==='plane'&&<GridChoice label="参考平面" value={direction.planeId??''} values={[
        ['',planes.length?'选择参考平面':'暂无参考平面'],
        ...planes.map(plane=>[plane.id,plane.name] as const),
        ...(direction.planeId&&!planes.some(plane=>plane.id===direction.planeId)?[[direction.planeId,'原参考平面不可用'] as const]:[]),
      ]} onChange={planeId=>change({direction:{...direction,planeId:planeId||undefined}})}/>}
      <InputSettingsCheckbox label="反转累计方向" checked={!!direction.flip} onChange={flip=>change({direction:{...direction,flip}})}/>
      <InputSettingsRow className="grid-sampling-inline-row">
        <AnalysisNumber label="区间起点" value={settings.from} unit={unitLabel(unit)} placeholder="自动" invalid={invalid} onChange={from=>change({from})}/>
        <AnalysisNumber label="区间终点" value={settings.to} unit={unitLabel(unit)} placeholder="自动" invalid={invalid} onChange={to=>change({to})}/>
      </InputSettingsRow>
      <InputSettingsRow className="grid-sampling-inline-row">
        <AnalysisNumber label="累计步长" value={settings.step} unit={unitLabel(unit)} placeholder="自动" positive onChange={step=>change({step})}/>
        <AnalysisNumber label="累计零点" value={settings.reference} unit={unitLabel(unit)} placeholder="区间起点" onChange={reference=>change({reference})}/>
      </InputSettingsRow>
    </>}
  </InputSettingsSection>;
}

function supportedTopologySource(material:ProjectCubeMaterialEntry) {
  const format=(material.format??material.source.format??'').toLowerCase();
  return !material.recycledAt && material.kind==='wavefunction' && ['fch','fchk','wfn','wfx','molden','mwfn'].includes(format);
}

function TopologyControls({card,materials,atomSources,onPatch,disabled}:GridAnalysisControlsProps) {
  const settings=card.topology??{}, shown=settings.pointTypes??gridTopologyPointTypes;
  const change=(patch:Partial<GridTopologySettings>)=>onPatch({topology:{...settings,...patch}});
  return <InputSettingsStack>
    <InputSettingsRow className="grid-sampling-inline-row">
      <GridChoice label="拓扑波函数" value={settings.materialId??''} values={[
        ['', '选择波函数'],...materials.filter(supportedTopologySource).map(row=>[row.id,row.name] as const),
      ]} onChange={id=>change({materialId:id||undefined,atomIndices:undefined})}/>
      <AnalysisNumber label="键径步长" value={settings.pathPitchBohr} unit="Bohr" placeholder="原生默认" positive onChange={pathPitchBohr=>change({pathPitchBohr})}/>
    </InputSettingsRow>
    {settings.materialId && <AnalysisAtoms label="搜索种子原子" rowId="topology-seeds" source={atomSources?.['topology-seeds']}
      indices={settings.atomIndices??[]} disabled={disabled} onChange={atomIndices=>change({atomIndices})}/>}
    <InputSettingsSection title="显示临界点" level="subcard" stack>
      <InputSettingsRow>{gridTopologyPointTypes.map(type=><InputSettingsCheckbox key={type}
        label={gridTopologyLabels[type]} checked={shown.includes(type)}
        onChange={checked=>change({pointTypes:gridTopologyPointTypes.filter(item=>item===type?checked:shown.includes(item))})}/>)}</InputSettingsRow>
    </InputSettingsSection>
  </InputSettingsStack>;
}

function BasinControls({card,entries,onPatch}:GridAnalysisControlsProps) {
  const merge=card.basin?.merge;
  const change=(key:keyof NonNullable<GridBasinSettings['merge']>,value:number|undefined)=>{
    const next={...merge,[key]:value};
    onPatch({basin:{...card.basin,merge:next.relativeDifferencePercent===undefined&&next.distanceMultiplier===undefined?undefined:next}});
  };
  return <InputSettingsStack>
    <InputSettingsRow className="grid-sampling-inline-row">
      <GridFieldChoice label="盆区分区 CUB" value={card.fieldId} entries={entries} onChange={fieldId=>onPatch({fieldId})}/>
      <GridFieldChoice label="附加积分 CUB" value={card.mappingId} entries={entries} onChange={mappingId=>onPatch({mappingId})}/>
    </InputSettingsRow>
    <InputSettingsSection title="吸引子合并" level="subcard" collapsible stack>
      <InputSettingsRow className="grid-sampling-inline-row">
        <AnalysisNumber label="相对场值差" value={merge?.relativeDifferencePercent} unit="%" min={0} max={100}
          placeholder="原生 0.5" onChange={value=>change('relativeDifferencePercent',value)}/>
        <AnalysisNumber label="距离倍数" value={merge?.distanceMultiplier} integer min={0} max={2147483647}
          placeholder="原生 5" onChange={value=>change('distanceMultiplier',value)}/>
      </InputSettingsRow>
    </InputSettingsSection>
  </InputSettingsStack>;
}

export function GridAnalysisControls(props:GridAnalysisControlsProps) {
  const {card,onDraftValidityChange,atomSources}=props;
  const region=card.region??defaultGridRegion;
  const valid=card.kind==='region' ? validGridRegion(region) &&
    (region.region.kind!=='atoms'||region.region.atomIndices.length>0&&!!atomSources?.['region-centers'])
    : card.kind!=='average'||!card.cumulative||validGridCumulative(card.cumulative) &&
      gridCumulativeDirectionReady(card.cumulative.direction)&&(!gridCumulativeUsesAtoms(card.cumulative.direction)||
        card.cumulative.direction.kind==='principal'&&!card.cumulative.direction.atomIndices?.length||!!atomSources?.['cumulative-direction']);
  useEffect(()=>{onDraftValidityChange?.(valid);},[valid,onDraftValidityChange]);
  return <fieldset className="grid-analysis-controls" disabled={props.disabled}>
    {card.kind==='region' && <RegionControls {...props}/>}
    {card.kind==='average' && <CumulativeControls {...props}/>}
    {card.kind==='basin' && <BasinControls {...props}/>}
    {card.kind==='topology' && <TopologyControls {...props}/>}
  </fieldset>;
}
