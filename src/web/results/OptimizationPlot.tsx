import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ResultFrameSummary } from '../../results/contracts';
import type { PesFrame } from '../../modeling/pes/contracts';
import { buildEnergySeries, convertEnergy, defaultFrameEnergyDisplay, type EnergyReference, type EnergySeries,type EnergyUnit } from '../../results/energy';
import type {OptimizationEnergyDisplay} from '../../results/scientific-plot-editing';
import { pathNodeFrames, type CoordinateTrace } from '../../results/scientific-analysis';
import { plotSourceFrameIndex as sourceFrame, trajectoryDisplayAxis, trajectoryEnergyPlotText, trajectoryPlotKind, type TrajectoryPlotSourceAxis, type TrajectoryPlotResult } from '../../results/optimization-plot-axis';
import { confirmedStageCiFrame, confirmedStageTsFrame } from '../../results/trajectory-stages';
import { useProjectState } from '../../projects/ui-state';
import ScientificPlot, { type ScientificPlotProps } from './ScientificPlot';
import {ScientificDataTable} from './ScientificDataTable';
import {InputSettingsAccordionItem} from '../InputSettingsLayout';
import type { ScientificPlotPoint, ScientificPlotSeries, ScientificPlotViewport } from '../../results/scientific-plot';

export const DENSE_OPTIMIZATION_PLOT_THRESHOLD = 600;

/** Lossless pixel-column min/max envelope decimation for dense trajectories.
 * Always retains segment endpoints, gaps, landmark labels (TS/CI/Origin), and
 * exact per-bucket min/max extrema in chronological order. */
export function decimateOptimizationPoints(
  points: readonly ScientificPlotPoint[],
  maxBuckets = 360,
): ScientificPlotPoint[] {
  if (points.length <= DENSE_OPTIMIZATION_PLOT_THRESHOLD || maxBuckets < 16) return [...points];
  const validIndices: number[] = [];
  let minX = Infinity, maxX = -Infinity;
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    if (pt.y !== null && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
      validIndices.push(i);
      if (pt.x < minX) minX = pt.x;
      if (pt.x > maxX) maxX = pt.x;
    }
  }
  if (validIndices.length <= maxBuckets * 2) return [...points];
  const spanX = maxX - minX;
  const keep = new Uint8Array(points.length);
  // Retain gaps, labeled landmarks, and contiguous segment boundaries.
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    const valid = pt.y !== null && Number.isFinite(pt.x) && Number.isFinite(pt.y);
    if (!valid || pt.markerLabel) {
      keep[i] = 1;
      continue;
    }
    const prev = points[i - 1], next = points[i + 1];
    const prevValid = prev !== undefined && prev.y !== null && Number.isFinite(prev.x) && Number.isFinite(prev.y) && prev.segment === pt.segment;
    const nextValid = next !== undefined && next.y !== null && Number.isFinite(next.x) && Number.isFinite(next.y) && next.segment === pt.segment;
    if (!prevValid || !nextValid) keep[i] = 1;
  }
  const bucketMinIdx = new Int32Array(maxBuckets).fill(-1);
  const bucketMaxIdx = new Int32Array(maxBuckets).fill(-1);
  const bucketMinY = new Float64Array(maxBuckets).fill(Infinity);
  const bucketMaxY = new Float64Array(maxBuckets).fill(-Infinity);
  for (let k = 0; k < validIndices.length; k++) {
    const i = validIndices[k];
    const pt = points[i];
    const b = spanX > 0
      ? Math.min(maxBuckets - 1, Math.max(0, Math.floor(((pt.x - minX) / spanX) * maxBuckets)))
      : Math.min(maxBuckets - 1, Math.floor((k / validIndices.length) * maxBuckets));
    const y = pt.y!;
    if (y < bucketMinY[b]) { bucketMinY[b] = y; bucketMinIdx[b] = i; }
    if (y > bucketMaxY[b]) { bucketMaxY[b] = y; bucketMaxIdx[b] = i; }
  }
  for (let b = 0; b < maxBuckets; b++) {
    if (bucketMinIdx[b] >= 0) keep[bucketMinIdx[b]] = 1;
    if (bucketMaxIdx[b] >= 0) keep[bucketMaxIdx[b]] = 1;
  }
  const result: ScientificPlotPoint[] = [];
  for (let i = 0; i < points.length; i++) if (keep[i]) result.push(points[i]);
  return result;
}

function buildDenseOptimizationSource(seriesList: readonly ScientificPlotSeries[]): {
  trajectorySource: NonNullable<ScientificPlotProps['trajectorySource']>;
  resolvePointAtX: NonNullable<ScientificPlotProps['resolvePointAtX']>;
} {
  const bySeries = new Map<string, {
    bySourceId: Map<string, ScientificPlotPoint>;
    valid: ScientificPlotPoint[];
    sortedByX: ScientificPlotPoint[];
  }>();
  for (const line of seriesList) {
    const bySourceId = new Map<string, ScientificPlotPoint>();
    const valid: ScientificPlotPoint[] = [];
    for (let row = 0; row < line.points.length; row++) {
      const pt = line.points[row];
      const sid = pt.sourceId ?? String(pt.index ?? row);
      bySourceId.set(sid, pt);
      if (pt.y !== null && Number.isFinite(pt.x) && Number.isFinite(pt.y)) valid.push(pt);
    }
    const sortedByX = [...valid].sort((a, b) => a.x - b.x);
    bySeries.set(line.id, { bySourceId, valid, sortedByX });
  }
  const lowerBoundX = (arr: readonly ScientificPlotPoint[], target: number) => {
    let lo = 0, hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (arr[mid].x < target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const inRange = (pt: ScientificPlotPoint, range: ScientificPlotViewport) =>
    pt.y !== null && pt.x >= range.x[0] && pt.x <= range.x[1] && pt.y >= range.y[0] && pt.y <= range.y[1];
  return {
    trajectorySource: {
      dense: true,
      pointById: (seriesId, sourceId) => bySeries.get(seriesId)?.bySourceId.get(sourceId),
      pointNear(x, y, spanX, spanY, visibleSeries, range) {
        if (!(spanX > 0 && spanY > 0)) return undefined;
        let best: { id: string; point: ScientificPlotPoint } | undefined;
        let bestDist = 1;
        for (const id of visibleSeries) {
          const entry = bySeries.get(id);
          if (!entry?.sortedByX.length) continue;
          const arr = entry.sortedByX;
          const start = lowerBoundX(arr, Math.max(range.x[0], x - spanX));
          const maxX = Math.min(range.x[1], x + spanX);
          for (let i = start; i < arr.length && arr[i].x <= maxX; i++) {
            const pt = arr[i];
            if (pt.y === null || pt.y < range.y[0] || pt.y > range.y[1]) continue;
            const d = Math.hypot((pt.x - x) / spanX, (pt.y - y) / spanY);
            if (d <= bestDist) { bestDist = d; best = { id, point: pt }; }
          }
        }
        return best;
      },
      pointAtY(y, visibleSeries, range, current) {
        let best: ScientificPlotPoint | undefined;
        let bestDelta = Infinity;
        for (const id of visibleSeries) {
          const entry = bySeries.get(id);
          if (!entry) continue;
          for (const pt of entry.valid) {
            if (!inRange(pt, range)) continue;
            const delta = Math.abs(pt.y! - y);
            if (delta < bestDelta || (delta === bestDelta && best && Math.abs((pt.index ?? 0) - (current ?? 0)) < Math.abs((best.index ?? 0) - (current ?? 0)))) {
              bestDelta = delta; best = pt;
            }
          }
        }
        return best;
      },
      move(key, visibleSeries, range, current) {
        let best: ScientificPlotPoint | undefined;
        for (const id of visibleSeries) {
          const entry = bySeries.get(id);
          if (!entry) continue;
          const candidates = entry.valid.filter(pt => pt.index !== undefined && inRange(pt, range));
          if (!candidates.length) continue;
          let picked: ScientificPlotPoint | undefined;
          if (key === 'Home') picked = candidates[0];
          else if (key === 'End') picked = candidates[candidates.length - 1];
          else if (key === 'ArrowRight') picked = candidates.find(pt => pt.index! > (current ?? -1)) ?? candidates[candidates.length - 1];
          else {
            for (let i = candidates.length - 1; i >= 0; i--) {
              if (candidates[i].index! < (current ?? Infinity)) { picked = candidates[i]; break; }
            }
            picked ??= candidates[0];
          }
          if (picked && (!best || (key === 'ArrowLeft' || key === 'End' ? picked.index! > best.index! : picked.index! < best.index!))) best = picked;
        }
        return best;
      },
    },
    resolvePointAtX(x, visibleSeries, xRange) {
      let best: ScientificPlotPoint | undefined;
      let bestDx = Infinity;
      for (const id of visibleSeries) {
        const entry = bySeries.get(id);
        if (!entry?.sortedByX.length) continue;
        const arr = entry.sortedByX;
        const start = lowerBoundX(arr, xRange[0]);
        const end = lowerBoundX(arr, xRange[1] + Number.EPSILON);
        if (start >= end) continue;
        let idx = lowerBoundX(arr, x);
        if (idx < start) idx = start;
        if (idx >= end) idx = end - 1;
        const candidates = idx > start ? [arr[idx - 1], arr[idx]] : [arr[idx]];
        for (const pt of candidates) {
          if (pt.x < xRange[0] || pt.x > xRange[1]) continue;
          const dx = Math.abs(pt.x - x);
          if (dx < bestDx) { bestDx = dx; best = pt; }
        }
      }
      return best;
    },
  };
}
import { AnalysisTaskLayout } from './AnalysisTaskLayout';
import { EnergyPlotUnit, EnergyPlotZero, energyPlotUnits,plotEnergyUnit } from './EnergyPlotControls';
import {settingEnum,settingText} from './analysis-mcp-settings';
import {objectSchema} from '../mcp/types';
import { decimalEnergyValue, energySummaryValue } from '../../results/numeric-format';
import {projectTrajectoryEnergyOverlays,type TrajectoryEnergyGap,type TrajectoryEnergyOverlay} from '../../results/trajectory-energy-extension';
import {usePlotFigure, type PlotFigureRecord} from './scientific-plot-figure';
import type {NativeMcpSettings} from './results-mcp-context';
import './OptimizationPlot.css';
import './TrajectoryAnalysisControls.css';

export interface OptimizationPlotProps {
  result: TrajectoryPlotResult; currentIndex?: number; onSelectFrame(index: number): void;
  currentConvergence?: ResultFrameSummary['convergence'];
  onSeriesChange?(series: EnergySeries): void; responsive?: boolean;
  onDraw?(): void;
  coordinateTrace?: CoordinateTrace | null;
  scanOrdinal?: boolean;
  axisControl?: ReactNode;
  scanAxisSettings?:NativeMcpSettings;
  extension?: OptimizationPlotExtension;
}
export type {OptimizationEnergyDisplay} from '../../results/scientific-plot-editing';

const cellTraces = {
  energyHartree: ['能量','Eh'],
  enthalpyEv: ['焓','eV'],
  fmaxEvAng: ['最大受力','eV/Å'],
  smaxGpa: ['最大活动应力','GPa'],
  volumeAng3: ['晶胞体积','Å³'],
} as const;
type CellTrace = keyof typeof cellTraces;
type CellSample = Pick<PesFrame,'step'|'energyHartree'|'latticeParams'|'volumeAng3'|'pressureGpa'|'smaxGpa'|'enthalpyEv'|'fmaxEvAng'>;

export function CellOptimizationPlot({sourceId,frames,selected,onSelect}:{
  sourceId:string;frames:readonly CellSample[];selected?:number;onSelect?(index:number):void;
}) {
  const [trace,setTrace]=useState<CellTrace>('energyHartree');
  const [label,unit]=cellTraces[trace];
  const series=useMemo<readonly ScientificPlotSeries[]>(()=>[{
    id:trace,label,kind:'line',points:frames.map((row,index)=>({x:row.step,y:row[trace]??null,index})),
  }],[frames,trace,label]);
  const first=frames[0],last=frames.at(-1);
  if(!first||!last)return null;
  const display=(value:number|undefined)=>value===undefined?'—':Number(value.toPrecision(7)).toString();
  const measurements = ([
    ['a','Å'],['b','Å'],['c','Å'],['alpha','°'],['beta','°'],['gamma','°'],
  ] as const).map(([key,unit],index)=>({key,label:['a','b','c','α','β','γ'][index],unit,
    from:first.latticeParams?.[key],to:last.latticeParams?.[key]}));
  return <AnalysisTaskLayout variant="card" title="变晶收敛" ariaLabel="变晶收敛曲线" className="cell-opt-result" retainCollapsedResults>
    <label><span>曲线指标</span><select aria-label="变晶曲线指标" value={trace}
      onChange={event=>setTrace(event.target.value as CellTrace)}>
      {Object.entries(cellTraces).map(([key,[label]])=><option key={key} value={key}>{label}</option>)}
    </select></label>
    <ScientificPlot appearanceKey={`cell-opt:${sourceId}:${trace}`} title={label} xLabel="优化步"
      yLabel={`${label} / ${unit}`} series={series} selectedIndex={selected} onSelectIndex={onSelect}
      exportFileName={`Ester-Studio-cell-opt-${trace}`}
      exportText={{fileName:`Ester-Studio-cell-opt-${trace}.txt`,text:
        [`step\t${trace}\t${unit}`,...frames.map(row=>`${row.step}\t${row[trace]??''}`)].join('\n')}}
      testId="cell-opt-scientific-plot" height={240}/>
    <dl className="cell-opt-result-values" aria-label="初始与当前晶格参数">
      {[...measurements,{key:'volume',label:'体积',unit:'Å³',from:first.volumeAng3,to:last.volumeAng3},
        {key:'pressure',label:'压强',unit:'GPa',from:first.pressureGpa,to:last.pressureGpa}].map(row=>
        <div key={row.key}><dt>{row.label}</dt><dd>{display(row.from)} → {display(row.to)} {row.unit}</dd></div>)}
    </dl>
  </AnalysisTaskLayout>;
}
export interface OptimizationPlotExtension {
  overlays?:readonly TrajectoryEnergyOverlay[];
  gaps?:readonly TrajectoryEnergyGap[];
  axis?:TrajectoryPlotSourceAxis;
  controls?:ReactNode;
  display?:OptimizationEnergyDisplay;
  onDisplayChange?(value:OptimizationEnergyDisplay):void;
  onSelectOverlay?(seriesId:string,frameId:string):void;
  frameIds?:readonly string[];
  markers?: readonly { sourceIndex:number; label:string }[];
  xRegions?: ScientificPlotProps['xRegions'];
  scanPointNumbers?: boolean;
  pathMethod?: string;
  irc?: { downhill: boolean; exploration: boolean; originIsTs?: boolean };
}
const plotIdentity = (result: TrajectoryPlotResult) => `trajectory-energy:${result.id}:${result.jobIndex ?? 0}`;

function optimizationTitle(kind: ReturnType<typeof trajectoryPlotKind>, pathMethod?: string, relaxedScan?: boolean) {
  const method = pathMethod === 'ci-neb' ? 'CI-NEB' : pathMethod === 'fsm' ? 'FSM' : pathMethod === 'de-gsm' ? 'DE-GSM' : pathMethod === 'se-gsm' ? 'SE-GSM' : 'NEB';
  return { optimization: 'Optimization Energy', scan: relaxedScan ? 'Relaxed Potential Energy Scan' : 'Potential Energy Scan',
    irc: 'IRC Energy Profile', neb: `${method} Energy Profile`, trajectory: 'Trajectory Energy' }[kind];
}

export function OptimizationPlot(props:OptimizationPlotProps) {
  const {extension,responsive,result}=props;
  const cellFrames=useMemo(()=>result.frames.some(frame=>frame.cellOptimization)?result.frames.map(frame=>({
    step:frame.sourceStep??frame.index,energyHartree:convertEnergy(frame.energy,'hartree'),...frame.cellOptimization,
  })):undefined,[result.frames]);
  const scope = plotIdentity(result);
  const [savedDisplay] = useProjectState<OptimizationEnergyDisplay>('energy.display', defaultFrameEnergyDisplay, scope);
  const record = usePlotFigure(scope);
  const startingDisplay = useRef<{scope: string; value: OptimizationEnergyDisplay} | undefined>(undefined);
  const initial = startingDisplay.current?.scope === scope ? startingDisplay.current.value : extension?.display ?? savedDisplay;
  const display = record.figure.energy ?? initial;
  const displayChange = useRef(extension?.onDisplayChange);
  displayChange.current = extension?.onDisplayChange;
  useEffect(() => {if (startingDisplay.current?.scope === scope || record.figure.energy) displayChange.current?.(display);}, [scope, display]);
  const updateDisplay = (value: Partial<OptimizationEnergyDisplay>) => {
    startingDisplay.current = {scope, value: initial};
    record.replace(previous => ({...previous, energy: {...(previous.energy ?? initial), ...value}}));
  };
  const ircNotice = extension?.irc?.downhill ? '实线为实际计算的下坡轨迹，虚线是同一条轨迹的镜像。' :
    extension?.irc?.exploration ? '多个虚模，本次为路径探索。' : undefined;
  const kind = extension?.pathMethod ? 'neb' : trajectoryPlotKind(result);
  if(cellFrames)return <CellOptimizationPlot key={result.id} sourceId={result.id} frames={cellFrames}
    selected={result.frames.findIndex(frame=>frame.index===props.currentIndex)}
    onSelect={index=>{const frame=result.frames[index];if(frame)props.onSelectFrame(frame.index);}}/>;
  const cardTitle = { optimization: '优化能量', scan: 'SCAN 能量曲线', irc: 'IRC 能量路径', neb: '路径能量曲线', trajectory: '能量曲线' }[kind];
  return <AnalysisTaskLayout variant="card" title={cardTitle} className={`trajectory-energy-task${responsive ? ' optimization-plot-responsive' : ''}`} ariaLabel="计算能量曲线" retainCollapsedResults
    headerActions={ircNotice && <InputSettingsAccordionItem itemKey="irc-notice" title="IRC 路径说明" className="pes-local-failures"><div role="note"><p>{ircNotice}</p></div></InputSettingsAccordionItem>}>
    <OptimizationPlotBody key={scope} {...props} display={display} updateDisplay={updateDisplay} record={record}/>
  </AnalysisTaskLayout>;
}

function OptimizationPlotBody({result,currentIndex,currentConvergence,onSelectFrame,onSeriesChange,onDraw,responsive=false,coordinateTrace,scanOrdinal=false,axisControl,scanAxisSettings,extension,display,updateDisplay,record}:
  OptimizationPlotProps&{display:OptimizationEnergyDisplay;updateDisplay(value:Partial<OptimizationEnergyDisplay>):void;record:PlotFigureRecord}) {
  const {unit,relative,reference,zeroPoint}=display;
  const [selectingZero, setSelectingZero] = useState(false);
  const kind = extension?.pathMethod ? 'neb' : trajectoryPlotKind(result);
  const scan = kind === 'scan', irc = kind === 'irc';
  const nodeLayer = !result.stages?.length && (kind === 'irc' || kind === 'scan') && result.frames.some(frame => frame.pathNode !== undefined);
  const plottedFrames = useMemo(() => nodeLayer ? pathNodeFrames(result.frames) : result.frames, [result, nodeLayer]);
  const frameIds = extension?.frameIds;
  const stage = result.stages?.length === 1 ? result.stages[0] : undefined;
  const stageCi = confirmedStageCiFrame(result, stage), stageTs = confirmedStageTsFrame(result, stage);
  const title = optimizationTitle(kind, extension?.pathMethod ?? (stageCi === undefined ? undefined : 'ci-neb'),
    extension?.scanPointNumbers || !!result.scientific?.scanCoordinates?.length);
  const sourceMarks = extension?.markers;
  const marks = useMemo(() => {
    const found = new Map<number, string>();
    const markedTs = irc ? plottedFrames.filter(frame => frame.pathDirection === 'ts') : [];
    const origin = stageTs ?? (markedTs.length === 1 ? markedTs[0].index : undefined);
    for (const frame of plottedFrames) {
      const explicit = sourceMarks?.find(mark => mark.sourceIndex === sourceFrame(frame));
      if (explicit) found.set(frame.index, explicit.label);
      else if (frame.index === stageCi) found.set(frame.index, 'CI');
      else if (irc && frame.index === origin) {
        found.set(frame.index, extension?.irc?.originIsTs === false || extension?.irc?.downhill || extension?.irc?.exploration ? 'IRC Origin' : 'TS');
      }
    }
    return found;
  }, [plottedFrames, sourceMarks, stageCi, stageTs, irc, extension?.irc]);
  const firstMark = (label: string) => {
    const matching = [...marks].filter(([, mark]) => mark === label);
    return matching.length === 1 ? matching[0][0] : undefined;
  };
  const tsIndex = firstMark('TS') ?? firstMark('IRC Origin'), ciIndex = firstMark('CI');
  const referenceFrame = reference === 'current' ? currentIndex ?? -1 : 0;
  const referenceFrameIndex = reference === 'ts' ? tsIndex : reference === 'ci' ? ciIndex :
    reference === 'point' && zeroPoint && !zeroPoint.overlay
      ? plottedFrames.find(frame => (frameIds?.[sourceFrame(frame)] ?? sourceFrame(frame)) === zeroPoint.frameId)?.index : undefined;
  const overlayReference = zeroPoint?.overlay;
  const externalReference = reference === 'point' && overlayReference
    ? extension?.overlays?.find(overlay => overlay.id === overlayReference.seriesId)?.points.find(point => point.frameId === zeroPoint.frameId)?.energy ?? overlayReference.energy
    : undefined;
  const series = useMemo(() => buildEnergySeries(plottedFrames, { unit, relative, reference, currentIndex: referenceFrame, referenceFrameIndex, externalReference }),
    [plottedFrames, unit, relative, reference, referenceFrame, referenceFrameIndex, externalReference]);
  useEffect(() => { onSeriesChange?.(series); }, [onSeriesChange, series]);
  const forward = irc && plottedFrames.some(frame => frame.pathDirection === 'forward');
  const reverse = irc && plottedFrames.some(frame => frame.pathDirection === 'reverse');
  const downhill = irc && !!extension?.irc?.downhill && !(forward && reverse) && (forward || reverse);
  const direction = downhill ? 'Downhill IRC' : forward && reverse ? 'Bidirectional IRC' : forward ? 'Forward IRC' : reverse ? 'Reverse IRC' : undefined;
  const chart = useMemo(() => {
    const axis = trajectoryDisplayAxis(result, plottedFrames, { supplied: extension?.axis, coordinateTrace, scanOrdinal,
      scanPointNumbers: extension?.scanPointNumbers, symmetricIrc: irc && (forward && reverse || downhill) });
    const gapPoint = (gap: TrajectoryEnergyGap): ScientificPlotPoint => ({
      x: scan && !axis.physical ? gap.scanPoint ?? NaN : coordinateTrace ? NaN : gap.x ?? NaN, y: null, label: gap.label,
    });
    const gapsByIndex = new Map<number, ScientificPlotPoint[]>();
    for (const gap of extension?.gaps ?? []) {
      const rows = gapsByIndex.get(gap.beforeIndex) ?? [];
      rows.push(gapPoint(gap));
      gapsByIndex.set(gap.beforeIndex, rows);
    }
    const unitLabel = plotEnergyUnit(unit);
    const points = series.points.flatMap((point, i) => {
      const frame = plottedFrames[i], readoutId = sourceFrame(frame) + 1;
      const markerLabel = marks.get(frame.index);
      const value: ScientificPlotPoint = {
        x: axis.coordinates[i] ?? NaN, y: point.value, index: point.index, readoutId, markerLabel,
        segment: frame.pathDirection === 'ts' ? undefined : frame.pathDirection,
        label: `选择帧 ${readoutId}，能量 ${point.value ?? '缺失'} ${unitLabel}`,
        tooltip: `Frame ${readoutId}${markerLabel ? ` · ${markerLabel}` : ''} · Step ${point.sourceStep ?? '—'} · ${point.value ?? '—'} ${unitLabel}`,
      };
      const gaps = gapsByIndex.get(sourceFrame(frame));
      return gaps ? [...gaps, value] : [value];
    });
    for (const gap of extension?.gaps ?? []) if (gap.beforeIndex >= result.frames.length) points.push(gapPoint(gap));
    if (extension?.irc && points.every(point => Number.isFinite(point.x))) points.sort((a, b) => a.x - b.x);
    return { points, axis, hasEnergy: points.some(point => point.y !== null && Number.isFinite(point.x)) };
  }, [plottedFrames, series, result, coordinateTrace, scan, scanOrdinal, unit, extension?.axis, extension?.gaps, extension?.scanPointNumbers,
    extension?.irc, irc, forward, reverse, downhill, marks]);
  const overlay=useMemo(()=>projectTrajectoryEnergyOverlays(extension?.overlays??[],series,result.frames.length),[extension?.overlays,series,result.frames.length]);
  const rawPlotSeries = useMemo<ScientificPlotSeries[]>(() => [
    { id: 'energy', label: downhill ? 'Calculated Downhill Path' : 'Energy', points: chart.points },
    ...overlay.series,
    ...(downhill ? [{ id: 'downhill-mirror', label: 'Mirrored Downhill Path', dashed: true,
      points: chart.points.map(point => ({ x: -point.x, y: point.y })).reverse() }] : []),
  ], [chart.points, overlay.series, downhill]);
  const denseChart = chart.points.length > DENSE_OPTIMIZATION_PLOT_THRESHOLD;
  const plotSeries = useMemo<ScientificPlotSeries[]>(() => {
    if (!denseChart) return rawPlotSeries;
    return rawPlotSeries.map(line => line.points.length > DENSE_OPTIMIZATION_PLOT_THRESHOLD
      ? { ...line, points: decimateOptimizationPoints(line.points) }
      : line);
  }, [denseChart, rawPlotSeries]);
  const denseSource = useMemo(() => denseChart ? buildDenseOptimizationSource(rawPlotSeries) : undefined, [denseChart, rawPlotSeries]);
  const pointByIndex = useMemo(() => {
    const map = new Map<number, EnergySeries['points'][number]>();
    for (const pt of series.points) map.set(pt.index, pt);
    return map;
  }, [series.points]);
  const chartPointByIndex = useMemo(() => {
    const map = new Map<number, ScientificPlotPoint>();
    for (const pt of chart.points) if (pt.index !== undefined && !map.has(pt.index)) map.set(pt.index, pt);
    return map;
  }, [chart.points]);
  const onSelectFrameRef = useRef(onSelectFrame);
  onSelectFrameRef.current = onSelectFrame;
  const onSelectOverlayRef = useRef(extension?.onSelectOverlay);
  onSelectOverlayRef.current = extension?.onSelectOverlay;
  const selectPoint = useCallback((index: number) => {
    const point = overlay.picks.get(index);
    if (point) onSelectOverlayRef.current?.(point.seriesId, point.frameId);
    else onSelectFrameRef.current(index);
  }, [overlay.picks]);
  const zeroFromPoint = useCallback((point: ScientificPlotPoint): OptimizationEnergyDisplay['zeroPoint'] => {
    if (point.index === undefined) return;
    const other = overlay.picks.get(point.index);
    const frame = result.frames[point.index];
    if (other?.energy) {
      return {
        frameId: other.frameId, overlay: { seriesId: other.seriesId, energy: other.energy, frameNumber: other.frameNumber },
      };
    }
    if (frame?.energy) return { frameId: frameIds?.[sourceFrame(frame)] ?? sourceFrame(frame) };
  }, [overlay.picks, result.frames, frameIds]);
  const updateDisplayRef = useRef(updateDisplay);
  updateDisplayRef.current = updateDisplay;
  const setZeroFromPoint = useCallback((point: ScientificPlotPoint) => {
    const zeroPoint = zeroFromPoint(point);
    if (!zeroPoint) return;
    updateDisplayRef.current({ relative: true, reference: 'point', zeroPoint });
    setSelectingZero(false);
  }, [zeroFromPoint]);
  const selected = currentIndex === undefined ? undefined : pointByIndex.get(currentIndex);
  const selectedPlotPoint = currentIndex === undefined ? undefined : chartPointByIndex.get(currentIndex);
  const hasAnyEnergy = useMemo(() => plottedFrames.some(frame => convertEnergy(frame.energy, unit) !== null), [plottedFrames, unit]);
  const hasMissingEnergy = useMemo(() => series.points.some(point => point.value === null), [series.points]);
  const plotMetadata = useMemo(() => ({
    schema: 'sciyue.optimization-figure.v1',
    source: result.source,
    jobIndex: result.jobIndex,
    display: { unit, relative, reference, referenceIndex: series.referenceIndex, referenceValue: series.referenceValue, zeroPoint },
    range: { start: 0, end: result.frames.length - 1, stride: 1 },
    plottedFrameIndices: plottedFrames.map(item => item.index),
    frameIds: extension?.frameIds,
    overlays: extension?.overlays,
    gaps: extension?.gaps,
    missingIndices: series.points.filter(point => point.value === null).map(point => point.index),
    scope: '完整结果',
    pathLayer: nodeLayer ? 'last-printed-per-node' : 'all-frames',
  }), [result.source, result.jobIndex, result.frames.length, unit, relative, reference, series.referenceIndex, series.referenceValue, series.points, zeroPoint, plottedFrames, extension?.frameIds, extension?.overlays, extension?.gaps, nodeLayer]);
  const frame = currentIndex === undefined ? undefined : result.frames[currentIndex], convergence = currentConvergence ?? frame?.convergence ?? [];
  const rawCurrent = frame?.energy ? convertEnergy(frame.energy, unit) : null;
  const currentValue = selected ? selected.value : rawCurrent === null || relative && series.referenceValue === null ? null : rawCurrent - (relative ? series.referenceValue! : 0);
  const precision = decimalEnergyValue;
  const tsLabel = tsIndex !== undefined && marks.get(tsIndex) === 'IRC Origin' ? 'IRC 起点' : 'TS';
  const referenceNames = { first: '首帧', last: '末帧', min: '最低能量', max: '最高能量', current: '当前帧', ts: tsLabel, ci: 'CI 节点', point: '选定点' };
  const referenceSource = series.referenceIndex === null ? undefined : result.frames[series.referenceIndex];
  const referenceFrameNumber = referenceSource ? sourceFrame(referenceSource) + 1 : reference === 'point' ? overlayReference?.frameNumber : undefined;
  const referenceTarget = referenceFrameNumber === undefined ? '未知' : `帧 ${referenceFrameNumber}`;
  const text = () => trajectoryEnergyPlotText(series, chart.axis, scan || irc || kind === 'neb' || !!extension?.axis)
    +(extension?.frameIds?'\n来源\t帧\tFrame ID\n'+plottedFrames.map(frame=>[result.id,frame.index+1,extension.frameIds?.[frame.sourceFrameIndex??frame.index]??''].join('\t')).join('\n')+'\n':'')
    +(extension?.gaps?.length?'\n缺口\t横坐标\t能量\n'+extension.gaps.map(gap=>[gap.label??'未连接',
      (scan && !chart.axis.physical ? gap.scanPoint : coordinateTrace ? null : gap.x) ?? '', ''].join('\t')).join('\n')+'\n':'')
    +(overlay.series.length?'\n'+overlay.text:'');
  const hasChart = chart.hasEnergy || overlay.series.some(line => line.points.some(point => point.y !== null && Number.isFinite(point.x)));
  const drawCallback = useRef(onDraw);
  drawCallback.current = onDraw;
  useEffect(() => { if (hasChart) drawCallback.current?.(); }, [hasChart, result.id, result.frames]);
  const hasEnergy = (frame?: ResultFrameSummary) => frame !== undefined && convertEnergy(frame.energy, unit) !== null;
  const choices = [
    { value: 'first', label: referenceNames.first, disabled: !hasAnyEnergy },
    { value: 'last', label: referenceNames.last, disabled: !hasAnyEnergy },
    { value: 'min', label: referenceNames.min },
    { value: 'max', label: referenceNames.max },
    { value: 'current', label: referenceNames.current, disabled: !selected || !hasEnergy(frame) },
    ...(tsIndex === undefined ? [] : [{ value: 'ts', label: tsLabel, disabled: !hasEnergy(result.frames[tsIndex]) }]),
    ...(ciIndex === undefined ? [] : [{ value: 'ci', label: referenceNames.ci, disabled: !hasEnergy(result.frames[ciIndex]) }]),
  ];
  const toolbar = <>
    <EnergyPlotUnit unit={unit} onChange={next => updateDisplay({ unit: next })}/>
    <EnergyPlotZero value={relative ? reference : 'original'} choices={choices} canSelect={hasChart} selecting={selectingZero}
      pointLabel={reference === 'point' ? referenceTarget : undefined}
      onChange={next => {
        setSelectingZero(next === 'pick');
        if (next === 'original') updateDisplay({ relative: false, zeroPoint: undefined });
        else if (choices.some(choice => choice.value === next)) updateDisplay({ relative: true, reference: next as EnergyReference, zeroPoint: undefined });
      }}/>
    {axisControl}
    {extension?.controls && <span className="scientific-plot-control-group">{extension.controls}</span>}
  </>;
  const axisContext = coordinateTrace ? `scan:${coordinateTrace.kind}:${coordinateTrace.atomIndices.join(',')}` : chart.axis.label;
  const unitLabel = plotEnergyUnit(unit);
  return <>
    {currentIndex !== undefined && <div className="trajectory-energy-readout"><p className="trajectory-current-energy">帧 {currentIndex + 1} / {result.frames.length} · {currentValue === null ? '能量缺失' : `${relative ? 'ΔE' : 'E'} ${energySummaryValue(currentValue,unit)} ${unit}`}{!selected && nodeLayer ? ' · 点内迭代帧（未入节点曲线）' : ''}</p>
    {currentValue !== null && <InputSettingsAccordionItem itemKey="full-energy" title="完整值" className="trajectory-energy-full-value"><span className="trajectory-energy-copy-value" aria-label="当前能量完整值" title="选择并复制完整数值" onCopy={event=>{event.clipboardData.setData('text/plain',precision(currentValue));event.preventDefault();}}>{precision(currentValue)}</span><span> {unit}</span></InputSettingsAccordionItem>}</div>}
    {hasChart ? <ScientificPlot appearanceKey={plotIdentity(result)} figureRecord={record} toolbar={toolbar} title={title} xLabel={chart.axis.label} yLabel={`${relative ? 'Relative Energy' : 'Energy'} / ${unitLabel}`} series={plotSeries} selectedIndex={currentIndex} selectedPoint={denseChart ? (selectedPlotPoint ?? null) : undefined} trajectorySource={denseSource?.trajectorySource} resolvePointAtX={denseSource?.resolvePointAtX} onSelectIndex={selectPoint}
      mcpConfigurations={scanAxisSettings?{'scan-axis':scanAxisSettings}:undefined}
      xRegions={extension?.xRegions}
      mcpConfiguration={{schema:objectSchema({unit:settingEnum(energyPlotUnits),zero:settingEnum(['original',...choices.filter(choice=>!choice.disabled).map(choice=>choice.value),'point']),
        seriesId:settingText,pointIndex:{type:'integer',minimum:0}}),
        read:()=>({kind:'trajectory-energy',unit,zero:relative?reference:'original',zeroPoint,referenceIndex:series.referenceIndex,referenceValue:series.referenceValue}),
        apply(values){
          if(selectingZero)throw new Error('请先结束轨迹曲线的交互式零点选择。');
          const patch=values as {unit?:EnergyUnit;zero?:EnergyReference|'original';seriesId?:string;pointIndex?:number};
          const target=patch.zero??(patch.pointIndex===undefined?undefined:'point');
          if((patch.pointIndex!==undefined||patch.seriesId!==undefined)&&target!=='point')throw new Error('仅点参考使用曲线和点编号。');
          const point=patch.pointIndex===undefined?undefined:rawPlotSeries.find(row=>row.id===(patch.seriesId??'energy'))?.points[patch.pointIndex];
          const reference=target==='point'&&point?zeroFromPoint(point):undefined;
          if(target==='point'&&!reference)throw new Error('当前轨迹或对照曲线没有此点的已归属能量。');
          updateDisplay({...(patch.unit===undefined?{}:{unit:patch.unit}),...(target===undefined?{}:target==='original'?{relative:false,zeroPoint:undefined}:
            {relative:true,reference:target,zeroPoint:reference})});
        }}}
      pointReadout={{ kind: 'Frame', xUnit: chart.axis.unit, yUnit: unitLabel }} selectingZero={selectingZero} onSetZeroPoint={setZeroFromPoint}
      axisContext={axisContext} axisTransforms={{ y: { scale: convertEnergy({ value: 1, unit: 'hartree' }, unit)!, offset: relative ? -(series.referenceValue ?? 0) : 0 } }}
      responsive={responsive} xDomain={chart.axis.range} integerXAxis={!chart.axis.physical} resetKey={`${result.id}:${nodeLayer}`} testId="optimization-energy-svg" ariaLabel={`作业 ${(result.jobIndex??0)+1} · ${relative ? '相对' : '原始'}能量，单位${unit}；点击曲线横向位置选择结构帧`}
      exportLabel="能量图"
      exportFileName={`Ester-Studio-opt-energy-job-${(result.jobIndex ?? 0) + 1}`} exportText={{ fileName: `Ester-Studio-energy-job-${(result.jobIndex ?? 0) + 1}.txt`, text }}
      metadata={plotMetadata}/>
      : <><div className="optimization-plot-options">{toolbar}</div><p className="optimization-plot-empty">{relative && series.referenceValue === null ? '参考帧没有可换算能量；请选择其他参考。' : '没有已确认单位的目标能量；结构帧仍可浏览。'}</p></>}
    {direction && <p className="optimization-plot-note" data-irc-direction={direction}>{direction}</p>}
      {(hasMissingEnergy||!!extension?.gaps?.length) && <p className="optimization-plot-note">缺失或未知单位的能量保持空缺，曲线不跨缺项连线。</p>}
      {nodeLayer && <p className="optimization-plot-note">各节点最后已打印帧，不代表该点收敛。</p>}
    {chart.axis.status && <p className="optimization-plot-note" role="status">{chart.axis.status}</p>}
    {currentIndex !== undefined && <InputSettingsAccordionItem itemKey="frame-convergence" title={`当前帧收敛指标 · ${frame?.label ?? `步 ${frame?.sourceStep ?? '未知'}`}`} className="analysis-task-section optimization-convergence">
      {convergence.length>0&&<ScientificDataTable title="当前帧收敛指标" hideTitle fillWidth projection={{
        columns:['指标','值','阈值','满足','单位'].map((label,index)=>({key:String(index),label})),
        rows:convergence.map(item=>({key:item.label,cells:[item.label,String(item.value??'未知'),
          String(item.threshold??'未知'),item.converged===null?'未知':item.converged?'YES':'NO',item.unit??'未知']})),
      }}/>}
      {!convergence.length && <p className="optimization-plot-note">当前帧未输出收敛判据。</p>}
    </InputSettingsAccordionItem>}
  </>;
}
