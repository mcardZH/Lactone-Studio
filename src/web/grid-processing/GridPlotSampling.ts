import type {SurfaceScalarField} from '../../results/surface-contracts';
import type {CubeGridPeriodicity} from '../../results/grid-processing/grid-geometry';
import {sampleCubeGridInSlices, type GridSampleRequest, type GridSampleResult} from '../../results/grid-processing/sampling';

export interface GridPlotSampleRequest {
  kind:'sample';
  id:number;
  field?:SurfaceScalarField;
  request:GridSampleRequest;
  periodic?:CubeGridPeriodicity;
  cooperative:boolean;
}
export type GridPlotSamplingInput = GridPlotSampleRequest | {kind:'cancel';id:number};
export type GridPlotSamplingReply =
  | {id:number;result:GridSampleResult}
  | {id:number;error:string};

interface Job {
  resolve(result:GridSampleResult):void;
  reject(reason:unknown):void;
  release():void;
}

export interface GridPlotSampler {
  sample(field:SurfaceScalarField, request:GridSampleRequest, periodic?:CubeGridPeriodicity, signal?:AbortSignal):Promise<GridSampleResult>;
  dispose():void;
}

const stopped = () => new DOMException('取样已取消。','AbortError');

function buildSampler(cooperative:boolean):GridPlotSampler {
  let worker:Worker|undefined, lastField:SurfaceScalarField|undefined;
  let serial = 0, disposed = false;
  const pending = new Map<number,Job>();
  const inline = new Set<AbortController>();

  function close(reason:unknown) {
    worker?.terminate();
    worker = undefined;
    lastField = undefined;
    for (const job of pending.values()) {
      job.release();
      job.reject(reason);
    }
    pending.clear();
  }

  function getWorker() {
    if (worker) return worker;
    const owned = new Worker(new URL('./GridPlotSamplingWorker.ts',import.meta.url),{type:'module'});
    owned.onmessage = (event:MessageEvent<GridPlotSamplingReply>) => {
      if (worker !== owned) return;
      const reply = event.data, job = pending.get(reply.id);
      if (!job) return;
      pending.delete(reply.id);
      job.release();
      if ('result' in reply) job.resolve(reply.result);
      else job.reject(new Error(reply.error));
    };
    owned.onerror = event => {
      if (worker === owned) close(new Error(event.message || '格点取样进程无法完成。'));
    };
    owned.onmessageerror = () => {
      if (worker === owned) close(new Error('无法接收格点取样结果。'));
    };
    return worker = owned;
  }

  async function sample(field:SurfaceScalarField, request:GridSampleRequest, periodic?:CubeGridPeriodicity, signal?:AbortSignal) {
    if (disposed || signal?.aborted) throw signal?.reason ?? stopped();
    if (typeof Worker !== 'function') {
      const controller = new AbortController();
      const abort = () => controller.abort(signal?.reason ?? stopped());
      inline.add(controller);
      signal?.addEventListener('abort',abort,{once:true});
      try {
        return await sampleCubeGridInSlices(field,request,periodic,controller.signal);
      } finally {
        signal?.removeEventListener('abort',abort);
        inline.delete(controller);
      }
    }
    const owned = getWorker(), id = ++serial;
    return new Promise<GridSampleResult>((resolve,reject) => {
      const abort = () => {
        const reason = signal?.reason ?? stopped();
        if (!cooperative) { close(reason);return; }
        pending.delete(id);
        release();
        reject(reason);
        if (worker === owned) owned.postMessage({kind:'cancel',id} satisfies GridPlotSamplingInput);
      };
      const release = () => signal?.removeEventListener('abort',abort);
      pending.set(id,{resolve,reject,release});
      signal?.addEventListener('abort',abort,{once:true});
      try {
        // Borrow immutable shared input when the host supports it. A plain
        // buffer is cloned only on the first request for this exact field.
        const snapshot = field === lastField ? undefined : {
          ...field, atoms:[], precision:{...field.precision,atomCoordinates:[],nuclearCharges:undefined},
        };
        owned.postMessage({kind:'sample',id,field:snapshot,request,periodic,cooperative} satisfies GridPlotSamplingInput);
        lastField = field;
      } catch (error) {
        pending.delete(id);
        release();
        reject(error);
      }
    });
  }

  return {
    sample,
    dispose() {
      disposed = true;
      const reason = stopped();
      close(reason);
      for (const controller of inline) controller.abort(reason);
      inline.clear();
    },
  };
}

/** A visible chart or gesture owns this session and disposes it on departure. */
export function createGridPlotSampler():GridPlotSampler {
  return buildSampler(true);
}

/** Explicit runs own an independent worker and abort immediately. */
export async function sampleCubeGridForDisplay(
  field:SurfaceScalarField, request:GridSampleRequest, periodic?:CubeGridPeriodicity, signal?:AbortSignal,
):Promise<GridSampleResult> {
  const sampler = buildSampler(false);
  try { return await sampler.sample(field,request,periodic,signal); }
  finally { sampler.dispose(); }
}
