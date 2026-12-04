import type { Structure, Vector3 } from '../../core/types';
import { builderRotate, builderVector } from '../../core/builder-geometry';
import { BOHR_TO_ANGSTROM } from '../../core/orca/assets';
import type { SurfaceLengthUnit } from '../surface-contracts';
import { structurePrincipalFrame } from '../../core/modeling/structure-transform';

const {add, sub, dot, scale, cross} = builderVector;
const axes: readonly Vector3[] = [[1,0,0], [0,1,0], [0,0,1]];
const finiteVector = (point: Vector3) => Array.isArray(point) && point.length === 3 && point.every(Number.isFinite);

function unit(vector: Vector3, reason: string): Vector3 {
  const length = Math.hypot(...vector);
  if (!(length > 0 && Number.isFinite(length))) throw new Error(reason);
  return vector.map(value => value / length) as Vector3;
}

export interface GridPlane {
  center: Vector3;
  normal: Vector3;
  /** Signed translation of the center along the normal. */
  offset: number;
  width: number;
  height: number;
  /** Bounds relative to the definition origin, in the plane's coordinate unit. */
  xRange?: readonly [number,number];
  yRange?: readonly [number,number];
  pitch: number;
  coordinateUnit?: SurfaceLengthUnit;
  /** Optional in-plane orientation reference. Its normal component is removed. */
  uAxis?: Vector3;
  /** Fixed bond endpoints in the plane's coordinate unit. */
  rotationAxis?: readonly [Vector3,Vector3];
  /** Rotation from the stored zero-angle plane, in degrees. */
  angle?: number;
}

export type GridSnapMode = 'off'|'atom'|'bond'|'both';
export interface GridGeometryAtom {id:string;label?:string;position:Vector3}
export interface GridGeometryBond {id:string;label:string;start:Vector3;end:Vector3}

export type GridSpatialDirection = 'X'|'Y'|'Z'|'vector'|'atoms'|'plane-fit'|'long'|'middle'|'short';
const coordinateDirections:Record<'X'|'Y'|'Z',Vector3> = {X:[1,0,0],Y:[0,1,0],Z:[0,0,1]};
const principalNames = ['long','middle','short'] as const;
export const gridDirectionChoices = [
  ['X','X 方向'],['Y','Y 方向'],['Z','Z 方向'],['vector','自定义向量'],['atoms','由原子连线或拟合'],
  ['plane-fit','拟合平面的法向'],['long','分子长轴'],['middle','分子中轴'],['short','分子短轴'],
] as const satisfies readonly (readonly [GridSpatialDirection,string])[];

export function isGridPrincipalDirection(kind?:GridSpatialDirection): kind is typeof principalNames[number] {
  return kind==='long'||kind==='middle'||kind==='short';
}

export function gridDirectionUsesAtoms(kind?:GridSpatialDirection) {
  return kind==='atoms'||kind==='plane-fit'||isGridPrincipalDirection(kind);
}

/** Resolve world-space sampling geometry independently of the drawing card. */
export function resolveGridDirection(kind:GridSpatialDirection, options: {
  positions?:readonly Vector3[];
  atomIndices?:readonly number[];
  structure?:Pick<Structure,'atoms'>;
  vector?:Vector3;
  reference?:Vector3;
  flip?:boolean;
} = {}): {direction:Vector3;center?:Vector3;uAxis?:Vector3;ambiguous?:boolean} {
  const {positions=[],atomIndices=[],structure,vector,reference,flip}=options;
  const signed=(axis:Vector3)=>flip ? scale(axis,-1) : axis;
  if (isGridPrincipalDirection(kind)) {
    const atoms=structure?.atoms??[];
    const subset=atomIndices.length>=2
      ? atomIndices.map(index=>atoms.find((atom,i)=>(atom.sourceIndex??i+1)===index))
      : atoms;
    if (subset.some(atom=>!atom)) throw new Error('主轴参考原子不属于当前材料。');
    const frame=structurePrincipalFrame(subset as Structure['atoms']);
    const index=principalNames.indexOf(kind), moment=frame.moments[index];
    const scaleOfSystem=frame.moments[2];
    const close=(other:number)=>Math.abs(frame.moments[other]-moment)<=1e-6*scaleOfSystem;
    const group=[0,1,2].filter(close);
    const guide=reference??(positions.length===1?sub(positions[0],frame.center):
      positions.length>1?sub(positions.at(-1)!,positions[0]):undefined);
    let direction=frame.axes[index];
    if (guide&&group.length>1) {
      const projection=group.reduce((accumulator,axis)=>add(accumulator,scale(frame.axes[axis],dot(guide,frame.axes[axis]))),[0,0,0] as Vector3);
      if (Math.hypot(...projection)>32*Number.EPSILON*Math.hypot(...guide)) direction=unit(projection,'主轴参考方向无效。');
    }
    direction=orient(direction,guide);
    const transverse=frame.axes[(index+1)%3];
    const stable=Math.abs(dot(direction,transverse))>.9 ? frame.axes[(index+2)%3] : transverse;
    return {direction:signed(direction),center:frame.center,uAxis:stable,ambiguous:group.length>1};
  }
  if (kind==='atoms') {
    const [start,end]=positions.length===2?positions:fitGridLine(positions);
    return {direction:signed(unit(sub(end,start),'方向原子须有不同的位置。')),center:start};
  }
  if (kind==='plane-fit') {
    const basis=positions.length===3?planeThroughThreeGridPoints(positions as readonly [Vector3,Vector3,Vector3],reference):fitGridPlane(positions,reference);
    return {direction:signed(basis.normal),center:basis.center};
  }
  const direction=kind==='vector'?unit(vector??[0,0,0],'方向须为非零有限向量。'):coordinateDirections[kind];
  return {direction:signed(direction)};
}

const zero:Vector3 = [0,0,0];
const perpendicular = (point:Vector3,axis:Vector3) => sub(point,scale(axis,dot(point,axis)));
const radians = (degrees:number) => degrees*(Math.PI/180);
const angstromScale = (plane:GridPlane) => plane.coordinateUnit === 'bohr' ? BOHR_TO_ANGSTROM : 1;

export function normalizeGridAngle(angle:number) {
  const turn=angle%360;
  return turn>=180 ? turn-360 : turn < -180 ? turn+360 : turn || 0;
}

export function gridPlaneRotationBasis(plane:GridPlane) {
  if (!plane.rotationAxis) return undefined;
  const [start,end] = plane.rotationAxis;
  if (![start,end].every(finiteVector) || !Number.isFinite(plane.angle ?? 0)) throw new Error('请提供有限的转轴和角度。');
  const u = unit(sub(end,start),'化学键转轴须有不同的端点。');
  const normal = unit(perpendicular(plane.normal,u),'零度参考面须包含该键。');
  const pivot = add(start,scale(sub(end,start),.5));
  return {start,end,pivot,u,normal,v:cross(normal,u)};
}

export function gridPlaneFromBond(plane:GridPlane,mode:'bond-normal'|'bond-axis',bond:Pick<GridGeometryBond,'start'|'end'>,reference?:Vector3):GridPlane {
  if (![bond.start,bond.end].every(finiteVector) || reference && !finiteVector(reference)) throw new Error('化学键与参考点坐标须有限。');
  const inv = 1/angstromScale(plane);
  const start = scale(bond.start,inv), end = scale(bond.end,inv);
  const axis = unit(sub(end,start),'所选化学键需要不同的端点。');
  const midpoint = add(start,scale(sub(end,start),.5));
  const center = reference ? scale(reference,inv) : midpoint;
  if (mode === 'bond-normal') {
    return {...plane,center,normal:axis,offset:0,uAxis:undefined,rotationAxis:undefined,angle:undefined};
  }
  const prior = gridPlaneFrame(plane).normal;
  const projected = perpendicular(prior,axis);
  const normal = Math.hypot(...projected) > 32*Number.EPSILON ? unit(projected,'零度参考面无效。')
    : unit(perpendicular(axes.find(vector=>Math.abs(dot(vector,axis)) < .9)!,axis),'无法建立零度参考面。');
  return {...plane,center,normal,uAxis:axis,offset:0,rotationAxis:[start,end],angle:0};
}

export function gridLineFromDirection(anchor:Vector3,direction:Vector3,from:number,to:number):[Vector3,Vector3] {
  if (!finiteVector(anchor) || ![from,to].every(Number.isFinite) || from >= to) throw new Error('直线终止位置须大于起始位置，且坐标有限。');
  const axis = unit(direction,'直线方向须为非零有限向量。');
  return [add(anchor,scale(axis,from)),add(anchor,scale(axis,to))];
}

/** The sampling line uses Cartesian Å, even when the source plane uses bohr. */
export function gridLineFromPlane(plane:GridPlane,from:number,to:number):[Vector3,Vector3] {
  const frame = gridPlaneFrame(plane);
  return gridLineFromDirection(scale(frame.center,angstromScale(plane)),frame.normal,from,to);
}

/** Move only the sampling window. A hinged plane keeps its actual bond axis. */
export function shiftGridPlaneWindow(plane:GridPlane,deltaAngstrom:Vector3):GridPlane {
  const frame = gridPlaneFrame(plane);
  const displacement = scale(perpendicular(deltaAngstrom,frame.normal),1/angstromScale(plane));
  const rotation = gridPlaneRotationBasis(plane);
  const inZeroPlane = rotation ? builderRotate(displacement,zero,rotation.u,-radians(plane.angle ?? 0)) : displacement;
  return {...plane,center:add(plane.center,inZeroPlane)};
}

/** Offset is relative to the unshifted atomic or Cartesian reference plane. */
export function gridPlaneOffsetForPoint(plane:GridPlane,pointAngstrom:Vector3):number {
  return dot(sub(scale(pointAngstrom,1/angstromScale(plane)),plane.center),gridPlaneFrame(plane).normal);
}

export function convertGridPlaneUnit(plane:GridPlane,coordinateUnit:SurfaceLengthUnit):GridPlane {
  if ((plane.coordinateUnit ?? 'angstrom') === coordinateUnit) return plane;
  const factor = coordinateUnit === 'bohr' ? 1/BOHR_TO_ANGSTROM : BOHR_TO_ANGSTROM;
  return {...plane,coordinateUnit,center:scale(plane.center,factor),offset:plane.offset*factor,width:plane.width*factor,
    height:plane.height*factor,pitch:plane.pitch*factor,
    xRange:plane.xRange && [plane.xRange[0]*factor,plane.xRange[1]*factor],
    yRange:plane.yRange && [plane.yRange[0]*factor,plane.yRange[1]*factor],
    rotationAxis:plane.rotationAxis?.map(point=>scale(point,factor)) as GridPlane['rotationAxis']};
}

export function gridPlaneRanges(plane:Pick<GridPlane,'width'|'height'|'xRange'|'yRange'>) {
  const x = plane.xRange ?? [-plane.width/2,plane.width/2] as const;
  const y = plane.yRange ?? [-plane.height/2,plane.height/2] as const;
  if (![x,y].every(range=>Array.isArray(range) && range.length === 2 && range.every(Number.isFinite)
    && range[1]>range[0] && Number.isFinite(range[1]-range[0]))) {
    throw new Error('绘图范围须为有限区间，且上限大于下限。');
  }
  return {x,y};
}

export function gridPlaneWindowCenter(plane:GridPlane):Vector3 {
  const {x,y} = gridPlaneRanges(plane);
  return planeLocation(gridPlaneFrame(plane),x[0]+(x[1]-x[0])/2,y[0]+(y[1]-y[0])/2);
}

export function gridPlaneFrame(plane: GridPlane) {
  if (!finiteVector(plane.center) || !Number.isFinite(plane.offset)) throw new Error('请提供有限的平面中心和偏移。');
  const rotation = gridPlaneRotationBasis(plane);
  if (rotation) {
    const {normal:reference, pivot, u} = rotation;
    const angle = radians(plane.angle ?? 0);
    const normal = builderRotate(reference,zero,u,angle);
    const center = sub(plane.center,scale(reference,dot(sub(plane.center,pivot),reference)));
    return {center:builderRotate(center,pivot,u,angle),normal,u,v:cross(normal,u)};
  }
  const normal = unit(plane.normal, '平面法向须为非零有限向量。');
  const direction = plane.uAxis ?? axes.find(axis => Math.abs(dot(axis, normal)) < .9)!;
  const u = unit(cross(cross(normal, direction), normal), '平面横轴须在面内具有非零投影。');
  return {center: add(plane.center, scale(normal, plane.offset)), normal, u, v: cross(normal, u)};
}

export function planeLocation(frame: ReturnType<typeof gridPlaneFrame>, u: number, v: number, d = 0): Vector3 {
  return add(frame.center, add(scale(frame.u, u), add(scale(frame.v, v), scale(frame.normal, d))));
}

function orient(axis: Vector3, reference?: Vector3): Vector3 {
  const dominant = axis.reduce((best, value, i) => Math.abs(value) > Math.abs(axis[best]) ? i : best, 0);
  const sign = reference && dot(reference, axis) || axis[dominant];
  return sign < 0 ? scale(axis, -1) : axis;
}

export function planeThroughThreeGridPoints(points: readonly [Vector3, Vector3, Vector3], preferredNormal?: Vector3) {
  if (!points.every(finiteVector)) throw new Error('请提供三个有限坐标。');
  const [a,b,c] = points, first = unit(sub(b,a),'平面参考点必须不同。'), second = unit(sub(c,a),'平面参考点必须不同。');
  const normal = unit(cross(first,second), '确定平面需要三个非共线点。');
  const center = add(a, scale(add(sub(b,a),sub(c,a)),1/3));
  return {center, normal: preferredNormal ? orient(normal, preferredNormal) : normal};
}

type Matrix3 = [Vector3, Vector3, Vector3];

/** Orthogonal least squares using the eigensystem of a centered, scaled
 * covariance matrix. Scaling avoids selecting a direction by coordinate units. */
function principalAxes(points: readonly Vector3[]) {
  if (!points.every(finiteVector)) throw new Error('拟合点须为有限坐标。');
  const origin = points[0];
  const center = add(origin, scale(points.reduce((sum, point) => add(sum, sub(point, origin)), [0,0,0] as Vector3), 1 / points.length));
  const deltas = points.map(point => sub(point, center));
  let extent = 0;
  for (const point of deltas) extent = Math.max(extent, ...point.map(Math.abs));
  if (!(extent > 0 && Number.isFinite(extent))) throw new Error('拟合点须有可区分的位置。');
  const covariance: Matrix3 = [[0,0,0], [0,0,0], [0,0,0]];
  const eigenvectors: Matrix3 = [[1,0,0], [0,1,0], [0,0,1]];
  for (const delta of deltas) {
    const point = delta.map(value => value / extent);
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) covariance[i][j] += point[i] * point[j] / points.length;
  }
  const accuracy = 32 * Number.EPSILON * (covariance[0][0] + covariance[1][1] + covariance[2][2]);
  for (let iteration = 0; iteration < 40; iteration++) {
    let p = 0, q = 1;
    for (const [i,j] of [[0,2], [1,2]]) {
      if (Math.abs(covariance[i][j]) > Math.abs(covariance[p][q])) [p,q] = [i,j];
    }
    const pp = covariance[p][p], qq = covariance[q][q], pq = covariance[p][q];
    if (Math.abs(pq) <= accuracy) break;
    const angle = .5 * Math.atan2(2 * pq, qq - pp);
    const c = Math.cos(angle), s = Math.sin(angle);
    for (let k = 0; k < 3; k++) {
      if (k !== p && k !== q) {
        const kp = covariance[k][p], kq = covariance[k][q];
        covariance[k][p] = covariance[p][k] = c * kp - s * kq;
        covariance[k][q] = covariance[q][k] = s * kp + c * kq;
      }
      const vp = eigenvectors[k][p], vq = eigenvectors[k][q];
      eigenvectors[k][p] = c * vp - s * vq;
      eigenvectors[k][q] = s * vp + c * vq;
    }
    covariance[p][p] = c*c*pp - 2*c*s*pq + s*s*qq;
    covariance[q][q] = s*s*pp + 2*c*s*pq + c*c*qq;
    covariance[p][q] = covariance[q][p] = 0;
  }
  const directions = [0,1,2].map(i => ({
    spread: covariance[i][i],
    axis: eigenvectors.map(row => row[i]) as Vector3,
  })).sort((a,b) => b.spread - a.spread);
  return {center, deltas, directions, accuracy};
}

export function fitGridPlane(points: readonly Vector3[], preferredNormal?: Vector3) {
  if (points.length < 3) throw new Error('拟合平面需要至少三个非共线点。');
  const {center, directions: [, middle, least], accuracy} = principalAxes(points);
  if (middle.spread <= accuracy || middle.spread - least.spread <= accuracy) throw new Error('所选点无法确定唯一的拟合平面。');
  return {center, normal: orient(least.axis, preferredNormal)};
}

export function fitGridLine(points: readonly Vector3[]): [Vector3, Vector3] {
  if (points.length < 2) throw new Error('拟合直线需要至少两个不同点。');
  const {center, deltas, directions: [primary, secondary], accuracy} = principalAxes(points);
  if (primary.spread - secondary.spread <= accuracy) throw new Error('所选点无法确定唯一的拟合直线。');
  const axis = orient(primary.axis, sub(points.at(-1)!, points[0]));
  let low = Infinity, high = -Infinity;
  for (const delta of deltas) {
    const position = dot(delta, axis);
    low = Math.min(low, position);
    high = Math.max(high, position);
  }
  return [add(center, scale(axis, low)), add(center, scale(axis, high))];
}
