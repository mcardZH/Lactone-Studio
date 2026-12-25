import { netBoundaryLabel } from '../../../modeling/pes/net-boundaries';
import { netDispersionLabel } from '../../../modeling/pes/dispersion';
import { netSolvationLabel } from '../../../modeling/pes/net-solvation';
import { memo, useCallback, useMemo, useRef, useState } from 'react';
import { XTB_METHOD_LABELS, isXtbMethod } from '../../../core/xtb-capabilities';
import { FINGERTIP_HYDROGEN_LABELS, FINGERTIP_PRESETS, fingertipRunLive, fingertipFrameRef, fingertipFrameRequest, isFingertipHydrogenTreatment, type FingertipAction, type FingertipFrame,
  type FingertipRequest, type FingertipRun, type FingertipState } from '../../../modeling/fingertip/contracts';
import { NET_MODELS, type NetMethod } from '../../../modeling/pes/net-model-settings';
import { useProjectState } from '../../../projects/ui-state';
import { convertEnergy, type EnergyUnit } from '../../../results/energy';
import { formatResultValue, fullPrecisionValue } from '../../../results/numeric-format';
import type { ScientificPlotViewport } from '../../../results/scientific-plot';
import { DismissibleNotice } from '../../DismissibleNotice';
import { InputSettingsCard, InputSettingsField, InputSettingsRow, InputSettingsStack } from '../../InputSettingsFields';
import { InputSettingsAction, InputSettingsLayout } from '../../InputSettingsLayout';
import NumericInput from '../../NumericInput';
import { WorkflowSessionBar } from '../../WorkflowPresentation';
import { EnergyPlotUnit, plotEnergyUnit } from '../../results/EnergyPlotControls';
import ScientificPlot, { type ScientificPlotSeries } from '../../results/ScientificPlot';
import { createFingertipPointProjection, fingertipEnergyText, fingertipPlotSegmentRequests, fingertipTrajectoryPlotSource, framePosition,
  nearestFingertipPlotPoint, sampleFingertipEnergy, useFingertipPlotFrames, type FingertipPlotLine } from './result-presentation';
import { FingertipResponse, type ResultSelectionProps } from './ResponseChart';
import { fingertipFieldNumber } from './forms';
import './panels.css';

type RunProvenance = { head?: unknown; device?: unknown; netSolvation?: unknown; electronicStateMode?: unknown; effectiveCharge?: unknown; effectiveMultiplicity?: unknown;
  requestedHydrogenTreatment?: unknown; effectiveHydrogenTreatment?: unknown; hydrogenAtoms?: unknown };
function observedProvenance(run: FingertipRun | undefined): RunProvenance | undefined {
  if (run && 'provenance' in run && run.provenance && typeof run.provenance === 'object') return run.provenance;
}

function levelLabel(run: FingertipRun, provenance?: RunProvenance, request = run.request) {
  const { level, structure } = request;
  if (isXtbMethod(level.method)) {
    const method = XTB_METHOD_LABELS[level.method];
    return level.solvationModel === 'none' || structure.cell?.pbc.some(Boolean)
      ? method : `${method} · ${level.solvationModel.toUpperCase()}(${level.solvent})`;
  }
  const model = NET_MODELS[level.method as NetMethod];
  const device = typeof provenance?.device === 'string' ? provenance.device : level.device;
  const method = model?.label ?? level.method;
  const head = typeof provenance?.head === 'string' ? provenance.head : undefined;
  return [method, head, device?.toUpperCase()].filter(Boolean).join(' · ');
}

const seriesLabels = { energyHartree: '模型能量', externalEnergyHartree: '外场势能' };
const energyPlotLabels = { energyHartree: 'Model Energy', externalEnergyHartree: 'External Potential Energy' };
type EnergyKey = keyof typeof seriesLabels;
const energyKeys = Object.keys(seriesLabels) as EnergyKey[];
function hasExternalPotential(request: FingertipRequest) {
  const { card } = request;
  const applied = (spring: { stiffness: number; atoms: readonly string[] }) => spring.stiffness > 0 && spring.atoms.length > 0;
  const active = (value: { stiffness: number }) => value.stiffness > 0;
  const softWalls = request.operation === 'md' || request.loadingSchedule === 'staged-v1' || card?.loadingSchedule === 'staged-v1';
  return (request.operation === 'finger' && request.finger?.follow === 'spring' && request.finger.stiffness > 0)
    || request.springs?.some(applied) === true || card?.springs?.some(applied) === true
    || request.restraints?.some(active) === true || card?.restraints?.some(active) === true
    || (softWalls && (request.walls?.some(active) === true || card?.walls.some(active) === true))
    || (request.operation === 'md' && card?.loads.some(load => load.kind === 'spring' ? (load.stiffness ?? 0) > 0
      : load.kind === 'target' && load.force > 0 && load.target !== 0) === true);
}
const inlineFrameLimit = 120;

function frameLabel(frame: FingertipFrame) {
  return frame.index === 0 ? '起始结构' : '第 ' + (frame.index + 1) + ' 帧';
}

function quantity(value: number | null | undefined, unit: string) {
  return value == null || !Number.isFinite(value) ? '—' : formatResultValue(value, 6) + ' ' + unit;
}

function relative(frame: FingertipFrame, start: FingertipFrame, key: EnergyKey, unit: EnergyUnit) {
  const first = start[key], current = frame[key];
  if (frame.energyDefinition !== start.energyDefinition || first == null || current == null) return null;
  return convertEnergy({ value: current - first, unit: 'hartree' }, unit);
}

type EnergyPlotProjectionSettings = {
  operation: FingertipRequest['operation']; unit: EnergyUnit; scale: number; large: boolean;
};

export function createFingertipEnergySeries(key: EnergyKey, { operation, unit, scale, large }: EnergyPlotProjectionSettings,
  includesFrame?: (frame: FingertipFrame) => boolean) {
  let origin: FingertipFrame | undefined;
  let project: ReturnType<typeof createFingertipPointProjection> | undefined;
  return (frames: readonly FingertipFrame[]): FingertipPlotLine | undefined => {
    const first = frames[0];
    if (first?.index !== 0 || relative(first, first, key, unit) === null) return;
    // A live trajectory can replace its placeholder with the first observation.
    if (origin !== first || !project) {
      origin = first;
      const targetUnit = plotEnergyUnit(unit);
      project = createFingertipPointProjection(frame => {
        const comparableAxis = operation === 'finger' || frame.abscissaUnit === first.abscissaUnit;
        const y = comparableAxis && (!includesFrame || includesFrame(frame)) ? relative(frame, first, key, unit) : null;
        const x = operation === 'finger' ? frame.index + 1 : frame.abscissa * scale;
        return { x, y, index: frame.index, readoutId: frame.index + 1,
          label: large ? undefined : `Frame ${frame.index + 1} · ${energyPlotLabels[key]} ${quantity(y, targetUnit)}` };
      });
    }
    const points = project(frames);
    if (includesFrame && !points.hasValues()) return;
    return { id: key, label: energyPlotLabels[key], showPoints: true, points };
  };
}

function axisOf(run: FingertipRun, frame: FingertipFrame) {
  if (run.operation === 'finger') return { label: '帧号', plotLabel: 'Frame', unit: '帧', scale: 1 };
  if (run.operation === 'optimize') return { label: '步进序号', plotLabel: 'Step', unit: '步', scale: 1 };
  const internal = run.request.finger?.follow === 'internal';
  if (frame.abscissaUnit === 'fs') return { label: '时间', plotLabel: 'Time', unit: 'ps', scale: 0.001 };
  if (frame.abscissaUnit === 'degree') return { label: internal ? '累计内坐标变化' : '累计转角',
    plotLabel: internal ? 'Internal Coordinate Change' : 'Rotation', unit: '°', scale: 1 };
  return { label: internal ? '累计内坐标变化' : '累计位移',
    plotLabel: internal ? 'Internal Coordinate Change' : 'Displacement', unit: 'Å', scale: 1 };
}

const coordinateNames = { B: '键长', A: '键角', D: '二面角' };

function FrameCursor({ frames, position, large, onSeek }: {
  frames: readonly FingertipFrame[]; position: number; large: boolean; onSeek(index: number): void;
}) {
  const [draft, setDraft] = useState<string>();
  const requested = frames[position];
  const ordinalText = draft ?? String(requested.index + 1);
  const valid = /^\d+$/.test(ordinalText) && framePosition(frames, Number(ordinalText) - 1) >= 0;
  function seek(index: number) {
    setDraft(undefined);
    onSeek(index);
  }
  function jump() {
    if (valid) seek(Number(ordinalText) - 1);
  }
  return <>
    <InputSettingsRow>
      {large ? <>
        <InputSettingsField label="跳到帧编号" controlWidth="long-number" unit={`/ ${frames.at(-1)!.index + 1}`}>
          <NumericInput aria-label="跳到帧编号" stepper value={ordinalText} min={frames[0].index + 1} max={frames.at(-1)!.index + 1} step={1}
            aria-valuetext={draft === undefined ? frameLabel(requested) : undefined}
            aria-invalid={draft !== undefined && !valid || undefined} onChange={event => setDraft(event.target.value)}
            onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); jump(); } }}/>
        </InputSettingsField>
        <InputSettingsAction variant="surface" disabled={!valid} onClick={jump}>跳转</InputSettingsAction>
      </> : <InputSettingsField label="当前构型帧" controlWidth="select">
        <select aria-label="当前构型帧" value={requested.index} onChange={event => seek(Number(event.target.value))}>
          {frames.map(entry => <option key={entry.index} value={entry.index}>{frameLabel(entry)}</option>)}
        </select>
      </InputSettingsField>}
    </InputSettingsRow>
    <InputSettingsRow variant="actions">
      {large && <InputSettingsAction variant="surface" disabled={position === 0} onClick={() => seek(frames[0].index)}>首帧</InputSettingsAction>}
      <InputSettingsAction variant="surface" disabled={position === 0} onClick={() => seek(frames[position - 1].index)}>上一帧</InputSettingsAction>
      <InputSettingsAction variant="surface" disabled={position >= frames.length - 1} onClick={() => seek(frames[position + 1].index)}>下一帧</InputSettingsAction>
      {large && <InputSettingsAction variant="surface" disabled={position >= frames.length - 1} onClick={() => seek(frames.at(-1)!.index)}>最后一帧</InputSettingsAction>}
    </InputSettingsRow>
  </>;
}

const EnergyChart = memo(function EnergyChart({ frames, runId, request, segments, label, axisUnit, scale, unit, large, live, selected, onSeek, onUnitChange }: {
  frames: readonly FingertipFrame[]; runId: string; request: FingertipRequest; segments?: FingertipRun['segments'];
  label: string; axisUnit?: string; scale: number; unit: EnergyUnit;
  large: boolean; live: boolean; selected?: number; onSeek(index: number): void;
  onUnitChange(unit: EnergyUnit): void;
}) {
  const [width, setWidth] = useState(230);
  const plotFrames = useFingertipPlotFrames(frames, live);
  const [viewport, setViewport] = useState<ScientificPlotViewport | null>(null);
  const updateViewport = useCallback((next: ScientificPlotViewport | null) => {
    setViewport(current => current?.x[0] === next?.x[0] && current?.x[1] === next?.x[1] ? current : next);
  }, []);
  const projectionSettings = useMemo(() => ({ operation: request.operation, scale, unit, large }),
    [request.operation, scale, unit, large]);
  const projectModel = useMemo(() => createFingertipEnergySeries('energyHartree', projectionSettings), [projectionSettings]);
  const startHasPotential = useMemo(() => hasExternalPotential(request), [request]);
  const segmentInputs = useRef<ReadonlyMap<string, FingertipRequest>>(new Map());
  const segmentRequests = useMemo(() => {
    segmentInputs.current = fingertipPlotSegmentRequests(segmentInputs.current, segments);
    return segmentInputs.current;
  }, [segments]);
  const projectExternal = useMemo(() => {
    const potentialBySegment = new Map([...segmentRequests].map(([id, request]) => [id, hasExternalPotential(request)] as const));
    if (startHasPotential || [...potentialBySegment.values()].some(Boolean))
      return createFingertipEnergySeries('externalEnergyHartree', projectionSettings,
        frame => (frame.segmentId ? potentialBySegment.get(frame.segmentId) : undefined) ?? startHasPotential);
  }, [segmentRequests, startHasPotential, projectionSettings]);
  const data = useMemo(() => {
    const model = projectModel(plotFrames), external = projectExternal?.(plotFrames);
    return [model, external].filter(line => line !== undefined);
  }, [plotFrames, projectModel, projectExternal]);
  const xWindow = viewport?.x;
  const plotSeries = useMemo<ScientificPlotSeries[]>(() => data.map(line => ({
    ...line, showPoints: !large, points: large ? sampleFingertipEnergy(line.points, width, xWindow) : line.points.slice(),
  })), [data, large, width, xWindow]);
  const trajectorySource = useMemo(() => fingertipTrajectoryPlotSource(data, large), [data, large]);
  const selectedPoint = selected === undefined ? null : data[0]?.points.byFrame(selected)
    ?? projectModel(frames)?.points.byFrame(selected) ?? null;
  const exportText = useMemo(() => ({ fileName: 'Ester-Studio-fingertip-energy.txt', text: () => fingertipEnergyText(frames) }), [frames]);
  const metadata = useMemo(() => ({
    schema: 'sciyue.fingertip-energy-figure.v1', runId, operation: request.operation, displayUnit: unit,
    frameCount: plotFrames.length, firstFrameIndex: plotFrames[0]?.index, lastFrameIndex: plotFrames.at(-1)?.index,
    referenceEnergyHartree: plotFrames[0]?.energyHartree, referenceEnergyDefinition: plotFrames[0]?.energyDefinition,
  }), [runId, request.operation, unit, plotFrames]);
  const xDomain = useMemo<[number, number] | undefined>(() => {
    if (!data.length) return;
    const first = data[0].points.at(0)?.x, last = data[0].points.at(-1)?.x;
    if (first !== undefined && last !== undefined && first < last) return [first, last];
  }, [data]);
  const resolvePointAtX = useCallback((x: number, visible: readonly string[], window?: readonly [number, number]) =>
    nearestFingertipPlotPoint(data, x, visible, window), [data]);
  const displayUnit = plotEnergyUnit(unit);
  const toolbar = <div className="fingertip-energy-settings">
    <small className="muted-note">相对起始帧</small><EnergyPlotUnit unit={unit} onChange={onUnitChange}/>
  </div>;
  return <div>
    {plotSeries.length ? <ScientificPlot title="Relative Energy" ariaLabel="指尖建模能量变化" xLabel={axisUnit ? label + ' / ' + axisUnit : label}
      yLabel={'ΔE / ' + displayUnit} series={plotSeries} selectedIndex={selected} onSelectIndex={onSeek}
      resolvePointAtX={resolvePointAtX} trajectorySource={trajectorySource} selectedPoint={selectedPoint}
      onDataWidthChange={large ? setWidth : undefined}
      appearanceKey={'fingertip:' + runId} resetKey={runId} responsive height={230} toolbar={toolbar}
      axisContext="fingertip-relative-energy" axisTransforms={{ y: { scale: convertEnergy({ value: 1, unit: 'hartree' }, unit)! } }}
      exportLabel="能量图" exportFileName="Ester-Studio-fingertip-energy"
      onViewportChange={large ? updateViewport : undefined} xDomain={large ? xDomain : undefined} exportText={exportText} metadata={metadata}
      pointReadout={{ kind: 'Frame', xUnit: axisUnit, yUnit: displayUnit }}/>
      : <>{toolbar}<p className="muted-note">起始帧缺少可用能量。</p></>}
  </div>;
});


function frameQuantity(value: number | null | undefined, unit: string) {
  return value == null || !Number.isFinite(value) ? '—' : fingertipFieldNumber(value) + ' ' + unit;
}

function frameRelaxation(frame?: FingertipFrame) {
  return [
    frame?.relaxationStage === 'release' ? '收尾' : undefined,
    frame?.converged === undefined ? undefined : frame.converged ? '已收敛' : '未收敛',
    frame?.steps === undefined ? undefined : frame.steps + ' 步',
  ].filter(Boolean).join(' · ') || '—';
}

function FrameValue({ label, value, title }: { label: string; value: string | number; title?: string }) {
  return <div><dt title={label}>{label}</dt><dd title={title ?? String(value)}>{value}</dd></div>;
}

export default function FingertipResults({ state, dispatch, presentation, waitForPresentation = false, frameReadPending = true, ...selection }: ResultSelectionProps & {
  state: FingertipState;
  dispatch(command: FingertipAction): void;
  presentation?: { runId: string; index: number; frameId?:string; warnings: readonly string[] };
  waitForPresentation?: boolean;
  frameReadPending?: boolean;
}) {
  const [unit, setUnit] = useProjectState<EnergyUnit>('fingertip.energy.unit', 'kcal/mol');
  const run = state.runs.find(entry => entry.id === state.selectedRunId);
  const runProvenance = observedProvenance(run);
  const frames = run?.frames;
  const first = frames?.[0]?.index === 0 ? frames[0] : undefined;
  const axisFrame = first ?? frames?.[0];
  const axis = run && axisFrame ? axisOf(run, axisFrame) : undefined;
  const scale = axis?.scale ?? 1;
  const live = Boolean(run && fingertipRunLive(run));
  const workspacePlayback = selection.workspacePlayback ?? Boolean(selection.requestSelection);
  const md = run?.operation === 'md' ? run.request.card : undefined;
  // Multiple requested time points inside one integration step share a single frame.
  const estimated = md ? Math.ceil(md.duration * 1000 /
    (md.legacyOutputAligned ? md.intervalFs : Math.max(md.intervalFs, md.integrationStepFs ?? md.intervalFs))) + 1 : 0;
  const large = (frames?.length ?? 0) > inlineFrameLimit || live && estimated > inlineFrameLimit;
  const index = frames ? framePosition(frames, state.selectedFrame) : -1;
  const selectedPosition = index >= 0 ? index : 0;
  const requested = frames?.[selectedPosition];
  const observed = presentation?.runId === run?.id ? presentation : undefined;
  const presented = frames && observed ? frames[framePosition(frames, observed.index)] : undefined;
  const frame = waitForPresentation ? observed?.frameId && observed.frameId !== presented?.id ? undefined : presented : requested;
  const waiting = waitForPresentation && requested !== undefined && requested !== frame;
  const actualRequest = run && frame ? fingertipFrameRequest(run,frame) : run?.request;
  const segmentId = run && frame ? fingertipFrameRef(run, frame).segmentId : undefined;
  const segment = segmentId ? run?.segments?.find(item => item.id === segmentId) : undefined;
  const provenance:RunProvenance|undefined = segment ? segment.provenance : runProvenance;
  const effectiveHydrogen = provenance?.effectiveHydrogenTreatment;
  const requestedHydrogen = provenance?.requestedHydrogenTreatment;
  const frameAxis = run && frame ? axisOf(run, frame) : axis;
  const internalCoordinate = actualRequest?.finger?.follow === 'internal' ? actualRequest.finger.coordinate : undefined;

  const sourceDetails: string[] = [];
  const observedAxes = netBoundaryLabel(provenance);
  const dispersion = netDispersionLabel(provenance);
  if (observedAxes) sourceDetails.push(observedAxes);
  if (dispersion) sourceDetails.push(dispersion);
  const solvent = netSolvationLabel(provenance?.netSolvation);
  if (solvent) sourceDetails.push(solvent);
  if (actualRequest) sourceDetails.push('来源 q = ' + actualRequest.charge + ' · M = ' + actualRequest.multiplicity);
  if (run?.backend) sourceDetails.push(run.backend);
  const charge = provenance?.effectiveCharge, multiplicity = provenance?.effectiveMultiplicity;
  const hasActualElectronicState = typeof charge === 'number' && Number.isSafeInteger(charge)
    && typeof multiplicity === 'number' && Number.isSafeInteger(multiplicity) && multiplicity > 0;
  if (provenance?.electronicStateMode === 'trained-state') {
    // Earlier OrbMol-v2 receipts used this fallback without recording the evaluated q/M.
    if (actualRequest?.level.method !== 'orbmol-v2') sourceDetails.push('运行电子态为模型训练态');
    else if (!hasActualElectronicState) sourceDetails.push('早期记录缺少实际求值电子态');
  }
  if (hasActualElectronicState) sourceDetails.push('实际求值 q = ' + charge + ' · M = ' + multiplicity);
  if (run?.operation === 'md' && provenance?.hydrogenAtoms !== 0 && isFingertipHydrogenTreatment(effectiveHydrogen)) {
    const requested = isFingertipHydrogenTreatment(requestedHydrogen) && requestedHydrogen !== effectiveHydrogen
      ? '（请求 ' + FINGERTIP_HYDROGEN_LABELS[requestedHydrogen] + '）' : '';
    sourceDetails.push('实际含氢处理 ' + FINGERTIP_HYDROGEN_LABELS[effectiveHydrogen] + requested);
  }
  const displayUnit = plotEnergyUnit(unit);
  const title = run?.request.card ? (run.operation === 'optimize' ? '受控形变 · 步进优化' : '受控形变 · MD') : '指尖模式';
  const dispatchRef = useRef(dispatch); dispatchRef.current = dispatch;
  const runId = run?.id;
  const framesRef = useRef(frames); framesRef.current = frames;
  const seek = useCallback((next: number) => {
    const current = framesRef.current;
    if (runId && current && framePosition(current, next) >= 0) dispatchRef.current({ type: 'seek', runId, index: next });
  }, [runId]);

  return <aside className="fingertip-results ui-control-surface" aria-label="轨迹与能量">
    <WorkflowSessionBar label="轨迹与能量"/>
    <InputSettingsLayout className="fingertip-results-layout">
      <InputSettingsStack kind="cards">
        <InputSettingsCard title="结构帧" testId="fingertip-frame-readout" stack actions={run && requested && <small className="fingertip-frame-status" role="status">
          {waiting && frameReadPending ? '读取帧' : ''}
        </small>}>
          {!workspacePlayback && (state.runs.length > 1 || !run && state.runs.length > 0) && <InputSettingsRow><InputSettingsField label="运行记录" controlWidth="select">
            <select aria-label="运行记录" value={run?.id ?? ''} onChange={event => {
              const target = state.runs.find(item => item.id === event.target.value);
              const recent = target?.frames.at(-1);
              if (target && recent) dispatch({ type: 'seek', runId: target.id, index: recent.index });
            }}>
              {!run && <option value="">选择运行</option>}
              {state.runs.map((item, i) => <option key={item.id} value={item.id} disabled={!item.frames.length}>
                {i + 1} · {item.request.card ? FINGERTIP_PRESETS[item.request.card.preset] : '指尖模式'} · {levelLabel(item, observedProvenance(item))}
              </option>)}
            </select>
          </InputSettingsField></InputSettingsRow>}
          {run && <div className="fingertip-result-source"><strong>{title}</strong><small>{levelLabel(run, provenance, actualRequest)}</small></div>}
          {actualRequest && <small className="muted-note fingertip-frame-source" title={sourceDetails.join('\n')}>{sourceDetails.join(' · ')}</small>}
          {run && requested && frames ? <>
            {!workspacePlayback && <FrameCursor key={run.id} frames={frames} position={selectedPosition} large={large} onSeek={seek}/>}

            {frameAxis && <dl className="fingertip-frame-values">
              <FrameValue label={frameAxis.label} value={!frame ? '—' : run.operation === 'md'
                ? frameQuantity(frame.abscissa * frameAxis.scale, frameAxis.unit) : run.operation === 'finger' ? frame.index + 1 : frame.abscissa}/>
              {internalCoordinate && <FrameValue label={'实测' + coordinateNames[internalCoordinate]}
                value={frameQuantity(frame?.measures?.internalValue, internalCoordinate === 'B' ? 'Å' : '°')}/>}
              {run.operation === 'md'
                ? <FrameValue label="本段积分步数" value={frameQuantity(frame?.steps, '步')}/>
                : <FrameValue label="几何松弛" value={frameRelaxation(frame)}/>}
              {energyKeys.map(key => <FrameValue key={key} label={'相对' + seriesLabels[key]}
                value={frameQuantity(frame && first && relative(frame, first, key, unit), displayUnit)}/>)}
              {energyKeys.map(key => {
                const value = frame?.[key];
                const available = value != null && Number.isFinite(value);
                return <FrameValue key={'raw.' + key} label={seriesLabels[key] + '（原始）'}
                  value={available ? fingertipFieldNumber(value, 8) + ' Eₕ' : '—'}
                  title={available ? fullPrecisionValue(value) + ' Eₕ' : undefined}/>;
              })}
            </dl>}
            {!workspacePlayback && <InputSettingsAction variant="surface" disabled={waiting || !frame || fingertipRunLive(run)} onClick={() => {
              if (frame) dispatch({ type: 'adopt', runId: run.id, index: frame.index });
            }}>采用当前构型</InputSettingsAction>}
          </> : <p className="muted-note">{run ? '等待可用结构帧。' : '当前任务暂无轨迹。'}</p>}
        </InputSettingsCard>
        {run && requested && axis && frames && <InputSettingsCard title="能量变化" testId="fingertip-energy-card" stack>
          <EnergyChart key={run.id} frames={frames} runId={run.id} request={run.request} segments={run.segments}
            label={axis.plotLabel} axisUnit={run.operation === 'md' ? axis.unit : undefined}
            scale={scale} unit={unit} onUnitChange={setUnit} large={large} live={live} selected={frame?.index} onSeek={seek}/>
        </InputSettingsCard>}
        {run && observed?.warnings.length ? <DismissibleNotice identity={run.id + ':' + observed.index}>
          <div>{observed.warnings.join(' ')}</div>
          <InputSettingsAction variant="surface" disabled={waiting}
            onClick={() => dispatch({ type: 'retry-frame-bonds' })}>重试成键</InputSettingsAction>
        </DismissibleNotice> : null}
        {run && frames?.length && workspacePlayback ? <FingertipResponse key={run.id} {...selection}
          run={run} frame={frame} large={large} live={live} dispatch={dispatch} onSeek={seek}/> : null}
      </InputSettingsStack>
    </InputSettingsLayout>
  </aside>;
}
