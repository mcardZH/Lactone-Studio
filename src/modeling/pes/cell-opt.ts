import type { Structure } from '../../core/types';
import { surfaceVacuumAxis } from '../../core/modeling/surface-cell';
export { surfaceVacuumAxis };

export const cellAxes = ['a', 'b', 'c'] as const;
export const cellAngles = ['alpha', 'beta', 'gamma'] as const;
export const cellOptPresets = ['full', 'lengths_only', 'slab_inplane', 'custom', 'isotropic'] as const;
export const cellOptOptimizers = ['relay', 'lbfgs', 'bfgs', 'fire2'] as const;
export const vacuumAxes = ['auto', ...cellAxes] as const;

export interface CellOptSettings {
  enabled: boolean;
  preset?: typeof cellOptPresets[number];
  vacuumAxis?: typeof vacuumAxes[number];
  fixAxes?: Array<typeof cellAxes[number]>;
  fixAngles?: Array<typeof cellAngles[number]>;
  targetPressureGpa?: number;
  optimizer?: typeof cellOptOptimizers[number];
}

export interface CellOptFrameFields {
  cell: Pick<NonNullable<Structure['cell']>, 'vectors' | 'pbc'>;
  latticeParams: Record<typeof cellAxes[number] | typeof cellAngles[number], number>;
  volumeAng3: number;
  pressureGpa: number;
  smaxGpa: number;
  enthalpyEv: number;
  fmaxEvAng: number;
}

const engines = new Set(['gfn1', 'gfn2', 'pet-mad-1.6-xs', 'pet-mad-1.6-s', 'orb-v3-omat', 'mace-mh1-omat-pbe', 'mace-mh1-oc20']);
export const supportsCellOpt = (method: string) => engines.has(method);
export function surfaceCellOptError(structure:Structure, method:string, settings?:CellOptSettings): string | undefined {
  if (!settings?.enabled || !structure.cell || structure.cell.pbc.every(Boolean)) return;
  const axis = surfaceVacuumAxis(structure);
  if (!axis || !supportsCellOpt(method) || method === 'gfn1' || method === 'gfn2')
    return '请使用固定晶胞。仅真空轴垂直于周期面的已确认二维结构可用支持解析应力的 NET 面内变晶。';
  if (validCellOpt(settings) && (settings.targetPressureGpa ?? 0) === 0 && !settings.fixAngles?.length) {
    if (settings.preset === 'slab_inplane' && settings.vacuumAxis === axis && !settings.fixAxes?.length) return;
    if (settings.preset === 'lengths_only' && settings.fixAxes?.length === 1 && settings.fixAxes[0] === axis
        && (!settings.vacuumAxis || settings.vacuumAxis === 'auto' || settings.vacuumAxis === axis)) return;
  }
  return `二维变晶须固定真空轴 ${axis}，仅允许零外压面内优化或仅优化面内边长。请重新选择或使用固定晶胞。`;
}
export const defaultCellOpt: Readonly<CellOptSettings> = {enabled:false,preset:'full',targetPressureGpa:0,optimizer:'relay'};

export function validCellOpt(value: unknown): value is CellOptSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as CellOptSettings;
  const member = (value: string | undefined, allowed: readonly string[]) => value === undefined || allowed.includes(value);
  const members = (value: unknown, allowed: readonly string[]) => value === undefined || Array.isArray(value)
    && new Set(value).size === value.length && value.every(item => allowed.includes(item));
  return Object.keys(row).every(key => ['enabled','preset','vacuumAxis','fixAxes','fixAngles','targetPressureGpa','optimizer'].includes(key))
    && typeof row.enabled === 'boolean' && member(row.preset,cellOptPresets) && member(row.vacuumAxis,vacuumAxes)
    && member(row.optimizer,cellOptOptimizers) && members(row.fixAxes,cellAxes) && members(row.fixAngles,cellAngles)
    && (row.targetPressureGpa === undefined || Number.isFinite(row.targetPressureGpa));
}
