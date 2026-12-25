import { electronicStateError, electronicStateParameterError, suggestedMultiplicity } from './elements';
import type { Atom, Structure } from './types';

export interface BaseElectronicStateValues { charge: number; multiplicity: number }
export type ElectronicStateEditField = 'charge' | 'multiplicity';
export interface PairedElectronicStateEdit {
  values: BaseElectronicStateValues;
  /** Only the other field was adjusted; the explicitly edited value is kept. */
  paired: boolean;
  /** No replacement was committed. The owner retains the previous configuration
   * and the user's uncommitted text so it can be corrected. */
  error: string | null;
}

/** Submit one explicit field edit. This is not a ground-state inference and is
 * never called for import, geometry edits, source restore or a running snapshot. */
export function pairEditedElectronicState(atoms: readonly Atom[], previous: BaseElectronicStateValues,
  field: ElectronicStateEditField, value: number): PairedElectronicStateEdit {
  const edited = { ...previous, [field]: value };
  const parameterError = field === 'charge'
    ? electronicStateParameterError(value, 1) : electronicStateParameterError(0, value);
  if (parameterError) return { values: previous, paired: false, error: parameterError };
  // Without a structure there is no electron count from which to pair. Keep the
  // user's explicit parameters; the owning workflow still requires its source.
  if (!atoms.length) { const error=electronicStateParameterError(edited.charge,edited.multiplicity);return {values:error?previous:edited,paired:false,error}; }
  try {
    if (!electronicStateError([...atoms], edited.charge, edited.multiplicity)) return { values: edited, paired: false, error: null };
    const candidates = field === 'charge'
      ? [{ charge: value, multiplicity: suggestedMultiplicity([...atoms], value) }]
      : [0, 1].map(charge => ({ charge, multiplicity: value }));
    const accepted = candidates.find(values => !electronicStateError([...atoms], values.charge, values.multiplicity));
    if (accepted) return { values: accepted, paired: true, error: null };
    return { values: previous, paired: false, error: '当前结构无法按这次手改值配对电荷与多重度；原设置已保留，请调整输入。' };
  } catch (cause) {
    return { values: previous, paired: false, error: cause instanceof Error ? cause.message : '当前结构元素无效，原电子态设置已保留。' };
  }
}
type BaseStructure = Pick<Structure, 'atoms' | 'charge' | 'multiplicity'>;

export function initializeModelElectronicState(structure: BaseStructure) {
  if (!structure.atoms.length) {
    return { charge: structure.charge, multiplicity: structure.multiplicity, inferred: false };
  }
  const { charge, multiplicity } = initialBaseElectronicState(structure);
  return { charge, multiplicity, inferred: charge !== structure.charge || multiplicity !== structure.multiplicity };
}

/** Missing metadata gets a parity suggestion, never a claim about the ground state.
 * Explicit source values stay visible even when they require correction. */
export function initialBaseElectronicState(structure: BaseStructure | null): BaseElectronicStateValues {
  const charge = structure?.charge ?? 0;
  const multiplicity = structure?.multiplicity ?? (Number.isInteger(charge)
    ? suggestedMultiplicity(structure?.atoms ?? [], charge) : Number.NaN);
  return { charge, multiplicity };
}

export function isCurrentElectronicStateSuggestion(structure: Pick<Structure, 'charge' | 'multiplicity' | 'electronicStateSuggestion'>): boolean {
  const suggestion = structure.electronicStateSuggestion;
  return suggestion?.kind === 'missing-source-state'
    && suggestion.charge === structure.charge && suggestion.multiplicity === structure.multiplicity;
}

export function clearStaleElectronicStateSuggestion(structure: Structure): void {
  if (structure.electronicStateSuggestion && !isCurrentElectronicStateSuggestion(structure)) structure.electronicStateSuggestion = null;
}

/** Initialize working fields for geometry imports. Trajectory frames and
 * Gaussian source metadata continue to carry the printed state. */
export function editableImportedStructureElectronicState(structure: Structure): Structure {
  const { charge, multiplicity, inferred } = initializeModelElectronicState(structure);
  if (!inferred || charge === null || multiplicity === null) return structure;
  return { ...structure, charge, multiplicity, electronicStateSuggestion: { kind: 'missing-source-state', charge, multiplicity }, notes: [
    ...structure.notes,
    `来源电子态：总电荷 ${structure.charge ?? '未知'}，自旋多重度 ${structure.multiplicity ?? '未知'}；导入建模初值：${charge}，${multiplicity}，运行前请核对。`,
  ] };
}

/** Older project files may have stored only the original import receipt. Read
 * it during restoration and normalize it into the working model's typed state. */
export function restoreEditableElectronicState(structure: Structure): Structure {
  const initialized = editableImportedStructureElectronicState(structure);
  if (initialized !== structure || structure.electronicStateSuggestion !== undefined
    || structure.charge == null || structure.multiplicity == null) return initialized;
  const receipt = /^来源电子态：总电荷 (未知|-?\d+)，自旋多重度 (未知|\d+)；导入建模初值：(-?\d+)，([1-9]\d*)，运行前请核对。$/;
  const previous = structure.notes.some(note => {
    const match = receipt.exec(note);
    return match && (match[1] === '未知' || match[2] === '未知')
      && Number(match[3]) === structure.charge && Number(match[4]) === structure.multiplicity;
  });
  return previous
    ? { ...structure, electronicStateSuggestion: { kind: 'missing-source-state', charge: structure.charge, multiplicity: structure.multiplicity } }
    : structure;
}

/** UI navigation uses the existing input capability, including Ne >= 1. */
export function baseElectronicStateError(structure: BaseStructure | null, values: BaseElectronicStateValues): string | null {
  if (!structure?.atoms.length) return '请先提供结构。';
  try { return electronicStateError(structure.atoms, values.charge, values.multiplicity); }
  catch (cause) { return cause instanceof Error ? cause.message : '结构元素无效。'; }
}

export function baseElectronicStateParameterError(structure:BaseStructure|null,values:BaseElectronicStateValues):string|null {
  if(!structure?.atoms.length)return '请先提供结构。';
  return electronicStateParameterError(values.charge,values.multiplicity);
}

/** A compatible edit retains acceptance of the shared base state only.
 * Task-reference and source/Hessian confirmations are owned by their own bridges. */
export function retainBaseElectronicStateConfirmation(accepted: boolean, structure: BaseStructure | null, values: BaseElectronicStateValues): boolean {
  return accepted && baseElectronicStateParameterError(structure, values) === null;
}
