import type { GaussianSettings, Structure } from '../../core/types';
import type { OrcaSettings } from '../../core/orca/types';
import {electronicInventorySignature, sameElectronicInventory} from '../../core/modeling/electronic-state-policy';
import {baseElectronicStateError} from '../../core/base-electronic-state';

export interface ElectronicStateContext {
  structure: Structure | null; charge:number; multiplicity:number; electronicStateConfirmed:boolean;
  settings?: GaussianSettings | OrcaSettings;
}
export const electronicInventory=electronicInventorySignature;

/** An excited-state task has the same save gate as every other task. */
export function requiresElectronicStateConfirmation(structure:Structure,request?:ElectronicStateContext):boolean {
  if (!request?.electronicStateConfirmed || !request.structure || !sameElectronicInventory(structure, request.structure) || baseElectronicStateError(structure, request)) return true;
  return structure.charge!=null && structure.charge!==request.charge || structure.multiplicity!=null && structure.multiplicity!==request.multiplicity;
}
