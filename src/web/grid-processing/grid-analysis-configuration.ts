import type { Vector3 } from '../../core/types';
import type { SurfaceLengthUnit } from '../../results/surface-contracts';

export interface GridValueRange { min?: number; max?: number }

export type GridRegionDefinition =
  | { kind: 'all' }
  | { kind: 'box'; min: Vector3; max: Vector3 }
  | { kind: 'slab'; normal: Vector3; from: number; to: number }
  | { kind: 'atoms'; atomIndices: number[]; radius: number };

export interface GridRegionSettings {
  region: GridRegionDefinition;
  coordinateUnit?: SurfaceLengthUnit;
  valueRange?: GridValueRange;
  secondaryRange?: GridValueRange;
  histogram?: GridValueRange & { bins: number };
  createMask?: boolean;
}

export type GridCumulativeDirection = (
  | { kind: 'cell'; axis: 0 | 1 | 2 }
  | { kind: 'axis'; axis: 0 | 1 | 2 }
  | { kind: 'atoms' | 'line-fit' | 'plane-fit'; atomIndices: number[] }
  | { kind: 'principal'; axis: 0 | 1 | 2; atomIndices?: number[] }
  | { kind: 'vector'; vector:Vector3 }
  | { kind: 'plane'; planeId?:string }
) & { flip?:boolean };

export function gridCumulativeUsesAtoms(direction?:GridCumulativeDirection) {
  return direction?.kind==='atoms'||direction?.kind==='line-fit'||direction?.kind==='plane-fit'||direction?.kind==='principal';
}

export function gridCumulativeDirectionReady(direction:GridCumulativeDirection) {
  if (direction.kind==='atoms') return direction.atomIndices.length===2;
  if (direction.kind==='line-fit') return direction.atomIndices.length>=2;
  if (direction.kind==='plane-fit') return direction.atomIndices.length>=3;
  if (direction.kind==='plane') return !!direction.planeId;
  return true;
}

export interface GridCumulativeSettings {
  direction: GridCumulativeDirection;
  coordinateUnit?: SurfaceLengthUnit;
  from?: number;
  to?: number;
  step?: number;
  reference?: number;
}

export interface GridBasinSettings { merge?: { relativeDifferencePercent?: number; distanceMultiplier?: number } }
export const gridTopologyPointTypes = ['attractor','bond','ring','cage'] as const;
export type GridTopologyPointType = typeof gridTopologyPointTypes[number];
export interface GridTopologySettings {
  materialId?: string;
  atomIndices?: number[];
  pointTypes?: GridTopologyPointType[];
  pathPitchBohr?: number;
}

export type GridAnalysisCaptureKey = 'region-centers' | 'cumulative-direction' | 'topology-seeds';

export const defaultGridRegion: GridRegionSettings = {
  region: { kind: 'all' }, coordinateUnit: 'angstrom', histogram: { bins: 50 },
};

const isVector = (value: unknown): value is Vector3 => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
const isAtomList = (value: unknown): value is number[] => Array.isArray(value) &&
  value.every(index => Number.isSafeInteger(index) && index > 0) && new Set(value).size === value.length;
const isUnit = (unit: unknown) => unit === undefined || unit === 'angstrom' || unit === 'bohr';
const isOptionalNumber = (value: unknown): value is number | undefined => value === undefined || Number.isFinite(value);
const optionalPositive = (value: unknown) => isOptionalNumber(value) && (value === undefined || value > 0);
const isRange = (range: GridValueRange | undefined) => range === undefined || range != null &&
  isOptionalNumber(range.min) && isOptionalNumber(range.max) && (range.min === undefined || range.max === undefined || range.min <= range.max);

export function validGridRegion(settings: GridRegionSettings): boolean {
  const region = settings?.region;
  if (!region || !isUnit(settings.coordinateUnit) || !isRange(settings.valueRange) || !isRange(settings.secondaryRange) ||
    (settings.createMask !== undefined && typeof settings.createMask !== 'boolean')) return false;
  const histogram = settings.histogram;
  if (histogram !== undefined && (!histogram || !Number.isSafeInteger(histogram.bins) || histogram.bins < 1 || !isRange(histogram) ||
    (histogram.min !== undefined && histogram.min === histogram.max))) return false;
  switch (region.kind) {
    case 'all': return true;
    case 'box': return isVector(region.min) && isVector(region.max) && region.min.every((coordinate, axis) => coordinate < region.max[axis]);
    case 'slab': return isVector(region.normal) && Math.hypot(...region.normal) > 0 &&
      Number.isFinite(region.from) && Number.isFinite(region.to) && region.to > region.from;
    case 'atoms': return isAtomList(region.atomIndices) && Number.isFinite(region.radius) && region.radius > 0;
    default: return false;
  }
}

export function validGridCumulative(settings: GridCumulativeSettings): boolean {
  const direction = settings?.direction;
  if (!direction || direction.flip!==undefined && typeof direction.flip!=='boolean' || !isUnit(settings.coordinateUnit) || !optionalPositive(settings.step) ||
    ![settings.from,settings.to,settings.reference].every(isOptionalNumber)) return false;
  if (settings.from !== undefined && settings.to !== undefined && settings.to <= settings.from) return false;
  switch (direction.kind) {
    case 'axis': case 'cell': return [0,1,2].includes(direction.axis);
    case 'atoms': return isAtomList(direction.atomIndices) && direction.atomIndices.length <= 2;
    case 'line-fit': case 'plane-fit': return isAtomList(direction.atomIndices);
    case 'principal': return [0,1,2].includes(direction.axis) && (direction.atomIndices===undefined||isAtomList(direction.atomIndices));
    case 'vector': return isVector(direction.vector) && Math.hypot(...direction.vector)>0;
    case 'plane': return direction.planeId===undefined||typeof direction.planeId==='string'&&!!direction.planeId;
    default: return false;
  }
}

export function validGridBasin(settings: GridBasinSettings): boolean {
  const merge=settings?.merge;
  if (!settings || merge===null) return false;
  const percent=merge?.relativeDifferencePercent, distance=merge?.distanceMultiplier;
  return (percent===undefined || Number.isFinite(percent) && percent>=0 && percent<=100)
    && (distance===undefined || Number.isInteger(distance) && distance>=0 && distance<=2147483647);
}

export function validGridTopology(settings: GridTopologySettings): boolean {
  return !!settings && (settings.materialId === undefined || typeof settings.materialId === 'string' && settings.materialId.length > 0) &&
    (settings.atomIndices === undefined || isAtomList(settings.atomIndices)) &&
    (settings.pointTypes === undefined || Array.isArray(settings.pointTypes) && settings.pointTypes.every(type => gridTopologyPointTypes.includes(type))) &&
    optionalPositive(settings.pathPitchBohr);
}
