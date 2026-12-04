import {sampleCubeGrid, sampleCubeGridInSlices} from '../../results/grid-processing/sampling';
import type {SurfaceScalarField} from '../../results/surface-contracts';
import type {GridPlotSampleRequest, GridPlotSamplingInput, GridPlotSamplingReply} from './GridPlotSampling';

type Task = {request:GridPlotSampleRequest;field:SurfaceScalarField;controller:AbortController};
let field:SurfaceScalarField|undefined;
let working = false;
const queue = new Map<number,Task>();

const {port1,port2} = new MessageChannel();
let resume:(()=>void)|undefined;
port1.onmessage = () => {const next = resume;resume = undefined;next?.();};
const yieldToHost = () => new Promise<void>(resolve=>{resume = resolve;port2.postMessage(null);});

async function drain() {
  if (working) return;
  working = true;
  try {
    for (const [id,task] of queue) {
      const {request,periodic,cooperative} = task.request, signal = task.controller.signal;
      try {
        const result = cooperative
          ? await sampleCubeGridInSlices(task.field,request,periodic,signal,yieldToHost)
          : sampleCubeGrid(task.field,request,periodic,signal);
        if (!signal.aborted) self.postMessage({id,result} satisfies GridPlotSamplingReply);
      } catch (error) {
        if (!signal.aborted) self.postMessage({id,error:error instanceof Error ? error.message : String(error)} satisfies GridPlotSamplingReply);
      } finally {
        queue.delete(id);
      }
    }
  } finally { working = false; }
}

self.onmessage = (event:MessageEvent<GridPlotSamplingInput>) => {
  const input = event.data;
  if (input.kind === 'cancel') {
    queue.get(input.id)?.controller.abort();
    queue.delete(input.id);
    return;
  }
  field = input.field ?? field;
  if (!field) {
    self.postMessage({id:input.id,error:'格点取样进程缺少源场。'} satisfies GridPlotSamplingReply);
    return;
  }
  queue.set(input.id,{request:input,field,controller:new AbortController()});
  void drain();
};
