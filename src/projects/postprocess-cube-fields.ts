import type { SurfaceProvenance, SurfaceScalarField } from '../results/surface-contracts';
import {
  getAnalysisProjectGeneration, hasRetainedAnalysisProjectSnapshot, listRetainedAnalysisProjectSnapshotKeys,
  loadAnalysisProjectSnapshot, retainAnalysisOriginalCubeAlias,
  updateRetainedAnalysisProjectSnapshots, type AnalysisOriginalCubeSource,
} from './analysis-state';
import { registerProjectCubeField, retainProjectCubeBuffers, retainProjectCubeOriginal, type ProjectCubeFieldEntry } from './cube-field-registry';

export type PostprocessCubeFieldCandidate = Omit<ProjectCubeFieldEntry, 'alias' | 'index'>;
interface PostprocessCubeFieldIndex { entry: PostprocessCubeFieldCandidate; slot: string; originalKey?: string }
const indexPrefix = 'cube-candidate:index:';
const indexKey = (id: string) => indexPrefix + id;
const fieldKey = (id: string) => 'cube-candidate:field:' + id;
let retired = { generation: -1, owners: new Set<string>() };

function closedOwners() {
  const generation = getAnalysisProjectGeneration();
  if (retired.generation !== generation) retired = { generation, owners: new Set() };
  return retired.owners;
}

function candidateIdentity(analysisId: string, field: SurfaceScalarField, slot: string) {
  const context = field.context;
  return [context.documentId, analysisId, context.sourceId, context.sourceRevision, context.jobIndex,
    context.sourceFrameIndex, context.generation, context.documentRevision, slot];
}

export interface PostprocessCubePublication {
  field: SurfaceScalarField;
  name?: string;
  slot?: string;
  provenance?: SurfaceProvenance;
  originalKey?: string;
}

/** The analysis owner and candidate retain the same immutable scalar buffer.
 * The lightweight index is independently readable while other tabs are hidden. */
export function publishPostprocessCubeFields(analysisId: string, fields: readonly PostprocessCubePublication[]): string[] {
  if (closedOwners().has(analysisId)) return [];
  const entries = new Map<string, unknown>(), removals = new Set<string>(), ids: string[] = [];
  for (const { field, name, provenance, originalKey, slot = JSON.stringify([field.function, field.functionLabel, field.source.electronicState?.stateLabel]) } of fields) {
    const identity = candidateIdentity(analysisId, field, slot);
    const id = JSON.stringify([...identity, field.id, field.source.revision]);
    const { context, source, function: fieldFunction, functionLabel, grid, valueUnit, validDomain } = field;
    const entry: PostprocessCubeFieldCandidate = {
      id, name: name ?? (source.name || functionLabel), context, source, function: fieldFunction,
      functionLabel, grid, valueUnit, validDomainKind: validDomain.kind, provenance,
      datasetOrdinal: source.datasetOrdinal,
    };
    ids.push(id);
    if (hasRetainedAnalysisProjectSnapshot(indexKey(id))) continue;
    const slotPrefix = JSON.stringify(identity).slice(0, -1) + ',';
    for (const previous of listRetainedAnalysisProjectSnapshotKeys(indexPrefix + slotPrefix)) {
      removals.add(previous);
      removals.add(fieldKey(previous.slice(indexPrefix.length)));
    }
    retainProjectCubeBuffers(field);
    entries.set(indexKey(id), { entry, slot, originalKey } satisfies PostprocessCubeFieldIndex);
    entries.set(fieldKey(id), field);
  }
  if (entries.size) updateRetainedAnalysisProjectSnapshots(entries, [...removals]);
  return ids;
}

export async function listPostprocessCubeFields(): Promise<readonly PostprocessCubeFieldCandidate[]> {
  const generation = getAnalysisProjectGeneration();
  const keys = listRetainedAnalysisProjectSnapshotKeys(indexPrefix);
  const results = await Promise.allSettled(keys.map(key => loadAnalysisProjectSnapshot<PostprocessCubeFieldIndex>(key)));
  if (generation !== getAnalysisProjectGeneration()) return [];
  return results.flatMap((result, i) => result.status === 'fulfilled' && result.value
    && hasRetainedAnalysisProjectSnapshot(keys[i]) ? [structuredClone(result.value.entry)] : []);
}

export function forgetPostprocessCubeFields(analysisId: string): void {
  closedOwners().add(analysisId);
  const removals = listRetainedAnalysisProjectSnapshotKeys(indexPrefix).flatMap(key => {
    const id = key.slice(indexPrefix.length);
    try { return JSON.parse(id)[1] === analysisId ? [key, fieldKey(id)] : []; } catch { return []; }
  });
  if (removals.length) updateRetainedAnalysisProjectSnapshots(new Map(), removals);
}

export interface PostprocessCubeFieldLease {
  entry: PostprocessCubeFieldCandidate;
  field: SurfaceScalarField;
  originalKey?: string;
}

export async function borrowPostprocessCubeField(id: string): Promise<PostprocessCubeFieldLease> {
  const generation = getAnalysisProjectGeneration();
  const saved = await loadAnalysisProjectSnapshot<PostprocessCubeFieldIndex>(indexKey(id));
  const field = saved && await loadAnalysisProjectSnapshot<SurfaceScalarField>(fieldKey(id));
  if (!saved || !field || generation !== getAnalysisProjectGeneration() || !hasRetainedAnalysisProjectSnapshot(indexKey(id))
    || JSON.stringify([...candidateIdentity(JSON.parse(id)[1], field, saved.slot), field.id, field.source.revision]) !== id)
    throw new Error('当前项目中找不到这个后处理 CUB。');
  return { entry: structuredClone(saved.entry), field, originalKey: saved.originalKey };
}

export async function addPostprocessCubeField(id: string): Promise<ProjectCubeFieldEntry> {
  const generation = getAnalysisProjectGeneration();
  const { entry, field, originalKey } = await borrowPostprocessCubeField(id);
  if (generation !== getAnalysisProjectGeneration()) throw new Error('CUB 所属项目已切换。');
  const added = await registerProjectCubeField(field, entry);
  if (originalKey) retainProjectCubeOriginal(added, key => {
    retainAnalysisOriginalCubeAlias(originalKey, key);
  });
  return added;
}
