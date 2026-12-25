import {memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref} from 'react';
import type {ScientificPlotSeries} from '../../results/scientific-plot';
import {formatPlotTick} from '../../results/scientific-plot';
import {canonicalHeatmapPalette, defaultHeatmapPalette, heatmapPalettePresets, type SavedPlotHeatmapPalette} from '../../results/scientific-plot-editing';
import {scientificHeatmapScaleAppearance,type ScatterColorScaleValue} from '../../results/scientific-scatter-scale';
import {
  exportGridSamples, gridMapCoordinates, gridMapRanges, gridSampleValue, type GridMapSampleResult, type GridSampleResult,
} from '../../results/grid-processing/sampling';
import {defaultGridContours,sampleGridContours,type GridContourOptions,type GridContourPath} from '../../results/grid-processing/contour';
import {useProjectState} from '../../projects/ui-state';
import {DismissibleNotice} from '../DismissibleNotice';
import {ScientificPlot, type PlotTextExport, type ScientificRasterLayer} from '../results/ScientificPlot';
import type {ScatterScaleChange} from '../results/ScientificScatterColorScale';
import {usePlotFigure, usePlotPresetLibrary} from '../results/scientific-plot-figure';
import {serializeOptimizationSvg} from '../results/optimization-export';
import {canvasPng} from '../results/export-image';
import {settingArray,settingBool,settingEnum,settingNumber,settingPositive} from '../results/analysis-mcp-settings';
import {objectSchema} from '../mcp/types';
import {
  gridPlotColorMapping, gridPlotDataExtent, gridPlotPaletteColors, gridPlotPixelLut, storedGridPlotPalette, type GridPlotColorKind, type GridPlotColorMapping,
} from './GridPlotColors';
import {gridMapRasterRect, gridMapSampleIndex, gridMapViewport} from './GridPlotGeometry';
import {GridContourControls,GridContourLayer,type GridPlotProjectedAtom,type GridPlotProjectedPath} from './GridPlotContours';
import './GridPlot.css';
export type {GridPlotProjectedAtom,GridPlotProjectedPath} from './GridPlotContours';

const titles = {line:'Line Profile',average:'Cell Layer Profile',slice:'Plane Slice',projection:'Slab Projection'};
const localizedQuantities = new Map([
  ['电子密度','Electron density'], ['电子定域函数 ELF','ELF'], ['电子局域函数 ELF','ELF'], ['自旋密度','Spin density'], ['静电势','Electrostatic potential'],
  ['外部格点','Field value'],
]);
function gridValueLabel({fieldLabel,valueUnit}:GridSampleResult) {
  const sourceName=fieldLabel.trim();
  const quantity=(localizedQuantities.get(sourceName) ?? sourceName.replace(/^外部格点 · 数据集 (\d+)$/u,'Dataset $1')) || 'Field value';
  const unit=valueUnit&&valueUnit!=='1'?`(${valueUnit})`:'';
  return unit&&!quantity.endsWith(unit)?`${quantity} ${unit}`:quantity;
}
export interface GridPlotProps {
  exportReady?:boolean;
  data: GridSampleResult;
  projectedAtoms?:readonly GridPlotProjectedAtom[];
  projectedPaths?:readonly GridPlotProjectedPath[];
  plotId: string;
  name?: string;
  valueKind?: SavedPlotHeatmapPalette;
  onColorKindChange?(kind: GridPlotColorKind): void;
  selectedLayer?: number;
  onSelectLayer?(index: number): void;
  selectedLinePoint?: number;
  onSelectLinePoint?(index: number): void;
  onClearPoint?(): void;
  windowAction?: ReactNode;
  embeddedPresetEditor?: boolean;
  reverseX?: boolean;
  reverseY?: boolean;
}

type LegacyScaleSettings = {kind?:SavedPlotHeatmapPalette;saturation?:[number,number];appearance?:Partial<ScatterColorScaleValue>};
const emptySeries: readonly ScientificPlotSeries[] = [];
const mapExtents = new WeakMap<GridMapSampleResult,[number,number]>();
const maskedColors = new Uint32Array(Uint8Array.of(212,212,212,255,178,178,178,255).buffer);
const svgNamespace = 'http://www.w3.org/2000/svg';

function gridMapExtent(data: GridMapSampleResult) {
  const previous = mapExtents.get(data);
  if (previous) return previous;
  const extent = gridPlotDataExtent(data.values,index=>gridSampleValue(null,data.coverage[index],data.outside[index]));
  mapExtents.set(data,extent);
  return extent;
}

function tableExports(data: GridSampleResult, name: string) {
  return {
    txt:{fileName:name+'.txt',text:()=>exportGridSamples(data,'tsv')},
    csv:{fileName:name+'.csv',text:()=>{const content=exportGridSamples(data,'csv');return content.startsWith('\uFEFF')?content:'\uFEFF'+content;}},
    tsv:{fileName:name+'.tsv',text:()=>exportGridSamples(data,'tsv')},
  } satisfies Record<string,PlotTextExport>;
}

function plotMetadata(data: GridSampleResult) {
  return {fieldId:data.fieldId,sourceId:data.sourceId,sourceRevision:data.sourceRevision,
    gridSampleMode:data.mode,coordinateUnit:data.coordinateUnit,valueUnit:data.valueUnit};
}

const GridCoverage = memo(function GridCoverage({data}: {data:GridSampleResult}) {
  const count = data.kind === 'curve' ? data.points.length : data.values.length;
  let known = 0, exterior = 0;
  for (let index = 0; index < count; index++) {
    known += data.kind === 'curve' ? data.points[index].coverage : data.coverage[index];
    exterior += data.kind === 'curve' ? data.points[index].outside : data.outside[index];
  }
  const pct = (value:number) => (count ? 100*Math.max(0,value)/count : 0).toLocaleString(undefined,{maximumFractionDigits:1})+'%';
  const unavailable = Math.max(0,count - known - exterior);
  return <div className="grid-plot-coverage">
    <span>有效覆盖 {pct(known)}</span>
    {exterior > 1e-9 && <span>盒外 {pct(exterior)}</span>}
    {unavailable > 1e-9 && <span>源内无有效值 {pct(unavailable)}</span>}
    <span>{data.kind === 'map' ? data.nx+' × '+data.ny : count} 个取样点</span>
  </div>;
});

function numberText(value:number) {
  return Math.abs(value) < 1e-12 ? '0' : formatPlotTick(value,Math.abs(value)/100);
}

type HoveredMapSample={data:GridMapSampleResult;index:number};
const GridMapReadout=memo(function GridMapReadout({data,output}:{data:GridMapSampleResult;
  output:Ref<(value?:HoveredMapSample)=>void>}) {
  const [target,setTarget]=useState<HoveredMapSample>();
  useImperativeHandle(output,()=>value=>setTarget(previous=>{
    return previous?.data===value?.data&&previous?.index===value?.index ? previous : value;
  }),[]);
  const index=target?.data===data ? target.index : undefined;
  const unit=data.coordinateUnit==='angstrom'?'Å':'bohr';
  if(index===undefined||index>=data.values.length)return <div className="grid-plot-readout" data-testid="grid-map-readout"/>;
  const [x,y]=gridMapCoordinates(data,index),coverage=data.coverage[index],outside=data.outside[index];
  const value=gridSampleValue(data.values[index],coverage,outside);
  const unavailable=Math.max(0,1-coverage-outside);
  return <div className="grid-plot-readout" data-testid="grid-map-readout" aria-live="off" data-sample-index={index}
    data-sample-x={x} data-sample-y={y} data-sample-value={value??undefined} data-coverage={coverage} data-outside={outside}>
    x {numberText(x)} {unit} · y {numberText(y)} {unit} · {
      value===null ? '无有效值' : numberText(value)+(data.valueUnit&&data.valueUnit!=='1'?' '+data.valueUnit:'')
    } · {outside===1 ? '盒外补 0' : '有效 '+(100*coverage).toFixed(1)+'%'}
    {outside>1e-9&&outside<1&&' · 盒外 '+(100*outside).toFixed(1)+'%'}
    {unavailable>1e-9&&' · 源内无有效值 '+(100*unavailable).toFixed(1)+'%'}
  </div>;
});

function GridCurve({data,plotId,name,selectedLayer,onSelectLayer,selectedLinePoint,onSelectLinePoint,onClearPoint,windowAction,embeddedPresetEditor,reverseX,reverseY,exportReady}: GridPlotProps & {
  data:Extract<GridSampleResult,{kind:'curve'}>;name:string;
}) {
  const isLayer=data.mode==='average';
  const series = useMemo<readonly ScientificPlotSeries[]>(() => [{
    id:'field',label:data.fieldLabel,points:data.points.map((point,index)=>({
      index,x:point.t,y:gridSampleValue(point.value,point.coverage,point.outside),
      readoutId:isLayer?index+1:Number(point.t.toPrecision(7)),
      tooltip:point.outside===1?'盒外补 0':'覆盖 '+(100*point.coverage).toFixed(1)+'%',
    })),
  }],[data,isLayer]);
  const last=data.points.at(-1), first=data.points[0];
  const sampleExtent=first&&last ? [first.t,last.t] as const : undefined;
  const displayPadding=sampleExtent ? (sampleExtent[1]-sampleExtent[0])*.03 : 0;
  const tables=tableExports(data,name);
  return <ScientificPlot exportReady={exportReady} title={titles[data.mode]} xLabel={data.xLabel} yLabel={gridValueLabel(data)}
    testId="grid-curve-plot" series={series} appearanceKey={plotId} exportFileName={name}
    xDomain={sampleExtent&&displayPadding>0?[sampleExtent[0]-displayPadding,sampleExtent[1]+displayPadding]:undefined}
    selectedIndex={isLayer?selectedLayer:selectedLinePoint} onSelectIndex={isLayer?onSelectLayer:onSelectLinePoint} onClearSelection={onClearPoint}
    pointReadout={{kind:isLayer?'Layer':'Position',xUnit:data.axisUnit,yUnit:data.valueUnit??undefined}}
    metadata={{...plotMetadata(data),samplingBounds:sampleExtent}} axisContext={data.axisUnit} resetKey={data.axisUnit}
    exportText={tables.txt} tableExports={{csv:tables.csv,tsv:tables.tsv}} toolbar={windowAction}
    embeddedPresetEditor={embeddedPresetEditor} reverseX={reverseX} reverseY={reverseY}/>;
}

function drawRaster(canvas:HTMLCanvasElement,data:GridMapSampleResult,mapping:GridPlotColorMapping,buffer?:ImageData) {
  const context=canvas.getContext('2d');
  if(!context)throw Error('绘图设备无法创建二维图层，数据仍可导出。');
  const image=buffer?.width===data.nx&&buffer.height===data.ny?buffer:context.createImageData(data.nx,data.ny);
  const pixels=new Uint32Array(image.data.buffer,image.data.byteOffset,image.data.byteLength/4);
  const palette=new Uint32Array(gridPlotPixelLut(mapping).buffer);
  let masked=false;
  for(let index=0;index<data.values.length;index++){
    const value=gridSampleValue(data.values[index],data.coverage[index],data.outside[index]);
    if(value!==null&&Number.isFinite(value))pixels[index]=palette[Math.round(4096*mapping.position(value))];
    else {
      masked=true;
      const mark=(index%data.nx+Math.floor(index/data.nx))%5===0;
      pixels[index]=maskedColors[Number(mark)];
    }
  }
  context.putImageData(image,0,0);
  canvas.style.imageRendering=masked?'pixelated':'auto';
  return image;
}

async function captureMapVector(node:SVGSVGElement,raster:HTMLCanvasElement,signal:AbortSignal) {
  const copy=node.cloneNode(true) as SVGSVGElement;
  const frame=copy.querySelector('[data-grid-raster-frame]');
  if(!frame)throw Error('当前格点图缺少可导出的场数据层。');
  const owner=node.ownerDocument, image=owner.createElementNS(svgNamespace,'image');
  for(const attribute of ['x','y','width','height'])image.setAttribute(attribute,frame.getAttribute(attribute)??'');
  image.setAttribute('image-rendering',raster.style.imageRendering);
  image.setAttribute('preserveAspectRatio','none');
  frame.replaceWith(image);
  // Freeze chart geometry and native-resolution pixels in the same snapshot.
  const snapshot=owner.createElement('canvas');
  snapshot.width=raster.width;snapshot.height=raster.height;
  try{
    const context=snapshot.getContext('2d');
    if(!context)throw Error('图像导出画布不可用。');
    context.drawImage(raster,0,0);
    const png=await canvasPng(snapshot,signal);
    const reader=new owner.defaultView!.FileReader();
    image.setAttribute('href',await new Promise<string>((resolve,reject)=>{
      reader.onload=()=>resolve(String(reader.result));
      reader.onerror=()=>reject(reader.error);
      reader.readAsDataURL(png);
    }));
    return serializeOptimizationSvg(copy);
  }finally{snapshot.width=0;snapshot.height=0;}
}

function GridMap({data,plotId,name,valueKind,onColorKindChange,windowAction,embeddedPresetEditor,reverseX,reverseY,projectedAtoms,projectedPaths,exportReady}: GridPlotProps & {
  data:GridMapSampleResult;name:string;
}) {
  const [legacy]=useProjectState<LegacyScaleSettings>('cubePlot.scale',{},plotId);
  const library=usePlotPresetLibrary('heatmap');
  const initial=library.style();
  const defaultPalette=canonicalHeatmapPalette(initial.heatmapPalette)??defaultHeatmapPalette;
  const seededStyle={...initial,heatmapPalette:valueKind??legacy.kind??defaultPalette,
    ...(valueKind?{scatterColors:undefined}:{})};
  // Old figure-specific appearance remains authoritative until the user applies a preset.
  if (legacy.appearance && library.builtins.some(preset=>preset.id===library.defaultId)) delete seededStyle.scatterScaleStyle;
  const record=usePlotFigure(plotId,{presetId:library.defaultId,style:seededStyle});
  const figure=record.figure;
  const savedPalette=storedGridPlotPalette({stored:figure.style?.heatmapPalette,presetId:figure.presetId,
    card:valueKind,legacy:legacy.kind,fallback:defaultPalette});
  const kind=canonicalHeatmapPalette(savedPalette)??defaultPalette;
  function changePalette(palette:SavedPlotHeatmapPalette) {
    record.replace(previous=>({...previous,
      style:{...(previous.style??initial),heatmapPalette:palette,scatterColors:undefined},
      scatterScale:previous.scatterScale || retainedRange || legacy.appearance?.colors ? {...previous.scatterScale,
        range:previous.scatterScale?.range??retainedRange,
        colors:legacy.appearance?.colors ? gridPlotPaletteColors(palette) : undefined} : undefined,
    }));
  }
  const paletteSync=useRef({plotId,valueKind,kind});
  useEffect(()=>{
    const previous=paletteSync.current;
    paletteSync.current={plotId,valueKind,kind};
    if(previous.plotId!==plotId)return;
    if(valueKind!==previous.valueKind){
      if((canonicalHeatmapPalette(valueKind)??defaultPalette)!==kind || !valueKind) changePalette(valueKind??defaultPalette);
    } else if(kind!==previous.kind&&kind!==canonicalHeatmapPalette(valueKind))onColorKindChange?.(kind);
  },[plotId,valueKind,kind,onColorKindChange]);

  const editScale=figure.scatterScale;
  const legacyAppearance=figure.style?.scatterScaleStyle?undefined:legacy.appearance;
  const range=editScale?.range??legacy.appearance?.range??legacy.saturation;
  const colors=editScale?.colors??figure.style?.scatterColors??legacyAppearance?.colors;
  const mapping=useMemo(()=>gridPlotColorMapping(savedPalette,range??gridMapExtent(data),{range,colors}),
    [savedPalette,data,range,colors]);
  const retainedRange=range??(savedPalette!==kind&&savedPalette!=='default'?mapping.range:undefined);
  const sampled=useMemo(()=>gridMapRanges(data),[data]);
  const bounds=useMemo(()=>gridMapViewport(data,sampled),[data,sampled]);
  const title=figure.text?.['color-legend'];
  const hasScalarUnit=!!data.valueUnit&&data.valueUnit!=='1';
  const defaultTitle=gridValueLabel(data);
  const scale:ScatterColorScaleValue={
    ...scientificHeatmapScaleAppearance,dx:0,dy:0,
    decimals:mapping.decimals,tickMode:'custom',tickCount:mapping.tickValues.length,tickValues:mapping.tickValues,
    numberFormat:Math.max(...mapping.range.map(Math.abs))<1e-4?{mode:'significant',digits:3}:undefined,
    ...legacyAppearance,...figure.style?.scatterScaleStyle,...editScale,
    range:mapping.range,colors:mapping.colors,zeroCentered:false,logarithmic:false,
    title:{size:7,...legacyAppearance?.title,...title?.font,
      content:title?.content??legacy.appearance?.title?.content??defaultTitle,
      visible:title?.hidden===undefined?(legacyAppearance?.title?.visible??hasScalarUnit):!title.hidden,
      dx:title?.position?.x??legacyAppearance?.title?.dx,dy:title?.position?.y??legacyAppearance?.title?.dy},
  };
  // A preset can clear per-figure tick formatting. Undefined is an absent
  // override for this field, so the active data mapping still supplies ticks.
  scale.tickMode=editScale?.tickMode??figure.style?.scatterScaleStyle?.tickMode??legacyAppearance?.tickMode??'custom';
  scale.tickValues=editScale?.tickValues??legacy.appearance?.tickValues??mapping.tickValues;
  const changeScale:ScatterScaleChange=(delta,group)=>{
    const {title:note,...change}=delta;
    record.replace(previous=>({...previous,
      scatterScale:{...previous.scatterScale,...change},
      ...(note?{text:{...previous.text,'color-legend':{content:note.content,hidden:!note.visible,
        font:{font:note.font,size:note.size,bold:note.bold,italic:note.italic},
        position:{x:note.dx??0,y:note.dy??0}}}}:{}),
    }),group);
  };

  const buffer=useRef<ImageData>(undefined),revision=useRef(0);
  const painted=useRef<{data:GridMapSampleResult;mapping:GridPlotColorMapping;canvas:HTMLCanvasElement}>(undefined);
  const [failure,setFailure]=useState<string>();
  const inspect=useRef<((value?:HoveredMapSample)=>void)|null>(null);
  const contourOptions=figure.gridContours??defaultGridContours;
  const isSlice=data.mode==='slice', contourEnabled=isSlice&&contourOptions.mode!=='off';
  const showHeatmap=!contourEnabled||contourOptions.mode!=='lines';
  const contourRequest=useMemo(()=>contourEnabled ? {data,options:contourOptions} : undefined,
    [data,contourEnabled,contourOptions.levelMode,contourOptions.count,contourOptions.levels]);
  const [computed,setComputed]=useState<{request:NonNullable<typeof contourRequest>;paths:GridContourPath[];error?:string}>();
  useEffect(()=>{
    if(!contourRequest){setComputed(undefined);return;}
    const controller=new AbortController();
    void sampleGridContours(contourRequest.data,contourRequest.options,gridMapExtent(contourRequest.data),controller.signal)
      .then(paths=>{if(!controller.signal.aborted)setComputed({request:contourRequest,paths});},error=>{
        if(!controller.signal.aborted)setComputed({request:contourRequest,paths:[],error:error instanceof Error?error.message:String(error)});
      });
    return ()=>controller.abort();
  },[contourRequest]);
  const contourResult=contourRequest&&computed?.request===contourRequest ? computed : undefined;
  const paths=contourResult?.paths??[];
  const contourPending=!!contourRequest&&!contourResult;
  const changeContours=(delta:Partial<GridContourOptions>)=>record.replace(previous=>({...previous,
    gridContours:{...(previous.gridContours??defaultGridContours),...delta}}));
  const contourControls=(expanded:boolean)=>isSlice && <details className="grid-contour-controls" open={expanded||undefined}>
    <summary>等高线与原子投影</summary>
    <GridContourControls options={contourOptions} patch={changeContours}
      paths={paths} atoms={!!projectedAtoms?.length} data={data} name={name}
      pending={contourPending} error={contourResult?.error}/>
  </details>;
  // The canvas attributes and the SVG frame have already committed when React
  // attaches this ref. Paint that frame once without remounting or rerendering
  // the full editor to record the node and then the painted result.
  const connectCanvas=useCallback((canvas:HTMLCanvasElement|null)=>{
    painted.current=undefined;
    if(!canvas)return;
    try{
      buffer.current=drawRaster(canvas,data,mapping,buffer.current);
      canvas.dataset.rasterRevision=String(++revision.current);
      painted.current={canvas,data,mapping};
      setFailure(undefined);
    }catch(error){
      delete canvas.dataset.rasterRevision;
      canvas.getContext('2d')?.clearRect(0,0,canvas.width,canvas.height);
      buffer.current=undefined;
      setFailure(error instanceof Error?error.message:String(error));
    }
  },[data,mapping]);

  const paletteControl=<label>色带 <select aria-label="色带" value={kind}
    onChange={event=>changePalette(event.currentTarget.value as GridPlotColorKind)}>
    {heatmapPalettePresets.map(({id,label})=><option key={id} value={id}>{label}</option>)}
  </select></label>;
  const raster:ScientificRasterLayer={
    bounds,ready:(!showHeatmap||failure===undefined)&&!contourPending&&!contourResult?.error,
    showScale:showHeatmap,palette:kind,retainedRange,scale:{value:scale,change:changeScale,positionForScalar:mapping.position,
      extraControls:<><div className="grid-plot-toolbar">{paletteControl}</div>{contourControls(true)}</>},
    readout:point=>{
      const index=gridMapSampleIndex(data,bounds,point);
      inspect.current?.(index===undefined ? undefined : {data,index});
    },
    render(geometry){
      const {transform,...rect}=gridMapRasterRect(data,bounds,geometry);
      return <>
        {showHeatmap&&<g transform={transform} pointerEvents="none">
          <foreignObject data-grid-raster-frame="" {...rect}>
            <canvas ref={connectCanvas} data-grid-raster="" width={data.nx} height={data.ny}
              style={{display:'block',width:'100%',height:'100%'}}/>
          </foreignObject>
        </g>}
        {isSlice&&(contourEnabled||contourOptions.atoms||!!projectedPaths?.length)&&
          <GridContourLayer paths={paths} atoms={projectedAtoms??[]} projectedPaths={projectedPaths}
            options={contourOptions} geometry={geometry}/>}
      </>;
    },
    captureSvg(node,signal){
      if(contourPending||contourResult?.error)throw Error('当前等高线尚未准备好。');
      if(!showHeatmap)return Promise.resolve(serializeOptimizationSvg(node));
      const frame=painted.current;
      if(frame?.data!==data||frame.mapping!==mapping||frame.canvas.closest('svg')!==node)throw Error('当前格点图的像素层尚未准备好。');
      return captureMapVector(node,frame.canvas,signal);
    },
  };
  const unit=data.coordinateUnit==='angstrom'?'Å':'bohr';
  const tables=tableExports(data,name);
  return <>
    <ScientificPlot exportReady={exportReady} title={titles[data.mode]} xLabel={'x ('+unit+')'} yLabel={'y ('+unit+')'} series={emptySeries}
      testId="grid-map-plot" appearanceKey={plotId} figureRecord={record} raster={raster}
      exportFileName={name} exportText={tables.txt} tableExports={{csv:tables.csv,tsv:tables.tsv}}
      axisContext={data.coordinateUnit} resetKey={data.coordinateUnit}
      reverseX={reverseX} reverseY={reverseY}
      mcpConfigurations={isSlice?{contours:{
        schema:objectSchema({mode:settingEnum(['off','overlay','lines']),levelMode:settingEnum(['auto','manual']),
          count:{type:'integer',minimum:1,maximum:0xffffffff},levels:settingArray(settingNumber),
          width:settingPositive,dash:settingEnum(['solid','dash','dot']),labels:settingBool,atoms:settingBool}),
        read:()=>({...contourOptions}),
        apply(values){
          const delta=values as Partial<GridContourOptions>;
          changeContours(delta.levels ? {...delta,levels:[...new Set(delta.levels)].sort((a,b)=>a-b)} : delta);
        },
      }}:undefined}
      metadata={{...plotMetadata(data),samplingBounds:sampled,sampleShape:[data.nx,data.ny],
        colorMapping:{palette:kind,interpolation:'linear',range:mapping.range,colors:mapping.colors},
        ...(contourEnabled?{contours:{...contourOptions,pathCount:paths.length}}:{})}}
      toolbar={<>{windowAction}{contourControls(false)}</>} embeddedPresetEditor={embeddedPresetEditor}/>
    {showHeatmap&&failure&&<DismissibleNotice identity={failure}>{failure}</DismissibleNotice>}
    {contourResult?.error&&<DismissibleNotice identity={contourResult.error}>{contourResult.error}</DismissibleNotice>}
    <GridMapReadout data={data} output={inspect}/>
  </>;
}

export function GridPlot(props: GridPlotProps) {
  const {data}=props;
  const name=(props.name||'CUBE-'+data.mode).replace(/[\\/:*?"<>|]+/g,'-');
  return <div className="grid-plot">
    {data.kind==='map'?<GridMap {...props} data={data} name={name}/>:<GridCurve {...props} data={data} name={name}/>}
    <GridCoverage data={data}/>
  </div>;
}
export default GridPlot;
