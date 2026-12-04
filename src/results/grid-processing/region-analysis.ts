import type { Vector3 } from '../../core/types';
import { builderVector } from '../../core/builder-geometry';
import { assertResultNotAborted } from '../contracts';
import type { SurfaceLengthUnit, SurfaceScalarField } from '../surface-contracts';
import { convertGridPosition, createCubeGridCartesianSampler, gridPoint, inverseGridAxes, resolveCubeGridPeriodicity,
  validateCubeSamplingField, type CubeGridPeriodicity } from './grid-geometry';
import { cubeIntegralUnits, cubeVolumeElement, cubeVoxelSum, type GridIntegral } from './grid-integrals';

export interface CubeValueRange { min?: number; max?: number }
export type CubeRegion =
  | { kind: 'all' }
  | { kind: 'box'; min: Vector3; max: Vector3 }
  | { kind: 'slab'; normal: Vector3; from: number; to: number }
  | { kind: 'spheres'; centers: readonly Vector3[]; radius: number };
export interface CubeRegionRequest {
  region: CubeRegion;
  coordinateUnit?: SurfaceLengthUnit;
  valueRange?: CubeValueRange;
  secondaryRange?: CubeValueRange;
  histogram?: CubeValueRange & { bins: number };
  createMask?: boolean;
}
export interface CubeRegionBin { lower: number; upper: number; count: number; volume: number; fraction: number }
export interface CubeRegionHistogram {
  bins: CubeRegionBin[];
  min: number | null;
  max: number | null;
  underflowVolume: number;
  overflowVolume: number;
  valueUnit: string | null;
  volumeUnit: string;
}
export interface CubeRegionResult {
  method: 'voxel-sum';
  fieldId: string;
  sourceRevision: string;
  secondaryFieldId?: string;
  secondarySourceRevision?: string;
  valueUnit: string | null;
  integral: GridIntegral;
  statistics: { min: number | null; max: number | null; mean: number | null };
  counts: { total: number; geometric: number; selected: number; valid: number; unclassified: number };
  selectedVolume: number;
  validVolume: number;
  geometricVolume: number;
  unclassifiedVolume: number;
  volumeUnit: string;
  voxelVolume: number;
  histogram?: CubeRegionHistogram;
  mask?: SurfaceScalarField;
}

const { dot, scale, sub } = builderVector;
const finiteVector = (v: Vector3) => v.length === 3 && v.every(Number.isFinite);
const within = (value: number, range: CubeValueRange) => (range.min === undefined || value >= range.min)
  && (range.max === undefined || value <= range.max);
const hasBounds = (range?: CubeValueRange): range is CubeValueRange => range?.min !== undefined || range?.max !== undefined;
function verifyRange(range?: CubeValueRange) {
  if (!range) return;
  if (range.min !== undefined && !Number.isFinite(range.min) || range.max !== undefined && !Number.isFinite(range.max)
    || range.min !== undefined && range.max !== undefined && range.min > range.max) throw Error('标量上下限须为有序有限数。');
}

function regionPredicate(region: CubeRegion, field: SurfaceScalarField, unit: SurfaceLengthUnit,
  periods: readonly (number|null)[], signal?: AbortSignal): ((point: Vector3) => boolean) | undefined {
  switch (region.kind) {
    case 'all': return;
    case 'box': {
      if (!finiteVector(region.min) || !finiteVector(region.max) || region.min.some((value,axis)=>value>region.max[axis]))
        throw Error('世界坐标盒需要每轴有序的有限边界。');
      return point=>point.every((v,axis)=>v>=region.min[axis]&&v<=region.max[axis]);
    }
    case 'slab': {
      const length = Math.hypot(...region.normal);
      if (!finiteVector(region.normal) || !(length>0&&Number.isFinite(length)) ||
        !Number.isFinite(region.from) || !Number.isFinite(region.to) || region.from>region.to)
        throw Error('平行平面区域需要有限非零法向和有序的有符号平面位置。');
      const normal = scale(region.normal,1/length);
      return point=>{ const position=dot(normal,point); return position>=region.from&&position<=region.to; };
    }
    case 'spheres': {
      const { centers, radius } = region;
      if (!centers.length || !centers.every(finiteVector) || !Number.isFinite(radius) || radius<=0)
        throw Error('原子或片段邻域需要实际中心和正的有限半径。');
      if (!periods.some(Boolean)) return point=>centers.some(center=>Math.hypot(...sub(point,center))<=radius);
      const axes = field.grid.axes.map(axis=>convertGridPosition(axis,field.grid.coordinateUnit,unit)) as [Vector3,Vector3,Vector3];
      const inverse = inverseGridAxes(axes);
      const reach = inverse.map(row=>radius*Math.hypot(...row));
      const periodsInSpace = axes.map((axis,i)=>scale(axis,periods[i]??0));
      return point=>centers.some(center=>{
        const delta = sub(point,center), fractions = inverse.map(row=>dot(row,delta));
        const near = fractions.map((value,axis)=>periods[axis]===null?0:Math.round(value/periods[axis]!));
        const inside = (i:number,j:number,k:number) => Math.hypot(
          delta[0]-i*periodsInSpace[0][0]-j*periodsInSpace[1][0]-k*periodsInSpace[2][0],
          delta[1]-i*periodsInSpace[0][1]-j*periodsInSpace[1][1]-k*periodsInSpace[2][1],
          delta[2]-i*periodsInSpace[0][2]-j*periodsInSpace[1][2]-k*periodsInSpace[2][2]) <= radius;
        if (inside(near[0],near[1],near[2])) return true;
        // A skew lattice can place the nearest image outside the independently
        // rounded axes. Reciprocal row lengths bound every possible sphere hit.
        const bounds = periods.map((period,axis)=>period===null?[0,0]:[
          Math.ceil((fractions[axis]-reach[axis])/period),Math.floor((fractions[axis]+reach[axis])/period)]);
        if (bounds.some(pair=>!pair.every(Number.isSafeInteger))) throw Error('球邻域的周期镜像超出可精确表示的整数范围。');
        let visits=0;
        for(let i=bounds[0][0];i<=bounds[0][1];i++)for(let j=bounds[1][0];j<=bounds[1][1];j++)for(let k=bounds[2][0];k<=bounds[2][1];k++) {
          if ((visits++ & 1023)===0) assertResultNotAborted(signal);
          if (inside(i,j,k)) return true;
        }
        return false;
      });
    }
  }
}

/** Native voxel weighting, with shared affine sampling only for the secondary filter. */
export async function analyzeCubeRegion(field: SurfaceScalarField, request: CubeRegionRequest, options: {
  periodic?: CubeGridPeriodicity; secondary?: SurfaceScalarField; secondaryPeriodic?: CubeGridPeriodicity; signal?: AbortSignal;
} = {}): Promise<CubeRegionResult> {
  const { signal, periodic, secondary, secondaryPeriodic } = options;
  assertResultNotAborted(signal);
  validateCubeSamplingField(field);
  verifyRange(request.valueRange); verifyRange(request.secondaryRange); verifyRange(request.histogram);
  if (request.histogram && (!Number.isSafeInteger(request.histogram.bins) || request.histogram.bins<1))
    throw Error('体积分布需要正整数分箱数。');
  const primaryRange = hasBounds(request.valueRange) ? request.valueRange : undefined;
  const secondaryRange = hasBounds(request.secondaryRange) ? request.secondaryRange : undefined;
  if (secondaryRange && !secondary) throw Error('已指定第二场阈值，请先选择取样场。');
  const periods = periodic ? resolveCubeGridPeriodicity(field,periodic) : [null,null,null];
  const unit = request.coordinateUnit ?? 'angstrom';
  const { grid, values, validDomain } = field, [nx,ny,nz] = grid.dimensions;
  const axisNodes = grid.dimensions.map((n,axis)=>periods[axis]??n) as GridIntegral['axisNodes'];
  const physicalGrid = { ...grid, coordinateUnit:unit, origin:convertGridPosition(grid.origin,grid.coordinateUnit,unit),
    axes:grid.axes.map(axis=>convertGridPosition(axis,grid.coordinateUnit,unit)) as typeof grid.axes };
  const inRegion = regionPredicate(request.region,field,unit,periods,signal);
  const readSecondary = secondaryRange && secondary ? createCubeGridCartesianSampler(secondary,{coordinateUnit:unit,periodic:secondaryPeriodic}) : undefined;
  const units = cubeIntegralUnits(field.valueUnit,grid.coordinateUnit), voxelVolume = cubeVolumeElement(grid,units.lengthUnit);
  if (!(voxelVolume>0&&Number.isFinite(voxelVolume))) throw Error('格点体积元超出可表示范围。');
  const sum = cubeVoxelSum();
  const counts = { total:axisNodes[0]*axisNodes[1]*axisNodes[2],geometric:0,selected:0,valid:0,unclassified:0 };
  const validSource = (i:number)=>validDomain.kind==='full-grid'||validDomain.kind==='node-mask'&&validDomain.mask[i]===1;
  let mean=0, minimum=Infinity, maximum=-Infinity;
  const maskValues = request.createMask ? new Float64Array(values.length) : undefined;
  let unknownMask: Uint8Array | undefined;
  let deadline=performance.now()+8, visits=0;

  async function visit(includeEndpoint: boolean, consume: (i:number, relation:number, known:boolean, counted:boolean)=>void) {
    const [xCount,yCount,zCount] = includeEndpoint ? [nx,ny,nz] : axisNodes;
    for(let x=0;x<xCount;x++)for(let y=0;y<yCount;y++)for(let z=0;z<zCount;z++) {
      if ((visits++ & 2047)===0 && performance.now()>=deadline) {
        await new Promise<void>(resolve=>setTimeout(resolve,0));
        assertResultNotAborted(signal);
        deadline=performance.now()+8;
      }
      const i=(x*ny+y)*nz+z;
      const counted=x<axisNodes[0]&&y<axisNodes[1]&&z<axisNodes[2];
      const point=(inRegion||readSecondary)?gridPoint(physicalGrid,x,y,z):undefined;
      if (inRegion && !inRegion(point!)) { consume(i,0,false,counted); continue; }
      const known=validSource(i);
      if (primaryRange && known && !within(values[i],primaryRange)) { consume(i,1,known,counted); continue; }
      const other = readSecondary?.(...point!);
      if (secondaryRange && other!=null && !within(other,secondaryRange)) { consume(i,1,known,counted); continue; }
      // A second field outside its source volume has no quantitative sample.
      const unresolved = primaryRange&&!known || secondaryRange&&other==null;
      consume(i,unresolved?2:3,known,counted);
    }
  }

  await visit(!!maskValues,(i,relation,known,counted)=>{
    if(maskValues) {
      if(relation===3)maskValues[i]=1;
      if(relation===2)(unknownMask??=new Uint8Array(values.length).fill(1))[i]=0;
    }
    if(!counted||relation===0)return;
    counts.geometric++;
    if(relation===2)counts.unclassified++;
    if(relation!==3)return;
    counts.selected++;
    if(!known)return;
    const value=values[i], n=++counts.valid;
    minimum=Math.min(minimum,value); maximum=Math.max(maximum,value);
    mean=mean*((n-1)/n)+value/n;
    sum.add(value);
  });
  const result: CubeRegionResult = {
    method:'voxel-sum', fieldId:field.id, sourceRevision:field.source.revision, valueUnit:field.valueUnit,
    ...(secondaryRange&&secondary?{secondaryFieldId:secondary.id,secondarySourceRevision:secondary.source.revision}:{}),
    integral:{...sum.values(voxelVolume,counts.valid),unit:units.volumeIntegral,validNodes:counts.valid,domainNodes:counts.selected,axisNodes},
    statistics:{min:counts.valid?minimum:null,max:counts.valid?maximum:null,mean:counts.valid?mean:null},
    counts, selectedVolume:counts.selected*voxelVolume, validVolume:counts.valid*voxelVolume,
    geometricVolume:counts.geometric*voxelVolume, unclassifiedVolume:counts.unclassified*voxelVolume,
    volumeUnit:units.volume, voxelVolume,
  };
  if (request.histogram) {
    const {min:lower,max:upper}=request.histogram, observed=result.statistics;
    const min=lower??(observed.min===null?upper??null:Math.min(observed.min,upper??Infinity));
    const max=upper??(observed.max===null?lower??null:Math.max(observed.max,lower??-Infinity));
    const histogram:CubeRegionHistogram={min,max,bins:[],underflowVolume:0,overflowVolume:0,valueUnit:field.valueUnit,volumeUnit:units.volume};
    if (min!==null&&max!==null&&min<=max) {
      const binCount=min===max?1:request.histogram.bins, bins=new Float64Array(binCount);
      const span=max-min, scale=Math.max(Math.abs(min),Math.abs(max)), scaledMin=min/(scale||1), scaledMax=max/(scale||1);
      const fraction=(value:number)=>Number.isFinite(span)?(value-min)/span:(value/scale-scaledMin)/(scaledMax-scaledMin);
      const boundary=(index:number)=>index===0?min:index===bins.length?max:min*(1-index/bins.length)+max*(index/bins.length);
      let under=0,over=0;
      await visit(false,(i,relation,known)=>{
        if(relation!==3||!known)return;
        const value=values[i];
        if(value<min)under++;
        else if(value>max)over++;
        else bins[min===max?0:Math.min(bins.length-1,Math.floor(fraction(value)*bins.length))]++;
      });
      for(let i=0;i<bins.length;i++){
        if ((i&2047)===0 && performance.now()>=deadline) {
          await new Promise<void>(resolve=>setTimeout(resolve,0));
          assertResultNotAborted(signal);
          deadline=performance.now()+8;
        }
        histogram.bins.push({lower:boundary(i),upper:boundary(i+1),count:bins[i],volume:bins[i]*voxelVolume,
          fraction:counts.valid?bins[i]/counts.valid:0});
      }
      histogram.underflowVolume=under*voxelVolume;histogram.overflowVolume=over*voxelVolume;
    }
    result.histogram=histogram;
  }
  if(maskValues){
    const id=crypto.randomUUID();
    result.mask={
      ...field, id, function:'external', functionLabel:'区域 0/1 掩膜', valueUnit:'1', values:maskValues,
      source:{id,revision:id,name:'region-mask.cub',kind:'derived-cube',producer:'ester-studio'},
      definitionEvidence:{kind:'user-provided',description:'在原 CUB 节点按区域和已知阈值独立分类。'},
      validDomain:unknownMask ? {kind:'node-mask',mask:unknownMask,evidence:'阈值缺样的节点未完成二值分类。'}
        : {kind:'full-grid',evidence:'全部节点的区域分类已知。'},
    };
  }
  assertResultNotAborted(signal);
  return result;
}
