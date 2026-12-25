/** Only publish boundary flags observed by this worker. Legacy results must
 * not borrow the current model's axes or today's evaluation policy. */
export function periodicEvidence(runtime: Record<string, unknown>) {
  const axes: Partial<Record<'sourcePeriodicBoundaryFlags' | 'periodicBoundaryFlags', boolean[]>> = {};
  for (const key of ['sourcePeriodicBoundaryFlags', 'periodicBoundaryFlags'] as const) {
    const value = runtime[key];
    if (!Array.isArray(value) || value.length !== 3) continue;
    const flags = [value[0], value[1], value[2]];
    if (flags.every(flag => typeof flag === 'boolean')) axes[key] = flags;
  }
  return axes;
}

function axesLabel(flags: boolean[]) {
  return flags.map((v,i) => v ? 'XYZ'[i] : '').join('') || '无周期';
}

export function netBoundaryLabel(provenance: unknown): string | undefined {
  if (!provenance || typeof provenance !== 'object' || !('netRuntime' in provenance)) return;
  const runtime = provenance.netRuntime;
  if (!runtime || typeof runtime !== 'object' || Array.isArray(runtime)) return;
  const {sourcePeriodicBoundaryFlags: source, periodicBoundaryFlags: actual} = periodicEvidence(runtime as Record<string, unknown>);
  if (!actual) return;
  const evaluated = axesLabel(actual);
  if (!source) return evaluated === 'XYZ' ? undefined : '求值 ' + evaluated;
  const model = axesLabel(source);
  return model === evaluated ? undefined : '模型 ' + model + ' · 求值 ' + evaluated;
}
