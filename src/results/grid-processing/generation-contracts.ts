import type { PeriodicCell, Vector3 } from '../../core/types';
import type { SurfaceContext, SurfaceCubeReceipt, SurfaceGrid, SurfaceProvenance, SurfaceStamp } from '../surface-contracts';

export type GridGenerationSource =
  | {kind: 'wavefunction'; text?: string; sourceToken?: string; name: string; sourceId: string; sourceRevision: string; context: SurfaceContext}
  | {kind: 'structure'; atoms: readonly {element: string; position: Vector3}[]; cell?: Pick<PeriodicCell,'vectors'|'origin'|'pbc'>; context: SurfaceContext};

export type GridGenerationGrid =
  | {mode: 'low' | 'medium' | 'high'}
  | {mode: 'dimensions'; dimensions: Vector3}
  | {mode: 'spacing'; spacingBohr: number}
  | {mode: 'box'; originBohr: Vector3; spacingBohr: Vector3; dimensions: Vector3}
  | {mode: 'periodic-cell'; spacingBohr: number; originBohr?: Vector3}
  | {mode: 'reference'; fieldId: string};

export type GridNativeGrid = Exclude<GridGenerationGrid, {mode: 'reference'}>
  | {mode: 'reference'; fieldId: string; geometry: SurfaceGrid};

export const gridInteractionFunctionNumbers = [1, 2, 4, 5, 10, -10, 11] as const;

export type GridNativeCubeRequest =
  | {route: 'native'; recipe: 'dual-function'; options: {firstFunction: number; secondFunction: number; firstOrbital?: number; secondOrbital?: number}}
  | {route: 'native'; recipe: 'surface-grid'; options: {isovalue: number; spacingBohr: number; mapping: 'none' | 'esp' | 'alie'}}
  | {route: 'native'; recipe: 'ow-fukui'; options: {deltaHartree: number}}
  | {route: 'native'; recipe: 'vdw-components'; options: {probeAtomicNumber: number}}
  | {route: 'native'; recipe: 'free-volume'; options: {originAngstrom: Vector3; lengthsAngstrom: Vector3; spacingAngstrom: number; radiusScale?: number; smooth?: boolean; closeBoundary?: boolean}};

export type GridFunctionRequest =
  | {route: 'main5'; function: number; options?: {orbital?: string; lengthBohr?: number; edrExpansion?: Vector3; referenceBohr?: Vector3; sourceMode?: 1 | 2; probeAtomicNumber?: number; userFunction?: number}}
  | {route: 'interaction'; function: typeof gridInteractionFunctionNumbers[number]; options?: {fragments: number[][]}}
  | {route: 'orbitals'; options: {orbitals: string; output?: 'separate' | 'combined'}}
  | GridNativeCubeRequest
  | {route: 'custom'; label: string; beforeGrid: string[]; afterGrid: string[]; outputs: string[]; useGrid: boolean; valueUnit?: string; fullGrid?: boolean;
      catalogueId?: string; workFiles?: string[]};

export interface GridGenerationParameters {functions: GridFunctionRequest[]; grid: GridGenerationGrid}
export interface GridGenerationAttachment {
  /** Working basename supplied to the native recipe, independent of the original file name. */
  name: string;
  /** Exact already-open material owned by the current window. */
  sourceToken: string;
  sourceRevision: string;
  /** Native fixed lookup of atomic wavefunctions. */
  folder?: 'atomwfn';
}
export type GridRecipeAttachment = string | { materialId: string; fileName?: string; folder?: 'atomwfn' };
export const gridRecipeAttachmentId = (input: GridRecipeAttachment) => typeof input === 'string' ? input : input.materialId;
export interface GridGenerationNativeRequest {
  stamp: SurfaceStamp; function: GridFunctionRequest; grid: GridNativeGrid;
  attachments?: readonly GridGenerationAttachment[];
}
export interface GridGenerationNativeResult {
  stamp: SurfaceStamp;
  cubes: SurfaceCubeReceipt[];
  provenance: SurfaceProvenance;
  missingOutputs?: readonly string[];
  nativeExitCode?: number;
}
export interface GridGenerationSessionInfo {sessionId: string; family: 'grid'; context: SurfaceContext}
