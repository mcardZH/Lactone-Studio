import { builderVector } from '../../core/builder-geometry';
import type { PeriodicCell, Vector3 } from '../../core/types';
import type { SurfaceGrid, SurfaceProvenance, SurfaceScalarField } from '../surface-contracts';
import {
  applyCubeGridRegistration, convertGridPosition, fitCubeGridRegistration, gridPoint, type CubeGridRegistration,
} from './grid-geometry';
import { identityCubeRigidPose, cubeRigidPoint, rotateCubeVector, type CubeRigidPose } from './grid-rigid-pose';

export type CubeRigidPair = CubeGridRegistration['pairs'][number];
type Matrix = SurfaceGrid['axes'];
const zero: Vector3 = [0, 0, 0];
const { add, scale, sub: subtract } = builderVector;

export { identityCubeRigidPose, cubeRigidPoint, translateCubeRigidPose, rotateCubeRigidPose, rotateCubeRigidPoseByMatrix } from './grid-rigid-pose';
export type { CubeRigidPose } from './grid-rigid-pose';
function cubeRigidAtom(field: SurfaceScalarField, index: number) {
  const atom = field.atoms[index - 1];
  if (!Number.isSafeInteger(index) || index < 1 || atom?.sourceIndex !== index || atom.atomicNumber < 1) {
    throw Error('CUB 几何变换的原子序号没有对应真实元素。');
  }
  return atom;
}

export function cubeRigidAtomPosition(field: SurfaceScalarField, index: number): Vector3 {
  return convertGridPosition(cubeRigidAtom(field, index).position, field.grid.coordinateUnit, 'angstrom');
}

export function gridRigidCenterAngstrom(field: SurfaceScalarField): Vector3 {
  const { grid } = field;
  let sum = zero;
  let count = 0;
  for (const atom of field.atoms) {
    if (atom.atomicNumber > 0) {
      sum = add(sum, atom.position);
      count++;
    }
  }
  const [i, j, k] = grid.dimensions.map(size => (size - 1) / 2);
  const center = count ? scale(sum, 1 / count) : gridPoint(grid, i, j, k);
  return convertGridPosition(center, grid.coordinateUnit, 'angstrom');
}

function fitResiduals(source: readonly Vector3[], target: readonly Vector3[], pose: CubeRigidPose) {
  const distances = source.map((p, index) => Math.hypot(...subtract(cubeRigidPoint(pose, p), target[index])));
  const max = distances.reduce((largest, value) => Math.max(largest, value), 0);
  return { max, rmsd: max ? max * Math.sqrt(distances.reduce((sum, value) => sum + (value / max) ** 2 / distances.length, 0)) : 0 };
}

export function fitCubeRigidPose(source: SurfaceScalarField, target: SurfaceScalarField, pairs: readonly CubeRigidPair[],
  beforePose: CubeRigidPose = identityCubeRigidPose()) {
  const registration = fitCubeGridRegistration(source, target, pairs.map(pair => pair.sourceIndex), pairs.map(pair => pair.targetIndex));
  const moving = pairs.map(pair => cubeRigidAtomPosition(source, pair.sourceIndex));
  const reference = pairs.map(pair => cubeRigidAtomPosition(target, pair.targetIndex));
  const beforeRmsdAngstrom = fitResiduals(moving, reference, beforePose).rmsd;
  return { registration, beforeRmsdAngstrom };
}

export function previewCubeRigidField(field: SurfaceScalarField, pose: CubeRigidPose): SurfaceScalarField {
  const source = { id: field.id, revision: field.source.revision };
  return applyCubeGridRegistration(field, { source, target: source, transform: pose, pairs: [], rmsdAngstrom: 0, maxDeviationAngstrom: 0 });
}

export function cubeRigidCell(cell: PeriodicCell, pose: CubeRigidPose): PeriodicCell {
  const vectors = cell.vectors.map(vector => rotateCubeVector(pose.rotation, vector)) as Matrix;
  return { ...cell, vectors, origin: cubeRigidPoint(pose, cell.origin ?? zero) };
}

export type CubeRigidDerivation = {
  name: string;
  target?: SurfaceScalarField;
  sourceMaterialId?: string;
  targetMaterialId?: string;
  pairs?: readonly CubeRigidPair[];
  fit?: { beforeRmsdAngstrom: number; rmsdAngstrom: number; maxDeviationAngstrom: number };
  cell?: PeriodicCell;
};

export function deriveCubeRigidField(source: SurfaceScalarField, pose: CubeRigidPose, options: CubeRigidDerivation) {
  const { target, fit, sourceMaterialId, targetMaterialId } = options;
  const moved = previewCubeRigidField(source, pose);
  const name = options.name.trim();
  if (!name) throw Error('请填写变换后 CUB 的名称。');
  const id = crypto.randomUUID();
  const cell = options.cell ? cubeRigidCell(options.cell, pose) : undefined;
  const pairs = options.pairs;
  const parameters: Record<string, string | number | boolean | readonly number[]> = {
    operation: 'cube-rigid-transform',
    sourceFieldId: source.id,
    sourceRevision: source.source.revision,
    rotationRowMajor: pose.rotation.flat(),
    translationAngstrom: pose.translationAngstrom,
  };
  if (target) {
    parameters.targetFieldId = target.id;
    parameters.targetRevision = target.source.revision;
  }
  if (sourceMaterialId) parameters.sourceMaterialId = sourceMaterialId;
  if (targetMaterialId) parameters.targetMaterialId = targetMaterialId;
  if (pairs?.length) parameters.pairIndices = pairs.flatMap(pair => [pair.sourceIndex, pair.targetIndex]);
  if (cell) parameters.rigidCell = JSON.stringify(cell);
  if (fit) {
    parameters.beforeRmsdAngstrom = fit.beforeRmsdAngstrom;
    parameters.fitRmsdAngstrom = fit.rmsdAngstrom;
    parameters.fitMaxDeviationAngstrom = fit.maxDeviationAngstrom;
    if (pairs?.length && target) {
      const moving = pairs.map(pair => cubeRigidAtomPosition(source, pair.sourceIndex));
      const reference = pairs.map(pair => cubeRigidAtomPosition(target, pair.targetIndex));
      const residuals = fitResiduals(moving, reference, pose);
      parameters.rmsdAngstrom = residuals.rmsd;
      parameters.maxDeviationAngstrom = residuals.max;
    }
  }
  const provenance: SurfaceProvenance = {
    backend: { name: 'Ester Studio CUB 几何变换', version: '1' },
    sourceIds: [source.source.id, ...(target ? [target.source.id] : [])],
    parameters, rawArtifacts: [], notices: [],
  };
  const field: SurfaceScalarField = {
    ...moved, id,
    source: {
      ...source.source, id, revision: id, kind: 'derived-cube', producer: 'ester-studio', name,
      comments: undefined, coordinateUnitEvidence: '原始坐标单位；物理格点按保手性的刚体变换移位。',
    },
  };
  return { field, provenance, cell };
}

export function readCubeRigidCell(provenance: SurfaceProvenance | undefined): PeriodicCell | undefined {
  const value = provenance?.parameters.rigidCell;
  if (typeof value !== 'string') return undefined;
  try {
    const cell = JSON.parse(value) as PeriodicCell | null;
    const vector = (items: unknown): items is Vector3 =>
      Array.isArray(items) && items.length === 3 && items.every(Number.isFinite);
    if (!cell || !Array.isArray(cell.vectors) || cell.vectors.length !== 3 || !cell.vectors.every(vector)
      || !Array.isArray(cell.pbc) || cell.pbc.length !== 3 || !cell.pbc.every(axis => typeof axis === 'boolean')
      || cell.origin !== undefined && !vector(cell.origin)) return undefined;
    return cell;
  } catch {
    return undefined;
  }
}
