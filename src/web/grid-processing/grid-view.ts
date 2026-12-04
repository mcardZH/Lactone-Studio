import type { Atom, PeriodicCell, Structure, Vector3 } from '../../core/types';
import { BOHR_TO_ANGSTROM } from '../../core/orca/assets';
import type { ModelDocument, ScreenPoint } from '../../modeling/contracts';
import { gridPlaneFrame, gridPlaneRanges, gridPlaneWindowCenter, planeLocation, type GridGeometryAtom, type GridPlane } from '../../results/grid-processing/sampling-geometry';
import { convertGridPosition, gridCorners, gridPoint, type CubeGridPeriodicity } from '../../results/grid-processing/grid-geometry';
import type { MeshFinishSettings } from '../../results/mesh-appearance';
import type { SurfaceGrid, SurfaceScalarField } from '../../results/surface-contracts';
import { add, planeDelta, scale, type DragPlane } from '../modeling/render/geometry';
import { cellViewFrame } from '../modeling/render/view-frame';
import type { SurfaceColorMapping } from '../modeling/render/surface-layer';
import type { GridSurfaceAnalysis, GridSurfaceInterval, GridSurfaceStatistics } from '../modeling/render/grid-surface-statistics';
import type { GridAnalysisGeometry } from './grid-analysis-geometry';
import type { AnalysisColorbar } from '../results/analysis-display';
import type { AnalysisColorbarLayout } from '../results/analysis-colorbar-layout';
import { surfaceColorbarUnitLabel } from '../results/surface-presentation';
import type { GridRigidOverlayState } from './grid-rigid-settings';

export interface GridViewportFieldRange {
  id: string;
  materialId?: string;
  grid: SurfaceGrid;
  color?: string;
  rigidRole?: 'moving' | 'reference';
}

export function gridRangeViewAxes(grid: SurfaceGrid): PeriodicCell['vectors'] | undefined {
  if (grid.dimensions.some(size => size < 2)) return;
  const [a,b,c] = grid.axes.map((axis, index) =>
    convertGridPosition(scale(axis, grid.dimensions[index] - 1), grid.coordinateUnit, 'angstrom'));
  const vectors: PeriodicCell['vectors'] = [a,b,c];
  if (vectors.some(axis => !axis.every(Number.isFinite))) return;
  try { cellViewFrame({vectors}, 'a'); } catch { return; }
  return vectors;
}

export interface GridViewportReferenceRange extends GridViewportFieldRange {
  label: string;
  vectors?: PeriodicCell['vectors'];
}

export interface GridViewportMaterialStructure {
  materialId: string;
  name: string;
  sourceRevision: string;
  frameIndex?: number | null;
  structure: Structure;
  /** Original coordinates when the displayed material is spatially registered. */
  sourceStructure?: Structure;
}

export interface GridViewportAtomIdentity {
  materialId: string;
  sourceRevision: string;
  frameIndex: number | null;
  atomId: string;
  sourceIndex: number;
}

const gridAtomPrefix = 'grid-material:';
const materialCells = new WeakMap<Structure,ReadonlyMap<string,PeriodicCell>>();
export function gridViewportAtomKey(material: GridViewportMaterialStructure, atom: Atom, index: number) {
  return gridAtomPrefix + JSON.stringify([material.materialId, material.sourceRevision, material.frameIndex ?? null,
    atom.id ?? String(index + 1), atom.sourceIndex ?? index + 1]);
}

export function gridViewportAtomIdentity(key: string): GridViewportAtomIdentity | undefined {
  if (!key.startsWith(gridAtomPrefix)) return;
  try {
    const [materialId, sourceRevision, frameIndex, atomId, sourceIndex] = JSON.parse(key.slice(gridAtomPrefix.length));
    if (typeof materialId === 'string' && typeof sourceRevision === 'string' && typeof atomId === 'string'
      && (frameIndex === null || Number.isSafeInteger(frameIndex)) && Number.isSafeInteger(sourceIndex)) {
      return {materialId, sourceRevision, frameIndex, atomId, sourceIndex};
    }
  } catch { /* A non-material viewport key has no material identity. */ }
}

/** Coordinate-space metadata belongs to the projection only. In a combined
 * view each periodic bond must use its own structure's lattice. */
export function bindGridViewportMaterialCells(projection: Structure, materials: readonly GridViewportMaterialStructure[]) {
  if (projection.cell) return;
  const byMaterial=new Map(materials.filter(row=>row.structure.cell).map(row=>[row.materialId,row]));
  if(!byMaterial.size)return;
  const byAtom=new Map<string,PeriodicCell>();
  for(const atom of projection.atoms){
    const id=atom.id?gridViewportAtomIdentity(atom.id):undefined;
    const row=id&&byMaterial.get(id.materialId);
    if(row&&row.sourceRevision===id?.sourceRevision&&(row.frameIndex??null)===id.frameIndex)
      byAtom.set(atom.id!,row.structure.cell!);
  }
  if(byAtom.size)materialCells.set(projection,byAtom);
}

export function gridViewportMaterialCell(projection:Structure, atomId:string|undefined) {
  return atomId?materialCells.get(projection)?.get(atomId):undefined;
}

/** The joint geometry is a presentation projection. No source atom is
 * reindexed, moved or implicitly bonded to another material. */
export function composeGridViewportStructure(materials: readonly GridViewportMaterialStructure[], preferredMaterialId?: string): Structure | undefined {
  const byGeometry = new Map<string, GridViewportMaterialStructure>();
  for (const material of new Map(materials.map(row=>[row.materialId,row])).values()) {
    const {atoms, cell} = material.structure;
    if (!atoms.length) continue;
    const geometry = JSON.stringify([cell?.vectors, cell?.origin, cell?.pbc,
      atoms.map(({element,x,y,z}) => JSON.stringify([element,x,y,z])).sort()]);
    const displayed = byGeometry.get(geometry);
    if (!displayed || material.materialId === preferredMaterialId) byGeometry.set(geometry, material);
  }
  const unique = [...byGeometry.values()];
  if (!unique.length) return;
  const first=unique[0].structure, sourceCell=JSON.stringify(first.cell);
  const cell=unique.every(row=>JSON.stringify(row.structure.cell)===sourceCell)?first.cell:undefined;
  const atoms: Atom[] = [], bonds: NonNullable<Structure['bonds']> = [];
  for (const material of unique) {
    const offset=atoms.length, structure=material.structure;
    atoms.push(...structure.atoms.map((atom,index)=>({...atom,id:gridViewportAtomKey(material,atom,index)})));
    for (const bond of structure.bonds??[]) {
      bonds.push({...bond,a:bond.a+offset,b:bond.b+offset});
    }
  }
  const projection={...first,id:'grid-projection:'+JSON.stringify(unique.map(({materialId,sourceRevision,frameIndex})=>[materialId,sourceRevision,frameIndex??null])),
    name:unique.length===1?unique[0].name:'格点材料',atoms,bonds,cell,bondPerceptionIssues:undefined,
    charge:unique.length===1?first.charge:null,multiplicity:unique.length===1?first.multiplicity:null};
  bindGridViewportMaterialCells(projection,unique);
  return projection;
}

export interface GridViewportSurface {
  id: string;
  resultKey?: string;
  field: SurfaceScalarField;
  /** For an uncolored raw mesh. The surface pose is purely presentational. */
  rigidDisplay?: {rotation: [Vector3, Vector3, Vector3]; translation: Vector3};
  retainVisibleWhilePending?: boolean;
  isovalue: number;
  mode?: 'positive' | 'negative' | 'both';
  positiveColor: string;
  negativeColor?: string;
  opacity: number;
  finish?: MeshFinishSettings;
  mapping?: { field: SurfaceScalarField; color: SurfaceColorMapping; automatic?: boolean; periodic?: CubeGridPeriodicity;
    colorbarLayout?: AnalysisColorbarLayout };
}

export interface GridViewportViewResult {
  id: string;
  resultKey?: string;
  status: 'pending' | 'ready' | 'failed';
  error?: string;
  triangles?: number;
  statistics?: GridSurfaceStatistics;
  analysis?: GridSurfaceAnalysis;
  mappingRange?: readonly [number, number];
}

export interface GridViewportCameraFocus {
  materialId: string;
  kind: 'material' | 'field';
  /** Increments only on an explicit material or card view action. */
  request?: number;
  /** An explicit point lookup recenters the current view without changing zoom. */
  position?: Vector3;
}

export interface GridViewportScene {
  documentId: string;
  geometryRevision: number;
  contextKey: string;
  /** Active project/document lifetime and still-owned rendered card IDs. */
  viewCache?: { scopeId: string; liveIds: readonly string[] };
  structure?: Structure;
  structures?: readonly GridViewportMaterialStructure[];
  focusedMaterialId?: string;
  bondMaterialId?: string;
  cameraFocus?: GridViewportCameraFocus;
  fields?: readonly GridViewportFieldRange[];
  referenceRange?: GridViewportReferenceRange;
  showGridBounds?: boolean;
  rigid?: GridRigidOverlayState;
  plane?: GridPlane;
  planeSlideOnly?: boolean;
  /** Optional interval along the plane normal, in Å. */
  planeThickness?: readonly [number, number];
  /** Optional exact four corners for an affine lattice-layer preview, in Å. */
  layerCorners?: readonly [Vector3, Vector3, Vector3, Vector3];
  line?: readonly [Vector3, Vector3];
  lineSample?: Vector3;
  onLineSampleChange?(fraction:number):void;
  onPlaneChange?(plane: GridPlane, phase: GridViewportDragPhase): void;
  onLineChange?(line: [Vector3, Vector3], phase: GridViewportDragPhase): void;
  onThicknessChange?(thickness: readonly [number, number], phase: GridViewportDragPhase): void;
  atomCapture?: {
    requestId?: string;
    atomIds: readonly string[]; materialId?: string; sourceRevision?: string; frameIndex?: number | null;
    onPick(atomId: string): void;
    onBox?(atomIds: readonly string[], action: 'add' | 'remove'): void;
    onMaterialPick?(identity: GridViewportAtomIdentity): void;
    onMaterialBondPick?(pair: [GridViewportAtomIdentity,GridViewportAtomIdentity], images?: Vector3[]): void;
    onCancel?(): void;
  };
  snap?: {mode:'atom'|'off'; atoms: readonly GridGeometryAtom[]};
  onGeometryUndo?(): void;
  onViewResult?(result: GridViewportViewResult | undefined): void;
  colorbar?: AnalysisColorbar;
  onColorbarLayoutChange?(layout: AnalysisColorbarLayout): void;
  surfaces?: readonly GridViewportSurface[];
  analysisGeometry?: GridAnalysisGeometry;
  surfaceInspection?: { analysisKey: string; interval?: GridSurfaceInterval };
}

export type GridViewportDragPhase = 'preview' | 'commit' | 'cancel';
export type GridViewportRenderScene = Omit<GridViewportScene, 'structure' | 'cameraFocus' | 'atomCapture' | 'onPlaneChange' | 'onLineChange' | 'onThicknessChange' | 'lineSample' | 'onLineSampleChange' | 'viewCache' | 'snap' | 'onGeometryUndo' | 'onViewResult' | 'colorbar' | 'onColorbarLayoutChange' | 'rigid'>;

export function gridMappingColorbar(mapping: NonNullable<GridViewportSurface['mapping']>, sourceKey?: string): AnalysisColorbar {
  const { field, color } = mapping;
  const label = field.function === 'esp'
    ? 'ESP / ' + (field.valueUnit ? surfaceColorbarUnitLabel('esp', field.valueUnit) : '单位未知')
    : field.functionLabel + (field.valueUnit ? ' / ' + field.valueUnit : '（单位未知）');
  return { ...color, label, decimals:3, palette:'blue-red', layout:mapping.colorbarLayout, sourceKey };
}

export function snapshotGridViewportScene(scene?: GridViewportScene): GridViewportRenderScene | undefined {
  if (!scene) return;
  const { documentId, geometryRevision, contextKey, fields, showGridBounds, plane, planeThickness, line, layerCorners, surfaces, structures,
    analysisGeometry,surfaceInspection } = scene;
  return { documentId, geometryRevision, contextKey, fields, showGridBounds, plane, planeThickness, line, layerCorners, surfaces, structures,
    ...(analysisGeometry ? {analysisGeometry} : {}), ...(surfaceInspection ? {surfaceInspection} : {}) };
}

export function gridSceneCurrent(scene: GridViewportScene | undefined, document: Pick<ModelDocument, 'id' | 'revision'> | null) {
  return Boolean(scene && document && scene.documentId === document.id && scene.geometryRevision === document.revision);
}

export const GRID_RANGE_EDGES = [[0,1],[0,2],[0,4],[1,3],[1,5],[2,3],[2,6],[3,7],[4,5],[4,6],[5,7],[6,7]] as const;
const rangePalette = ['#14818a', '#c17257', '#666eb0', '#308260', '#9b7252', '#53778b'];
const CORNER_EPSILON_ANGSTROM = 1e-7;

export function gridPointAngstrom(grid: SurfaceGrid, indices: Vector3): Vector3 {
  return convertGridPosition(gridPoint(grid, ...indices), grid.coordinateUnit, 'angstrom');
}

export function gridRangeCorners(grid: SurfaceGrid): Vector3[] {
  return gridCorners(grid).map(point => convertGridPosition(point, grid.coordinateUnit, 'angstrom'));
}

function sameCorners(a: readonly Vector3[], b: readonly Vector3[]) {
  const hasPoint = (left: readonly Vector3[], right: readonly Vector3[]) => left.every(point =>
    right.some(other => Math.hypot(point[0] - other[0], point[1] - other[1], point[2] - other[2]) <= CORNER_EPSILON_ANGSTROM));
  return hasPoint(a, b) && hasPoint(b, a);
}

export function groupGridRanges(fields: readonly GridViewportFieldRange[]) {
  const groups: { ids: string[]; corners: Vector3[]; color: string }[] = [];
  for (const field of fields) {
    const corners = gridRangeCorners(field.grid);
    const existing = groups.find(group => sameCorners(group.corners, corners));
    if (existing) existing.ids.push(field.id);
    else groups.push({ ids: [field.id], corners, color: field.color ?? rangePalette[groups.length % rangePalette.length] });
  }
  return groups;
}

export function gridPlaneCorners(plane: GridPlane, displacement = 0): [Vector3, Vector3, Vector3, Vector3] {
  if (!Number.isFinite(displacement))
    throw new Error('请给出有效的取样平面尺寸与法向偏移。');
  const frame = gridPlaneFrame(plane), {x,y}=gridPlaneRanges(plane);
  const toAngstrom = (u: number, v: number) => {
    const source = planeLocation(frame, u, v, displacement);
    return plane.coordinateUnit === 'bohr' ? scale(source, BOHR_TO_ANGSTROM) : source;
  };
  return [toAngstrom(x[0],y[0]),toAngstrom(x[1],y[0]),toAngstrom(x[1],y[1]),toAngstrom(x[0],y[1])];
}

export function gridNormalDrag(center:Vector3, normal:Vector3, project:(position:Vector3)=>ScreenPoint, cameraPlane:(origin:Vector3)=>DragPlane) {
  const from = project(center), to = project(add(center,normal));
  const x = to.x - from.x, y = to.y - from.y, squared = x*x + y*y;
  // When the normal points almost directly at the camera, vertical motion
  // still has a well-defined world-space magnitude at this depth.
  const fallback = squared < 36 ? Math.hypot(...planeDelta(cameraPlane(center), 0, -1)) : null;
  return (dx:number,dy:number)=>fallback===null?(dx*x+dy*y)/squared:-dy*fallback;
}

export function gridPlaneDrag(plane: GridPlane, project: (position: Vector3) => ScreenPoint, cameraPlane: (origin: Vector3) => DragPlane) {
  const factor = plane.coordinateUnit === 'bohr' ? BOHR_TO_ANGSTROM : 1;
  const distance=gridNormalDrag(scale(gridPlaneWindowCenter(plane),factor),gridPlaneFrame(plane).normal,project,cameraPlane);
  return (dx:number,dy:number):GridPlane=>({...plane,offset:plane.offset+distance(dx,dy)/factor});
}

export function gridLineDrag(line: readonly [Vector3, Vector3], cameraPlane: (origin: Vector3) => DragPlane, endpoint?: 0 | 1) {
  const drag = cameraPlane(endpoint === undefined ? scale(add(line[0], line[1]), .5) : line[endpoint]);
  return (dx: number, dy: number): [Vector3, Vector3] => {
    const delta = planeDelta(drag, dx, dy);
    return [
      endpoint === 1 ? line[0] : add(line[0], delta),
      endpoint === 0 ? line[1] : add(line[1], delta),
    ];
  };
}
