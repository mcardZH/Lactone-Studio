import type { PesResult } from './contracts';

/** Evidence of geometric separation, never a bond-order or convergence verdict. */
export function fragmentSeparation(value: unknown) {
  if (!value || typeof value !== 'object') return;
  const { frameId, kind, initialGapAngstrom: start, finalGapAngstrom: end,
    fragmentAtomCount: count, representativeAtomId: atom } = value as Record<string, unknown>;
  if (typeof frameId !== 'string' || !frameId || typeof atom !== 'string' || !atom ||
    (kind !== 'separated-fragments' && kind !== 'lost-connectivity') ||
    typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 ||
    typeof start !== 'number' || !Number.isFinite(start) || start < 0 ||
    typeof end !== 'number' || !Number.isFinite(end) || end <= start) return;
  return {frameId, kind, initialGapAngstrom: start, finalGapAngstrom: end,
    fragmentAtomCount: count, representativeAtomId: atom};
}

export function separationNotice(result?: PesResult, selectedFrameId?: string) {
  const evidence = fragmentSeparation(result?.provenance?.fragmentSeparation);
  if (!result || !evidence) return;
  const finalId = result.frames.at(-1)?.id ?? (result.finalObservation as {id?: string} | undefined)?.id;
  if (evidence.frameId !== finalId || (selectedFrameId && selectedFrameId !== finalId)) return;
  const label = evidence.kind === 'lost-connectivity' ? '疑似键连变化与片段分离' : '疑似片段分离';
  return `${label}，${evidence.fragmentAtomCount} 个原子与其余原子的最近距离从 ${evidence.initialGapAngstrom.toFixed(2)} Å 增至 ${evidence.finalGapAngstrom.toFixed(2)} Å`;
}
