import {
  baseElectronicStateError, editableImportedStructureElectronicState, initialBaseElectronicState, pairEditedElectronicState, type ElectronicStateEditField,
} from '../../core/base-electronic-state';
import type { Structure } from '../../core/types';
import type { ProjectCubeMaterialEntry } from '../../projects/cube-material-registry';
import { advancedElectronicTextValues } from '../advanced/electronic-state-sync';
import type { GridGenerationDraft, GridXtbElectronicDraft } from './grid-generation-draft';

export function gridElectronicSourceKey(material: ProjectCubeMaterialEntry): string {
  return JSON.stringify([material.id,material.source.revision,material.source.frameIndex??null]);
}

export function gridElectronicDraft(draft: GridGenerationDraft, material: ProjectCubeMaterialEntry, structure: Structure) {
  const key=gridElectronicSourceKey(material), saved=draft.xtbElectronicStates?.[key];
  const seedStructure=material.provenance?.materialOrigin==='external'
    ? editableImportedStructureElectronicState(structure) : structure;
  const initial=initialBaseElectronicState(seedStructure);
  const writeNumber=(value:number)=>Number.isFinite(value)?String(value):'';
  const seed={charge:writeNumber(initial.charge),multiplicity:writeNumber(initial.multiplicity)};
  const legacy=draft.xtbLegacySource;
  const hasLegacy=legacy?.kind==='material'?legacy.materialId===material.id
    : legacy?.kind==='file'&&legacy.identity.sourceKind==='structure'&&
      (material.original?.sha256===legacy.identity.revision||material.source.revision===legacy.identity.revision)&&
      (material.source.frameIndex??null)===(legacy.identity.frameIndex??null);
  const inherited=material.provenance?.sourceElectronicStateConfirmed===true&&structure.charge!=null&&structure.multiplicity!=null&&
    !baseElectronicStateError(structure,initial);
  const value:GridXtbElectronicDraft=saved??(hasLegacy
    ? {charge:draft.xtbCharge.trim()?draft.xtbCharge:seed.charge,
      multiplicity:draft.xtbMultiplicity.trim()?draft.xtbMultiplicity:seed.multiplicity}
    : {...seed, ...(inherited?{confirmed:initial}:{})});
  const values=advancedElectronicTextValues(value);
  const problem=values?baseElectronicStateError(structure,values):'电荷必须为整数，自旋多重度必须为正整数。';
  const confirmed=!problem&&value.confirmed&&values?.charge===value.confirmed.charge&&values.multiplicity===value.confirmed.multiplicity;
  return {key,value,values,problem,confirmed:Boolean(confirmed),
    suggested:!saved&&!hasLegacy&&(seedStructure!==structure||structure.charge==null||structure.multiplicity==null)};
}

export function editGridElectronicDraft(draft:GridXtbElectronicDraft,field:ElectronicStateEditField,text:string):GridXtbElectronicDraft {
  return text===draft[field]?draft:{...draft,[field]:text,confirmed:undefined,pairCharge:field==='charge'};
}

export function pairGridElectronicCharge(structure:Structure,draft:GridXtbElectronicDraft):GridXtbElectronicDraft {
  if(!draft.pairCharge)return draft;
  const values=advancedElectronicTextValues(draft);
  const paired=values&&pairEditedElectronicState(structure.atoms,values,'charge',values.charge);
  // Preserve incomplete text and keep it visibly invalid until explicitly corrected.
  return {...draft,pairCharge:undefined,...(paired?.paired?{multiplicity:String(paired.values.multiplicity)}:{})};
}
