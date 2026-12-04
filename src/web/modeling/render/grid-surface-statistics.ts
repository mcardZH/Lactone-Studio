import type { Vector3 } from '../../../core/types';
import { inversePoint, type RigidTransform } from './alignment';
import { runRenderWork, type RenderWork } from './render-work';
import type { SurfaceMesh } from './surface-mesh';

export interface GridSurfaceStatistics {
  min: number | null;
  max: number | null;
  mean: number | null;
  deviation: number | null;
  /** Surface area and area supported by three valid vertex samples, in Å². */
  area: number;
  sampledArea: number;
  negativeArea?: number;
  zeroArea?: number;
  positiveArea?: number;
  /** A painted fallback contributes to the automatic colour scale only. */
  displayMin?: number | null;
  displayMax?: number | null;
}

export const emptyGridSurfaceStatistics = (): GridSurfaceStatistics =>
  ({ min:null, max:null, mean:null, deviation:null, area:0, sampledArea:0,
    negativeArea:0, zeroArea:0, positiveArea:0, displayMin:null, displayMax:null });

export type GridSurfaceCoverage = (value: number, point: Vector3) => boolean;
export interface GridSurfaceInterval { lower:number; upper:number; upperInclusive:boolean }
export interface GridSurfaceBin extends GridSurfaceInterval { area:number }
export type GridSurfaceMarkerScope = 'global'|'local'|'all'|'none';
export interface GridSurfaceExtremum {
  id:string; kind:'maximum'|'minimum'; global:boolean; value:number; position:Vector3;
}
export interface GridSurfaceMeshPart {
  vertices:Float64Array;
  faces:Uint32Array|Uint16Array;
  samples:Float64Array;
  coverage?:Uint8Array;
}
export interface GridSurfaceAnalysis {
  key:string;
  extrema:readonly GridSurfaceExtremum[];
  histogram(lower:number, upper:number, count:number, signal?:AbortSignal):Promise<readonly GridSurfaceBin[]>;
}

const ascending = (a:number,b:number,c:number):Vector3 => [Math.min(a,b,c),Math.max(Math.min(a,b),Math.min(Math.max(a,b),c)),Math.max(a,b,c)];
const ratio = (x:number, lower:number, upper:number) => Number.isFinite(upper-lower)
  ? (x-lower)/(upper-lower) : (x/2-lower/2)/(upper/2-lower/2);

/** Area fraction below x for a nonconstant linear triangle. Equal-area
 * level cuts are similar triangles on either side of the middle vertex. */
export function gridSurfaceAreaFraction(a:number,b:number,c:number,x:number):number {
  if (x <= a) return 0;
  if (x >= c) return 1;
  if (x < b) return ratio(x,a,b)*ratio(x,a,c);
  return 1 - ratio(x,c,a)*ratio(x,c,b);
}

function addMoments(total: GridSurfaceStatistics, area: number, mean: number, deviation: number) {
  const nextArea = total.sampledArea + area;
  const portion = area / nextArea, prior = total.sampledArea / nextArea;
  const oldMean = total.mean ?? mean;
  const separationWeight = Math.sqrt(prior * portion);
  total.mean = oldMean === mean ? mean : prior * oldMean + portion * mean;
  total.deviation = Math.hypot(Math.sqrt(prior) * (total.deviation ?? 0),
    Math.sqrt(portion) * deviation, separationWeight * oldMean - separationWeight * mean);
  total.sampledArea = nextArea;
}

export function mergeGridSurfaceStatistics(total: GridSurfaceStatistics, part: GridSurfaceStatistics) {
  total.area += part.area;
  if (part.min !== null) total.min = Math.min(total.min ?? part.min, part.min);
  if (part.max !== null) total.max = Math.max(total.max ?? part.max, part.max);
  if (part.sampledArea > 0) addMoments(total, part.sampledArea, part.mean!, part.deviation!);
  total.negativeArea = (total.negativeArea??0) + (part.negativeArea??0);
  total.zeroArea = (total.zeroArea??0) + (part.zeroArea??0);
  total.positiveArea = (total.positiveArea??0) + (part.positiveArea??0);
  if (part.displayMin != null) total.displayMin = Math.min(total.displayMin??part.displayMin,part.displayMin);
  if (part.displayMax != null) total.displayMax = Math.max(total.displayMax??part.displayMax,part.displayMax);
}

/** Integrate the linearly interpolated vertex values on the rendered triangles. */
export function* accumulateGridSurfaceStatistics(total: GridSurfaceStatistics, mesh: SurfaceMesh, lengthScale: number,
  covered?: GridSurfaceCoverage): RenderWork<void> {
  const { faces, vertices, values } = mesh;
  if (!values) return;
  for (let offset = 0; offset < faces.length; offset += 3) {
    if (offset % 3072 === 0) yield;
    const ai = faces[offset], bi = faces[offset+1], ci = faces[offset+2];
    const a = vertices[ai], b = vertices[bi], c = vertices[ci];
    const ux = (b[0]-a[0])*lengthScale, uy = (b[1]-a[1])*lengthScale, uz = (b[2]-a[2])*lengthScale;
    const vx = (c[0]-a[0])*lengthScale, vy = (c[1]-a[1])*lengthScale, vz = (c[2]-a[2])*lengthScale;
    const area = Math.hypot(uy*vz-uz*vy, uz*vx-ux*vz, ux*vy-uy*vx)/2;
    total.area += area;
    for (let corner = 0; corner < 3; corner++) {
      const value = values[faces[offset+corner]];
      if (!Number.isFinite(value)) continue;
      total.displayMin = Math.min(total.displayMin ?? value, value);
      total.displayMax = Math.max(total.displayMax ?? value, value);
    }
    const p = values[ai], q = values[bi], r = values[ci];
    if (area > 0 && Number.isFinite(p) && Number.isFinite(q) && Number.isFinite(r)
        && (!covered || covered(p,a) && covered(q,b) && covered(r,c))) {
      const [lo,mid,hi] = ascending(p,q,r);
      total.min = Math.min(total.min ?? lo,lo);
      total.max = Math.max(total.max ?? hi,hi);
      if (p === q && q === r) addMoments(total, area, p, 0);
      else addMoments(total, area, p/3+q/3+r/3, Math.hypot(p/6-q/6, p/6-r/6, q/6-r/6));
      const negative = lo === hi ? (lo < 0 ? area : 0) : area*gridSurfaceAreaFraction(lo,mid,hi,0);
      const zero = lo === 0 && hi === 0 ? area : 0;
      total.negativeArea = (total.negativeArea??0) + negative;
      total.zeroArea = (total.zeroArea??0) + zero;
      total.positiveArea = (total.positiveArea??0) + Math.max(0,area-negative-zero);
    }
  }
}

const vertex = (coordinates:Float64Array,index:number):Vector3 => [coordinates[index*3],coordinates[index*3+1],coordinates[index*3+2]];
function areaAt(points:Float64Array,a:number,b:number,c:number) {
  a*=3;b*=3;c*=3;
  const x=points[b]-points[a],y=points[b+1]-points[a+1],z=points[b+2]-points[a+2];
  const u=points[c]-points[a],v=points[c+1]-points[a+1],w=points[c+2]-points[a+2];
  return Math.hypot(y*w-z*v,z*u-x*w,x*v-y*u)/2;
}
function faceCovered(part:GridSurfaceMeshPart,a:number,b:number,c:number) {
  const {samples,coverage}=part;
  return Number.isFinite(samples[a]) && Number.isFinite(samples[b]) && Number.isFinite(samples[c])
    && (!coverage || coverage[a]===1 && coverage[b]===1 && coverage[c]===1);
}

export function gridSurfaceDefaultRange(min:number,max:number):[number,number] {
  if (min<max) return [min,max];
  const span=Math.abs(min)*.01 || 1;
  return [Number.isFinite(min-span)?min-span:min, Number.isFinite(max+span)?max+span:max];
}

/** The plotted end bins include both overall endpoints, with each shared
 * boundary owned by the bin starting there. A constant triangle carries an
 * area atom and is counted exactly once. */
export function* gridSurfaceHistogramWork(parts:readonly GridSurfaceMeshPart[], lower:number, upper:number, count:number):RenderWork<GridSurfaceBin[]> {
  if (!Number.isFinite(lower)||!Number.isFinite(upper)||lower>=upper||!Number.isSafeInteger(count)||count<1)
    throw new Error('表面积分布需要有效的上下限与正整数分箱数。');
  const bins:GridSurfaceBin[]=[];
  let start=lower;
  for(let i=0;i<count;i++) {
    if ((i&1023)===0) yield;
    const t=(i+1)/count, end=i===count-1?upper:lower*(1-t)+upper*t;
    if (!(end>start)) throw new Error('当前分箱在所选取值范围内无法区分。');
    bins.push({lower:start,upper:end,upperInclusive:i===count-1,area:0});
    start=end;
  }
  const locate=(value:number)=>{
    let lo=0,hi=count-1;
    while(lo<hi){const mid=Math.floor((lo+hi)/2);if(value>=bins[mid].upper)lo=mid+1;else hi=mid;}
    return lo;
  };
  for(const part of parts) {
    const {vertices,faces,samples}=part;
    for(let offset=0;offset<faces.length;offset+=3) {
      if(offset%3072===0)yield;
      const ai=faces[offset], bi=faces[offset+1], ci=faces[offset+2];
      if(!faceCovered(part,ai,bi,ci))continue;
      const [a,b,c]=ascending(samples[ai],samples[bi],samples[ci]);
      if(c<lower||a>upper)continue;
      const area=areaAt(vertices,ai,bi,ci);
      if(area===0)continue;
      const from=locate(a), to=locate(c);
      if(a===c){bins[from].area+=area;continue;}
      let cumulative=gridSurfaceAreaFraction(a,b,c,bins[from].lower);
      for(let i=from;i<=to;i++) {
        if (i!==from&&(i&1023)===0)yield;
        const end=gridSurfaceAreaFraction(a,b,c,bins[i].upper);
        bins[i].area+=area*Math.max(0,end-cumulative);
        cumulative=end;
      }
    }
  }
  return bins;
}

export function* buildGridSurfaceAnalysis(key:string, parts:readonly GridSurfaceMeshPart[],
  statistics:GridSurfaceStatistics, pose:RigidTransform):RenderWork<GridSurfaceAnalysis> {
  interface Node {position:Vector3;value:number;parent:number;rank:number;lower:boolean;higher:boolean}
  const ids=new Map<string,number>(), nodes:Node[]=[];
  const root=(index:number):number=>{
    while(nodes[index].parent!==index){nodes[index].parent=nodes[nodes[index].parent].parent;index=nodes[index].parent;}
    return index;
  };
  const join=(a:number,b:number)=>{
    const av=nodes[a].value,bv=nodes[b].value;
    if(av!==bv){if(av<bv){nodes[a].higher=true;nodes[b].lower=true;}else{nodes[a].lower=true;nodes[b].higher=true;}return;}
    let ar=root(a),br=root(b);
    if(ar===br)return;
    if(nodes[ar].rank<nodes[br].rank)[ar,br]=[br,ar];
    nodes[br].parent=ar;
    if(nodes[ar].rank===nodes[br].rank)nodes[ar].rank++;
  };
  for(const part of parts) {
    const {vertices,faces,samples}=part;
    const local=new Int32Array(samples.length); local.fill(-1);
    const at=(index:number)=>{
      if(local[index]>=0)return local[index];
      const position=vertex(vertices,index),value=samples[index],identity=position.join(',')+'|'+value;
      let id=ids.get(identity);
      if(id===undefined){id=nodes.length;ids.set(identity,id);nodes.push({position,value,parent:id,rank:0,lower:false,higher:false});}
      return local[index]=id;
    };
    for(let offset=0;offset<faces.length;offset+=3) {
      if(offset%3072===0)yield;
      const a=faces[offset],b=faces[offset+1],c=faces[offset+2];
      if(!faceCovered(part,a,b,c)||areaAt(vertices,a,b,c)===0)continue;
      const i=at(a),j=at(b),k=at(c);join(i,j);join(j,k);join(k,i);
    }
  }
  const plateaus=new Map<number,{representative:number;lower:boolean;higher:boolean}>();
  for(let i=0;i<nodes.length;i++) {
    if((i&1023)===0)yield;
    const id=root(i),node=nodes[i],previous=plateaus.get(id);
    if(previous){previous.lower||=node.lower;previous.higher||=node.higher;}
    else plateaus.set(id,{representative:i,lower:node.lower,higher:node.higher});
  }
  const extrema:GridSurfaceExtremum[]=[];
  for(const [i,plateau] of Array.from(plateaus.values()).entries()) {
    if((i&1023)===0)yield;
    const {position,value}=nodes[plateau.representative];
    const globalMax=value===statistics.max,globalMin=value===statistics.min;
    for(const [kind,global,local] of [['maximum',globalMax,plateau.lower&&!plateau.higher],['minimum',globalMin,plateau.higher&&!plateau.lower]] as const) {
      if(global||local)extrema.push({id:`${kind}:${i}`,kind,global,value,position:inversePoint(pose,position)});
    }
  }
  extrema.sort((a,b)=>Number(b.global)-Number(a.global)
    || a.kind.localeCompare(b.kind) || (a.kind==='maximum'?b.value-a.value:a.value-b.value));
  let prior:{lower:number;upper:number;count:number;bins:readonly GridSurfaceBin[]}|undefined;
  return {key,extrema,async histogram(lower,upper,count,signal){
    if(prior?.lower===lower&&prior.upper===upper&&prior.count===count)return prior.bins;
    const bins=await runRenderWork(gridSurfaceHistogramWork(parts,lower,upper,count),signal);
    prior={lower,upper,count,bins};
    return bins;
  }};
}

type ClipVertex={point:Vector3; value:number};
function clipLevel(polygon:readonly ClipVertex[], level:number, high:boolean, inclusive:boolean) {
  const inside=(v:number)=>high?(inclusive?v<=level:v<level):v>=level;
  const clipped:ClipVertex[]=[];
  for(let i=0;i<polygon.length;i++) {
    const from=polygon[(i+polygon.length-1)%polygon.length],to=polygon[i];
    if(inside(from.value)!==inside(to.value)){
      const t=ratio(level,from.value,to.value);
      clipped.push({point:from.point.map((v,axis)=>v+(to.point[axis]-v)*t) as Vector3,value:level});
    }
    if(inside(to.value))clipped.push(to);
  }
  return clipped;
}

type GridSurfacePatch = {vertices:Vector3[];normals:Vector3[];faces:number[]};
export function* gridSurfaceIntervalMesh(parts:readonly GridSurfaceMeshPart[], interval:GridSurfaceInterval):RenderWork<GridSurfacePatch[]> {
  const meshes:GridSurfacePatch[]=[];
  let mesh:GridSurfacePatch={vertices:[],normals:[],faces:[]};
  for(const part of parts) {
    const {vertices,faces,samples}=part;
    for(let i=0;i<faces.length;i+=3) {
      if(i%3072===0)yield;
      const [a,b,c]=[faces[i],faces[i+1],faces[i+2]];
      if(!faceCovered(part,a,b,c))continue;
      const low=Math.min(samples[a],samples[b],samples[c]),high=Math.max(samples[a],samples[b],samples[c]);
      if(high<interval.lower || low>interval.upper || low===interval.upper&&!interval.upperInclusive)continue;
      const triangle=[a,b,c].map(index=>({point:vertex(vertices,index),value:samples[index]}));
      const clipped=clipLevel(clipLevel(triangle,interval.lower,false,true),interval.upper,true,interval.upperInclusive);
      if(clipped.length<3)continue;
      const [p,q,r]=triangle.map(v=>v.point),u=q.map((v,j)=>v-p[j]),v=r.map((v,j)=>v-p[j]);
      const normal=[u[1]*v[2]-u[2]*v[1],u[2]*v[0]-u[0]*v[2],u[0]*v[1]-u[1]*v[0]];
      const length=Math.hypot(...normal);
      if(!length)continue;
      const unit=normal.map(value=>value/length) as Vector3;
      if(mesh.vertices.length+clipped.length>63000){meshes.push(mesh);mesh={vertices:[],normals:[],faces:[]};}
      const start=mesh.vertices.length;
      for(const {point} of clipped)mesh.vertices.push(point);
      for(let j=0;j<clipped.length;j++)mesh.normals.push(unit);
      for(let j=1;j<clipped.length-1;j++)mesh.faces.push(start,start+j,start+j+1);
    }
  }
  if(mesh.faces.length)meshes.push(mesh);
  return meshes;
}
