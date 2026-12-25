import {
  checkedNetDispersion, DEFAULT_NET_DISPERSION, netMethodAddsDispersion, observedNetDispersion,
  type NetDispersionSettings,
} from '../../modeling/pes/dispersion';
import type { PesMethodDraft } from '../../modeling/pes/contracts';
import type { NetSolvation } from '../../modeling/pes/net-solvation';
import { oneOf, record } from './science-arguments';
import { objectSchema, toolError, type McCall, type McTool } from './types';

export interface McpProjectCalculationLevel {
  read(call?: McCall): PesMethodDraft | Promise<PesMethodDraft>;
  /** Merge the supplied keys into the latest shared project setting before committing. */
  setDispersion(patch: Partial<NetDispersionSettings>, call?: McCall): PesMethodDraft | Promise<PesMethodDraft>;
  /** Validate and update against the latest native project setting. Null clears the solvent. */
  setNetSolvation?(value: NetSolvation | null, call?: McCall): PesMethodDraft | Promise<PesMethodDraft>;
}

const cutoffs = {
  pairCutoffAngstrom: { type: 'number', exclusiveMinimum: 2, description: 'Pair cutoff in Å. The native S5 taper applies over the final 2 Å.' },
  coordinationCutoffAngstrom: { type: 'number', exclusiveMinimum: 0, description: 'Hard cutoff for coordination numbers in Å.' },
};
const settingsSchema = { ...cutoffs, enabled: { type: 'boolean', description: 'Use the configured model’s external dispersion (defaults to true for all eligible external-dispersion models; set false to disable).' } };
export const netDispersionSchema = objectSchema(settingsSchema, Object.keys(cutoffs));

export function readNetDispersionArgument(value: unknown, method?: string, field = 'dispersion') {
  if (value === undefined) return;
  if (method !== undefined && !netMethodAddsDispersion(method)) throw toolError('INVALID_ARGUMENT', '当前计算级别没有可设置的外加 D3 项。', {
    field, method, submitted: false, recovery: { tool: 'net_models', arguments: {} },
  });
  const dispersion = checkedNetDispersion(value);
  if (!dispersion) throw toolError('INVALID_ARGUMENT', '两体截断须大于 2 Å，配位数截断须大于 0 Å。', { field, submitted: false });
  return dispersion;
}

export function netDispersionEvidence(value: unknown) {
  const recipe = observedNetDispersion(value);
  if (!recipe) return;
  const native = value as Record<string, unknown>;
  const numbers = Object.fromEntries(['modelEnergyHartree', 'dispersionEnergyHartree', 'pairSmoothingWidthAngstrom']
    .flatMap(key => typeof native[key] === 'number' && Number.isFinite(native[key]) ? [[key, native[key]]] : []));
  const engine = Object.fromEntries(['device', 'library', 'libraryVersion']
    .flatMap(key => typeof native[key] === 'string' ? [[key, native[key]]] : []));
  return { ...recipe, ...engine, ...numbers };
}

export function netDispersionTool(getPort: () => McpProjectCalculationLevel | undefined): McTool {
  return {
    name: 'net_dispersion',
    description: 'Read, change, or reset the project’s external NET D3 setting and cutoffs in Å. The external-dispersion NET models (pet-mad-1.6-xs, pet-mad-1.6-s, orb-v3-omat, mace-mh1-omat-pbe, mace-mh1-oc20) default to enabled (20/20 Å cutoffs) and can be disabled via enabled=false. The native runtime chooses the correction device for applicable new submissions. Read netDispersion.device on the exact run for the observed device. For fixed-cell periodic NET, D3 uses the same XYZ evaluation cell, even for 1D or 2D input. No padding or mirror removal. This tool only changes the project setting.',
    inputSchema: objectSchema({ action: { enum: ['read', 'set', 'reset'] }, dispersion: objectSchema(settingsSchema) }),
    async call(args, call) {
      const port = getPort();
      if (!port) throw toolError('UNAVAILABLE', '当前工作台未接入工程色散设置。');
      const action = oneOf(args.action, ['read', 'set', 'reset'], 'action') ?? 'read';
      if ((action === 'set') !== (args.dispersion !== undefined))
        throw toolError('INVALID_ARGUMENT', '设置截断时请传 dispersion，读取或恢复默认时省略该字段。', { submitted: false });
      const patch = action === 'set' ? record(args.dispersion, 'dispersion') : { ...DEFAULT_NET_DISPERSION, enabled: true };
      const validated = checkedNetDispersion({ ...DEFAULT_NET_DISPERSION, ...patch });
      if (!Object.keys(patch).length || Object.keys(patch).some(key => !Object.hasOwn(settingsSchema, key)) ||
          !validated)
        throw toolError('INVALID_ARGUMENT', '请指定有效的截断。两体截断须大于 2 Å，配位数截断须大于 0 Å。', { submitted: false });
      const updates = {
        ...(Object.hasOwn(patch, 'enabled') && { enabled: validated.enabled }),
        ...(Object.hasOwn(patch, 'pairCutoffAngstrom') && { pairCutoffAngstrom: validated.pairCutoffAngstrom }),
        ...(Object.hasOwn(patch, 'coordinationCutoffAngstrom') && { coordinationCutoffAngstrom: validated.coordinationCutoffAngstrom }),
      };
      call?.signal.throwIfAborted();
      const level = await (action === 'read' ? port.read(call) : port.setDispersion(updates, call));
      return { action, method: level.method, appliesToCurrentMethod: netMethodAddsDispersion(level.method),
        dispersion: level.dispersion ?? DEFAULT_NET_DISPERSION, defaults: DEFAULT_NET_DISPERSION,
        submitted: false };
    },
  };
}
