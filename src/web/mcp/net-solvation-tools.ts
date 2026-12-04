import { checkedNetSolvation, netMethodSupportsSolvation } from '../../modeling/pes/net-solvation';
import { isPesNetMethod } from '../../modeling/pes/contracts';
import { objectSchema, toolError, type McTool } from './types';
import { oneOf, record, textValue } from './science-arguments';
import type { McpProjectCalculationLevel } from './net-dispersion-tools';

const gasSchema = objectSchema({ model: { const: 'none' } }, ['model']);
const solvent = { type: 'string', minLength: 1 };
const anysolvSchema = objectSchema({
  model: { const: 'anysolv' }, solvent,
  descriptors: { type: 'array', items: { type: 'number' }, minItems: 7, maxItems: 7,
    description: 'Raw SMD template values in the native order: n, alpha, beta, gamma, epsilon, aromaticity, electronegative halogenicity. For custom epsilon, change only the fifth value.' },
}, ['model', 'solvent']);
const deltaAlpbSchema = {
  ...objectSchema({ model: { const: 'delta-alpb' }, solvent }, ['model', 'solvent']),
  description: 'Apply the GFN2-xTB solvent correction on CPU to an eligible nonperiodic NET model running on the selected CPU or GPU.',
};
const alpbSchema = objectSchema({ model: { const: 'alpb' }, solvent }, ['model', 'solvent']);

export const netSolvationSchema = { anyOf: [gasSchema, anysolvSchema, deltaAlpbSchema] };
export const scienceSolvationSchema = { anyOf: [{ type: 'null' }, gasSchema, alpbSchema, anysolvSchema, deltaAlpbSchema] };

/** Undefined inherits the native setting. Null explicitly requests a gas-phase run. */
export function readScienceSolvation(
  args: Record<string, unknown>, method?: string, periodic = false, field = 'solvation',
) {
  const alias = args.netSolvation;
  if (alias !== undefined && args.solvation !== undefined)
    throw toolError('INVALID_ARGUMENT', '请只提供一个溶剂字段。', { field, submitted: false });
  const value = alias ?? args.solvation;
  if (value === undefined) return {};
  const options = value === null ? { model: 'none' } : record(value, field);
  const net = method !== undefined && isPesNetMethod(method);
  if (options.model === 'none') return alias !== undefined || net ? { netSolvation: null } :
    method === undefined ? { solvation: null, netSolvation: null } : { solvation: null };
  if (options.model === 'alpb' && alias === undefined && !net)
    return { solvation: { model: 'alpb' as const, solvent: textValue(options.solvent, field + '.solvent') } };
  const setting = checkedNetSolvation(options);
  if (!setting || periodic || method !== undefined && !netMethodSupportsSolvation(method, periodic))
    throw toolError('INVALID_ARGUMENT', '请选择本次非周期 NET 支持的隐式溶剂及有效模板。', { field, method, submitted: false });
  return { netSolvation: setting };
}

export function netSolvationTool(getPort: () => McpProjectCalculationLevel | undefined): McTool {
  return {
    name: 'net_solvation',
    description: 'Read or set the project NET solvent used by native project-level calculations, including fingertip modeling. Use net_models with includeSolvation=true for template IDs and descriptors. Use model:"none" to restore gas phase. This only edits the next-run project setting.',
    inputSchema: objectSchema({ action: { enum: ['read', 'set'] }, solvation: netSolvationSchema }),
    async call(args, call) {
      const port = getPort();
      if (!port) throw toolError('UNAVAILABLE', '当前工作台未接入工程溶剂设置。');
      const action = oneOf(args.action, ['read', 'set'], 'action') ?? 'read';
      if ((action === 'set') !== (args.solvation !== undefined))
        throw toolError('INVALID_ARGUMENT', '工程溶剂设定需传入 solvation，读取时省略。', { submitted: false });
      call?.signal.throwIfAborted();
      let level = await port.read(call);
      if (action === 'set') {
        if (!port.setNetSolvation) throw toolError('UNAVAILABLE', '当前工作台未开放工程溶剂设置。');
        const { netSolvation } = readScienceSolvation({ netSolvation: args.solvation }, level.method);
        call?.signal.throwIfAborted();
        level = await port.setNetSolvation(netSolvation ?? null, call);
      }
      return { action, method: level.method, device: level.device, solvation: level.netSolvation ?? { model: 'none' },
        submitted: false };
    },
  };
}
