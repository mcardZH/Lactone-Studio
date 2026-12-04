import { getProjectCubeMaterialsRevision, listProjectCubeMaterials } from '../../projects/cube-material-registry';
import { readGridGenerationCardRun, stopAndWaitGridGenerationCard } from './grid-generation-card';
import { getGridWorkbenchCardRun, stopGridWorkbenchCard, waitForGridWorkbenchCardIdle } from './grid-workbench-actions';
import {
  assertGridProject, getGridWorkbenchRevision, getGridWorkbenchState, gridProjectGeneration, gridWorkbenchCard,
  removeGridWorkbenchItems, recycleGridWorkbenchCard,
} from './grid-workbench-state';

export function currentGridCardExecution(cardId: string) {
  return readGridGenerationCardRun(cardId)?.executionId ?? getGridWorkbenchCardRun(cardId)?.executionId;
}

/** Confirmation identifies exactly the execution that may be stopped. */
export async function recycleGridWorkbenchCardAfterSettlement(cardId: string, expectedExecutionId?: string): Promise<boolean> {
  const generation = gridProjectGeneration();
  const card = gridWorkbenchCard(await getGridWorkbenchState(generation), cardId);
  const running = currentGridCardExecution(cardId);
  if (running && running !== expectedExecutionId) throw new Error('卡片运行状态已变化，请重新确认回收。');
  if (running && card.kind === 'generate') await stopAndWaitGridGenerationCard(cardId, running);
  else if (running) {
    stopGridWorkbenchCard(cardId, running);
    await waitForGridWorkbenchCardIdle(cardId);
  }
  assertGridProject(generation);
  if (currentGridCardExecution(cardId)) throw new Error('卡片运行状态已变化，请重新确认回收。');
  return recycleGridWorkbenchCard(cardId, generation);
}

export type GridDeletionScope = { kind:'material'|'card'; id:string } | { kind:'clear' };

export interface GridDeletionConfirmation {
  scope: GridDeletionScope;
  generation: number;
  materials: { id:string; name:string }[];
  cards: { id:string; kind:string; revision:number; executionId?:string; resultId?:string }[];
  resultCount: number;
  runningCount: number;
}

export class GridDeletionConflictError extends Error {
  constructor() {
    super('格点工作台内容或运行状态已变化，请重新确认删除。');
    this.name = 'GridDeletionConflictError';
  }
}

function confirmScopeChanged(): never {
  throw new GridDeletionConflictError();
}

/** Prepare the same explicit destructive operation for the workbench and MCP. */
export async function captureGridDeletion(scope: GridDeletionScope): Promise<GridDeletionConfirmation> {
  const generation = gridProjectGeneration(), initialRevision = getGridWorkbenchRevision();
  const initialBook = getProjectCubeMaterialsRevision();
  const state = await getGridWorkbenchState(generation);
  const book = scope.kind === 'card' ? [] : await listProjectCubeMaterials({includeRecycled:true});
  assertGridProject(generation);
  if (getGridWorkbenchRevision() !== initialRevision ||
      (scope.kind!=='card' && getProjectCubeMaterialsRevision()!==initialBook)) confirmScopeChanged();
  const allCards = [...state.cards,...state.recycledCards.map(row=>row.card),...(state.retiredCloudCards??[]).map(row=>row.card)];
  const targetCards = scope.kind === 'clear' ? allCards : scope.kind === 'card' ? allCards.filter(card=>card.id===scope.id) : [];
  const targetMaterials = scope.kind === 'clear' ? book : scope.kind === 'material' ? book.filter(row=>row.id===scope.id) : [];
  if (scope.kind === 'card' && targetCards.length !== 1) throw new Error('当前工作台没有此格点卡。');
  if (scope.kind === 'material' && targetMaterials.length !== 1) throw new Error('当前材料库没有此材料。');
  const materials = targetMaterials.map(row=>({id:row.id,name:row.name}));
  const cards = targetCards.map(card=>({id:card.id,kind:card.kind,revision:card.revision,
    executionId:currentGridCardExecution(card.id),resultId:card.result?.id}));
  return {scope:{...scope},generation,materials,cards,resultCount:cards.filter(row=>row.resultId).length,
    runningCount:cards.filter(row=>row.executionId).length};
}

export async function deleteGridWorkbenchAfterSettlement(confirmation: GridDeletionConfirmation) {
  const {scope,generation,materials,cards} = confirmation;
  assertGridProject(generation);
  const latest = await captureGridDeletion(scope);
  if (JSON.stringify(latest) !== JSON.stringify(confirmation)) confirmScopeChanged();
  const stops = await Promise.allSettled(cards.map(async card=>{
    const running = currentGridCardExecution(card.id);
    if (!running) return;
    if (running !== card.executionId) confirmScopeChanged();
    if (card.kind === 'generate') await stopAndWaitGridGenerationCard(card.id,running);
    else {
      stopGridWorkbenchCard(card.id,running);
      await waitForGridWorkbenchCardIdle(card.id);
    }
  }));
  const failed = stops.find(result=>result.status==='rejected');
  if (failed) throw failed.reason;
  assertGridProject(generation);
  const after = await captureGridDeletion(scope);
  const sameIds = (left: readonly {id:string}[],right: readonly {id:string}[]) =>
    left.length === right.length && left.every((row,index)=>row.id===right[index].id);
  if (!sameIds(after.materials,materials) || !sameIds(after.cards,cards) || after.runningCount ||
      after.cards.some((card,index)=>card.revision!==cards[index].revision)) confirmScopeChanged();
  const currentRevision = getGridWorkbenchRevision(), bookRevision = getProjectCubeMaterialsRevision();
  return removeGridWorkbenchItems({
    materialIds:materials.map(row=>row.id),cardIds:cards.map(row=>row.id),expectedGeneration:generation,
    expectedCardRevisions:Object.fromEntries(cards.map(row=>[row.id,row.revision])),
    verifyCurrent(){
      if (getGridWorkbenchRevision() !== currentRevision || (scope.kind==='clear' && getProjectCubeMaterialsRevision() !== bookRevision)
          || cards.some(card=>currentGridCardExecution(card.id))) confirmScopeChanged();
    },
  });
}
