import type { Atom, Vector3 } from '../../core/types';
import { builderVector } from '../../core/builder-geometry';
import { ELEMENTS } from '../../core/elements';
import type { SurfaceLengthUnit, SurfaceScalarField } from '../../results/surface-contracts';
import { convertGridPosition, type CubeGridPeriodicity } from '../../results/grid-processing/grid-geometry';
import { analyzeCubeRegion, type CubeRegionRequest } from '../../results/grid-processing/region-analysis';
import { computeCubeChargeDisplacement, type CubeChargeDisplacementRequest } from '../../results/grid-processing/charge-displacement';
import { gridPlaneFrame, resolveGridDirection, type GridPlane, type GridSpatialDirection } from '../../results/grid-processing/sampling-geometry';
import { gridCumulativeDirectionReady, type GridCumulativeSettings, type GridRegionSettings } from './grid-analysis-configuration';

const {add,scale,dot,cross}=builderVector;
const coord=['X','Y','Z'] as const;
const principal=['long','middle','short'] as const;

export function gridAnalysisAtomPositions(field: SurfaceScalarField, numbers: readonly number[], unit: SurfaceLengthUnit): Vector3[] {
  const indexed = new Map(field.atoms.map(atom => [atom.sourceIndex, atom.position]));
  return numbers.map(number => {
    const position = indexed.get(number);
    if (!position) throw new Error('原子 ' + number + ' 不属于当前数据场。');
    return convertGridPosition(position,field.grid.coordinateUnit,unit);
  });
}

export function gridRegionRequest(field: SurfaceScalarField, settings: GridRegionSettings): CubeRegionRequest {
  const {region,coordinateUnit = 'angstrom'} = settings;
  if (region.kind !== 'atoms') return {...settings,region,coordinateUnit};
  if (!region.atomIndices.length) throw new Error('请先为区域选择原子或片段。');
  return {...settings,coordinateUnit,region:{kind:'spheres',radius:region.radius,
    centers:gridAnalysisAtomPositions(field,region.atomIndices,coordinateUnit)}};
}

export function gridCumulativeRequest(field: SurfaceScalarField, settings: GridCumulativeSettings, plane?:GridPlane): CubeChargeDisplacementRequest {
  const {direction,coordinateUnit = 'angstrom'} = settings;
  if (!gridCumulativeDirectionReady(direction)) throw new Error('请先确认累计积分的方向。');
  if ((direction.kind==='axis'||direction.kind==='cell')&&!direction.flip) return {...settings,coordinateUnit,direction};
  if (direction.kind==='atoms'&&!direction.flip) {
    const [start,end]=gridAnalysisAtomPositions(field,direction.atomIndices,coordinateUnit);
    return {...settings,coordinateUnit,direction:{kind:'points',start,end}};
  }
  let start:Vector3=[0,0,0], axis:Vector3;
  const signed=(value:Vector3)=>direction.flip?scale(value,-1):value;
  if (direction.kind==='plane') {
    if (!plane) throw new Error('所引用的平面当前不可用。');
    const frame=gridPlaneFrame(plane);
    start=convertGridPosition(frame.center,plane.coordinateUnit??'angstrom',coordinateUnit);
    axis=signed(frame.normal);
  } else if (direction.kind==='cell') {
    const others=([0,1,2] as const).filter(value=>value!==direction.axis);
    const axes=field.grid.axes, normal=cross(axes[others[0]],axes[others[1]]);
    start=convertGridPosition(field.grid.origin,field.grid.coordinateUnit,coordinateUnit);
    axis=signed(dot(normal,axes[direction.axis])<0?scale(normal,-1):normal);
  } else {
    const kind:GridSpatialDirection=direction.kind==='axis'?coord[direction.axis]:direction.kind==='principal'?principal[direction.axis]:
      direction.kind==='line-fit'?'atoms':direction.kind;
    const atomIndices='atomIndices' in direction?direction.atomIndices??[]:[];
    const positions=gridAnalysisAtomPositions(field,atomIndices,'angstrom');
    const atoms=direction.kind==='principal'?field.atoms.flatMap<Atom>(atom=>{
      const element=ELEMENTS[atom.atomicNumber-1];
      if(!element)return [];
      const [x,y,z]=convertGridPosition(atom.position,field.grid.coordinateUnit,'angstrom');
      return [{element,x,y,z,sourceIndex:atom.sourceIndex}];
    }):[];
    const resolved=resolveGridDirection(kind,{positions,atomIndices,structure:{atoms},
      vector:direction.kind==='vector'?direction.vector:undefined,flip:direction.flip});
    if (resolved.center) start=convertGridPosition(resolved.center,'angstrom',coordinateUnit);
    axis=resolved.direction;
  }
  const length=Math.hypot(...axis);
  if (!(length>0&&Number.isFinite(length))) throw new Error('无法确定有限累计方向。');
  return {...settings,coordinateUnit,direction:{kind:'points',start,end:add(start,scale(axis,1/length))}};
}

export async function runGridRegion(field: SurfaceScalarField, settings: GridRegionSettings, options: {
  periodic?: CubeGridPeriodicity; secondary?: SurfaceScalarField; secondaryPeriodic?: CubeGridPeriodicity; signal?: AbortSignal;
}) {
  return analyzeCubeRegion(field,gridRegionRequest(field,settings),options);
}

export async function runGridCumulative(field: SurfaceScalarField, settings: GridCumulativeSettings,
  periodic?: CubeGridPeriodicity, signal?: AbortSignal, plane?:GridPlane) {
  if (settings.direction.kind==='cell'&&!periodic) throw new Error('晶胞方向累计积分需要已确认的晶胞。');
  return computeCubeChargeDisplacement(field,gridCumulativeRequest(field,settings,plane),{periodic,signal});
}
