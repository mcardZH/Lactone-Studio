import type { Vector3 } from '../../core/types';
import { BOHR_TO_ANGSTROM } from '../../core/orca/assets';
import { superposeViewAtoms } from '../../modeling/view-superposition';
import type { CubeAtom, SurfaceGrid, SurfaceLengthUnit, SurfaceScalarField } from '../surface-contracts';

type Axes = SurfaceGrid['axes'];
export const gridDot = (a: Vector3, b: Vector3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vector3, b: Vector3): Vector3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const subtract = (a: Vector3, b: Vector3): Vector3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (v: Vector3, n: number): Vector3 => [v[0] * n, v[1] * n, v[2] * n];
const finiteVector = (value: Vector3): boolean => value.length === 3 && value.every(Number.isFinite);
const lengthUnit = (value: SurfaceLengthUnit) => value === 'bohr' || value === 'angstrom';

function lengthScale(from: SurfaceLengthUnit, to: SurfaceLengthUnit): number {
  if (!lengthUnit(from) || !lengthUnit(to)) throw Error('格点坐标单位无效。');
  return from === to ? 1 : from === 'bohr' ? BOHR_TO_ANGSTROM : 1 / BOHR_TO_ANGSTROM;
}

export function convertGridPosition(position: Vector3, from: SurfaceLengthUnit, to: SurfaceLengthUnit): Vector3 {
  return scale(position, lengthScale(from, to));
}

export function gridPoint(grid: SurfaceGrid, i: number, j: number, k: number): Vector3 {
  const { origin, axes: [a, b, c] } = grid;
  return [
    origin[0] + a[0] * i + b[0] * j + c[0] * k,
    origin[1] + a[1] * i + b[1] * j + c[1] * k,
    origin[2] + a[2] * i + b[2] * j + c[2] * k,
  ];
}

export function gridCorners(grid: SurfaceGrid): Vector3[] {
  const [i, j, k] = grid.dimensions.map(n => n - 1);
  return Array.from({ length: 8 }, (_, n) => gridPoint(grid, n & 1 ? i : 0, n & 2 ? j : 0, n & 4 ? k : 0));
}

/** Rows of the elementwise inverse of the matrix of Cartesian step columns. */
export function inverseGridAxes(axes: Axes): Axes {
  const lengths = axes.map(axis => Math.hypot(...axis));
  const [a, b, c] = axes.map((axis, i) => axis.map(value => value / lengths[i]) as Vector3);
  const rows = [cross(b, c), cross(c, a), cross(a, b)];
  const det = gridDot(a, rows[0]);
  const inverse = rows.map((row, i) => row.map(value => (value / det) / lengths[i]) as Vector3) as Axes;
  if (!inverse.every(finiteVector)) throw Error('格点仿射步进向量退化或不可逆。');
  return inverse;
}

export function affineGridIndex(grid: SurfaceGrid): (position: Vector3) => Vector3 {
  const [a, b, c] = inverseGridAxes(grid.axes);
  return position => {
    const local = subtract(position, grid.origin);
    return [gridDot(a, local), gridDot(b, local), gridDot(c, local)];
  };
}

export function cubeGridPointCount(grid: SurfaceGrid): number {
  const { origin, axes, dimensions, coordinateUnit, ordering } = grid;
  if (!lengthUnit(coordinateUnit) || ordering !== 'z-fastest' || !finiteVector(origin) || axes.length !== 3 || !axes.every(finiteVector)
    || dimensions.length !== 3 || dimensions.some(n => !Number.isSafeInteger(n) || n < 1)) throw Error('CUB 格点坐标、轴或尺寸无效。');
  const count = dimensions[0] * dimensions[1] * dimensions[2];
  if (!Number.isSafeInteger(count)) throw Error('CUB 格点总数超出精确整数范围。');
  inverseGridAxes(axes);
  return count;
}

const verifiedValues = new WeakSet<Float64Array>();
const verifiedMasks = new WeakSet<Uint8Array>();

/** Advanced Cube may contain no atoms, dummy centers, or a one-sample axis. */
export function validateCubeSamplingField(field: SurfaceScalarField): void {
  const count = cubeGridPointCount(field.grid);
  if (!(field.values instanceof Float64Array) || field.values.length !== count) throw Error('CUB 格点样值数量与头部尺寸不一致。');
  if (!verifiedValues.has(field.values)) {
    const { values } = field;
    for (let i = 0; i < values.length; i++) {
      if (!Number.isFinite(values[i])) throw Error('CUB 格点含非有限样值。');
    }
    verifiedValues.add(values);
  }
  if (field.validDomain.kind === 'node-mask') {
    const { mask } = field.validDomain;
    if (!(mask instanceof Uint8Array) || mask.length !== count) throw Error('CUB 有效域掩码大小与格点不一致。');
    if (!verifiedMasks.has(mask)) {
      for (let i = 0; i < mask.length; i++) {
        if (mask[i] > 1) throw Error('CUB 有效域掩码必须由 0 或 1 组成。');
      }
      verifiedMasks.add(mask);
    }
  } else if (field.validDomain.kind !== 'full-grid' && field.validDomain.kind !== 'unknown') {
    throw Error('CUB 有效域记录无效。');
  }
  const validRadius = (value: number) => Number.isFinite(value) && value >= 0;
  const validIntervals = (value: Vector3) => value.length === 3 && value.every(validRadius);
  const { precision, atoms } = field;
  if (atoms.some((atom, i) => atom.sourceIndex !== i + 1 || !Number.isSafeInteger(atom.atomicNumber)
    || atom.atomicNumber < 0 || atom.atomicNumber > 118 || !Number.isFinite(atom.nuclearCharge) || !finiteVector(atom.position))) {
    throw Error('CUB 原子序号、元素、有效核电荷或坐标无效。');
  }
  if (!validIntervals(precision.origin) || precision.axes.length !== 3 || !precision.axes.every(validIntervals)
    || precision.atomCoordinates.length !== atoms.length || !precision.atomCoordinates.every(validIntervals)
    || precision.nuclearCharges && (precision.nuclearCharges.length !== atoms.length || !precision.nuclearCharges.every(validRadius))) {
    throw Error('CUB 原点、步进或原子坐标的精度记录无效。');
  }
}

export interface CubeGridPeriodicity {
  /** Confirmed physical cell vectors paired with source grid axes. */
  vectors: Axes;
  coordinateUnit: SurfaceLengthUnit;
  periodic?: readonly [boolean, boolean, boolean];
  evidence: string;
}

type Periods = [number | null, number | null, number | null];

/** A repeated endpoint uses period n-1, a half-open cell uses n.
 * A truncated or noncommensurate grid has no proven seam for interpolation. */
export function resolveCubeGridPeriodicity(field: SurfaceScalarField, cell: CubeGridPeriodicity): Periods {
  const { grid, precision } = field;
  if (!cell.evidence.trim() || !lengthUnit(cell.coordinateUnit) || cell.vectors.length !== 3 || !cell.vectors.every(finiteVector)
    || cell.periodic && (cell.periodic.length !== 3 || cell.periodic.some(value => typeof value !== 'boolean'))) {
    throw Error('跨胞取样需要明确晶胞矢量、坐标单位和来源依据。');
  }
  const resolved: Periods = [null, null, null];
  for (let axis = 0; axis < 3; axis++) {
    if (cell.periodic?.[axis] === false) continue;
    const vector = convertGridPosition(cell.vectors[axis], cell.coordinateUnit, grid.coordinateUnit);
    if (!finiteVector(vector) || Math.hypot(...vector) === 0) throw Error('周期方向需要非零的有限晶胞向量。');
    const step = grid.axes[axis];
    const sign = gridDot(vector, step) < 0 ? -1 : 1;
    const samePeriod = (count: number, includePrintInterval: boolean) => step.every((value, component) => {
      const expected = sign * count * value;
      const roundoff = 32 * Number.EPSILON * Math.max(Math.abs(expected), Math.abs(vector[component]));
      const printed = includePrintInterval ? count * precision.axes[axis][component] : 0;
      return Number.isFinite(expected) && Math.abs(vector[component] - expected) <= printed + roundoff;
    });
    const count = grid.dimensions[axis];
    const candidates = [count, count - 1].filter(n => n > 0);
    const tightMatches = candidates.filter(n => samePeriod(n, false));
    const matches = tightMatches.length ? tightMatches : candidates.filter(n => samePeriod(n, true));
    if (matches.length !== 1) throw Error('确认的晶胞向量无法唯一对应完整格点周期，请检查该方向的步进、尺寸和端点。');
    resolved[axis] = matches[0];
  }
  return resolved;
}

type CellNodes = { lower: Vector3; upper: Vector3; fraction: Vector3 };

/** The legacy surface workflow requires the complete interpolation stencil.
 * Advanced Cube sampling only requires nodes with nonzero weight. */
export function createGridCellInterpolator(field: SurfaceScalarField, requireAllStencilNodes: boolean) {
  const { values, validDomain, grid: { dimensions: [, ny, nz] } } = field;
  if (validDomain.kind === 'unknown') return () => null;
  const mask = validDomain.kind === 'node-mask' ? validDomain.mask : null;
  return ({ lower, upper, fraction }: CellNodes): number | null => {
    if (!requireAllStencilNodes && fraction[0] === 0 && fraction[1] === 0 && fraction[2] === 0) {
      const index = (lower[0] * ny + lower[1]) * nz + lower[2];
      return mask && mask[index] !== 1 ? null : values[index];
    }
    let result = 0;
    for (let x = 0; x < 2; x++) {
      const i = x ? upper[0] : lower[0], wx = x ? fraction[0] : 1 - fraction[0];
      if (!requireAllStencilNodes && wx === 0) continue;
      for (let y = 0; y < 2; y++) {
        const j = y ? upper[1] : lower[1], wy = y ? fraction[1] : 1 - fraction[1];
        if (!requireAllStencilNodes && wy === 0) continue;
        const offset = (i * ny + j) * nz;
        const hi = fraction[2], lo = 1 - hi;
        if (requireAllStencilNodes || lo !== 0) {
          const index = offset + lower[2];
          if (mask && mask[index] !== 1) return null;
          result += values[index] * wx * wy * lo;
        }
        if (requireAllStencilNodes || hi !== 0) {
          const index = offset + upper[2];
          if (mask && mask[index] !== 1) return null;
          result += values[index] * wx * wy * hi;
        }
      }
    }
    return Number.isFinite(result) ? result : null;
  };
}

/** undefined marks points outside source geometry. null marks an in-domain
 * position with insufficient known values. Coordinates use the field's unit. */
export function createCubeGridSampler(field: SurfaceScalarField, options: { periodic?: CubeGridPeriodicity } = {}): (position: Vector3) => number | null | undefined {
  const sample = createCubeGridCartesianSampler(field, options);
  return position => position.length === 3 ? sample(position[0], position[1], position[2]) : undefined;
}

/** Scalar arguments let bulk consumers avoid point arrays and repeated unit conversions. */
export function createCubeGridCartesianSampler(
  field: SurfaceScalarField, options: { periodic?: CubeGridPeriodicity; coordinateUnit?: SurfaceLengthUnit } = {},
): (x: number, y: number, z: number) => number | null | undefined {
  validateCubeSamplingField(field);
  const { origin: [ox, oy, oz], dimensions, axes, coordinateUnit } = field.grid;
  const inputScale = lengthScale(options.coordinateUnit ?? coordinateUnit, coordinateUnit);
  const inverse = inverseGridAxes(axes);
  const inverseMagnitudes = inverse.map(row => row.map(Math.abs) as Vector3);
  const [absOx, absOy, absOz] = [Math.abs(ox), Math.abs(oy), Math.abs(oz)];
  const periods = options.periodic ? resolveCubeGridPeriodicity(field, options.periodic) : [null, null, null];
  const interpolate = createGridCellInterpolator(field, false);
  const lower: Vector3 = [0, 0, 0], upper: Vector3 = [0, 0, 0], fraction: Vector3 = [0, 0, 0];
  const cell = { lower, upper, fraction };

  return (inputX, inputY, inputZ) => {
    const x = inputX * inputScale, y = inputY * inputScale, z = inputZ * inputScale;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return undefined;
    const dx = x - ox, dy = y - oy, dz = z - oz;
    for (let axis = 0; axis < 3; axis++) {
      const row = inverse[axis], period = periods[axis], size = dimensions[axis];
      const coordinate = row[0] * dx + row[1] * dy + row[2] * dz;
      if (!Number.isFinite(coordinate)) return undefined;
      // Snap only roundoff at exact lattice nodes, e.g. on a skewed face.
      const nearest = Math.round(coordinate);
      const distance = Math.abs(nearest - coordinate);
      let index = coordinate;
      if (distance === 0) {
        index = nearest;
      } else if (distance <= 0.125) {
        const absolute = inverseMagnitudes[axis];
        const roundoff = 16 * Number.EPSILON * Math.max(1, Math.abs(coordinate),
          absolute[0] * (Math.abs(x) + absOx) + absolute[1] * (Math.abs(y) + absOy) + absolute[2] * (Math.abs(z) + absOz));
        if (distance <= roundoff) index = nearest;
      }
      if (period !== null) {
        if (index < 0 || index > period || period === size && index === size) {
          index %= period;
          if (index < 0) index += period;
          if (index === period) index = 0;
        }
      } else if (index < 0 || index > size - 1) {
        return undefined;
      }
      // Keep the printed endpoint whenever the request is inside a closed
      // cell, including at the exact source boundary.
      lower[axis] = Math.min(Math.floor(index), size - 1);
      upper[axis] = lower[axis] + 1 === size ? (period === size ? 0 : lower[axis]) : lower[axis] + 1;
      fraction[axis] = index - lower[axis];
    }
    return interpolate(cell);
  };
}

export interface CubeGridRegistration {
  source: Pick<SurfaceScalarField, 'id'> & { revision: string };
  target: Pick<SurfaceScalarField, 'id'> & { revision: string };
  transform: { rotation: Axes; translationAngstrom: Vector3 };
  pairs: readonly { sourceIndex: number; targetIndex: number }[];
  rmsdAngstrom: number;
  maxDeviationAngstrom: number;
}

function asSuperpositionAtom(atom: CubeAtom, unit: SurfaceLengthUnit) {
  const [x, y, z] = convertGridPosition(atom.position, unit, 'angstrom');
  return { id: String(atom.sourceIndex), element: String(atom.atomicNumber), x, y, z };
}

const rotate = (r: Axes, p: Vector3): Vector3 => [gridDot(r[0], p), gridDot(r[1], p), gridDot(r[2], p)];

export function fitCubeGridRegistration(source: SurfaceScalarField, target: SurfaceScalarField, sourceIndices: readonly number[], targetIndices: readonly number[]): CubeGridRegistration {
  if (sourceIndices.length < 3 || sourceIndices.length !== targetIndices.length) throw Error('刚体配准至少需要三组一对一的非共线原子。');
  const select = (field: SurfaceScalarField, indices: readonly number[]) => indices.map(index => {
    const atom = field.atoms[index - 1];
    if (!Number.isSafeInteger(index) || !atom || atom.sourceIndex !== index || atom.atomicNumber === 0) throw Error('配准原子序号不存在或未对应真实元素。');
    return atom;
  });
  const moving = select(source, sourceIndices), reference = select(target, targetIndices);
  const fit = superposeViewAtoms({
    movingAtoms: moving.map(atom => asSuperpositionAtom(atom, source.grid.coordinateUnit)),
    referenceAtoms: reference.map(atom => asSuperpositionAtom(atom, target.grid.coordinateUnit)),
    pairs: sourceIndices.map((id, i) => ({ movingAtomId: String(id), referenceAtomId: String(targetIndices[i]) })),
    mappingConfirmed: true,
  });
  if (!fit.ok) throw Error(fit.issues.map(issue => issue.message).join(' '));
  if (fit.diagnostics.movingRank < 2 || fit.diagnostics.referenceRank < 2 || fit.diagnostics.rotationAmbiguous) {
    throw Error('对应原子无法唯一确定刚体旋转，请选择非共线的对应原子。');
  }
  const { rotation, translation } = fit.transform;
  const maxDeviationAngstrom = moving.reduce((worst, atom, i) => {
    const p = rotate(rotation, convertGridPosition(atom.position, source.grid.coordinateUnit, 'angstrom'));
    const q = convertGridPosition(reference[i].position, target.grid.coordinateUnit, 'angstrom');
    return Math.max(worst, Math.hypot(p[0] + translation[0] - q[0], p[1] + translation[1] - q[1], p[2] + translation[2] - q[2]));
  }, 0);
  return {
    source: { id: source.id, revision: source.source.revision },
    target: { id: target.id, revision: target.source.revision },
    transform: { rotation, translationAngstrom: translation },
    pairs: sourceIndices.map((sourceIndex, i) => ({ sourceIndex, targetIndex: targetIndices[i] })),
    rmsdAngstrom: fit.rmsd, maxDeviationAngstrom,
  };
}

/** Produce a positioned view. It borrows samples and mask and keeps the
 * raw-source identity. Persist the placement separately from the raw field. */
export function applyCubeGridRegistration(field: SurfaceScalarField, registration: CubeGridRegistration): SurfaceScalarField {
  if (field.id !== registration.source.id || field.source.revision !== registration.source.revision) throw Error('刚体配准与源场的身份或修订不一致。');
  const { rotation, translationAngstrom } = registration.transform;
  // Matrix orthonormality is checked at deserialization and MCP boundaries.
  const tolerance = 128 * Number.EPSILON;
  if (rotation.length !== 3 || !rotation.every(finiteVector) || !finiteVector(translationAngstrom)
    || rotation.some((row, i) => rotation.some((other, j) => Math.abs(gridDot(row, other) - (i === j ? 1 : 0)) > tolerance))
    || Math.abs(gridDot(rotation[0], cross(rotation[1], rotation[2])) - 1) > tolerance) throw Error('配准变换需要有限平移和保手性的正交旋转。');
  const translation = convertGridPosition(translationAngstrom, 'angstrom', field.grid.coordinateUnit);
  const direction = (point: Vector3): Vector3 => rotate(rotation, point);
  const transform = (point: Vector3): Vector3 => {
    const p = direction(point);
    return [p[0] + translation[0], p[1] + translation[1], p[2] + translation[2]];
  };
  const magnitudes = rotation.map(row => row.map(Math.abs) as Vector3) as Axes;
  const uncertainty = (radius: Vector3): Vector3 => rotate(magnitudes, radius);
  const { grid, precision } = field;
  return {
    ...field,
    grid: { ...grid, origin: transform(grid.origin), axes: grid.axes.map(direction) as Axes },
    atoms: field.atoms.map(atom => ({ ...atom, position: transform(atom.position) })),
    precision: {
      origin: uncertainty(precision.origin),
      axes: precision.axes.map(uncertainty) as Axes,
      atomCoordinates: precision.atomCoordinates.map(uncertainty),
      nuclearCharges: precision.nuclearCharges,
    },
  };
}

export function rotateCubeGridPeriodicity(cell: CubeGridPeriodicity, registration: CubeGridRegistration): CubeGridPeriodicity {
  return { ...cell, vectors: cell.vectors.map(vector => rotate(registration.transform.rotation, vector)) as Axes };
}
