import {useCallback, useMemo, useRef} from 'react';
import type {PesPathRecord, PesRun} from '../../modeling/pes/contracts';
import {pesPathRecordVersion} from '../../modeling/pes/path-records';
import type {ResultFrameSummary} from '../../results/contracts';
import type {TrajectoryPlotResult} from '../../results/optimization-plot-axis';
import {ProjectUiScope,projectUiSourceIdentity,type useProjectUiScope} from '../../projects/ui-state';
import {OptimizationPlot, type OptimizationPlotExtension} from '../results/OptimizationPlot';
import {PesSelect} from './pes-fields';
import {pesPathEnergyOverlays, pesPathRecordLabel} from './PesPathHistory';
import type {TrajectoryEnergyOverlay} from '../../results/trajectory-energy-extension';
import {ResultsMcpInlinePlotSource} from '../results/results-mcp-context';
import {nebEvidenceFrameIndex,nebStationaryLabel,type NebPathEvidence} from '../../modeling/pes/neb-result';

export interface PesPathEnergyPlotProps {
  request: PesRun['request'];
  record: PesPathRecord;
  records: readonly PesPathRecord[];
  overlays: readonly string[];
  axis: 'bead' | 'arc';
  onAxisChange(axis: 'bead' | 'arc'): void;
  currentFrameId?: string;
  currentConvergence?: ResultFrameSummary['convergence'];
  projectUi?: ReturnType<typeof useProjectUiScope>;
  onView(recordId: string, frameId?: string): void;
  evidence?:NebPathEvidence;
  onDraw?(recordId: string): void;
}

/** Curves consume the retained scalar index. Selecting a point opens the
 * existing structural record through its owner and read lease. */
export function PesPathEnergyPlot(p: PesPathEnergyPlotProps) {
  const {request, records, overlays, axis, currentFrameId, onView, onDraw, onAxisChange, evidence} = p;
  const recordVersion = useMemo(() => pesPathRecordVersion(p.record), [p.record]);
  const record = useMemo(() => p.record, [recordVersion]);
  const singleStationary = evidence?.stationaryPoints.filter(point=>!point.label.startsWith('Int')).length===1;
  const visibleOverlays = records.filter(item => item.id !== record.id && overlays.includes(item.id));
  const retainedOverlays = useRef<{axis: typeof axis; records: readonly PesPathRecord[]; value: TrajectoryEnergyOverlay[]} | undefined>(undefined);
  const previousOverlays = retainedOverlays.current;
  if (!previousOverlays || previousOverlays.axis !== axis || previousOverlays.records.length !== visibleOverlays.length ||
      visibleOverlays.some((item, index) => {
        const previous = previousOverlays.records[index];
        return item.id !== previous.id || item.frames !== previous.frames || item.connections !== previous.connections;
      })) {
    retainedOverlays.current = {axis, records: visibleOverlays,
      value: pesPathEnergyOverlays(visibleOverlays, visibleOverlays.map(item => item.id), axis)};
  }
  const overlayProjection = retainedOverlays.current!.value;
  const result = useMemo<TrajectoryPlotResult>(() => {
    const id = `${request.id}:${record.id}`;
    const frames: ResultFrameSummary[] = record.frames.map((frame, index) => ({
      index, sourceStep: frame.step, time: null, sourceLine: 0, convergence: [], label: frame.status,
      energy: typeof frame.energyHartree === 'number' && Number.isFinite(frame.energyHartree)
        ? {value: frame.energyHartree, unit: 'hartree'} : null,
      energyQuantity: 'electronic',
      ...(typeof frame.bead === 'number' ? {sourcePathImage: frame.bead, pathImage: frame.bead} : {}),
    }));
    return {id: `${id}:stage:neb-path`, jobIndex: 0, kind: 'trajectory', role: 'neb-path', frames,
      source: {id, name: `${record.phase} · Round ${record.step}`, size: 0,
        nativeJobName: request.algorithm}};
  }, [request.id, request.algorithm, record.id, record.phase, record.step, record.frames]);
  const extension = useMemo<OptimizationPlotExtension>(() => {
    const projected = pesPathEnergyOverlays([record], [record.id], axis)[0];
    const xAt=(bead:number)=>projected.points[nebEvidenceFrameIndex(record,bead)]?.x;
    const stationaryMarkers=evidence?.stationaryPoints.map(point=>{
      const sourceIndex=nebEvidenceFrameIndex(record,point.bead);
      return {sourceIndex,label:nebStationaryLabel(point,singleStationary,point.climbingImage||record.frames[sourceIndex]?.climbingImage===true)};
    })
      .filter(marker=>marker.sourceIndex>=0);
    return {
      pathMethod: request.algorithm,
      frameIds: record.frames.map(frame => frame.id),
      axis: {label: axis === 'arc' ? 'Path Length (Å)' : 'Image Index',
        unit: axis === 'arc' ? 'Å' : undefined, coordinates: projected.points.map(point => point.x)},
      gaps: projected.points.flatMap((point, index) => point.breakBefore ? [{beforeIndex: index, x: point.x}] : []),
      markers: stationaryMarkers?.length?stationaryMarkers:projected.points.flatMap((point, sourceIndex) => point.markerLabel ? [{sourceIndex, label: point.markerLabel}] : []),
      xRegions:evidence?.zoomWindows.flatMap(window=>{
        const from=xAt(window.firstBead),to=xAt(window.lastBead);
        return from==null||to==null?[]:[{from,to,label:'峰顶缩窗加密'}];
      }),
      overlays: overlayProjection,
      onSelectOverlay: onView,
      controls: <PesSelect label="路径横轴" value={axis}
        options={{bead: '珠子序号', arc: '累计路径长度 / Å'}}
        onChange={value => onAxisChange(value as 'bead' | 'arc')}/>,
    };
  }, [request.algorithm, record, axis, overlayProjection, onView, onAxisChange,evidence,singleStationary]);
  const matchedIndex = currentFrameId === undefined ? -1 : record.frames.findIndex(frame => frame.id === currentFrameId);
  const currentIndex = matchedIndex < 0 ? undefined : matchedIndex;
  const selectFrame = useCallback((index: number) => {
    const frame = record.frames[index];
    if(frame)onView(record.id, frame.id);
  }, [record.id, record.frames, onView]);
  const drawn = useCallback(() => onDraw?.(record.id), [record.id, onDraw]);
  // Use the same saved figure key the trajectory stage used before curves
  // could display independently of the current structure.
  const plot = <ResultsMcpInlinePlotSource kind="pes-path-energy" collectionId={record.id} runId={request.runIdentity.runId}>
    <OptimizationPlot result={result} currentIndex={currentIndex} onSelectFrame={selectFrame}
    currentConvergence={currentIndex === undefined ? undefined : p.currentConvergence}
    onDraw={drawn} extension={extension} responsive/>
  </ResultsMcpInlinePlotSource>;
  const project = p.projectUi;
  const analysisSource = JSON.stringify([result.source.id, result.source.id, null, result.jobIndex]);
  const summary=evidence&&[
    evidence.initializer==='cfb-enm'?'CFB-ENM':evidence.initializer==='sidpp'?'S-IDPP':evidence.initializer==='fsm'?'FSM':undefined,
    ...evidence.zoomWindows.map(window=>window.beforeBeads&&window.afterBeads
      ?`缩窗加密（${window.beforeBeads}→${window.afterBeads} 珠）`:'缩窗加密'),
    evidence.stationaryPoints.some(point=>point.verificationMode==='full-hessian'&&point.imaginaryCount===1)
      ?'离弦 TS + 完整 Freq':evidence.stationaryPoints.some(point=>point.verificationMode==='lanczos-3mode-check')
        ?'离弦 TS + 三模快检':undefined,
    request.parameters.asneb===true
      ?evidence.stationaryPoints.some(point=>point.label.startsWith('Int'))?'ASNEB（已识别中间体）'
        :evidence.asnebSurvey?'ASNEB（未确认隐式中间体）':'ASNEB（已开启）':undefined,
  ].filter(Boolean);
  return <div data-testid="pes-path-energy-plot" data-record-id={record.id}
    data-phase={record.phase} data-step={record.step} data-record-kind={p.record.kind}>
    <p className="postprocess-note">曲线 {pesPathRecordLabel(p.record)}
      {currentFrameId && currentIndex === undefined ? ' · 当前结构帧属于其他路径记录' : ''}</p>
    {project ? <ProjectUiScope store={project.store} scope={[...project.scope,'analysis-workspace',analysisSource,
      'TrajectoryAnalysisControls',projectUiSourceIdentity({result})]}>{plot}</ProjectUiScope> : plot}
    {summary?.length ? <p className="postprocess-note">已生效：{summary.join(' · ')}</p>:null}
    {evidence?.adjustedEndpoints&&<p className="postprocess-note">端点高于相邻内珠，能垒使用有效松弛基准。可勾选「先精修两端点」复核。</p>}
    {evidence?.stationaryPoints.length ? <ul className="pes-path-stationary" aria-label="路径驻点和能垒">
      {evidence.stationaryPoints.map(point=>{
        const frame=record.frames[nebEvidenceFrameIndex(record,point.bead)];
        const barrier=evidence.segmentBarriers.find(item=>item.peakBead===point.bead);
        const verification=point.verificationMode==='full-hessian'&&point.imaginaryCount!==undefined
          ?`完整 Freq · ${point.imaginaryCount} 个虚频${point.principalImaginaryCm1===undefined?'':` · ${point.principalImaginaryCm1.toFixed(1)} cm⁻¹`}`
          :point.label.startsWith('TS')?(point.verificationMode==='lanczos-3mode-check'?'三模快检':'完整验频未确认'):undefined;
        return <li key={point.bead}>
          <strong>{nebStationaryLabel(point,singleStationary,point.climbingImage||frame?.climbingImage===true)}</strong>
          {barrier&&<span>正向 {barrier.forwardKcalMol.toFixed(2)} · 逆向 {barrier.reverseKcalMol.toFixed(2)} kcal/mol</span>}
          {verification&&<span>{verification}</span>}
        </li>;
      })}
    </ul>:null}
    {evidence?.ociHandoffs.some(outcome=>outcome.status!=='completed')&&
      <p className="postprocess-note">部分离弦精修未收敛，保留路径峰，完整验频未确认。</p>}
  </div>;
}
