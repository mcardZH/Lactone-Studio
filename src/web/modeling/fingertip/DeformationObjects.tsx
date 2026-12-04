import { useState } from 'react';
import type { Structure, Vector3 } from '../../../core/types';
import type { FingertipCard, FingertipGroup, FingertipLoad, FingertipWall } from '../../../modeling/fingertip/contracts';
import { FINGERTIP_DEFAULT_PULL_STIFFNESS } from '../../../modeling/fingertip/contracts';
import { fitFingertipDirection, fitFingertipPlane, fingertipCentroid, fingertipImageMap, fingertipLatticePlane, fingertipVector, latticeImagePosition, resolveFingertipAtoms } from '../../../modeling/fingertip/geometry';
import { createFingertipLoad, createFingertipWall } from '../../../modeling/fingertip/presets';
import { InputSettingsField, InputSettingsRow } from '../../InputSettingsFields';
import InputFactStrip from '../../InputFactStrip';
import { InputSettingsAction, InputSettingsCheckbox } from '../../InputSettingsLayout';
import SpatialDirectionPicker from '../../geometry/SpatialDirectionPicker';
import SpatialPlanePicker from '../../geometry/SpatialPlanePicker';
import { inferClosestMillerPlane } from '../../geometry/spatial-definition';
import { updateWall } from './canvas-options';
import { AtomField, ChoiceField, DraftSectionCard, NumberField, VectorField, fingertipFieldNumber, type DraftValidity } from './forms';
import { MemberReferenceImage, nextObjectName, ObjectCard, objectVectorReadout, useObjectPreview,
  resolveObjectMembers, type ObjectSettingsScope } from './ObjectSettings';

export const FINGERTIP_PN_PER_EV_ANGSTROM = 1602.176634;
const forceLabel = (force: number) => `${Number(force.toPrecision(6))} pN`;
const boundaryLabels = { plane: '平面墙', sphere: '球形边界', cylinder: '圆柱软壁' };
const softBoundaryLabels = { plane: '平面软边界', sphere: '球形软边界', cylinder: '圆柱软边界' };

export interface SelectedFingertipBond {
  atomIds: [string, string];
  images?: [Vector3, Vector3];
}

function ForceField({ label, force, disabled, onInvalid, onChange, positive = false }: {
  label: string; force: number; disabled: boolean; onInvalid: DraftValidity; onChange(force: number): void; positive?: boolean;
}) {
  return <NumberField label={label} value={force / FINGERTIP_PN_PER_EV_ANGSTROM} min={0} exclusive={positive}
    step={0.01} unit="eV/Å" caption={forceLabel(force)} disabled={disabled} onInvalid={onInvalid}
    onChange={value => onChange(value * FINGERTIP_PN_PER_EV_ANGSTROM)}/>;
}

export function newDeformationLoad(group: string, kind: FingertipLoad['kind'], existing: readonly FingertipLoad[] = []): FingertipLoad {
  return { ...createFingertipLoad(group), kind, name: nextObjectName(existing, '箭头'),
    force: 0.30 * FINGERTIP_PN_PER_EV_ANGSTROM, ramp: 1,
    ...(kind === 'spring' && { stiffness: FINGERTIP_DEFAULT_PULL_STIFFNESS }) };
}

export function newDeformationWall(structure: Structure, shape: FingertipWall['shape'], selectedAtomIds: readonly string[],
  frozenAtomIds: readonly string[], previous: readonly FingertipWall[], stationary = false, staged = false): FingertipWall {
  const original = createFingertipWall(structure, shape, { selectedAtomIds, frozenAtomIds });
  if (shape === 'sphere') {
    const members = resolveFingertipAtoms(structure, original.atoms, fingertipImageMap(original.atoms, original.images));
    if (members.length) {
      const rawCenter = fingertipCentroid(structure, members);
      original.center = rawCenter.map(axis => (Math.abs(axis) < 1e-12 ? 0 : Number(axis.toFixed(3)))) as Vector3;
      const farthest = members.reduce((distance, member) => Math.max(distance,
        Math.hypot(...member.position.map((axis, i) => axis - original.center[i]))), 0);
      original.radius = Number(Math.max(0.35, farthest + 0.1).toFixed(3));
    }
  }
  return { ...original, shape, name: nextObjectName(previous, (staged ? softBoundaryLabels : boundaryLabels)[shape]),
    mode: stationary ? 'static' : 'distance', duration: 1,
    ...(shape === 'sphere' ? { targetRadius: Number(Math.max(0.1, original.radius - original.travel).toFixed(3)) } : {}) };
}


type SharedStepSettings = { value: number; staged: boolean; onChange(steps: number): void };

export function StepCountField({ scope, settings }: { scope: ObjectSettingsScope; settings: SharedStepSettings }) {
  return <NumberField label={settings.staged ? '推进格数' : '共用步数'} value={settings.value} step={1} min={1}
    integer unit={settings.staged ? '格' : '步'}
    disabled={scope.disabled} onInvalid={scope.onInvalid} onChange={settings.onChange}/>;
}

function referenceAtomPositions(structure: Structure, ids: string[], images?: Vector3[]) {
  if (!images) return resolveFingertipAtoms(structure, ids).map(atom => atom.position);
  if (ids.length !== images.length) throw Error('参考原子与所选镜像不匹配。');
  return ids.map((id, index) => {
    const atom = structure.atoms.find(candidate => candidate.id === id);
    if (!atom) throw Error('参考原子已不存在，请重新选择。');
    return latticeImagePosition(structure, [atom.x, atom.y, atom.z], images[index]);
  });
}

export function GroupSettings({ group, loads, optimize, scope, requestedOpen, selectedBond, stepSettings, staged = false, parametersOnly = false,
  onChange, onLoadsChange, onRemove }: {
  group: FingertipGroup; loads: readonly FingertipLoad[]; optimize: boolean; scope: ObjectSettingsScope;
  requestedOpen?: boolean; selectedBond?: SelectedFingertipBond; staged?: boolean; parametersOnly?: boolean; stepSettings?: SharedStepSettings;
  onChange(group: FingertipGroup): void; onLoadsChange(loads: FingertipLoad[]): void; onRemove?(): void;
}) {
  const { structure } = scope;
  const geometryLocked = scope.disabled || parametersOnly;
  const groupFocused = scope.canvasFocus?.kind === 'arrow' && loads.some(load => load.id === scope.canvasFocus?.id)
    ? { kind: 'group' as const, id: group.id, serial: scope.canvasFocus.serial } : scope.canvasFocus;
  const paired = loads.length === 1 ? loads[0] : undefined;
  const focusObject = paired ? () => scope.onSelectObject?.({ kind: 'arrow', id: paired.id }) : scope.onSelectObject;
  return <ObjectCard object={{ kind: 'group', id: group.id }} title={group.name} swatches={loads}
    focus={groupFocused} requestedOpen={requestedOpen} readOnly={geometryLocked} onSelect={focusObject}
    onRename={parametersOnly ? undefined : name => onChange({ ...group, name })} onRemove={onRemove}>
    {!parametersOnly && <>
      <AtomField {...scope} field={group.id} label="作用原子" atomIds={group.atoms} images={group.images} disabled={geometryLocked}
        onChange={(atoms, images) => onChange({ ...group, ...resolveObjectMembers(structure, atoms, images) })}/>
      <MemberReferenceImage scope={{ ...scope, disabled: geometryLocked }} atoms={group.atoms} images={group.images}
        onChange={images => onChange({ ...group, images })}/>
    </>}
    {loads.map((load, index) => <ArrowSettings key={load.id} group={group} load={load} title={load.name ?? `箭头 ${index + 1}`}
      scope={scope} selectedBond={selectedBond} optimize={optimize} embedded={Boolean(paired)}
      parametersOnly={parametersOnly} staged={staged} stepSettings={paired ? stepSettings : undefined}
      onChange={next => onLoadsChange(loads.map(previous => previous.id === load.id ? next : previous))}/>)}
    {!paired && stepSettings && <InputSettingsRow className="fingertip-parameter-row"><StepCountField scope={scope} settings={stepSettings}/></InputSettingsRow>}
  </ObjectCard>;
}


function ArrowSettings({ load, group, title, optimize, scope, selectedBond, embedded, parametersOnly, stepSettings, staged, onChange }: {
  load: FingertipLoad; group: FingertipGroup; title: string; optimize: boolean; scope: ObjectSettingsScope;
  selectedBond?: SelectedFingertipBond; embedded: boolean; parametersOnly: boolean; stepSettings?: SharedStepSettings; staged: boolean;
  onChange(load: FingertipLoad): void;
}) {
  const { structure, disabled, onInvalid } = scope;
  const geometryLocked = disabled || parametersOnly;
  const preview = useObjectPreview(scope, 'arrow', load.id);
  const [defining, setDefining] = useState(false);
  const [references, setReferences] = useState<{ atoms: string[]; images?: Vector3[] }>({ atoms: [] });
  const change = (patch: Partial<FingertipLoad>) => onChange({ ...load, ...patch });
  function setDirection(atoms: string[], images?: Vector3[]) {
    change({ direction: fitFingertipDirection(referenceAtomPositions(structure, atoms, images)) });
    setReferences({ atoms, images });
  }
  const displacement = optimize || load.kind !== 'constant';
  const legacy = !staged && load.kind === 'target';
  const spring = staged && !optimize && displacement;
  const pose = scope.frameObjects?.[load.id];
  const fields = <>
    {!parametersOnly && <>
      <div className="fingertip-compact-dir-row">
        <VectorField label="方向" value={load.direction} previewValue={preview?.direction} cell={structure.cell} disabled={geometryLocked}
          onInvalid={onInvalid} onChange={direction => change({ direction })}/>
      </div>
      <SpatialDirectionPicker
        label="定方向"
        structure={structure}
        value={load.direction}
        disabled={geometryLocked || Boolean(preview)}
        onChange={direction => change({ direction })}
        onReverse={() => change({ direction: fingertipVector.scale(load.direction, -1) })}
        onPickBond={selectedBond ? () => setDirection(selectedBond.atomIds, selectedBond.images) : undefined}
      />
      <DraftSectionCard title="用原子/化学键定方向" open={defining} onToggle={setDefining}>
        <AtomField {...scope} field={load.id + ':direction'} label="方向参考原子" atomIds={references.atoms}
          images={references.images} disabled={geometryLocked} clear={false} orderedAtoms numberPlaceholder="按顺序选至少 2 个原子" onChange={setDirection}/>
        {selectedBond && <InputSettingsRow><InputSettingsAction variant="surface" className="opus-param-add" disabled={geometryLocked}
          onClick={() => setDirection(selectedBond.atomIds, selectedBond.images)}>沿所选化学键</InputSettingsAction></InputSettingsRow>}
      </DraftSectionCard>
    </>}
    {pose?.centroid && <InputFactStrip items={[{ label: '本帧箭尾', value: objectVectorReadout(pose.centroid), unit: 'Å' }]}/>}
    <InputSettingsRow className="fingertip-mechanics-row">
      {!parametersOnly && staged && optimize && <InputFactStrip items={[{ label: '方式', value: '精确质心位移', ariaLabel: false }]}/>}
      {!parametersOnly && staged && !optimize && <ChoiceField label="方式" ariaLabel="加载方式" value={spring ? 'spring' : 'constant'} disabled={geometryLocked}
        options={{ spring: '弹簧拉伸', constant: '恒力拉伸' }} onChange={kind => change({
          kind, ...(kind === 'spring' && load.stiffness === undefined && { stiffness: FINGERTIP_DEFAULT_PULL_STIFFNESS }),
        })}/>}
      {!parametersOnly && !staged && !optimize && <ChoiceField label="方式" ariaLabel="加载方式" value={load.kind} disabled={geometryLocked} options={{
        constant: 'MD 恒力', displacement: 'MD 指定位移', ...(legacy ? { target: '旧版软拉伸' } : {}),
      }} onChange={kind => change({ kind })}/>}
      {displacement && <NumberField label={spring ? '目标位移' : '组总位移'} value={load.target} unit="Å" disabled={disabled} onInvalid={onInvalid}
        onChange={target => change({ target })}/>}
      {spring && !parametersOnly && <NumberField label="弹簧刚度" value={load.stiffness ?? FINGERTIP_DEFAULT_PULL_STIFFNESS} min={0}
        unit="eV/Å²" step={0.1} disabled={disabled} onInvalid={onInvalid} onChange={stiffness => change({ stiffness })}/>}
      {!optimize && (!displacement || legacy) && <ForceField label={legacy ? '总力上限' : '组总力'} force={load.force}
        disabled={disabled} onInvalid={onInvalid} onChange={force => change({ force })}/>}
      {!optimize && !spring && <NumberField label={displacement ? '加载时长' : '施力时长'} value={load.ramp} unit="ps" min={0}
        exclusive={!legacy} disabled={disabled} onInvalid={onInvalid} onChange={ramp => change({ ramp })}/>}
      {stepSettings && <StepCountField scope={scope} settings={stepSettings}/>}
    </InputSettingsRow>
    {optimize && group.atoms.length === 0 && <small className="muted-note">请先定义作用原子。</small>}
  </>;
  return embedded ? fields : <ObjectCard object={{ kind: 'arrow', id: load.id }} title={title} color={load.color}
    focus={scope.canvasFocus} readOnly={geometryLocked} onRename={parametersOnly ? undefined : name => change({ name })} onSelect={scope.onSelectObject}>{fields}</ObjectCard>;
}

export function BoundarySettings({ wall, title, scope, requestedOpen, optimize = false, parametersOnly = false,
  staged = false, stationaryOnly = false, stepSettings, onChange, onRemove }: {
  wall: FingertipWall; title?: string; scope: ObjectSettingsScope; requestedOpen?: boolean; optimize?: boolean; parametersOnly?: boolean; stepSettings?: SharedStepSettings;
  staged?: boolean; stationaryOnly?: boolean;
  onChange(value: FingertipWall): void; onRemove?(): void;
}) {
  const { structure, disabled, onInvalid } = scope;
  const periodic = structure.cell?.pbc.some(Boolean) === true;
  const { shape } = wall;
  const mode = staged && wall.mode !== 'static' ? 'distance' : wall.mode;
  const plane = shape === 'plane', sphere = shape === 'sphere', legacySpeed = mode === 'speed';
  const fixed = mode === 'static';
  const force = mode === 'force' && !optimize;
  const distance = mode === 'distance' || optimize && mode !== 'static';
  const rigid = fixed || optimize;
  const geometryLocked = disabled || parametersOnly;
  const change = (patch: Partial<FingertipWall>) => onChange({ ...wall, ...patch });
  const fields = { disabled, onInvalid };

  const pose = scope.frameObjects?.[wall.id];
  const preview = useObjectPreview(scope, 'wall', wall.id);
  const liveWall = preview?.center ? updateWall(structure, wall, preview) : undefined;
  const [definingPlane, setDefiningPlane] = useState(false);
  const [references, setReferences] = useState<{ atoms: string[]; images?: Vector3[] }>({ atoms: [] });
  const [millerHint, setMillerHint] = useState<{ miller: [number, number, number]; deviationDeg: number } | null>(null);
  function definePlane(atoms: string[], images?: Vector3[]) {
    const positions = referenceAtomPositions(structure, atoms, images);
    const fit = fitFingertipPlane(positions, wall.direction);
    const imageShift = latticeImagePosition(structure, [0,0,0], wall.image);
    change({ center: fingertipVector.sub(fit.center, imageShift), direction: fit.normal, position: 0 });
    setReferences({ atoms, images });
    if (structure.cell) {
      const inferred = inferClosestMillerPlane(structure.cell, positions);
      setMillerHint(inferred ? { miller: inferred.miller, deviationDeg: inferred.deviationDeg } : null);
    } else {
      setMillerHint(null);
    }
  }

  function changePlane(miller: Vector3, repeat: FingertipWall['repeat']) {
    const direction = repeat === 'lattice' && structure.cell ? fingertipLatticePlane(structure.cell, miller, wall.direction).normal : wall.direction;
    change({ repeat, miller, direction });
  }
  const boundaryName = wall.name ?? title ?? (staged ? softBoundaryLabels : boundaryLabels)[shape];
  return <ObjectCard object={{ kind: 'wall', id: wall.id }} title={boundaryName} color={wall.color}
    focus={scope.canvasFocus} requestedOpen={requestedOpen} readOnly={geometryLocked} onSelect={scope.onSelectObject}
    onRename={parametersOnly ? undefined : name => change({ name })} onRemove={onRemove}>
    {!parametersOnly && <>
      <InputSettingsRow>
        {staged && !stationaryOnly && <ChoiceField label="方式" ariaLabel="边界方式" value={fixed ? 'static' : 'distance'}
          options={{ static: '静态', distance: sphere ? '按格收缩' : '按格推进' }}
          disabled={geometryLocked} onChange={mode => change({ mode })}/>}
        {!staged && !rigid && <ChoiceField label="推进" ariaLabel="推进方式" value={mode} options={{ distance: 'MD 定距离', force: 'MD 恒力',
          ...(legacySpeed ? { speed: '旧版速度控制' } : {}) }} disabled={geometryLocked} onChange={next => change({
          mode: next, duration: wall.duration ?? 1,
          ...(sphere && wall.targetRadius === undefined ? { targetRadius: Number(Math.max(0.1, wall.radius - wall.travel).toFixed(3)) } : {}),
        })}/>}
        {periodic && plane && <ChoiceField label="作用域" ariaLabel="壁面作用域" value={wall.repeat} options={{ local: '指定晶格像', lattice: '沿晶面重复' }}
          disabled={geometryLocked} onChange={repeat => changePlane(wall.miller, repeat)}/>}
        {plane && <InputSettingsCheckbox label="磁吸到原子" checked={wall.snapToAtoms === true} disabled={geometryLocked}
          onChange={snapToAtoms => change({ snapToAtoms })}/>}
      </InputSettingsRow>
      {shape !== 'sphere' && wall.repeat !== 'lattice' && <>
        <InputSettingsRow>
          <VectorField label={plane ? '法向' : '轴向'}
            value={wall.direction} previewValue={preview?.direction} cell={structure.cell} disabled={geometryLocked} onInvalid={onInvalid} onChange={direction => onChange(updateWall(structure, wall, { direction }))}/>
        </InputSettingsRow>
        {plane ? <SpatialPlanePicker
          label="定面方式"
          structure={structure}
          center={wall.center}
          normal={wall.direction}
          offset={wall.position}
          disabled={geometryLocked || Boolean(preview)}
          onChangeNormal={(normal, miller) => {
            if (miller && periodic && wall.repeat === 'lattice') changePlane(miller, 'lattice');
            else onChange(updateWall(structure, wall, { direction: normal }));
          }}
          onChangeOffset={position => change({ position })}
        /> : <SpatialDirectionPicker
          label="定轴方式"
          structure={structure}
          value={wall.direction}
          disabled={geometryLocked || Boolean(preview)}
          onChange={direction => onChange(updateWall(structure, wall, { direction }))}
        />}
      </>}
      <InputSettingsRow>
        <VectorField label={plane ? '参考点 (Å)' : '中心 (Å)'} kind="position" value={wall.center} previewValue={!plane ? liveWall?.center : undefined}
          disabled={geometryLocked} onInvalid={onInvalid} onChange={center => change({ center })}/>
      </InputSettingsRow>
      {periodic && <InputSettingsRow>{plane && wall.repeat === 'lattice'
        ? <VectorField label="晶面 (hkl)" kind="miller" value={wall.miller} disabled={geometryLocked} onInvalid={onInvalid}
          onChange={miller => changePlane(miller, wall.repeat)}/>
        : <VectorField label="参考晶格像 i, j, k" kind="image" value={wall.image} cell={structure.cell} disabled={geometryLocked} onInvalid={onInvalid}
          onChange={image => change({ image })}/>}</InputSettingsRow>}

      {plane && wall.repeat !== 'lattice' && <DraftSectionCard title="用原子定平面" open={definingPlane} onToggle={setDefiningPlane}>
        <AtomField {...scope} field={wall.id + ':plane'} label="平面参考原子" atomIds={references.atoms}
          images={references.images} disabled={geometryLocked} clear={false} orderedAtoms numberPlaceholder="至少 3 个非共线原子" onChange={definePlane}/>
        {millerHint && <InputSettingsRow>
          <InputFactStrip items={[{ label: '最近晶面', value: `(${millerHint.miller.join(' ')}) · 偏差 ${millerHint.deviationDeg.toFixed(2)}°` }]}/>
          {periodic && <InputSettingsAction variant="surface" disabled={geometryLocked}
            onClick={() => changePlane(millerHint.miller, 'lattice')}>改用此晶面</InputSettingsAction>}
        </InputSettingsRow>}
      </DraftSectionCard>}

      <AtomField {...scope} field={wall.id} label="作用原子" atomIds={wall.atoms} images={wall.images}
        disabled={geometryLocked} onChange={(atoms, images) => change(resolveObjectMembers(structure, atoms, images))}/>
      {!wall.atoms.length && <small className="muted-note">空选区作用于全部原子。</small>}
    </>}
    {pose && <InputFactStrip items={[
      ...(pose.center ? [{ label: plane ? '本帧参考点' : '本帧中心', value: objectVectorReadout(pose.center), unit: 'Å' }] : []),
      ...(pose.position !== undefined ? [{ label: '本帧偏移', value: fingertipFieldNumber(pose.position), unit: 'Å' }] : []),
      ...(pose.radius !== undefined ? [{ label: '本帧半径', value: fingertipFieldNumber(pose.radius), unit: 'Å' }] : []),
    ]}/>}
    <InputSettingsRow className="fingertip-mechanics-row">
      {!parametersOnly && <NumberField {...fields} disabled={geometryLocked} label={plane ? '初始偏移' : '初始半径'} value={plane ? wall.position : wall.radius} previewValue={plane ? liveWall?.position : preview?.radiusAngstrom}
        unit="Å" min={plane ? undefined : 0} exclusive={!plane}
        onChange={value => change(plane ? { position: value } : { radius: value })}/>}
      {(!fixed || staged && !parametersOnly) && <>
        {!fixed && (distance || legacySpeed || force && wall.duration === undefined) && (sphere && !legacySpeed && !force
          ? <NumberField {...fields} label="目标半径" value={wall.targetRadius ?? wall.radius - wall.travel} unit="Å" min={0}
            max={wall.radius} exclusive exclusiveMaximum={false} onChange={targetRadius => change({ targetRadius })}/>
          : <NumberField {...fields} label={plane ? '推进距离' : '收缩距离'} value={wall.travel} unit="Å" min={0} onChange={travel => change({ travel })}/>)}
        {!staged && !fixed && !optimize && !legacySpeed && <NumberField {...fields} label={force ? '施力时长' : '加载时长'} value={wall.duration ?? 1}
          unit="ps" min={0} exclusive onChange={duration => change({ duration })}/>}
        {!parametersOnly && (force || legacySpeed) && <NumberField {...fields} label={force ? '速度上限' : '推进速度'} value={wall.speed} unit="Å/ps" min={0}
          step={0.01} onChange={speed => change({ speed })}/>}
        {(force || legacySpeed) && <ForceField label={force ? '目标接触力' : '暂停反力'} force={wall.force} positive={force}
          {...fields} onChange={force => change({ force })}/>}
        {!parametersOnly && (staged || !fixed && !optimize) && <NumberField {...fields} label="边界刚度" value={wall.stiffness} unit="eV/Å²" min={0}
          onChange={stiffness => change({ stiffness })}/>}
        {!fixed && stepSettings && <StepCountField scope={scope} settings={stepSettings}/>}
      </>}
    </InputSettingsRow>
  </ObjectCard>;
}
