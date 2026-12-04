import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {ProjectUiScope,ProjectNativeDetailsBoundary,useProjectUiScope,useProjectUiRestored,projectUiSourceIdentity} from '../../projects/ui-state';
import {loadAnalysisProjectSnapshot,notifyAnalysisProjectStateChanged,useAnalysisProjectSnapshot} from '../../projects/analysis-state';
import type { Structure } from '../../core/types';
import type {MeasurementRecord} from '../../core/modeling/contracts';
import {coordinateAnnotation} from '../modeling/coordinate-annotations';
import { inputSelectionIndices } from '../../core/input-selection';
import { confirmCoordinateSelection } from '../../modeling/application/coordinate-selection';
import type { TrajectoryResult } from '../../results/contracts';
import { trajectoryPlotAxis, trajectoryPlotKind } from '../../results/optimization-plot-axis';
import { traceInternalCoordinate, trajectoryScanDefinition, type CoordinateTrace } from '../../results/scientific-analysis';
import InteractiveSelectionField, { SelectionAddButton, SelectionRemoveButton } from '../InteractiveSelectionField';
import { assertAnalysisSelectionPort, type AnalysisSelectionPort } from '../analysis-selection-intent';
import CoordinatePlot from './CoordinatePlot';
import { OptimizationPlot,type OptimizationPlotExtension } from './OptimizationPlot';
import { AnalysisTaskLayout, AnalysisTaskSection } from './AnalysisTaskLayout';
import {ResultsMcpInlinePlotSource} from './results-mcp-context';
import {objectSchema} from '../mcp/types';
import './TrajectoryAnalysisControls.css';

export interface TrajectoryAnalysisControlsProps {
  result: TrajectoryResult; currentIndex: number; structure: Structure | null; active: boolean;
  frameReady?: boolean;
  snapshotOwner?: { documentId: string; analysisId: string };
  /** Native workflow content stays inside the shared trajectory panel. */
  extension?: { controls?:ReactNode; energyPlot?:ReactNode; plot?:OptimizationPlotExtension; details?:ReactNode };
  capturePort?: AnalysisSelectionPort;
  /** Confirmed display definitions only; parent scopes these to its current ready frame. */
  onCoordinateAnnotations?(records:readonly MeasurementRecord[]):void;
  onSeek(index: number): void; onPause(): void; onError(message: string): void;
}
interface TraceEntry { id: string; trace: CoordinateTrace }
interface TraceSnapshot { entries: TraceEntry[]; scanX: string; defaultTrace: CoordinateTrace | null; editor: boolean }
const traceId = (trace: Pick<CoordinateTrace, 'kind' | 'atomIndices'>) => `${trace.kind}:${trace.atomIndices.join(',')}`;
const traceLabel = (trace: CoordinateTrace) => `${{ B: '键长', A: '键角', D: '二面角' }[trace.kind]} (${trace.atomIndices.map(index => index + 1).join(', ')}) / ${trace.unit === 'angstrom' ? 'Å' : '°'}`;

export {trajectoryScanDefinition};

/** Shared ordered-selection validation followed only by source geometry reads; no store or QM operation. */
export async function traceTrajectorySelection(result: TrajectoryResult, structure: Structure, atomIds: readonly string[], signal?: AbortSignal, isCurrent: () => boolean = () => true): Promise<CoordinateTrace | null> {
  if (!isCurrent() || signal?.aborted) return null;
  const selection = confirmCoordinateSelection(structure, atomIds);
  const indices = inputSelectionIndices(result.initialStructure, atomIds);
  if (indices.some((index, i) => result.initialStructure.atoms[index].element !== structure.atoms[selection.atoms[i] - 1]?.element)) throw new Error('分析原子与来源结构不对应。');
  const trace = await traceInternalCoordinate(result, selection.type, indices, signal);
  return isCurrent() && !signal?.aborted ? trace : null;
}

function TrajectoryAnalysisControlsInner(p: TrajectoryAnalysisControlsProps) {
  // The traces describe the whole trajectory in this analysis panel. The
  // current playback cursor only indexes a value within each trace.
  const snapshotKey=`controls:coordinate-traces:${projectUiSourceIdentity({result:p.result,metadata:{documentId:p.snapshotOwner?.documentId},ownerId:p.snapshotOwner?.analysisId})}`;
  const restored=useProjectUiRestored();
  const [restoredKey,setRestoredKey]=useState<string>();
  const restoring=restored&&restoredKey!==snapshotKey;
  const [traceOwner, setTraceOwner] = useState(p.result);
  const [editor, setEditor] = useState(false);
  const [entries, setEntries] = useState<TraceEntry[]>([]), [scanX, setScanX] = useState('source');
  const [defaultTrace, setDefaultTrace] = useState<CoordinateTrace | null>(null), [tracing, setTracing] = useState(false);
  const [traceFailure,setTraceFailure]=useState<{result:TrajectoryResult;message:string}>();
  const scan = trajectoryPlotKind(p.result) === 'scan';
  const firstOrigin=p.result.frames[0]?.pesOrigin;
  const pathOrigin=firstOrigin?.recordId&&p.result.frames.every(frame=>frame.pesOrigin?.recordId===firstOrigin.recordId&&
    frame.pesOrigin?.runId===firstOrigin.runId)?firstOrigin:undefined;
  const nativeScanAxis = useMemo(() => scan && trajectoryPlotAxis(p.result, p.result.frames).physical, [p.result, scan]);
  const scanDefinition=useMemo(()=>scan?trajectoryScanDefinition(p.result):null,[scan,p.result]);
  const mounted = useRef(true), traceController = useRef<AbortController | null>(null), defaultController = useRef<AbortController | null>(null);
  const latest = useRef(p); latest.current = p;
  const source = useRef(p.result); if (source.current !== p.result) { traceController.current?.abort(); defaultController.current?.abort(); source.current = p.result; }
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; traceController.current?.abort(); defaultController.current?.abort(); }; }, []);
  useEffect(() => {
    setTraceOwner(p.result); setEntries([]);
    setScanX(value => value === 'ordinal' && traceOwner.id === p.result.id ? value : 'source');
    setDefaultTrace(null); setEditor(false); setTracing(false);
  }, [p.result]);
  useEffect(() => { if (!p.active) { traceController.current?.abort(); defaultController.current?.abort(); setEditor(false); setTracing(false); } }, [p.active]);
  const restoreTrace=(saved:TraceSnapshot)=>{
    setEntries(saved.entries);setScanX(saved.scanX);setDefaultTrace(saved.defaultTrace);setEditor(saved.editor);setTraceOwner(p.result);setTracing(false);
  };
  useAnalysisProjectSnapshot(snapshotKey,()=>({entries,scanX,defaultTrace,editor}),restoreTrace,p.onError,()=>null);
  const legacyRead=useMemo(()=>({started:false}),[snapshotKey,p.result]);
  const currentLegacyRead=useRef(legacyRead);currentLegacyRead.current=legacyRead;
  useEffect(()=>{
    if(!restoring||!p.active||p.frameReady===false||legacyRead.started)return;
    legacyRead.started=true;
    // Older projects keyed these snapshots by the visible frame. Use the
    // restored frame's entry only when the panel has no trajectory entry.
    const legacyKey=`controls:coordinate-traces:${projectUiSourceIdentity({result:p.result,currentIndex:latest.current.currentIndex})}`;
    const current=()=>mounted.current&&currentLegacyRead.current===legacyRead&&latest.current.result===p.result;
    void loadAnalysisProjectSnapshot<TraceSnapshot>(snapshotKey).then(saved=>{
      if(saved===undefined&&current())return loadAnalysisProjectSnapshot<TraceSnapshot>(legacyKey);
    }).then(saved=>{
      if(!current())return;
      if(saved)restoreTrace(saved);
      setRestoredKey(snapshotKey);
    },error=>{
      if(!current())return;
      setRestoredKey(snapshotKey);
      latest.current.onError(error instanceof Error?error.message:'内坐标统计恢复失败。');
    });
  },[snapshotKey,restoring,p.active,p.frameReady,p.result,legacyRead]);
  useEffect(() => {
    if (restoring || !p.active || traceOwner === p.result && defaultTrace || nativeScanAxis) return;
    const definition = scanDefinition; if (!definition) return;
    const result = p.result, controller = new AbortController(); defaultController.current = controller;
    void traceInternalCoordinate(result, definition.kind, definition.atomIndices, controller.signal).then(trace => {
      if (mounted.current && latest.current.result === result && latest.current.active && !controller.signal.aborted) {
        setDefaultTrace(trace);notifyAnalysisProjectStateChanged();
      }
    }).catch(error => {
      if(controller.signal.aborted||!mounted.current||latest.current.result!==result||!latest.current.active)return;
      const message=error instanceof Error?error.message:'扫描坐标读取失败。';
      setTraceFailure({result,message});latest.current.onError(message);
    });
    return () => { controller.abort(); if (defaultController.current === controller) defaultController.current = null; };
  }, [p.result,p.active,defaultTrace,traceOwner,restoring,nativeScanAxis,scanDefinition]);
  const visibleEntries = traceOwner === p.result ? entries : [];
  useEffect(()=>{
    p.onCoordinateAnnotations?.(traceOwner===p.result?entries.flatMap((entry,index)=>{
      const atomIds=entry.trace.atomIndices.map(atomIndex=>p.result.initialStructure.atoms[atomIndex]?.id);
      return atomIds.every((id):id is string=>typeof id==='string')
        ?[coordinateAnnotation({type:entry.trace.kind,atomIds},`trajectory:${p.result.id}:${entry.id}`,`内坐标${index+1}`,p.result.id)]:[];
    }):[]);
    return()=>p.onCoordinateAnnotations?.([]);
  },[p.result,traceOwner,entries,p.onCoordinateAnnotations]);
  const scanAxis = scan && traceOwner === p.result ? scanX : 'source';
  const override = scan && scanAxis !== 'ordinal' ? scanAxis === 'source'
    ? traceOwner === p.result ? defaultTrace : null
    : visibleEntries.find(entry => entry.id === scanAxis)?.trace ?? null : null;
  const sourceScanAxis = nativeScanAxis || scan && Boolean(traceOwner === p.result && defaultTrace);
  const currentFailure=traceFailure?.result===p.result?traceFailure.message:undefined;
  const sourceState=sourceScanAxis?'ready':scanDefinition&&!currentFailure?'preparing':'unavailable';
  const axisOptions=['ordinal',...(sourceState!=='unavailable'?['source']:[]),...visibleEntries.map(entry=>entry.id)];
  const effectiveAxis=scanAxis==='source'&&!sourceScanAxis?'ordinal':scanAxis;
  const chooseScanAxis=(value:string)=>{
    if(value===scanX)return;
    setScanX(value);notifyAnalysisProjectStateChanged();
  };
  const scanAxisSettings=scan?{
    schema:objectSchema({axis:{type:'string',enum:axisOptions}},['axis']),
    read:()=>{
      const domain=effectiveAxis==='ordinal'?null:trajectoryPlotAxis(p.result,p.result.frames,override);
      return {requestedAxis:scanAxis,effectiveAxis,sourceState,sourceError:currentFailure,axisLabel:domain?.label??'Scan Point',
        axisUnit:domain?.unit,definition:scanDefinition,availableAxes:axisOptions};
    },
    apply(patch:Record<string,unknown>){
      if(!latest.current.active||!axisOptions.includes(String(patch.axis)))throw new Error('当前扫描图不支持此横轴。');
      chooseScanAxis(String(patch.axis));
    },
  }:undefined;
  const scanAxisControl = scan && (sourceScanAxis || visibleEntries.length > 0) ? <label>横轴 <select aria-label="扫描横轴"
    value={scanAxis === 'source' && !sourceScanAxis ? 'ordinal' : scanAxis} onChange={event => chooseScanAxis(event.target.value)}>
    {sourceScanAxis && <option value="source">来源扫描坐标</option>}
    <option value="ordinal">扫描点序号</option>
    {visibleEntries.map(entry => <option key={entry.id} value={entry.id}>{traceLabel(entry.trace)}</option>)}
  </select></label> : undefined;
  const seek = (index: number) => { if (!latest.current.active) return; latest.current.onPause(); latest.current.onSeek(index); };
  const sourceCurrent = (result: TrajectoryResult) => mounted.current && latest.current.result === result && latest.current.active;
  const confirm = (ids: string[], assertCurrent: () => void, replaceId?: string) => {
    assertCurrent(); const current = latest.current; if (!current.structure || !sourceCurrent(current.result)) throw new Error('分析来源已变化，请重新选择。');
    const selection = confirmCoordinateSelection(current.structure, ids), indices = inputSelectionIndices(current.result.initialStructure, ids);
    const id = traceId({ kind: selection.type, atomIndices: indices });
    current.onPause();
    // Confirmation replaces only this statistic; duplicate targets retain one entry.
    const commit = (trace: CoordinateTrace) => { setEntries(values => {
      const position = replaceId ? values.findIndex(entry => entry.id === replaceId) : values.length;
      const remaining = values.filter(entry => entry.id !== id && entry.id !== replaceId);
      remaining.splice(Math.min(Math.max(position, 0), remaining.length), 0, { id, trace }); return remaining;
    }); if (replaceId && scanX === replaceId) setScanX(id); setEditor(false);notifyAnalysisProjectStateChanged(); };
    const existing = entries.find(entry => entry.id === id);
    if (existing) { commit(existing.trace); return; }
    if (traceOwner === current.result && defaultTrace && traceId(defaultTrace) === id) { commit(defaultTrace); return; }
    const result = current.result, structure = current.structure, controller = new AbortController(); traceController.current?.abort(); traceController.current = controller; setTracing(true);
    void traceTrajectorySelection(result, structure, ids, controller.signal, () => sourceCurrent(result)).then(trace => {
      if (!trace || traceController.current !== controller) return;
      commit(trace);
    }).catch(error => { if (!controller.signal.aborted && sourceCurrent(result)) latest.current.onError(error instanceof Error ? error.message : '内坐标统计失败。'); })
      .finally(() => { if (traceController.current === controller) { traceController.current = null; if (mounted.current) setTracing(false); } });
  };
  const remove = (id?: string) => {
    if (!id) { traceController.current?.abort(); setTracing(false); setEditor(false); }
    else { setEntries(values => values.filter(entry => entry.id !== id)); if (scanX === id) setScanX('source'); }
    notifyAnalysisProjectStateChanged();
  };
  const selectionField = (entry?: TraceEntry) => {
    const label = entry ? `内坐标${visibleEntries.indexOf(entry) + 1}` : `内坐标${visibleEntries.length + 1}`;
    const atomIds = entry?.trace.atomIndices.map(index => p.result.initialStructure.atoms[index].id!) ?? [];
    const base = { structure: p.structure, label, rowId: `trajectory-coordinate:${entry?.id ?? 'new'}`, kind: 'coordinate' as const, atomIds, wrapActions:true, disabled: !p.active || tracing,
      onConfirm: (ids: string[], guard: () => void) => confirm(ids, guard, entry?.id) };
    return p.capturePort ? <InteractiveSelectionField {...base} captureOwner={p.capturePort.owner} contextKey={p.capturePort.contextKey} analysisPurpose="advanced-coordinate"
      onRequestAnalysisSelection={intent => { assertAnalysisSelectionPort(p.capturePort!); p.onPause(); return p.capturePort!.requestSelection(intent); }}/>
      : <InteractiveSelectionField {...base} engine={p.result.engine === 'orca' ? 'orca' : 'gaussian'} purpose="coordinate" taskId={`analysis:${p.result.id}`} contextKey={p.result.id}/>;
  };
  return <div className="trajectory-analysis-controls" data-testid="trajectory-analysis-controls">
    {p.extension?.controls}
    {p.extension?.energyPlot??<ResultsMcpInlinePlotSource kind={pathOrigin?'pes-path-energy':scan?'scan-energy':'trajectory-energy'}
      collectionId={pathOrigin?.recordId} runId={pathOrigin?.runId}>
      <OptimizationPlot result={p.result} currentIndex={p.currentIndex} onSelectFrame={seek} coordinateTrace={override}
        scanOrdinal={scanAxis === 'ordinal'} axisControl={scanAxisControl} scanAxisSettings={scanAxisSettings} extension={p.extension?.plot} responsive/>
    </ResultsMcpInlinePlotSource>}
    {p.extension?.details}
    <AnalysisTaskLayout variant="card" title="内坐标变化" className="trajectory-coordinate-task"
      headerActions={<SelectionAddButton label="添加内坐标" disabled={!p.active || !p.structure || tracing || editor} onClick={() => { p.onPause(); setEditor(true);notifyAnalysisProjectStateChanged(); }}/>}
      progress={tracing ? <div className="trajectory-read-progress"><span role="status">读取来源结构…</span><button type="button" onClick={() => { traceController.current?.abort(); setTracing(false); }}>取消统计</button></div> : null}>
    {visibleEntries.map((entry, index) => <AnalysisTaskSection key={entry.id} title={`内坐标${index + 1} · ${{B:'键长',A:'键角',D:'二面角'}[entry.trace.kind]}`} controls={<SelectionRemoveButton label={`删除内坐标${index + 1}`} disabled={tracing} onClick={() => remove(entry.id)}/>}>
      {selectionField(entry)}
      <output className="trajectory-coordinate-current">当前值 {entry.trace.points.find(point => point.frameIndex === p.currentIndex)?.value?.toFixed(3) ?? '未输出'} {entry.trace.unit === 'angstrom' ? 'Å' : '°'}</output>
      <CoordinatePlot appearanceKey={`${p.result.id}:coordinate:${entry.id}`} trace={entry.trace} currentIndex={p.currentIndex} onSelectFrame={seek}
        atoms={p.result.initialStructure.atoms} sourceFrames={p.result.frames}/>
    </AnalysisTaskSection>)}
    {editor && p.active && traceOwner === p.result && <AnalysisTaskSection title={`内坐标${visibleEntries.length + 1}`} testId="trajectory-coordinate-editor" controls={<SelectionRemoveButton label="删除未确认内坐标" onClick={() => remove()}/>}>
      {selectionField()}
    </AnalysisTaskSection>}
    {!visibleEntries.length && !editor && <p className="trajectory-empty">添加内坐标后统计键长、键角或二面角随帧的变化。</p>}
    </AnalysisTaskLayout>
  </div>;
}

export default function TrajectoryAnalysisControls(p:TrajectoryAnalysisControlsProps) {
  const project = useProjectUiScope();
  // Figure state belongs to the complete stage. Seeking is only a cursor change.
  const identity = projectUiSourceIdentity({ result: p.result });
  return project ? <ProjectUiScope scope={['TrajectoryAnalysisControls', identity]}>
    <ProjectNativeDetailsBoundary><TrajectoryAnalysisControlsInner {...p}/></ProjectNativeDetailsBoundary>
  </ProjectUiScope> : TrajectoryAnalysisControlsInner(p);
}
