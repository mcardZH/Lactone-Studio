import type { Structure } from '../../core/types';
import type { DesktopBridge } from '../../modeling/contracts';
import { projectCubeMaterialOriginal, readProjectCubeMaterial, registerProjectCubeMaterial, type ProjectCubeMaterialEntry, type ProjectCubeMaterialOriginal } from '../../projects/cube-material-registry';
import type { KnownCubeDomain } from '../../results/cube-reader';
import { importWorkspaceItems } from '../../results/import-workspace';
import { resultFile, type ScientificSourceFile } from '../../results/input-file';
import { readPostprocessWavefunctionStructure } from '../../results/postprocess-sources';
import { recognizeResultSource } from '../../results/source-recognition';
import type { SurfaceLengthUnit } from '../../results/surface-contracts';
import { importGridWorkbenchFile } from './grid-workbench-actions';
import { assertGridProject, gridProjectGeneration } from './grid-workbench-state';

export interface GridProjectMaterialCandidate {
  id: string;
  label: string;
  kind: 'structure' | 'wavefunction' | 'output';
  sourceDocumentId: string;
  sourceRevision: string;
  sourceId?: string;
  resultId?: string;
  jobIndex?: number | null;
  frameIndex?: number | null;
  format?: string;
  role?: string;
  stageId?: string;
  program?: string;
  programVersion?: string;
  acquire(signal?: AbortSignal): Promise<{
    structure?: Structure;
    electronicStateConfirmed?: boolean;
    file?: ScientificSourceFile;
    original?: ProjectCubeMaterialOriginal;
    originalName?: string;
    release?(): void | Promise<void>;
  }>;
}

export interface GridMaterialImportOptions {
  signal?: AbortSignal;
  coordinateUnit?: SurfaceLengthUnit;
  knownDomain?: KnownCubeDomain;
  desktop?: DesktopBridge;
  generation?: number;
  documentId?: string;
}

async function recognizeNativeWavefunction(file: ScientificSourceFile, signal?: AbortSignal) {
  const suffix = file.name.toLowerCase().split('.').at(-1);
  if (!suffix || !['wfx', 'wfn', 'mwfn', 'gms'].includes(suffix)) return undefined;
  const bytes = await file.slice(0, Math.min(file.size, 1024 * 1024)).arrayBuffer();
  signal?.throwIfAborted();
  const head = new TextDecoder().decode(bytes);
  if (suffix === 'wfx' && /<Number\s+of\s+Nuclei>/i.test(head)) return suffix;
  if (suffix === 'wfn' && /\b\d+\s+MOL ORBITALS\s+\d+\s+PRIMITIVES\s+\d+\s+NUCLEI/i.test(head)) return suffix;
  if (suffix === 'mwfn' && /\bWfntype\s*=/i.test(head) && /\bNcenter\s*=/i.test(head)) return suffix;
  if (suffix === 'gms' && /\bGAMESS\b/i.test(head) && /\bEIGENVECTORS\b|^\s*\$VEC\s*$/im.test(head)) return suffix;
  return undefined;
}

async function describeImportedMaterial(file: ScientificSourceFile, signal?: AbortSignal) {
  const input = resultFile(file);
  let identity: Awaited<ReturnType<typeof recognizeResultSource>>, structure: Structure | undefined;
  try {
    identity = await recognizeResultSource(input, { signal });
    if (identity.status === 'conflict') throw new Error(identity.message ?? '文件内容与来源声明冲突。');
    const format = identity.format;
    if (format === 'fchk' || format === 'molden') {
      structure = await readPostprocessWavefunctionStructure(input, format, { signal });
      return { kind: 'wavefunction' as const, format, structure, program: identity.software };
    }
  } finally { await input.close?.(); }
  const native = await recognizeNativeWavefunction(file, signal);
  if (native) return { kind: 'wavefunction' as const, format: native, program: identity.software };

  let sourceError: unknown;
  const items = await importWorkspaceItems([file], { signal, onSourceError: (_file, error) => { sourceError = error; } });
  try {
    signal?.throwIfAborted();
    const model = items.find(item => item.kind === 'model');
    const last = items.filter(item => item.kind === 'result' && item.result.frames.length).at(-1);
    if (identity.format !== 'output' && model?.kind === 'model') {
      return { kind: 'structure' as const, format: model.fragment.structure.format, structure: model.fragment.structure, program: identity.software };
    }
    if (last?.kind === 'result') {
      const result = last.result, index = result.frames.length - 1;
      const structure = await result.getFrame(index, signal);
      return {
        kind: identity.format === 'output' || identity.format === 'hess' ? 'file' as const : 'structure' as const,
        format: identity.format === 'unknown' ? structure.format : identity.format,
        structure, program: result.engine,
        resultId: result.id, jobIndex: result.jobIndex, frameIndex: result.frames[index].sourceFrameIndex ?? index,
      };
    }
    if (items.length || identity.status === 'recognized') return { kind: 'file' as const, format: identity.format, program: identity.software };
    throw sourceError ?? new Error('ES 未能识别此文件内容。');
  } finally {
    await Promise.all(items.flatMap(item => item.kind === 'result' ? [Promise.resolve(item.result.dispose())]
      : item.kind === 'diagnostic' ? [Promise.resolve(item.diagnostic.dispose())] : []));
  }
}

export async function importGridWorkbenchMaterialFile(file: ScientificSourceFile, options: GridMaterialImportOptions = {}): Promise<ProjectCubeMaterialEntry[]> {
  const generation = options.generation ?? gridProjectGeneration(), signal = options.signal;
  const check = () => { signal?.throwIfAborted(); assertGridProject(generation); };
  check();
  if (/\.cube?$/i.test(file.name)) {
    const fields = await importGridWorkbenchFile(file, options);
    check();
    const entries = await Promise.all(fields.map(field => readProjectCubeMaterial(field.id)));
    check();
    return entries.filter((row): row is ProjectCubeMaterialEntry => Boolean(row));
  }
  const description = await describeImportedMaterial(file, signal);
  check();
  const { kind, structure, format, program, resultId, jobIndex, frameIndex } = description;
  const original = await projectCubeMaterialOriginal(resultFile(file), signal);
  try { check(); }
  catch (error) { await original.close?.(); throw error; }
  const revision = original.sourceRevision;
  return [await registerProjectCubeMaterial({
    kind, structure, original, name: file.name, provenance:{materialOrigin:'external'},
    source: { id: 'material-sha256-' + revision, revision, name: file.name, format,
      program: program === 'unknown' ? undefined : program, documentId: options.documentId, resultId, jobIndex, frameIndex },
  })];
}

export async function addGridProjectMaterialCandidate(candidate: GridProjectMaterialCandidate, signal?: AbortSignal): Promise<ProjectCubeMaterialEntry> {
  const generation = gridProjectGeneration(), acquired = await candidate.acquire(signal);
  let original = acquired.original;
  try {
    const { file, structure } = acquired;
    if (!original && file) original = await projectCubeMaterialOriginal(resultFile(file), signal);
    signal?.throwIfAborted(); assertGridProject(generation);
    if (!original && !structure) throw new Error('此项目来源无法取得仍有效的文件或结构。');
    if (original && /^[a-f\d]{64}$/i.test(candidate.sourceRevision) && original.sourceRevision !== candidate.sourceRevision.toLowerCase()) {
      throw new Error('当前原件内容与所选项目来源记录不一致。');
    }
    const accepted = original; original = undefined;
    return await registerProjectCubeMaterial({
      kind: candidate.kind === 'output' ? 'file' : candidate.kind, name: candidate.label, structure, original:accepted,
      provenance:{materialOrigin:'project',...(candidate.kind==='structure'&&acquired.electronicStateConfirmed===true
        ? {sourceElectronicStateConfirmed:true} : {})},
      source: { id: candidate.sourceId ?? candidate.id, revision: candidate.sourceRevision,
        name: acquired.originalName ?? file?.name ?? structure?.name ?? candidate.label, documentId: candidate.sourceDocumentId,
        resultId: candidate.resultId, jobIndex: candidate.jobIndex, frameIndex: candidate.frameIndex,
        format: candidate.format ?? structure?.format, role: candidate.role, stageId: candidate.stageId,
        program: candidate.program, programVersion: candidate.programVersion },
    });
  } finally {
    try { await original?.close?.(); }
    finally { await acquired.release?.(); }
  }
}
