import type { Vector3 } from '../../core/types';
import type { DesktopBridge } from '../../modeling/contracts';
import { getAnalysisProjectGeneration } from '../../projects/analysis-state';
import { readMolecularCubeDatasets } from '../../results/cube-reader';
import { convertGridPosition, createCubeGridCartesianSampler, gridPoint, resolveCubeGridPeriodicity,
  type CubeGridPeriodicity } from '../../results/grid-processing/grid-geometry';
import { cubeIntegralUnits, cubeVolumeElement, cubeVoxelSum, densityVolumeUnit } from '../../results/grid-processing/grid-integrals';
import type { GridBasinCubeSource, GridBasinRequest, GridBasinResult, GridTopologyRequest } from '../../results/grid-processing/grid-native-analysis';
import type { GridGenerationSource } from '../../results/grid-processing/generation-contracts';
import type { SurfaceContext, SurfaceGrid, SurfaceScalarField, SurfaceStamp } from '../../results/surface-contracts';
import { sameSurfaceStamp } from '../../results/surface-field';
import { cubeByteStream } from '../results/cube-display-reader';
import { stageSurfaceMaterialCube } from '../results/export-saved-cube';
import type { GridBasinAnalysis, GridTopologyAnalysis } from './grid-analysis-result';
import { resolveGridGenerationMaterial } from './grid-generation-material';

type NativeOptions = {
  desktop: DesktopBridge; analysisId: string; signal?: AbortSignal;
  onSession?(sessionId:string, requestId:string):void;
};

function requireValue<T>(value:T|null|undefined, message:string):T {
  if(value==null)throw Error(message);
  return value;
}

async function withNativeRun<T>(
  {desktop,analysisId,signal,onSession}:NativeOptions,
  source:GridBasinCubeSource|GridGenerationSource,
  action:(sessionId:string,stamp:SurfaceStamp,current:()=>void)=>Promise<T>,
):Promise<T> {
  const open=requireValue(desktop.openGridGeneration,'当前环境缺少 Multiwfn 格点原生会话。');
  const cancel=requireValue(desktop.cancelSurface,'当前环境缺少 Multiwfn 停止入口。');
  const close=requireValue(desktop.closeSurfaceSession,'当前环境缺少 Multiwfn 会话关闭入口。');
  const project=getAnalysisProjectGeneration(), sessionId=crypto.randomUUID(), requestId=crypto.randomUUID();
  const current=()=>{signal?.throwIfAborted();if(getAnalysisProjectGeneration()!==project)throw Error('原生分析所属项目已切换。');};
  const stamp={...source.context,analysisId,requestId};
  let stopping:Promise<unknown>|undefined;
  const stop=()=>{stopping??=Promise.resolve(cancel(sessionId)).catch(()=>{});};
  current();
  try {
    signal?.addEventListener('abort',stop,{once:true});
    onSession?.(sessionId,requestId);
    current();
    const info=await open({sessionId,source});
    current();
    if(info.sessionId!==sessionId)throw Error('原生分析会话身份不符。');
    const result=await action(sessionId,stamp,current);
    current();
    return result;
  } finally {
    signal?.removeEventListener('abort',stop);
    await stopping;
    await close(sessionId);
  }
}

const angstrom = (position:Vector3)=>convertGridPosition(position,'bohr','angstrom');

export async function runGridTopologyAnalysis(options:NativeOptions & {
  materialId:string;
  atomIndices?:GridTopologyRequest['atomIndices'];
  pathPitchBohr?:number;
}):Promise<GridTopologyAnalysis & {provenance:GridBasinResult['provenance']}> {
  const {desktop,signal,materialId,atomIndices,pathPitchBohr}=options;
  const analyze=requireValue(desktop.analyzeGridTopology,'当前环境缺少 Multiwfn 拓扑分析入口。');
  const lease=await resolveGridGenerationMaterial(desktop,materialId,signal);
  try {
    if(lease.source.kind!=='wavefunction')throw Error('电子密度拓扑需要项目库的波函数原件。');
    return await withNativeRun(options,lease.source,async(id,stamp,current)=>{
      const reply=await analyze(id,{stamp,...(atomIndices?.length?{atomIndices}:{}),...(pathPitchBohr===undefined?{}:{pathPitchBohr})});
      current();
      if(reply.kind!=='topology'||!sameSurfaceStamp(stamp,reply.stamp))throw Error('拓扑结果与本次波函数来源不一致。');
      const distanceFactor=angstrom([1,0,0])[0];
      return {coordinateUnit:'angstrom',provenance:reply.provenance,
        source:`Multiwfn ${reply.provenance.backend.version} · ${lease.material.name} · ${atomIndices?.length?'指定原子与原子对中点':'全部原子与原子对中点'}`,
        points:reply.criticalPoints.map(point=>({id:point.id,type:point.type==='nuclear'?'attractor':point.type,
          position:angstrom(point.positionBohr),density:point.rho,laplacian:point.laplacian,
          ...(point.atomIndex===undefined?{}:{atomIndices:[point.atomIndex]}),
          ...(point.ellipticity===undefined?{}:{ellipticity:point.ellipticity})})),
        paths:reply.paths.map(path=>({id:path.id,endpointIds:path.toPointId===null?[path.fromPointId]:[path.fromPointId,path.toPointId],
          points:path.samples.map(point=>({position:angstrom(point.positionBohr),distance:point.distanceBohr*distanceFactor,
            density:point.rho,laplacian:point.laplacian}))}))};
    });
  } finally { await lease.release(); }
}

function gridMatches(first:SurfaceGrid,second:SurfaceGrid) {
  if(first.dimensions.some((n,i)=>n!==second.dimensions[i]))return false;
  const expected=[second.origin,...second.axes].map(row=>convertGridPosition(row,second.coordinateUnit,first.coordinateUnit));
  return [first.origin,...first.axes].every((row,i)=>row.every((value,j)=>
    Math.abs(value-expected[i][j])<=64*Number.EPSILON*Math.max(Math.abs(value),Math.abs(expected[i][j]),1)));
}

function nodeFieldValue(field:SurfaceScalarField,index:number) {
  if(field.validDomain.kind==='unknown'||field.validDomain.kind==='node-mask'&&!field.validDomain.mask[index])return undefined;
  return field.values[index];
}

function partitionOf(field:SurfaceScalarField):GridBasinCubeSource['partitionFunction'] {
  if(field.function==='electron-density'||field.definitionEvidence.kind!=='unknown'&&/^电子密度$|^electron density$/i.test(field.functionLabel.trim()))return 'electron-density';
  if(field.definitionEvidence.kind!=='unknown'&&/^(?:ELF|电子定域函数(?:\s*ELF)?|electron localization function(?:\s*\(ELF\))?)$/i.test(field.functionLabel.trim()))return 'elf';
  throw Error('盆区分区场需要明确标注为电子密度或 ELF。');
}

export async function runGridBasinAnalysis(options: NativeOptions & {
  field:SurfaceScalarField;
  secondary?:SurfaceScalarField;
  /** Caller has checked coordinate-frame identity or applied a confirmed fit. */
  allowAlignedResampling?:boolean;
  periodic?:CubeGridPeriodicity;
  secondaryPeriodic?:CubeGridPeriodicity;
  merge?: GridBasinRequest['merge'];
}):Promise<{ data:Omit<GridBasinAnalysis,'labelFieldId'>; labelField:SurfaceScalarField; provenance:GridBasinResult['provenance'] }> {
  const {field,desktop,signal,secondary,periodic,secondaryPeriodic}=options;
  const partitionFunction=partitionOf(field);
  if(field.validDomain.kind!=='full-grid')throw Error('吸引盆分区需要完整有效域，现有场的域限制保留。');
  const mode=periodic?'xyz':'isolated';
  if(periodic&&resolveCubeGridPeriodicity(field,periodic).some((period,i)=>period!==field.grid.dimensions[i]))
    throw Error('Multiwfn 主 17 的周期入口采用全 XYZ 半开晶胞；该来源包含非周期方向或重复端点。');
  const integrate=secondary??field;
  if(secondary&&secondary.definitionEvidence.kind==='native-output'&&secondary.functionLabel==='盆区索引')
    throw Error('盆区索引是离散类别，只能对连续场做盆积分。');
  const sameGrid=gridMatches(field.grid,integrate.grid);
  if(!sameGrid&&!options.allowAlignedResampling)throw Error('第二场与分区场格点不同，请先确认坐标对应或完成配准。');
  const sample=sameGrid?undefined:createCubeGridCartesianSampler(integrate,{periodic:secondaryPeriodic,coordinateUnit:'bohr'});
  const register=requireValue(desktop.registerSurfaceCubeAsset,'当前环境缺少受管 Cube 原件入口。');
  const analyze=requireValue(desktop.analyzeGridBasins,'当前环境缺少 Multiwfn 盆区入口。');
  const release=requireValue(desktop.releaseSurfaceCube,'当前环境缺少受管 Cube 释放入口。');
  const read=requireValue(desktop.readRegisteredSurfaceCubePage,'当前环境缺少盆区索引分页入口。');
  const operationSignal=signal??new AbortController().signal, project=getAnalysisProjectGeneration();
  const staged=await stageSurfaceMaterialCube(field,desktop,operationSignal);
  let token:string|undefined;
  try {
    operationSignal.throwIfAborted();
    if(getAnalysisProjectGeneration()!==project)throw Error('盆区所属项目已切换。');
    const name='basin-reference.cub';
    const registered=await register({name,assetId:staged.file.id,sourceRevision:staged.file.sha256});
    token=registered.token;
    if(registered.sourceRevision!==staged.file.sha256)throw Error('受管盆区参考格点文件身份不一致。');
    const reference:GridBasinCubeSource={kind:'density-cube',name,sourceToken:token,sourceRevision:registered.sourceRevision,
      coordinateUnit:field.grid.coordinateUnit,partitionFunction,context:field.context};
    return await withNativeRun(options,reference,async(id,stamp,current)=>{
      const reply=await analyze(id,{stamp,periodicity:mode,...(options.merge?{merge:options.merge}:{})});
      const receipt=reply.indexCube;
      try {
        current();
        if(reply.kind!=='basins'||!sameSurfaceStamp(stamp,reply.stamp)||!gridMatches(field.grid,reply.referenceGrid))
          throw Error('盆区发生来源或完整参考格点变化。');
        const parsed=await readMolecularCubeDatasets({size:receipt.bytes,stream:()=>cubeByteStream(receipt.bytes,
          async (offset,length)=>new Uint8Array(await read(receipt.token,offset,length)),operationSignal)},
        {signal:operationSignal,yieldToHost:true});
        if(parsed.datasets.length!==1||parsed.grid.dimensions.some((n,i)=>n!==reply.indexGrid.dimensions[i]))
          throw Error('Multiwfn 的离散盆标签和确认的网格大小不一致。');
        const {values}=parsed.datasets[0];
        const labelField:SurfaceScalarField={id:crypto.randomUUID(),context:field.context,
          source:{id:receipt.sourceRevision,revision:receipt.sourceRevision,kind:'generated-cube',producer:'multiwfn',name:receipt.name,
            coordinateUnitEvidence:'Native basin labels on the verified reference node order.'},
          function:'external',functionLabel:'盆区索引',valueUnit:'1',definitionEvidence:{kind:'native-output',description:'Multiwfn 主 17 离散盆标签，正整数为原生吸引子编号。'},
          grid:reply.indexGrid,atoms:parsed.atoms,precision:parsed.precision,values,
          validDomain:{kind:'full-grid',evidence:'Complete native categorical basin array, including unassigned labels.'}};
        return {data:await basinRows(reply,labelField,field,integrate,sample,operationSignal),labelField,provenance:reply.provenance};
      } finally { await release(receipt.token); }
    });
  } finally {
    try {if(token)await release(token);} finally {await staged.dispose();}
  }
}

async function basinRows(
  reply:GridBasinResult, index:SurfaceScalarField, reference:SurfaceScalarField, substrate:SurfaceScalarField,
  sample:ReturnType<typeof createCubeGridCartesianSampler>|undefined, signal:AbortSignal,
):Promise<Omit<GridBasinAnalysis,'labelFieldId'>> {
  const grid=reply.indexGrid,[nx,ny,nz]=grid.dimensions,[ox,oy,oz]=reply.indexOffset,[,ry,rz]=reference.grid.dimensions;
  const volume=cubeVolumeElement(grid,'angstrom'),units=cubeIntegralUnits(substrate.valueUnit,grid.coordinateUnit);
  const integralVolume=cubeVolumeElement(grid,units.lengthUnit);
  const rows=new Map(reply.attractors.map(attractor=>[attractor.id,{attractor,nodes:0,valid:0,sum:cubeVoxelSum()}]));
  let flat=0,assigned=0,lastYield=performance.now();
  for(let x=0;x<nx;x++)for(let y=0;y<ny;y++)for(let z=0;z<nz;z++,flat++) {
    if((flat&8191)===0&&performance.now()-lastYield>=12) {
      await new Promise<void>(resolve=>setTimeout(resolve,0));
      signal.throwIfAborted();lastYield=performance.now();
    }
    const basin=index.values[flat],row=rows.get(basin);
    if(!row){if(!Number.isSafeInteger(basin)||basin>0)throw Error('盆索引不是已知离散类别。');continue;}
    row.nodes++;assigned++;
    const value=sample?sample(...gridPoint(grid,x,y,z)):nodeFieldValue(substrate,((x+ox)*ry+y+oy)*rz+z+oz);
    if(value===undefined||value===null)continue;
    row.sum.add(value);row.valid++;
  }
  const sliceLabels=new Int32Array(nx*ny), z=Math.floor(nz/2);
  for(let y=0;y<ny;y++)for(let x=0;x<nx;x++)sliceLabels[y*nx+x]=index.values[(x*ny+ny-1-y)*nz+z];
  const first=angstrom(gridPoint(grid,0,0,z)),last=angstrom(gridPoint(grid,nx-1,ny-1,z));
  const density=substrate.function==='electron-density'&&densityVolumeUnit(substrate.valueUnit);
  return {rows:[...rows.values()].map(({attractor,nodes,valid,sum})=>{
    const integral=sum.values(integralVolume,valid).total;
    return {id:attractor.id,position:angstrom(attractor.positionBohr),volume:nodes*volume,validVolume:valid*volume,integral,
      ...(density&&integral!==null?{population:integral}:{})};
  }),volumeUnit:'Å³',integralUnit:units.volumeIntegral,unassignedVolume:(reference.values.length-assigned)*volume,
    boundaryVolume:reply.nativeCounts.boxBoundary*volume,slice:{nx,ny,labels:sliceLabels,unit:'angstrom',
      xRange:[first[0],last[0]],yRange:[first[1],last[1]]},
    source:`Multiwfn ${reply.provenance.backend.version} · 主功能 17 · ${reply.provenance.parameters.partitionFunction==='elf'?'ELF':'电子密度'} · ${sample?'物理坐标重采样':'原格点'}`};
}
