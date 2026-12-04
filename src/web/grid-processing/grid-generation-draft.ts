import { loadAnalysisProjectSnapshot, updateRetainedAnalysisProjectSnapshots } from '../../projects/analysis-state';
import type { BaseElectronicStateValues } from '../../core/base-electronic-state';
import type { GridGenerationGrid, GridGenerationSource, GridRecipeAttachment } from '../../results/grid-processing/generation-contracts';
import type { SurfaceContext } from '../../results/surface-contracts';

export interface GridFileIdentity {
  name: string;
  revision: string;
  sourceKind: GridGenerationSource['kind'];
  frameIndex?: number;
}

export type GridGenerationDraftSource =
  | {kind: 'material'; materialId: string}
  | {kind: 'file'; identity: GridFileIdentity}
  | {kind: 'wavefunction'; name: string; revision: string; jobIndex: number | null; sourceFrameIndex: number | null}
  | {kind: 'structure'};
export interface GuidedGridRecipeDraft {
  beforeGrid:string; afterGrid:string; outputs:string; workFiles:string; useGrid:boolean; valueUnit:string; fullGrid:boolean; attachmentIds:GridRecipeAttachment[];
}

export interface GridXtbElectronicDraft {
  charge:string;
  multiplicity:string;
  confirmed?:BaseElectronicStateValues;
  pairCharge?:boolean;
}

export interface GridGenerationDraft {
  schema: 1;
  source?: GridGenerationDraftSource;
  selected: string[];
  mode: GridGenerationGrid['mode'];
  reference: string;
  dimensions: string;
  spacing: string;
  orbital: string;
  orbitals: string;
  orbitalOutput:'separate'|'combined';
  route:'native'|'xtb';
  xtbMethod:'gfn2'|'gxtb';
  xtbCharge:string;
  xtbMultiplicity:string;
  xtbLegacySource?:GridGenerationDraftSource;
  xtbElectronicStates?:Record<string,GridXtbElectronicDraft>;
  xtbSolvent:string;
  xtbThreads:string;
  xtbScc:string;
  resultName:string;
  origin:string;
  spacingAxes:string;
  firstFunction:string;
  secondFunction:string;
  firstOrbital:string;
  secondOrbital:string;
  surfaceIsovalue:string;
  surfaceSpacing:string;
  surfaceMapping:'none'|'esp'|'alie';
  deltaHartree:string;
  volumeOrigin:string;
  volumeLengths:string;
  volumeSpacing:string;
  volumeRadiusScale:string;
  volumeSmooth:boolean;
  volumeCloseBoundary:boolean;
  fragments: string;
  point: string;
  sourceFunctionMode: 1 | 2;
  length: string;
  expansion: string;
  probe: string;
  userFunction: string;
  customLabel: string;
  customUnit: string;
  beforeGrid: string;
  afterGrid: string;
  customOutputs: string;
  attachmentIds: GridRecipeAttachment[];
  recipes: Record<string,GuidedGridRecipeDraft>;
  customUsesGrid: boolean;
  customFullGrid: boolean;
}

export const defaultGridGenerationDraft: GridGenerationDraft = {
  schema:1, selected:['1'], mode:'medium', reference:'', dimensions:'64,64,64', spacing:'0.2',
  orbital:'h', orbitals:'h,l', fragments:'', point:'0,0,0', sourceFunctionMode:1, length:'0.85',
  orbitalOutput:'separate',route:'native',xtbMethod:'gfn2',xtbCharge:'',xtbMultiplicity:'',
  xtbSolvent:'',xtbThreads:'',xtbScc:'250',resultName:'',origin:'0,0,0',spacingAxes:'0.2,0.2,0.2',
  firstFunction:'1',secondFunction:'12',firstOrbital:'1',secondOrbital:'1',
  surfaceIsovalue:'0.001',surfaceSpacing:'0.25',surfaceMapping:'none',deltaHartree:'0.05',
  volumeOrigin:'0,0,0',volumeLengths:'',volumeSpacing:'0.25',volumeRadiusScale:'',volumeSmooth:true,volumeCloseBoundary:false,
  expansion:'', probe:'6', userFunction:'1', customLabel:'', customUnit:'', beforeGrid:'', afterGrid:'',
  customOutputs:'', attachmentIds:[], recipes:{},customUsesGrid:true,customFullGrid:false,
};

export const gridGenerationDraftKey = (cardId: string) => 'grid-generation-draft:' + JSON.stringify([cardId]);
export const gridGenerationDraftMaterialOwner=(cardId:string)=>'grid-generation-draft:'+cardId;

export function gridFileIdentityMatches(a: GridFileIdentity, b: GridFileIdentity) {
  return a.revision === b.revision && a.sourceKind === b.sourceKind && a.frameIndex === b.frameIndex;
}

export function gridWavefunctionIdentityMatches(
  expected: Extract<GridGenerationDraftSource,{kind:'wavefunction'}>,
  revision: string | undefined, context: SurfaceContext | null | undefined,
) {
  return revision === expected.revision && context?.jobIndex === expected.jobIndex && context.sourceFrameIndex === expected.sourceFrameIndex;
}

export async function loadGridGenerationDraft(cardId: string): Promise<GridGenerationDraft> {
  const saved = await loadAnalysisProjectSnapshot<GridGenerationDraft>(gridGenerationDraftKey(cardId));
  if (!saved) return defaultGridGenerationDraft;
  if (saved.schema !== 1 || !Array.isArray(saved.selected) || !saved.selected.every(key => typeof key === 'string'))
    throw Error('生成卡的保存参数无法读取。');
  if (saved.source && !['material','file','wavefunction','structure'].includes(saved.source.kind)) throw Error('生成卡的保存来源无法读取。');
  const draft={...defaultGridGenerationDraft, ...saved};
  if (!draft.xtbLegacySource && !draft.xtbElectronicStates && (draft.xtbCharge.trim() || draft.xtbMultiplicity.trim()))
    draft.xtbLegacySource=saved.source;
  return draft;
}

export function saveGridGenerationDraft(cardId: string, draft: GridGenerationDraft) {
  updateRetainedAnalysisProjectSnapshots(new Map([[gridGenerationDraftKey(cardId), draft]]));
}
