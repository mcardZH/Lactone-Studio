import { ELEMENTS } from '../../core/elements';
import type { Structure, Vector3 } from '../../core/types';
import type { ModelDocument } from '../../modeling/contracts';
import { applyFrameBondOverride, frameBondIdentityKey, type FrameBondIdentity } from '../../core/modeling/frame-bond-overrides';
import type { ProjectCubeDisplayBonds, ProjectCubeFieldEntry } from '../../projects/cube-field-registry';
import { convertGridPosition, type CubeGridRegistration } from '../../results/grid-processing/grid-geometry';
import type { SurfaceScalarField } from '../../results/surface-contracts';
import { scientificFrameForModel } from '../modeling/scientific-frame-source';
import { assertSurfaceCubeSourceGeometry } from '../results/surface-desktop-bridge';
import { gridViewportAtomKey, type GridViewportMaterialStructure } from './grid-view';

export function gridMaterialBondIdentity(material: GridViewportMaterialStructure): FrameBondIdentity {
  return { sourceId:material.materialId, resultId:material.sourceRevision, jobIndex:0,
    stageId:'grid-material', frameId:String(material.frameIndex ?? 'source') };
}

export function gridMaterialBondDocument(owner: ModelDocument, material: GridViewportMaterialStructure): ModelDocument {
  const source = material.sourceStructure ?? material.structure;
  const structure = {...source, atoms:source.atoms.map((atom,index) => ({...atom,id:gridViewportAtomKey(material,atom,index)}))};
  const assignments = {layers:[],basis:[],fragments:[],frozenAtomIds:[]};
  return {id:owner.id,revision:owner.revision,canUndo:false,canRedo:false,selection:{atomIds:[],bonds:[],auxiliaryIds:[]},
    draft:{...owner.draft,structure,baseStructure:structure,baseAtomIds:structure.atoms.map(atom=>atom.id),
      assignments,baseAssignments:assignments,selectedIds:[],createdFrom:{},past:[],future:[]},
    auxiliaryRelations:[],deletedBonds:[],attachmentPorts:[]};
}

export function gridMaterialDisplayBonds(owner: ModelDocument, material: GridViewportMaterialStructure): GridViewportMaterialStructure {
  const identity = gridMaterialBondIdentity(material);
  if (!owner.frameBondOverrides?.[frameBondIdentityKey(identity)]?.graph) return material;
  const raw = gridMaterialBondDocument(owner,material);
  const edited = applyFrameBondOverride(owner,raw,identity);
  if (edited === raw) return material;
  return {...material,sourceStructure:material.sourceStructure ?? material.structure,structure:{...material.structure,
    bonds:edited.draft.structure.bonds,bondPerceptionIssues:edited.draft.structure.bondPerceptionIssues}};
}

/** Borrow a graph only when generation retained the admitted, ordered source
 * geometry and the published cube header confirms the same atomic centres. */
export function cubeSourceDisplayBonds(field:SurfaceScalarField, structure:Structure | undefined, roundingAngstrom = 0): ProjectCubeDisplayBonds | undefined {
  if (!structure || structure.bonds === undefined && !structure.cell) return undefined;
  try { assertSurfaceCubeSourceGeometry(field,structure,roundingAngstrom); }
  catch { return undefined; }
  return {
    bonds:structure.bonds,
    bondSource:structure.bondSource,
    cell:structure.cell,
  };
}

export function gridFieldLegacyBondSourceIds(entry:ProjectCubeFieldEntry|undefined):string[] {
  if (entry?.source.kind !== 'generated-cube' || entry.displayBonds) return [];
  const parameters=entry.provenance?.parameters;
  return [parameters?.inputMaterialId,parameters?.sourceMaterialId].filter((id): id is string=>typeof id==='string');
}

export function gridFieldLegacyBondSource(entry:ProjectCubeFieldEntry|undefined, geometry:ReadonlyMap<string,Structure>):Structure | undefined {
  for (const id of gridFieldLegacyBondSourceIds(entry)) {
    const structure=geometry.get(id);
    if (structure?.bonds !== undefined) return structure;
  }
  return undefined;
}

const materialStructureCache=new WeakMap<SurfaceScalarField,{structure:Structure;legacySource?:Structure}>();

export function cubeDisplayStructure(field:SurfaceScalarField | undefined, entry:ProjectCubeFieldEntry | undefined,
  rawField = field, registration?:CubeGridRegistration, legacySource?:Structure):Structure | undefined {
  if (!field?.atoms.length || !entry) return undefined;
  const cached=materialStructureCache.get(field);
  if (cached?.structure.id===entry.id && cached.legacySource===legacySource) {
    return cached.structure.name===entry.name ? cached.structure : {...cached.structure,name:entry.name};
  }
  const atoms=field.atoms.flatMap(atom=>{
    const element=ELEMENTS[atom.atomicNumber-1];
    if (!element) return [];
    const [x,y,z]=convertGridPosition(atom.position,field.grid.coordinateUnit,'angstrom');
    return [{id:entry.id+':'+atom.sourceIndex,sourceIndex:atom.sourceIndex,element,x,y,z}];
  });
  if (!atoms.length) return undefined;
  const display=entry.displayBonds ?? (rawField && cubeSourceDisplayBonds(rawField,legacySource));
  const rotation=registration?.transform.rotation;
  const translation=registration?.transform.translationAngstrom;
  const rotate=(v:Vector3):Vector3=>rotation ? rotation.map(row=>row[0]*v[0]+row[1]*v[1]+row[2]*v[2]) as Vector3 : v;
  const origin=display?.cell && rotate(display.cell.origin ?? [0,0,0]);
  const cell=display?.cell && (translation && origin ? {...display.cell,
    vectors:display.cell.vectors.map(rotate) as typeof display.cell.vectors,
    origin:origin.map((x,i)=>x+translation[i]) as Vector3,
  } : display.cell);
  const structure=scientificFrameForModel({id:entry.id,name:entry.name,format:'cube',atoms,charge:null,multiplicity:null,notes:[],dimension:3,
    ...(display?.bonds===undefined ? {} : {bonds:display.bonds,bondSource:display.bondSource}), ...(cell ? {cell} : {}),
  });
  materialStructureCache.set(field,{structure,legacySource});
  return structure;
}
