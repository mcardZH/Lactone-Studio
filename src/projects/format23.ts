const numericPayloads = new Set([
  'atoms', 'bonds', 'frames', 'guessFrames', 'acceptedFrames', 'redoFrames',
  'positions', 'velocities', 'coordinates', 'matrixHartreePerBohr2', 'displacements',
]);

type Metadata = Record<string, unknown>;

function usesNetMetadata(root: unknown, matches: (row: Metadata) => boolean): boolean {
  const pending: unknown[] = [root];
  const seen = new WeakSet<object>();
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== 'object' || seen.has(value) || ArrayBuffer.isView(value)) continue;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) if (item && typeof item === 'object') pending.push(item);
      continue;
    }
    const row = value as Metadata;
    if (matches(row)) return true;
    for (const [key, child] of Object.entries(row))
      if (!numericPayloads.has(key) && child && typeof child === 'object') pending.push(child);
  }
  return false;
}

const isCutoffRecipe = (recipe: unknown): recipe is Metadata => recipe !== null && typeof recipe === 'object'
  && (Object.hasOwn(recipe, 'pairCutoffAngstrom') || Object.hasOwn(recipe, 'coordinationCutoffAngstrom'));

/** The request, run and result metadata carry these fields. Frame series do not. */
export function requiresProjectFormat23(root: unknown): boolean {
  return usesNetMetadata(root, row => row.kind === 'singlepoint' && row.backend === 'net'
    || row.netSinglepoint != null || isCutoffRecipe(row.dispersion) || row.netDispersion != null);
}

function isNewSolvation(value: unknown): boolean {
  return value === 'anysolv' || value === 'delta-alpb';
}

function needsNewNetFormat(row: Metadata): boolean {
  if (row.netSolvation != null || row.netRecipeVersion === 1) return true;
  if (isNewSolvation(row.model) || isNewSolvation(row.method)) return true;
  if (row.method === 'pet-mad-1.6-xs' || row.model === 'pet-mad-1.6-xs' || row.nativeMethod === 'pet-mad-1.6-xs') return true;
  if (row.method === 'r2scan-d3-bj' || row.method === 'rpbe-d3-zero') return true;
  return isCutoffRecipe(row) && typeof row.enabled === 'boolean';
}

/** T02 wrote these fields using older floors. Preserve those reads and protect
 * the claims from older writers when the project is next saved. */
export function requiresProjectFormat24(root: unknown): boolean {
  return usesNetMetadata(root, needsNewNetFormat);
}

/** Inspect an advanced-task graph without opening its detached structure blobs. */
export function advancedAssetRequiresFormat24(value: unknown): boolean {
  const row = value as { schema?: unknown; root?: unknown; nodes?: unknown[] } | null;
  if (row?.schema !== 'ester-advanced-assets/v1' || !Array.isArray(row.nodes)) return requiresProjectFormat24(value);
  const pending = [row.root], seen = new Set<number>();
  while (pending.length) {
    const reference = pending.pop() as { ref?: number } | null | undefined;
    const ref = reference?.ref;
    if (typeof ref !== 'number' || seen.has(ref)) continue;
    seen.add(ref);
    const node = row.nodes[ref] as { kind: string; values?: unknown[]; entries?: [string, unknown][] } | undefined;
    if (node?.kind === 'array' && Array.isArray(node.values)) {
      for (const member of node.values) pending.push(member);
    }
    if (node?.kind === 'object' && Array.isArray(node.entries)) {
      const metadata = Object.fromEntries(node.entries);
      if (needsNewNetFormat(metadata)) return true;
      for (const [key, child] of node.entries) if (!numericPayloads.has(key)) pending.push(child);
    }
  }
  return false;
}

export function assertProjectFormat23(root: unknown, format: number | undefined): void {
  if ((format ?? 0) < 23 && requiresProjectFormat23(root))
    throw Error('NET 单点或 D3 科学设置需要项目格式 23，原项目内容已保留。');
}
