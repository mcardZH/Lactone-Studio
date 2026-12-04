import {assertResultNotAborted} from '../contracts';
import {gridMapCoordinates,gridSampleValue,type GridMapSampleResult} from './sampling';

export interface GridContourOptions {
  mode:'off'|'overlay'|'lines';
  levelMode:'auto'|'manual';
  count:number;
  levels:number[];
  width:number;
  dash:'solid'|'dash'|'dot';
  labels:boolean;
  atoms:boolean;
}

type ContourPoint = [number,number];
export type GridContourPath = {level:number;points:ContourPoint[];closed:boolean};
type Node = {id:number;point:ContourPoint;edges:number[]};
type Edge = [Node,Node];
type Graph = {nodes:Map<number,Node>;edges:Edge[]};

export const defaultGridContours:Readonly<GridContourOptions>={mode:'off',levelMode:'auto',count:7,levels:[],
  width:.6,dash:'solid',labels:false,atoms:false};

export function parseGridContourLevels(input:string):number[]|undefined {
  const words=input.trim().split(/[\s,，;；]+/).filter(Boolean);
  const values=words.map(text=>/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text) ? Number(text) : NaN);
  return values.length && values.every(Number.isFinite) ? [...new Set(values)].sort((a,b)=>a-b) : undefined;
}

function lowerLevel(levels:readonly number[],at:number) {
  let low=0,high=levels.length;
  while(low<high) {
    const middle=low+Math.floor((high-low)/2);
    if(levels[middle]<at)low=middle+1;else high=middle;
  }
  return low;
}

const cellEdges:readonly [number,number,number][]=[[0,1,1],[1,2,2],[3,2,1],[0,3,2]];

function levelFraction(a:number,b:number,level:number) {
  const delta=b-a,m=Math.max(Math.abs(a),Math.abs(b));
  return Number.isFinite(delta) ? (level-a)/delta : (level/m-a/m)/(b/m-a/m);
}

function between(p:ContourPoint,q:ContourPoint,t:number):ContourPoint {
  return [p[0]*(1-t)+q[0]*t,p[1]*(1-t)+q[1]*t];
}

function cutEdge(edge:number,indices:readonly number[],coords:readonly ContourPoint[],values:readonly number[],level:number) {
  const [start,end,orientation]=cellEdges[edge],a=values[start],b=values[end];
  if(a===level)return {id:3*indices[start],point:coords[start]};
  if(b===level)return {id:3*indices[end],point:coords[end]};
  const point=between(coords[start],coords[end],levelFraction(a,b,level));
  return {id:3*indices[start]+orientation,point};
}

function connect(graph:Graph,start:Pick<Node,'id'|'point'>,end:Pick<Node,'id'|'point'>) {
  if(start.id===end.id || start.point[0]===end.point[0]&&start.point[1]===end.point[1])return;
  function node(input:typeof start) {
    let existing=graph.nodes.get(input.id);
    if(!existing){existing={...input,edges:[]};graph.nodes.set(input.id,existing);}
    return existing;
  }
  const a=node(start),b=node(end);
  if(a.edges.some(index=>graph.edges[index].includes(b)))return;
  const edge=graph.edges.length;
  graph.edges.push([a,b]);a.edges.push(edge);b.edges.push(edge);
}

function cutCell(graph:Graph,indices:readonly number[],coords:readonly ContourPoint[],values:readonly number[],level:number) {
  const crossings:number[]=[],flat:number[]=[];
  for(let edge=0;edge<cellEdges.length;edge++){
    const [start,end]=cellEdges[edge];
    if(values[start]===level&&values[end]===level) {
      flat.push(edge);
      connect(graph,{id:3*indices[start],point:coords[start]},{id:3*indices[end],point:coords[end]});
    } else if((values[start]>level)!==(values[end]>level))crossings.push(edge);
  }
  if(flat.length){
    // A fully level edge factors out of the bilinear surface. A sign change on
    // the opposite edge leaves a second branch with the same edge fraction.
    const edge=flat[0],opposite=(edge+2)%4;
    const [a,b]=cellEdges[opposite], [c,d]=cellEdges[edge];
    if(flat.length===1&&values[a]!==level&&values[b]!==level&&(values[a]>level)!==(values[b]>level)){
      const point=between(coords[c],coords[d],levelFraction(values[a],values[b],level));
      connect(graph,{id:-1-(4*indices[0]+edge),point},cutEdge(opposite,indices,coords,values,level));
    }
    return;
  }
  const join=(a:number,b:number)=>connect(graph,cutEdge(a,indices,coords,values,level),cutEdge(b,indices,coords,values,level));
  if(crossings.length===2){join(crossings[0],crossings[1]);return;}
  if(crossings.length!==4)return;
  // In a saddle cell the bilinear level set joins opposite corners according
  // to this determinant. At its exact zero the two level branches cross.
  const delta=values.map(value=>value-level);
  const m=Math.max(...delta.map(Math.abs));
  const scale=Math.max(...values.map(Math.abs),Math.abs(level));
  const [a,b,c,d]=Number.isFinite(m) ? delta.map(value=>value/m) : values.map(value=>value/scale-level/scale);
  const determinant=a*c-b*d;
  if(determinant>0){join(0,1);join(2,3);}
  else if(determinant<0){join(0,3);join(1,2);}
  else {join(0,2);join(1,3);}
}

function* trace(graph:Graph,level:number):Generator<void,GridContourPath[]> {
  const paths:GridContourPath[]=[],visited=new Uint8Array(graph.edges.length);
  let steps=0;
  function* walk(start:Node,index:number):Generator<void,GridContourPath> {
    const points=[start.point];
    let current=start,edgeIndex:number|undefined=index;
    while(edgeIndex!==undefined){
      if(++steps%2048===0)yield;
      visited[edgeIndex]=1;
      const [a,b]:Edge=graph.edges[edgeIndex];
      current=a===current?b:a;
      if(current===start)return {level,points,closed:true};
      points.push(current.point);
      edgeIndex=current.edges.length===2 ? current.edges.find(edge=>!visited[edge]) : undefined;
    }
    return {level,points,closed:false};
  }
  // Trace open lines and junctions before the remaining closed loops.
  for(const node of graph.nodes.values())if(node.edges.length!==2)
    for(const index of node.edges)if(!visited[index])paths.push(yield*walk(node,index));
  for(let index=0;index<graph.edges.length;index++)if(!visited[index])paths.push(yield*walk(graph.edges[index][0],index));
  return paths;
}

function* extract(data:GridMapSampleResult,options:GridContourOptions,extent:readonly [number,number]):Generator<void,GridContourPath[]> {
  if(options.mode==='off'||data.nx<2||data.ny<2)return [];
  const levels=options.levelMode==='manual' ? [...new Set(options.levels.filter(Number.isFinite))].sort((a,b)=>a-b) : [];
  if(options.levelMode==='auto'){
    const [min,max]=extent;
    if(!(min<max)||!Number.isSafeInteger(options.count)||options.count<1)return [];
    for(let i=1;i<=options.count;i++){
      if(i%2048===0)yield;
      const t=i/(options.count+1),level=min*(1-t)+max*t;
      if(level>min&&level<max&&level!==levels.at(-1))levels.push(level);
    }
  }
  if(!levels.length)return [];
  const graphs=new Map<number,Graph>();
  const {nx,ny}=data;
  const xs=Float64Array.from({length:nx},(_,i)=>gridMapCoordinates(data,i)[0]);
  const ys=Float64Array.from({length:ny},(_,i)=>gridMapCoordinates(data,i*nx)[1]);
  const valueAt=(index:number)=>gridSampleValue(data.values[index],data.coverage[index],data.outside[index]);
  let visits=0;
  for(let row=0;row+1<ny;row++)for(let col=0;col+1<nx;col++){
    if(++visits%2048===0)yield;
    const ul=row*nx+col,indices=[ul,ul+1,ul+nx+1,ul+nx],samples=indices.map(valueAt);
    // Exterior zero is an actual plotted sample. An internal missing value
    // cannot define an interpolated crossing in any incident cell.
    if(samples.some(value=>value===null||!Number.isFinite(value)))continue;
    const values=samples as number[],min=Math.min(...values),max=Math.max(...values);
    if(min===max)continue;
    let index=lowerLevel(levels,min);
    if(index===levels.length||levels[index]>max)continue;
    const coords:ContourPoint[]=[[xs[col],ys[row]],[xs[col+1],ys[row]],[xs[col+1],ys[row+1]],[xs[col],ys[row+1]]];
    for(;index<levels.length&&levels[index]<=max;index++){
      if(++visits%2048===0)yield;
      let graph=graphs.get(index);
      if(!graph){graph={nodes:new Map(),edges:[]};graphs.set(index,graph);}
      cutCell(graph,indices,coords,values,levels[index]);
    }
  }
  const output:GridContourPath[]=[];
  for(const index of [...graphs.keys()].sort((a,b)=>a-b)){
    const paths=yield*trace(graphs.get(index)!,levels[index]);
    for(const path of paths)output.push(path);
  }
  return output;
}

export async function sampleGridContours(data:GridMapSampleResult,options:GridContourOptions,extent:readonly [number,number],
  signal?:AbortSignal):Promise<GridContourPath[]> {
  assertResultNotAborted(signal);
  const iterator=extract(data,options,extent);
  let deadline=performance.now()+8;
  for(let next=iterator.next();;next=iterator.next()){
    if(next.done)return next.value;
    if(performance.now()>=deadline){
      await new Promise(resolve=>setTimeout(resolve,0));
      assertResultNotAborted(signal);
      deadline=performance.now()+8;
    }
  }
}

export function exportGridContours(paths:readonly GridContourPath[],data:Pick<GridMapSampleResult,'coordinateUnit'|'valueUnit'>,
  format:'csv'|'tsv') {
  const separator=format==='csv'?',':'\t';
  const quote=(value:string|number|boolean)=>{
    const text=String(value);
    return text.includes(separator)||/["\r\n]/.test(text) ? '"'+text.replaceAll('"','""')+'"' : text;
  };
  const row=(values:readonly (string|number|boolean)[])=>values.map(quote).join(separator);
  const output=[row(['path','point','closed','level','x','y','coordinate_unit','field_unit'])];
  paths.forEach((path,index)=>{
    path.points.forEach(([x,y],i)=>output.push(row([index+1,i+1,path.closed,path.level,x,y,data.coordinateUnit,data.valueUnit??''])));
  });
  return output.join('\n')+'\n';
}
