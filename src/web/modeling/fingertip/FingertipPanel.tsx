import { useEffect, useState } from 'react';
import { ArrowLeft, Hand, Plus } from 'lucide-react';
import type { Structure } from '../../../core/types';
import { FINGERTIP_PRESETS, fingertipFlexibleConstraints, fingertipFrameRequest, fingertipRunLive, type FingertipAction, type FingertipCard, type FingertipRequest,
  type FingertipRestraint, type FingertipRun, type FingertipSpring, type FingertipState } from '../../../modeling/fingertip/contracts';
import { InputSettingsCard, InputSettingsRow, InputSettingsStack } from '../../InputSettingsFields';
import { InputSettingsAction, InputSettingsCheckbox, InputSettingsLayout } from '../../InputSettingsLayout';
import { DismissibleNotice } from '../../DismissibleNotice';
import OpusInfoBadge from '../../OpusInfoBadge';
import { WorkflowSessionBar } from '../../WorkflowPresentation';
import { FingertipBaseSettings, type FingertipBaseSettingsProps } from './BaseSettingsPanel';
import DeformationPanel from './DeformationPanel';
import FingerModePanel from './FingerModePanel';
import type { SelectedFingertipBond } from './DeformationObjects';
import { AtomicRestraintSettings, CoordinateSettings, FrozenAtomSettings,
  type FingertipObjectFocus, type FingertipObjectRef, type FingertipSharedConstraints, type ObjectSettingsScope } from './ObjectSettings';
import { RunStatus, useInvalidFields, type RequestFingertipSelection } from './forms';
import './panels.css';

export type FingertipCanvasFocus = FingertipObjectFocus;

export interface FingertipPanelTrajectory {
  run: FingertipRun;
  frameIndex: number;
  card?: FingertipCard;
  request?: FingertipRequest;
  selectedFrameReady?: boolean;
  snapshotReady?: boolean;
  nextCard?: FingertipCard;
  onNextCardChange?(value: FingertipCard): void;
  editableParameters?: boolean;
  canContinue?: boolean;
  onContinue?(card?: FingertipCard): void;
  onRecalculate(card?: FingertipCard): void;
  onSnapshot(): void;
  superposePullingMd?: boolean;
  onSuperposePullingMdChange?(enabled: boolean): void;
}

export interface FingertipPanelProps extends Omit<FingertipBaseSettingsProps, 'ownerKey' | 'structure'> {
  structure: Structure;
  state: FingertipState;
  selectedAtomIds: readonly string[];
  onRequestSelection: RequestFingertipSelection;
  dispatch(command: FingertipAction): void;
  canvasFocus?: FingertipCanvasFocus;
  objectPreview?: import('./CanvasGeometry').FingertipObjectPreviewStore;
  sharedConstraints?: FingertipSharedConstraints;
  selectedBond?: SelectedFingertipBond;
  onSelectObject?(ref: FingertipObjectRef): void;
  trajectory?: FingertipPanelTrajectory;
  independentFinger?: boolean;
  levelReadOnly?: boolean;
  onFingerDraftInvalid?(invalid: boolean): void;
  displayedWarning?: string;
  onBack(): void;
}

function activeRun(runs: readonly FingertipRun[], taskId: string) {
  return [...runs].reverse().find(run => run.taskId === taskId && fingertipRunLive(run));
}

function runComputing(run?: FingertipRun) {
  return Boolean(run && (run.status === 'starting' || run.status === 'running' || run.status === 'stopping'));
}

export default function FingertipPanel(p: FingertipPanelProps) {
  const { state, structure, dispatch } = p;
  const [closedTaskId, setClosedTaskId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [constraintsOpen, setConstraintsOpen] = useState(false);
  const [, reportConstraintInvalid] = useInvalidFields();
  const [fingerAdded, setFingerAdded] = useState(() => Boolean(
    p.independentFinger || state.fingerEnabled || state.finishingGesture || state.canUndo ||
    state.runs.some(item => item.operation === 'finger') ||
    state.finger.walls?.length || state.finger.settings.grip.length
  ));
  useEffect(() => {
    if (p.independentFinger || state.fingerEnabled || state.finishingGesture) setFingerAdded(true);
  }, [p.independentFinger, state.fingerEnabled, state.finishingGesture]);
  useEffect(() => { setClosedTaskId(null); }, [state.activeTaskId, p.canvasFocus?.serial]);
  const activeCard = state.cards.find(card => card.id === state.activeTaskId);
  const fingerActive = p.independentFinger || (fingerAdded && state.activeTaskId === state.finger.id);
  const run = activeRun(state.runs, state.activeTaskId) ?? [...state.runs].reverse().find(item => item.taskId === state.activeTaskId);
  const anyLive = state.runs.some(fingertipRunLive);
  const finishingGesture = fingerActive && run?.operation === 'finger' && state.finishingGesture === true;
  const ready = structure.atoms.length > 0 && Boolean(p.electronic.confirmed) && !p.electronic.error && (!p.electronic.disabled || p.levelReadOnly === true);

  // Global 4 constraints (Item 11): unify frozen atoms, frozen coords, atomic springs & coordinate restraints
  const globalFrozen = p.sharedConstraints?.frozenAtomIds ?? activeCard?.frozen ?? state.finger.frozen;
  const globalCoords = p.sharedConstraints?.coordinates ?? [];
  const flexible = fingertipFlexibleConstraints(state, activeCard);
  const globalSprings = p.sharedConstraints?.springs ?? flexible.springs;
  const globalRestraints = p.sharedConstraints?.restraints ?? flexible.restraints;
  const constraintCount = globalFrozen.length + globalCoords.length + globalSprings.length + globalRestraints.length;

  function setGlobalSprings(springs: FingertipSpring[]) {
    dispatch({ type: 'edit-shared-flexible-constraints', constraints: { springs } });
  }
  function setGlobalRestraints(restraints: FingertipRestraint[]) {
    dispatch({ type: 'edit-shared-flexible-constraints', constraints: { restraints } });
  }
  function setGlobalFrozenAtoms(ids: string[]) {
    if (p.sharedConstraints?.onFrozenAtoms) p.sharedConstraints.onFrozenAtoms(ids);
    else {
      dispatch({ type: 'edit-finger', finger: { ...state.finger, frozen: ids } });
      for (const card of state.cards) dispatch({ type: 'edit-card', card: { ...card, frozen: ids } });
    }
  }
  const globalConstraintScope: ObjectSettingsScope = {
    structure, owner: state.activeTaskId || state.finger.id, onRequestSelection: p.onRequestSelection,
    selectedAtomIds: p.selectedAtomIds, disabled: anyLive, onInvalid: reportConstraintInvalid,
    canvasFocus: p.canvasFocus, objectPreview: p.objectPreview, onSelectObject: p.onSelectObject,
  };

  function toggle(taskId: string, collapsed: boolean) {
    if (collapsed) setClosedTaskId(taskId);
    else {
      setClosedTaskId(null);
      if (taskId !== state.activeTaskId) dispatch({ type: 'activate', taskId });
    }
  }
  const expanded = (taskId: string) => (taskId === state.activeTaskId || p.independentFinger && taskId === state.finger.id) && closedTaskId !== taskId;
  const trajectory = p.trajectory?.run.operation !== 'finger' ? p.trajectory : undefined;
  const showStarter = !p.independentFinger && state.cards.length === 0 && !fingerAdded;

  return <aside className="fingertip-settings ui-control-surface" aria-label="指尖建模任务设置">
    <WorkflowSessionBar label="指尖建模" actions={
      <InputSettingsAction variant="surface" className="opus-subpage-back-btn" onClick={p.onBack}><ArrowLeft size={14}/>返回高级建模</InputSettingsAction>
    }/>
    <InputSettingsLayout className="fingertip-settings-layout">
      {trajectory ? <TrajectorySettings p={p} view={trajectory}/> : <>
      <InputSettingsStack kind="cards">
        <FingertipBaseSettings ownerKey={structure.id} structure={structure} level={p.level}
          onLevelChange={p.onLevelChange} electronic={p.electronic} readOnly={p.levelReadOnly}/>
        <InputSettingsCard title={`全局约束与冻结（${constraintCount}）`} className="fingertip-global-constraints" stack
          disclosure={{ collapsed: !constraintsOpen, onChange: collapsed => setConstraintsOpen(!collapsed) }}>
          <div className="opus-responsive-cards fingertip-constraints-grid">
            <FrozenAtomSettings scope={globalConstraintScope} ids={globalFrozen} onChange={setGlobalFrozenAtoms}/>
            {p.sharedConstraints && <CoordinateSettings scope={globalConstraintScope} kind="freeze" frozen={globalCoords}
              onFrozen={p.sharedConstraints.onCoordinate}/>}
            <AtomicRestraintSettings scope={globalConstraintScope} springs={globalSprings} onChange={setGlobalSprings}/>
            <CoordinateSettings scope={globalConstraintScope} kind="restraint" restraints={globalRestraints}
              onRestraints={setGlobalRestraints}/>
          </div>
        </InputSettingsCard>

        {showStarter && <InputSettingsCard title="添加计算卡片" className="fingertip-starter-card" stack>
          <p className="muted-note fingertip-starter-hint">选择要开展的计算卡片（可随时追加多张任务卡）：</p>
          <div className="fingertip-starter-choices">
            <button type="button" className="shared-input-action opus-workflow-cta fingertip-starter-btn" onClick={() => {
              dispatch({ type: 'add-card', mode: 'md' });
            }}>
              <Plus size={14}/><span>受控形变</span><small>MD / 步进拉伸与压缩</small>
            </button>
            <button type="button" className="shared-input-action opus-workflow-cta fingertip-starter-btn" onClick={() => {
              setFingerAdded(true);
              dispatch({ type: 'activate', taskId: state.finger.id });
            }}>
              <Hand size={14}/><span>指尖模式</span><small>实时拖拽与局部松弛</small>
            </button>
          </div>
        </InputSettingsCard>}

        {!p.independentFinger && state.cards.map((card, index) => {
          const active = activeCard?.id === card.id;
          const cardRun = activeRun(state.runs, card.id);
          const title = card.mode ? '受控形变 ' + (index + 1) : '受控形变 · ' + FINGERTIP_PRESETS[card.preset];
          return <InputSettingsCard key={card.id} title={title}
            className={runComputing(cardRun) ? 'is-compute-running' : undefined}
            disclosure={{ collapsed: !expanded(card.id), onChange: collapsed => toggle(card.id, collapsed) }}
            actions={expanded(card.id) && <>
              <InputSettingsAction variant="surface" ariaLabel="移除计算卡片" disabled={Boolean(cardRun)}
                onClick={() => dispatch({ type: 'remove-card', taskId: card.id })}>移除卡片</InputSettingsAction>
            </>}>
            {active && <DeformationPanel key={structure.id + ':' + card.id} structure={structure} card={card}
              selectedAtomIds={p.selectedAtomIds} onRequestSelection={p.onRequestSelection}
              run={run} method={p.level.method} ready={ready} dispatch={dispatch} canvasFocus={p.canvasFocus} objectPreview={p.objectPreview}
              sharedConstraints={p.sharedConstraints} selectedBond={p.selectedBond} onSelectObject={p.onSelectObject} hideConstraints/>}
          </InputSettingsCard>;
        })}

        {(p.independentFinger || fingerAdded) && <InputSettingsCard title="指尖模式"
          className={runComputing(activeRun(state.runs, state.finger.id)) ? 'is-compute-running' : undefined}
          disclosure={{ collapsed: !expanded(state.finger.id), onChange: collapsed => toggle(state.finger.id, collapsed) }}
          actions={!p.independentFinger && !state.fingerEnabled && expanded(state.finger.id) && <InputSettingsAction variant="surface"
            onClick={() => setFingerAdded(false)}>移除卡片</InputSettingsAction>}>
          {fingerActive && <FingerModePanel key={structure.id + ':' + state.finger.id} structure={structure} finger={state.finger}
            selectedAtomIds={p.selectedAtomIds} onRequestSelection={p.onRequestSelection} run={run} ready={ready}
            enabled={state.fingerEnabled} finishingGesture={finishingGesture} canUndo={state.canUndo} canRedo={state.canRedo}
              dispatch={dispatch} sharedConstraints={p.sharedConstraints}
            canvasFocus={p.canvasFocus} objectPreview={p.objectPreview} onSelectObject={p.onSelectObject} onDraftInvalid={p.onFingerDraftInvalid}/>}
          {!fingerActive && state.fingerEnabled && <InputSettingsAction variant="surface" danger className="fingertip-finger-stop"
            onClick={() => dispatch({ type: 'enable-finger', enabled: false })}><Hand size={14}/>结束指尖模式</InputSettingsAction>}
        </InputSettingsCard>}
      </InputSettingsStack>
      {!p.independentFinger && !showStarter && <div className="fingertip-add">
        <button type="button" className="shared-input-action opus-workflow-cta" aria-expanded={adding} onClick={() => setAdding(value => !value)}>
          <Plus size={14}/>添加计算卡片
        </button>
        {adding && <div className="fingertip-add-options" aria-label="添加计算卡片">
          <InputSettingsAction variant="surface" onClick={() => {
            dispatch({ type: 'add-card', mode: 'md' });
            setAdding(false);
          }}>受控形变（MD）</InputSettingsAction>
          <InputSettingsAction variant="surface" onClick={() => {
            dispatch({ type: 'add-card', mode: 'optimize' });
            setAdding(false);
          }}>受控形变（步进优化）</InputSettingsAction>
          {!fingerAdded && <InputSettingsAction variant="surface" onClick={() => {
            setFingerAdded(true);
            dispatch({ type: 'activate', taskId: state.finger.id });
            setAdding(false);
          }}>指尖模式</InputSettingsAction>}
        </div>}
      </div>}
      </>}
      {state.issue && state.issue !== (trajectory?.run ?? run)?.message && state.issue !== p.displayedWarning &&
        <DismissibleNotice role="alert" identity={state.issue}
          onDismiss={() => dispatch({ type: 'dismiss-issue' })}>{state.issue}</DismissibleNotice>}
    </InputSettingsLayout>
  </aside>;
}

function TrajectorySettings({ p, view }: { p: FingertipPanelProps; view: FingertipPanelTrajectory }) {
  const [actualOpen, setActualOpen] = useState(false);
  const [nextOpen, setNextOpen] = useState(false);
  const [invalidDraft, setInvalidDraft] = useState(false);
  const { run } = view;
  const frame = run.frames[view.frameIndex];
  const request = view.request ?? run.segments?.find(segment => segment.id === frame?.segmentId)?.request ?? run.request;
  const card = view.card ?? request.card;
  const live = fingertipRunLive(run);
  const latest = run.frames.at(-1);
  const latestCard = latest && !latest.pendingObservation ? fingertipFrameRequest(run, latest).card : run.request.card;
  const oldHardBoundary = run.operation === 'optimize' && Boolean(
    (!run.request.card?.loadingSchedule && run.request.card?.walls.length) ||
    (!latestCard?.loadingSchedule && latestCard?.walls.length));
  const next = view.nextCard ?? (latest && !latest.pendingObservation ? fingertipFrameRequest(run, latest).card : run.request.card);
  const ready = p.state.selectedRunId === run.id && p.state.selectedFrame === view.frameIndex && view.selectedFrameReady !== false;
  const canContinue = Boolean(latest && !latest.pendingObservation && view.canContinue !== false);
  const { charge, multiplicity } = request;
  const sealedConstraints: FingertipSharedConstraints = {
    frozenAtomIds: request.frozenAtomIds, coordinates: request.constraints, onFrozenAtoms: () => {}, onCoordinate: () => {},
  };
  const common = { structure: request.structure, selectedAtomIds: p.selectedAtomIds, onRequestSelection: p.onRequestSelection,
    method: request.level.method, ready: false, dispatch: p.dispatch, canvasFocus: p.canvasFocus, onSelectObject: p.onSelectObject };
  return <InputSettingsStack kind="cards">
    <FingertipBaseSettings ownerKey={run.id} structure={request.structure} level={request.level} onLevelChange={p.onLevelChange} readOnly
      electronic={{ ...p.electronic, charge, multiplicity, rawText: { charge: String(charge), multiplicity: String(multiplicity) },
        rawInvalid: undefined, error: null, warning: null, confirmed: true }}/>
    <InputSettingsCard title="轨迹操作" className={runComputing(run) ? 'is-compute-running' : undefined} stack>
      <InputSettingsRow variant="actions" className="fingertip-trajectory-actions">
        <InputSettingsAction variant="surface" className="opus-workflow-cta" disabled={!(view.snapshotReady ?? Boolean(frame && ready))} onClick={view.onSnapshot}>创建快照</InputSettingsAction>
        {!live && !oldHardBoundary && <InputSettingsAction variant="surface" className="opus-workflow-cta" disabled={!ready || invalidDraft} onClick={() => view.onRecalculate(next)}>重算</InputSettingsAction>}
        {live && <InputSettingsAction variant="primary" danger className="fingertip-stop-action" disabled={run.status === 'stopping'} onClick={() => p.dispatch({ type: 'stop', runId: run.id })}>停止计算</InputSettingsAction>}
        {!live && !oldHardBoundary && view.onContinue &&
          <InputSettingsAction variant="primary" disabled={!ready || !canContinue || invalidDraft}
            onClick={() => view.onContinue?.(next)}>继续运算</InputSettingsAction>}
      </InputSettingsRow>
      <RunStatus run={run}/>
      {run.operation === 'md' && Boolean(request.card?.loads?.length) && view.onSuperposePullingMdChange && (
        <InputSettingsCheckbox label="叠合显示（拉伸 MD 默认实验室系以防力箭头抖动）"
          checked={Boolean(view.superposePullingMd)} onChange={view.onSuperposePullingMdChange}/>
      )}
      {live && <small className="muted-note">编辑结构请从当前帧创建快照。</small>}
      {!live && oldHardBoundary && <small className="muted-note">此轨迹采用旧硬边界。创建快照后可采用新版软边界。</small>}
    </InputSettingsCard>
    {card && <InputSettingsCard title={`本帧实际设置 · 第 ${view.frameIndex + 1} 帧`} stack
      disclosure={{ collapsed: !actualOpen, onChange: collapsed => setActualOpen(!collapsed) }}>
      <DeformationPanel key={run.id + ':actual:' + (frame?.segmentId ?? '')} {...common} card={card} readOnly
        sharedConstraints={sealedConstraints} frameObjects={frame?.objects}/>
    </InputSettingsCard>}
    {next && !live && !oldHardBoundary && view.onNextCardChange && view.editableParameters !== false && <InputSettingsCard
      title="下次运算参数" stack
      actions={<OpusInfoBadge label="续算与重算取帧说明" items={['续算取末帧，重算取起始帧。下列参数共用。']} align="right"/>}
      disclosure={{ collapsed: !nextOpen, onChange: collapsed => setNextOpen(!collapsed) }}>
      <DeformationPanel key={run.id + ':next'} {...common} card={next}
        onParametersChange={view.onNextCardChange}
        onParametersInvalid={setInvalidDraft}/>
    </InputSettingsCard>}
  </InputSettingsStack>;
}
