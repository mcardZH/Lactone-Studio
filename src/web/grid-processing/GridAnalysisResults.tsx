import { useCallback, useMemo, useState, type ReactNode } from 'react';
import type { ScientificPlotSeries } from '../../results/scientific-plot';
import { InputSettingsAction, InputSettingsSection } from '../InputSettingsLayout';
import { ScientificDataTable } from '../results/ScientificDataTable';
import { ScientificPlot } from '../results/ScientificPlot';
import type { ScientificTableProjection } from '../results/scientific-table';
import { GridAnalysisFigure, type GridAnalysisFigureIdentity } from './GridAnalysisFigure';
import { GridBasinSlicePlot } from './GridBasinSlicePlot';
import { GridChoice } from './GridWorkbenchControls';
import { GridCumulativePlots } from './GridCumulativePlots';
import { gridTopologyLabels } from './GridAnalysisControls';
import type { GridTopologyPointType } from './grid-analysis-configuration';
import type { GridAnalysisPayload } from './grid-analysis-result';
import { gridAnalysisNumber as number, gridAnalysisColumn as column, gridAnalysisAxis as axis, gridAnalysisExports, GridAnalysisReadout } from './grid-analysis-presentation';
import './grid-analysis.css';

export interface GridAnalysisResultsProps extends GridAnalysisFigureIdentity {
  payload:GridAnalysisPayload;
  exportReady?:boolean;
  selectedPosition?:number;
  selectedBasinId?:number;
  selectedPointId?:number;
  visiblePointTypes?:readonly GridTopologyPointType[];
  onSelectCumulativePosition?(position:number):void;
  onCumulativeComparisonChange?(position:number|undefined):void;
  onSelectBasin?(id:number):void;
  onSelectPoint?(id:number):void;
  onExportField?(id:string):void;
}

function DataSection({title,children,open=false}: {title:string;children:ReactNode;open?:boolean}) {
  return <details open={open||undefined}><summary>{title}</summary>{children}</details>;
}

function RegionResults({payload,plotId,documentId,resultId,onExportField}: Omit<GridAnalysisResultsProps,'payload'> & {payload:Extract<GridAnalysisPayload,{analysis:'region'}>}) {
  const {data,maskFieldId}=payload, histogram=data.histogram;
  const [selected,setSelected]=useState<number>();
  const table=useMemo<ScientificTableProjection>(()=>({columns:[
    column('number','箱号'),column('low','下界',histogram?.valueUnit),column('high','上界',histogram?.valueUnit),
    column('count','样点'),column('volume','体积',histogram?.volumeUnit),column('fraction','占比'),
  ],rows:(histogram?.bins??[]).map((bin,i)=>({key:String(i),cells:[String(i+1),number(bin.lower),number(bin.upper),number(bin.count),number(bin.volume),number(bin.fraction)]}))}),[histogram]);
  const series=useMemo<ScientificPlotSeries[]>(()=>[{id:'region-bins',kind:'histogram',points:(histogram?.bins??[]).map((bin,index)=>({
    index,readoutId:index+1,x:bin.lower,xEnd:bin.upper,y:bin.volume,
    tooltip:'区间 '+number(bin.lower)+' ～ '+number(bin.upper)+' · 样点 '+bin.count,
  }))}],[histogram]);
  const name='CUBE-region-distribution', tables=gridAnalysisExports(table,name);
  const integralUnit=data.integral.unit;
  return <>
    <GridAnalysisReadout metrics={[
      {label:'总积分',value:data.integral.total,unit:integralUnit},{label:'正积分',value:data.integral.positive,unit:integralUnit},
      {label:'负积分',value:data.integral.negative,unit:integralUnit},{label:'最小值',value:data.statistics.min,unit:data.valueUnit},
      {label:'最大值',value:data.statistics.max,unit:data.valueUnit},{label:'均值',value:data.statistics.mean,unit:data.valueUnit},
      {label:'几何体积',value:data.geometricVolume,unit:data.volumeUnit},{label:'选中体积',value:data.selectedVolume,unit:data.volumeUnit},
      {label:'有效体积',value:data.validVolume,unit:data.volumeUnit},{label:'未判定体积',value:data.unclassifiedVolume,unit:data.volumeUnit},
    ]}/>
    <p className="grid-note">几何范围 {data.counts.geometric} 个样点 · 选中 {data.counts.selected} · 有效 {data.counts.valid}
      {data.counts.unclassified>0?' · 未判定 '+data.counts.unclassified:''}</p>
    {maskFieldId&&onExportField&&<InputSettingsAction onClick={()=>onExportField(maskFieldId)}>导出区域掩膜 CUB</InputSettingsAction>}
    {histogram&&histogram.bins.length>0&&<>
      <GridAnalysisFigure plotId={plotId+':bins'} documentId={documentId} resultId={resultId}
        kind="grid-region-distribution" title="区域分箱分布" reference={data.fieldId} sourceRevision={data.sourceRevision}>
        {windowAction=><ScientificPlot plotStyle="histogram" title="区域分箱分布" xLabel={axis('场值',histogram.valueUnit)}
          yLabel={axis('体积',histogram.volumeUnit)} series={series} appearanceKey={plotId+':bins'}
          resetKey={resultId??data.sourceRevision} ariaLabel="区域分箱分布" testId="grid-region-histogram"
          selectedIndex={selected} onSelectIndex={setSelected} onClearSelection={()=>setSelected(undefined)}
          pointReadout={{kind:'Bin',xUnit:histogram.valueUnit??undefined,yUnit:histogram.volumeUnit}}
          exportFileName={name} exportText={tables.txt} tableExports={tables}
          metadata={{fieldId:data.fieldId,sourceRevision:data.sourceRevision,binCount:histogram.bins.length}} toolbar={windowAction}/>}
      </GridAnalysisFigure>
      {(histogram.underflowVolume>0||histogram.overflowVolume>0) && <GridAnalysisReadout metrics={[
        {label:'分箱下限外体积',value:histogram.underflowVolume,unit:histogram.volumeUnit},
        {label:'分箱上限外体积',value:histogram.overflowVolume,unit:histogram.volumeUnit},
      ]}/>}
      <div className="grid-analysis-result-tables"><DataSection title={'分箱数据（'+table.rows.length+'）'}>
        <ScientificDataTable title="区域分箱数据" hideTitle projection={table} exportFileName={name+'.txt'}
          selectionScope={plotId+':bins'} activeRowKey={selected===undefined?undefined:String(selected)}
          onRowActivate={row=>setSelected(Number(row.key))}/>
      </DataSection></div>
    </>}
  </>;
}

function BasinResults(p: Omit<GridAnalysisResultsProps,'payload'> & {payload:Extract<GridAnalysisPayload,{analysis:'basin'}>}) {
  const {data}=p.payload, [active,setActive] = useState<number>();
  const selected=p.selectedBasinId??active;
  const select=useCallback((id:number)=>{setActive(id);p.onSelectBasin?.(id);},[p.onSelectBasin]);
  const [metric,setMetric]=useState<'volume'|'integral'>('volume');
  const shown=metric==='volume'?'盆区体积':'盆区积分';
  const yUnit=metric==='volume'?data.volumeUnit:data.integralUnit;
  const bars=useMemo<ScientificPlotSeries[]>(()=>[{id:'basins',kind:'histogram',points:data.rows.map(row=>({
    x:row.id-.4,xEnd:row.id+.4,y:row[metric],index:row.id,readoutId:row.id,tooltip:'盆区 '+row.id,
  }))}],[data.rows,metric]);
  const table=useMemo<ScientificTableProjection>(()=>({columns:[
    column('basin','盆区'),column('atom','原子'),column('volume','体积',data.volumeUnit),column('valid-volume','有效体积',data.volumeUnit),
    column('integral','积分',data.integralUnit),column('population','电子布居','e'),column('charge','电荷','e'),
  ],rows:data.rows.map(row=>({key:String(row.id),cells:[String(row.id),number(row.atomIndex),number(row.volume),
    number(row.validVolume),number(row.integral),number(row.population),number(row.charge)]}))}),[data]);
  return <>
    <p className="grid-note">{data.source}</p>
    <GridAnalysisReadout metrics={[
      {label:'盆区数',value:data.rows.length},{label:'未归属体积',value:data.unassignedVolume,unit:data.volumeUnit},
      {label:'边界体积',value:data.boundaryVolume,unit:data.volumeUnit},
    ]}/>
    <GridBasinSlicePlot plotId={p.plotId+':slice'} documentId={p.documentId} resultId={p.resultId}
      slice={data.slice} fieldId={data.labelFieldId} selected={selected} onSelect={select}/>
    {!!data.rows.length&&<GridAnalysisFigure plotId={p.plotId+':bars'} documentId={p.documentId} resultId={p.resultId}
      title="逐盆区统计" kind="grid-basin-histogram" reference={data.labelFieldId}>
      {windowAction=><ScientificPlot title={shown} plotStyle="histogram" xLabel="盆区编号" yLabel={axis(shown,yUnit)}
        ariaLabel="逐盆区统计" testId="grid-basin-histogram" series={bars} selectedIndex={selected} onSelectIndex={select}
        appearanceKey={p.plotId+':bars'} axisContext={metric} resetKey={p.resultId??data.labelFieldId}
        pointReadout={{kind:'Bin',yUnit:yUnit??undefined}} exportFileName="CUBE-basin-table"
        exportText={gridAnalysisExports(table,'CUBE-basin-table').txt} tableExports={gridAnalysisExports(table,'CUBE-basin-table')}
        toolbar={<div className="grid-analysis-plot-actions">
          <GridChoice<'volume'|'integral'> label="柱图纵轴" value={metric} values={[[ 'volume','体积' ],[ 'integral','积分' ]]} onChange={setMetric}/>
          {windowAction}
        </div>}/>}
    </GridAnalysisFigure>}
    {p.onExportField&&<InputSettingsAction onClick={()=>p.onExportField!(data.labelFieldId)}>导出盆区标签 CUB</InputSettingsAction>}
    <ScientificDataTable title="盆区积分" projection={table} exportFileName="CUBE-basin-table.txt"
      selectionScope={p.plotId+':basin-table'} activeRowKey={selected===undefined?undefined:String(selected)}
      rowAction={{kind:'select',label:'定位盆区',onActivate:row=>select(Number(row.key)),active:row=>Number(row.key)===selected}}
      onRowActivate={row=>select(Number(row.key))}/>
  </>;
}

function TopologyResults(p: Omit<GridAnalysisResultsProps,'payload'> & {payload:Extract<GridAnalysisPayload,{analysis:'topology'}>}) {
  const {data}=p.payload, [active,setActive]=useState<number>(), [pathId,setPath]=useState<number>();
  const selected=p.selectedPointId??active;
  const select=(id:number)=>{setActive(id);p.onSelectPoint?.(id);};
  const points=useMemo(()=>data.points.filter(point=>!p.visiblePointTypes||p.visiblePointTypes.includes(point.type)),[data,p.visiblePointTypes]);
  const pointTable=useMemo<ScientificTableProjection>(()=>({columns:[
    column('id','临界点'),column('type','类型'),column('atoms','来源原子'),column('x','X','Å'),column('y','Y','Å'),column('z','Z','Å'),
    column('density','ρ'),column('laplacian','∇²ρ'),column('ellipticity','椭圆率'),
  ],rows:points.map(point=>({key:String(point.id),cells:[String(point.id),gridTopologyLabels[point.type],point.atomIndices?.join(', ')||'—',
    ...point.position.map(number),number(point.density),number(point.laplacian),number(point.ellipticity)]}))}),[points]);
  const pathTable=useMemo<ScientificTableProjection>(()=>({columns:[
    column('path','键径'),column('endpoints','关联临界点'),column('points','采样点'),
  ],rows:data.paths.map(path=>({key:String(path.id),cells:[String(path.id),path.endpointIds.join(' → '),number(path.points.length)]}))}),[data.paths]);
  const path=data.paths.find(row=>row.id===pathId);
  const profile=useMemo(()=>({
    columns:[column('distance','键径距离','Å'),column('density','ρ'),column('laplacian','∇²ρ'),
      column('x','X','Å'),column('y','Y','Å'),column('z','Z','Å')],
    rows:(path?.points??[]).map((point,index)=>({key:String(index),cells:[
      number(point.distance),number(point.density),number(point.laplacian),...point.position.map(number),
    ]})),
  }),[path]);
  const curves=useMemo(()=>path ? [
    {id:'density',title:'键径电子密度',label:'ρ',points:path.points.map((point,index)=>({x:point.distance,y:point.density,index}))},
    {id:'laplacian',title:'键径拉普拉斯',label:'∇²ρ',points:path.points.map((point,index)=>({x:point.distance,y:point.laplacian,index}))},
  ] : [],[path]);
  const [sampleIndex,setSampleIndex]=useState<number>();
  const selectPath=(id:number)=>{setPath(id);setSampleIndex(undefined);};
  const name='CUBE-topology-path', tables=gridAnalysisExports(profile,name);
  return <>
    <p className="grid-note">{data.source}</p>
    <ScientificDataTable title="临界点" projection={pointTable} exportFileName="CUBE-topology-points.txt"
      selectionScope={p.plotId+':points'} activeRowKey={selected===undefined?undefined:String(selected)}
      rowAction={{kind:'select',label:'定位临界点',onActivate:row=>select(Number(row.key)),active:row=>Number(row.key)===selected}}
      onRowActivate={row=>select(Number(row.key))}/>
    {!!pathTable.rows.length&&<ScientificDataTable title="键径" projection={pathTable} exportFileName="CUBE-topology-paths.txt"
      selectionScope={p.plotId+':paths'} activeRowKey={pathId===undefined?undefined:String(pathId)}
      rowAction={{kind:'select',label:'查看键径剖面',onActivate:row=>selectPath(Number(row.key)),active:row=>Number(row.key)===pathId}}
      onRowActivate={row=>selectPath(Number(row.key))}/>}
    {path&&<InputSettingsSection title={'键径 '+path.id+' 剖面'} level="subcard" stack>
      {curves.map(curve=><GridAnalysisFigure key={curve.id} plotId={p.plotId+':path-'+curve.id} documentId={p.documentId} resultId={p.resultId}
        kind={'grid-topology-'+curve.id} title={curve.title} reference={data.source}>
        {windowAction=><ScientificPlot title={curve.title} xLabel="键径距离 / Å" yLabel={curve.label}
          series={[curve]} appearanceKey={p.plotId+':path-'+curve.id} resetKey={String(p.resultId)+':'+path.id}
          selectedIndex={sampleIndex} onSelectIndex={setSampleIndex} pointReadout={{kind:'Position',xUnit:'Å'}}
          exportFileName={name+'-'+curve.id} exportText={tables.txt} tableExports={tables} toolbar={windowAction}/>}
      </GridAnalysisFigure>)}
      <DataSection title={'键径采样数据（'+profile.rows.length+'）'}>
        <ScientificDataTable title="键径采样数据" hideTitle projection={profile} exportFileName={name+'.txt'}
          selectionScope={p.plotId+':path-profile:'+path.id} activeRowKey={sampleIndex===undefined?undefined:String(sampleIndex)}
          onRowActivate={row=>setSampleIndex(Number(row.key))}/>
      </DataSection>
    </InputSettingsSection>}
  </>;
}

export function GridAnalysisResults({payload,...props}:GridAnalysisResultsProps) {
  return <div className="grid-analysis-results" data-grid-analysis={payload.analysis} key={props.resultId}>
    {payload.analysis==='region' && <RegionResults {...props} payload={payload}/>}
    {payload.analysis==='charge' && <GridCumulativePlots {...props} data={payload.data}/>}
    {payload.analysis==='basin' && <BasinResults {...props} payload={payload}/>}
    {payload.analysis==='topology' && <TopologyResults {...props} payload={payload}/>}
  </div>;
}
