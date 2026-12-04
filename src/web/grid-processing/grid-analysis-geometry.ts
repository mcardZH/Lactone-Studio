import { builderVector } from '../../core/builder-geometry';
import type { Vector3 } from '../../core/types';
import { convertGridPosition, gridCorners } from '../../results/grid-processing/grid-geometry';
import { gridPlaneFrame, type GridPlane } from '../../results/grid-processing/sampling-geometry';
import type { SurfaceScalarField } from '../../results/surface-contracts';
import type { GridRegionSettings, GridTopologyPointType } from './grid-analysis-configuration';
import type { GridTopologyAnalysis } from './grid-analysis-result';
import { GRID_RANGE_EDGES, gridPlaneCorners } from './grid-view';
import { gridAnalysisAtomPositions } from './grid-workbench-analysis';

export interface GridAnalysisGeometry {
  traces?: readonly { points: readonly Vector3[]; color: string }[];
  points?: readonly { center: Vector3; radius: number; color: string; opacity?: number }[];
  planes?: readonly (readonly [Vector3,Vector3,Vector3,Vector3])[];
}

const {scale,dot,sub} = builderVector;
const regionColor = '#3d91bc';
export function gridAnalysisRegionGeometry(field: SurfaceScalarField, settings: GridRegionSettings): GridAnalysisGeometry | undefined {
  const {region,coordinateUnit = 'angstrom'} = settings;
  const toAngstrom = (value:Vector3) => convertGridPosition(value,coordinateUnit,'angstrom');
  if (region.kind === 'all') return;
  if (region.kind === 'atoms') {
    const radius = toAngstrom([region.radius,0,0])[0];
    const points = gridAnalysisAtomPositions(field,region.atomIndices,'angstrom')
      .map(center=>({center,radius,color:'#75b7ec',opacity:.15}));
    return {points};
  }
  if (region.kind === 'box') {
    const corner = (bits:number) => toAngstrom(region.min.map((start,axis)=>bits & (4>>axis) ? region.max[axis] : start) as Vector3);
    return {traces:GRID_RANGE_EDGES.map(([start,end])=>({points:[corner(start),corner(end)],color:regionColor}))};
  }
  const normal = scale(region.normal,1/Math.hypot(...region.normal));
  const samples = gridCorners(field.grid).map(position=>convertGridPosition(position,field.grid.coordinateUnit,coordinateUnit));
  const scaleFrame = gridPlaneFrame({center:[0,0,0],normal,offset:0,width:1,height:1,pitch:1,coordinateUnit});
  const extent = (axis:Vector3): [number,number] => {
    const values = samples.map(point=>dot(point,axis));
    return [Math.min(...values),Math.max(...values)];
  };
  const xRange=extent(scaleFrame.u), yRange=extent(scaleFrame.v);
  return {planes:[region.from,region.to].map(offset=>gridPlaneCorners({center:[0,0,0],normal,offset,
    width:xRange[1]-xRange[0],height:yRange[1]-yRange[0],pitch:1,coordinateUnit,xRange,yRange}))};
}

const topologyColors: Record<GridTopologyPointType,string> = {attractor:'#ca904d',bond:'#0f8b85',ring:'#6257a6',cage:'#47699b'};
export function gridAnalysisTopologyGeometry(data:GridTopologyAnalysis, selectedId?:number, types?:readonly GridTopologyPointType[]): GridAnalysisGeometry {
  const points = data.points.filter(point=>!types || types.includes(point.type))
    .map(row=>({center:row.position,radius:row.id===selectedId ? .12 : .075,color:topologyColors[row.type]}));
  const traces = data.paths.map(row=>({points:row.points.map(point=>point.position),
    color:selectedId!==undefined && row.endpointIds.includes(selectedId) ? '#148e84' : '#3d91bc'}));
  return {points,traces};
}

export function gridBasinMask(field:SurfaceScalarField,id:number):SurfaceScalarField {
  const key = field.id + ':basin:' + id;
  return {...field,id:key,source:{...field.source,id:key,kind:'derived-cube',producer:'ester-studio'},
    functionLabel:'盆 ' + id + ' 掩膜', valueUnit:'1',
    values:Float64Array.from(field.values,value=>Number(value===id))};
}

export function projectGridTopologyPaths(data:GridTopologyAnalysis,plane:GridPlane) {
  const frame=gridPlaneFrame(plane);
  return data.paths.map(path=>({id:String(path.id),color:'#175b64',points:path.points.map(row=>{
    const relative=sub(convertGridPosition(row.position,'angstrom',plane.coordinateUnit??'angstrom'),frame.center);
    return {x:dot(relative,frame.u),y:dot(relative,frame.v)};
  })}));
}
