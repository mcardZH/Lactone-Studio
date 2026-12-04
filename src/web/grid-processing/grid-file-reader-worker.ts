import {CubeReadError} from '../../results/cube-reader';
import {readCubeDatasets} from '../../results/grid-processing/grid-io';
import type {GridReadReply, GridReadRequest} from './grid-file-reader';

self.onmessage=async({data}:MessageEvent<GridReadRequest>)=>{
  try {
    const cube=await readCubeDatasets(data.file,{...data.options,yieldToHost:false});
    const buffers=cube.datasets.map(dataset=>dataset.values.buffer)
      .filter((buffer):buffer is ArrayBuffer=>buffer instanceof ArrayBuffer);
    self.postMessage({cube} satisfies GridReadReply,{transfer:[...new Set(buffers)]});
  } catch(error) {
    self.postMessage({message:error instanceof Error?error.message:String(error),
      ...(error instanceof CubeReadError?{code:error.code}:{})} satisfies GridReadReply);
  }
};
