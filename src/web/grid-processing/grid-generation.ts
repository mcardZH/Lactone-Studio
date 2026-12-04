import { atomicNumber } from '../../core/elements';
import type { Structure } from '../../core/types';
import type { DesktopBridge } from '../../modeling/contracts';
import { getAnalysisProjectGeneration } from '../../projects/analysis-state';
import {
  readProjectCubeField, registerProjectCubeField, retainProjectCubeOriginal, type ProjectCubeFieldEntry,
} from '../../projects/cube-field-registry';
import { CubeReadError, molecularCubeField, readMolecularCubeDatasets, type ParsedMolecularCube } from '../../results/cube-reader';
import type {
  GridFunctionRequest, GridGenerationNativeResult, GridGenerationParameters, GridGenerationSource, GridNativeGrid,
} from '../../results/grid-processing/generation-contracts';
import { gridGenerationCatalogueItem, gridGenerationFunctions, gridInteractionLabel, gridNativeCubeDefinition } from '../../results/grid-processing/grid-generation-catalogue';
import { cubeFieldSymbol } from '../../results/grid-processing/cube-presentation';
import { postprocessWavefunctionFrame, type PostprocessDocument } from '../../results/postprocess-document';
import type { ScalarFieldFunction, SurfaceContext, SurfaceCubeReceipt, SurfaceGrid, SurfaceProvenance, SurfaceStamp, SurfaceValidDomain } from '../../results/surface-contracts';
import { sameSurfaceStamp } from '../../results/surface-field';
import { cubeOptions, readImportedCubeAsset, retainImportedCubeAsset } from '../results/cube-asset-bridge';
import { cubeByteStream } from '../results/cube-display-reader';
import { cubeSourceDisplayBonds } from './grid-material-frame-bonds';
import type { GridGenerationAttachment } from './grid-generation-material';

type GridGenerationDesktop = Pick<DesktopBridge, 'openGridGeneration' | 'generateGridCubes' | 'cancelSurface'
  | 'closeSurfaceSession' | 'releaseSurfaceCube' | 'readRegisteredSurfaceCubePage'>;

export {gridGenerationFunctions} from '../../results/grid-processing/grid-generation-catalogue';

export function gridGenerationFunctionLabel(spec: GridFunctionRequest): string {
  if (spec.route === 'custom') return spec.label;
  if (spec.route === 'orbitals') return '批量轨道波函数';
  if (spec.route === 'interaction') return gridInteractionLabel[spec.function];
  if (spec.route === 'native') return gridGenerationCatalogueItem(spec)?.label ?? spec.recipe;
  const descriptor = gridGenerationFunctions.find(entry => entry.number === spec.function);
  return [descriptor?.label ?? `Multiwfn 5 → ${spec.function}`, spec.options?.orbital].filter(Boolean).join(' · ');
}

function fieldDefinition(spec: GridFunctionRequest, fileName: string): { label: string; unit: string | null; kind: ScalarFieldFunction } {
  const label = gridGenerationFunctionLabel(spec);
  if (spec.route === 'custom') return {label, unit:spec.valueUnit?.trim() || null, kind:'unknown'};
  if (spec.route === 'native') return gridNativeCubeDefinition(spec,fileName);
  if (spec.route === 'orbitals') return {label:`轨道波函数 ψ · ${fileName}`, unit:'bohr^-3/2', kind:'external'};
  if (spec.route === 'interaction') {
    const file = fileName.toLowerCase();
    if (file === 'func1.cub' || file === 'sl2r.cub') return {label:`${label} · sign(λ₂)ρ`, unit:'e/bohr^3', kind:'sign-lambda2-rho'};
    if (file === 'dg_inter.cub') return {label:`${label} · δg_inter`, unit:'e/bohr^4', kind:'delta-g-inter'};
    if (file === 'dg_intra.cub') return {label:`${label} · δg_intra`, unit:'e/bohr^4', kind:'delta-g-intra'};
    if (file === 'dg.cub') return {label:`${label} · δg`, unit:'e/bohr^4', kind:'delta-g'};
    return {label:`${label} · ${spec.function === 4 ? 'IRI' : spec.function === 5 ? 'DORI' : 'RDG'}`,
      unit:spec.function === 4 ? null : '1', kind:spec.function === 4 ? 'iri' : spec.function === 5 ? 'external' : 'rdg'};
  }
  const descriptor = gridGenerationFunctions.find(entry => entry.number === spec.function);
  return {label, unit:descriptor?.unit ?? null, kind:descriptor?.kind ?? 'external'};
}

function generatedDomain(spec: GridFunctionRequest, fileName: string, values: Float64Array, provenance: SurfaceProvenance): SurfaceValidDomain {
  if (spec.route === 'custom' && spec.fullGrid)
    return {kind:'full-grid', evidence:'用户确认自定义函数的有效域覆盖完整格点。'};
  if (spec.route === 'custom' || (spec.route === 'main5' && spec.function === 100))
    return {kind:'unknown', reason:'自定义函数未声明有效域。'};
  const file = fileName.toLowerCase();
  const definition = spec.route === 'native' ? gridNativeCubeDefinition(spec,fileName) : undefined;
  const native = spec.route === 'main5' ? spec.function
    : spec.route === 'native' ? definition?.nativeFunction
      : spec.route !== 'interaction' || file !== 'func2.cub' ? null
      : ({1:13, 2:14, 4:24} as Record<number,number>)[spec.function];
  const cutoff = native === 13 ? {key:'RDG_maxrho', replacement:100}
    : native === 14 ? {key:'RDGprodens_maxrho', replacement:100}
      : native === 24 ? {key:'IRI_rhocut', replacement:5} : null;
  if (cutoff) {
    const configured = provenance.parameters[cutoff.key];
    if (typeof configured !== 'number') return {kind:'unknown', reason:`缺少 Multiwfn ${cutoff.key} 的有效设置。`};
    if (configured > 0) {
      const mask = Uint8Array.from(values, value => value === cutoff.replacement ? 0 : 1);
      return {kind:'node-mask', mask, evidence:`Multiwfn ${cutoff.key}=${configured}；排除所有与原生屏蔽替代值 ${cutoff.replacement} 一致的节点，保留原样值。`};
    }
  } else if (definition?.coverage === 'unknown') return {kind:'unknown',reason:'当前原生导出没有确立完整科学有效域。'};
  if (spec.route === 'interaction' && [10, -10, 11].includes(spec.function) && file.startsWith('dg') && provenance.parameters.IGMvdwscl !== 0)
    return {kind:'unknown', reason:'当前 IGM 重叠区域设置可能跳过部分格点，原生结果未给节点掩码。'};
  return {kind:'full-grid', evidence:'Multiwfn 原生计算并导出的完整格点。'};
}

async function readGeneratedDatasets(desktop: GridGenerationDesktop, receipt: SurfaceCubeReceipt, spec:GridFunctionRequest, signal: AbortSignal):
Promise<{parsed: ParsedMolecularCube; ordinal?: number; originalBytes?: Uint8Array}[]> {
  // Native 18→17 writes Bq centers alongside the physical atoms. Use the
  // advanced Cube parser for these known files without rewriting their header.
  const nativePolarization = spec.route==='custom' && spec.catalogueId==='density-polarization'
    && ['denspolar.cub','transdens.cub','extpot.cub'].includes(receipt.name.toLowerCase());
  if (!nativePolarization) {
    try {
      return [await readImportedCubeAsset(desktop,receipt,signal)];
    } catch (error) {
      if (!(error instanceof CubeReadError) || error.code !== 'multiple-datasets') throw error;
    }
  }
  const reader = desktop.readRegisteredSurfaceCubePage!;
  const source = {size:receipt.bytes, stream:()=>cubeByteStream(receipt.bytes,
    async (offset, length) => new Uint8Array(await reader(receipt.token,offset,length)), signal)};
  const options=receipt.knownDomain?.coordinateUnit?cubeOptions(receipt.knownDomain.coordinateUnit):{};
  const packed = await readMolecularCubeDatasets(source, {...options,signal, yieldToHost:true, sharedValues:Boolean(globalThis.crossOriginIsolated)});
  const {datasets, ...header} = packed;
  return datasets.map(({id, values, ordinal}) => ({parsed:{...header, datasetId:id, values},
    ...(header.datasetCount>1?{ordinal}:{})}));
}

export function canUseGridWavefunction(document: PostprocessDocument | null | undefined, context: SurfaceContext | null | undefined): boolean {
  if (!document?.wavefunction?.readSourceText || !document.wavefunction.source.metadata || !context) return false;
  const frame = postprocessWavefunctionFrame(document);
  const original = frame === null ? null : document.result.frames.find(row => row.index === frame)?.sourceFrameIndex ?? frame;
  return original === context.sourceFrameIndex && document.result.source.id === context.sourceId && document.result.jobIndex === context.jobIndex;
}

export async function gridWavefunctionSource(document: PostprocessDocument, context: SurfaceContext, signal?: AbortSignal): Promise<GridGenerationSource> {
  if (!canUseGridWavefunction(document, context)) throw Error('当前结果帧缺少已核对的原始波函数。');
  const source = await document.wavefunction!.readSourceText!(signal);
  signal?.throwIfAborted();
  const metadata = document.wavefunction!.source.metadata!;
  if (source.sourceId !== metadata.sourceId || source.sourceRevision !== metadata.sourceRevision || (!source.text && !source.sourceToken))
    throw Error('波函数文件与当前结果帧的来源身份不一致。');
  return {...source, kind:'wavefunction', context};
}

export async function gridStructureSource(structure: Structure, documentId?: string, documentRevision?: number): Promise<Extract<GridGenerationSource,{kind:'structure'}>> {
  const atoms = structure.atoms.map(({element, x, y, z}) => ({element, position:[x, y, z] as [number,number,number]}));
  if (!atoms.length || atoms.some(atom => !atomicNumber(atom.element) || !atom.position.every(Number.isFinite)))
    throw Error('结构缺少有效的元素和原子坐标。');
  const cell = structure.cell?.pbc.some(Boolean) ? structuredClone({
    vectors:structure.cell.vectors, origin:structure.cell.origin, pbc:structure.cell.pbc,
  }) : undefined;
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify({atoms,cell})));
  const sourceRevision = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  return {kind:'structure', atoms, cell, context:{
    sourceId:documentId ?? `structure:${sourceRevision}`, sourceRevision, jobIndex:null, sourceFrameIndex:null,
    generation:documentRevision ?? 0, ...(documentId ? {documentId} : {}), ...(documentRevision === undefined ? {} : {documentRevision}),
  }};
}

// Multiwfn's classic Cube header uses six decimals in Bohr. Verify the actual
// affine grid against the requested identity before accepting an exported field.
function verifyReferenceGrid(actual: SurfaceGrid, reference: SurfaceGrid): void {
  const bohr = (grid:SurfaceGrid) => grid.coordinateUnit === 'angstrom' ? 1 / 0.529177210903 : 1;
  const actualOrigin = [...actual.origin, ...actual.axes.flat()];
  const referenceOrigin = [...reference.origin, ...reference.axes.flat()];
  if (actual.dimensions.some((n, i) => n !== reference.dimensions[i]) ||
      actualOrigin.some((n, i) => Math.abs(n * bohr(actual) - referenceOrigin[i] * bohr(reference)) > 0.00000051)) {
    throw Error('Multiwfn 输出格点与选定参考场的原点、轴向或维度不一致，未发布该场。');
  }
}

interface GenerateProjectCubeRequest {
  desktop: GridGenerationDesktop;
  source: GridGenerationSource;
  parameters: GridGenerationParameters;
  resultName?: string;
  batchFunctionCount?: number;
  sourceMaterialId?: string;
  inputMaterial?: {id:string;name:string};
  sourceModel?: {id:string;name:string;structure?:Structure;roundingAngstrom?:number};
  attachments?: ReadonlyMap<string, readonly GridGenerationAttachment[]>;
  attachmentFailures?: ReadonlyMap<string,unknown>;
  previousOutputs?: readonly {functionIndex:number; sourceRevision:string; datasetOrdinal?:number; filename:string}[];
  signal?: AbortSignal;
  onSession?: (id: string, runId: string) => void;
  onRegistered?: (entry: ProjectCubeFieldEntry, functionIndex: number) => void;
  onFunctionSettled?: (functionIndex: number, error?: string) => void;
  onCleanupError?: (error: unknown) => void;
}

export async function generateProjectCubeFields({
  desktop, source, parameters, resultName, batchFunctionCount = parameters.functions.length, sourceMaterialId, inputMaterial, sourceModel, attachments, attachmentFailures, previousOutputs, signal = new AbortController().signal,
  onSession, onRegistered, onFunctionSettled, onCleanupError = () => {},
}: GenerateProjectCubeRequest): Promise<{entries: ProjectCubeFieldEntry[]; errors: string[]}> {
  const {openGridGeneration, generateGridCubes, cancelSurface, closeSurfaceSession, releaseSurfaceCube} = desktop;
  if (!openGridGeneration || !generateGridCubes || !cancelSurface || !closeSurfaceSession || !releaseSurfaceCube ||
      !desktop.readRegisteredSurfaceCubePage) throw Error('当前环境缺少 Multiwfn 格点生成入口。');
  const projectGeneration = getAnalysisProjectGeneration();
  const current = () => {
    signal.throwIfAborted();
    if (projectGeneration !== getAnalysisProjectGeneration()) throw Error('CUB 所属项目已切换。');
  };
  if (!parameters.functions.length) throw Error('请选择待生成的格点函数。');
  let grid: GridNativeGrid;
  if (parameters.grid.mode === 'reference') {
    const row = await readProjectCubeField(parameters.grid.fieldId);
    current();
    if (!row) throw Error('参考场已移出项目。');
    grid = {mode:'reference', fieldId:row.id, geometry:row.grid};
  } else grid = parameters.grid;

  const sessionId = crypto.randomUUID(), entries: ProjectCubeFieldEntry[] = [], errors: string[] = [];
  let cancellation: Promise<unknown> | undefined;
  const abort = () => { cancellation ??= cancelSurface(sessionId).catch(onCleanupError); };
  const context = {...source.context}, analysisId = `grid:${sessionId}`;
  const unclaimed = new Set<string>();
  async function runNative(spec: GridFunctionRequest): Promise<
    {returned: GridGenerationNativeResult; stamp: SurfaceStamp} | {error: unknown}
  > {
    try {
      current();
      const requestId = crypto.randomUUID();
      onSession?.(sessionId, requestId);
      const stamp: SurfaceStamp = {...context, analysisId, requestId};
      const recipe=spec.route==='custom'?spec.catalogueId??'custom':null;
      if (recipe&&attachmentFailures?.has(recipe)) throw attachmentFailures.get(recipe);
      const bound=recipe?attachments?.get(recipe):undefined;
      const returned = await generateGridCubes!(sessionId, {stamp, function:spec, grid,
        ...(bound?.length?{attachments:[...bound]}:{})});
      for (const cube of returned.cubes) unclaimed.add(cube.token);
      return {returned, stamp};
    } catch (error) { return {error}; }
  }
  async function release(tokens: Iterable<string>) {
    await Promise.all([...tokens].map(async token => {
      if (unclaimed.delete(token)) await releaseSurfaceCube!(token).catch(onCleanupError);
    }));
  }
  let pending: ReturnType<typeof runNative> | undefined;
  current();
  signal.addEventListener('abort', abort, {once:true});
  try {
    const info = await openGridGeneration({sessionId, source});
    current();
    if (info.sessionId !== sessionId || info.family !== 'grid') throw Error('格点生成会话身份不符。');
    pending = runNative(parameters.functions[0]);
    for (const [index, spec] of parameters.functions.entries()) {
      const outcome = await pending!;
      pending = undefined;
      current();
      // Keep one native function in flight while accepting the previous files.
      // Only this loop parses Cube values or publishes fields, in request order.
      const next = parameters.functions[index + 1];
      if (next) pending = runNative(next);
      try {
        if ('error' in outcome) throw outcome.error;
        const {returned, stamp} = outcome;
        if (!sameSurfaceStamp(returned.stamp, stamp)) throw Error('格点生成回执的任务或来源身份不符。');
        const fileErrors:string[]=[];
        if (returned.nativeExitCode!==undefined && returned.nativeExitCode!==0) fileErrors.push(`原生退出码 ${returned.nativeExitCode}`);
        for (const name of returned.missingOutputs??[]) fileErrors.push(`${name} 缺少已验证产物`);
        for (const receipt of returned.cubes) {
          const known = previousOutputs?.filter(output=>output.functionIndex===index &&
            output.filename===receipt.name);
          if (known?.some(output=>output.datasetOrdinal===undefined)) continue;
          try {
            const datasets = await readGeneratedDatasets(desktop,receipt,spec,signal);
            for (const {parsed, ordinal, originalBytes} of datasets) {
              current();
              if (known?.some(output=>output.datasetOrdinal===ordinal)) continue;
              if (grid.mode === 'reference' && (spec.route === 'custom' ? spec.useGrid : gridGenerationCatalogueItem(spec)?.grid === 'shared'))
                verifyReferenceGrid(parsed.grid, grid.geometry);
              const {label, unit, kind} = fieldDefinition(spec, receipt.name), id = crypto.randomUUID();
              const name = ordinal === undefined ? label : `${label} · 数据集 ${parsed.datasetId ?? ordinal}`;
              const symbol = cubeFieldSymbol(kind,name);
              const defaultName = sourceModel && symbol ? {sourceId:sourceModel.id,structureName:sourceModel.name,symbol} : undefined;
              const displayName = resultName?.trim()
                ? batchFunctionCount===1 && returned.cubes.length===1 && !returned.missingOutputs?.length && datasets.length===1
                  ? resultName.trim() : `${resultName.trim()} · ${name}`
                : defaultName ? undefined : inputMaterial ? `${name} · ${inputMaterial.name}` : name;
              const field = molecularCubeField(parsed, {
                context, id, source:{id, name:receipt.name, revision:receipt.sourceRevision, producer:'multiwfn', kind:'generated-cube', datasetOrdinal:ordinal},
                function:kind, functionLabel:name, valueUnit:unit,
                definitionEvidence:{kind:spec.route === 'custom' ? 'user-provided' : 'native-output', description:name},
                validDomain:generatedDomain(spec, receipt.name, parsed.values, returned.provenance),
              }, receipt.knownDomain);
              const {values: _values, ...metadata} = field;
              const provenance = sourceMaterialId ? {...returned.provenance,
                parameters:{...returned.provenance.parameters,sourceMaterialId,...(inputMaterial?{
                  inputMaterialId:inputMaterial.id,inputMaterialName:inputMaterial.name,
                  generationSourceRoute:inputMaterial.id!==sourceMaterialId?'xtb-molden-multiwfn'
                    :source.kind==='wavefunction'?'wavefunction-multiwfn':'structure-multiwfn',
                }:{})}} : returned.provenance;
              const displayBonds=cubeSourceDisplayBonds(field,sourceModel?.structure,sourceModel?.roundingAngstrom);
              const entry = await registerProjectCubeField(field, {name:displayName, defaultName, displayBonds, datasetOrdinal:ordinal, provenance});
              const retained = retainProjectCubeOriginal(entry, key => {
                const releaseView = retainImportedCubeAsset(desktop,key,receipt,metadata,originalBytes,onCleanupError);
                void releaseView?.().catch(onCleanupError);
              });
              if (retained && !originalBytes) unclaimed.delete(receipt.token);
              entries.push(entry);
              onRegistered?.(entry,index);
              current();
            }
          } catch(error) {
            current();
            fileErrors.push(`${receipt.name} · ${error instanceof Error?error.message:String(error)}`);
          }
        }
        if (fileErrors.length) throw Error(fileErrors.join('\n'));
        onFunctionSettled?.(index);
      } catch (error) {
        current();
        const message=`${gridGenerationFunctionLabel(spec)}：${error instanceof Error ? error.message : String(error)}`;
        errors.push(message);
        onFunctionSettled?.(index,message);
      } finally {
        if ('returned' in outcome) await release(outcome.returned.cubes.map(cube => cube.token));
      }
    }
    return {entries, errors};
  } finally {
    signal.removeEventListener('abort', abort);
    if (pending) { abort(); await pending; }
    await cancellation;
    await release(unclaimed);
    await closeSurfaceSession(sessionId).catch(onCleanupError);
  }
}
