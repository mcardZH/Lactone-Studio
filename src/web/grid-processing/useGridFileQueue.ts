import {useCallback, useEffect, useReducer, useRef} from 'react';
import type {ScientificSourceFile} from '../../results/input-file';
import type {WorkspaceDocumentEntry} from '../../modeling/workspace-registry';

interface Batch {
  epoch:number;
  owner:WorkspaceDocumentEntry;
  files:readonly ScientificSourceFile[];
  releases:(()=>void|Promise<void>)[];
}

/** Native file-open and drop batches keep their host leases until the card has
 * taken its own leases, including when React has not mounted the new route yet. */
export function useGridFileQueue(epoch:number, documents:readonly WorkspaceDocumentEntry[], current?:WorkspaceDocumentEntry) {
  const pending = useRef<Batch[]>([]);
  const [,refresh] = useReducer(n=>n+1,0);
  const release = useCallback((batch:Batch) => {
    const index=pending.current.indexOf(batch);
    if(index<0)return;
    pending.current.splice(index,1);
    for(const close of batch.releases) Promise.resolve().then(close).catch(error=>console.warn('CUB source release',error));
  },[]);
  const enqueue = useCallback((files:ScientificSourceFile[],owner:WorkspaceDocumentEntry,projectEpoch:number)=>{
    const batch:Batch={files,owner,epoch:projectEpoch,releases:[]};
    pending.current.push(batch);
    try { for(const file of files){const close=file.retain?.(); if(close)batch.releases.push(close);} }
    catch(error){release(batch);throw error;}
    refresh();
  },[release]);
  useEffect(()=>{
    for(const batch of [...pending.current]){
      if(batch.epoch!==epoch||!documents.some(d=>d.id===batch.owner.id&&d.epoch===batch.owner.epoch))release(batch);
    }
  },[epoch,documents,release]);
  useEffect(()=>()=>{for(const batch of [...pending.current])release(batch);},[release]);
  const batch=pending.current.find(b=>b.epoch===epoch&&b.owner.id===current?.id&&b.owner.epoch===current.epoch);
  const take=useCallback(()=>{if(batch){release(batch);refresh();}},[batch,release]);
  return {enqueue,files:batch?.files,take};
}
