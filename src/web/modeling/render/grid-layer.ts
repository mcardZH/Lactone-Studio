import type { Vector3 } from '../../../core/types';
import { BOHR_TO_ANGSTROM } from '../../../core/orca/assets';
import type { ModelDocument } from '../../../modeling/contracts';
import {gridPlaneFrame,gridPlaneRanges} from '../../../results/grid-processing/sampling-geometry';
import {
  GRID_RANGE_EDGES, gridPlaneCorners, gridSceneCurrent, groupGridRanges,
  gridRangeCorners,
  type GridViewportScene, type GridViewportSurface, type GridViewportViewResult,
} from '../../grid-processing/grid-view';
import { GRID_RIGID_ROLES } from '../../grid-processing/grid-rigid-roles';
import { transformPoint, type RigidTransform } from './alignment';
import { includeRenderPoint, unionRenderBounds, type RenderBounds } from './depth-envelope';
import { add, cross, point, scale, subtract } from './geometry';
import { createShapeLayer } from './shape-layer';
import {
  retainNativeShapeRoot, setRetainedNativeShapeOffset,
} from './shape-resource-lifecycle';
import { createSurfaceLayer, surfaceMeshKey, type ViewportSurfaceLayer } from './surface-layer';
import { buildGridSurfaceAnalysis, emptyGridSurfaceStatistics, gridSurfaceIntervalMesh, mergeGridSurfaceStatistics,
  type GridSurfaceAnalysis, type GridSurfaceMeshPart, type GridSurfaceStatistics } from './grid-surface-statistics';
import { runRenderWork } from './render-work';
import { createGridAnalysisShapeLayer } from './grid-analysis-shape-layer';

const UNMAPPED_COLOR = '#96a0aa';
const NEGATIVE_COLOR = '#e0bf39';
function surfacePhases(spec: GridViewportSurface, scene: GridViewportScene): ViewportSurfaceLayer[] {
  const mode = spec.mode ?? 'positive';
  const phases = mode === 'both' ? spec.isovalue === 0 ? ['positive'] : ['positive', 'negative'] : [mode];
  return phases.map(phase => ({
    id: JSON.stringify([spec.id, phase]),
    documentId: scene.documentId, geometryRevision: scene.geometryRevision,
    pair: {
      kind: 'grid-surface', shape: spec.field, mapping: spec.mapping?.field ?? null,
      isovalue: phase === 'positive' ? Math.abs(spec.isovalue) : -Math.abs(spec.isovalue),
      inside: phase === 'positive' ? 'above' : 'below', mappingPeriodicity: spec.mapping?.periodic,
      mappingOutside: 'zero',
    },
    visible: true, opacity: spec.opacity, finish: spec.finish, color: spec.mapping?.color,
    rigidDisplay:spec.rigidDisplay, retainVisibleWhilePending:spec.retainVisibleWhilePending,
    solidColor: spec.mapping ? UNMAPPED_COLOR : phase === 'positive' ? spec.positiveColor : spec.negativeColor ?? NEGATIVE_COLOR,
  }));
}

type Surface = { cardId: string; layer: ReturnType<typeof createSurfaceLayer>; waitingForSource?: true };
type GuidePlacement = { appearance: string; anchor: Vector3; direction?: Vector3 };
type GridInspectionMesh={key:string;parts:readonly GridSurfaceMeshPart[]};

function guidePlacement(scene: GridViewportScene, pose: RigidTransform): GuidePlacement | null {
  if (scene.layerCorners) return null;
  const { plane, planeThickness, line } = scene;
  if (plane && !line) {
    const {u,normal}=gridPlaneFrame(plane), {x,y}=gridPlaneRanges(plane);
    return {appearance:JSON.stringify([normal,u,plane.coordinateUnit,planeThickness,pose.rotation]),
      anchor:transformPoint(pose,gridPlaneCorners(plane)[0]), direction:[x[1]-x[0],y[1]-y[0],0]};
  }
  if (line && !plane) return {
    appearance: JSON.stringify(pose.rotation),
    anchor: transformPoint(pose, line[0]), direction: subtract(line[1], line[0]),
  };
  return null;
}

function guideShapeUnchanged(base: GuidePlacement, next: GuidePlacement) {
  if (base.appearance !== next.appearance || Boolean(base.direction) !== Boolean(next.direction)) return false;
  return !base.direction || Math.hypot(...subtract(base.direction, next.direction!)) <=
    32 * Number.EPSILON * Math.max(1, Math.hypot(...base.direction), Math.hypot(...base.anchor), Math.hypot(...next.anchor));
}

/** One adapter owns all Grid Processing shapes and all cancellable preparation. */
export function createGridViewportLayer(viewer: any, mol: any, notify: () => void) {
  const ranges = createShapeLayer(viewer), guides = createShapeLayer(viewer);
  const analysisShapes=createGridAnalysisShapeLayer(viewer), inspectionShapes=createShapeLayer(viewer);
  const surfaces = new Map<string, Surface>();
  const parkedSurfaces = new Map<string, Surface>();
  let cacheScope: string | undefined;
  let surfaceContext: string | undefined;
  let rangeKey = '', guideKey = '', rangeCount = 0;
  let rangeBounds: RenderBounds | null = null, guideError: string | undefined;
  let guidePose: GuidePlacement | null = null, guideOffset: Vector3 | null = null, translatedOnly = false;
  let surfaceResumes = 0, guideBuilds = 0, guideTranslations = 0;
  const mappedRanges = new Map<string, { key: string; range: readonly [number,number] }>();
  let viewResults: GridViewportViewResult[] = [];
  let reportViewResult: GridViewportScene['onViewResult'], reportedKey = '';
  let currentInspection:{key:string;controller:AbortController;parts?:Awaited<ReturnType<typeof prepareInspection>>;loaded:boolean;error?:string}|undefined;
  let activeMeshes=new Map<string,GridInspectionMesh>();
  const analyses=new Map<string,{identity:string;controller:AbortController;result?:GridSurfaceAnalysis;error?:string}>();
  const prepareInspection=(parts:readonly GridSurfaceMeshPart[], interval:NonNullable<NonNullable<GridViewportScene['surfaceInspection']>['interval']>, signal:AbortSignal)=>
    runRenderWork(gridSurfaceIntervalMesh(parts,interval),signal);

  function clearInspection() {
    const changed=inspectionShapes.size>0;
    inspectionShapes.clear();
    currentInspection?.controller.abort();
    currentInspection=undefined;
    return changed;
  }

  function clear() {
    const analysisChanged=analysisShapes.clear();
    const changed = Boolean(rangeKey || guideKey || surfaces.size || analysisChanged || inspectionShapes.size);
    ranges.clear(); guides.clear();
    clearInspection(); activeMeshes.clear();
    for(const row of analyses.values())row.controller.abort();
    analyses.clear();
    for (const {layer} of surfaces.values()) layer.dispose();
    for (const {layer} of parkedSurfaces.values()) layer.dispose();
    surfaces.clear(); parkedSurfaces.clear();
    mappedRanges.clear(); viewResults = []; reportViewResult = undefined; reportedKey = '';
    cacheScope = surfaceContext = undefined; guidePose = guideOffset = null; translatedOnly = false;
    rangeKey = guideKey = ''; rangeCount = 0; rangeBounds = null; guideError = undefined;
    return changed;
  }

  function syncInspection(scene:GridViewportScene) {
    const selected=scene.surfaceInspection;
    const mesh=selected?.interval&&activeMeshes.get(selected.analysisKey);
    if(!selected?.interval||!mesh)return clearInspection();
    const key=JSON.stringify([mesh.key,selected.analysisKey,selected.interval]);
    let changed=false;
    if(currentInspection?.key!==key) {
      changed=clearInspection();
      const controller=new AbortController();
      const request=currentInspection={key,controller,loaded:false} as NonNullable<typeof currentInspection>;
      void prepareInspection(mesh.parts,selected.interval,controller.signal).then(parts=>{
        if(controller.signal.aborted)return;
        request.parts=parts;
        notify();
      },error=>{
        if(controller.signal.aborted)return;
        request.loaded=true;
        request.error=error instanceof Error?error.message:String(error);
        notify();
      });
    }
    const request=currentInspection;
    if(request?.parts&&!request.loaded) {
      // Two sides of the same thin highlight keep it visible while rotating
      // around the surface. Only the GPU overlay receives the depth spacing.
      for(const patch of request.parts)for(const side of [-1,1]) {
        const spec={vertexArr:patch.vertices.map((position,i)=>point(position.map((v,j)=>v+side*.015*patch.normals[i][j]) as Vector3)),
          normalArr:patch.normals.map(point),faceArr:patch.faces,color:'#ffbe22',opacity:1,clickable:false,hoverable:false};
        const handle=inspectionShapes.keep(viewer.addCustom(spec));
        if(handle?.stylespec===spec){
          delete handle.stylespec.vertexArr;delete handle.stylespec.normalArr;delete handle.stylespec.faceArr;
        }
        retainNativeShapeRoot(handle);
      }
      request.parts=undefined; request.loaded=true; changed=true;
    }
    return changed;
  }

  function exposeAnalysis(cardId:string,key:string,mesh:GridInspectionMesh,stats:GridSurfaceStatistics,pose:RigidTransform) {
    const identity=JSON.stringify([key,mesh.key]), previous=analyses.get(cardId);
    if(previous?.identity===identity)return previous;
    previous?.controller.abort();
    const controller=new AbortController(), record:{identity:string;controller:AbortController;result?:GridSurfaceAnalysis;error?:string}={identity,controller};
    analyses.set(cardId,record);
    // Let the coloured surface present first. Continuing the inspection
    // does not delay a geometry export or an interactive isovalue frame.
    setTimeout(()=>{
      if(controller.signal.aborted)return;
      void runRenderWork(buildGridSurfaceAnalysis(key,mesh.parts,stats,pose),controller.signal).then(result=>{
        if(!controller.signal.aborted){record.result=result;notify();}
      },error=>{
        if(!controller.signal.aborted){record.error=error instanceof Error?error.message:String(error);notify();}
      });
    },0);
    return record;
  }

  const line = (layer: typeof ranges, pose: RigidTransform, a: Vector3, b: Vector3, color: string, dashed = false) => {
    if (a.every((value, i) => value === b[i])) return;
    const dashLength = Math.hypot(...subtract(b, a)) / 8;
    retainNativeShapeRoot(layer.keep(viewer.addLine({
      start: point(transformPoint(pose, a)), end: point(transformPoint(pose, b)), color,
      linewidth: 1.5, clickable: false, hoverable: false,
      ...(dashed ? {dashed:true,dashLength,gapLength:dashLength} : {}),
    })));
  };

  function syncRanges(scene: GridViewportScene, pose: RigidTransform) {
    const fields = scene.fields ?? [], visible = scene.showGridBounds !== false;
    const key = JSON.stringify([fields, visible, pose.rotation, pose.translation]);
    if (key === rangeKey) return false;
    ranges.clear(); rangeBounds = null; rangeKey = key;
    const groups = groupGridRanges(fields); rangeCount = visible ? groups.length : 0;
    const movingId = fields.find(field => field.rigidRole === 'moving')?.id;
    const referenceId = fields.find(field => field.rigidRole === 'reference')?.id;
    for (const { ids, corners, color } of groups) {
      for (const corner of corners) rangeBounds = includeRenderPoint(rangeBounds, transformPoint(pose, corner));
      if (!visible) continue;
      const moving = movingId !== undefined && ids.includes(movingId);
      const reference = referenceId !== undefined && ids.includes(referenceId);
      for (const [a, b] of GRID_RANGE_EDGES) {
        const start = corners[a], end = corners[b];
        if (moving && reference) {
          // Coincident fields share one edge. Both colors stay visible at the same depth.
          const middle = scale(add(start, end), .5);
          line(ranges, pose, start, middle, GRID_RIGID_ROLES.moving.color);
          line(ranges, pose, middle, end, GRID_RIGID_ROLES.reference.color, true);
        } else {
          const edgeColor = moving ? GRID_RIGID_ROLES.moving.color : reference ? GRID_RIGID_ROLES.reference.color : color;
          line(ranges, pose, start, end, edgeColor, reference);
        }
      }
    }
    return true;
  }

  function syncGuides(scene: GridViewportScene, pose: RigidTransform) {
    const { plane, planeThickness, layerCorners, line: segment } = scene;
    const key = JSON.stringify([plane, planeThickness, layerCorners, segment, pose.rotation, pose.translation]);
    if (key === guideKey) return false;
    guideKey = key; guideError = undefined;
    const drawPlane = (corners: readonly [Vector3, Vector3, Vector3, Vector3], opacity: number) => {
      const vertices = corners.map(corner => transformPoint(pose, corner));
      const normal = cross(subtract(vertices[1], vertices[0]), subtract(vertices[3], vertices[0]));
      const length = Math.hypot(...normal);
      if (!Number.isFinite(length) || length <= 0) throw new Error('请给出有效的取样平面尺寸。');
      retainNativeShapeRoot(guides.keep(viewer.addCustom({
        vertexArr: vertices.map(point), normalArr: vertices.map(() => point(normal.map(value => value / length) as Vector3)),
        faceArr: [0, 1, 2, 0, 2, 3], color: '#75b7ec', opacity, clickable: false, hoverable: false,
      })));
      corners.forEach((corner, i) => line(guides, pose, corner, corners[(i + 1) % 4], '#3d91bc'));
    };
    try {
      const next = guidePlacement(scene, pose);
      if (guidePose && next && guides.size && guideShapeUnchanged(guidePose, next)) {
        const offset = subtract(next.anchor, guidePose.anchor);
        if ([...guides.handles()].every(handle => setRetainedNativeShapeOffset(handle, offset))) {
          guideOffset = offset; translatedOnly = true; guideTranslations++;
          return true;
        }
      }
      guides.clear(); guidePose = next; guideOffset = null;
      if (layerCorners) drawPlane(layerCorners, .20);
      if (plane) {
        if (planeThickness) {
          const factor = plane.coordinateUnit === 'bohr' ? BOHR_TO_ANGSTROM : 1;
          const a = gridPlaneCorners(plane, planeThickness[0] / factor), b = gridPlaneCorners(plane, planeThickness[1] / factor);
          drawPlane(a, .19);
          if (planeThickness[0] !== planeThickness[1]) {
            drawPlane(b, .19);
            a.forEach((corner, i) => line(guides, pose, corner, b[i], '#539cc3'));
          }
        } else drawPlane(gridPlaneCorners(plane), .31);
      }
      if (segment) {
        line(guides, pose, ...segment, '#178c82');
        for (const end of segment) retainNativeShapeRoot(guides.keep(viewer.addSphere({
          center: point(transformPoint(pose, end)), radius: .10, color: '#148e84', clickable: false, hoverable: false,
        })));
      }
      if (guides.size) guideBuilds++;
    } catch (error) {
      guides.clear(); guidePose = guideOffset = null;
      guideError = error instanceof Error ? error.message : String(error);
    }
    return true;
  }

  function syncSurfaces(scene: GridViewportScene, document: ModelDocument | null, pose: RigidTransform, liveIds: ReadonlySet<string>) {
    const groups = (scene.surfaces ?? []).map(surface => {
      const phases = surfacePhases(surface, scene);
      const key = surface.mapping?.automatic ? JSON.stringify(phases.map(spec =>
        surfaceMeshKey({ ...spec, color:undefined, opacity:0, solidColor:undefined, finish:undefined }, pose))) : undefined;
      return { surface, phases, key };
    });
    const layers = groups.flatMap(({ surface, phases }) => phases.map(spec => ({ cardId:surface.id, spec })));
    for (const id of mappedRanges.keys()) {
      if (!liveIds.has(id) && !groups.some(({ surface }) => surface.id === id)) mappedRanges.delete(id);
    }
    const activeIds = new Set(layers.map(({spec}) => spec.id!));
    const sameContext = surfaceContext === scene.contextKey;
    surfaceContext = scene.contextKey;
    let changed = false;
    for (const [id, entry] of parkedSurfaces) {
      if (!liveIds.has(entry.cardId)) {
        entry.layer.dispose(); parkedSurfaces.delete(id); changed = true;
      } else if (activeIds.has(id)) {
        changed = entry.layer.setParked(false) || changed;
        parkedSurfaces.delete(id); surfaces.set(id, entry); surfaceResumes++;
      }
    }
    const leaving = [...surfaces].filter(([id]) => !activeIds.has(id));
    const canPark = (entry: Surface) => {
      const mesh = entry.layer.meshState();
      return liveIds.has(entry.cardId) && mesh.status === 'committed'
        && (mesh.submitted || entry.waitingForSource) && entry.layer.canPark();
    };
    // The same selected card can briefly lose its payload while a new
    // mapping lease is opening. Hide its old image without consuming the
    // previous card's standby slot as if the user had changed cards.
    const waiting = !layers.length && sameContext ? leaving.filter(([,entry]) => canPark(entry)) : [];
    const waitingIds = new Set(waiting.map(([id]) => id));
    for (const [,entry] of waiting) {
      entry.waitingForSource = true;
      changed = entry.layer.setParked(true) || changed;
    }
    const possible = leaving.filter(([id, entry]) => !waitingIds.has(id) && canPark(entry));
    const standbyCard = possible.at(-1)?.[1].cardId;
    if (standbyCard) for (const [id, entry] of parkedSurfaces) if (entry.cardId !== standbyCard) {
      entry.layer.dispose(); parkedSurfaces.delete(id); changed = true;
    }
    for (const [id, entry] of leaving) {
      if (waitingIds.has(id)) continue;
      if (entry.cardId === standbyCard && possible.some(([key]) => key === id)) {
        entry.layer.setParked(true); parkedSurfaces.set(id, entry);
      } else entry.layer.dispose();
      surfaces.delete(id); changed = true;
    }
    for (const { surface, phases, key } of groups) {
      const cached = mappedRanges.get(surface.id);
      const range = key && cached?.key === key ? cached.range : undefined;
      const entries = phases.map(spec => {
        let entry = surfaces.get(spec.id!);
        if (!entry) {
          entry = { cardId:surface.id, layer: createSurfaceLayer(viewer, mol, notify) };
          surfaces.set(spec.id!, entry);
        } else if (entry.waitingForSource) {
          entry.waitingForSource = undefined;
          changed = entry.layer.setParked(false) || changed;
        }
        return { spec, layer:entry.layer };
      });
      const apply = (bounds?: readonly [number,number]) => {
        for (const { layer, spec } of entries) {
          const color = bounds && spec.color ? { ...spec.color, min:bounds[0], max:bounds[1] } : spec.color;
          try { changed = layer.sync(color === spec.color ? spec : {...spec,color}, document, pose) || changed; }
          catch { changed = true; /* The owned mesh state retains this field's failure. */ }
        }
      };
      if (key && !range) for (const { layer } of entries) {
        if (!surface.retainVisibleWhilePending || !layer.meshState().committedKey) changed = layer.setDisplayReady(false) || changed;
      }
      apply(range);
      const phasesReady = entries.map(({layer}) => layer.meshState());
      const error = phasesReady.find(phase => phase.status === 'failed')?.error;
      const pending = phasesReady.some(phase => phase.status === 'pending');
      if (pending) {
        if(analyses.has(surface.id)){analyses.get(surface.id)?.controller.abort();analyses.delete(surface.id);}
        viewResults.push({ id:surface.id, resultKey:surface.resultKey, status:'pending' });
        continue;
      }
      const statistics = surface.mapping ? emptyGridSurfaceStatistics() : undefined;
      for (const phase of phasesReady) {
        if (statistics && phase.status === 'committed' && phase.gridStatistics) mergeGridSurfaceStatistics(statistics, phase.gridStatistics);
      }
      const bounds = surface.mapping && (key && statistics?.displayMin != null && statistics.displayMax != null
        ? [statistics.displayMin,statistics.displayMax] as const : [surface.mapping.color.min,surface.mapping.color.max] as const);
      if (key && !range && bounds) {
        // Both phases share the range. Keep provisional colors hidden until
        // the exact displayed samples of every phase have reached the same scale.
        mappedRanges.set(surface.id, { key, range:bounds });
        apply(bounds);
      }
      for (const {layer} of entries) changed = layer.setDisplayReady(true) || changed;
      let analysis:GridSurfaceAnalysis|undefined;
      if(!error&&surface.mapping&&statistics&&statistics.sampledArea>0) {
        const sources=entries.flatMap(({layer})=>{const mesh=layer.gridSampledMesh();return mesh?[mesh]:[];});
        const analysisKey=JSON.stringify([scene.documentId,scene.geometryRevision,surface.id,surface.field.id,surface.field.source.revision,
          surface.field.grid,surface.mapping.field.id,surface.mapping.field.source.revision,surface.mapping.field.grid,
          surface.mode,surface.isovalue,surface.mapping.periodic]);
        const mesh={key:JSON.stringify(sources.map(row=>row.key)),parts:sources.flatMap(row=>row.parts)};
        if(mesh.parts.length) {
          activeMeshes.set(analysisKey,mesh);
          if(scene.onViewResult)analysis=exposeAnalysis(surface.id,analysisKey,mesh,statistics,pose).result;
        }
      } else if(analyses.has(surface.id)){
        analyses.get(surface.id)?.controller.abort();analyses.delete(surface.id);
      }
      viewResults.push({ id:surface.id, resultKey:surface.resultKey, status:error?'failed':'ready',
        error, triangles:phasesReady.reduce((sum, phase) => sum+phase.triangleCount, 0), statistics,analysis,
        mappingRange:key && statistics?.displayMin == null ? undefined : bounds });
    }
    const retainedCards=new Set([...surfaces.values(),...parkedSurfaces.values()].map(row=>row.cardId));
    for(const [cardId,record] of analyses)if(!retainedCards.has(cardId)){record.controller.abort();analyses.delete(cardId);}
    return changed;
  }

  function guideBounds() {
    const bounds = guides.bounds();
    return bounds && guideOffset ? { min: add(bounds.min, guideOffset), max: add(bounds.max, guideOffset) } : bounds;
  }

  function publishViewResult() {
    if (!reportViewResult) return;
    const result = viewResults.find(row=>row.resultKey!==undefined) ?? viewResults[0];
    const key = result ? JSON.stringify([result.id,result.resultKey,result.status,result.error,
      result.triangles,result.statistics,result.mappingRange,result.analysis?.key]) : '';
    if (key !== reportedKey) { reportedKey = key; reportViewResult(result); }
  }

  return {
    sync(scene: GridViewportScene | undefined, document: ModelDocument | null, pose: RigidTransform) {
      if (!scene || !gridSceneCurrent(scene, document)) return clear();
      const scope = scene.viewCache && JSON.stringify([scene.viewCache.scopeId, scene.documentId, scene.geometryRevision]);
      const retired = cacheScope !== undefined && cacheScope !== scope ? clear() : false;
      cacheScope = scope; translatedOnly = false;
      const liveIds = new Set(scene.viewCache?.liveIds);
      const rangesChanged = syncRanges(scene, pose);
      const guidesChanged = syncGuides(scene, pose);
      const analysisChanged=analysisShapes.sync(scene.analysisGeometry,pose);
      viewResults = [];
      activeMeshes=new Map();
      if (reportViewResult !== scene.onViewResult) reportedKey = '';
      reportViewResult = scene.onViewResult;
      const surfacesChanged = syncSurfaces(scene, document, pose, liveIds);
      const inspectionChanged=syncInspection(scene);
      const otherChanged = retired || rangesChanged || surfacesChanged || analysisChanged || inspectionChanged;
      if (otherChanged) translatedOnly = false;
      return guidesChanged || otherChanged;
    },
    movedGuideOnly: () => translatedOnly,
    pending: () => Boolean(currentInspection&&!currentInspection.loaded) || [...surfaces.values()].some(({layer}) => layer.pending()),
    bounds: () => unionRenderBounds(rangeBounds, guideBounds(), analysisShapes.bounds(), ...[...surfaces.values()].filter(entry => !entry.waitingForSource).map(({layer}) => layer.bounds())),
    rangeBounds: () => rangeBounds,
    focusedBounds(scene: GridViewportScene, pose: RigidTransform) {
      const focus = scene.cameraFocus;
      const id = focus?.materialId ?? scene.focusedMaterialId;
      let bounds: RenderBounds | null = null;
      if (focus?.kind !== 'field') {
        const structure = id ? scene.structures?.find(row => row.materialId === id)?.structure
          : scene.structure ?? scene.structures?.[0]?.structure;
        for (const atom of structure?.atoms ?? []) {
          bounds = includeRenderPoint(bounds, transformPoint(pose, [atom.x, atom.y, atom.z]), .55);
        }
        if (bounds) return bounds;
      }
      const field = id ? scene.fields?.find(row => (row.materialId ?? row.id) === id)
        ?? (scene.referenceRange?.materialId === id ? scene.referenceRange : undefined)
        : scene.referenceRange ?? scene.fields?.[0];
      if (field) for (const corner of gridRangeCorners(field.grid)) {
        bounds = includeRenderPoint(bounds, transformPoint(pose, corner));
      }
      return bounds;
    },
    state: () => ({
      rangeCount,
      viewResults,
      surfaces: [...surfaces].filter(([,entry]) => !entry.waitingForSource).map(([id, {layer}]) => ({ id, ...layer.meshState() })),
      errors: [...new Set([guideError,currentInspection?.error,...[...analyses.values()].map(row=>row.error),
        ...[...surfaces.values()].map(({layer}) => layer.meshState().error)].filter((value): value is string => Boolean(value)))],
      diagnostics: { surfaceResumes, guideBuilds, guideTranslations, parkedSurfaceCount: parkedSurfaces.size, inspectionShapes:inspectionShapes.size },
    }),
    markSubmitted() {
      for (const {layer} of surfaces.values()) layer.markSubmitted();
      publishViewResult();
    },
    failSubmission(error: unknown) {
      for (const {layer, waitingForSource} of surfaces.values()) if (!waitingForSource) layer.failSubmission(error);
      const message = error instanceof Error ? error.message : String(error);
      viewResults = viewResults.map(({id,resultKey})=>({id,resultKey,status:'failed',error:message}));
      publishViewResult();
    },
    clear,
  };
}

export type GridViewportRenderState = ReturnType<ReturnType<typeof createGridViewportLayer>['state']>;
