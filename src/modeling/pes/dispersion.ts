import { NET_MODELS, type NetMethod } from './net-model-settings';

export interface NetDispersionSettings {
  pairCutoffAngstrom: number;
  coordinationCutoffAngstrom: number;
  enabled?: boolean;
  method?: NetDispersionMethod;
}

export type NetDispersionMethod = 'pbe-d3-bj' | 'rpbe-d3-zero' | 'r2scan-d3-bj';

const DISPERSION_LABELS: Record<NetDispersionMethod, string> = {
  'pbe-d3-bj': 'PBE-D3(BJ)',
  'rpbe-d3-zero': 'RPBE-D3(0)',
  'r2scan-d3-bj': 'r²SCAN-D3(BJ)',
};

function isDispersionMethod(value: unknown): value is NetDispersionMethod {
  return typeof value === 'string' && Object.hasOwn(DISPERSION_LABELS, value);
}

export interface ObservedNetModelIdentity {
  engine: string;
  weightSha256: string;
  head: string | null;
}

export function observedNetModel(provenance: Record<string, unknown> | undefined): ObservedNetModelIdentity | undefined {
  if (!provenance) return;
  const { engine = provenance.backend, weightSha256, head } = provenance;
  if (typeof engine === 'string' && engine && typeof weightSha256 === 'string' && /^[a-f0-9]{64}$/.test(weightSha256))
    return { engine, weightSha256, head: typeof head === 'string' ? head : null };
}

export const DEFAULT_NET_DISPERSION: Readonly<NetDispersionSettings> = Object.freeze({
  pairCutoffAngstrom: 20,
  coordinationCutoffAngstrom: 20,
});

export function netMethodAddsDispersion(method: string): boolean {
  return netDispersionMethod(method) !== undefined;
}

export function netDispersionMethod(method: string): NetDispersionMethod | undefined {
  if (!Object.hasOwn(NET_MODELS, method)) return;
  const definition = NET_MODELS[method as NetMethod];
  if (!('externalDispersion' in definition)) return;
  const damping = definition.externalDispersion;
  return damping === 'pbe-d3bj' ? 'pbe-d3-bj' : isDispersionMethod(damping) ? damping : undefined;
}

export function netDispersionMethodLabel(method: string): string | undefined {
  const recipe = netDispersionMethod(method);
  return recipe && DISPERSION_LABELS[recipe];
}

export function checkedNetDispersion(value: unknown): NetDispersionSettings | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
  const { pairCutoffAngstrom, coordinationCutoffAngstrom, enabled, method } = value as Partial<NetDispersionSettings>;
  if (enabled !== undefined && typeof enabled !== 'boolean' || method !== undefined && !isDispersionMethod(method)) return;
  if (typeof pairCutoffAngstrom === 'number' && Number.isFinite(pairCutoffAngstrom) && pairCutoffAngstrom > 2 &&
      typeof coordinationCutoffAngstrom === 'number' && Number.isFinite(coordinationCutoffAngstrom) && coordinationCutoffAngstrom > 0)
    return { pairCutoffAngstrom, coordinationCutoffAngstrom,
      ...(enabled === undefined ? {} : { enabled }), ...(method === undefined ? {} : { method }) };
}

/** Only new submissions use the project default. Persisted requests keep their original payload. */
export function dispersionForNewNetRun(method: string, value: NetDispersionSettings | undefined): NetDispersionSettings | undefined {
  const damping = netDispersionMethod(method);
  if (!damping) return;
  const settings = checkedNetDispersion(value ?? DEFAULT_NET_DISPERSION);
  if (!settings) throw Error('两体截断须大于平滑区宽度 2 Å，配位数截断须为有限正数。');
  if (settings.enabled === false) return;
  return { pairCutoffAngstrom: settings.pairCutoffAngstrom, coordinationCutoffAngstrom: settings.coordinationCutoffAngstrom,
    ...(damping === 'pbe-d3-bj' ? {} : { method: damping }) };
}

export function observedNetDispersion(value: unknown): NetDispersionSettings | undefined {
  if (typeof value !== 'object' || value === null || !('method' in value) || !isDispersionMethod(value.method)) return;
  return checkedNetDispersion(value);
}

export function matchesNetDispersionDevice(
  settings: NetDispersionSettings, primaryDevice: 'cpu' | 'gpu', correctionDevice: unknown,
): boolean {
  return correctionDevice === 'cpu' ||
    (primaryDevice === 'gpu' && settings.method !== 'rpbe-d3-zero' && correctionDevice === 'cuda');
}

export function netDispersionLabel(provenance: Record<string, unknown> | undefined): string | undefined {
  const observed = provenance?.netDispersion;
  const settings = observedNetDispersion(observed);
  if (!settings) return;
  const actual = (observed as {device?: unknown}).device;
  const device = actual === 'cpu' ? ' · CPU' : actual === 'cuda' ? ' · GPU' : '';
  return `${DISPERSION_LABELS[settings.method ?? 'pbe-d3-bj']} · 两体 ${settings.pairCutoffAngstrom} Å · 配位数 ${settings.coordinationCutoffAngstrom} Å${device}`;
}

export function sameNetDispersion(a: NetDispersionSettings | undefined, b: NetDispersionSettings | undefined): boolean {
  return a?.pairCutoffAngstrom === b?.pairCutoffAngstrom &&
    a?.coordinationCutoffAngstrom === b?.coordinationCutoffAngstrom &&
    (a?.method ?? 'pbe-d3-bj') === (b?.method ?? 'pbe-d3-bj') &&
    (a?.enabled ?? true) === (b?.enabled ?? true);
}
