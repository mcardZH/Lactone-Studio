import { builderRotate, builderVector } from '../../core/builder-geometry';
import type { Vector3 } from '../../core/types';
import type { CubeGridRegistration } from './grid-geometry';
import type { SurfaceGrid } from '../surface-contracts';

export type CubeRigidPose = CubeGridRegistration['transform'];
type Matrix = SurfaceGrid['axes'];
const { add, sub, cross, dot, scale } = builderVector;
const zero: Vector3 = [0, 0, 0];
const identity: Matrix = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
export const rotateCubeVector = (matrix: Matrix, vector: Vector3): Vector3 => [
  dot(matrix[0], vector), dot(matrix[1], vector), dot(matrix[2], vector),
];
const normalize = (vector: Vector3): Vector3 => scale(vector, 1 / Math.hypot(...vector));

function transpose([first, second, third]: Matrix): Matrix {
  return [[first[0], second[0], third[0]], [first[1], second[1], third[1]], [first[2], second[2], third[2]]];
}

function rightHandedFrame(first: Vector3, second: Vector3): Matrix {
  const x = normalize(first);
  const z = normalize(cross(x, second));
  return [x, cross(z, x), z];
}

function applyRotation(pose: CubeRigidPose, rotation: Matrix, pivot: Vector3): CubeRigidPose {
  const [first, second] = transpose(pose.rotation);
  return {
    rotation: transpose(rightHandedFrame(rotateCubeVector(rotation, first), rotateCubeVector(rotation, second))),
    translationAngstrom: add(pivot, rotateCubeVector(rotation, sub(pose.translationAngstrom, pivot))),
  };
}

export function identityCubeRigidPose(): CubeRigidPose {
  return { rotation: identity.map(row => [...row]) as Matrix, translationAngstrom: [0, 0, 0] };
}

export function cubeRigidPoint(pose: CubeRigidPose, pointAngstrom: Vector3): Vector3 {
  return add(rotateCubeVector(pose.rotation, pointAngstrom), pose.translationAngstrom);
}

export function translateCubeRigidPose(pose: CubeRigidPose, deltaAngstrom: Vector3): CubeRigidPose {
  return { ...pose, translationAngstrom: add(pose.translationAngstrom, deltaAngstrom) };
}

export function rotateCubeRigidPose(pose: CubeRigidPose, axis: Vector3, degrees: number, pivotAngstrom: Vector3): CubeRigidPose {
  const axisLength = Math.hypot(...axis);
  if (!(axisLength > 0) || !Number.isFinite(axisLength) || !Number.isFinite(degrees) || !pivotAngstrom.every(Number.isFinite)) {
    throw Error('CUB 旋转需要非零方向和有限角度、支点。');
  }
  const direction = scale(axis, 1 / axisLength);
  const angle = (degrees % 360) * Math.PI / 180;
  const columns = identity.map(column => builderRotate(column, zero, direction, angle)) as Matrix;
  return applyRotation(pose, transpose(columns), pivotAngstrom);
}

/** Apply a row-major Cartesian rotation about a fixed world point in Å. */
export function rotateCubeRigidPoseByMatrix(pose: CubeRigidPose, matrix: Matrix, pivotAngstrom: Vector3): CubeRigidPose {
  if (!Array.isArray(matrix) || matrix.length !== 3 || matrix.some(row =>
    !Array.isArray(row) || row.length !== 3 || !row.every(Number.isFinite)) || !pivotAngstrom.every(Number.isFinite)) {
    throw Error('CUB 旋转需要有限的 3 × 3 矩阵和旋转中心。');
  }
  // Allow the dot-product and determinant error from rounding entries to six decimals.
  const roundingTolerance = 3e-6;
  const [first, second, third] = matrix;
  if (matrix.some((row, i) => matrix.some((other, j) => Math.abs(dot(row, other) - Number(i === j)) > roundingTolerance)) ||
      Math.abs(dot(first, cross(second, third)) - 1) > roundingTolerance) {
    throw Error('旋转矩阵须正交，且行列式须为 +1。');
  }
  return applyRotation(pose, rightHandedFrame(first, second), pivotAngstrom);
}
