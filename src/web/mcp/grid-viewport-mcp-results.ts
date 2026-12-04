import type { GridViewportViewResult } from '../grid-processing/grid-view';
import type { GridWorkbenchDisplay } from '../grid-processing/grid-workbench-state';

export interface GridViewportMcpOwner {
  generation: number;
  tabRef: string;
  cardId: string;
  cardRevision: number;
  resultId: string;
  fieldId: string;
  mappingId?: string;
  isovalue: number;
  mode: GridWorkbenchDisplay['mode'];
  fixedMappingRange?: readonly [number, number];
  sourceRevision: string;
  mappingSourceRevision?: string;
  mappingValueUnit?: string | null;
  resultKey: string;
}

type GridViewportMcpTarget = Pick<GridViewportMcpOwner, 'generation' | 'tabRef' | 'cardId' | 'cardRevision' | 'resultId'> & {
  display: GridWorkbenchDisplay;
};

const displayed = new Map<string, { owner: GridViewportMcpOwner; result: GridViewportViewResult }>();

/** Only the mounted native viewport publishes and withdraws an observation. */
export function publishGridViewportMcpResult(owner: GridViewportMcpOwner, result: GridViewportViewResult) {
  if (result.id !== owner.cardId || result.resultKey !== owner.resultKey) return;
  const observation = { owner, result };
  displayed.set(owner.tabRef, observation);
  return () => {
    if (displayed.get(owner.tabRef) === observation) displayed.delete(owner.tabRef);
  };
}

export function readGridViewportMcpResult(target: GridViewportMcpTarget) {
  const observation = displayed.get(target.tabRef);
  if (!observation) return;
  const { owner, result } = observation, { display } = target;
  if (owner.generation !== target.generation || owner.cardId !== target.cardId || owner.cardRevision !== target.cardRevision
    || owner.resultId !== target.resultId || owner.fieldId !== display.fieldId || owner.mappingId !== display.mappingId
    || owner.isovalue !== display.isovalue || owner.mode !== display.mode
    || owner.fixedMappingRange?.[0] !== display.mappingRange?.[0] || owner.fixedMappingRange?.[1] !== display.mappingRange?.[1]) return;
  const { status, error, triangles, mappingRange, statistics } = result;
  return {
    status, error, triangles, mappingRange, fieldId: owner.fieldId, sourceRevision: owner.sourceRevision,
    ...(owner.mappingId ? { mappingId: owner.mappingId, mappingSourceRevision: owner.mappingSourceRevision } : {}),
    ...(statistics ? { statistics: { ...statistics, areaUnit: 'angstrom^2', valueUnit: owner.mappingValueUnit ?? null } } : {}),
  };
}
