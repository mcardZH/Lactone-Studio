import type { SurfaceGrid, SurfaceLengthUnit, SurfaceScalarField } from '../surface-contracts';
import { convertGridPosition, resolveCubeGridPeriodicity, type CubeGridPeriodicity } from './grid-geometry';
import { assertResultNotAborted } from '../contracts';

export interface GridIntegral {
  total: number | null;
  positive: number | null;
  negative: number | null;
  unit: string | null;
  validNodes: number;
  domainNodes: number;
  /** Closed periodic endpoints are represented by the first point only. */
  axisNodes: [number, number, number];
}

export interface GridIntegralBalance {
  method: 'voxel-sum';
  operands: { alias: string; fieldId: string; integral: GridIntegral }[];
  result: GridIntegral;
}

export function densityVolumeUnit(unit: string | null): SurfaceLengthUnit | null {
  const match = /^e\/(bohr|å|angstrom)(?:\^3|³)$/i.exec(unit?.trim() ?? '');
  return !match ? null : match[1].toLowerCase() === 'bohr' ? 'bohr' : 'angstrom';
}

export function cubeIntegralUnits(unit: string | null, coordinateUnit: SurfaceLengthUnit) {
  const densityUnit = densityVolumeUnit(unit), lengthUnit = densityUnit ?? coordinateUnit;
  const length = lengthUnit === 'bohr' ? 'bohr' : 'Å';
  const area = length + '²', volume = length + '³';
  return { lengthUnit, area, volume,
    planeIntegral: !unit ? null : densityUnit ? 'e/' + length : unit === '1' ? area : unit + '·' + area,
    volumeIntegral: !unit ? null : densityUnit ? 'e' : unit === '1' ? volume : unit + '·' + volume };
}

export function cubeVolumeElement(grid: SurfaceGrid, unit: SurfaceLengthUnit) {
  const [a, b, c] = grid.axes.map(axis => convertGridPosition(axis, grid.coordinateUnit, unit));
  return Math.abs(a[0] * (b[1] * c[2] - b[2] * c[1])
    + a[1] * (b[2] * c[0] - b[0] * c[2]) + a[2] * (b[0] * c[1] - b[1] * c[0]));
}

/** Compensated, signed sum shared by voxel selection and regular integration. */
export function cubeVoxelSum() {
  let positive = 0, negative = 0, total = 0, correction = 0;
  return {
    add(value: number) {
      if (value > 0) positive += value;
      else negative += value;
      const sum = total + value;
      correction += Math.abs(total) >= Math.abs(value) ? (total - sum) + value : (value - sum) + total;
      total = sum;
    },
    values(volume: number, count: number) {
      const finite = (v: number) => count && Number.isFinite(v) ? v : null;
      return { total:finite((total + correction) * volume), positive:finite(positive * volume), negative:finite(negative * volume) };
    },
  };
}

// Native grid integration uses one volume element per sample. When a known
// periodic axis duplicates its endpoint, visit that endpoint only once.
export async function integrateCubeField(field: SurfaceScalarField, unit: string | null, options: {
  periods?: readonly (number | null)[]; signal?: AbortSignal;
} = {}): Promise<GridIntegral> {
  const grid = field.grid, dimensions = grid.dimensions;
  const [nx, ny, nz] = dimensions.map((n, i) => options.periods?.[i] ?? n);
  const units = cubeIntegralUnits(unit, grid.coordinateUnit);
  const volume = cubeVolumeElement(grid, units.lengthUnit);
  const integral: GridIntegral = { total: null, positive: null, negative: null,
    unit: units.volumeIntegral,
    validNodes: 0, domainNodes: nx * ny * nz, axisNodes: [nx, ny, nz] };
  assertResultNotAborted(options.signal);
  if (field.validDomain.kind === 'unknown') return integral;
  const mask = field.validDomain.kind === 'node-mask' ? field.validDomain.mask : undefined;
  const sum = cubeVoxelSum();
  let lastYield = performance.now();
  for (let x = 0; x < nx; x++) for (let y = 0; y < ny; y++) {
    const start = (x * dimensions[1] + y) * dimensions[2];
    for (let z = 0; z < nz; z++) {
      if ((z & 8191) === 0 && performance.now() - lastYield >= 12) {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        assertResultNotAborted(options.signal);
        lastYield = performance.now();
      }
      const i = start + z;
      if (mask && !mask[i]) continue;
      const value = field.values[i];
      sum.add(value);
      integral.validNodes++;
    }
  }
  return { ...integral, ...sum.values(volume, integral.validNodes) };
}

const sourceIntegrals = new WeakMap<Float64Array, Map<string, { domain: SurfaceScalarField['validDomain']; value: GridIntegral }>>();

export async function cubeSourceIntegral(field: SurfaceScalarField, unit: string | null, periodic?: CubeGridPeriodicity, signal?: AbortSignal) {
  const periods = periodic && resolveCubeGridPeriodicity(field, periodic);
  const key = JSON.stringify([unit, field.grid.axes, field.grid.dimensions, field.grid.coordinateUnit, periods]);
  const cache = sourceIntegrals.get(field.values);
  const prior = cache?.get(key);
  if (prior && prior.domain === field.validDomain) return prior.value;
  const value = await integrateCubeField(field, unit, { periods, signal });
  const next = cache ?? new Map();
  next.set(key, { domain: field.validDomain, value });
  sourceIntegrals.set(field.values, next);
  return value;
}
