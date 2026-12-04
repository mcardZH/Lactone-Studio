import type {AnalysisCanvas} from '../results/analysis-canvas';
import type {PesGeometry,PesGroup,PesNode} from '../../modeling/pes/contracts';
import {editableNodeActiveRun,editableNodeDisplayRun} from '../../modeling/pes/controller';

/** The protection rule also applies before a restored reader publishes its canvas. */
export function pesNodeObserving(group:PesGroup|undefined,node:PesNode|undefined):boolean {
  if(!group||!node)return false;
  if(node.kind==='result'||node.kind==='snapshot')return true;
  const active=editableNodeActiveRun(group,node.id);
  return active?.request.operation==='opt'?false:Boolean(editableNodeDisplayRun(group,node.id));
}

export interface PesCanvasOwner {id:string;epoch:string}
export interface PesCanvasProjection {
  documentId:string;
  canvas:AnalysisCanvas;
  observation:boolean;
  /** Present only for an observed PES result, including its preparation period. */
  readSubmittedFrame?():PesGeometry|undefined;
  readScanGeometry?():PesGeometry|undefined;
}
export type PesCanvasCache=ReadonlyMap<string,{epoch:string;projection:PesCanvasProjection}>;

/** Published views are document-lifetime owned; clearing A cannot erase B or
 * a restored document that happens to reuse A's ID. */
export function updatePesCanvas(cache:PesCanvasCache,owner:PesCanvasOwner,value:PesCanvasProjection|null):PesCanvasCache {
  const previous=cache.get(owner.id);
  if(value&&value.documentId!==owner.id)return cache;
  if(!value){if(previous?.epoch!==owner.epoch)return cache;const next=new Map(cache);next.delete(owner.id);return next;}
  if(previous?.epoch===owner.epoch&&previous.projection.canvas===value.canvas&&previous.projection.observation===value.observation&&
    previous.projection.readSubmittedFrame===value.readSubmittedFrame&&previous.projection.readScanGeometry===value.readScanGeometry)return cache;
  const next=new Map(cache);next.set(owner.id,{epoch:owner.epoch,projection:value});return next;
}
export function currentPesCanvas(cache:PesCanvasCache,owner:PesCanvasOwner|undefined):PesCanvasProjection|undefined {
  if(!owner)return;
  const value=cache.get(owner.id);return value?.epoch===owner.epoch?value.projection:undefined;
}
export function retainPesCanvases(cache:PesCanvasCache,owners:readonly PesCanvasOwner[]):PesCanvasCache {
  const valid=new Map(owners.map(owner=>[owner.id,owner.epoch]));
  if([...cache].every(([id,value])=>valid.get(id)===value.epoch))return cache;
  return new Map([...cache].filter(([id,value])=>valid.get(id)===value.epoch));
}

type CanvasEntry = NonNullable<ReturnType<PesCanvasCache['get']>>;
type Listener = () => void;

function sameWorkspacePresentation(before: CanvasEntry | undefined, after: CanvasEntry | undefined): boolean {
  if (!before || !after) return before === after;
  return before.epoch === after.epoch && before.projection.observation === after.projection.observation &&
    before.projection.canvas.result?.id === after.projection.canvas.result?.id &&
    Boolean(before.projection.canvas.ordinaryOptimization) === Boolean(after.projection.canvas.ordinaryOptimization);
}

/** A frame belongs to its document and epoch. Workspace layout only observes
 * changes to the destination view, protection, or result that it presents. */
export function createPesCanvasStore() {
  let cache: PesCanvasCache = new Map();
  let revision = 0, layoutRevision = 0;
  const documents = new Map<string, Set<Listener>>();
  const all = new Set<Listener>();
  const layout = new Set<Listener>();

  function commit(next: PesCanvasCache, changed: readonly string[]) {
    if (next === cache) return;
    const layoutChanged = changed.some(id => !sameWorkspacePresentation(cache.get(id), next.get(id)));
    cache = next;
    revision++;
    if (layoutChanged) layoutRevision++;
    for (const id of changed) documents.get(id)?.forEach(listener => listener());
    all.forEach(listener => listener());
    if (layoutChanged) layout.forEach(listener => listener());
  }

  return {
    read: (owner: PesCanvasOwner | undefined) => currentPesCanvas(cache, owner),
    publish: (owner: PesCanvasOwner, value: PesCanvasProjection | null) => commit(updatePesCanvas(cache, owner, value), [owner.id]),
    retain(owners: readonly PesCanvasOwner[]) {
      const next = retainPesCanvases(cache, owners);
      if (next !== cache) commit(next, [...cache.keys()].filter(id => !next.has(id)));
    },
    clear() { if (cache.size) commit(new Map(), [...cache.keys()]); },
    getRevision: () => revision,
    getLayoutRevision: () => layoutRevision,
    subscribe(listener: Listener) {
      all.add(listener);
      return () => { all.delete(listener); };
    },
    subscribeLayout(listener: Listener) {
      layout.add(listener);
      return () => { layout.delete(listener); };
    },
    subscribeDocument(id: string, listener: Listener) {
      let listeners = documents.get(id);
      if (!listeners) documents.set(id, listeners = new Set());
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size && documents.get(id) === listeners) documents.delete(id);
      };
    },
  };
}
