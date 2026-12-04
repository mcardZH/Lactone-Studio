import type { Vector3 } from '../../core/types';
import { identityCubeRigidPose, type CubeRigidPose } from '../../results/grid-processing/grid-rigid';
import type { SurfaceScalarField } from '../../results/surface-contracts';
import type { GridViewportDragPhase } from './grid-view';

export interface GridRigidSettings {
  pose: CubeRigidPose;
  sourceIndices?: number[];
  targetIndices?: number[];
  fit?: {
    beforeRmsdAngstrom: number;
    rmsdAngstrom: number;
    maxDeviationAngstrom: number;
  };
}

export type GridRigidTransform =
  | {kind:'translate'; deltaAngstrom:Vector3}
  | {kind:'axis-angle'; axis:Vector3; degrees:number}
  | {kind:'matrix'; matrix:CubeRigidPose['rotation']};

export interface GridRigidOverlayState {
  settings: GridRigidSettings;
  moving: SurfaceScalarField;
  reference?: SurfaceScalarField;
  disabled?: boolean;
  onChange(settings: GridRigidSettings, phase: GridViewportDragPhase): void;
}

export function defaultGridRigidSettings(): GridRigidSettings {
  return {pose:identityCubeRigidPose()};
}

export function stripLegacyGridRigidSnap(settings:GridRigidSettings):GridRigidSettings {
  if (!settings || typeof settings !== 'object' ||
    !Object.hasOwn(settings,'snap') && !Object.hasOwn(settings,'anchor')) return settings;
  const clean:GridRigidSettings & {snap?:unknown;anchor?:unknown} = {...settings};
  delete clean.snap;
  delete clean.anchor;
  return clean;
}

export function orderedGridRigidIndices(indices:readonly number[]):number[] {
  return [...indices].sort((first,second)=>first-second);
}

function numberVector(value: unknown): value is Vector3 {
  return Array.isArray(value) && value.length===3 && value.every(item=>typeof item==='number' && Number.isFinite(item));
}

const ordinal = (value:unknown) => typeof value==='number' && Number.isSafeInteger(value) && value>0;
const optionalOrdinals = (value:unknown) => value===undefined ||
  Array.isArray(value) && value.every(ordinal) && new Set(value).size===value.length;

export function validGridRigidSettings(value: unknown): value is GridRigidSettings {
  if (!value || typeof value!=='object') return false;
  const {pose,fit,sourceIndices,targetIndices} = value as GridRigidSettings;
  if (!pose || !Array.isArray(pose.rotation) || pose.rotation.length!==3 ||
      !pose.rotation.every(numberVector) || !numberVector(pose.translationAngstrom)) return false;
  const [a,b,c] = pose.rotation;
  const tolerance=128*Number.EPSILON;
  const dot=(u:Vector3,v:Vector3)=>u[0]*v[0]+u[1]*v[1]+u[2]*v[2];
  const orthonormal=pose.rotation.every((u,i)=>pose.rotation.every((v,j)=>Math.abs(dot(u,v)-(i===j?1:0))<=tolerance));
  const determinant=a[0]*(b[1]*c[2]-b[2]*c[1])+a[1]*(b[2]*c[0]-b[0]*c[2])+a[2]*(b[0]*c[1]-b[1]*c[0]);
  return orthonormal && Math.abs(determinant-1)<=tolerance &&
    (fit===undefined || Boolean(fit && [fit.beforeRmsdAngstrom,fit.rmsdAngstrom,fit.maxDeviationAngstrom].every(item=>Number.isFinite(item)&&item>=0))) &&
    optionalOrdinals(sourceIndices) && optionalOrdinals(targetIndices);
}
