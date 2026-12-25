import { deepJsonEqual } from '../../core/deep-equal';
import { baseElectronicStateError, type BaseElectronicStateValues } from '../../core/base-electronic-state';
import { sameAdvancedFrame, type AdvancedFrameRef, type AdvancedFrameSource } from './frame-source';
import { coordinatesFingerprint, graphFingerprint } from '../../core/modeling/graph';
import { electronicInventorySignature, sameElectronicInventory } from '../../core/modeling/electronic-state-policy';

type ElectronicSource = Pick<AdvancedFrameSource, 'ref' | 'structure' | 'electronicStateConfirmed'>;

function inputOrigin(ref: Readonly<AdvancedFrameRef>) {
  return [ref.documentId, ref.sourceId ?? null, ref.sourceRevision ?? null, ref.frameId ?? null, ref.sourceFrameIndex ?? null];
}

/** Calculation drafts and write guards retain their exact input snapshot. */
export function advancedElectronicDraftIdentity(source: ElectronicSource): string {
  return JSON.stringify(['electronic-input/v2', inputOrigin(source.ref), coordinatesFingerprint(source.structure),
    graphFingerprint(source.structure), source.structure.atoms.map(atom => atom.id)]);
}

function sourceLineage(ref: Readonly<AdvancedFrameRef>) {
  return {
    documentId: ref.documentId,
    documentEpoch: ref.documentEpoch,
    taskId: ref.taskId,
    sourceId: ref.sourceId,
    sourceRevision: ref.sourceRevision,
    outputJob: ref.outputJob,
    outputCollectionId: ref.sourceId && !ref.outputJob && !ref.taskId && !ref.pesOrigin?.groupId ? ref.collectionId : undefined,
    pesGroupId: ref.pesOrigin?.groupId,
  };
}

type SourceLineage = ReturnType<typeof sourceLineage>;

function sameLineage(a: SourceLineage, b: SourceLineage): boolean {
  if (a.taskId && b.taskId && a.taskId !== b.taskId) return false;
  if (a.pesGroupId && b.pesGroupId && a.pesGroupId !== b.pesGroupId) return false;
  if (!deepJsonEqual(a.outputJob, b.outputJob) || a.outputCollectionId !== b.outputCollectionId) return false;
  if (a.sourceId !== b.sourceId || a.sourceRevision !== b.sourceRevision) return false;
  return Boolean((a.documentId && a.documentId === b.documentId && a.documentEpoch && a.documentEpoch === b.documentEpoch)
    || (a.taskId && a.taskId === b.taskId)
    || (a.pesGroupId && a.pesGroupId === b.pesGroupId));
}

/** Geometry, frame and run identities do not change the electronic inventory. */
export function advancedElectronicInputIdentity(source: ElectronicSource | null | undefined): string {
  if (!source) return '';
  return JSON.stringify(['electronic-input/v4', sourceLineage(source.ref), electronicInventorySignature(source.structure)]);
}

export function advancedElectronicSourceConfirmationKey(source: ElectronicSource | null | undefined,
  state: BaseElectronicStateValues): string {
  const key = source && baseElectronicStateError(source.structure, state)
    ? JSON.stringify(['electronic-input/explicit', source.ref, advancedElectronicDraftIdentity(source)])
    : advancedElectronicInputIdentity(source);
  return JSON.stringify([key, state.charge, state.multiplicity]);
}

/** A captured source can attest only its own current, physically valid pair. */
export function advancedElectronicSourceConfirmed(source: ElectronicSource | null | undefined, state: BaseElectronicStateValues): boolean {
  return source?.electronicStateConfirmed === true && source.structure.charge === state.charge
    && source.structure.multiplicity === state.multiplicity && baseElectronicStateError(source.structure, state) === null;
}

/** Geometry-only descendants keep the captured confirmation and scientific pair. */
export function inheritAdvancedElectronicConfirmation(source: ElectronicSource, target: ElectronicSource['structure']): boolean {
  if (source.electronicStateConfirmed !== true || source.structure.charge !== target.charge
    || source.structure.multiplicity !== target.multiplicity) return false;
  return sameElectronicInventory(source.structure, target);
}

/** The saved owner is required for legacy receipts without a document lifetime. */
export function advancedElectronicConfirmationMatches(receipt: string | undefined, source: ElectronicSource | null | undefined,
  state: BaseElectronicStateValues, savedOwner?: ElectronicSource): boolean {
  if (!source) return false;
  if (advancedElectronicSourceConfirmed(source, state)) return true;
  if (!receipt) return false;
  try {
    const previous: unknown = JSON.parse(receipt);
    if (!Array.isArray(previous)) return false;
    if (previous.length === 3 && previous[1] === state.charge && previous[2] === state.multiplicity && typeof previous[0] === 'string') {
      const input: unknown = JSON.parse(previous[0]);
      if (!Array.isArray(input)) return false;
      if (input[0] === 'electronic-input/v4') {
        if (baseElectronicStateError(source.structure, state)) return false;
        return input[1] && typeof input[1] === 'object' && input[2] === electronicInventorySignature(source.structure)
          && sameLineage(input[1], sourceLineage(source.ref));
      }
      if (input[0] === 'electronic-input/explicit') return Boolean(input[1] && typeof input[1] === 'object'
        && sameAdvancedFrame(input[1], source.ref) && input[2] === advancedElectronicDraftIdentity(source));
      if (!savedOwner || !sameAdvancedFrame(savedOwner.ref, source.ref) || !deepJsonEqual(input[1], inputOrigin(source.ref))) return false;
      if (input[0] === 'electronic-input/v3') return input[2] === electronicInventorySignature(source.structure);
      return input[0] === 'electronic-input/v2' && input[2] === coordinatesFingerprint(source.structure)
        && input[3] === graphFingerprint({ ...source.structure, ...state });
    }
    if (previous.length !== 6 || !previous[0] || typeof previous[0] !== 'object'
      || previous[4] !== state.charge || previous[5] !== state.multiplicity) return false;
    const bound = savedOwner?.ref ?? source.ref;
    return previous[0].documentEpoch === bound.documentEpoch && deepJsonEqual(inputOrigin(bound), inputOrigin(source.ref))
      && deepJsonEqual(inputOrigin(previous[0]), inputOrigin(source.ref))
      && previous[1] === coordinatesFingerprint(source.structure)
      && previous[2] === graphFingerprint({ ...source.structure, ...state });
  } catch {
    return false;
  }
}
