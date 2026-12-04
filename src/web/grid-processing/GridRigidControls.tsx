import { useState } from 'react';
import type { Vector3 } from '../../core/types';
import type { ProjectCubeFieldEntry } from '../../projects/cube-field-registry';
import { identityCubeRigidPose, type CubeRigidPose } from '../../results/grid-processing/grid-rigid';
import type { SurfaceScalarField } from '../../results/surface-contracts';
import { DismissibleNotice } from '../DismissibleNotice';
import InteractiveSelectionField from '../InteractiveSelectionField';
import { assertAnalysisSelectionPort } from '../analysis-selection-intent';
import { InputSettingsField, InputSettingsNumericControl, InputSettingsRow, InputSettingsStack } from '../InputSettingsFields';
import { InputSettingsAction, InputSettingsSection } from '../InputSettingsLayout';
import OpusInfoBadge from '../OpusInfoBadge';
import { formatGeometryDisplay } from '../geometry-number-format';
import SpatialDirectionPicker from '../geometry/SpatialDirectionPicker';
import { GridChoice, GridFieldChoice } from './GridWorkbenchControls';
import { orderedGridRigidIndices, type GridRigidSettings, type GridRigidTransform } from './grid-rigid-settings';
import type { GridRigidAtomSource } from './useGridRigidSelection';
import './grid-rigid.css';

export { useGridRigidSelection } from './useGridRigidSelection';

export interface GridRigidControlsProps {
  cardId: string;
  entries: readonly ProjectCubeFieldEntry[];
  fieldId?: string;
  mappingId?: string;
  resultName: string;
  settings: GridRigidSettings;
  moving?: SurfaceScalarField;
  reference?: SurfaceScalarField;
  movingAtoms?: GridRigidAtomSource;
  referenceAtoms?: GridRigidAtomSource;
  disabled?: boolean;
  onSourcesChange(fieldId?:string,mappingId?:string): void;
  onSettingsChange(settings:GridRigidSettings): void;
  onTransform(transform:GridRigidTransform): Promise<void>;
  onNameChange(name:string): void;
  onFit(): void;
  onGenerate(): void;
}

const xyz=['X','Y','Z'] as const;
const zero:Vector3=[0,0,0];
const zAxis:Vector3=[0,0,1];
const measure=(value:number)=>formatGeometryDisplay(value, { decimals: 5, zeroEpsilon: 1e-5 });

function RigidPairSelection({side,source,indices,disabled,onConfirm}: {
  side:'moving'|'reference'; source:GridRigidAtomSource; indices:readonly number[]; disabled?:boolean;
  onConfirm(indices:number[]):void;
}) {
  const {structure,port}=source;
  const ordinals=structure.atoms.map((atom,index)=>[atom.id,atom.sourceIndex??index+1] as const);
  const byId=new Map(ordinals), byOrdinal=new Map(ordinals.map(([id,number])=>[number,id]));
  const label=side==='moving'?'待移动 CUB 原子':'参考 CUB 原子';
  return <section className="grid-rigid-correspondence">
    <span>{label}</span>
    <InteractiveSelectionField key={port.contextKey} structure={structure} label={label} rowId={'rigid-'+side}
      kind="atoms" liveNumberDraft
      atomIds={indices.flatMap(number=>byOrdinal.get(number)??[])} disabled={disabled}
      captureOwner={port.owner} contextKey={port.contextKey} analysisPurpose="advanced-coordinate"
      onRequestAnalysisSelection={port.requestSelection}
      onConfirm={(ids,assertCurrent)=>{
        assertAnalysisSelectionPort(port);assertCurrent();
        const selected=ids.map(id=>byId.get(id));
        if (ids.length<3 || selected.some(number=>number===undefined) || new Set(selected).size!==ids.length) {
          throw Error('请选择至少三个不同的有效原子。');
        }
        onConfirm(orderedGridRigidIndices(selected as number[]));
      }}/>
  </section>;
}

function VectorInputs({name,rowLabel,unit,value,step=0.1,disabled,onChange}: {
  name:string;rowLabel?:string;unit?:string;value:Vector3;step?:number;disabled?:boolean;onChange(value:Vector3):void;
}) {
  return <InputSettingsRow className="grid-rigid-vector">
    {rowLabel&&<span>{rowLabel}</span>}
    {xyz.map((label,index)=><InputSettingsField key={label} label={label} unit={unit} controlWidth="number">
      <InputSettingsNumericControl ariaLabel={name+' '+label} value={value[index]} step={step} disabled={disabled}
        formatDisplay={v => formatGeometryDisplay(v, { decimals: 4, zeroEpsilon: 1e-5 })}
        onValue={number=>{const next:Vector3=[...value];next[index]=number;onChange(next);}}/>
    </InputSettingsField>)}
  </InputSettingsRow>;
}

export function GridRigidControls(props:GridRigidControlsProps) {
  const {cardId,entries,fieldId,mappingId,resultName,settings,moving,reference,movingAtoms,referenceAtoms,disabled,
    onSourcesChange,onSettingsChange,onTransform,onNameChange,onFit,onGenerate}=props;
  const [delta,setDelta]=useState<Vector3>(zero);
  const [rotationMode,setRotationMode]=useState<'axis-angle'|'matrix'>('axis-angle');
  const [axis,setAxis]=useState<Vector3>(zAxis);
  const [degrees,setDegrees]=useState(0);
  const [matrix,setMatrix]=useState<CubeRigidPose['rotation']>(()=>identityCubeRigidPose().rotation);
  const [applying,setApplying]=useState(false);
  const [error,setError]=useState('');
  const {fit}=settings;
  const sourceIndices=settings.sourceIndices??[], targetIndices=settings.targetIndices??[];
  const pairCount=Math.min(sourceIndices.length,targetIndices.length);
  const displayedSource=fit ? sourceIndices : orderedGridRigidIndices(sourceIndices);
  const displayedTarget=fit ? targetIndices : orderedGridRigidIndices(targetIndices);
  const legacyFit=!!fit && (sourceIndices.some((value,index)=>index>0&&sourceIndices[index-1]>value) ||
    targetIndices.some((value,index)=>index>0&&targetIndices[index-1]>value));
  const canRotate=rotationMode==='matrix' ? matrix.every(row=>row.every(Number.isFinite)) :
    Number.isFinite(degrees)&&degrees!==0&&axis.every(Number.isFinite)&&axis.some(Boolean);
  async function apply(transform:GridRigidTransform) {
    setApplying(true);
    setError('');
    try {
      await onTransform(transform);
      if (transform.kind==='translate') setDelta(zero);
      else if (transform.kind==='axis-angle') setDegrees(0);
      else setMatrix(identityCubeRigidPose().rotation);
    } catch(cause) {
      setError(cause instanceof Error?cause.message:String(cause));
    } finally {
      setApplying(false);
    }
  }
  function reset() {
    onSettingsChange({...settings,fit:undefined,pose:identityCubeRigidPose()});
    setDelta(zero);setAxis(zAxis);setDegrees(0);setMatrix(identityCubeRigidPose().rotation);setError('');
  }

  return <fieldset className="grid-rigid-controls" disabled={disabled||applying} data-testid="grid-rigid-controls">
    <InputSettingsStack>
      <InputSettingsRow className="grid-sampling-inline-row">
        <GridFieldChoice label="待移动 CUB" value={fieldId} entries={entries.filter(row=>row.id!==mappingId)}
          onChange={id=>onSourcesChange(id,mappingId)}/>
        <GridFieldChoice label="参考 CUB" value={mappingId} entries={entries.filter(row=>row.id!==fieldId)}
          onChange={id=>onSourcesChange(fieldId,id)}/>
      </InputSettingsRow>
      <InputSettingsSection title="平移" level="subcard" collapsible sectionKey={cardId+':rigid-translation'} stack>
        <VectorInputs name="平移增量" unit="Å" value={delta} disabled={!moving} onChange={setDelta}/>
        <InputSettingsRow>
          <InputSettingsAction disabled={!moving||!delta.every(Number.isFinite)||!delta.some(Boolean)}
            onClick={()=>void apply({kind:'translate',deltaAngstrom:delta})}>应用平移</InputSettingsAction>
        </InputSettingsRow>
      </InputSettingsSection>
      <InputSettingsSection title="旋转" level="subcard" collapsible sectionKey={cardId+':rigid-rotation'} stack>
        <InputSettingsRow>
          <GridChoice<'axis-angle'|'matrix'> label="旋转方式" value={rotationMode} values={[
            ['axis-angle','旋转轴和角度'],['matrix','3×3 旋转矩阵'],
          ] as const} onChange={setRotationMode}/>
        </InputSettingsRow>
        {rotationMode==='matrix' ? matrix.map((row,index)=>
          <div key={index} className="grid-rigid-matrix-row">
            <span>第 {index+1} 行</span>
            {xyz.map((label,column)=><InputSettingsField key={label} label={null} controlWidth="full">
              <InputSettingsNumericControl ariaLabel={`旋转矩阵第 ${index+1} 行 ${label}`} value={row[column]} step={0.01} disabled={!moving}
                formatDisplay={v => formatGeometryDisplay(v, { decimals: 4, zeroEpsilon: 1e-5 })}
                onValue={value=>setMatrix(previous=>{
                  const next:CubeRigidPose['rotation']=[...previous];
                  const updated:Vector3=[...previous[index]];
                  updated[column]=value;next[index]=updated;
                  return next;
                })}/>
            </InputSettingsField>)}
          </div>) : <>
          <SpatialDirectionPicker
            label="快捷轴向"
            structure={movingAtoms?.structure}
            value={axis}
            disabled={!moving}
            onChange={setAxis}
          />
          <VectorInputs name="旋转轴" rowLabel="轴向量" value={axis} disabled={!moving} onChange={setAxis}/>
          <InputSettingsRow>
            <InputSettingsField label="旋转角度" unit="°" controlWidth="number">
              <InputSettingsNumericControl ariaLabel="旋转角度" value={degrees} step={5} disabled={!moving} onValue={setDegrees}/>
            </InputSettingsField>
          </InputSettingsRow>
        </>}
        <InputSettingsRow>
          <InputSettingsAction disabled={!moving||!canRotate} onClick={()=>void apply(rotationMode==='matrix' ?
            {kind:'matrix',matrix} : {kind:'axis-angle',axis,degrees})}>应用旋转</InputSettingsAction>
          {moving&&<OpusInfoBadge label="旋转中心说明" items={[moving.atoms.some(atom=>atom.atomicNumber>0) ?
            '绕待移动 CUB 的原子几何中心旋转。' : '绕待移动 CUB 的格点盒中心旋转。']} />}
        </InputSettingsRow>
      </InputSettingsSection>
      <InputSettingsSection title="按原子叠合" level="subcard" collapsible sectionKey={cardId+':rigid-fit'} stack>
        {movingAtoms&&<RigidPairSelection side="moving" source={movingAtoms} indices={sourceIndices} disabled={disabled}
          onConfirm={indices=>onSettingsChange({...settings,sourceIndices:indices,targetIndices:orderedGridRigidIndices(targetIndices),fit:undefined})}/>}
        {referenceAtoms&&<RigidPairSelection side="reference" source={referenceAtoms} indices={targetIndices} disabled={disabled}
          onConfirm={indices=>onSettingsChange({...settings,sourceIndices:orderedGridRigidIndices(sourceIndices),targetIndices:indices,fit:undefined})}/>}
        {(!movingAtoms||!referenceAtoms)&&<p className="grid-note">选择含有原子坐标的 CUB 以指定对应原子。</p>}
        {sourceIndices.length===targetIndices.length&&pairCount>0&&<p className="grid-note" data-testid="grid-rigid-pairs">
          {Array.from({length:pairCount},(_,index)=>displayedSource[index]+' → '+displayedTarget[index]).join('，')}
        </p>}
        {pairCount>0&&sourceIndices.length!==targetIndices.length&&<p className="grid-note">两侧请选择相同数量的原子。</p>}
        {legacyFit&&<p className="grid-note">上次叠合的配对如上。再次叠合将按两边各自的原始序号排序。</p>}
        <InputSettingsRow>
          <InputSettingsAction disabled={!moving||!reference||sourceIndices.length!==targetIndices.length||pairCount<3}
            onClick={onFit}>按对应原子叠合</InputSettingsAction>
        </InputSettingsRow>
        {fit&&<p className="grid-note" role="status" data-testid="grid-rigid-fit">
          RMSD {measure(fit.beforeRmsdAngstrom)} → {measure(fit.rmsdAngstrom)} Å · 最大偏差 {measure(fit.maxDeviationAngstrom)} Å
        </p>}
      </InputSettingsSection>
      {error&&<DismissibleNotice className="grid-note" role="alert">{error}</DismissibleNotice>}
      <InputSettingsRow variant="actions">
        <InputSettingsAction disabled={!moving} onClick={reset}>重置位姿</InputSettingsAction>
        <InputSettingsField label="结果名称" controlWidth="text">
          <input aria-label="变换后 CUB 名称" value={resultName} onChange={event=>onNameChange(event.currentTarget.value)}
            placeholder="沿用待移动 CUB 的名称"/>
        </InputSettingsField>
        <InputSettingsAction variant="primary" disabled={!moving||disabled} onClick={onGenerate}>生成新 CUB</InputSettingsAction>
      </InputSettingsRow>
    </InputSettingsStack>
  </fieldset>;
}
