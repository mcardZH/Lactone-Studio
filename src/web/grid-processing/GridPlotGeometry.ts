import {gridMapRanges,type GridMapSampleResult} from '../../results/grid-processing/sampling';
import type {ScientificPlotViewport} from '../../results/scientific-plot';
import type {PlotGeometry} from '../results/ScientificPlotDrawing';

type MapSize=Pick<GridMapSampleResult,'nx'|'ny'|'width'|'height'>;

/** A one-node axis has an exact coordinate but no interval to draw. Give its
 * display cell finite width without changing any sample coordinate. */
export function gridMapViewport(data:MapSize, sampled:ReturnType<typeof gridMapRanges>):ScientificPlotViewport {
  const dx=data.nx>1?data.width/(data.nx-1):0, dy=data.ny>1?data.height/(data.ny-1):0;
  const window=(range:readonly [number,number],pitch:number):[number,number]=>{
    if(range[0]<range[1])return [range[0],range[1]];
    const center=range[0],half=Math.max(pitch>0?pitch/2:.5,Math.abs(center)*4*Number.EPSILON);
    const start=center-half,end=center+half;
    return [Number.isFinite(start)?start:center,Number.isFinite(end)?end:center];
  };
  return {x:window(sampled.x,dy),y:window(sampled.y,dx)};
}

export function gridMapSampleIndex(data:Pick<MapSize,'nx'|'ny'>,bounds:ScientificPlotViewport,point?:{x:number;y:number}) {
  if(!point||!Number.isFinite(point.x)||!Number.isFinite(point.y)||point.x<bounds.x[0]||point.x>bounds.x[1]
    ||point.y<bounds.y[0]||point.y>bounds.y[1])return undefined;
  const ix=data.nx<=1?0:Math.round((point.x-bounds.x[0])/(bounds.x[1]-bounds.x[0])*(data.nx-1));
  const iy=data.ny<=1?0:Math.round((bounds.y[1]-point.y)/(bounds.y[1]-bounds.y[0])*(data.ny-1));
  return iy*data.nx+ix;
}

export function gridMapRasterRect(data:Pick<MapSize,'nx'|'ny'>,bounds:ScientificPlotViewport,geometry:Pick<PlotGeometry,'x'|'y'>) {
  const dx=data.nx>1?(bounds.x[1]-bounds.x[0])/(data.nx-1):0;
  const dy=data.ny>1?(bounds.y[1]-bounds.y[0])/(data.ny-1):0;
  const left=geometry.x(bounds.x[0]-dx/2),right=geometry.x(bounds.x[1]+dx/2);
  const top=geometry.y(bounds.y[1]+dy/2),bottom=geometry.y(bounds.y[0]-dy/2);
  const flipX=left>right,flipY=top>bottom;
  return {x:Math.min(left,right),y:Math.min(top,bottom),width:Math.abs(right-left),height:Math.abs(bottom-top),
    transform:flipX||flipY?'translate('+(flipX?left+right:0)+' '+(flipY?top+bottom:0)+') scale('+(flipX?-1:1)+' '+(flipY?-1:1)+')':undefined};
}
