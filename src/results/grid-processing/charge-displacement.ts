import type { Vector3 } from '../../core/types';
import { builderVector } from '../../core/builder-geometry';
import { assertResultNotAborted } from '../contracts';
import type { SurfaceGrid, SurfaceLengthUnit, SurfaceScalarField } from '../surface-contracts';
import { convertGridPosition, createGridCellInterpolator, inverseGridAxes, resolveCubeGridPeriodicity,
  validateCubeSamplingField, type CubeGridPeriodicity } from './grid-geometry';
import { cubeIntegralUnits, cubeVolumeElement } from './grid-integrals';

type Axis = 0 | 1 | 2;
const AXES = [0,1,2] as const;
const { add, sub, scale, cross, dot } = builderVector;
const worldAxes: SurfaceGrid['axes'] = [[1,0,0],[0,1,0],[0,0,1]];
const zero: Vector3 = [0,0,0];

export type CubeChargeDisplacementDirection = { kind:'cell'; axis:Axis } | { kind:'axis'; axis:Axis }
  | { kind:'points'; start:Vector3; end:Vector3 };
export interface CubeChargeDisplacementRequest {
  direction: CubeChargeDisplacementDirection;
  coordinateUnit?: SurfaceLengthUnit;
  from?: number;
  to?: number;
  step?: number;
  reference?: number;
}
export interface CubeChargeDisplacementGeometry {
  /** Center of the viewing plane at position zero. */
  origin: Vector3;
  normal: Vector3;
  uAxis: Vector3;
  width: number;
  height: number;
  coordinateUnit: SurfaceLengthUnit;
  from: number;
  to: number;
  step: number;
  reference: number;
}
export interface CubeChargeDisplacementPoint {
  position: number;
  planeIntegral: number | null;
  cumulative: number | null;
  validCumulative: number | null;
  area: number;
  validArea: number;
  coverage: number;
  cumulativeCoverage: number;
  coveredVolume: number;
  requestedVolume: number;
}
export interface CubeChargeDisplacementResult {
  method: 'trilinear-section';
  fieldId: string;
  sourceRevision: string;
  fieldLabel: string;
  valueUnit: string | null;
  coordinateUnit: SurfaceLengthUnit;
  areaUnit: string;
  volumeUnit: string;
  planeIntegralUnit: string | null;
  cumulativeUnit: string | null;
  direction: CubeChargeDisplacementDirection;
  geometry: CubeChargeDisplacementGeometry;
  from: number;
  to: number;
  step: number;
  reference: number;
  points: CubeChargeDisplacementPoint[];
}

function unitVector(v: Vector3) {
  const size=Math.hypot(...v);
  if (v.length!==3 || !(size>0&&Number.isFinite(size))) throw Error('法向需要有限且不重合的两个端点。');
  return v.map(value=>value/size) as Vector3;
}

function chargeFrame(field:SurfaceScalarField,direction:CubeChargeDisplacementDirection,
  coordinateUnit:SurfaceLengthUnit,periodic?:CubeGridPeriodicity) {
  const grid=field.grid, periods=periodic?resolveCubeGridPeriodicity(field,periodic):[null,null,null];
  const steps=grid.dimensions.map((length,axis)=>periods[axis]??length-1) as Vector3;
  if(steps.some(step=>step<1))throw Error('累计体积分需要三个方向均有非零物理跨度。');
  const axes=grid.axes.map(axis=>convertGridPosition(axis,grid.coordinateUnit,coordinateUnit)) as SurfaceGrid['axes'];
  const start=convertGridPosition(grid.origin,grid.coordinateUnit,coordinateUnit);
  let anchor=zero, normal:Vector3, uAxis:Vector3;
  if(direction.kind==='points'){
    if (![direction.start,direction.end].every(point=>point.length===3&&point.every(Number.isFinite))) throw Error('两点定向需要有限世界坐标。');
    anchor=direction.start;
    normal=unitVector(sub(direction.end,direction.start));
    const seed=worldAxes.reduce((best,axis)=>Math.abs(dot(axis,normal))<Math.abs(dot(best,normal))?axis:best);
    uAxis=unitVector(sub(seed,scale(normal,dot(seed,normal))));
  }else {
    if(!AXES.includes(direction.axis))throw Error('请选择一个有效积分轴。');
    const planeAxes=AXES.filter(axis=>axis!==direction.axis);
    if(direction.kind==='cell'){
      if(!periodic)throw Error('晶胞方向累计积分需要已确认的晶胞。');
      anchor=start;
      normal=unitVector(cross(axes[planeAxes[0]],axes[planeAxes[1]]));
      if(dot(normal,axes[direction.axis])<0)normal=scale(normal,-1);
      uAxis=unitVector(axes[planeAxes[0]]);
    }else{
      normal=worldAxes[direction.axis];uAxis=worldAxes[planeAxes[0]];
    }
  }
  const vAxis=cross(normal,uAxis), localStart=sub(start,anchor);
  const components=(axis:Vector3)=>axes.map(edge=>dot(edge,axis)) as Vector3;
  const limits=(axis:Vector3,projections=components(axis))=>{
    const base=dot(axis,localStart), spans=projections.map((value,i)=>value*steps[i]);
    return [base+spans.reduce((sum,value)=>sum+Math.min(0,value),0),
      base+spans.reduce((sum,value)=>sum+Math.max(0,value),0)] as const;
  };
  const projected=components(normal);
  if(direction.kind==='cell')for(const axis of AXES)if(axis!==direction.axis)projected[axis]=0;
  const [from,to]=limits(normal,projected), [left,right]=limits(uAxis), [bottom,top]=limits(vAxis);
  const spacing=direction.kind==='cell' ? projected[direction.axis] :
    1/Math.max(...inverseGridAxes(axes).map(row=>Math.abs(dot(row,normal))));
  const midpoint=(a:number,b:number)=>a/2+b/2;
  const geometry:CubeChargeDisplacementGeometry={
    origin:add(anchor,add(scale(uAxis,midpoint(left,right)),scale(vAxis,midpoint(bottom,top)))),
    normal,uAxis,width:right-left,height:top-bottom,coordinateUnit,from,to,step:spacing,reference:from,
  };
  if(!geometry.origin.every(Number.isFinite) || !(geometry.width>0&&Number.isFinite(geometry.width)
    &&geometry.height>0&&Number.isFinite(geometry.height)&&spacing>0&&Number.isFinite(spacing)&&from<to&&Number.isFinite(to-from)))
    throw Error('沿所选方向无法表示有限的取样范围或层距。');
  return {geometry,projected,axes,steps,periods,vAxis,base:dot(normal,localStart)};
}

export function cubeChargeDisplacementGeometry(field:SurfaceScalarField,direction:CubeChargeDisplacementDirection,
  coordinateUnit:SurfaceLengthUnit='angstrom',periodic?:CubeGridPeriodicity):CubeChargeDisplacementGeometry {
  return chargeFrame(field,direction,coordinateUnit,periodic).geometry;
}

async function outputPositions(from:number,to:number,step:number,signal?:AbortSignal) {
  const ratio=(to-from)/step, nearest=Math.round(ratio);
  const segments=Math.max(1,Math.ceil(Math.abs(ratio-nearest)<=4*Number.EPSILON*ratio?nearest:ratio));
  if(!Number.isSafeInteger(segments)||segments+1>0xffffffff)throw Error('累计曲线点数超出可索引范围，请增大步长。');
  const positions=[from];
  let deadline=performance.now()+8;
  for(let i=1;i<segments;i++){
    if((i&2047)===0&&performance.now()>=deadline){
      await new Promise<void>(resolve=>setTimeout(resolve,0));
      assertResultNotAborted(signal);
      deadline=performance.now()+8;
    }
    const value=from+i*step;
    if(value<=positions[i-1]||value>=to)throw Error('当前坐标或步长无法区分相邻取样位置。');
    positions.push(value);
  }
  positions.push(to);
  return positions;
}

const CORNERS:Vector3[] = Array.from({length:8},(_,i)=>[i>>2,(i>>1)&1,i&1]);
const EDGES = [1,2,4].flatMap(bit=>CORNERS.flatMap((_,i)=>i&bit?[]:[[i,i|bit] as const]));
const GAUSS3=[[-Math.sqrt(3/5),5/9],[0,8/9],[Math.sqrt(3/5),5/9]] as const;
const GAUSS2=[-Math.sqrt(1/3),Math.sqrt(1/3)] as const;
const TRIANGLE_POINTS=GAUSS3.flatMap(([z,w])=>GAUSS2.map(t=>{
  const r=(1+z)/2,s=(1+t)/2;
  return {a:(1-r)*(1-s),b:r,c:(1-r)*s,weight:w*(1-r)/2};
}));
type Measure = { amount:number; known:number; missing:number };
type AccumulatedMeasure = Measure & { correction:number };
const emptyMeasure = ():AccumulatedMeasure=>({amount:0,correction:0,known:0,missing:0});

function planeSection(axes:SurfaceGrid['axes'], offsets:number[], events:number[], uAxis:Vector3, vAxis:Vector3,
  sample:(fraction:Vector3)=>number|null, axis:Axis|undefined, projected:Vector3) {
  if(axis!==undefined){
    const [a,b]=AXES.filter(item=>item!==axis);
    const area=Math.hypot(...cross(axes[a],axes[b]));
    return (depth:number):Measure=>{
      const fraction:Vector3=[.5,.5,.5];fraction[axis]=Math.max(0,Math.min(1,depth/projected[axis]));
      const value=sample(fraction);
      return value===null?{amount:0,known:0,missing:area}:{amount:area*value,known:area,missing:0};
    };
  }
  const physical=(point:Vector3):Vector3=>[
    point[0]*axes[0][0]+point[1]*axes[1][0]+point[2]*axes[2][0],
    point[0]*axes[0][1]+point[1]*axes[1][1]+point[2]*axes[2][1],
    point[0]*axes[0][2]+point[1]*axes[1][2]+point[2]*axes[2][2],
  ];
  const planar=CORNERS.map(corner=>{const space=physical(corner);return [dot(space,uAxis),dot(space,vAxis)];});
  const edges=EDGES.filter(([a,b])=>offsets[a]!==offsets[b]).map(([a,b])=>{
    const origin=CORNERS[a], delta=sub(CORNERS[b],origin);
    const distance=offsets[b]-offsets[a], u=planar[a][0],v=planar[a][1];
    const du=planar[b][0]-u,dv=planar[b][1]-v;
    const fraction=(depth:number)=>Math.max(0,Math.min(1,(depth-offsets[a])/distance));
    return {
      from:Math.min(offsets[a],offsets[b]),to:Math.max(offsets[a],offsets[b]),
      at(depth:number){
        const t=fraction(depth);
        return {x:u+du*t,y:v+dv*t,point:[origin[0]+delta[0]*t,origin[1]+delta[1]*t,origin[2]+delta[2]*t]};
      },
    };
  });
  // A cell's crossing edges and their cyclic order stay fixed between
  // projected corner events. Compute that topology once for the whole grid.
  const polygons=events.slice(1).map((stop,i)=>{
    const start=events[i],mid=start/2+stop/2;
    const edgesAtDepth=edges.filter(edge=>edge.from<=start&&edge.to>=stop);
    const atMid=edgesAtDepth.map(edge=>({edge,...edge.at(mid)}));
    const count=atMid.length;
    const x=atMid.reduce((sum,p)=>sum+p.x/count,0),y=atMid.reduce((sum,p)=>sum+p.y/count,0);
    return atMid.sort((a,b)=>Math.atan2(a.y-y,a.x-x)-Math.atan2(b.y-y,b.x-x)).map(row=>row.edge);
  });
  return (depth:number):Measure=>{
    const result:Measure={amount:0,known:0,missing:0};
    const event=lowerBound(events,depth), onCorner=events[event]===depth;
    const slot=Math.min(polygons.length-1,Math.max(0,event-(onCorner?0:1)));
    const ordered=polygons[slot].map(edge=>edge.at(depth));
    const a=ordered[0];
    for(let i=1;i+1<ordered.length;i++){
      const b=ordered[i],c=ordered[i+1];
      const area=Math.abs((b.x-a.x)*(c.y-a.y)-(b.y-a.y)*(c.x-a.x))/2;
      if(!area)continue;
      let average=0, known=true;
      // A Duffy transform turns the triangle into a square. 3×2 Gaussian
      // points exactly integrate the cubic cell polynomial, including its Jacobian.
      for(const weights of TRIANGLE_POINTS){
        const value=sample([
          a.point[0]*weights.a+b.point[0]*weights.b+c.point[0]*weights.c,
          a.point[1]*weights.a+b.point[1]*weights.b+c.point[1]*weights.c,
          a.point[2]*weights.a+b.point[2]*weights.b+c.point[2]*weights.c,
        ]);
        if(value===null){known=false;break;}
        average+=value*weights.weight;
      }
      if(known){result.known+=area;result.amount+=area*average;}
      else result.missing+=area;
    }
    return result;
  };
}

function lowerBound(values:number[],value:number){
  let low=0,high=values.length;
  while(low<high){const middle=low+Math.floor((high-low)/2);if(values[middle]<value)low=middle+1;else high=middle;}
  return low;
}
function addAmount(target:AccumulatedMeasure,value:number) {
  const sum=target.amount, next=sum+value;
  target.correction+=Math.abs(sum)>=Math.abs(value)?(sum-next)+value:(value-next)+sum;
  target.amount=next;
}

/** Exact trilinear plane and enclosed-volume integration over one physical grid domain. */
export async function computeCubeChargeDisplacement(field:SurfaceScalarField,request:CubeChargeDisplacementRequest,
  options:{periodic?:CubeGridPeriodicity;signal?:AbortSignal}={}):Promise<CubeChargeDisplacementResult>{
  const {signal,periodic}=options;
  assertResultNotAborted(signal);
  validateCubeSamplingField(field);
  const coordinateUnit=request.coordinateUnit??'angstrom';
  const frame=chargeFrame(field,request.direction,coordinateUnit,periodic), {axes,projected,steps,periods,vAxis,base}=frame;
  const from=request.from??frame.geometry.from,to=request.to??frame.geometry.to,step=request.step??frame.geometry.step;
  const reference=request.reference??from;
  if(![from,to,step,reference,to-from].every(Number.isFinite)||!(to>from&&step>0))
    throw Error('累计曲线需要递增有限范围、正步长和有限参考位置。');
  const cuts=await outputPositions(from,to,step,signal), refIndex=lowerBound(cuts,reference);
  const extra=cuts[refIndex]!==reference;
  if(extra)cuts.splice(refIndex,0,reference);
  const plane:AccumulatedMeasure[]=[],interval:AccumulatedMeasure[]=[];
  const offsets=CORNERS.map(point=>dot(point,projected)), events=[...new Set(offsets)].sort((a,b)=>a-b);
  const minimum=events[0],maximum=events.at(-1)!;
  const nonzero=AXES.filter(axis=>projected[axis]!==0), parallel=nonzero.length===1?nonzero[0]:undefined;
  const unitVolume=cubeVolumeElement(field.grid,coordinateUnit);
  if (!(unitVolume>0&&Number.isFinite(unitVolume))) throw Error('格点体积元超出可表示范围。');
  const interpolate=createGridCellInterpolator(field,false);
  const lower:Vector3=[0,0,0],upper:Vector3=[0,0,0];
  const complete=field.validDomain.kind==='full-grid';
  const values=field.values,corners=new Float64Array(8), [,ny,nz]=field.grid.dimensions;
  const mix=(a:number,b:number,t:number)=>a*(1-t)+b*t;
  const sample=complete ? ([x,y,z]:Vector3)=>mix(
    mix(mix(corners[0],corners[1],z),mix(corners[2],corners[3],z),y),
    mix(mix(corners[4],corners[5],z),mix(corners[6],corners[7],z),y),x,
  ) : (p:Vector3)=>interpolate({lower,upper,fraction:p});
  const section=planeSection(axes,offsets,events,frame.geometry.uAxis,vAxis,sample,parallel,projected);
  let deadline=performance.now()+8, work=0;
  const shouldYield=()=>((++work&255)===0&&performance.now()>=deadline);
  const yieldControl=async()=>{
    await new Promise<void>(resolve=>setTimeout(resolve,0));assertResultNotAborted(signal);deadline=performance.now()+8;
  };
  for(let i=0;i<cuts.length;i++){
    if(shouldYield())await yieldControl();
    plane.push(emptyMeasure());
    if(i+1<cuts.length)interval.push(emptyMeasure());
  }
  for(let x=0;x<steps[0];x++)for(let y=0;y<steps[1];y++)for(let z=0;z<steps[2];z++){
    if(shouldYield())await yieldControl();
    lower[0]=x;lower[1]=y;lower[2]=z;
    for(const axis of AXES)upper[axis]=lower[axis]+1===(periods[axis]??-1)?0:lower[axis]+1;
    const origin=base+dot(lower,projected);
    // Adjacent aligned cells compute the shared position from the same
    // lattice index, so decimal spacing cannot admit the face twice.
    const adjacent = parallel===undefined ? undefined : base+(lower[parallel]+1)*projected[parallel];
    const first = adjacent===undefined ? origin+minimum : Math.min(origin,adjacent);
    const last = adjacent===undefined ? origin+maximum : Math.max(origin,adjacent);
    const next=lowerBound(cuts,first);
    if(next===0&&cuts[0]>last||next>=cuts.length&&cuts.at(-1)!<first)continue;
    if(complete){
      const x0=x*ny*nz,x1=upper[0]*ny*nz,y0=y*nz,y1=upper[1]*nz,z1=upper[2];
      corners[0]=values[x0+y0+z];corners[1]=values[x0+y0+z1];
      corners[2]=values[x0+y1+z];corners[3]=values[x0+y1+z1];
      corners[4]=values[x1+y0+z];corners[5]=values[x1+y0+z1];
      corners[6]=values[x1+y1+z];corners[7]=values[x1+y1+z1];
    }
    for(let p=next;p<cuts.length&&cuts[p]<=last;p++){
      if(shouldYield())await yieldControl();
      // An affine lattice face belongs to its next cell along the coordinate;
      // the far physical boundary has no neighbor and retains its single face.
      if(parallel!==undefined&&cuts[p]===last &&
        (projected[parallel]>0?lower[parallel]!==steps[parallel]-1:lower[parallel]!==0))continue;
      const local=parallel!==undefined && cuts[p]===adjacent ? projected[parallel] : cuts[p]-origin;
      const value=section(local),target=plane[p];
      addAmount(target,value.amount);target.known+=value.known;target.missing+=value.missing;
    }
    for(let j=Math.max(0,next-1);j<interval.length&&cuts[j]<last;j++){
      if(shouldYield())await yieldControl();
      const lo=Math.max(minimum,cuts[j]-origin),hi=Math.min(maximum,cuts[j+1]-origin),target=interval[j];
      if(!(hi>lo))continue;
      const attach=(value:Measure,weight:number)=>{
        addAmount(target,value.amount*weight);target.known+=value.known*weight;target.missing+=value.missing*weight;
      };
      if(lo===minimum&&hi===maximum){
        const mean=sample([.5,.5,.5]);
        if(mean===null)target.missing+=unitVolume;
        else {target.known+=unitVolume;addAmount(target,mean*unitVolume);}
      }else if(parallel!==undefined)attach(section(lo/2+hi/2),hi-lo);
      else for(let e=0;e+1<events.length;e++){
        const a=Math.max(lo,events[e]),b=Math.min(hi,events[e+1]);
        if(!(b>a))continue;
        // Between corner events the section integral has degree at most five.
        for(const [node,weight] of GAUSS3)attach(section(a/2+b/2+(b-a)*node/2),(b-a)*weight/2);
      }
    }
  }
  const units=cubeIntegralUnits(field.valueUnit,coordinateUnit);
  const ratio=convertGridPosition([1,0,0],coordinateUnit,units.lengthUnit)[0];
  const finite=(value:number)=>Number.isFinite(value)?value:null;
  const points:CubeChargeDisplacementPoint[]=[];
  for(let index=0;index<cuts.length;index++){
    if(shouldYield())await yieldControl();
    const position=cuts[index];
    const row=plane[index],area=row.known+row.missing;
    points.push({position,planeIntegral:row.known?finite((row.amount+row.correction)*ratio**2):area?null:0,area,validArea:row.known,
      coverage:area?row.known/area:0,cumulative:0,validCumulative:0,cumulativeCoverage:1,coveredVolume:0,requestedVolume:0});
  }
  for(const direction of [-1,1]){
    const accumulated=emptyMeasure();
    let covered=0,missing=0;
    for(let i=refIndex+direction;i>=0&&i<cuts.length;i+=direction){
      if(shouldYield())await yieldControl();
      const row=interval[Math.min(i,i-direction)],point=points[i];
      addAmount(accumulated,(row.amount+row.correction)*direction);covered+=row.known;missing+=row.missing;
      point.validCumulative=covered||!missing?finite((accumulated.amount+accumulated.correction)*ratio**3):null;
      point.cumulative=missing?null:point.validCumulative;
      point.coveredVolume=covered;point.requestedVolume=covered+missing;
      point.cumulativeCoverage=point.requestedVolume? covered/point.requestedVolume : 1;
    }
  }
  if(extra)points.splice(refIndex,1);
  assertResultNotAborted(signal);
  const length=coordinateUnit==='bohr'?'bohr':'Å';
  return {method:'trilinear-section',fieldId:field.id,sourceRevision:field.source.revision,fieldLabel:field.functionLabel,valueUnit:field.valueUnit,
    coordinateUnit,areaUnit:length+'²',volumeUnit:length+'³',planeIntegralUnit:units.planeIntegral,cumulativeUnit:units.volumeIntegral,
    direction:request.direction,geometry:{...frame.geometry,from,to,step,reference},from,to,step,reference,points};
}
