import {useMemo,useSyncExternalStore} from 'react';
import type {ModelStore} from '../modeling/contracts';
import {ProjectUiStore,useProjectUiScope} from '../projects/ui-state';
import {commitModelElectronicDraft,editModelElectronicDraft,flushModelElectronicDraft,modelElectronicDraftKey,modelElectronicDraftValues,readModelElectronicDraft,replaceModelElectronicDraft} from '../modeling/application/model-electronic-draft';
import type {ElectronicStateEditField} from '../core/base-electronic-state';
import {suggestedMultiplicity} from '../core/elements';
import type {Atom} from '../core/types';
const fallbacks=new WeakMap<ModelStore,ProjectUiStore>();
export function useModelElectronicDraft(store:ModelStore,initial?:{charge:number;multiplicity:number},atoms?:readonly Atom[]){
  const context=useProjectUiScope();
  const ui=useMemo(()=>{if(context)return context.store;let value=fallbacks.get(store);if(!value){value=new ProjectUiStore();fallbacks.set(store,value);}return value;},[context?.store,store]);
  const version=useSyncExternalStore(ui.subscribe,ui.getVersion,ui.getVersion);
  const document=useSyncExternalStore(store.subscribe,store.getSnapshot,store.getSnapshot);
  const draft=useMemo(()=>{
    const raw=readModelElectronicDraft(store,ui);
    const scopeAtoms=atoms??document.draft.structure.atoms;
    if(!raw.deferred&&(raw.chargeText===''||raw.multiplicityText==='')&&scopeAtoms.length>0){
      try{
        const resolvedCharge=raw.baseCharge??(initial&&Number.isSafeInteger(initial.charge)?initial.charge:0);
        const resolvedMultiplicity=raw.baseMultiplicity??(initial&&Number.isSafeInteger(initial.multiplicity)&&initial.multiplicity>=1?initial.multiplicity:suggestedMultiplicity([...scopeAtoms],resolvedCharge));
        return {...raw,chargeText:raw.chargeText===''?String(resolvedCharge):raw.chargeText,multiplicityText:raw.multiplicityText===''?String(resolvedMultiplicity):raw.multiplicityText};
      }catch{/* Unknown element symbols fall back to raw draft text. */}
    }
    return raw;
  },[atoms,document,initial?.charge,initial?.multiplicity,store,ui,version]);
  const generation=context?.generation??ui.getGeneration();
  return {draft,present:ui.has(modelElectronicDraftKey(document.id)),read:()=>readModelElectronicDraft(store,ui),has:()=>ui.has(modelElectronicDraftKey(store.getSnapshot().id)),values:modelElectronicDraftValues(draft),change:(field:'charge'|'multiplicity',text:string)=>{if(generation===ui.getGeneration())editModelElectronicDraft(store,ui,field,text,initial);},
    replace:(values:{charge:number;multiplicity:number},confirmed=false)=>{if(generation===ui.getGeneration())replaceModelElectronicDraft(store,ui,values,confirmed);},
    commit:(field?:ElectronicStateEditField,text?:string)=>generation===ui.getGeneration()?commitModelElectronicDraft(store,ui,field,text,atoms):null,
    flush:(confirmed=false)=>generation===ui.getGeneration()&&flushModelElectronicDraft(store,ui,confirmed)};
}
