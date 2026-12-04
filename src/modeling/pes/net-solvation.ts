import solventData from '../../../desktop/anysolv-solvents.json';
import { supportsXtbAlpb } from '../../core/xtb-capabilities';
import { NET_MODELS, netMethodMatchesScope, type NetMethod } from './net-model-settings';

export type AnySolvDescriptors = [number, number, number, number, number, number, number];
export type NetSolvation =
  | { model: 'anysolv'; solvent: string; descriptors?: AnySolvDescriptors }
  | { model: 'delta-alpb'; solvent: string };

type SolvationIdentity = NetSolvation | { model: 'alpb'; solvent: string };
export const ANYSOLV_EPSILON_INDEX = 4;
export const ANYSOLV_TEMPLATES: Readonly<Record<string, readonly number[]>> = solventData.templates;
const lowerCaseNames = new Map(Object.keys(ANYSOLV_TEMPLATES).map(name => [name.toLowerCase(), name]));
const aliases = new Map(Object.entries(solventData.aliases));

export function anySolvTemplateName(value: string): string | undefined {
  const name = value.trim().toLowerCase().replace(/\s+/g, ' ');
  return lowerCaseNames.get(name) ?? aliases.get(name);
}

export function netMethodSupportsSolvation(method: string, periodic: boolean) {
  return !periodic && Object.hasOwn(NET_MODELS, method) && netMethodMatchesScope(method as NetMethod, false);
}

export function checkedNetSolvation(value: unknown): NetSolvation | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { model, solvent, descriptors } = value as { model?: unknown; solvent?: unknown; descriptors?: unknown };
  if (typeof solvent !== 'string') return;
  const keys = Object.keys(value);
  if (model === 'delta-alpb' && keys.every(key => key === 'model' || key === 'solvent') && supportsXtbAlpb('gfn2', solvent))
    return { model, solvent };
  if (model !== 'anysolv' || keys.some(key => key !== 'model' && key !== 'solvent' && key !== 'descriptors')) return;
  const templateName = anySolvTemplateName(solvent);
  if (!templateName) return;
  if (descriptors === undefined) return { model, solvent: solvent.trim() };
  const template = ANYSOLV_TEMPLATES[templateName];
  if (!Array.isArray(descriptors) || descriptors.length !== template.length ||
    !template.every((original, index) => index === ANYSOLV_EPSILON_INDEX
      ? Number.isFinite(descriptors[index]) && descriptors[index] > 0
      : descriptors[index] === original)) return;
  return { model, solvent: solvent.trim(), descriptors: [...descriptors] as AnySolvDescriptors };
}

export function appliedNetSolvation(value: NetSolvation | undefined): NetSolvation | undefined {
  if (value === undefined) return;
  const checked = checkedNetSolvation(value);
  if (!checked) throw Error('AnySolv 需要有效的溶剂模板和七项 SMD 描述符，自定义相对介电常数须为有限正数。');
  if (checked.model === 'anysolv' && checked.descriptors === undefined)
    return { ...checked, descriptors: [...anySolvDescriptors(checked)!] as AnySolvDescriptors };
  return checked;
}

function anySolvDescriptors(value: Extract<NetSolvation, { model: 'anysolv' }>) {
  const template = anySolvTemplateName(value.solvent);
  return value.descriptors ?? (template === undefined ? undefined : ANYSOLV_TEMPLATES[template]);
}

function sameDescriptors(left: readonly number[] | undefined, right: unknown): boolean {
  return !!left && Array.isArray(right) && left.length === right.length &&
    left.every((value, index) => value === right[index]);
}

export function sameNetSolvation(left: SolvationIdentity | undefined, right: SolvationIdentity | undefined): boolean {
  if (left?.model !== right?.model || left?.solvent !== right?.solvent) return false;
  if (left?.model === 'anysolv' && right?.model === 'anysolv')
    return sameDescriptors(anySolvDescriptors(left), anySolvDescriptors(right));
  return true;
}

export function matchesNetSolvationEvidence(
  request: SolvationIdentity | undefined, evidence: unknown, primaryDevice?: 'cpu' | 'gpu',
): boolean {
  if (request === undefined) return evidence === undefined || evidence === null;
  if (!evidence || typeof evidence !== 'object') return false;
  const observed = evidence as { method?: unknown; solvent?: unknown; descriptors?: unknown; correctionDevice?: unknown };
  if (observed.method !== request.model || observed.solvent !== request.solvent) return false;
  if (primaryDevice !== undefined && request.model !== 'alpb') {
    const expected = request.model === 'delta-alpb' || primaryDevice === 'cpu' ? 'cpu' : 'cuda';
    if (observed.correctionDevice !== expected) return false;
  }
  if (request.model !== 'anysolv') return observed.descriptors === undefined;
  return sameDescriptors(anySolvDescriptors(request), observed.descriptors);
}

export function netSolvationLabel(evidence: unknown): string | undefined {
  if (!evidence || typeof evidence !== 'object') return;
  const { method, solvent, descriptors, correctionDevice } = evidence as {
    method?: unknown; solvent?: unknown; descriptors?: unknown; correctionDevice?: unknown;
  };
  if (typeof solvent !== 'string') return;
  const device = correctionDevice === 'cpu' ? ' · CPU' : correctionDevice === 'cuda' ? ' · GPU' : '';
  if (method === 'delta-alpb') return `Δ-ALPB · ${solvent}${device}`;
  if (method !== 'anysolv') return;
  const template = anySolvTemplateName(solvent);
  const epsilon = Array.isArray(descriptors) ? descriptors[ANYSOLV_EPSILON_INDEX] : undefined;
  const custom = Number.isFinite(epsilon) && (!template || epsilon !== ANYSOLV_TEMPLATES[template][ANYSOLV_EPSILON_INDEX]);
  return `AnySolv · ${solvent}${custom ? ` · ε = ${epsilon}` : ''}${device}`;
}
