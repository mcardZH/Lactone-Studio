import { validateSurfaceFieldPair } from '../results/surface-field';
import type { SurfaceContext, SurfaceFieldPair, SurfaceFunction, SurfaceScalarField } from '../results/surface-contracts';
import { getAnalysisProjectGeneration, loadAnalysisProjectSnapshot } from './analysis-state';
import { borrowProjectCubeField, forgetProjectCubeFieldReferenceOwners, setProjectCubeFieldReferences, type ProjectCubeFieldEntry, type ProjectCubeFieldLease } from './cube-field-registry';

export interface SurfaceMaterialIdentity {
  materialId: string;
  fieldId: string;
  sourceId: string;
  sourceRevision: string;
  name: string;
  function: SurfaceScalarField['function'];
  valueUnit: string | null;
}
export interface SurfaceMaterialSelection { shape: SurfaceMaterialIdentity; mapping: SurfaceMaterialIdentity }
export interface SurfaceMaterialIds { shape: string; mapping: string }

export function surfaceMaterialSelectionKey(analysisId: string, context: SurfaceContext, fn: SurfaceFunction): string {
  const {documentId,documentRevision,sourceId,sourceRevision,jobIndex,sourceFrameIndex,generation}=context;
  return 'surface-materials:'+JSON.stringify([documentId,analysisId,sourceId,sourceRevision,jobIndex,sourceFrameIndex,generation,documentRevision,fn]);
}

export function forgetSurfaceMaterialSelectionsForDocument(documentId:string):Promise<void> {
  const prefix='surface-materials:['+JSON.stringify(documentId)+',';
  return forgetProjectCubeFieldReferenceOwners(owner=>owner.startsWith(prefix));
}

export function sameSurfaceMaterialSource(source: SurfaceContext, context: SurfaceContext): boolean {
  return (['sourceId','sourceRevision','jobIndex','sourceFrameIndex'] as const).every(key=>source[key]===context[key]);
}

export function surfaceMaterialEligible(entry: ProjectCubeFieldEntry, context: SurfaceContext, fn: 'electron-density'|SurfaceFunction) {
  return sameSurfaceMaterialSource(entry.context,context) && entry.function===fn && !!entry.valueUnit
    && (fn==='electron-density' ? entry.validDomainKind==='full-grid' : entry.validDomainKind!=='unknown');
}

function identity(lease: ProjectCubeFieldLease): SurfaceMaterialIdentity {
  const {entry,field}=lease;
  return {materialId:entry.id,fieldId:field.id,sourceId:field.source.id,sourceRevision:field.source.revision,
    name:entry.alias+' · '+entry.name,function:field.function,valueUnit:field.valueUnit};
}

function matches(actual: SurfaceMaterialIdentity, expected: SurfaceMaterialIdentity) {
  return (['materialId','fieldId','sourceId','sourceRevision','function','valueUnit'] as const).every(key=>actual[key]===expected[key]);
}

type GeometryCheck = (field: SurfaceScalarField) => string | null;
export class SurfaceMaterialPairLease {
  readonly selection: SurfaceMaterialSelection;
  readonly shape: SurfaceScalarField;
  readonly mapping: SurfaceScalarField;

  constructor(private readonly shapeLease: ProjectCubeFieldLease, private readonly mappingLease: ProjectCubeFieldLease, context: SurfaceContext, fn: SurfaceFunction, geometry: GeometryCheck) {
    this.selection={shape:identity(shapeLease),mapping:identity(mappingLease)};
    if (!surfaceMaterialEligible(shapeLease.entry,context,'electron-density') || !surfaceMaterialEligible(mappingLease.entry,context,fn)) {
      throw new Error('所选 CUB 需属于当前来源、作业和帧，并具有相应物理量、单位及有效域。');
    }
    this.shape={...shapeLease.field,context};
    this.mapping={...mappingLease.field,context};
    const problem=geometry(this.shape) || geometry(this.mapping);
    if (problem) throw new Error(problem);
  }

  pair(isovalue: number): SurfaceFieldPair {
    const pair={shape:this.shape,mapping:this.mapping,isovalue};
    const verdict=validateSurfaceFieldPair(pair);
    if (!verdict.compatible) throw new Error(verdict.reasons.join('；'));
    return pair;
  }

  release() { this.shapeLease.release();this.mappingLease.release(); }
}

export async function borrowSurfaceMaterialPair(ids: SurfaceMaterialIds, context: SurfaceContext, fn: SurfaceFunction, geometry: GeometryCheck,
  options?: {selecting?:boolean; expected?:SurfaceMaterialSelection}): Promise<SurfaceMaterialPairLease> {
  const generation=getAnalysisProjectGeneration();
  let shape:ProjectCubeFieldLease|undefined,mapping:ProjectCubeFieldLease|undefined;
  try {
    shape=await borrowProjectCubeField(ids.shape,{onlyInBook:options?.selecting});
    if (generation!==getAnalysisProjectGeneration()) throw new Error('CUB 所属项目已切换。');
    mapping=await borrowProjectCubeField(ids.mapping,{onlyInBook:options?.selecting});
    if (generation!==getAnalysisProjectGeneration()) throw new Error('CUB 所属项目已切换。');
    const result=new SurfaceMaterialPairLease(shape,mapping,context,fn,geometry);
    const expected=options?.expected;
    if (expected && !(matches(result.selection.shape,expected.shape) && matches(result.selection.mapping,expected.mapping)))
      throw new Error('项目 CUB 所选物理量或来源已改变，请重新确认。');
    return result;
  } catch(error){shape?.release();mapping?.release();throw error;}
}

export function loadSurfaceMaterialSelection(key:string) {
  return loadAnalysisProjectSnapshot<SurfaceMaterialSelection>(key);
}

/** Commit the small reference and its CUB retention in one project operation. */
export async function saveSurfaceMaterialSelection(key:string,selection:SurfaceMaterialSelection|undefined,assertCurrent:()=>void) {
  const ids=selection?[selection.shape.materialId,selection.mapping.materialId]:[];
  await setProjectCubeFieldReferences(key,ids,()=>{
    assertCurrent();
    return selection?[[key,selection]]:[];
  },selection?[]:[key]);
}
