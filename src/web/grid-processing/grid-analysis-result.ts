import type { Vector3 } from '../../core/types';
import type { CubeChargeDisplacementResult } from '../../results/grid-processing/charge-displacement';
import type { CubeRegionResult } from '../../results/grid-processing/region-analysis';
import type { GridRegionSettings, GridTopologyPointType } from './grid-analysis-configuration';

export interface GridBasinRow {
  id: number;
  atomIndex?: number;
  position?: Vector3;
  volume: number;
  integral: number | null;
  population?: number;
  charge?: number;
  validVolume: number;
}

export interface GridBasinSlice {
  nx: number;
  ny: number;
  labels: Int32Array;
  xRange: [number, number];
  yRange: [number, number];
  unit: 'angstrom';
}

export interface GridBasinAnalysis {
  rows: GridBasinRow[];
  integralUnit: string | null;
  volumeUnit: 'Å³';
  unassignedVolume: number;
  boundaryVolume: number;
  labelFieldId: string;
  slice: GridBasinSlice;
  source: string;
}

export interface GridTopologyPoint {
  id: number;
  type: GridTopologyPointType;
  position: Vector3;
  density: number;
  laplacian: number;
  ellipticity?: number;
  atomIndices?: number[];
}

export interface GridTopologyPathPoint {
  position: Vector3;
  distance: number;
  density: number | null;
  laplacian: number | null;
}

export interface GridTopologyPath {
  id: number;
  endpointIds: readonly number[];
  points: GridTopologyPathPoint[];
}

export interface GridTopologyAnalysis {
  points: GridTopologyPoint[];
  paths: GridTopologyPath[];
  coordinateUnit: 'angstrom';
  source: string;
}

export type GridAnalysisPayload =
  | { analysis: 'region'; data: Omit<CubeRegionResult, 'mask'>; settings: GridRegionSettings; maskFieldId?: string }
  | { analysis: 'charge'; data: CubeChargeDisplacementResult }
  | { analysis: 'basin'; data: GridBasinAnalysis }
  | { analysis: 'topology'; data: GridTopologyAnalysis };
