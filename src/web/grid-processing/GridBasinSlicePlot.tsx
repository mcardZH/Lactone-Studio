import { useEffect, useMemo, useState } from 'react';
import { assertResultNotAborted } from '../../results/contracts';
import { defaultHeatmapPalette } from '../../results/scientific-plot-editing';
import type { ScientificPlotSeries } from '../../results/scientific-plot';
import { DismissibleNotice } from '../DismissibleNotice';
import { ScientificPlot, type ScientificRasterLayer } from '../results/ScientificPlot';
import { serializeOptimizationSvg } from '../results/optimization-export';
import { GridAnalysisFigure, type GridAnalysisFigureIdentity } from './GridAnalysisFigure';
import { gridAnalysisNumber as number } from './grid-analysis-presentation';
import type { GridBasinSlice } from './grid-analysis-result';

const emptySeries:readonly ScientificPlotSeries[]=[];
const colors=['#23847d','#365e9d','#a46435','#8a5695','#638147','#ba4c67','#446f95','#9a7b36'];
export function gridBasinColor(label:number) {
  return label>0 ? colors[(label-1)%colors.length] : label===0 ? '#e4e9ed' : '#8a96a0';
}

function basinRaster(slice:GridBasinSlice,selected?:number) {
  const canvas=document.createElement('canvas'), {nx,ny,labels}=slice;
  canvas.width=nx;
  canvas.height=ny;
  const context=canvas.getContext('2d');
  if (!context) throw Error('无法绘制盆区标签。');
  const image=context.createImageData(nx,ny);
  const colors=new Map<number, readonly [number,number,number]>();
  const getColor=(label:number)=>{
    const previous=colors.get(label);
    if(previous) return previous;
    const code=parseInt(gridBasinColor(label).slice(1),16);
    const rgb=[code>>>16,(code>>>8)&255,code&255] as const;
    colors.set(label,rgb);
    return rgb;
  };
  for(let y=0;y<ny;y++) for(let x=0;x<nx;x++) {
    const label=labels[y*nx+x], offset=(y*nx+x)*4;
    const outline=selected!==undefined&&label===selected&&
      (x===0||y===0||x===nx-1||y===ny-1||labels[y*nx+x-1]!==label||labels[y*nx+x+1]!==label||
        labels[(y-1)*nx+x]!==label||labels[(y+1)*nx+x]!==label);
    const [r,g,b]=outline?[255,250,222]:getColor(label);
    image.data[offset]=r;image.data[offset+1]=g;image.data[offset+2]=b;image.data[offset+3]=255;
  }
  context.putImageData(image,0,0);
  return canvas.toDataURL('image/png');
}

function nodeEdges(range:[number,number],count:number):[number,number] {
  const halfStep=count>1?(range[1]-range[0])/(count-1)/2:0;
  return [range[0]-halfStep,range[1]+halfStep];
}

function sourceLabel(slice:GridBasinSlice, xRange:[number,number], yRange:[number,number], point?:{x:number;y:number}) {
  if(!point) return undefined;
  const x=(point.x-xRange[0])/(xRange[1]-xRange[0]);
  const y=(yRange[1]-point.y)/(yRange[1]-yRange[0]);
  if(!Number.isFinite(x)||!Number.isFinite(y)||x<0||x>1||y<0||y>1) return undefined;
  const index=Math.min(slice.ny-1,Math.floor(y*slice.ny))*slice.nx+Math.min(slice.nx-1,Math.floor(x*slice.nx));
  return slice.labels[index];
}

export function GridBasinSlicePlot({slice,fieldId,selected,onSelect,plotId,documentId,resultId}:GridAnalysisFigureIdentity & {
  slice:GridBasinSlice; fieldId:string; selected?:number; onSelect(id:number):void;
}) {
  const [rendered,setRendered]=useState<{slice:GridBasinSlice;selected?:number;href?:string;error?:string}>();
  const [hover,setHover]=useState<{x:number;y:number;label:number}>();
  useEffect(()=>{
    if(slice.nx<1||slice.ny<1||slice.labels.length!==slice.nx*slice.ny)return;
    try {setRendered({slice,selected,href:basinRaster(slice,selected)});}
    catch(error){setRendered({slice,selected,error:error instanceof Error?error.message:String(error)});}
  },[slice,selected]);
  const current=rendered?.slice===slice&&rendered.selected===selected?rendered:undefined;
  const raster = useMemo<ScientificRasterLayer>(()=>{
    const x=nodeEdges(slice.xRange,slice.nx), y=nodeEdges(slice.yRange,slice.ny);
    return {
    bounds:{x,y},ready:!!current?.href,palette:defaultHeatmapPalette,showScale:false,
    readout(point) {
      const label=sourceLabel(slice,x,y,point);
      const next=point&&label!==undefined?{...point,label}:undefined;
      setHover(previous=>previous?.x===next?.x&&previous?.y===next?.y&&previous?.label===next?.label?previous:next);
    },
    select(point) {const id=sourceLabel(slice,x,y,point); if(id!==undefined&&id>0)onSelect(id);},
    render(g) {
      if(!current?.href)return null;
      const x0=g.x(x[0]),x1=g.x(x[1]),y0=g.y(y[1]),y1=g.y(y[0]);
      return <image href={current.href} x={Math.min(x0,x1)} y={Math.min(y0,y1)} width={Math.abs(x1-x0)} height={Math.abs(y1-y0)}
        transform={x0<=x1&&y0<=y1?undefined:`translate(${x0>x1?x0+x1:0} ${y0>y1?y0+y1:0}) scale(${x0>x1?-1:1} ${y0>y1?-1:1})`}
        preserveAspectRatio="none" style={{imageRendering:'pixelated'}} data-grid-basin-raster="true"/>;
    },
    async captureSvg(node,signal) {
      assertResultNotAborted(signal);
      if(!current?.href||!node.querySelector('[data-grid-basin-raster]'))throw Error('盆区切片尚未绘制。');
      return serializeOptimizationSvg(node);
    },
    };
  },[slice,current?.href,onSelect]);
  if(slice.nx<2||slice.ny<2||slice.labels.length!==slice.nx*slice.ny||
    slice.xRange[0]>=slice.xRange[1]||slice.yRange[0]>=slice.yRange[1])
    return <p className="grid-note">这份标签切片没有可绘制的二维格点跨度。</p>;
  return <>
    <GridAnalysisFigure {...{plotId,documentId,resultId}} title="盆区标签切片" kind="grid-basin-slice" reference={fieldId}>
      {windowAction=><ScientificPlot title="盆区标签切片" xLabel="X / Å" yLabel="Y / Å" series={emptySeries}
        raster={raster} appearanceKey={plotId} resetKey={resultId??fieldId} exportFileName="CUBE-basin-slice"
        testId="grid-basin-slice-plot" toolbar={windowAction} metadata={{fieldId,nx:slice.nx,ny:slice.ny,scale:'categorical'}}/>}
    </GridAnalysisFigure>
    {current?.error&&<DismissibleNotice identity={current.error}>{current.error}</DismissibleNotice>}
    <p className="grid-plot-readout" aria-live="off">{hover
      ? 'X '+number(hover.x)+' Å · Y '+number(hover.y)+' Å · '+(hover.label>0?'盆区 '+hover.label:hover.label===0?'未归属':'边界')
      : selected!==undefined?'盆区 '+selected:''}</p>
  </>;
}
