import { useEffect, useMemo, useRef, useState } from 'react';
import { useProjectState } from '../../projects/ui-state';
import type { CubeChargeDisplacementResult } from '../../results/grid-processing/charge-displacement';
import { plotDataBounds, type ScientificPlotSeries, type ScientificPlotViewport } from '../../results/scientific-plot';
import { InputSettingsRow } from '../InputSettingsFields';
import { InputSettingsAction } from '../InputSettingsLayout';
import { ScientificDataTable } from '../results/ScientificDataTable';
import { ScientificPlot } from '../results/ScientificPlot';
import { usePlotFigure, type PlotFigureRecord } from '../results/scientific-plot-figure';
import type { ScientificTableProjection } from '../results/scientific-table';
import { GridAnalysisFigure, type GridAnalysisFigureIdentity } from './GridAnalysisFigure';
import { gridAnalysisNumber as number, gridAnalysisAxis as axis, gridAnalysisColumn as column,
  gridAnalysisExports, GridAnalysisReadout } from './grid-analysis-presentation';

type XBounds = ScientificPlotViewport['x'];

function equalBounds(a?:XBounds|null,b?:XBounds|null) {
  return a===b || !!a && !!b && a[0]===b[0] && a[1]===b[1];
}

/** Only X is shared. Each recorded figure retains its own Y limits, edit state and local zoom history. */
function linkedFigure(record:PlotFigureRecord,scope:string,x:XBounds|null,base:ScientificPlotViewport|null):PlotFigureRecord {
  const raw=record.figure.zoom?.scope===scope ? record.figure.zoom : undefined;
  if(!base || !x&&!raw) return record;
  const baseY=record.figure.coordinates?.default?.y?.bounds??base.y;
  const y=raw?.range?.y??baseY;
  const range=x||raw?.range&&!equalBounds(y,baseY) ? {x:x??base.x,y} : null;
  return {...record,figure:{...record.figure,zoom:{scope,range,back:raw?.back??[]}}};
}

function nearestPoint(data:CubeChargeDisplacementResult,x:number) {
  const points=data.points;
  if(!points.length || !Number.isFinite(x)) return undefined;
  let low=0,high=points.length-1;
  while(low<high) {
    const middle=(low+high)>>>1;
    if(points[middle].position<x)low=middle+1;
    else high=middle;
  }
  return low>0&&Math.abs(points[low-1].position-x)<=Math.abs(points[low].position-x)?low-1:low;
}

export function GridCumulativePlots({data,plotId,documentId,resultId,exportReady,selectedPosition,onSelectCumulativePosition,onCumulativeComparisonChange}: GridAnalysisFigureIdentity & {
  data:CubeChargeDisplacementResult;
  exportReady?:boolean;
  selectedPosition?:number;
  onSelectCumulativePosition?(position:number):void;
  onCumulativeComparisonChange?(position:number|undefined):void;
}) {
  const scope=resultId??data.sourceRevision;
  const planeId=plotId+':plane-integral', cumulativeId=plotId+':cumulative';
  const planeFigure=usePlotFigure(planeId), cumulativeFigure=usePlotFigure(cumulativeId);
  const [x,setX]=useProjectState<XBounds|null>('grid-analysis.cumulative-x',null,JSON.stringify([plotId,scope]));
  const last=useRef({scope,plane:planeFigure.figure.zoom,cumulative:cumulativeFigure.figure.zoom});
  const nativePlaneZoom=planeFigure.figure.zoom, nativeCumulativeZoom=cumulativeFigure.figure.zoom;
  useEffect(()=>{
    const previous=last.current;
    last.current={scope,plane:nativePlaneZoom,cumulative:nativeCumulativeZoom};
    if(previous.scope!==scope)return;
    const fresh=previous.plane!==nativePlaneZoom?nativePlaneZoom:
      previous.cumulative!==nativeCumulativeZoom?nativeCumulativeZoom:undefined;
    if(fresh?.scope!==scope)return;
    const next=fresh.range?.x??null;
    setX(previous=>equalBounds(previous,next)?previous:next);
  },[scope,nativePlaneZoom,nativeCumulativeZoom,setX]);
  const [local,setLocal]=useState<number>();
  const index=selectedPosition===undefined?local:nearestPoint(data,selectedPosition);
  const active=index===undefined?undefined:data.points[index];
  const [comparison,setComparison]=useProjectState<number|undefined>('grid-analysis.cumulative-comparison',undefined,JSON.stringify([plotId,scope]));
  const comparisonIndex=comparison===undefined?undefined:nearestPoint(data,comparison);
  const first=comparisonIndex===undefined?undefined:data.points[comparisonIndex];
  const changeComparison=(position:number|undefined)=>{
    setComparison(position);
    onCumulativeComparisonChange?.(position);
  };
  const select=(index:number)=>{
    const point=data.points[index];
    if(point){setLocal(index);onSelectCumulativePosition?.(point.position);}
  };
  const unit=data.coordinateUnit==='bohr'?'Bohr':'Å';
  const table=useMemo<ScientificTableProjection>(()=>({
    columns:[column('position','位置',unit),column('plane','平面积分',data.planeIntegralUnit),
      column('accumulated','累计积分',data.cumulativeUnit),column('valid-cumulative','已覆盖部分累计',data.cumulativeUnit),
      column('section-area','截面积',data.areaUnit),column('covered-area','有效面积',data.areaUnit),
      column('plane-fraction','平面覆盖比例'),column('volume-fraction','累计覆盖比例'),
      column('covered-volume','有效体积',data.volumeUnit),column('requested-volume','区间体积',data.volumeUnit)],
    rows:data.points.map((point,index)=>({key:String(index),cells:[
      point.position,point.planeIntegral,point.cumulative,point.validCumulative,point.area,point.validArea,point.coverage,
      point.cumulativeCoverage,point.coveredVolume,point.requestedVolume,
    ].map(number)})),
  }),[data,unit]);
  const series=useMemo(()=>{
    const projection:ScientificPlotSeries[]=[{id:'plane-integral',points:data.points.map((point,index)=>({
      index,readoutId:point.position,x:point.position,y:point.planeIntegral,
      tooltip:'有效面积 '+number(point.validArea)+' / '+number(point.area)+' '+data.areaUnit,
    }))}];
    const integral:ScientificPlotSeries[]=[{id:'cumulative',points:data.points.map((point,index)=>({
      index,readoutId:point.position,x:point.position,y:point.cumulative,
      tooltip:'累计覆盖 '+number(100*point.cumulativeCoverage)+'%',
    }))}];
    if(data.points.some(point=>point.cumulative===null&&point.validCumulative!==null)) integral.push({
      id:'covered-cumulative',label:'已覆盖部分',dashed:true,points:data.points.map((point,index)=>({
        index,readoutId:point.position,x:point.position,y:point.validCumulative,
      })),
    });
    return {projection,integral,planeBounds:plotDataBounds(projection),cumulativeBounds:plotDataBounds(integral)};
  },[data]);
  const name='CUBE-cumulative', tables=gridAnalysisExports(table,name);
  const domain:XBounds|undefined=data.from<data.to?[data.from,data.to]:undefined;
  const selectionProps={selectedIndex:index,onSelectIndex:select,xDomain:domain,
    exportReady,resetKey:scope,xLabel:axis('位置',unit),exportText:tables.txt,tableExports:tables};
  return <div className="grid-analysis-figure-pair">
    <GridAnalysisReadout metrics={[
      {label:'区间起点',value:data.from,unit},{label:'区间终点',value:data.to,unit},{label:'累计零点',value:data.reference,unit},
      ...(active?[
        {label:'读取位置',value:active.position,unit},{label:'距累计零点',value:active.position-data.reference,unit},
        {label:'平面积分',value:active.planeIntegral,unit:data.planeIntegralUnit},
        {label:'累计积分',value:active.cumulative,unit:data.cumulativeUnit},{label:'平面覆盖',value:100*active.coverage,unit:'%'},
        {label:'累计覆盖',value:100*active.cumulativeCoverage,unit:'%'},
        ...(active.cumulative===null&&active.validCumulative!==null?[{label:'已覆盖部分累计',value:active.validCumulative,unit:data.cumulativeUnit}]:[]),
      ]:[]),
    ]}/>
    <InputSettingsRow>
      <InputSettingsAction disabled={!active} onClick={()=>changeComparison(active?.position)}>以当前面为比较起点</InputSettingsAction>
      {first&&<InputSettingsAction onClick={()=>changeComparison(undefined)}>清除比较</InputSettingsAction>}
    </InputSettingsRow>
    {first&&active&&<GridAnalysisReadout metrics={[
      {label:'比较起点',value:first.position,unit},{label:'比较终点',value:active.position,unit},
      {label:'两面积分差',value:first.planeIntegral===null||active.planeIntegral===null?null:active.planeIntegral-first.planeIntegral,unit:data.planeIntegralUnit},
      {label:'两面间积分',value:first.cumulative===null||active.cumulative===null?null:active.cumulative-first.cumulative,unit:data.cumulativeUnit},
    ]}/>}
    <GridAnalysisFigure plotId={planeId} documentId={documentId} resultId={resultId}
      kind="grid-charge-plane" title="平面积分" reference={data.fieldId} sourceRevision={data.sourceRevision}>
      {windowAction=><ScientificPlot {...selectionProps} title="平面积分" ariaLabel="平面积分曲线" testId="grid-charge-plane-plot"
        yLabel={axis('平面积分',data.planeIntegralUnit)} series={series.projection} appearanceKey={planeId}
        figureRecord={linkedFigure(planeFigure,scope,x,series.planeBounds)}
        pointReadout={{kind:'Position',xUnit:unit,yUnit:data.planeIntegralUnit??undefined}}
        exportFileName={name+'-plane-integral'} metadata={{fieldId:data.fieldId,direction:data.direction}} toolbar={windowAction}/>}
    </GridAnalysisFigure>
    <GridAnalysisFigure plotId={cumulativeId} documentId={documentId} resultId={resultId}
      kind="grid-charge-cumulative" title="累计积分" reference={data.fieldId} sourceRevision={data.sourceRevision}>
      {windowAction=><ScientificPlot {...selectionProps} title="累计积分" ariaLabel="累计积分曲线" testId="grid-charge-cumulative-plot"
        yLabel={axis('累计积分',data.cumulativeUnit)} series={series.integral} appearanceKey={cumulativeId}
        figureRecord={linkedFigure(cumulativeFigure,scope,x,series.cumulativeBounds)}
        pointReadout={{kind:'Position',xUnit:unit,yUnit:data.cumulativeUnit??undefined}}
        exportFileName={name+'-integral'} metadata={{fieldId:data.fieldId,direction:data.direction,reference:data.reference}} toolbar={windowAction}/>}
    </GridAnalysisFigure>
    <details><summary>积分数据（{table.rows.length}）</summary>
      <ScientificDataTable title="积分数据" hideTitle projection={table} exportFileName={name+'.txt'} selectionScope={plotId+':cumulative-table'}
        activeRowKey={index===undefined?undefined:String(index)} onRowActivate={row=>select(Number(row.key))}/>
    </details>
  </div>;
}
