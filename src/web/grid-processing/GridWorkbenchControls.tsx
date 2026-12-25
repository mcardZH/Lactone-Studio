import { useRef, useState, type ReactNode } from 'react';
import { EsRangeSlider } from '../SliderNumberInput';
import { useProjectState } from '../../projects/ui-state';
import SurfaceAppearanceControls from '../results/SurfaceAppearanceControls';
import { matchVestaPresetId, vestaPresetCardsFor, vestaSurfacePreset, type VestaSurfacePresetId } from '../results/vesta-surface-presets';
import AnalysisColorbarLayoutControls from '../results/AnalysisColorbarLayoutControls';
import MeshFinishControls from '../results/MeshFinishControls';
import OpusInfoBadge from '../OpusInfoBadge';
import { formatGeometryDisplay, formatNumericInputDefault } from '../geometry-number-format';
import { matchingSliderRange } from '../numeric-step';
import { analysisColorbarGradient, analysisGradient, type AnalysisColorbar } from '../results/analysis-display';
import { gridRangeSeparation } from './grid-range-separation';
import './grid-view-options.css';
import type { Vector3 } from '../../core/types';
import type { ProjectCubeFieldEntry } from '../../projects/cube-field-registry';
import { BOHR_TO_ANGSTROM } from '../../core/orca/assets';
import type { SurfaceLengthUnit } from '../../results/surface-contracts';
import {
  convertGridPlaneUnit, gridDirectionChoices, gridDirectionUsesAtoms, gridPlaneFrame, gridPlaneRanges, isGridPrincipalDirection,
  normalizeGridAngle, type GridGeometryBond, type GridPlane, type GridSnapMode,
} from '../../results/grid-processing/sampling-geometry';
import { InputSettingsCard, InputSettingsField, InputSettingsNumericControl, InputSettingsRow, InputSettingsStack } from '../InputSettingsFields';
import { InputSettingsAction, InputSettingsCheckbox, InputSettingsSection } from '../InputSettingsLayout';
import { InteractiveSelectionButtons } from '../InteractiveSelectionField';
import {
  defaultGridMappingAppearance, gridArithmeticName, gridLineRange, gridMappedColors,
  type GridDirectionKind, type GridLine, type GridLineDefinition, type GridLineMode, type GridPlaneDefinition, type GridPlaneMode, type GridSamplingRange,
  type GridWorkbenchCard, type GridWorkbenchCardPatch,
} from './grid-workbench-state';
import './grid-sampling-controls.css';

type Choice<T> = readonly [T, string];
export function GridChoice<T extends string | number>({ label, value, values, onChange }: {
  label: string; value: T; values: readonly Choice<T>[]; onChange(value: T): void;
}) {
  return <InputSettingsField label={label} controlWidth="select">
    <select aria-label={label} value={value} onChange={event => {
      const pair = values.find(([option]) => String(option) === event.target.value);
      if (pair) onChange(pair[0]);
    }}>{values.map(([id, text]) => <option key={id} value={id}>{text}</option>)}</select>
  </InputSettingsField>;
}
export function GridFieldChoice({ label, value, entries, onChange }: {
  label: string; value?: string; entries: readonly ProjectCubeFieldEntry[]; onChange(id?: string): void;
}) {
  return <GridChoice label={label} value={value ?? ''} values={[
    ['', '选择 CUB 场'], ...entries.map(row => [row.id, row.alias + ' · ' + row.name] as const),
  ]} onChange={id => onChange(id || undefined)}/>;
}
export function GridNumber({label, displayLabel, value, onChange, unit = 'Å', increment = .1, min, max, positive = false, invalid = false}: {
  label: string; displayLabel?:string; value: number; onChange(value: number): void; unit?: string; increment?: number;
  min?: number; max?: number; positive?: boolean; invalid?:boolean;
}) {
  const [draft, setDraft] = useState<{ current: number; from: number }>();
  const ownsDraft = draft && Object.is(draft.from,value);
  if (draft && !ownsDraft) setDraft(undefined);
  const current = ownsDraft ? draft.current : value;
  const valid = (v: number) => Number.isFinite(v) && (!positive || v > 0) && (min === undefined || v >= min) && (max === undefined || v <= max);
  const formatGridDisplay = (v: number) => {
    if (!Number.isFinite(v)) return '';
    const size = Math.abs(v);
    if (size >= 1e6) return v.toExponential(2).replace('e+', 'e');
    return formatGeometryDisplay(v, { decimals: 4, zeroEpsilon: 1e-5 });
  };
  const readout = formatGridDisplay(current);
  return <InputSettingsField label={displayLabel ?? label} controlWidth="number" unit={unit || undefined}>
    <span className="grid-compact-number" title={Number.isFinite(current) ? String(current) : undefined}>
      <InputSettingsNumericControl ariaLabel={label} value={current} min={min} max={max} step={increment} invalid={invalid || !valid(current)}
        formatDisplay={formatGridDisplay}
        onValue={v => { setDraft({ current: v, from: value }); if (valid(v)) onChange(v); }}/>
      <span className="grid-compact-number-text" aria-hidden="true">{readout}</span>
    </span>
  </InputSettingsField>;
}
export function GridText({label, value, onChange, placeholder}: {
  label: string; value: string; onChange(value: string): void; placeholder?: string;
}) {
  return <InputSettingsField label={label} controlWidth="full">
    <input aria-label={label} value={value} onChange={event => onChange(event.target.value)} placeholder={placeholder}/>
  </InputSettingsField>;
}
function VectorField({ label, value, onChange, unit }: { label: string; value: Vector3; onChange(value: Vector3): void; unit?: string }) {
  return <InputSettingsRow className="grid-vector-row">
    <strong>{label}</strong>
    {(['X', 'Y', 'Z'] as const).map((axis, i) => <GridNumber key={axis} label={label + ' ' + axis} displayLabel={axis} value={value[i]} unit={unit}
      onChange={v => onChange(value.map((coord, j) => i === j ? v : coord) as Vector3)}/>)}
  </InputSettingsRow>;
}
const planeModes: readonly Choice<GridPlaneMode>[] = [
  ['XY','XY 坐标面'], ['XZ','XZ 坐标面'], ['YZ','YZ 坐标面'], ['fit','拟合平面'],
  ['direction','过点与法向'], ['bond-normal','化学键作法向'], ['bond-axis','绕化学键旋转'],
];
const lineModes: readonly Choice<GridLineMode>[] = [
  ['bond','沿化学键'], ['fit','拟合直线'], ['direction','过点与方向'],
  ['plane-normal','沿平面法向'], ['manual','两点坐标'],
];
const lengthUnits = [['angstrom','Å'],['bohr','bohr']] as const;
const toAngstromFactor = (unit:SurfaceLengthUnit) => unit === 'bohr' ? BOHR_TO_ANGSTROM : 1;
const unitLabel = (unit:SurfaceLengthUnit) => unit === 'bohr' ? 'bohr' : 'Å';
const scaleVector = (point:Vector3, factor:number) => point.map(value=>value*factor) as Vector3;
const pointModes = [['atom','交互式选择原子'],['xyz','输入坐标']] as const;
export const gridDirections:Partial<Record<GridDirectionKind,Vector3>> = {X:[1,0,0],Y:[0,1,0],Z:[0,0,1]};
export const gridAxisPlanes: Partial<Record<GridPlaneMode, { axis: number; normal: Vector3; uAxis: Vector3 }>> = {
  XY: { axis: 2, normal: [0, 0, 1], uAxis: [1, 0, 0] }, XZ: { axis: 1, normal: [0, -1, 0], uAxis: [1, 0, 0] },
  YZ: { axis: 0, normal: [1, 0, 0], uAxis: [0, 1, 0] },
};

interface GeometryControls {
  bonds?: readonly GridGeometryBond[];
  selectionOwner?: string;
  bondAtomText?(bondId:string):string;
  onCaptureBond?(text:string,bondId?:string):void;
  capturingBond?:boolean;
  onCaptureDirection?():void;
  capturingDirection?:boolean;
  snap?: GridSnapMode;
  onSnapChange?(mode:'atom'|'off'):void;
  captureAtomText?:string;
  onCaptureAtomTextChange?(text:string):void;
  onConfirmCapture?():void|Promise<boolean>;
  onConfirmNumbers?(kind:'atoms'|'bond'|'direction',text:string,bondId?:string):Promise<boolean>;
  onCancelCapture?():void;
  onUndo?():void;
  canUndo?:boolean;
}

export function gridPlaneSelectionApply(row:GridPlaneDefinition) {
  if (row.mode === 'bond-axis') return 'bond';
  if (row.mode === 'fit' || row.mode === 'three' || gridAxisPlanes[row.mode] && row.pointMode === 'atom') return 'atoms';
  if ((row.mode==='direction'||row.mode==='manual')&&gridDirectionUsesAtoms(row.directionKind)) return 'direction';
}

export function gridLineSelectionApply(row:GridLineDefinition) {
  if (row.mode === 'bond') return 'bond';
  if (row.mode === 'fit' || row.mode === 'two' || row.mode === 'manual' && row.coordinateMode === 'atom') return 'atoms';
  if (row.mode==='direction'&&gridDirectionUsesAtoms(row.directionKind)) return 'direction';
}

function GeometryDragOptions({snap='off',onSnapChange,onUndo,canUndo}:GeometryControls) {
  return <InputSettingsRow className="grid-sampling-inline-row">
    {onSnapChange && <InputSettingsCheckbox label="拖动磁吸" checked={snap === 'atom'} onChange={next=>onSnapChange(next ? 'atom' : 'off')}/>}
    {onUndo && <InputSettingsAction onClick={onUndo} disabled={!canUndo}>撤销几何修改</InputSettingsAction>}
  </InputSettingsRow>;
}

function BondChoice({bonds=[],bondId,bondAtomText,onCaptureBond,capturingBond,allowCapture,onConfirmNumbers,...controls}:
  GeometryControls & {bondId?:string; allowCapture:boolean}) {
  const text = bondId ? bondAtomText?.(bondId) ?? '' : '';
  const existingBond = (draft:string) => draft===text ? bondId : undefined;
  return <AtomChoice {...controls} label="化学键原子编号" text={text}
    onCapture={draft=>onCaptureBond?.(draft,existingBond(draft))} capturing={!!capturingBond} allowCapture={allowCapture&&bonds.length>0}
    onConfirmNumbers={onConfirmNumbers && ((_kind,draft)=>onConfirmNumbers('bond',draft,existingBond(draft)))}/>;
}

function GridRangePair({label, names, displayLabels = ['下限', '上限'], value, unit, onChange}:{
  label:string; names:readonly [string,string]; displayLabels?:readonly [string,string]; value:GridSamplingRange; unit:string; onChange(value:GridSamplingRange):void;
}) {
  const stamp = value.join('|')+'|'+unit;
  const [draft,setDraft] = useState<{stamp:string;value:GridSamplingRange}>();
  if (draft && draft.stamp!==stamp) setDraft(undefined);
  const pair = draft?.stamp === stamp ? draft.value : value;
  const valid = pair[1] > pair[0] && Number.isFinite(pair[1]-pair[0]);
  const update = (index:0|1,next:number) => {
    const newRange:GridSamplingRange = [...pair];
    newRange[index] = next;
    setDraft({stamp,value:newRange});
    if (newRange[1] > newRange[0] && Number.isFinite(newRange[1]-newRange[0])) onChange(newRange);
  };
  return <div className="grid-range-pair" role="group" aria-label={label}>
    <span className="grid-range-pair-label">{label}</span>
    <InputSettingsRow className="grid-range-pair-inputs">
      <GridNumber label={names[0]} displayLabel={displayLabels[0]} value={pair[0]} unit={unit} invalid={!valid} onChange={next=>update(0,next)}/>
      <GridNumber label={names[1]} displayLabel={displayLabels[1]} value={pair[1]} unit={unit} invalid={!valid} onChange={next=>update(1,next)}/>
    </InputSettingsRow>
    {!valid && <small role="alert" className="grid-feedback" data-error>{displayLabels[1]}须大于{displayLabels[0]}。</small>}
  </div>;
}

export function AtomChoice({label,text,onText,onCapture,capturing,allowCapture,captureAtomText,onCaptureAtomTextChange,onConfirmCapture,onConfirmNumbers,onCancelCapture,confirmDisabled,selectionOwner}:{
  label:string;text:string;onText?(text:string):void;onCapture(text:string):void;capturing:boolean;allowCapture:boolean;confirmDisabled?:boolean;
} & GeometryControls) {
  const [draft,setDraft] = useState<{confirmed:string;text:string;owner?:string}>();
  const [previousCapture,setPreviousCapture] = useState(capturing);
  if (previousCapture !== capturing) {
    setPreviousCapture(capturing);
    if (!capturing) setDraft(undefined);
  }
  const pendingText = draft?.confirmed === text && draft.owner === selectionOwner ? draft.text : text;
  const value = capturing ? captureAtomText ?? pendingText : pendingText;
  const editText = onText ?? (textDraft=>setDraft({confirmed:text,text:textDraft,owner:selectionOwner}));
  const setText = capturing ? onCaptureAtomTextChange ?? editText : editText;
  const confirm = async () => {
    const applied=await (capturing ? onConfirmCapture?.() : onConfirmNumbers?.('atoms',value));
    if (applied) setDraft(previous=>previous===draft ? undefined : previous);
  };
  const disabled = !allowCapture || confirmDisabled || !value.trim() || !(capturing ? onConfirmCapture : onConfirmNumbers);
  return <div className="interactive-selection-field" data-testid="interactive-selection-field" data-picking={capturing}>
    <div className="interactive-selection-row interactive-selection-row-wrap">
      <label className="field">{label}<input aria-label={label} placeholder="1, 2" value={value}
        onChange={event=>setText(event.target.value)} onKeyDown={event=>{
          if(event.key==='Enter'&&!disabled){event.preventDefault();confirm();}
        }}/></label>
      <span className="interactive-selection-buttons"><InteractiveSelectionButtons label={label.replace(/原子编号$/,'')}
        pickDisabled={!allowCapture||capturing} confirmDisabled={disabled} onPick={()=>onCapture(value)} onConfirm={confirm}/></span>
    </div>
    {capturing&&onCancelCapture&&<div className="interactive-selection-actions"><button type="button" onClick={()=>{setDraft(undefined);onCancelCapture();}}>取消本次选择</button></div>}
  </div>;
}

function DirectionAtoms({label,text,onText,allowCapture,onConfirmNumbers,...controls}:{
  label:string;text:string;onText(text:string):void;allowCapture:boolean;
} & GeometryControls) {
  return <AtomChoice {...controls} label={label} text={text} onText={onText}
    onConfirmNumbers={onConfirmNumbers && ((_kind,text)=>onConfirmNumbers('direction',text))}
    onCapture={()=>controls.onCaptureDirection?.()} capturing={!!controls.capturingDirection} allowCapture={allowCapture}/>;
}

interface SamplingDefinitionEditor {
  onApply():void;
  onCapture(text:string):void;
  capturing:boolean;
  allowCapture:boolean;
}

export function GridPlaneEditor({row,displayed,onChange,onApply,onCapture,capturing,allowCapture,layerStep,...controls}:GeometryControls & SamplingDefinitionEditor & {
  row:GridPlaneDefinition; displayed?:GridPlane;
  onChange(patch:Partial<Omit<GridPlaneDefinition,'id'>>):void;
  layerStep?:{previous?:()=>void;next?:()=>void};
}) {
  const plane = displayed ?? row.value;
  const axis = gridAxisPlanes[row.mode]?.axis;
  const pointPlane = row.mode === 'direction' || row.mode === 'manual' || row.mode === 'bond-normal';
  const fitting = row.mode === 'three' || row.mode === 'fit';
  const bondMode = row.mode === 'bond-normal' || row.mode === 'bond-axis';
  const pointMode = row.pointMode ?? (row.mode === 'manual' || row.mode === 'bond-normal' && !row.atoms.trim() ? 'xyz' : 'atom');
  const coordinateUnit = plane.coordinateUnit ?? 'angstrom', unit = unitLabel(coordinateUnit);
  const factor = toAngstromFactor(coordinateUnit);
  const currentDirection = row.directionKind ?? 'vector';
  const principal = isGridPrincipalDirection(currentDirection);
  const normalInput=row.direction??row.value.normal;
  const [draftNormal,setDraftNormal] = useState<{source:Vector3; value:Vector3}>();
  const patchPlane = (patch:Partial<GridPlane>) => onChange({value:{...plane,...patch}});
  let frame:ReturnType<typeof gridPlaneFrame>|undefined;
  try {frame=gridPlaneFrame(plane);} catch { /* The saved inputs remain available for repair. */ }
  const changeMode = (mode:GridPlaneMode) => {
    const old = plane.rotationAxis && mode !== 'bond-axis'
      ? {...plane,center:frame?.center ?? plane.center,normal:frame?.normal ?? plane.normal,uAxis:frame?.u,offset:0,rotationAxis:undefined,angle:undefined}
      : plane;
    const chosen = gridAxisPlanes[mode];
    if (chosen) onChange({mode,value:{...old,normal:chosen.normal,uAxis:chosen.uAxis}});
    else if (mode === 'direction') onChange({mode,pointMode:'atom',...(old === plane ? {} : {value:old})});
    else if (mode === 'bond-normal') onChange({mode,pointMode:'atom',...(old === plane ? {} : {value:old})});
    else onChange({mode,...(old === plane ? {} : {value:old})});
  };
  const modes = row.mode === 'three' || row.mode === 'manual'
    ? [...planeModes,[row.mode,row.mode === 'three' ? '三点拟合平面' : '过点与法向'] as const] : planeModes;
  const directSelection = gridPlaneSelectionApply(row);
  const atomText = (label:string) => <AtomChoice {...controls} label={label} text={row.atoms}
    onText={directSelection ? undefined : atoms=>onChange({atoms,atomSource:undefined})} onCapture={onCapture} capturing={capturing} allowCapture={allowCapture}/>;
  const canApply = !bondMode || !!controls.bonds?.some(bond=>bond.id===row.bondId);
  return <InputSettingsCard title="定义平面" titleRole="subcard" level="subcard" className="grid-sampling-section" stack>
    <InputSettingsRow className="grid-sampling-inline-row">
      <GridChoice label="定面方式" value={row.mode} values={modes} onChange={changeMode}/>
      {axis !== undefined && <GridChoice label="基准位置" value={row.pointMode ?? 'xyz'} values={[[ 'xyz','输入坐标' ],[ 'atom','取自原子' ]]}
        onChange={pointMode=>onChange({pointMode})}/>}
      {axis !== undefined && row.pointMode !== 'atom' && <GridNumber label="基准坐标" value={plane.center[axis]} unit={unit}
        onChange={value=>patchPlane({center:plane.center.map((coord,i)=>i===axis ? value : coord) as Vector3})}/>}
      {pointPlane && !principal && <GridChoice label="经过点" value={pointMode} values={pointModes} onChange={pointMode=>onChange({pointMode})}/>}
      {(row.mode === 'direction' || row.mode === 'manual') && <GridChoice label="法向" value={currentDirection} values={gridDirectionChoices} onChange={directionKind=>{
        const normal=gridDirections[directionKind];
        onChange({directionKind,directionAtoms:'',directionSource:undefined,
          ...(normal?{direction:normal,value:{...plane,normal,uAxis:undefined}}:
          directionKind==='vector'?{direction:normalInput}:{})});
      }}/>}
    </InputSettingsRow>
    {axis !== undefined && row.pointMode === 'atom' && atomText('基准原子编号')}
    {fitting && atomText('拟合原子编号')}
    {pointPlane && !principal && (pointMode === 'atom' ? atomText('经过原子编号') :
      <VectorField label="参考坐标" unit={unit} value={row.anchor ? scaleVector(row.anchor,1/factor) : plane.center}
        onChange={value=>onChange({anchor:scaleVector(value,factor)})}/>)}
    {bondMode && <BondChoice {...controls} allowCapture={allowCapture} bondId={row.bondId}/>}
    {(row.mode === 'direction' || row.mode === 'manual') && <>
      {currentDirection === 'vector' &&
        <VectorField label="法向分量" value={draftNormal?.source === normalInput ? draftNormal.value : normalInput} unit="" onChange={normal=>{
          setDraftNormal({source:normalInput,value:normal});
          if (Math.hypot(...normal)) onChange({direction:normal});
        }}/>}
      {principal && <div className="opus-inline-label-group">
        <span className="grid-note">法平面过质心。</span>
        <OpusInfoBadge label="主轴法平面说明" items={['可选多个原子使用片段，或用一个原子定近简并方向。']} />
      </div>}
      {gridDirectionUsesAtoms(currentDirection) && <DirectionAtoms {...controls} label={principal?'主轴参考原子编号':'法向原子编号'} text={row.directionAtoms ?? ''}
        onText={directionAtoms=>onChange({directionAtoms,directionSource:undefined})} allowCapture={allowCapture}/>}
      <InputSettingsRow className="grid-sampling-inline-row">
        <InputSettingsCheckbox label="反转法向" checked={!!row.directionFlip} onChange={directionFlip=>onChange({directionFlip})}/>
        {principal&&row.directionAtoms&&<InputSettingsAction onClick={()=>onChange({directionAtoms:'',directionSource:undefined})}>使用全分子</InputSettingsAction>}
      </InputSettingsRow>
    </>}
    {pointPlane && <InputSettingsRow className="grid-sampling-inline-row"><InputSettingsAction onClick={onApply} disabled={!canApply}>应用平面定义</InputSettingsAction></InputSettingsRow>}
    {row.mode === 'bond-axis' && plane.rotationAxis ? <InputSettingsRow className="grid-sampling-inline-row">
      <GridNumber label="绕键角度" value={normalizeGridAngle(plane.angle ?? 0)} unit="°" increment={1} onChange={angle=>patchPlane({angle})}/>
      <InputSettingsAction onClick={()=>patchPlane({angle:0})}>角度归零</InputSettingsAction>
    </InputSettingsRow> : row.mode !== 'bond-axis' && <InputSettingsRow className="grid-sampling-inline-row">
      <GridNumber label="法向偏移" value={plane.offset} unit={unit} onChange={offset=>patchPlane({offset})}/>
      <InputSettingsAction onClick={()=>patchPlane({offset:0})}>归零</InputSettingsAction>
    </InputSettingsRow>}
    <GeometryDragOptions {...controls}/>
    {layerStep&&<GridLayerSteps label={plane.rotationAxis ? '绕键' : '沿法向'} {...layerStep}/>}
  </InputSettingsCard>;
}

function GridLayerSteps({label,previous,next}:{label:string;previous?:()=>void;next?:()=>void}) {
  return <InputSettingsRow>
    <InputSettingsAction ariaLabel={label+'上一原子层'} onClick={()=>previous?.()} disabled={!previous}>↓ {label.startsWith('厚度') ? label.slice(2)+' ' : ''}上一层</InputSettingsAction>
    <InputSettingsAction ariaLabel={label+'下一原子层'} onClick={()=>next?.()} disabled={!next}>↑ {label.startsWith('厚度') ? label.slice(2)+' ' : ''}下一层</InputSettingsAction>
  </InputSettingsRow>;
}

export function GridLineEditor({row,displayed,onChange,onApply,onCapture,capturing,allowCapture,planes=[],onSourceChange,...controls}:GeometryControls & SamplingDefinitionEditor & {
  row:GridLineDefinition; displayed?:GridLine;
  planes?:readonly Pick<GridPlaneDefinition,'id'|'name'>[];
  onChange(patch:Partial<Omit<GridLineDefinition,'id'>>):void;
  onSourceChange(planeId?:string,followPlane?:boolean):void;
}) {
  const coordinateUnit = row.coordinateUnit ?? 'angstrom';
  const factor = toAngstromFactor(coordinateUnit), unit = unitLabel(coordinateUnit);
  const line = displayed ?? row.value;
  const pointMode = row.pointMode ?? 'atom';
  const direction = row.direction ?? line[1].map((coordinate,i)=>coordinate-line[0][i]) as Vector3;
  const currentDirection = row.directionKind ?? 'vector';
  const principal = isGridPrincipalDirection(currentDirection);
  const coordinates = row.coordinates ?? row.value;
  const modes = row.mode === 'two' ? [...lineModes,['two','两原子连线'] as const] : lineModes;
  const sourceMissing = !!row.planeId && !planes.some(plane=>plane.id===row.planeId);
  const directSelection = gridLineSelectionApply(row);
  const atomText = (label:string) => <AtomChoice {...controls} label={label} text={row.atoms}
    onText={directSelection ? undefined : atoms=>onChange({atoms,atomSource:undefined})} onCapture={onCapture} capturing={capturing} allowCapture={allowCapture}/>;
  const changeMode = (mode:GridLineMode) => onChange({mode,followPlane:false,
    ...(mode === 'direction' ? {pointMode:'atom' as const} : {}),
    ...(mode === 'manual' ? {coordinateMode:row.coordinateMode ?? 'atom'} : {})});
  return <InputSettingsCard title="定义直线" titleRole="subcard" level="subcard" className="grid-sampling-section" stack>
    <InputSettingsRow className="grid-sampling-inline-row">
      <GridChoice label="定线方式" value={row.mode} values={modes} onChange={changeMode}/>
      {row.mode === 'direction' && !principal && <GridChoice label="参考点" value={pointMode} values={pointModes} onChange={pointMode=>onChange({pointMode})}/>}
      {row.mode === 'direction' && <GridChoice label="方向向量" value={currentDirection} values={gridDirectionChoices} onChange={directionKind=>onChange({
        directionKind,directionAtoms:'',directionSource:undefined,...(gridDirections[directionKind]?{direction:gridDirections[directionKind]}:{}),
      })}/>}
      {row.mode === 'plane-normal' && <GridChoice label="参考平面" value={row.planeId ?? ''} values={[
        ['',planes.length ? '选择来源平面' : '暂无来源平面'],...planes.map(plane=>[plane.id,plane.name] as const),
        ...(sourceMissing ? [[row.planeId!,'原来源平面不可用'] as const] : []),
      ]} onChange={id=>onSourceChange(id || undefined,!!row.followPlane)}/>}
      {row.mode === 'manual' && <GridChoice label="两点来源" value={row.coordinateMode ?? 'xyz'} values={pointModes} onChange={coordinateMode=>onChange({coordinateMode})}/>}
    </InputSettingsRow>
    {(row.mode === 'two' || row.mode === 'fit') && atomText('定线原子编号')}
    {row.mode === 'bond' && <BondChoice {...controls} allowCapture={allowCapture} bondId={row.bondId}/>}
    {row.mode === 'direction' && <>
      {!principal && (pointMode === 'atom' ? atomText('参考原子编号') :
        <VectorField label="参考坐标" value={scaleVector(row.anchor ?? line[0],1/factor)} unit={unit} onChange={anchor=>onChange({anchor:scaleVector(anchor,factor)})}/>)}
      {currentDirection === 'vector' && <VectorField label="方向分量" value={direction} unit="" onChange={direction=>onChange({direction})}/>}
      {principal && <div className="opus-inline-label-group">
        <span className="grid-note">直线过质心。</span>
        <OpusInfoBadge label="主轴直线说明" items={['可选多个原子使用片段，或用一个原子定近简并方向。']} />
      </div>}
      {gridDirectionUsesAtoms(currentDirection) && <DirectionAtoms {...controls} label={principal?'主轴参考原子编号':'方向原子编号'} text={row.directionAtoms ?? ''}
        onText={directionAtoms=>onChange({directionAtoms,directionSource:undefined})} allowCapture={allowCapture}/>}
      <InputSettingsRow className="grid-sampling-inline-row">
        <InputSettingsCheckbox label="反转方向" checked={!!row.directionFlip} onChange={directionFlip=>onChange({directionFlip})}/>
        {principal&&row.directionAtoms&&<InputSettingsAction onClick={()=>onChange({directionAtoms:'',directionSource:undefined})}>使用全分子</InputSettingsAction>}
      </InputSettingsRow>
    </>}
    {row.mode === 'plane-normal' && <>
      <InputSettingsRow className="grid-sampling-inline-row">
        <InputSettingsCheckbox label="随来源平面更新" checked={!!row.followPlane} disabled={sourceMissing || !row.planeId}
          onChange={follow=>onSourceChange(row.planeId,follow)}/>
      </InputSettingsRow>
      {sourceMissing && <small role="status">已保留上次有效直线，可重新选择来源平面。</small>}
    </>}
    {row.mode === 'manual' && (row.coordinateMode === 'atom' ? atomText('两点原子编号') : coordinates.map((point,i)=>
      <VectorField key={i} label={i ? '第二点坐标' : '第一点坐标'} unit={unit} value={scaleVector(point,1/factor)} onChange={next=>{
        const points:GridLine = [...coordinates];
        points[i] = scaleVector(next,factor);
        onChange({coordinates:points});
      }}/>))}
    {(!directSelection || row.mode==='direction') && row.mode !== 'plane-normal' && <InputSettingsRow className="grid-sampling-inline-row"><InputSettingsAction onClick={onApply}>应用直线定义</InputSettingsAction></InputSettingsRow>}
    <GeometryDragOptions {...controls}/>
  </InputSettingsCard>;
}

export function GridSamplingWindow({line,plane,onLineRange,onLineChange,onPlaneChange}:{
  line?:GridLineDefinition;plane?:GridPlane;
  onLineRange(range:GridSamplingRange):void;
  onLineChange(patch:Partial<Omit<GridLineDefinition,'id'>>):void;
  onPlaneChange(value:GridPlane):void;
}) {
  const coordinateUnit = line?.coordinateUnit ?? plane?.coordinateUnit ?? 'angstrom';
  const unit = unitLabel(coordinateUnit);
  const factor = toAngstromFactor(coordinateUnit);
  const plot = plane && gridPlaneRanges(plane);
  return <InputSettingsCard title="绘图设置" titleRole="subcard" level="subcard" className="grid-sampling-section" stack>
    <InputSettingsRow className="grid-sampling-inline-row">
      <GridChoice label="空间单位" value={coordinateUnit} values={lengthUnits}
        onChange={next=>line ? onLineChange({coordinateUnit:next}) : plane && onPlaneChange(convertGridPlaneUnit(plane,next))}/>
      <GridNumber label="采样间距" value={line ? line.pitch/factor : plane?.pitch ?? .1} unit={unit} increment={.02} positive
        onChange={pitch=>line ? onLineChange({pitch:pitch*factor}) : plane && onPlaneChange({...plane,pitch})}/>
    </InputSettingsRow>
    {line && <GridRangePair label="横轴范围" names={['横轴起始','横轴终止']} displayLabels={['起始','终止']} unit={unit}
      value={gridLineRange(line).map(value=>value/factor) as GridSamplingRange}
      onChange={range=>onLineRange(range.map(value=>value*factor) as GridSamplingRange)}/>}
    {plane && plot && <>
      <GridRangePair label="X 轴范围" names={['X 轴下限','X 轴上限']} value={[...plot.x]} unit={unit}
        onChange={xRange=>onPlaneChange({...plane,xRange,width:xRange[1]-xRange[0]})}/>
      <GridRangePair label="Y 轴范围" names={['Y 轴下限','Y 轴上限']} value={[...plot.y]} unit={unit}
        onChange={yRange=>onPlaneChange({...plane,yRange,height:yRange[1]-yRange[0]})}/>
    </>}
  </InputSettingsCard>;
}

export function GridOperationEditor({card, entries, patch, onRegister, wrapControl}: {
  card: GridWorkbenchCard; entries: readonly ProjectCubeFieldEntry[];
  patch(value: GridWorkbenchCardPatch): void; onRegister(): void; wrapControl?: ReactNode;
}) {
  const input = useRef<HTMLInputElement>(null);
  function insert(token: string) {
    const control = input.current, from = control?.selectionStart ?? card.formula.length, to = control?.selectionEnd ?? from;
    patch({ formula: card.formula.slice(0, from) + token + card.formula.slice(to) });
    requestAnimationFrame(() => { control?.focus(); control?.setSelectionRange(from + token.length, from + token.length); });
  }
  const sources=[...new Set([card.referenceGridId,...Object.values(card.formulaFields)].filter(Boolean))];
  const contexts=sources.map(id=>entries.find(entry=>entry.id===id)?.context);
  const [first]=contexts;
  const sharedFrame=Boolean(first&&contexts.length>1&&contexts.every(context=>context
    &&context.sourceId===first.sourceId&&context.sourceRevision===first.sourceRevision
    &&context.jobIndex===first.jobIndex&&context.sourceFrameIndex===first.sourceFrameIndex));
  return <InputSettingsStack className="grid-operation-form">
    <GridText label="结果名称" value={card.resultName} onChange={resultName=>patch({resultName})} placeholder={gridArithmeticName({formula:card.formula,resultName:''})}/>
    <InputSettingsField label="公式" controlWidth="full">
      <input className="grid-equation" ref={input} aria-label="CUB 运算公式" value={card.formula}
        onChange={event=>patch({formula:event.target.value})} placeholder="CUB1 - CUB2 - CUB3"/>
    </InputSettingsField>
    {!!entries.length&&<div className="grid-formula-buttons" role="group" aria-label="引用材料">
      {entries.map(row=><InputSettingsAction ariaLabel={'公式插入 '+row.alias+' '+row.name}
        key={row.id} onClick={()=>insert(row.alias)}>{row.alias}</InputSettingsAction>)}
    </div>}
    <div className="grid-formula-buttons grid-formula-operators" role="group" aria-label="运算符">
      {([['+', ' + '], ['−',' - '], ['×',' * '], ['÷',' / '], ['(','('], [')',')']] as const).map(([label,token])=>
        <InputSettingsAction key={label} onClick={()=>insert(token)}>{label}</InputSettingsAction>)}
    </div>
    <div className="grid-operation-output" role="group" aria-label="格点输出">
      <InputSettingsRow className="grid-sampling-inline-row">
        <GridChoice label="输出格点" value={card.referenceGridId??''}
          values={[['','输入场并集'],...entries.map(row=>[row.id,row.alias+' · '+row.name] as const)]}
          onChange={id=>patch({referenceGridId:id||undefined})}/>
        {!card.referenceGridId&&<GridChoice label="分辨率" value={card.resolution} values={[[ 'fine','取细' ],[ 'coarse','取粗' ]]}
          onChange={resolution=>patch({resolution})}/>}
        <OpusInfoBadge label="域外取值说明" items={['各输入场的几何范围外按 0 计算。']} />
      </InputSettingsRow>
    </div>
    <InputSettingsSection title="坐标与周期" className="grid-operation-coordinates" level="inline" collapsible stack>
      {sharedFrame&&<p className="grid-note">已选场来自同一来源帧。</p>}
      {(!sharedFrame||card.sameFrame)&&<InputSettingsCheckbox label="按已对齐的当前坐标运算" checked={card.sameFrame}
        onChange={sameFrame=>patch({sameFrame})}/>}
      {wrapControl}
      <InputSettingsRow>
        <InputSettingsAction disabled={entries.length<2} onClick={onRegister}>对齐 CUB 坐标</InputSettingsAction>
        {Object.keys(card.registrations).length>0&&<InputSettingsAction onClick={()=>patch({registrations:{}})}>清除对齐</InputSettingsAction>}
      </InputSettingsRow>
    </InputSettingsSection>
  </InputSettingsStack>;
}

export function GridSampleOptions({ card, patch, wrapControl, planeUnit='angstrom', projectedThickness, averageLayer, thicknessLayerSteps }: {
  card: GridWorkbenchCard; patch(value: GridWorkbenchCardPatch): void; wrapControl: ReactNode;
  planeUnit?:SurfaceLengthUnit; projectedThickness?:GridSamplingRange;
  averageLayer?:{index:number;count:number;span:number;value?:number|null;unit?:string|null};
  thicknessLayerSteps?:readonly [{previous?:()=>void;next?:()=>void},{previous?:()=>void;next?:()=>void}];
}) {
  const depthFactor = toAngstromFactor(planeUnit);
  return <InputSettingsStack>
    {card.kind === 'average' && <>
      <InputSettingsRow className="grid-sampling-inline-row">
        <GridChoice label="晶胞方向" value={card.axis} values={[[0,'a · b–c 面'],[1,'b · a–c 面'],[2,'c · a–b 面']]} onChange={axis => patch({ axis })}/>
        <GridChoice label="横坐标" value={card.coordinate} values={[[ 'distance', '垂直层距' ], [ 'fraction', '分数坐标' ]]}
          onChange={coordinate => patch({ coordinate })}/>
      </InputSettingsRow>
      <InputSettingsRow className="grid-sampling-inline-row">
        <GridChoice label="空间单位" value={card.averageUnit ?? 'angstrom'} values={lengthUnits} onChange={averageUnit=>patch({averageUnit})}/>
        {averageLayer ? <GridNumber label="显示层" value={averageLayer.index+1} unit="" increment={1} min={1} max={averageLayer.count}
          onChange={layer=>patch({fraction:(Math.round(layer)-1)/(averageLayer.span || 1)})}/>
          : <GridNumber label="显示层" value={card.fraction} unit="" increment={.05} min={0} max={1} onChange={fraction=>patch({fraction})}/>}
      </InputSettingsRow>
    </>}
    {card.kind === 'average' && averageLayer && <InputSettingsRow className="grid-sampling-inline-row">
      <InputSettingsField label="当前取样层"><output>{averageLayer.index+1} / {averageLayer.count}</output></InputSettingsField>
      {averageLayer.value !== undefined && <InputSettingsField label={card.measure==='mean' ? '平面平均' : '平面积分'}><output>
        {averageLayer.value === null ? '缺失' : Number(averageLayer.value.toPrecision(6)).toString()}
        {averageLayer.value !== null && averageLayer.unit ? ' '+averageLayer.unit : ''}
      </output></InputSettingsField>}
    </InputSettingsRow>}
    {card.kind === 'projection' && <GridRangePair label="法向范围" names={['厚度下界','厚度上界']} displayLabels={['下界','上界']} unit={unitLabel(planeUnit)}
      value={(projectedThickness ?? card.thickness).map(value=>value/depthFactor) as GridSamplingRange}
      onChange={range=>patch({thickness:range.map(value=>value*depthFactor) as GridSamplingRange})}/>}
    {thicknessLayerSteps&&<div className="grid-layer-boundary-steps">
      <GridLayerSteps label="厚度下界" {...thicknessLayerSteps[0]}/>
      <GridLayerSteps label="厚度上界" {...thicknessLayerSteps[1]}/>
    </div>}
    {(card.kind === 'projection' || card.kind === 'average') && <InputSettingsRow className="grid-sampling-inline-row">
      <GridChoice label="统计方式" value={card.measure} values={[[ 'mean', '平均' ], [ 'integral', '积分' ]]}
        onChange={measure => patch({ measure })}/>
      {card.kind === 'projection' && card.measure === 'mean' && <GridChoice label="平均范围" value={card.outside}
        values={[[ 'zero', '含域外零值' ], [ 'valid', '仅有效厚度' ]]} onChange={outside => patch({ outside })}/>}
    </InputSettingsRow>}
    {wrapControl}
  </InputSettingsStack>;
}
const defaultViewRange:readonly [number,number] = [-1,1];

export function resolveGridSurfacePresetContext(
  card: Pick<GridWorkbenchCard, 'kind' | 'mode'>,
  field?: Pick<ProjectCubeFieldEntry, 'function' | 'functionLabel'>,
  mapping?: Pick<ProjectCubeFieldEntry, 'function' | 'functionLabel'>,
): {
  families: readonly ('esp' | 'orbital' | 'dual' | 'iri' | 'igmh' | 'density' | 'hirshfeld')[];
  vestaIds: readonly VestaSurfacePresetId[];
} {
  const fieldHint = `${field?.function ?? ''} ${field?.functionLabel ?? ''}`.toLowerCase();
  const mappingHint = `${mapping?.function ?? ''} ${mapping?.functionLabel ?? ''}`.toLowerCase();
  if (card.kind === 'mapped') {
    if (/(esp|electrostatic|静电势|alie|电离能|local ionization)/i.test(mappingHint)) {
      return { families: ['esp'], vestaIds: ['vesta:esp'] };
    }
    if (/(igmh|igm|migm)/i.test(fieldHint) || /(igmh|igm|migm)/i.test(mappingHint)) {
      return { families: ['igmh'], vestaIds: ['vesta:igmh'] };
    }
    if (/(iri|rdg|sign\(|λ2|弱相互)/i.test(fieldHint) || /(iri|rdg|sign\(|λ2|弱相互)/i.test(mappingHint)) {
      return { families: ['iri'], vestaIds: ['vesta:iri'] };
    }
    if (/(hirshfeld|dnorm|d_norm)/i.test(fieldHint) || /(hirshfeld|dnorm|d_norm)/i.test(mappingHint)) {
      return { families: ['hirshfeld'], vestaIds: ['vesta:hirshfeld'] };
    }
    return { families: ['esp', 'iri', 'hirshfeld'], vestaIds: ['vesta:esp'] };
  }
  const isDualPhase = card.mode === 'both' || /(orbital|homo|lumo|nto|wavefunction|spin|diff|hole|electron[- ]?hole|轨道|波函数|自旋|差值|空穴)/i.test(fieldHint);
  if (isDualPhase) {
    return { families: ['orbital'], vestaIds: [] };
  }
  return { families: ['density'], vestaIds: ['vesta:density'] };
}

function displayScalarUnit(unit?:string|null) {
  return unit && !/^(?:1|dimensionless|unitless|无量纲)$/i.test(unit.trim()) ? unit : '';
}

function GridViewColorField({label,value,onChange}: {label:string;value:string;onChange(value:string):void}) {
  return <InputSettingsField label={label} className="grid-view-color-field">
    <span className="grid-view-color-control">
      <span className="model-compact-legend-swatch grid-view-color-chip" style={{backgroundColor:value}} aria-hidden="true"/>
      <span className="grid-view-color-value" aria-hidden="true">{value.toUpperCase()}</span>
      <input className="grid-view-color-picker" aria-label={label} type="color" value={value}
        title={label + ' ' + value} onChange={event=>onChange(event.currentTarget.value)}/>
    </span>
  </InputSettingsField>;
}

function GridSurfaceNumber({ label, value, unit, opacity = false, stableDragRange = false, onChange }: {
  label: string; value: number; unit?: string; opacity?: boolean; stableDragRange?: boolean; onChange(value: number): void;
}) {
  const [draft, setDraft] = useState<{ value: number; base: number }>();
  const [dragRange, setDragRange] = useState<ReturnType<typeof matchingSliderRange>>();
  const current = draft && draft.base === value ? draft.value : value;
  const valid = (number: number) => Number.isFinite(number) && (opacity ? number >= 0 && number <= 1 : number > 0);
  const change = (number: number) => {
    setDraft({ value:number, base:value });
    if (valid(number)) onChange(number);
  };
  const step = opacity ? .01 : .001;
  const range = matchingSliderRange(value,opacity ? 0 : .001,opacity ? 1 : .2,step);
  const endDrag = () => setDragRange(undefined);
  return <InputSettingsField label={label} unit={unit || undefined} className="grid-view-number">
    <EsRangeSlider aria-label={label+'滑杆'} {...(dragRange ?? range)} value={value}
      onPointerDown={event=>{if(stableDragRange && event.button===0)setDragRange(range);}}
      onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={endDrag} onBlur={endDrag}
      onChange={event=>change(event.currentTarget.valueAsNumber)}/>
    <InputSettingsNumericControl ariaLabel={label} value={current} min={0} max={opacity ? 1 : undefined} step={step}
      invalid={!valid(current)} onValue={change}/>
  </InputSettingsField>;
}

export function GridViewOptions({card, entries, field, mapping, mappingAutoRange, colorbar, coordinateIssue, patch, onRegister, onFocusField, focusOnFieldChange=true, wrapControl}: {
  card: GridWorkbenchCard; entries?:readonly ProjectCubeFieldEntry[];
  field?: ProjectCubeFieldEntry; mapping?: ProjectCubeFieldEntry; mappingAutoRange?:readonly [number,number];
  colorbar?: AnalysisColorbar;
  coordinateIssue?: string;
  patch(value: GridWorkbenchCardPatch): void; onRegister(): void; onFocusField?(id:string):void; focusOnFieldChange?:boolean; wrapControl?: ReactNode;
}) {
  const mapped = card.kind === 'mapped';
  const [details, setDetails] = useProjectState('grid.view.advanced',false,card.id);
  const [rangeDraft, setRangeDraft] = useProjectState<readonly [number,number] | undefined>('grid.view.fixedRangeDraft',undefined,card.id);
  const [vestaChoice, setVestaChoice] = useState<{ cardId: string; id: VestaSurfacePresetId | 'custom' }>();
  const visibleRange = card.mappingRange ?? mappingAutoRange;
  let automaticRange = mappingAutoRange;
  if (automaticRange && automaticRange[0] === automaticRange[1]) {
    const value = automaticRange[0], pad = Math.abs(value)*.05 || 1;
    const low = value-pad, high = value+pad;
    automaticRange = [Number.isFinite(low) ? low : value, Number.isFinite(high) ? high : value];
  }
  const range = card.mappingRange ?? rangeDraft ?? automaticRange ?? defaultViewRange;
  const mappingColors = gridMappedColors(card);
  const presetContext = resolveGridSurfacePresetContext(card, field, mapping);
  const activeVestaIds = presetContext.vestaIds;
  const activeVestaChoice = vestaChoice?.cardId === card.id ? vestaChoice.id : undefined;
  const selectedMappedVesta = mapped && card.appearancePreset === 'custom' && activeVestaChoice !== 'custom'
    ? (activeVestaChoice && activeVestaIds.includes(activeVestaChoice)
      ? matchVestaPresetId([activeVestaChoice], mappingColors, card.finish, card.opacity, 'mapped')
      : undefined) ?? matchVestaPresetId(activeVestaIds, mappingColors, card.finish, card.opacity, 'mapped')
    : undefined;
  const singleVestaColors = card.mode === 'negative' ? [card.negativeColor]
    : card.mode === 'positive' ? [card.color]
    : card.color.toLowerCase() === card.negativeColor.toLowerCase() ? [card.color] : undefined;
  const selectedSingleVesta = !mapped && card.appearancePreset === 'custom' && activeVestaChoice !== 'custom'
    ? matchVestaPresetId(activeVestaIds, singleVestaColors, card.finish, card.opacity, 'solid')
    : undefined;
  const applyMappedVesta = (id: string) => {
    const preset = vestaSurfacePreset(id);
    if (!preset) return;
    setVestaChoice({ cardId: card.id, id: preset.id });
    patch({
      appearancePreset: 'custom',
      mappingColors: [...preset.colors],
      reverse: false,
      finish: { ...preset.finish },
      opacity: preset.opacity,
    });
  };
  const applySingleVesta = (id: string) => {
    const preset = vestaSurfacePreset(id);
    if (!preset) return;
    setVestaChoice({ cardId: card.id, id: preset.id });
    patch({
      appearancePreset: 'custom',
      color: preset.colors[0],
      negativeColor: preset.colors[0],
      finish: { ...preset.finish },
      opacity: preset.opacity,
    });
  };
  const separation = mapped && field && mapping && !card.wrapped ? gridRangeSeparation(field,mapping,card.registrations) : null;
  const palettePreview = visibleRange ? analysisColorbarGradient({
    min:visibleRange[0],max:visibleRange[1],palette:'blue-red',label:'',decimals:3,colors:mappingColors,
    reverse:card.reverse,zeroCentered:card.zeroCentered,
  }) : analysisGradient('blue-red',card.reverse,mappingColors);
  const setFixedRange = (checked:boolean) => {
    if (checked) patch({mappingRange:[range[0],range[1]]});
    else {
      if (card.mappingRange) setRangeDraft(card.mappingRange);
      patch({mappingRange:undefined});
    }
  };
  return <div className="grid-view-options">
    {entries && <div className="grid-view-fields" role="group" aria-label="场来源">
      <GridFieldChoice label={mapped ? '形状场' : '数据场'} value={card.fieldId} entries={entries} onChange={fieldId=>{
        patch({fieldId});
        if (fieldId && focusOnFieldChange) onFocusField?.(fieldId);
      }}/>
      {mapped && <GridFieldChoice label="取色场" value={card.mappingId} entries={entries} onChange={mappingId=>patch({mappingId})}/>}
      {separation && <div className="grid-view-separation">
        <span>范围无重叠 · 按 0 着色 · 中心相距 {separation.centerDistanceAngstrom.toFixed(2)} Å</span>
        {onFocusField && mapping && <InputSettingsAction onClick={()=>onFocusField(mapping.id)}>定位取色场</InputSettingsAction>}
      </div>}
    </div>}
    <div className="grid-view-pair-cards">
    <InputSettingsSection title="等值面参数" level="subcard" titleRole="subcard" stack>
      <InputSettingsRow className="grid-sampling-inline-row">
        <GridChoice label="等值面分支" value={card.mode}
          values={[[ 'positive','正值' ], [ 'negative','负值' ], [ 'both','正负' ]]} onChange={mode=>patch({mode})}/>
      </InputSettingsRow>
      <GridSurfaceNumber label="等值" value={card.isovalue} unit={displayScalarUnit(field?.valueUnit)} stableDragRange={mapped}
        onChange={isovalue=>patch({isovalue})}/>
      <GridSurfaceNumber label="不透明度" value={card.opacity} opacity onChange={opacity=>patch({opacity})}/>
    </InputSettingsSection>
    {mapped && <InputSettingsSection title="表面外观" level="subcard" titleRole="subcard" stack>
      <SurfaceAppearanceControls label="表面外观" value={card.appearancePreset ?? defaultGridMappingAppearance.id}
        presets={presetContext.families}
        onChange={appearancePreset=>{
          setVestaChoice(appearancePreset === 'custom' ? { cardId: card.id, id: 'custom' } : undefined);
          patch({appearancePreset});
        }}
        namedPresets={vestaPresetCardsFor(activeVestaIds)}
        selectedNamedPreset={selectedMappedVesta}
        onNamedPreset={applyMappedVesta}>
        <MeshFinishControls value={card.finish ?? defaultGridMappingAppearance.finish}
          onChange={finish=>patch({finish})} labelPrefix="表面"/>
      </SurfaceAppearanceControls>
    </InputSettingsSection>}
    {!mapped && <InputSettingsSection title="表面外观" level="subcard" titleRole="subcard" stack>
      <SurfaceAppearanceControls label="外观预设" value={card.appearancePreset} presets={presetContext.families}
        onChange={appearancePreset=>{
          setVestaChoice(appearancePreset === 'custom' ? { cardId: card.id, id: 'custom' } : undefined);
          patch({appearancePreset});
        }}
        namedPresets={vestaPresetCardsFor(activeVestaIds)}
        selectedNamedPreset={selectedSingleVesta}
        onNamedPreset={applySingleVesta}>
        <MeshFinishControls value={card.finish} onChange={finish=>patch({finish})} labelPrefix="等值面"/>
      </SurfaceAppearanceControls>
      <InputSettingsRow className="grid-view-surface-colors">
        {card.mode !== 'negative' && <GridViewColorField label="正值颜色" value={card.color} onChange={color=>patch({color})}/>}
        {card.mode !== 'positive' && <GridViewColorField label="负值颜色" value={card.negativeColor} onChange={negativeColor=>patch({negativeColor})}/>}
      </InputSettingsRow>
    </InputSettingsSection>}
    </div>
    {mapped && mapping && <InputSettingsSection title="色尺" level="subcard" titleRole="subcard" stack>
        <div className="grid-view-palette">
          <span>{visibleRange ? formatNumericInputDefault(Number(visibleRange[0].toPrecision(5))) : '低值'}</span>
          <i className="grid-view-palette-strip" style={{background:palettePreview}} aria-hidden="true"/>
          <span>{visibleRange ? formatNumericInputDefault(Number(visibleRange[1].toPrecision(5))) : '高值'}</span>
        </div>
        <InputSettingsRow className="grid-view-palette-options">
          <InputSettingsCheckbox label="反转色尺" checked={card.reverse} onChange={reverse=>patch({reverse})}/>
          <InputSettingsCheckbox label="零点居中" checked={card.zeroCentered} onChange={zeroCentered=>patch({zeroCentered})}/>
          <InputSettingsCheckbox label="固定色尺范围" checked={!!card.mappingRange} onChange={setFixedRange}/>
          {(card.mappingRange || rangeDraft) && <InputSettingsAction onClick={()=>{
            setRangeDraft(undefined); patch({mappingRange:undefined});
          }}>自适应范围</InputSettingsAction>}
        </InputSettingsRow>
        {card.mappingRange && <InputSettingsRow className="grid-sampling-inline-row">
            <GridNumber label="色尺下限" value={range[0]} unit={displayScalarUnit(mapping?.valueUnit)} onChange={value=>{
              if (value < range[1]) patch({mappingRange:[value,range[1]]});
            }}/>
            <GridNumber label="色尺上限" value={range[1]} unit={displayScalarUnit(mapping?.valueUnit)} onChange={value=>{
              if (value > range[0]) patch({mappingRange:[range[0],value]});
            }}/>
        </InputSettingsRow>}
        <InputSettingsSection title="色尺外观" sectionKey="grid-mapped-colorbar" level="subcard" collapsible>
          <AnalysisColorbarLayoutControls layout={card.colorbarLayout} onChange={colorbarLayout=>patch({colorbarLayout})}
            colorbar={colorbar} palette={{ colors:mappingColors, reverse:card.reverse, zeroCentered:card.zeroCentered,
              labelPrefix:'表面', onChange:mappingColors=>patch({mappingColors}) }}/>
        </InputSettingsSection>
    </InputSettingsSection>}
    {mapped && field && mapping && <InputSettingsSection title="CUB 坐标与取样" level="subcard" titleRole="subcard" stack
      disclosure={coordinateIssue ? undefined : {collapsed:!details,onChange:collapsed=>setDetails(!collapsed)}}>
      {coordinateIssue && <p className="grid-note" role="status">{coordinateIssue}可对齐坐标，或确认两场按当前放置取样。</p>}
      <InputSettingsRow>
        <InputSettingsAction onClick={onRegister}>对齐 CUB 坐标</InputSettingsAction>
        {(card.registrations[field.id] || card.registrations[mapping.id]) &&
          <InputSettingsAction onClick={()=>patch({registrations:{}})}>清除配准</InputSettingsAction>}
        {coordinateIssue && <InputSettingsCheckbox label="按当前坐标取色" checked={card.sameFrame}
          onChange={sameFrame=>patch({sameFrame})}/>}
        {wrapControl}
      </InputSettingsRow>
    </InputSettingsSection>}
  </div>;
}
