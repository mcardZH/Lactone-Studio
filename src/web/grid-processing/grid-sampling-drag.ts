import type { Vector3 } from '../../core/types';
import { builderVector } from '../../core/builder-geometry';
import type { ScreenPoint } from '../../modeling/contracts';
import { convertGridPosition } from '../../results/grid-processing/grid-geometry';
import {
  gridPlaneFrame, gridPlaneRanges, gridPlaneRotationBasis, gridPlaneWindowCenter,
  type GridGeometryAtom, type GridPlane,
} from '../../results/grid-processing/sampling-geometry';
import { planeDelta, type DragPlane } from '../modeling/render/geometry';

const {add,sub,scale,dot} = builderVector;
const radians = (degrees:number) => degrees * (Math.PI/180);
const degrees = (angle:number) => angle * (180/Math.PI);
const distance = (a:ScreenPoint,b:ScreenPoint) => Math.hypot(a.x-b.x,a.y-b.y);
export type SamplingLine = readonly [Vector3,Vector3];
type Project = (point:Vector3)=>ScreenPoint;
type CameraPlane = (point:Vector3)=>DragPlane;

export type GridSnapTarget = {key:string;label:string;mark?:ScreenPoint;position:Vector3};
export type GridSnapTrial<T> = {phase:'free'|'approach'|'snap'|'release';target?:GridSnapTarget;value:T};
export const GRID_SNAP_TRANSLATION = {enter:14,exit:24};
export const GRID_SNAP_ROTATION = {enter:6,exit:11};

type SnapRange = {enter:number;exit:number};
type ScalarTarget = GridSnapTarget & {value:number};
const scalarCoincident=(a:number,b:number,period=0)=>
  Math.abs(a-b)<=32*Number.EPSILON*Math.max(period,Math.abs(a),Math.abs(b),1);

/** A shoulder joins the exact contact to free motion at the release distance.
 * Neighboring shoulders end at their actual bisector, where both give the raw
 * position. They can never pull across an intervening atom or layer. */
function snapWeight(gap:number,radius:number,limits:SnapRange) {
  if (gap >= radius) return 0;
  const inner = radius * (limits.enter / limits.exit);
  if (gap <= inner) return 1;
  const t = (radius-gap)/(radius-inner);
  return t*t*(3-2*t);
}

function snapPhase(weight:number,gap:number,previousGap:number|undefined):GridSnapTrial<unknown>['phase'] {
  return weight===1 ? 'snap' : previousGap!==undefined && gap>previousGap ? 'release' : 'approach';
}

function upperSnapIndex(targets:readonly ScalarTarget[],raw:number) {
  let start=0,end=targets.length;
  while(start<end) {
    const middle=start+Math.floor((end-start)/2);
    if(targets[middle].value<=raw) start=middle+1;
    else end=middle;
  }
  return start;
}

/** Plane heights and bond-axis angles use the same ordered physical layers. */
export function createGridScalarSnap(targets:Iterable<ScalarTarget>,unitsPerStep:number,limits:SnapRange,period?:number,sweepFrom?:number) {
  const wrapped = (value:number)=>{
    if(!period)return value;
    const remainder=value%period;
    return remainder<0 ? remainder+period : remainder;
  };
  const sorted = Array.from(targets).filter(target=>Number.isFinite(target.value))
    .map(target=>({...target,value:wrapped(target.value)})).sort((a,b)=>a.value-b.value)
    .filter((target,index,source)=>index===0||!scalarCoincident(target.value,source[index-1].value,period));
  if (period&&sorted.length>1&&scalarCoincident(sorted[0].value+period,sorted.at(-1)!.value,period))sorted.pop();
  const first=sorted[0], last=sorted.at(-1);
  const points = period && first && last
    ? [{...last,value:last.value-period},...sorted,{...first,value:first.value+period}] : sorted;
  let previous:number|undefined, previousTarget:ScalarTarget|undefined, previousRaw=sweepFrom;
  return (value:number):GridSnapTrial<number>=>{
    if (!(unitsPerStep>0&&Number.isFinite(unitsPerStep)&&Number.isFinite(value))||!points.length) return {phase:'free',value};
    const raw=wrapped(value);
    const upper=upperSnapIndex(points,raw);
    const left=points[upper-1],right=points[upper];
    const index=!right || left && raw-left.value<=right.value-raw ? upper-1 : upper;
    const target=points[index], gap=Math.abs(raw-target.value);
    const neighbor=points[index+(raw<target.value ? -1 : 1)];
    const radius=Math.min(limits.exit*unitsPerStep,neighbor ? Math.abs(neighbor.value-target.value)/2 : Infinity);
    const weight=snapWeight(gap,radius,limits);
    const prior=previousRaw;
    previousRaw=sweepFrom===undefined?undefined:value;
    const previousGap=previousTarget?.key===target.key ? previous : undefined;
    if (sweepFrom!==undefined&&prior!==undefined&&prior!==value&&weight!==1) {
      const direction=value>prior?1:-1,previousWrapped=wrapped(prior);
      const at=upperSnapIndex(points,previousWrapped);
      const before=at-1-Number(points[at-1]?.value===previousWrapped);
      const crossed=points[direction===1?at:before];
      const location=crossed?prior+(crossed.value-previousWrapped):undefined;
      if (crossed&&location!==undefined&&(value-location)*direction>0&&crossed.key!==previousTarget?.key) {
        previous=0;previousTarget=crossed;
        return {phase:'snap',target:crossed,value:location};
      }
    }
    previous=gap;previousTarget=target;
    if(!weight)return {phase:'free',value};
    const exact=period ? target.value+(value-raw) : target.value;
    return {phase:snapPhase(weight,gap,previousGap),target,value:weight===1 ? exact : value+(exact-value)*weight};
  };
}

export function gridLineMidpoint(line:SamplingLine):Vector3 {
  return add(line[0],scale(sub(line[1],line[0]),.5));
}

function closestPointOnLine(point:Vector3,[start,end]:SamplingLine):Vector3 {
  const direction = sub(end,start), lengthSquared = dot(direction,direction);
  if (!lengthSquared) return start;
  const fraction = Math.min(1,Math.max(0,dot(sub(point,start),direction)/lengthSquared));
  return add(start,scale(direction,fraction));
}

function closestSegments(line:SamplingLine,other:SamplingLine) {
  const [a,b]=line,[c,d]=other;
  const u=sub(b,a),v=sub(d,c), w=sub(a,c);
  const aa=dot(u,u),bb=dot(u,v),cc=dot(v,v),dd=dot(u,w),ee=dot(v,w);
  const determinant=aa*cc-bb*bb;
  const candidates: [Vector3,Vector3][]=[
    [a,closestPointOnLine(a,other)],[b,closestPointOnLine(b,other)],
    [closestPointOnLine(c,line),c],[closestPointOnLine(d,line),d],
  ];
  if (determinant>32*Number.EPSILON*aa*cc) {
    const s=(bb*ee-cc*dd)/determinant,t=(aa*ee-bb*dd)/determinant;
    if (s>=0&&s<=1&&t>=0&&t<=1) candidates.push([add(a,scale(u,s)),add(c,scale(v,t))]);
  }
  return candidates.reduce((best,pair)=>Math.hypot(...sub(pair[0],pair[1]))<Math.hypot(...sub(best[0],best[1]))?pair:best);
}

type SnapAtom = GridGeometryAtom & {mark?:ScreenPoint};

function projectedPoint(project:Project,point:Vector3) {
  try {const mark=project(point);return Number.isFinite(mark.x)&&Number.isFinite(mark.y) ? mark : undefined;} catch {return undefined;}
}

export function makeGridSnapAtoms(atoms:readonly GridGeometryAtom[],project:Project):SnapAtom[] {
  return atoms.filter(atom=>atom.position.every(Number.isFinite))
    .map(atom=>({...atom,mark:projectedPoint(project,atom.position)}));
}

type MutableLine = [Vector3,Vector3];
type LineSnapCandidate = {target:GridSnapTarget; correction:Vector3; distance:number};

function offsetLine(line:SamplingLine,delta:Vector3):MutableLine {
  return [add(line[0],delta),add(line[1],delta)];
}

function lineSnapScale(line:SamplingLine,project:Project) {
  const midpoint=gridLineMidpoint(line), raw=projectedPoint(project,midpoint);
  if (!raw) return 0;
  return ([0,1,2] as const).reduce<number>((maximum,i)=>{
    const move=midpoint.map((coord,j)=>coord+Number(i===j)) as Vector3;
    const sample=projectedPoint(project,move);
    return sample ? Math.max(maximum,distance(raw,sample)) : maximum;
  },0);
}

/** Distance to a translating segment is convex along the pointer's path.
 * Find the first boundary contact before the closest approach, even if both
 * pointer samples lie outside the capture radius. */
function lineSnapEntry(line:SamplingLine,movement:Vector3,movementSquared:number,position:Vector3,radius:number) {
  const startDistance=Math.hypot(...sub(position,closestPointOnLine(position,line)));
  if (startDistance<=radius || startDistance-radius>Math.sqrt(movementSquared)) return;
  const [from,to]=closestSegments(line,[position,sub(position,movement)]);
  if (Math.hypot(...sub(to,from))>radius) return;
  const closest=Math.min(1,Math.max(0,dot(sub(position,to),movement)/movementSquared));
  let outside=0, inside=closest;
  for (let step=0;step<24;step++) {
    const time=(outside+inside)/2;
    const adjusted=sub(position,scale(movement,time));
    if (Math.hypot(...sub(adjusted,closestPointOnLine(adjusted,line)))<=radius) inside=time;
    else outside=time;
  }
  return {time:inside, contact:offsetLine(line,add(scale(movement,closest),sub(to,from)))};
}

export function createGridLineSnap(atoms:readonly SnapAtom[],project:Project,initial?:SamplingLine) {
  const targets:GridSnapTarget[]=atoms.flatMap(atom=>atom.mark ? [
    { key:'atom:'+atom.id, label:atom.label??atom.id, mark:atom.mark, position:atom.position },
  ] : []);
  let previousRaw=initial;
  let pixelsPerAngstrom=initial ? lineSnapScale(initial,project) : undefined;
  let active:LineSnapCandidate|undefined, previous:LineSnapCandidate|undefined;
  const limits=GRID_SNAP_TRANSLATION;
  return (line:MutableLine):{trial:GridSnapTrial<MutableLine>; contact?:GridSnapTrial<MutableLine>}=>{
    const prior=previousRaw;
    previousRaw=line;
    pixelsPerAngstrom ??= lineSnapScale(line,project);
    if (!(pixelsPerAngstrom>0)) return {trial:{phase:'free',value:line}};
    const movement=prior ? sub(line[0],prior[0]) : undefined;
    const movementSquared=movement ? dot(movement,movement) : 0;
    const enterRadius=limits.enter/pixelsPerAngstrom;
    let nearest:LineSnapCandidate|undefined, retained:LineSnapCandidate|undefined;
    let entered:LineSnapCandidate|undefined, latestEntry=-1, lastPass=-1;
    let passed:GridSnapTrial<MutableLine>|undefined;
    for (const target of targets) {
      const correction=sub(target.position,closestPointOnLine(target.position,line));
      const gap=pixelsPerAngstrom*Math.hypot(...correction);
      const candidate={target,correction,distance:gap};
      if (!nearest || gap<nearest.distance) nearest=candidate;
      if (gap<limits.exit && target===active?.target) retained=candidate;
      if (!prior || !movement || !movementSquared) continue;
      const entry=lineSnapEntry(prior,movement,movementSquared,target.position,enterRadius);
      if (!entry) continue;
      if (gap<limits.exit && (entry.time>latestEntry || entry.time===latestEntry && gap<(entered?.distance??Infinity))) {
        entered=candidate;
        latestEntry=entry.time;
      } else if (gap>=limits.exit && entry.time>lastPass) {
        passed={phase:'snap',target,value:entry.contact};
        lastPass=entry.time;
      }
    }
    active=entered??retained??(nearest && nearest.distance<=limits.enter ? nearest : undefined);
    const candidate=active??nearest;
    const previousGap=entered ? 0 : candidate?.target===previous?.target ? previous?.distance : undefined;
    previous=candidate;
    if (!candidate || candidate.distance>=limits.exit) return {trial:{phase:'free',value:line},contact:passed};
    const weight=snapWeight(candidate.distance,limits.exit,limits);
    const phase=snapPhase(weight,candidate.distance,previousGap);
    const contact:GridSnapTrial<MutableLine>|undefined=entered &&
      {phase:'snap',target:entered.target,value:offsetLine(line,entered.correction)};
    return {trial:{phase,target:candidate.target,value:offsetLine(line,scale(candidate.correction,weight))},contact};
  };
}

export function* gridPlaneSnapPositions(plane:GridPlane,atoms:readonly SnapAtom[]):Iterable<ScalarTarget> {
  const {normal}=gridPlaneFrame(plane);
  const unit=plane.coordinateUnit ?? 'angstrom';
  for (const atom of atoms) {
    const value=dot(sub(convertGridPosition(atom.position,'angstrom',unit),plane.center),normal);
    yield {key:'atom:'+atom.id,label:atom.label ?? atom.id,mark:atom.mark,position:atom.position,value};
  }
}

export function* gridAngleSnapPositions(plane:GridPlane,atoms:readonly SnapAtom[]):Iterable<ScalarTarget> {
  const basis = gridPlaneRotationBasis(plane);
  if (!basis) return;
  const unit = plane.coordinateUnit ?? 'angstrom';
  for (const atom of atoms) {
    const fromAxis = sub(convertGridPosition(atom.position,'angstrom',unit),basis.pivot);
    const alongV = dot(fromAxis,basis.v), alongNormal = dot(fromAxis,basis.normal);
    if (Math.hypot(alongV,alongNormal) <= 32*Number.EPSILON*Math.hypot(...fromAxis)) continue;
    const value=degrees(Math.atan2(alongNormal,alongV));
    yield {key:'atom:'+atom.id,label:atom.label ?? atom.id,mark:atom.mark,position:atom.position,value};
  }
}

function nextGridScalarSnap(values:Iterable<number>,raw:number,direction:-1|1,period?:number) {
  let next:number|undefined;
  for(const base of values){
    if(!Number.isFinite(base))continue;
    const ratio=period ? (raw-base)/period : 0;
    const rounded=Math.round(ratio);
    const turn=period&&scalarCoincident(raw,base+rounded*period,period)?rounded:ratio;
    const value=period ? base+period*(direction===1 ? Math.floor(turn)+1 : Math.ceil(turn)-1) : base;
    if((value-raw)*direction>0 && !scalarCoincident(value,raw,period) && (next===undefined||(value-next)*direction<0)) next=value;
  }
  return next;
}

export function gridPlaneLayerStep(plane:GridPlane,atoms:readonly GridGeometryAtom[],direction:-1|1):GridPlane|undefined {
  const rotating=!!plane.rotationAxis;
  const targets=rotating ? gridAngleSnapPositions(plane,atoms) : gridPlaneSnapPositions(plane,atoms);
  const next=nextGridScalarSnap(Array.from(targets,row=>row.value),rotating ? plane.angle??0 : plane.offset,direction,rotating ? 180 : undefined);
  return next===undefined ? undefined : rotating ? {...plane,angle:next} : {...plane,offset:next};
}

export function gridThicknessLayerStep(plane:GridPlane,thickness:readonly [number,number],index:0|1,
  atoms:readonly GridGeometryAtom[],direction:-1|1):[number,number]|undefined {
  const frame=gridPlaneFrame(plane);
  const center=convertGridPosition(frame.center,plane.coordinateUnit??'angstrom','angstrom');
  const levels=atoms.map(atom=>dot(sub(atom.position,center),frame.normal))
    .filter(value=>index===0 ? value<thickness[1] : value>thickness[0]);
  const next=nextGridScalarSnap(levels,thickness[index],direction);
  return next===undefined ? undefined : index===0 ? [next,thickness[1]] : [thickness[0],next];
}

export function gridPlaneWindowDrag(plane:GridPlane,cameraPlane:CameraPlane) {
  const unit=plane.coordinateUnit??'angstrom', {u,v}=gridPlaneFrame(plane), {x,y}=gridPlaneRanges(plane);
  const drag=cameraPlane(convertGridPosition(gridPlaneWindowCenter(plane),unit,'angstrom'));
  return (dx:number,dy:number):GridPlane=>{
    const delta=convertGridPosition(planeDelta(drag,dx,dy),'angstrom',unit);
    const du=dot(delta,u),dv=dot(delta,v);
    return {...plane,xRange:[x[0]+du,x[1]+du],yRange:[y[0]+dv,y[1]+dv]};
  };
}

export function gridRotationOrbit(plane:GridPlane) {
  const basis = gridPlaneRotationBasis(plane);
  if (!basis) return undefined;
  const {x,y}=gridPlaneRanges(plane);
  const radius = Math.max(.55*Math.min(x[1]-x[0],y[1]-y[0]),.75*Math.hypot(...sub(basis.end,basis.start)));
  const toCartesian = (point:Vector3) => convertGridPosition(point,plane.coordinateUnit ?? 'angstrom','angstrom');
  const point = (angle:number) => toCartesian(add(basis.pivot,scale(add(scale(basis.v,Math.cos(radians(angle))),
    scale(basis.normal,Math.sin(radians(angle)))),radius)));
  return {point,pivot:toCartesian(basis.pivot),axis:[toCartesian(basis.start),toCartesian(basis.end)] as const};
}

export function gridRotationDrag(plane:GridPlane,project:Project,pointer:ScreenPoint) {
  const orbit = gridRotationOrbit(plane);
  if (!orbit) throw new Error('请先建立有效的化学键转轴。');
  const pivot = project(orbit.pivot), v = project(orbit.point(0)), n = project(orbit.point(90));
  const a=v.x-pivot.x, b=n.x-pivot.x, c=v.y-pivot.y, d=n.y-pivot.y, determinant=a*d-b*c;
  const nearEdge = Math.abs(determinant) < 12 || !Number.isFinite(determinant);
  const resolve = (point:ScreenPoint) => {
    const x=point.x-pivot.x, y=point.y-pivot.y;
    return {x:(d*x-b*y)/determinant,y:(a*y-c*x)/determinant};
  };
  const initial = plane.angle ?? 0;
  let current=initial, prior=nearEdge ? undefined : resolve(pointer);
  const zero=project(orbit.point(initial)), step=project(orbit.point(initial+4));
  const dx=step.x-zero.x, dy=step.y-zero.y, squared=dx*dx+dy*dy;
  return (dxPointer:number,dyPointer:number):GridPlane => {
    if (nearEdge) {
      const change = squared > .04 ? 4*(dx*dxPointer+dy*dyPointer)/squared : -dyPointer;
      return {...plane,angle:initial+change};
    }
    const next = resolve({x:pointer.x+dxPointer,y:pointer.y+dyPointer});
    if(prior) {
      const stepX=next.x-prior.x,stepY=next.y-prior.y,length=stepX*stepX+stepY*stepY;
      const fraction=length ? Math.max(0,Math.min(1,-(prior.x*stepX+prior.y*stepY)/length)) : 0;
      // A chord through the pivot has no unique angle, even when the device
      // reports only its two endpoints. Resume from the new pointer direction.
      if(Math.hypot(prior.x+fraction*stepX,prior.y+fraction*stepY)>.12)
        current+=degrees(Math.atan2(prior.x*next.y-prior.y*next.x,prior.x*next.x+prior.y*next.y));
    }
    prior=next;
    return {...plane,angle:current};
  };
}
