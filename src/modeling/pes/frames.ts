import {deepJsonEqual} from '../../core/deep-equal';
import type { PesFrame, PesBridge, PesRunIdentity } from './contracts';

export function validPesFrame(frame: PesFrame, atoms: number): boolean {
  return !!frame && typeof frame.id === 'string' && !!frame.id && typeof frame.seriesId === 'string' && !!frame.seriesId &&
    Number.isSafeInteger(frame.step) && Array.isArray(frame.positions) && frame.positions.length === atoms &&
    frame.positions.every(point => Array.isArray(point) && point.length === 3 && point.every(Number.isFinite)) &&
    (frame.energyHartree == null || Number.isFinite(frame.energyHartree));
}

/** Reassemble the verified ordered native frame manifest with bounded IPC reads. */
export async function readPesFramePages(options: {
  ids: readonly string[];
  atoms: number;
  identity: PesRunIdentity;
  available: Map<string, PesFrame>;
  read?: PesBridge['readPesTerminalFrames'];
  assertCurrent: () => void;
}): Promise<PesFrame[]> {
  const {ids,atoms,identity,available,read,assertCurrent}=options;
  if (!Array.isArray(ids)||ids.some(id=>typeof id!=='string'||!id)||new Set(ids).size!==ids.length)
    throw Error('优化终态的帧清单与来源不符。');
  const ordered: PesFrame[]=[];
  assertCurrent();
  for(let offset=0;offset<ids.length;){
    const live=available.get(ids[offset]);
    if(live){ordered.push(live);offset++;continue;}
    if(!read)throw Error('当前环境没有优化终态分页读取能力。');
    const limit=Math.min(64,ids.length-offset);
    const page=await read({runIdentity:identity,offset,limit});
    assertCurrent();
    if(page.offset!==offset||page.total!==ids.length||!Array.isArray(page.frames)||!page.frames.length
      ||page.frames.length>limit||page.done!==(offset+page.frames.length===ids.length))
      throw Error('优化终态分页边界与来源不符。');
    for(const frame of page.frames){
      if(!validPesFrame(frame,atoms)||frame.id!==ids[offset])throw Error('优化终态中的帧身份或坐标无效。');
      const original=available.get(frame.id);
      if(original&&(original.seriesId!==frame.seriesId||original.step!==frame.step||original.phase!==frame.phase
        ||original.energyHartree!==frame.energyHartree||!deepJsonEqual(original.cell,frame.cell)
        ||original.positions.some((row,index)=>row.some((value,axis)=>value!==frame.positions[index][axis]))))
        throw Error('优化终态改变了已接管帧。');
      available.set(frame.id,original??frame);
      ordered.push(original??frame);
      offset++;
    }
  }
  return ordered;
}

/** OPT emits accepted steps in order. Prefer terminal evidence for the same step. */
export function lastOrdinaryOptimizationFrame(frames: readonly PesFrame[], atoms: number, preview?: PesFrame): PesFrame | undefined {
  for (let index = frames.length - 1; index >= 0; index--) {
    const frame = frames[index];
    if (validPesFrame(frame, atoms)) return preview && preview.step > frame.step ? preview : frame;
  }
  return preview;
}
