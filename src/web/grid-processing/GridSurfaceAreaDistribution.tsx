import { useEffect, useMemo, useRef, useState } from 'react';
import { useProjectState } from '../../projects/ui-state';
import { convertGridPosition } from '../../results/grid-processing/grid-geometry';
import { formatResultValue } from '../../results/numeric-format';
import type { ScientificPlotSeries } from '../../results/scientific-plot';
import type { SurfaceLengthUnit } from '../../results/surface-contracts';
import { InputSettingsRow } from '../InputSettingsFields';
import { InputSettingsAction, InputSettingsSection } from '../InputSettingsLayout';
import { gridSurfaceDefaultRange, type GridSurfaceAnalysis, type GridSurfaceBin,
  type GridSurfaceInterval } from '../modeling/render/grid-surface-statistics';
import { ScientificPlot } from '../results/ScientificPlot';
import { usePlotFigure } from '../results/scientific-plot-figure';
import { scientificTableText, type ScientificTableProjection } from '../results/scientific-table';
import { GridChoice, GridNumber } from './GridWorkbenchControls';

type Settings={range?:[number,number];bins:number};
const defaults:Settings={bins:50};

export default function GridSurfaceAreaDistribution(p:{
  cardId:string; mappingId:string; mappingLabel:string; analysis:GridSurfaceAnalysis; areaUnit:SurfaceLengthUnit;
  valueUnit:string; valueFactor:number; min:number; max:number; sampledArea:number; digits:number;
  selectedInterval?:GridSurfaceInterval;
  onSelectBin?(interval:GridSurfaceInterval|undefined):void;
}) {
  const {analysis,valueFactor}=p;
  const scope=JSON.stringify([p.cardId,p.mappingId]);
  const figureKey='grid-surface-area:'+scope;
  const figure=usePlotFigure(figureKey);
  const [settings,setSettings]=useProjectState('grid.surfaceArea.settings',defaults,scope);
  const [quantity,setQuantity]=useProjectState<'area'|'fraction'>('grid.surfaceArea.quantity','area',p.cardId);
  const [result,setResult]=useState<{source:string;key:string;bins:readonly GridSurfaceBin[]}>();
  const [issue,setIssue]=useState<{key:string;message:string}>();
  const selectionCallback=useRef(p.onSelectBin);
  selectionCallback.current=p.onSelectBin;
  const [lower,upper]=settings.range??gridSurfaceDefaultRange(p.min,p.max);
  const count=settings.bins;
  const valid=Number.isFinite(lower)&&Number.isFinite(upper)&&lower<upper&&Number.isSafeInteger(count)&&count>0;
  const key=JSON.stringify([analysis.key,lower,upper,count]);
  useEffect(()=>{
    if(!valid)return;
    const controller=new AbortController();
    void analysis.histogram(lower,upper,count,controller.signal).then(bins=>{
      if(!controller.signal.aborted){setIssue(undefined);setResult({source:analysis.key,key,bins});}
    },error=>{
      if(!controller.signal.aborted)setIssue({key,message:error instanceof Error?error.message:String(error)});
    });
    return ()=>controller.abort();
  },[analysis, lower,upper,count,key,valid]);
  const shown=result?.source===analysis.key?result:undefined, bins=shown?.bins;
  const selected=p.selectedInterval;
  const index=selected&&shown?.key===key ? bins?.findIndex(bin=>bin.lower===selected.lower
    &&bin.upper===selected.upper&&bin.upperInclusive===selected.upperInclusive) : undefined;
  const selectedIndex=index!==undefined&&index>=0?index:undefined;
  useEffect(()=>{
    if(selected&&selectedIndex===undefined)selectionCallback.current?.(undefined);
  },[selected,selectedIndex]);
  const status=!valid?'下限须小于上限，分箱数须为正整数。':issue?.key===key?issue.message:undefined;
  const areaScale=convertGridPosition([1,0,0],'angstrom',p.areaUnit)[0]**2;
  const areaLabel=p.areaUnit==='bohr'?'bohr²':'Å²';
  const yUnit=quantity==='area'?areaLabel:'%';
  const scale=(area:number)=>quantity==='area'?area*areaScale:100*(area/p.sampledArea);
  const shownArea=bins?.reduce((sum,bin)=>sum+bin.area,0);
  const table=useMemo<ScientificTableProjection|undefined>(()=>bins&&({
    columns:[
      {key:'lower',label:'取色值下限 / '+p.valueUnit},{key:'upper',label:'取色值上限 / '+p.valueUnit},
      {key:'upperInclusive',label:'含上限'},{key:'area',label:'面积 / '+areaLabel},{key:'fraction',label:'面积占比 / %'},
    ],
    rows:bins.map((bin,index)=>({key:String(index),cells:[
      String(bin.lower*valueFactor),String(bin.upper*valueFactor),bin.upperInclusive?'是':'否',
      String(bin.area*areaScale),String(100*(bin.area/p.sampledArea)),
    ]})),
  }),[bins,p.valueUnit,valueFactor,p.sampledArea,areaLabel,areaScale]);
  const series:ScientificPlotSeries[]|undefined=bins&&[{
    id:'area',kind:'histogram',label:'取色表面面积',points:bins.map((bin,index)=>({
      x:bin.lower*valueFactor,xEnd:bin.upper*valueFactor,y:scale(bin.area),index,
      tooltip:`${formatResultValue(bin.lower*valueFactor,p.digits)}–${formatResultValue(bin.upper*valueFactor,p.digits)} ${p.valueUnit} · ${formatResultValue(scale(bin.area),p.digits)} ${yUnit}`,
    })),
  }];
  function clearSelection() { p.onSelectBin?.(undefined); }
  function chooseBin(index:number) {
    const bin=bins?.[index];
    if(shown?.key!==key||!bin||bin.area<=0){clearSelection();return;}
    p.onSelectBin?.({lower:bin.lower,upper:bin.upper,upperInclusive:bin.upperInclusive});
  }
  const setBound=(side:0|1)=>(shownValue:number)=>{
    const range:[number,number]=[lower,upper];
    range[side]=shownValue/valueFactor;
    setSettings({...settings,range});
  };
  return <InputSettingsSection title="表面积分布">
    <InputSettingsRow>
      <GridNumber label="面积分布下限" displayLabel="下限" value={lower*valueFactor} unit={p.valueUnit==='未注明'?'':p.valueUnit} invalid={!valid} onChange={setBound(0)}/>
      <GridNumber label="面积分布上限" displayLabel="上限" value={upper*valueFactor} unit={p.valueUnit==='未注明'?'':p.valueUnit} invalid={!valid} onChange={setBound(1)}/>
      <GridNumber label="分箱数" value={count} unit="" increment={1} min={1} invalid={!Number.isSafeInteger(count)} onChange={bins=>setSettings({...settings,bins})}/>
      <GridChoice<'area'|'fraction'> label="分布纵轴" value={quantity}
        values={ [['area','面积'],['fraction','面积占比']] } onChange={setQuantity}/>
      {settings.range&&<InputSettingsAction onClick={()=>setSettings({...settings,range:undefined})}>恢复取色范围</InputSettingsAction>}
    </InputSettingsRow>
    {status ? <small role="alert" className="grid-feedback" data-error>{status}</small>
      : shown?.key!==key&&<small role="status" className="grid-note">正在计算表面积分布…</small>}
    {series&&table&&<ScientificPlot plotStyle="histogram" title="Surface Area Distribution" ariaLabel="CUB 表面积分布"
        xLabel={p.mappingLabel+(p.valueUnit==='未注明'||p.valueUnit==='无量纲'?'':` / ${p.valueUnit}`)}
        yLabel={`Surface Area / ${yUnit}`} series={series} onSelectIndex={p.onSelectBin?chooseBin:undefined} selectedIndex={selectedIndex}
        onClearSelection={clearSelection} pointReadout={{kind:'Bin',xUnit:p.valueUnit,yUnit}}
        figureRecord={figure} appearanceKey={figureKey} resetKey={shown?.key} axisContext={quantity}
        axisTransforms={{x:{scale:valueFactor}}} decimals={p.digits} testId="grid-surface-area-distribution"
        exportFileName="Ester-Studio-CUB-surface-distribution"
        exportText={{fileName:'Ester-Studio-CUB-surface-distribution.txt',text:()=>scientificTableText(table)}}
        metadata={{method:'linear-triangle-area', binCount:bins?.length, coveredArea:shownArea, denominator:p.sampledArea, areaUnit:'Å²'}}/>}
    {shownArea!==undefined&&<p className="grid-note">
      区间面积 {formatResultValue(shownArea*areaScale,p.digits)} {areaLabel}
      {' · '}取色覆盖 {formatResultValue(p.sampledArea*areaScale,p.digits)} {areaLabel}
    </p>}
    {selectedIndex!==undefined&&<InputSettingsAction onClick={clearSelection}>清除面片高亮</InputSettingsAction>}
  </InputSettingsSection>;
}
