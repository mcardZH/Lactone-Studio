import {electronCount,electronicStateError,suggestedMultiplicity} from '../elements';
import { clearStaleElectronicStateSuggestion } from '../base-electronic-state';
import type {Atom,Structure} from '../types';

/** Membership and elements determine electron inventory; numbering, formal
 * charges, coordinates and display bonds do not change the chosen total q. */
export function electronicInventorySignature(structure:Pick<Structure,'atoms'>|null):string {
  return JSON.stringify(structure?.atoms.map(atom=>[atom.id??null,atom.element]).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)))??null);
}

/** Atom order can change at frame/export boundaries. Reuse the canonical signature
 * only when the common, same-index comparison cannot establish equality. */
export function sameElectronicInventory(left: Pick<Structure,'atoms'>, right: Pick<Structure,'atoms'>): boolean {
  if (left.atoms === right.atoms) return true;
  if (left.atoms.length !== right.atoms.length) return false;
  if (left.atoms.every((atom,index) => atom.id === right.atoms[index].id && atom.element === right.atoms[index].element)) return true;
  return electronicInventorySignature(left) === electronicInventorySignature(right);
}

type Pair={charge:number|null;multiplicity:number|null};
export function reconcileElectronicStateAfterInventoryEdit<T extends Pair>(atoms:readonly Atom[],previous:T):T&{reset:boolean;warning:string|null}{
  const retained={...previous,reset:false,warning:null as string|null};
  if(!atoms.length)return retained;
  let charge = previous.charge ?? 0;
  if (!Number.isSafeInteger(charge)) return {...retained,warning:'总电荷必须是整数，请核对电子态。'};
  try{
    const inventory = [...atoms];
    let warning = null;
    if (charge !== 0 && electronCount(inventory, charge) < 1) {
      warning = `原总电荷 ${charge} 使编辑后的结构不足一个电子，已将总电荷调整为 0，请重新核对。`;
      charge = 0;
    }
    const multiplicity = previous.multiplicity != null && !electronicStateError(inventory, charge, previous.multiplicity)
      ? previous.multiplicity : suggestedMultiplicity(inventory, charge);
    return {...retained,charge,multiplicity,reset:charge!==previous.charge||multiplicity!==previous.multiplicity,warning};
  }catch(cause){return {...retained,warning:cause instanceof Error?cause.message:'无法确定电子数，请核对结构和电子态。'};}
}

export const electronicStateWarningPrefix = '电子态调整：';

/** Reconcile an editable working model and attach the transaction's warning. */
export function applyElectronicStateAfterInventoryEdit(next: Structure, previous: Pair): void {
  const {charge, multiplicity, warning} = reconcileElectronicStateAfterInventoryEdit(next.atoms, {
    charge: previous.charge, multiplicity: previous.multiplicity,
  });
  next.charge = charge;
  next.multiplicity = multiplicity;
  clearStaleElectronicStateSuggestion(next);
  if (warning) {
    const note = electronicStateWarningPrefix + warning;
    if (!next.notes.includes(note)) next.notes.push(note);
  }
}
