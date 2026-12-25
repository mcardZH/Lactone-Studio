export function observedOptimizerMethods(optimizer: Record<string, unknown> | undefined, steps: unknown): string[] {
  if (!optimizer || typeof steps !== 'number' || steps <= 0) return [];
  const methods: string[] = [];
  const handoff = typeof optimizer.handoffStep === 'number' ? optimizer.handoffStep : undefined;
  if ((handoff === undefined || handoff > 0) && (optimizer.name === 'sqnm' || optimizer.name === 'tric-rfo'))
    methods.push(optimizer.name);
  if (optimizer.name === 'tric-rfo' && typeof optimizer.gediisAccepted === 'number' && optimizer.gediisAccepted > 0)
    methods.push('gediis');
  if (optimizer.effectiveAlgorithm === 'fire2' && handoff !== undefined && steps > handoff)
    methods.push('fire2');
  return methods;
}
