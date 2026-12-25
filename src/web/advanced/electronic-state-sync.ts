import type {AdvancedFrameSource} from '../../modeling/advanced/frame-source';
import {sameAdvancedFrame} from '../../modeling/advanced/frame-source';
import type {WorkspaceActivationStamp} from '../../modeling/workspace-contracts';
import {advancedElectronicSourceConfirmationKey} from '../../modeling/advanced/electronic-confirmation';
import type {Structure} from '../../core/types';
import {baseElectronicStateParameterError,pairEditedElectronicState,type ElectronicStateEditField} from '../../core/base-electronic-state';
import * as electronicPolicy from '../../core/modeling/electronic-state-policy';
import {electronicInventorySignature} from '../../core/modeling/electronic-state-policy';
export {advancedElectronicConfirmationMatches} from '../../modeling/advanced/electronic-confirmation';

export interface AdvancedElectronicState {charge:number;multiplicity:number;confirmed?:boolean;documentId?:string;structure?:Structure}

/** Exact electronic inventory comparison (atom membership + elements; never just atoms.length).
 * Seamless runtime bridge to Track B's sameElectronicInventory when present. */
export function sameElectronicInventoryCompat(a:Structure|null|undefined,b:Structure|null|undefined):boolean {
 const fn=(electronicPolicy as {sameElectronicInventory?:(x:Structure|null|undefined,y:Structure|null|undefined)=>boolean}).sameElectronicInventory;
 if(fn)return fn(a,b);
 return Boolean(a&&b&&electronicInventorySignature(a)===electronicInventorySignature(b));
}

/** True ONLY when an explicitly confirmed source structure shares the exact same
 * electronic inventory and valid charge/multiplicity with the target structure.
 * Rejects same-atom-count element swaps (e.g. H2 vs He2), unrelated sources, and bare 0/1. */
export function canInheritConfirmedElectronicState(
 source:{structure:Structure;confirmed:boolean}|null|undefined,
 target:Structure|null|undefined,
):boolean {
 if(!source?.confirmed||!target)return false;
 const q=target.charge,m=target.multiplicity;
 if(!Number.isSafeInteger(q)||!Number.isSafeInteger(m)||(m??0)<1)return false;
 if(source.structure.charge!==q||source.structure.multiplicity!==m)return false;
 if(!sameElectronicInventoryCompat(source.structure,target))return false;
 return baseElectronicStateParameterError(target,{charge:q!,multiplicity:m!})===null;
}
export interface AdvancedElectronicText {charge:string;multiplicity:string}
export function advancedElectronicTextValues(raw:AdvancedElectronicText):AdvancedElectronicState|null{
 if(!/^[+-]?\d+$/.test(raw.charge)||!/^\+?\d+$/.test(raw.multiplicity))return null;
 const values={charge:Number(raw.charge),multiplicity:Number(raw.multiplicity)};
 return validAdvancedElectronicDraft(values)?values:null;
}
/** Submit a single explicit edit to the common pairing policy. Raw typing is
 * separate; failures retain that text and cannot write either owner field. */
export function submitAdvancedElectronicText(structure:Structure,raw:AdvancedElectronicText,field:ElectronicStateEditField,text:string){
 const next={...raw,[field]:text};
 if(!/^[+-]?\d+$/.test(text)||!Number.isSafeInteger(Number(text))||field==='multiplicity'&&Number(text)<1)
  return {raw:next,values:null,error:'电荷必须为整数，自旋多重度必须为正整数。'};
 const previous={charge:/^[+-]?\d+$/.test(next.charge)?Number(next.charge):structure.charge??NaN,
  multiplicity:/^\+?\d+$/.test(next.multiplicity)?Number(next.multiplicity):structure.multiplicity??NaN};
 const result=pairEditedElectronicState(structure.atoms,previous,field,Number(text));
 if(result.error)return{raw:next,values:null,error:result.error};
 return{raw:{charge:field==='charge'?text:String(result.values.charge),multiplicity:field==='multiplicity'?text:String(result.values.multiplicity)},values:result.values,error:null};
}

/** Electronic metadata is editable without changing a frame's scientific identity.
 * In particular, confirming a draft must not invalidate itself when q/M returns
 * through the shared document or the controller's immutable source copy. */
export function advancedElectronicConfirmationKey(source:AdvancedFrameSource|null|undefined,state:AdvancedElectronicState):string {
 return advancedElectronicSourceConfirmationKey(source,state);
}

/** Only the current displayed document can supply shared values. Running jobs
 * continue to show their captured snapshot; historical frame objects stay intact. */
export function advancedElectronicDraftState(source:AdvancedFrameSource|null|undefined,shared:AdvancedElectronicState|undefined,displayed:AdvancedFrameSource|undefined,targetId:string|undefined,busy:boolean):AdvancedElectronicState {
 const current=source&&displayed&&(shared?.documentId??source.ref.documentId)===targetId&&sameAdvancedFrame(source.ref,displayed.ref)&&source.stamp.coordinatesFingerprint===displayed.stamp.coordinatesFingerprint;
 return shared&&current&&!busy?{charge:shared.charge,multiplicity:shared.multiplicity}:{charge:source?.structure.charge??0,multiplicity:source?.structure.multiplicity??1};
}

/** True when the owning document or trusted frame source already carries an
 * explicit confirmation matching this exact q/M draft (never inferred from bare 0/1). */
export function sharedElectronicConfirmationMatches(
 source:AdvancedFrameSource|null|undefined,
 shared:AdvancedElectronicState|undefined,
 draft:{charge:number;multiplicity:number},
):boolean {
 if(!source||!validAdvancedElectronicDraft(draft))return false;
 if(baseElectronicStateParameterError(source.structure,draft)!==null)return false;
 const sourceConfirmed=(source as {electronicStateConfirmed?:boolean}).electronicStateConfirmed===true;
 const sameOwner=!shared?.documentId||shared.documentId===source.ref.documentId;
 const sameInventory=!shared?.structure||sameElectronicInventoryCompat(shared.structure,source.structure);
 const sharedConfirmed=sameOwner&&sameInventory&&shared?.confirmed===true&&shared.charge===draft.charge&&shared.multiplicity===draft.multiplicity;
 return Boolean((sharedConfirmed||sourceConfirmed)&&source.structure.charge===draft.charge&&source.structure.multiplicity===draft.multiplicity);
}

/** An incomplete numeric edit stays local until it can be stored losslessly. */
export function validAdvancedElectronicDraft(state:AdvancedElectronicState):boolean {
 return Number.isSafeInteger(state.charge)&&Number.isSafeInteger(state.multiplicity)&&state.multiplicity>=1;
}

/** A rendered editor can publish only to the document/view it actually showed. */
export function advancedElectronicOwnerCurrent(expected:WorkspaceActivationStamp,current:WorkspaceActivationStamp,source:AdvancedFrameSource,displayed:AdvancedFrameSource|undefined):boolean {
 return expected.documentId===current.documentId&&expected.documentEpoch===current.documentEpoch&&expected.revision===current.revision
  &&expected.viewId===current.viewId&&expected.activationEpoch===current.activationEpoch
  &&!!displayed&&sameAdvancedFrame(source.ref,displayed.ref)&&source.stamp.coordinatesFingerprint===displayed.stamp.coordinatesFingerprint;
}
