import type { Vector3 } from '../../core/types';
import type { SurfaceContext, SurfaceCubeReceipt, SurfaceGrid, SurfaceProvenance, SurfaceStamp } from '../surface-contracts';

/** The producer must select the definition and coordinate unit from the exact
 * project field. The token points to an owned canonical scalar CUBE snapshot. */
export interface GridBasinCubeSource {
  kind: 'density-cube';
  sourceToken: string;
  sourceRevision: string;
  name: string;
  context: SurfaceContext;
  partitionFunction: 'electron-density'|'elf';
  coordinateUnit: SurfaceGrid['coordinateUnit'];
}

export interface GridBasinRequest {
  stamp: SurfaceStamp;
  periodicity?: 'isolated'|'xyz';
  merge?: { relativeDifferencePercent?: number; distanceMultiplier?: number };
}

export interface GridBasinAttractor {
  id: number;
  positionBohr: Vector3;
  value: number;
}

export interface GridBasinResult {
  kind: 'basins';
  stamp: SurfaceStamp;
  indexCube: SurfaceCubeReceipt;
  /** Native positive labels name attractors, never atom indices. */
  attractors: readonly GridBasinAttractor[];
  /** Aligned coordinates are reported separately from the raw CUBE artifact.
   * Isolated exports omit the outermost grid layer in each axial direction. */
  referenceGrid: SurfaceGrid;
  indexGrid: SurfaceGrid;
  indexOffset: Vector3;
  nativeCounts: {unassigned:number; boxBoundary:number; interbasin:number};
  labelCounts: readonly {id:number; count:number}[];
  provenance: SurfaceProvenance;
}

export type GridTopologyPointType = 'nuclear'|'bond'|'ring'|'cage';
export interface GridTopologyRequest {
  stamp: SurfaceStamp;
  /** Native 1-based wavefunction atom index. Seed individual selected nuclei
   * and all pair midpoints within this selection. Omit for the global search. */
  atomIndices?: readonly number[];
  /** Native path integration step, not a renderer interpolation interval. */
  pathPitchBohr?: number;
}

export interface GridTopologyPoint {
  id: number;
  type: GridTopologyPointType;
  positionBohr: Vector3;
  rho: number;
  laplacian: number;
  ellipticity?: number;
  /** Native reported corresponding nucleus, not a geometric assignment. */
  atomIndex?: number;
}

export interface GridTopologyPath {
  id: number;
  fromPointId: number;
  toPointId: number|null;
  lengthBohr: number;
  samples: readonly {
    positionBohr: Vector3;
    distanceBohr: number;
    rho: number;
    laplacian: number;
  }[];
}

export interface GridTopologyResult {
  kind: 'topology';
  stamp: SurfaceStamp;
  criticalPoints: readonly GridTopologyPoint[];
  paths: readonly GridTopologyPath[];
  pathPitchBohr: number;
  provenance: SurfaceProvenance;
}
