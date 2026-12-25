import {fingertipDefaults} from '../../../modeling/fingertip/presets';
import { useEffect, useState } from 'react';
import { Hand, Plus } from 'lucide-react';
import { builderCoordinateValue } from '../../../core/builder-geometry';
import type { Structure, Vector3 } from '../../../core/types';
import { FINGERTIP_DEFAULT_FINAL_RELAX_STEPS, FINGERTIP_DEFAULT_OPTIMIZER_STEP_ANGSTROM, fingertipRunLive,
  type FingertipAction, type FingertipRun, type FingertipSettings, type FingertipTask } from '../../../modeling/fingertip/contracts';
import { fingertipImageMap, resolveFingertipAtoms } from '../../../modeling/fingertip/geometry';
import { PES_CONVERGENCE_OPTIONS, SELLA_CONVERGENCE_PRESETS } from '../../../modeling/pes/defaults';
import { InputSettingsRow, InputSettingsStack } from '../../InputSettingsFields';
import InputFactStrip from '../../InputFactStrip';
import { InputSettingsAction, InputSettingsCheckbox } from '../../InputSettingsLayout';
import { fingertipNextObjectColor } from './CanvasGeometry';
import { DismissibleNotice } from '../../DismissibleNotice';
import OpusInfoBadge from '../../OpusInfoBadge';
import { AtomField, ChoiceField, DraftSectionCard, NumberField, RunStatus, useInvalidFields, type DraftSection, type RequestFingertipSelection } from './forms';
import { BoundarySettings, newDeformationWall } from './DeformationObjects';
import type { FingertipObjectFocus, FingertipObjectRef, FingertipSharedConstraints, ObjectSettingsScope } from './ObjectSettings';

interface Props {
  structure: Structure;
  finger: FingertipTask;
  selectedAtomIds: readonly string[];
  onRequestSelection: RequestFingertipSelection;
  run?: FingertipRun;
  ready: boolean;
  enabled: boolean;
  finishingGesture?: boolean;
  canUndo?: boolean;
  canRedo?: boolean;
  dispatch(command: FingertipAction): void;
  sharedConstraints?: FingertipSharedConstraints;
  canvasFocus?: FingertipObjectFocus;
  objectPreview?: ObjectSettingsScope['objectPreview'];
  onSelectObject?(ref: FingertipObjectRef): void;
  onDraftInvalid?(invalid: boolean): void;
}

const coordinateLabels = { B: 'B 键长', A: 'A 键角', D: 'D 二面角' } as const;
const coordinateCounts = { B: 2, A: 3, D: 4 } as const;

const fingerObjects = { plane: '静态平面软边界', sphere: '静态球形软边界' } as const;
const fingerOptimizers = { 'tric-rfo':'TRIC-RFO',tric:'TRIC',sqnm:'SQNM',bfgs:'Exp-BFGS',lbfgs: 'L-BFGS', fire2: 'FIRE2' } as const;
const defaultCustomForce = Number(SELLA_CONVERGENCE_PRESETS.loose.fmaxHartreePerBohr);

export default function FingerModePanel(p: Props) {
  const { structure, finger, selectedAtomIds, onRequestSelection, run, ready, enabled, dispatch, sharedConstraints } = p;
  const [open, setOpen] = useState<Partial<Record<DraftSection, boolean>>>({});
  const [adding, setAdding] = useState(false);
  const [newObject, setNewObject] = useState<string>();
  const [issue, setIssue] = useState('');
  const [invalid, report] = useInvalidFields();
  const settings = finger.settings;
  const periodic = Boolean(structure.cell?.pbc.some(Boolean));
  const busy = Boolean(run && fingertipRunLive(run));
  const sealed = busy ? run?.segments?.at(-1)?.request ?? run?.request : undefined;
  const defaults = fingertipDefaults(structure,sharedConstraints?.frozenAtomIds ?? finger.frozen);
  const optimization = sealed?.finger ?? (settings.automaticOptimizer ? {...settings,optimizer:defaults.optimizer,relax:defaults.relax} : settings);
  const convergence = optimization.convergencePreset ?? 'loose';
  const force = convergence === 'custom' ? optimization.fmaxHartreePerBohr ?? defaultCustomForce
    : Number(SELLA_CONVERGENCE_PRESETS[convergence].fmaxHartreePerBohr);
  const update = (patch: Partial<FingertipTask>) => dispatch({ type: 'edit-finger', finger: { ...finger, ...patch } });
  const edit = (patch: Partial<FingertipSettings>) => update({ settings: { ...settings, ...patch } });
  const section = (key: DraftSection, defaultOpen = false) => ({
    open: open[key] ?? defaultOpen,
    onToggle: (next: boolean) => setOpen(current => ({ ...current, [key]: next })),
  });
  const fields = { disabled: busy, onInvalid: report };
  const picker = { owner: finger.id, structure, onRequestSelection, disabled: busy };
  const internal = settings.follow === 'internal';
  const coordinateReady = !internal || settings.coordinateIds.length === coordinateCounts[settings.coordinate];
  const rotate = settings.motion === 'turn';
  const frozen = sharedConstraints?.frozenAtomIds ?? finger.frozen;
  const walls = finger.walls ?? [], springs = finger.springs ?? [];
  const softBoundaries = !sealed || sealed.loadingSchedule === 'staged-v1';
  const hardBoundaries = !softBoundaries && Boolean(sealed?.walls?.length);
  const scope: ObjectSettingsScope = { ...p, owner: finger.id, disabled: busy, onInvalid: report };
  const onDraftInvalid = p.onDraftInvalid;
  useEffect(() => { onDraftInvalid?.(invalid || !coordinateReady); }, [onDraftInvalid, invalid, coordinateReady]);
  useEffect(() => () => onDraftInvalid?.(false), [onDraftInvalid]);
  function setGrip(ids: string[], images?: Vector3[]) {
    const members = periodic && ids.length ? resolveFingertipAtoms(structure, ids, fingertipImageMap(ids, images)) : undefined;
    edit({ grip: ids, gripImages: members?.map(member => member.image) });
  }
  function setCoordinate(ids: string[], images?: Vector3[]) {
    if (!ids.length) {
      edit({ coordinateIds: [], coordinateImages: undefined });
      return;
    }
    const target = builderCoordinateValue(structure, settings.coordinate, ids, images);
    edit({ coordinateIds: ids, coordinateImages: images, target });
  }
  function toggle() {
    const enabling = !enabled;
    dispatch({ type: 'enable-finger', enabled: enabling });
  }
  function addObject(kind: keyof typeof fingerObjects) {
    setIssue('');
    try {
      const color = fingertipNextObjectColor([...walls, ...springs]);
      const wall = { ...newDeformationWall(structure, kind, selectedAtomIds, frozen, walls, true, true), color };
      update({ walls: [...walls, wall] }); setNewObject(wall.id);
      p.onSelectObject?.({ kind: 'wall', id: wall.id });
      setAdding(false);
    } catch (cause) { setIssue(cause instanceof Error ? cause.message : String(cause)); }
  }
  return <InputSettingsStack>
    <div className="fingertip-hotkey" title="开启指尖模式后，对准目标原子（或已设抓手/R选区）直接按住 Ctrl + 鼠标中键即可拖动；与中文输入法零冲突">
      <Hand size={15} aria-hidden="true"/><kbd>Ctrl</kbd><span>+</span><kbd>鼠标中键拖动</kbd>
      <span className="fingertip-hotkey-note">对准原子或抓手拖拽 · Esc 取消</span>
    </div>
    <DraftSectionCard title="操控设置" {...section('motion')}>
      <InputSettingsRow>
        <ChoiceField label="跟随方式" value={settings.follow} options={{ fixed: '步进冻结', spring: '弹簧跟随', ...(internal ? { internal: '旧版内坐标手柄' } : {}) }}
          disabled={busy} onChange={follow => edit({ follow })}/>
        {!internal && <ChoiceField label="运动方式" value={settings.motion} options={{ move: '平移', turn: '旋转' }} disabled={busy} onChange={motion => edit({ motion })}/>}
      </InputSettingsRow>
      {!internal && <>
        <InputSettingsRow>
          {!rotate && <ChoiceField label="方向限制" value={settings.guide} options={{ free: '自由拖动', axis: '沿轴', plane: '沿面' }}
            disabled={busy} onChange={guide => edit({ guide })}/>}
          {(rotate || settings.guide !== 'free') && <ChoiceField label={rotate ? '旋转轴' : settings.guide === 'plane' ? '面法向' : '参考轴'}
            value={settings.axis} options={periodic ? { x: '晶胞 a', y: '晶胞 b', z: '晶胞 c' } : { x: 'X', y: 'Y', z: 'Z' }}
            disabled={busy} onChange={axis => edit({ axis })}/>}
        </InputSettingsRow>
        <InputSettingsRow>
          {rotate ? <NumberField key="angle" {...fields} label="旋转步距" value={settings.angle} unit="°" min={0} exclusive onChange={angle => edit({ angle })}/>
            : <NumberField key="step" {...fields} label="位移步距" value={settings.step} unit="Å" min={0} exclusive step={0.05} onChange={step => edit({ step })}/>}
        </InputSettingsRow>
        {settings.follow === 'spring' && <InputSettingsRow>
          <NumberField {...fields} label="弹簧刚度" value={settings.stiffness} unit="eV/Å²" min={0} exclusive onChange={stiffness => edit({ stiffness })}/>
        </InputSettingsRow>}
      </>}
      {internal && <>
        <InputSettingsRow><ChoiceField label="内坐标" value={settings.coordinate} options={coordinateLabels} disabled={busy}
          onChange={coordinate => edit({ coordinate, coordinateIds: [], coordinateImages: undefined })}/></InputSettingsRow>
        <AtomField key={settings.coordinate} {...picker} field="coordinate" label="选择内坐标原子" kind={settings.coordinate}
          atomIds={settings.coordinateIds} images={settings.coordinateImages} onChange={setCoordinate}/>
        {coordinateReady && <InputSettingsRow>
          <NumberField key={settings.coordinate} {...fields} label="目标值" value={settings.target} unit={settings.coordinate === 'B' ? 'Å' : '°'}
            min={settings.coordinate === 'D' ? undefined : 0} max={settings.coordinate === 'A' ? 180 : undefined}
            exclusive onChange={target => edit({ target })}/>
        </InputSettingsRow>}
        {settings.coordinate === 'D' && <InputSettingsCheckbox label="开链使用 CCD 初猜" checked={settings.ccd} disabled={busy} onChange={ccd => edit({ ccd })}/>}
      </>}
    </DraftSectionCard>
    <DraftSectionCard title="优化设置" {...section('optimization', true)}
      actions={hardBoundaries && <OpusInfoBadge label="硬边界优化器说明" items={['静态硬边界使用 SLSQP，共用收敛标准、最大单步位移和步数上限。']} align="right"/>}>
      <InputSettingsRow>
        <ChoiceField label={hardBoundaries ? '无硬边界时的优化器' : '优化器'} value={optimization.optimizer ?? 'lbfgs'}
          options={periodic?{lbfgs:'L-BFGS',fire2:'FIRE2',sqnm:'SQNM',bfgs:'Exp-BFGS','precon-exp':'Exp L-BFGS'}:fingerOptimizers} disabled={busy} onChange={optimizer => edit({ optimizer, relax:optimization.relax, automaticOptimizer:false })}/>
        <ChoiceField label="收敛标准" value={convergence} options={PES_CONVERGENCE_OPTIONS} disabled={busy}
          onChange={convergencePreset => edit({ convergencePreset,
            ...(convergencePreset === 'custom' && settings.fmaxHartreePerBohr === undefined && { fmaxHartreePerBohr: force }) })}/>
        <ChoiceField label="松手精修优化器" value={optimization.releaseOptimizer ?? 'auto'}
          options={{auto:'按体系',...(periodic?{lbfgs:'L-BFGS',fire2:'FIRE2',sqnm:'SQNM',bfgs:'Exp-BFGS','precon-exp':'Exp L-BFGS'}:fingerOptimizers)}}
          disabled={busy} onChange={value=>edit({releaseOptimizer:value==='auto'?undefined:value})}/>
      </InputSettingsRow>
      <InputSettingsRow>
        {convergence === 'custom' ? <NumberField {...fields} label="最大原子力" value={force} unit="Eh/Bohr" min={0} exclusive
          step={0.00001} formatDisplay={String} onChange={fmaxHartreePerBohr => edit({ fmaxHartreePerBohr })}/>
          : <InputFactStrip items={[{ label: '最大原子力', value: force, unit: 'Eh/Bohr' }]}/>}
        <NumberField {...fields} label="最大单步位移" value={optimization.maxOptimizerStep ?? FINGERTIP_DEFAULT_OPTIMIZER_STEP_ANGSTROM}
          unit="Å" step={0.01} min={0} exclusive formatDisplay={String} onChange={maxOptimizerStep => edit({ maxOptimizerStep })}/>
      </InputSettingsRow>
      <InputSettingsRow>
        <NumberField {...fields} label="每步最大优化步数" value={optimization.relax} unit="步" step={1} min={0} max={optimization.optimizer==='lbfgs'?15:undefined}
          integer onChange={relax => edit({ relax,optimizer:optimization.optimizer,automaticOptimizer:false })}/>
        <NumberField {...fields} label="收尾最大优化步数" value={optimization.finalRelax ?? FINGERTIP_DEFAULT_FINAL_RELAX_STEPS}
          unit="步" step={1} min={1} integer onChange={finalRelax => edit({ finalRelax })}/>
      </InputSettingsRow>
    </DraftSectionCard>
    <DraftSectionCard title={settings.grip.length ? `抓手（${settings.grip.length}）` : '抓手（可选）'} {...section('grip')}>
      <InputSettingsAction variant="surface" className="opus-param-add" disabled={busy || !selectedAtomIds.length} onClick={() => setGrip([...selectedAtomIds])}>
        将 R 选区设为抓手
      </InputSettingsAction>
      <AtomField {...picker} field="grip" label="选择抓手原子" atomIds={settings.grip} images={settings.gripImages} onChange={setGrip}/>
    </DraftSectionCard>
    <div className="fingertip-add">
      <button type="button" className="shared-input-action opus-workflow-cta" aria-expanded={adding} disabled={busy}
        onClick={() => setAdding(value => !value)}><Plus size={14}/>添加对象</button>
      {adding && <div className="fingertip-add-options" aria-label="添加指尖操控对象">
        {Object.entries(fingerObjects).map(([key, label]) =>
          <InputSettingsAction key={key} variant="surface" disabled={busy} onClick={() => addObject(key as keyof typeof fingerObjects)}>{label}</InputSettingsAction>)}
      </div>}
    </div>
    {walls.map(wall => <BoundarySettings key={wall.id} wall={wall} scope={scope} requestedOpen={wall.id === newObject}
      stationaryOnly staged={softBoundaries}
      onChange={next => update({ walls: walls.map(previous => previous.id === next.id ? next : previous) })}
      onRemove={() => update({ walls: walls.filter(previous => previous.id !== wall.id) })}/>)}
    <InputSettingsRow variant="actions">
      <InputSettingsAction variant={enabled ? 'surface' : 'primary'} danger={enabled} className={enabled ? 'fingertip-finger-stop' : undefined}
        disabled={run?.status === 'stopping' || (!enabled && (busy || !ready || invalid || !coordinateReady))}
        onClick={toggle}><Hand size={14}/>{enabled ? '结束指尖模式' : '开启指尖模式'}</InputSettingsAction>
      {(p.canUndo || p.canRedo || p.finishingGesture) && <>
        <InputSettingsAction variant="surface" disabled={!p.canUndo && !p.finishingGesture}
          onClick={() => dispatch({ type: 'undo-drag' })}>撤回拖拽</InputSettingsAction>
        {p.canRedo && <InputSettingsAction variant="surface" disabled={Boolean(run && fingertipRunLive(run))}
          onClick={() => dispatch({ type: 'redo' })}>重做</InputSettingsAction>}
      </>}
    </InputSettingsRow>
    <RunStatus run={run} activity={busy && p.finishingGesture ? '收尾优化中' : undefined}/>
    {issue && <DismissibleNotice role="alert" identity={issue}>{issue}</DismissibleNotice>}
  </InputSettingsStack>;
}
