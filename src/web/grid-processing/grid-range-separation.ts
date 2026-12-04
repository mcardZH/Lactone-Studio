import type { Vector3 } from '../../core/types';
import type { SurfaceGrid } from '../../results/surface-contracts';
import { convertGridPosition, gridDot, gridPoint, type CubeGridRegistration } from '../../results/grid-processing/grid-geometry';

interface PositionedRange {
  id: string;
  grid: SurfaceGrid;
}
function box(range: PositionedRange, placement?: CubeGridRegistration) {
  const { grid } = range;
  const rotate = (point:Vector3):Vector3 => placement
    ? placement.transform.rotation.map(axis => gridDot(axis, point)) as Vector3 : point;
  const mean = gridPoint(grid, (grid.dimensions[0]-1)/2, (grid.dimensions[1]-1)/2, (grid.dimensions[2]-1)/2);
  const center = rotate(convertGridPosition(mean, grid.coordinateUnit, 'angstrom'));
  if (placement) for (let i=0;i<3;i++) center[i] += placement.transform.translationAngstrom[i];
  const axes = grid.axes.map(axis => rotate(convertGridPosition(axis, grid.coordinateUnit, 'angstrom')));
  const halfEdges = axes.map((axis,i) => axis.map(v => v*(grid.dimensions[i]-1)/2) as Vector3);
  return { center, axes, halfEdges };
}
const cross = (a:Vector3,b:Vector3):Vector3 => [a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];

/** Separating-axis test for two affine sample envelopes, in their displayed
 * placements. A separator proves that no surface point can get a map value
 * there. Touching or intersecting envelopes say nothing about sample masks. */
export function gridRangeSeparation(first:PositionedRange, second:PositionedRange,
  placements:Readonly<Record<string,CubeGridRegistration>>): { centerDistanceAngstrom:number } | null {
  const a=box(first, placements[first.id]), b=box(second, placements[second.id]);
  const delta:Vector3=[a.center[0]-b.center[0], a.center[1]-b.center[1], a.center[2]-b.center[2]];
  const directions:Vector3[]=[];
  for (const { axes } of [a,b]) for (let i=0;i<3;i++) directions.push(cross(axes[i],axes[(i+1)%3]));
  for (const x of a.axes) for (const y of b.axes) directions.push(cross(x,y));
  const centerDistanceAngstrom=Math.hypot(...delta);
  const roundoff=64*Number.EPSILON*Math.max(1,Math.hypot(...a.center),Math.hypot(...b.center),centerDistanceAngstrom);
  for (const direction of directions) {
    const norm=Math.hypot(...direction);
    if (!norm) continue;
    const unit=direction.map(v=>v/norm) as Vector3;
    let radius=0;
    for (const edge of [...a.halfEdges,...b.halfEdges]) radius+=Math.abs(gridDot(unit,edge));
    if (Math.abs(gridDot(delta,unit)) > radius + roundoff + 64*Number.EPSILON*radius) return {centerDistanceAngstrom};
  }
  return null;
}
