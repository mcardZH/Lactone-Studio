import type {Vector3} from '../../core/types';
import {builderVector} from '../../core/builder-geometry';
import {assertResultNotAborted} from '../contracts';
import type {SurfaceGrid, SurfaceLengthUnit, SurfaceScalarField} from '../surface-contracts';
import {
  affineGridIndex, convertGridPosition, createCubeGridCartesianSampler, createGridCellInterpolator, validateCubeSamplingField,
  resolveCubeGridPeriodicity, type CubeGridPeriodicity,
} from './grid-geometry';
import {gridPlaneFrame, gridPlaneRanges, type GridPlane} from './sampling-geometry';
export {fitGridLine, fitGridPlane, gridPlaneFrame, planeLocation, planeThroughThreeGridPoints} from './sampling-geometry';
export type {GridPlane} from './sampling-geometry';

const {sub, dot, cross, scale} = builderVector;
type Measure = 'mean' | 'integral';
type Exterior = 'valid' | 'zero';
type Axis = 0 | 1 | 2;

export type GridSampleRequest =
  | {kind:'line'; endpoints:readonly [Vector3,Vector3]; pitch:number; coordinateUnit?:SurfaceLengthUnit; startPosition?:number}
  | {kind:'average'; axis:Axis; measure:Measure; coordinate:'distance'|'fraction'; coordinateUnit?:SurfaceLengthUnit; outside?:Exterior}
  | {kind:'slice'; plane:GridPlane}
  | {kind:'projection'; plane:GridPlane; thickness:readonly [number,number]; measure:Measure; outside?:Exterior};

interface Coverage {
  /** Fraction of the requested length/area with known values. */
  coverage: number;
  /** Fraction outside source geometry. The remainder is inside but has unavailable values. */
  outside: number;
}

interface Sample extends Coverage { value: number | null }
interface CurvePoint extends Sample { t:number }
interface SampleMeta {
  fieldId:string;
  sourceId:string;
  sourceRevision:string;
  fieldLabel:string;
  valueUnit:string|null;
  /** Length unit for reported positions and integrated length/area factors. */
  coordinateUnit:SurfaceLengthUnit;
}
export type GridCurveSampleResult = SampleMeta & {
  kind:'curve'; mode:'line'|'average'; points:CurvePoint[]; xLabel:string;
  axisUnit:SurfaceLengthUnit|'fraction';
  layers?:GridAverageLayers;
};
export type GridMapSampleResult = SampleMeta & {
  kind:'map'; mode:'slice'|'projection'; nx:number; ny:number;
  width:number; height:number; values:(number|null)[]; coverage:number[]; outside:number[];
  xRange?:GridPlane['xRange']; yRange?:GridPlane['yRange'];
};
export type GridSampleResult = GridCurveSampleResult | GridMapSampleResult;

const unitLabel = (unit:SurfaceLengthUnit) => unit === 'angstrom' ? 'Å' : 'bohr';
function sampleMeta(field:SurfaceScalarField, coordinateUnit:SurfaceLengthUnit, power = 0): SampleMeta {
  const suffix = power ? ' · ' + unitLabel(coordinateUnit) + (power === 2 ? '²' : '') : '';
  return {
    fieldId:field.id, sourceId:field.source.id, sourceRevision:field.source.revision,
    fieldLabel:field.functionLabel, coordinateUnit,
    valueUnit:field.valueUnit === null ? null : field.valueUnit + suffix,
  };
}

function subdivisions(length:number, pitch:number) {
  if (!(Number.isFinite(length) && length > 0 && Number.isFinite(pitch) && pitch > 0)) throw new Error('取样范围和间距须为正的有限数。');
  const count = length / pitch, rounded = Math.round(count);
  // A physical range converted separately from its pitch can straddle an
  // integer by roundoff. Keep its requested grid at representable precision.
  const corrected = Math.abs(count - rounded) <= 4*Number.EPSILON*count ? rounded : count;
  return sampleArrayLength(Math.max(1, Math.ceil(corrected)) + 1) - 1;
}

function sampleArrayLength(count:number) {
  if (!Number.isSafeInteger(count) || count > 0xffffffff) throw new Error('取样点数超出可索引的数组范围，请增大取样间距。');
  return count;
}

/** An older project can have null at a wholly exterior sample. Project it as
 * zero on read without changing the saved sample or filling a source mask. */
export function gridSampleValue(value:number|null,coverage:number,outside:number):number|null {
  return value === null && coverage === 0 && outside === 1 ? 0 : value;
}

function singleSample(value:number|null|undefined): Sample {
  return {value:value === undefined ? 0 : value, coverage:Number(value != null), outside:Number(value === undefined)};
}

function integratedSample(average:number, valid:number, exterior:number, total:number, measure:Measure, outside:Exterior): Sample {
  const denominator = outside === 'zero' ? Math.min(total, valid + exterior) : valid;
  const fraction = valid / total;
  const value = valid > 0 ? measure === 'mean' ? average * (valid / denominator) : average * valid : null;
  // The ray/area reached the source. Preserve that fact if a very small
  // in-source interval rounds the exterior fraction up to exactly one.
  return {value:Number.isFinite(value) ? value : null, coverage:Math.min(1,fraction), outside:Math.min(1-Number.EPSILON/2,exterior / total)};
}

function* sampleLine(field:SurfaceScalarField, request:Extract<GridSampleRequest,{kind:'line'}>, periodic?:CubeGridPeriodicity, signal?:AbortSignal): Generator<void,GridCurveSampleResult> {
  const unit = request.coordinateUnit ?? 'angstrom';
  const [start, end] = request.endpoints;
  const difference = sub(end, start), length = Math.hypot(...difference);
  const startPosition = request.startPosition ?? 0;
  if (!Number.isFinite(startPosition) || !Number.isFinite(startPosition+length)) throw new Error('直线横轴起止须为有限值。');
  const segments = subdivisions(length, request.pitch);
  const read = createCubeGridCartesianSampler(field, {periodic, coordinateUnit:unit});
  const points: CurvePoint[] = [];
  for (let i = 0; i <= segments; i++) {
    if (i % 1024 === 0) { yield; assertResultNotAborted(signal); }
    const fraction = i / segments;
    const value = i === segments ? read(...end) : read(
      start[0]+difference[0]*fraction, start[1]+difference[1]*fraction, start[2]+difference[2]*fraction,
    );
    points.push({t:startPosition+fraction * length, ...singleSample(value)});
  }
  const axisName = request.startPosition === undefined ? 'Distance' : 'Position';
  return {...sampleMeta(field,unit), kind:'curve', mode:'line', points, axisUnit:unit, xLabel:axisName+' ('+unitLabel(unit)+')'};
}

export interface GridAverageLayers {
  axis:Axis;
  /** Full span in grid steps. A confirmed open seam has one more interval than its sample centers. */
  span:number;
  count:number;
}
export function gridAverageDimensions(grid:SurfaceGrid,axis:Axis,period:readonly (number|null)[] = [null,null,null]) {
  const steps = grid.dimensions.map((count,index)=>period[index] ?? count-1);
  const layers:GridAverageLayers = {axis,span:steps[axis],count:period[axis] ?? grid.dimensions[axis]};
  return {steps,layers};
}
export const gridAverageLayerIndex = (layers:GridAverageLayers, fraction:number) =>
  Math.max(0,Math.min(layers.count-1,Math.round(fraction*layers.span)));

function* sampleAverage(field:SurfaceScalarField, request:Extract<GridSampleRequest,{kind:'average'}>, periodic?:CubeGridPeriodicity, signal?:AbortSignal): Generator<void,GridCurveSampleResult> {
  const unit = request.coordinateUnit ?? 'angstrom';
  validateCubeSamplingField(field);
  const grid = field.grid, axis = request.axis;
  const inPlane = ([0,1,2] as const).filter(index => index !== axis);
  const [a,b] = inPlane;
  if (inPlane.length !== 2) throw new Error('请选择 a、b 或 c 方向。');
  const period = periodic ? resolveCubeGridPeriodicity(field,periodic) : [null,null,null];
  const {steps,layers} = gridAverageDimensions(grid,axis,period);
  if (!steps[a] || !steps[b]) throw new Error('平面面积需要另外两个方向各有非零格点范围。');
  const planeNormal = cross(...inPlane.map(index => convertGridPosition(grid.axes[index],grid.coordinateUnit,unit)) as [Vector3,Vector3]);
  const unitArea = Math.hypot(...planeNormal);
  const count = steps[a] * steps[b], area = unitArea * count;
  if (!(area > 0 && Number.isFinite(area))) throw new Error('格点不包含可积分的平面面积。');
  const layerStep = convertGridPosition(grid.axes[axis],grid.coordinateUnit,unit);
  const spacing = Math.abs(dot(scale(planeNormal,1/unitArea),layerStep));
  const fractional = request.coordinate === 'fraction';
  const points:CurvePoint[] = [];
  const sample = createGridCellInterpolator(field, false);
  const lower:Vector3 = [0,0,0], upper:Vector3 = [0,0,0], fraction:Vector3 = [.5,.5,.5];
  const stencil = {lower,upper,fraction};
  fraction[axis] = 0;
  let visits = 0;
  for (let i = 0; i < layers.count; i++) {
    let valid = 0, average = 0;
    lower[axis] = upper[axis] = i;
    for (let j = 0; j < steps[a]; j++) {
      lower[a] = j;
      upper[a] = j + 1 === grid.dimensions[a] ? 0 : j + 1;
      for (let k = 0; k < steps[b]; k++) {
        if (++visits % 1024 === 0) { yield; assertResultNotAborted(signal); }
        lower[b] = k;
        upper[b] = k + 1 === grid.dimensions[b] ? 0 : k + 1;
        // The exact mean of a bilinear cell is its center value. Use its known
        // stencil directly, retaining masks and confirmed periodic seams.
        const value = sample(stencil);
        if (value != null) {
          valid++;
          average = average * ((valid - 1) / valid) + value / valid;
        }
      }
    }
    const integrated = integratedSample(average, valid * unitArea, 0, area, request.measure, request.outside ?? 'valid');
    points.push({t:fractional ? i / (steps[axis] || 1) : i * spacing, ...integrated});
  }
  return {
    ...sampleMeta(field,unit,request.measure === 'integral' ? 2 : 0), kind:'curve', mode:'average', points, layers,
    axisUnit:fractional ? 'fraction' : unit,
    xLabel:fractional ? 'Fractional coordinate ' + 'abc'[axis] : 'Normal distance (' + unitLabel(unit) + ')',
  };
}

type Sampler = ReturnType<typeof createCubeGridCartesianSampler>;

function clipDepth(origin:Vector3, slope:Vector3, maximum:readonly (number|null)[], thickness:readonly [number,number]): [number,number] | null {
  let [low,high] = thickness;
  for (let axis = 0; axis < 3; axis++) {
    const max = maximum[axis];
    if (max === null) continue;
    const start = origin[axis], speed = slope[axis];
    const end = Math.max(Math.abs(start+low*speed),Math.abs(start+high*speed));
    const tolerance = 32 * Number.EPSILON * Math.max(1,max,end);
    if (Math.abs(speed * (high-low)) <= tolerance) {
      if (start + low * speed < -tolerance || start + low * speed > max + tolerance) return null;
      continue;
    }
    const enter = -start / speed, exit = (max-start) / speed;
    low = Math.max(low,Math.min(enter,exit));
    high = Math.min(high,Math.max(enter,exit));
    if (high <= low) return null;
  }
  return [low,high];
}

function firstCellBoundary(origin:number, speed:number, initial:number) {
  if (!speed) return Infinity;
  const first = origin + initial * speed;
  const remainder = speed > 0 ? 1 - (first - Math.floor(first)) : 1 - (Math.ceil(first) - first);
  return initial + remainder / Math.abs(speed);
}

function moveCellBoundary(boundary:number, delta:number, current:number) {
  if (boundary > current) return boundary;
  const following = boundary + delta;
  if (following <= current) throw new Error('投影的跨格点步进超出可表示的数值精度。');
  return following;
}

const gaussOffset = .5 * Math.sqrt(1/3);

/** Split the ray at affine grid-cell boundaries. Along one trilinear cell the
 * function is cubic in ray length, so two-point Gauss is exact on that segment. */
function* projectDepth(
  read:Sampler, world:Vector3, direction:Vector3, origin:Vector3, slope:Vector3, steps:Vector3,
  maximum:readonly (number|null)[], request:Extract<GridSampleRequest,{kind:'projection'}>, signal?:AbortSignal,
): Generator<void,Sample> {
  const total = request.thickness[1] - request.thickness[0];
  const interval = clipDepth(origin,slope,maximum,request.thickness);
  if (!interval) return {value:0,coverage:0,outside:1};
  const [initial,end] = interval, [x,y,z] = world, [dx,dy,dz] = direction;
  let nextX = firstCellBoundary(origin[0],slope[0],initial);
  let nextY = firstCellBoundary(origin[1],slope[1],initial);
  let nextZ = firstCellBoundary(origin[2],slope[2],initial);
  let average = 0, valid = 0, current = initial, iterations = 0;
  while (current < end) {
    if (++iterations % 1024 === 0) { yield; assertResultNotAborted(signal); }
    const next = Math.min(end,nextX,nextY,nextZ);
    const extent = next - current;
    if (extent > 0) {
      const mean = current + .5 * extent, delta = gaussOffset * extent;
      const lo = mean-delta, hi = mean+delta;
      const a = read(x+dx*lo,y+dy*lo,z+dz*lo), b = read(x+dx*hi,y+dy*hi,z+dz*hi);
      if (a != null && b != null) {
        valid += extent;
        average = average * ((valid - extent) / valid) + (a/2 + b/2) * (extent / valid);
      }
    }
    current = next;
    nextX = moveCellBoundary(nextX,steps[0],current);
    nextY = moveCellBoundary(nextY,steps[1],current);
    nextZ = moveCellBoundary(nextZ,steps[2],current);
  }
  return integratedSample(average,valid,Math.max(0,total-(end-initial)),total,request.measure,request.outside ?? 'zero');
}

function mapAxisCoordinate(index:number,count:number,width:number,bounds:GridPlane['xRange'],descending = false) {
  if (count<=1) return bounds ? bounds[0]+width/2 : 0;
  const fraction = index/(count-1);
  if (!bounds) return width*(descending ? .5-fraction : fraction-.5);
  const start = bounds[descending ? 1 : 0], end = bounds[descending ? 0 : 1];
  return index === count-1 ? end : start+(descending ? -width : width)*fraction;
}

function* sampleMap(field:SurfaceScalarField, request:Extract<GridSampleRequest,{kind:'slice'|'projection'}>, periodic?:CubeGridPeriodicity, signal?:AbortSignal):Generator<void,GridMapSampleResult> {
  const {plane} = request, unit = plane.coordinateUnit ?? 'angstrom', frame = gridPlaneFrame(plane);
  const {x:xRange,y:yRange} = gridPlaneRanges(plane);
  const width = xRange[1]-xRange[0], height = yRange[1]-yRange[0];
  const nx = subdivisions(width,plane.pitch)+1, ny = subdivisions(height,plane.pitch)+1;
  sampleArrayLength(nx*ny);
  const sourceUnit = field.grid.coordinateUnit;
  const values:GridMapSampleResult['values'] = [], coverage:number[] = [], outside:number[] = [];
  const projection = request.kind === 'projection';
  const read = createCubeGridCartesianSampler(field,{periodic,coordinateUnit:projection ? sourceUnit : unit});
  if (projection && (!request.thickness.every(Number.isFinite) || request.thickness[1] <= request.thickness[0] || !Number.isFinite(request.thickness[1]-request.thickness[0])))
    throw new Error('厚度投影需要两个有限边界，且上界大于下界。');
  const index = projection ? affineGridIndex(field.grid) : null;
  const worldDirection = convertGridPosition(frame.normal,unit,sourceUnit);
  const indexDirection = projection ? affineGridIndex({...field.grid,origin:[0,0,0]})(worldDirection) : null;
  const steps = indexDirection?.map(speed => 1/Math.abs(speed)) as Vector3 | undefined;
  const period = periodic && projection ? resolveCubeGridPeriodicity(field,periodic) : [null,null,null];
  const maximum = field.grid.dimensions.map((count,axis) => period[axis] === null ? count - 1 : null);
  const columns = new Float64Array(nx);
  for (let i = 0; i < nx; i++) columns[i] = mapAxisCoordinate(i,nx,width,plane.xRange);
  let visits = 0;
  for (let j = 0; j < ny; j++) {
    const v = mapAxisCoordinate(j,ny,height,plane.yRange,true);
    const vx = frame.v[0]*v, vy = frame.v[1]*v, vz = frame.v[2]*v;
    for (let i = 0; i < nx; i++) {
      if (++visits % (projection ? 64 : 1024) === 0) { yield; assertResultNotAborted(signal); }
      const u = columns[i];
      const x = frame.center[0] + (frame.u[0]*u + vx);
      const y = frame.center[1] + (frame.u[1]*u + vy);
      const z = frame.center[2] + (frame.u[2]*u + vz);
      if (projection) {
        const world = convertGridPosition([x,y,z],unit,sourceUnit);
        const sample = yield* projectDepth(read,world,worldDirection,index!(world),indexDirection!,steps!,maximum,request,signal);
        values.push(sample.value);
        coverage.push(sample.coverage);
        outside.push(sample.outside);
      } else {
        const value = read(x,y,z);
        values.push(value === undefined ? 0 : value);
        coverage.push(Number(value != null));
        outside.push(Number(value === undefined));
      }
    }
  }
  return {
    ...sampleMeta(field,unit,projection && request.measure === 'integral' ? 1 : 0),
    kind:'map', mode:request.kind, nx, ny, width, height, values, coverage, outside,
    ...(plane.xRange ? {xRange} : {}), ...(plane.yRange ? {yRange} : {}),
  };
}

function sampleGrid(field:SurfaceScalarField, request:GridSampleRequest, periodic?:CubeGridPeriodicity, signal?:AbortSignal):Generator<void,GridSampleResult> {
  assertResultNotAborted(signal);
  switch (request.kind) {
    case 'line': return sampleLine(field,request,periodic,signal);
    case 'average': return sampleAverage(field,request,periodic,signal);
    case 'slice':
    case 'projection': return sampleMap(field,request,periodic,signal);
  }
}

export function sampleCubeGrid(field:SurfaceScalarField, request:GridSampleRequest, periodic?:CubeGridPeriodicity, signal?:AbortSignal):GridSampleResult {
  const task = sampleGrid(field,request,periodic,signal);
  for (let next = task.next();; next = task.next()) if (next.done) return next.value;
}

export async function sampleCubeGridInSlices(
  field:SurfaceScalarField, request:GridSampleRequest, periodic?:CubeGridPeriodicity, signal?:AbortSignal,
  yieldToHost = () => new Promise<void>(resolve=>setTimeout(resolve,0)),
):Promise<GridSampleResult> {
  const task = sampleGrid(field,request,periodic,signal);
  let deadline = performance.now()+8;
  for (let next = task.next();; next = task.next()) {
    if (next.done) return next.value;
    if (performance.now() >= deadline) {
      await yieldToHost();
      assertResultNotAborted(signal);
      deadline = performance.now()+8;
    }
  }
}
export function gridMapRanges(data:Pick<GridMapSampleResult,'width'|'height'|'xRange'|'yRange'>) {
  return {x:data.xRange ?? [-data.width/2,data.width/2] as const,y:data.yRange ?? [-data.height/2,data.height/2] as const};
}

export function gridMapCoordinates(data:Pick<GridMapSampleResult,'nx'|'ny'|'width'|'height'|'xRange'|'yRange'>, index:number): [number,number] {
  const column = index%data.nx, row = Math.floor(index/data.nx);
  return [
    mapAxisCoordinate(column,data.nx,data.width,data.xRange),
    mapAxisCoordinate(row,data.ny,data.height,data.yRange,true),
  ];
}

export function exportGridSamples(data:GridSampleResult, format:'csv'|'tsv') {
  const separator = format === 'csv' ? ',' : '\t';
  const quote = (value:string) => value.includes(separator) || /["\r\n]/.test(value) ? '"' + value.replace(/"/g,'""') + '"' : value;
  const row = (cells:readonly (string|number|null)[]) => cells.map(value => value === null ? '' : quote(String(value))).join(separator);
  const labels = data.kind === 'map' ? ['u ('+data.coordinateUnit+')','v ('+data.coordinateUnit+')'] : ['position ('+data.axisUnit+')'];
  const value = data.valueUnit ? 'value ('+data.valueUnit+')' : 'value';
  const header = row([...labels,value,'valid_fraction','outside_fraction','unavailable_fraction']);
  const coverageCells = (valid:number, outside:number) => [valid,outside,Math.max(0,1-valid-outside)];
  const rows = data.kind === 'curve'
    ? data.points.map(point => row([point.t,gridSampleValue(point.value,point.coverage,point.outside),...coverageCells(point.coverage,point.outside)]))
    : data.values.map((value,i) => row([...gridMapCoordinates(data,i),gridSampleValue(value,data.coverage[i],data.outside[i]),...coverageCells(data.coverage[i],data.outside[i])]));
  return [header,...rows].join('\n')+'\n';
}
