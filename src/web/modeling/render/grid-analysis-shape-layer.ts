import type { GridAnalysisGeometry } from '../../grid-processing/grid-analysis-geometry';
import type { Vector3 } from '../../../core/types';
import { transformPoint, type RigidTransform } from './alignment';
import { includeRenderPoint, type RenderBounds } from './depth-envelope';
import { cross, point, subtract } from './geometry';
import { createShapeLayer } from './shape-layer';
import { retainNativeShapeRoot } from './shape-resource-lifecycle';

export function createGridAnalysisShapeLayer(viewer:any) {
  const shapes = createShapeLayer(viewer);
  let current: GridAnalysisGeometry | undefined;
  let transform = '';
  let bounds: RenderBounds | null = null;
  function clear() {
    const changed = Boolean(current);
    shapes.clear(); current = undefined; transform = ''; bounds = null;
    return changed;
  }
  function sync(geometry:GridAnalysisGeometry | undefined, pose:RigidTransform) {
    if (!geometry) return clear();
    const key=JSON.stringify([pose.rotation,pose.translation]);
    if (current===geometry && transform===key) return false;
    clear(); current=geometry; transform=key;
    function place(source:Vector3) {
      const value=transformPoint(pose,source);
      bounds=includeRenderPoint(bounds,value);
      return value;
    }
    for (const shape of geometry.points ?? []) {
      retainNativeShapeRoot(shapes.keep(viewer.addSphere({center:point(place(shape.center)),radius:shape.radius,
        color:shape.color,opacity:shape.opacity,clickable:false,hoverable:false})));
    }
    for (const {points,color} of geometry.traces ?? []) {
      const vertices = points.map(value => point(place(value)));
      for (let index=1;index<vertices.length;index++) retainNativeShapeRoot(shapes.keep(viewer.addLine({
        start:vertices[index-1],end:vertices[index],color,linewidth:1.5,clickable:false,hoverable:false,
      })));
    }
    for (const corners of geometry.planes ?? []) {
      const vertices=corners.map(place);
      const normal=cross(subtract(vertices[1],vertices[0]),subtract(vertices[3],vertices[0]));
      const length=Math.hypot(...normal);
      if (!length || !Number.isFinite(length)) continue;
      retainNativeShapeRoot(shapes.keep(viewer.addCustom({vertexArr:vertices.map(point),
        normalArr:vertices.map(()=>point(normal.map(value=>value/length) as Vector3)),faceArr:[0,1,2,0,2,3],
        color:'#75b7ec',opacity:.20,clickable:false,hoverable:false})));
    }
    return true;
  }
  return {clear,sync,bounds:()=>bounds};
}
