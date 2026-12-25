import type { PeriodicCell, Structure } from '../types';
import { restoreEditableElectronicState } from '../base-electronic-state';
import { clearBondEvidence } from '../bond-semantics';
import { cellInverse, cross3 } from '../periodic';
import type { FragmentSnapshot, ModelDocument, ModelProjectReplayState, ModelStoreProjectState } from './contracts';

const finiteVector = (value: unknown) => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const rows = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const hasLegacyAxes = (structure: Structure) => structure.cell?.pbcProvenance?.kind === 'format-defined'
  && structure.cell.pbcProvenance.evidence === 'Ester Studio三维周期工作表示；原来源晶胞、坐标与PBC独立保存在periodicWorkingSource。';

type ImageMetadata = Pick<FragmentSnapshot, 'deletedBonds' | 'internalCoordinates' | 'sharedConstraints' | 'coordinateObjects'>;
export function periodicImageReferences(metadata?: ImageMetadata): readonly unknown[] {
  return metadata ? [
    ...metadata.deletedBonds, ...metadata.internalCoordinates ?? [],
    ...metadata.sharedConstraints?.coordinates ?? [], ...metadata.coordinateObjects ?? [],
  ] : [];
}

function imageOutsideAxes(image: unknown, pbc: PeriodicCell['pbc']): boolean {
  return Array.isArray(image) && image.some((step, axis) => typeof step === 'number' && step !== 0 && !pbc[axis]);
}

/** Adapt editable work models only. Raw file readers and result objects retain
 * their original scientific periodicity and all source calculation conditions. */
export function periodicWorkingStructure(source: Structure, { preserveInvalidCell = false, imageReferences = [] }:
  { preserveInvalidCell?: boolean; imageReferences?: readonly unknown[] } = {}): Structure {
  const cell = source.cell;
  if (!cell || source.periodicSource) return source;
  try {
    if (!Array.isArray(cell.pbc) || cell.pbc.length !== 3 || !cell.pbc.every(axis => typeof axis === 'boolean')) {
      throw new Error('晶胞周期轴声明无效。');
    }
    // An explicit F F F represents a finite structure with a stored box.
    if (!cell.pbc.some(Boolean)) return source;
    if (!Array.isArray(cell.vectors) || cell.vectors.length !== 3 || !cell.vectors.every(finiteVector)
      || cell.origin !== undefined && !finiteVector(cell.origin)) {
      throw new Error('晶胞无效，周期工作态需要完整有限的三维晶胞。');
    }
    cellInverse(cell);
  } catch (error) {
    if (preserveInvalidCell) return source;
    throw error;
  }
  const original = source.periodicWorkingSource?.cell;
  if (!original || !Array.isArray(original.vectors) || original.vectors.length !== 3 || !original.vectors.every(finiteVector)
    || !Array.isArray(original.pbc) || original.pbc.length !== 3 || !original.pbc.every(axis => typeof axis === 'boolean')
    || !cell.pbc.every(Boolean) || !hasLegacyAxes(source)) return source;

  // Old projects recorded a full XYZ working mask separately from the source.
  // Preserve the edited geometry. Only recover the mask if its original axes
  // can be assigned, for example after changing cell lengths.
  const matchedBasis = cell.vectors.every((axis, index) => {
    const previous = original.vectors[index];
    return Math.hypot(...cross3(axis, previous)) <= 1e-10 * Math.hypot(...axis) * Math.hypot(...previous);
  });
  const retainedCrossing = source.bonds?.some(bond => imageOutsideAxes(bond.image, original.pbc)
    && bond.perception !== 'periodic-distance' && bond.perception !== 'empirical-organic')
    || imageReferences.some(row => record(row) && (imageOutsideAxes(row.image, original.pbc)
      || rows(row.images).some(image => imageOutsideAxes(image, original.pbc))));
  const recover = matchedBasis && !retainedCrossing;
  const pbc = recover ? [...original.pbc] as typeof cell.pbc : cell.pbc;
  const pbcProvenance = recover ? original.pbcProvenance : {
    kind: 'unconfirmed' as const, evidence: retainedCrossing
      ? '旧项目有跨原来源非周期轴的显式连接或内坐标。请核对这些定义并确认当前周期方向。'
      : '旧项目的工作晶胞与原来源的晶轴不同，请确认当前周期方向。',
  };
  const compatibleImage = (image?: number[]) => !imageOutsideAxes(image, pbc);
  const restored: Structure = { ...source, cell: { ...cell, pbc, pbcProvenance },
    bonds: source.bonds?.filter(bond => compatibleImage(bond.image)).map(bond => ({ ...bond })),
    bondPerceptionIssues: source.bondPerceptionIssues?.filter(issue => compatibleImage(issue.image)),
  };
  if (pbcProvenance === undefined) delete restored.cell!.pbcProvenance;
  if (restored.bonds === undefined) delete restored.bonds;
  if (restored.bondPerceptionIssues === undefined) delete restored.bondPerceptionIssues;
  clearBondEvidence(restored);
  return restored;
}

/** Normalize editable snapshots in a private, validated project clone. The
 * Store retains ownership of its saved-content key and history transactions. */
export function normalizeRestoredPeriodicProjectState(state: ModelStoreProjectState, initializeElectronicState = true): void {
  const normalize = (source: Structure, imageReferences?: readonly unknown[]) =>
    periodicWorkingStructure(source, { preserveInvalidCell: true, imageReferences });
  const normalizeDocument = (document: ModelDocument, contextReferences: readonly unknown[]) => {
    const references = [...periodicImageReferences(document), ...contextReferences];
    document.draft.structure = normalize(document.draft.structure, references);
    document.draft.baseStructure = normalize(document.draft.baseStructure, references);
    if (document.cellCheckpoint) {
      document.cellCheckpoint.structure = normalize(document.cellCheckpoint.structure, periodicImageReferences(document.cellCheckpoint));
    }
    if (!initializeElectronicState || document.analysisBindingId) return;
    const working = restoreEditableElectronicState(document.draft.structure);
    if (working.charge !== document.draft.structure.charge || working.multiplicity !== document.draft.structure.multiplicity) {
      document.electronicStateConfirmed = false;
    }
    document.draft.structure = working;
    document.draft.baseStructure = restoreEditableElectronicState(document.draft.baseStructure);
    if (document.cellCheckpoint) document.cellCheckpoint.structure = restoreEditableElectronicState(document.cellCheckpoint.structure);
  };
  const contextReferences = (contexts: ModelStoreProjectState['contexts']) => Object.values(contexts).flatMap(context => context.coordinates);
  const normalizeReplay = (entry: ModelProjectReplayState) => {
    if (entry.kind === 'structure') normalizeDocument(entry.document, contextReferences(entry.contexts));
  };

  const references = contextReferences(state.contexts);
  normalizeDocument(state.document, references);
  if (hasLegacyAxes(state.baseline.structure)) {
    const key = keyParts(state.baseline.content);
    const baselineReferences = keyImageReferences(typeof key?.[0] === 'string' ? keyParts(key[0]) : key);
    state.baseline.structure = normalize(state.baseline.structure, [...baselineReferences, ...references]);
    if (references.length) {
      state.baseline.content = normalizePeriodicModelContentKey(state.baseline.content,
        { initializeElectronicState: initializeElectronicState && !state.document.analysisBindingId, imageReferences: references });
    }
  }
  if (initializeElectronicState && !state.document.analysisBindingId) state.baseline.structure = restoreEditableElectronicState(state.baseline.structure);
  for (const entry of [...state.past, ...state.future]) {
    if (entry.kind !== 'linked') normalizeReplay(entry);
    else for (const member of entry.token.members) {
      normalizeReplay(member.before);
      normalizeReplay(member.after);
    }
  }
}

const keyStructure = (value: unknown): value is Structure => record(value) && typeof value.id === 'string'
  && typeof value.name === 'string' && typeof value.format === 'string' && Array.isArray(value.atoms) && Array.isArray(value.notes)
  && (value.charge == null || Number.isInteger(value.charge)) && (value.multiplicity == null || Number.isInteger(value.multiplicity))
  && value.atoms.every(atom => record(atom) && typeof atom.element === 'string');
const keyAssignments = (value: unknown) => record(value) && [value.layers, value.basis, value.fragments, value.frozenAtomIds].every(Array.isArray);

function keyParts(text: string): unknown[] | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function keyImageReferences(parts?: unknown[]): unknown[] {
  if (!parts) return [];
  const shared = parts[parts.length === 12 ? 6 : 4];
  return [...rows(parts[3]), ...rows(parts[parts.length === 12 ? 4 : 9]),
    ...rows(parts[parts.length === 12 ? 7 : 5]), ...rows(record(shared) ? shared.coordinates : undefined)];
}

function normalizeInnerPeriodicKey(parts: unknown[] | undefined, original: string, initializeElectronicState: boolean,
  imageReferences: readonly unknown[]): string | undefined {
  if (!parts || !keyStructure(parts[0]) || !keyAssignments(parts[1])) return undefined;
  const modelKey = parts.length === 12 && [2, 3, 4, 5, 7, 8].every(index => Array.isArray(parts[index]))
    && record(parts[6]) && (parts[9] === null || record(parts[9]))
    && typeof parts[10] === 'boolean' && (parts[11] === null || typeof parts[11] === 'string');
  const derivedKey = parts.length === 10 && typeof parts[2] === 'boolean'
    && [3, 5, 6, 7].every(index => parts[index] === null || Array.isArray(parts[index]))
    && (parts[4] === null || record(parts[4])) && Array.isArray(parts[8]) && Array.isArray(parts[9]);
  if (!modelKey && !derivedKey) return undefined;
  const periodicStructure = periodicWorkingStructure(parts[0],
    { preserveInvalidCell: true, imageReferences: [...keyImageReferences(parts), ...imageReferences] });
  let structure = periodicStructure;
  if (initializeElectronicState && (!modelKey || parts[11] === null)) {
    structure = restoreEditableElectronicState(periodicStructure);
    if (structure.charge !== periodicStructure.charge || structure.multiplicity !== periodicStructure.multiplicity) parts[modelKey ? 10 : 2] = false;
  }
  if (structure === parts[0]) return original;
  parts[0] = structure;
  return JSON.stringify(parts);
}

/** Adapt only persisted equality keys. Source-trajectory keys can retain the
 * observed unknown state by leaving electronic-state initialization disabled. */
export function normalizePeriodicModelContentKey(content: string, { initializeElectronicState = false, imageReferences = [] }:
  { initializeElectronicState?: boolean; imageReferences?: readonly unknown[] } = {}): string {
  const parts = keyParts(content);
  if (!parts || parts.length < 2 || parts.length > 3 || typeof parts[0] !== 'string') {
    return normalizeInnerPeriodicKey(parts, content, initializeElectronicState, imageReferences) ?? content;
  }

  const [inner, checkpoint, ...frameOverrides] = parts;
  const normalizedInner = normalizeInnerPeriodicKey(keyParts(inner), inner, initializeElectronicState, imageReferences);
  if (normalizedInner === undefined) return content;
  if (checkpoint === null) return normalizedInner === inner ? content : JSON.stringify([normalizedInner, null, ...frameOverrides]);
  if (!record(checkpoint) || !keyStructure(checkpoint.structure) || !keyAssignments(checkpoint.assignments)
    || !Array.isArray(checkpoint.auxiliaryRelations) || !Array.isArray(checkpoint.deletedBonds)) return content;
  const periodicStructure = periodicWorkingStructure(checkpoint.structure, { preserveInvalidCell: true, imageReferences: [
    ...rows(checkpoint.deletedBonds), ...rows(checkpoint.internalCoordinates), ...rows(checkpoint.coordinateObjects),
    ...rows(record(checkpoint.sharedConstraints) ? checkpoint.sharedConstraints.coordinates : undefined),
  ] });
  const structure = initializeElectronicState ? restoreEditableElectronicState(periodicStructure) : periodicStructure;
  return normalizedInner === inner && structure === checkpoint.structure
    ? content : JSON.stringify([normalizedInner, { ...checkpoint, structure }, ...frameOverrides]);
}
