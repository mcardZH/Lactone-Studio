import {fingertipDefaults} from '../../../modeling/fingertip/presets';
import { useEffect, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import {
  FINGERTIP_DEFAULT_COUPLING_TIME_FS, FINGERTIP_DEFAULT_HYDROGEN_TREATMENT, FINGERTIP_DEFAULT_INTEGRATION_STEP_FS, FINGERTIP_HYDROGEN_LABELS,
  fingertipRunLive, isFingertipHydrogenTreatment, type FingertipAction, type FingertipCard,
  type FingertipDeformationMode, type FingertipRun,
} from '../../../modeling/fingertip/contracts';
import { removeFingertipGroup, createFingertipGroup } from '../../../modeling/fingertip/presets';
import { fingertipNextObjectColor } from './CanvasGeometry';
import { DismissibleNotice } from '../../DismissibleNotice';
import OpusInfoBadge from '../../OpusInfoBadge';
import { InputSettingsField, InputSettingsNumericControl, InputSettingsRow, InputSettingsStack } from '../../InputSettingsFields';
import InputFactStrip from '../../InputFactStrip';
import { InputSettingsAction } from '../../InputSettingsLayout';
import { BoundarySettings, GroupSettings, newDeformationLoad, newDeformationWall, StepCountField,
  type SelectedFingertipBond } from './DeformationObjects';
import { AtomicRestraintSettings, CoordinateSettings, FrozenAtomSettings, nextObjectName,
  type FingertipSharedConstraints, type ObjectSettingsScope } from './ObjectSettings';
import { AtomField, ChoiceField, DraftSectionCard, NumberField, RunStatus, SeedField, useFieldValidity, useInvalidFields,
  type DraftValidity } from './forms';

interface Props extends Omit<ObjectSettingsScope, 'owner' | 'disabled' | 'onInvalid'> {
  card: FingertipCard;
  sharedConstraints?: FingertipSharedConstraints;
  selectedBond?: SelectedFingertipBond;
  run?: FingertipRun;
  method: string;
  ready: boolean;
  dispatch(command: FingertipAction): void;
  readOnly?: boolean;
  hideConstraints?: boolean;
  onParametersChange?(card: FingertipCard): void;
  onParametersInvalid?(invalid: boolean): void;
}

function defaultProgressCells(card: FingertipCard, stagedMd: boolean) {
  const longestLoad = card.loads.reduce((largest, load) => stagedMd && load.kind === 'constant'
    ? largest : Math.max(largest, Math.abs(load.target)), 0);
  const longest = card.walls.reduce((largest, wall) => Math.max(largest, wall.mode === 'static' ? 0
    : wall.shape === 'sphere' && wall.targetRadius !== undefined ? Math.abs(wall.radius - wall.targetRadius) : Math.abs(wall.travel)), longestLoad);
  return Math.max(1, Math.ceil(longest / 0.1 - 1e-12));
}

const modes: Record<FingertipDeformationMode, string> = { md: '分子动力学（MD）', optimize: '步进优化' };
const objectNames = { group: '拉伸组', plane: '平面墙', sphere: '球形边界' } as const;
const stagedObjectNames = { group: '拉伸组', plane: '平面软边界', sphere: '球形软边界' } as const;
const ignoreValidity: DraftValidity = () => {};

export default function DeformationPanel(p: Props) {
  const { structure, card, selectedAtomIds, sharedConstraints, run, method, ready, dispatch,
    readOnly = false, hideConstraints = false, onParametersChange, onParametersInvalid } = p;
  const parametersOnly = Boolean(onParametersChange);
  const optimize = card.mode === 'optimize';
  const staged = card.loadingSchedule === 'staged-v1';
  const stagedMd = staged && !optimize;
  const [adding, setAdding] = useState(false);
  const [newObject, setNewObject] = useState<string>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [issue, setIssue] = useState('');
  const [invalid, report] = useInvalidFields();
  useEffect(() => { onParametersInvalid?.(invalid); }, [onParametersInvalid, invalid]);
  useEffect(() => () => onParametersInvalid?.(false), [onParametersInvalid]);
  const busy = Boolean(run && fingertipRunLive(run));
  const locked = readOnly || busy;
  const scope: ObjectSettingsScope = { ...p, owner: card.id, disabled: locked, onInvalid: locked ? ignoreValidity : report };
  const frozen = sharedConstraints?.frozenAtomIds ?? card.frozen;
  const routed = card.automaticOptimizer && !locked ? fingertipDefaults(structure,frozen) : card;
  const coordinates = sharedConstraints?.coordinates ?? [];
  const springs = card.springs ?? [];
  const edit = (patch: Partial<FingertipCard>) => {
    const next = { ...card, ...patch };
    if (onParametersChange) onParametersChange(next);
    else dispatch({ type: 'edit-card', card: next });
  };
  const advancesLoad = (load: FingertipCard['loads'][number]) => !stagedMd || load.kind !== 'constant';
  const hasSteppedObjects = card.groups.some(group => card.loads.some(load => load.group === group.id && advancesLoad(load)))
    || card.walls.some(wall => wall.mode !== 'static');
  const stepSettings = optimize || stagedMd && hasSteppedObjects
    ? { value: card.steps ?? defaultProgressCells(card, stagedMd), staged, onChange: (steps: number) => edit({ steps }) }
    : undefined;
  function chooseMode(mode: FingertipDeformationMode) {
    edit({ mode });
  }
  function createObject(kind: keyof typeof objectNames) {
    setIssue('');
    try {
      const color = fingertipNextObjectColor([...card.loads, ...card.walls, ...springs]);
      if (kind === 'group') {
        const group = createFingertipGroup(structure, selectedAtomIds, nextObjectName(card.groups, '拉伸组'));
        const load = { ...newDeformationLoad(group.id, staged ? 'spring' : optimize ? 'displacement' : 'constant', card.loads), color };
        edit({ groups: [...card.groups, group], loads: [...card.loads, load] });
        setNewObject(group.id);
        p.onSelectObject?.({ kind: 'arrow', id: load.id });
      } else if (kind === 'plane' || kind === 'sphere') {
        const wall = { ...newDeformationWall(structure, kind, selectedAtomIds, frozen, card.walls, false, staged), color };
        edit({ walls: [...card.walls, wall] });
        setNewObject(wall.id);
        p.onSelectObject?.({ kind: 'wall', id: wall.id });
      }
      setAdding(false);
    } catch (cause) { setIssue(cause instanceof Error ? cause.message : String(cause)); }
  }
  const hasObjects = Boolean(card.loads.length || card.walls.length || springs.length || card.restraints?.length || frozen.length || coordinates.length);
  const mdNotes = [
    staged && '加载换格或恒力撤除时可能细分积分步，标称步数按总时间和积分步长换算。',
    card.legacyOutputAligned
      ? '旧项目的 1 fs 为积分步长上限，按原记录时刻细分。编辑步长后改用固定步长。'
      : '到达记录时刻的首个实际积分端点会被保留，同一端点只记一次。末步可缩短至指定时长。',
  ];
  const mdSettings = !optimize && <DraftSectionCard title="MD 设置" open={settingsOpen} onToggle={setSettingsOpen}
    actions={!parametersOnly && <OpusInfoBadge label="积分步长与记录说明" items={mdNotes} align="right"/>}>
    <MdSettings card={card} disabled={locked} onInvalid={locked ? ignoreValidity : report} edit={edit} method={method} parametersOnly={parametersOnly}/>
  </DraftSectionCard>;
  return <InputSettingsStack>
    {!parametersOnly && <div className="fingertip-mode-bar">
      <span className="fingertip-mode-label">计算过程</span>
      <div className="opus-segmented-group" role="group" aria-label="计算过程">
        {(['md', 'optimize'] as const).map(mode => (
          <button key={mode} type="button" className="opus-segmented-btn"
            aria-pressed={(card.mode ?? 'md') === mode}
            disabled={locked}
            onClick={() => chooseMode(mode)}>
            {modes[mode]}
          </button>
        ))}
      </div>
    </div>}
    {optimize && !(card.loadingSchedule!=='staged-v1' && card.walls.length) && <InputSettingsRow>
      <ChoiceField label="每格优化器" value={routed.optimizer??'lbfgs'}
        options={{lbfgs:'L-BFGS',fire2:'FIRE2',sqnm:'SQNM',bfgs:'Exp-BFGS',...(structure?.cell?.pbc.some(Boolean)?{'precon-exp':'Exp L-BFGS'}:{}),...(!structure?.cell?.pbc.some(Boolean)?{'tric-rfo':'TRIC-RFO',tric:'TRIC'}:{})}}
        disabled={locked} onChange={optimizer=>edit({optimizer,relax:routed.relax,automaticOptimizer:false})}/>
      <NumberField label="每格最大松弛步数" value={routed.relax??100} max={routed.optimizer==='lbfgs'?15:undefined} unit="步" min={1} integer step={1}
        disabled={locked} onChange={relax=>edit({relax,optimizer:routed.optimizer,automaticOptimizer:false})}/>
    </InputSettingsRow>}
    {staged && mdSettings}
    {!staged && !readOnly && !parametersOnly && <InputSettingsRow>
      <InputSettingsAction variant="surface" className="opus-workflow-cta" disabled={locked} onClick={() => dispatch({type:'upgrade-loading',cardId:card.id})}>采用新版加载</InputSettingsAction>
      <OpusInfoBadge label="新版加载迁移说明" items={['旧版 MD 位移载荷将改为弹簧拉伸，力控边界改为按格移动。采用后可继续编辑。']} align="center"/>
    </InputSettingsRow>}
    {!parametersOnly && !readOnly && <div className="fingertip-add">
        <button type="button" className="shared-input-action opus-workflow-cta" aria-expanded={adding} disabled={locked}
          onClick={() => setAdding(value => !value)}><Plus size={14}/>添加对象</button>
        {adding && <div className="fingertip-add-options" aria-label="添加受控形变对象">
          {Object.entries(staged ? stagedObjectNames : objectNames).map(([key, label]) =>
            <InputSettingsAction key={key} variant="surface" disabled={locked} onClick={() => createObject(key as keyof typeof objectNames)}>{label}</InputSettingsAction>)}
        </div>}
    </div>}
    {card.groups.map(group => {
      const loads = card.loads.filter(load => load.group === group.id);
      return <GroupSettings key={group.id} group={group} loads={loads} scope={scope} optimize={optimize} selectedBond={p.selectedBond}
        requestedOpen={group.id === newObject} parametersOnly={parametersOnly} staged={staged}
        stepSettings={loads.some(advancesLoad) ? stepSettings : undefined}
        onChange={next => edit({ groups: card.groups.map(previous => previous.id === next.id ? next : previous) })}
        onLoadsChange={next => {
          const remaining = new Map(next.map(load => [load.id, load]));
          const loads = card.loads.flatMap(load => {
            if (load.group !== group.id) return [load];
            const replacement = remaining.get(load.id);
            remaining.delete(load.id);
            return replacement ? [replacement] : [];
          });
          edit({ loads: [...loads, ...remaining.values()] });
        }}
        onRemove={readOnly || parametersOnly ? undefined : () => edit(removeFingertipGroup(card, group.id))}/>;
    })}
    {card.walls.map((wall, index) => <BoundarySettings key={wall.id} wall={wall} title={!staged && !wall.name ? `边界 ${index + 1}` : undefined}
      scope={scope} requestedOpen={wall.id === newObject} optimize={optimize} parametersOnly={parametersOnly} staged={staged} stepSettings={stepSettings}
      onChange={next => edit({ walls: card.walls.map(previous => previous.id === next.id ? next : previous) })}
      onRemove={readOnly || parametersOnly ? undefined : () => edit({ walls: card.walls.filter(previous => previous.id !== wall.id) })}/>)}
    {parametersOnly && springs.filter(spring => spring.mode === 'per-atom').map(spring =>
      <AtomField key={spring.id} {...scope} field={spring.id} label={spring.name + ' · 续算作用原子'}
        atomIds={spring.atoms} images={spring.images} onChange={(atoms, images) =>
          edit({springs:springs.map(row => row.id === spring.id ? {...row, atoms, images, referencePositions:undefined} : row)})}/>)}
    {!parametersOnly && !hideConstraints && <>
      <FrozenAtomSettings scope={scope} ids={frozen}
        onChange={sharedConstraints?.onFrozenAtoms ?? (ids => edit({ frozen: ids }))}/>
      {sharedConstraints && <CoordinateSettings scope={scope} kind="freeze" frozen={coordinates}
        onFrozen={sharedConstraints.onCoordinate}/>}
      <AtomicRestraintSettings scope={scope} springs={springs} onChange={next => edit({ springs: next })}/>
      <CoordinateSettings scope={scope} kind="restraint" restraints={card.restraints}
        onRestraints={restraints => edit({ restraints })}/>
    </>}
    {!staged && mdSettings}
    {stepSettings && !hasSteppedObjects && <InputSettingsRow className="fingertip-parameter-row">
      <StepCountField scope={scope} settings={stepSettings}/>
    </InputSettingsRow>}
    {!readOnly && !parametersOnly && <InputSettingsRow variant="actions">
      {busy && run ? <InputSettingsAction variant="primary" danger className="fingertip-stop-action" disabled={run.status === 'stopping'}
          onClick={() => dispatch({ type: 'stop', runId: run.id })}>停止计算</InputSettingsAction>
          : <InputSettingsAction variant="primary" disabled={!ready || invalid || !hasObjects}
            onClick={() => dispatch({ type: optimize ? 'start-optimize' : 'start-md', taskId: card.id })}>计算</InputSettingsAction>}
    </InputSettingsRow>}
    {!readOnly && !parametersOnly && <RunStatus run={run}/>}
    {issue && <DismissibleNotice role="alert" identity={issue}>{issue}</DismissibleNotice>}
  </InputSettingsStack>;
}

function MdSettings({ card, disabled, onInvalid, edit, method, parametersOnly }: {
  card: FingertipCard; disabled: boolean; onInvalid: DraftValidity; edit(patch: Partial<FingertipCard>): void; method: string; parametersOnly: boolean;
}) {
  const fields = { disabled, onInvalid };
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [lengthUnit, setLengthUnit] = useState<'ps' | 'steps'>('ps');
  const thermalStepping = useRef(false);
  const staged = card.loadingSchedule === 'staged-v1';
  const thermostat: NonNullable<FingertipCard['thermostat']> = card.thermostat ?? 'v-rescale';
  const source = { thermostat, temperature: card.temperature };
  const [draft, setDraft] = useState({ source, values: source });
  const thermal = !disabled && draft.source.thermostat === thermostat && draft.source.temperature === card.temperature
    ? draft.values : source;
  const validThermal = ({thermostat,temperature}: typeof source) => Number.isFinite(temperature) &&
    (thermostat === 'v-rescale' ? temperature > 0 : temperature >= 0);
  useFieldValidity(staged && !parametersOnly && !validThermal(thermal), onInvalid);
  function updateThermal(values: typeof source, commit: boolean) {
    setDraft({source, values});
    if (commit && validThermal(values) && (values.temperature !== source.temperature || values.thermostat !== source.thermostat))
      edit(values);
  }
  const stepFs = card.integrationStepFs ?? FINGERTIP_DEFAULT_INTEGRATION_STEP_FS;
  const legacyDuration = <NumberField {...fields} label="持续时间" value={card.duration} unit="ps"
    min={0} exclusive onChange={duration => edit({ duration })}/>;
  const interval = <NumberField {...fields} label="记录间隔" value={card.intervalFs} unit="fs"
    min={0} exclusive onChange={intervalFs => edit({ intervalFs })}/>;
  const count = card.duration * 1000 / stepFs;
  // Multiplying a decimal time back from an integer step count can drift by a few ulps.
  const rounded = Math.round(count);
  const nominalSteps = Math.max(1, Math.abs(count - rounded) <= Number.EPSILON * Math.max(1, count) * 4 ? rounded : Math.ceil(count));
  const timingChoice = lengthUnit === 'ps' ? '总时间' : '标称步数';
  const convertedLabel = lengthUnit === 'ps' ? '标称步数' : '总时间';
  const duration = staged ? <div className="fingertip-duration-bar">
    <NumberField key={lengthUnit} {...fields} label={timingChoice}
      value={lengthUnit === 'ps' ? card.duration : nominalSteps} min={lengthUnit === 'ps' ? 0 : 1} exclusive={lengthUnit === 'ps'}
      integer={lengthUnit === 'steps'} step={lengthUnit === 'ps' ? 0.1 : 1}
      onChange={value => edit({ duration: lengthUnit === 'ps' ? value : value * stepFs / 1000 })}/>
    <select className="fingertip-duration-unit" aria-label="运行长度单位" value={lengthUnit} disabled={disabled}
      onChange={event => setLengthUnit(event.target.value as 'ps' | 'steps')}>
      <option value="ps">ps</option>
      <option value="steps">步</option>
    </select>
    <span className="fingertip-duration-equiv">
      ≈ <output aria-label={convertedLabel}>{lengthUnit === 'ps' ? nominalSteps : Number(card.duration.toFixed(4))}</output> {lengthUnit === 'ps' ? '步' : 'ps'}
    </span>
  </div> : undefined;
  if (parametersOnly) return <InputSettingsStack>
    {duration}
    <InputSettingsRow>{staged ? interval : legacyDuration}</InputSettingsRow>
  </InputSettingsStack>;
  return <InputSettingsStack className="fingertip-md-stack">
    <InputSettingsRow className="shared-input-row-compact fingertip-md-row fingertip-md-row--top">
      {staged && <ChoiceField label="温控" ariaLabel="温控方式" value={thermal.thermostat} options={{'v-rescale':'V-rescale', off:'关闭'}}
        disabled={disabled} onChange={thermostat => updateThermal({...thermal, thermostat}, true)}/>}
      <InputSettingsField label="含氢" controlWidth="select">
        <select aria-label="含氢处理" value={card.hydrogenTreatment ?? FINGERTIP_DEFAULT_HYDROGEN_TREATMENT} disabled={disabled} onChange={event => {
          const choice = event.target.value;
          if (isFingertipHydrogenTreatment(choice) && !(method === 'gfnff' && choice === 'shake-xh')) edit({ hydrogenTreatment: choice });
        }}>
          {Object.entries(FINGERTIP_HYDROGEN_LABELS).map(([choice, label]) =>
            <option key={choice} value={choice} disabled={method === 'gfnff' && choice === 'shake-xh'}>{label}</option>)}
        </select>
      </InputSettingsField>
    </InputSettingsRow>
    <InputSettingsRow className="shared-input-row-compact fingertip-md-row fingertip-md-row--triple">
      {staged ? <div className="fingertip-number" onClickCapture={event => {
          thermalStepping.current = event.target instanceof HTMLElement && event.target.closest('button') !== null;
        }} onClick={() => { thermalStepping.current = false; }} onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.target instanceof HTMLInputElement) {
            event.preventDefault();
            event.target.blur();
          }
        }}>
        <InputSettingsField label={thermal.thermostat === 'off' ? '初始温度' : '目标温度'} unit="K" controlWidth="number"
          caption={thermal.thermostat === 'v-rescale' && thermal.temperature === 0 ? 'V-rescale 温度须大于 0 K。' : undefined}>
          <InputSettingsNumericControl ariaLabel={thermal.thermostat === 'off' ? '初始温度' : '目标温度'}
            value={thermal.temperature} min={0} step={5} disabled={disabled} invalid={!validThermal(thermal)}
            onValue={temperature => updateThermal({...thermal,temperature}, thermalStepping.current)}
            onCommit={temperature => updateThermal({...thermal,temperature}, true)}/>
        </InputSettingsField>
      </div>
        : <NumberField {...fields} label="温度" value={card.temperature} unit="K" min={0} step={5} onChange={temperature => edit({ temperature })}/>}
      <NumberField {...fields} label="积分步长" value={stepFs} unit="fs" min={0} exclusive
        onChange={integrationStepFs => edit({ integrationStepFs })}/>
      {interval}
    </InputSettingsRow>
    <InputSettingsRow className="shared-input-row-compact fingertip-md-row fingertip-md-row--duration">
      {duration}
      {!staged && legacyDuration}
      {staged && <InputFactStrip items={[{ label: '积分器', value: '速度 Verlet' }]}/>}
    </InputSettingsRow>
    {method === 'gfnff' && card.hydrogenTreatment === 'shake-xh' &&
      <small className="muted-note">GFN-FF 使用氢质量 4 amu，X–H 自由。切回支持 X–H 约束的计算级别可恢复此设置。</small>}
    {staged && <DraftSectionCard title="运行细节" open={detailsOpen} onToggle={setDetailsOpen}>
      <InputSettingsRow>
        {thermal.thermostat === 'v-rescale' && <NumberField {...fields} label="温控耦合时间" value={card.thermostatTimeConstantFs ?? FINGERTIP_DEFAULT_COUPLING_TIME_FS}
          unit="fs" min={0} exclusive step={10} onChange={thermostatTimeConstantFs => edit({ thermostatTimeConstantFs })}/>}
        <SeedField {...fields} value={card.seed} onChange={seed => edit({ seed })}/>
      </InputSettingsRow>
    </DraftSectionCard>}
  </InputSettingsStack>;
}
