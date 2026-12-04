import {CubeReadError, type CubeDatasetReadOptions, type CubeDatasetStreamOptions} from '../../results/cube-reader';
import {readCubeDatasets} from '../../results/grid-processing/grid-io';
import type {ScientificSourceFile} from '../../results/input-file';

type Decoded = Awaited<ReturnType<typeof readCubeDatasets>>;
export interface GridReadRequest {file:Blob; options:CubeDatasetReadOptions}
export type GridReadReply = {cube:Decoded} | {message:string; code?:CubeReadError['code']};

export async function readGridFile(file:ScientificSourceFile, options:CubeDatasetStreamOptions):Promise<Decoded> {
  const {signal, yieldToHost, ...readerOptions}=options;
  signal?.throwIfAborted();
  const local=()=>readCubeDatasets(file,{...readerOptions,signal,yieldToHost});
  // Four 64 KiB pages keep small, few-millisecond imports local; paying
  // worker startup costs more here. Native range readers stay with their owner.
  if(typeof Worker==='undefined'||typeof Blob==='undefined'||!(file instanceof Blob)||file.size<=256*1024)return local();
  let worker:Worker;
  try {
    worker=new Worker(new URL('./grid-file-reader-worker.ts',import.meta.url),{type:'module'});
  } catch {return local();}
  return new Promise((resolve,reject)=>{
    let finished=false;
    function close(){
      if(finished)return false;
      finished=true;
      signal?.removeEventListener('abort',abort);
      worker.terminate();
      return true;
    }
    function abort(){if(close())reject(signal!.reason);}
    function fallback(){
      if(close())local().then(resolve,reject);
    }
    worker.onmessage=(event:MessageEvent<GridReadReply>)=>{
      if(!close())return;
      const reply=event.data;
      if('cube' in reply)resolve(reply.cube);
      else reject(reply.code?new CubeReadError(reply.code,reply.message):new Error(reply.message));
    };
    worker.onerror=fallback;
    worker.onmessageerror=fallback;
    signal?.addEventListener('abort',abort,{once:true});
    try {
      worker.postMessage({file,options:readerOptions} satisfies GridReadRequest);
    } catch {fallback();}
  });
}
