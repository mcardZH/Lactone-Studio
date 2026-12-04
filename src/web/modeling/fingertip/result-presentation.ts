import type { FingertipFrame, FingertipRequest, FingertipRun } from '../../../modeling/fingertip/contracts';
import { fingertipFrameSharedPrefix } from '../../../modeling/fingertip/frame-sequence';
import type { ScientificPlotPoint, ScientificPlotSeries, ScientificPlotViewport } from '../../../results/scientific-plot';
import { useEffect, useRef, useState } from 'react';

/** Scientific frames keep their native cadence. Only the mutable live graph waits for a drawing slot. */
export function useFingertipPlotFrames(frames: readonly FingertipFrame[], live: boolean) {
  const [published, publish] = useState(frames);
  const latest = useRef(frames);
  latest.current = frames;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastDraw = useRef(0);
  const samePrefix = published.length <= frames.length &&
    (published.length === 0 || published[0] === frames[0] && published.at(-1) === frames[published.length - 1]);
  const pause = live && samePrefix;
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!pause) {
      clearTimeout(timer.current);
      timer.current = undefined;
      if (frames !== published) publish(frames);
    } else if (frames !== published && timer.current === undefined) {
      timer.current = setTimeout(() => {
        timer.current = undefined;
        lastDraw.current = performance.now();
        publish(latest.current);
      }, Math.max(0, 100 - (performance.now() - lastDraw.current)));
    }
  }, [frames, pause, published]);
  return pause ? published : frames;
}

export function framePosition(frames: readonly FingertipFrame[], index: number): number {
  let low = 0, high = frames.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (frames[middle].index < index) low = middle + 1;
    else high = middle;
  }
  return frames[low]?.index === index ? low : -1;
}

/** Status and progress can update independently of the sealed segment input. */
export function fingertipPlotSegmentRequests(previous: ReadonlyMap<string, FingertipRequest>,
  segments: FingertipRun['segments']): ReadonlyMap<string, FingertipRequest> {
  if (previous.size === (segments?.length ?? 0)) {
    const entries = previous.entries();
    if (segments?.every(segment => {
      const entry = entries.next().value;
      return entry?.[0] === segment.id && entry[1] === segment.request;
    }) ?? true) return previous;
  }
  return new Map(segments?.map(segment => [segment.id, segment.request]));
}

/** Binary search is also used to retain scientific endpoint identities in an overview. */
function firstMatching(from: number, to: number, matches: (position: number) => boolean) {
  while (from < to) {
    const middle = Math.floor((from + to) / 2);
    if (matches(middle)) to = middle;
    else from = middle + 1;
  }
  return from;
}

type Extrema = [min: number, max: number];
const finiteY = (point: ScientificPlotPoint) => point.y !== null && Number.isFinite(point.y);
type VisibleSample = {
  from: number; to: number; first: number; end: number; columns: number; points: readonly ScientificPlotPoint[];
};

/** Completed power-of-two blocks are immutable. A full-range sample can query
 * exact extrema, first gaps and segment edges without walking its history. */
class FingertipPointIndex {
  readonly points: ScientificPlotPoint[] = [];
  readonly gaps: number[] = [];
  readonly numeric: number[] = [];
  readonly segments: number[] = [];
  readonly sourceRows = new Map<string, number>();
  visibleSample?: VisibleSample;
  private readonly blocks: Extrema[][] = [];

  private merge(a: Extrema, b: Extrema): Extrema {
    const [aMin, aMax] = a, [bMin, bMax] = b;
    return [
      aMin < 0 || bMin >= 0 && this.points[bMin].y! < this.points[aMin].y! ? bMin : aMin,
      aMax < 0 || bMax >= 0 && this.points[bMax].y! > this.points[aMax].y! ? bMax : aMax,
    ];
  }

  private single(index: number): Extrema {
    return finiteY(this.points[index]) ? [index, index] : [-1, -1];
  }

  append(point: ScientificPlotPoint) {
    const index = this.points.length;
    if (point.sourceId !== undefined) this.sourceRows.set(point.sourceId, index);
    if (index && this.points[index - 1].segment !== point.segment) this.segments.push(index);
    (finiteY(point) ? this.numeric : this.gaps).push(index);
    this.points.push(point);
    for (let level = 0, count = index + 1; count % 2 === 0; level++, count /= 2) {
      const previous = this.blocks[level - 1];
      const left = previous ? previous[previous.length - 2] : this.single(index - 1);
      const right = previous ? previous[previous.length - 1] : this.single(index);
      (this.blocks[level] ??= []).push(this.merge(left, right));
    }
  }

  extrema(start: number, end: number): Extrema {
    const points = this.points;
    let min = -1, max = -1;
    while (start < end) {
      const remaining = 31 - Math.clz32(end - start);
      const level = start ? Math.min(remaining, 31 - Math.clz32(start & -start)) : remaining;
      const size = (1 << level) >>> 0;
      const block = level ? this.blocks[level - 1][start / size] : undefined;
      const bMin = block ? block[0] : finiteY(points[start]) ? start : -1;
      const bMax = block ? block[1] : bMin;
      if (bMin >= 0 && (min < 0 || points[bMin].y! < points[min].y!)) min = bMin;
      if (bMax >= 0 && (max < 0 || points[bMax].y! > points[max].y!)) max = bMax;
      start += size;
    }
    return [min, max];
  }
}

const pointStores = new WeakMap<FingertipPlotView, FingertipPointIndex>();

/** A view fixes its length when published. Later appends can share the same
 * backing index without changing this view, including a queued TXT export. */
export class FingertipPlotView {
  constructor(private readonly index: FingertipPointIndex, readonly length: number) { pointStores.set(this, index); }

  at(position: number) {
    const slot = position < 0 ? this.length + position : position;
    return slot >= 0 && slot < this.length ? this.index.points[slot] : undefined;
  }
  slice(from = 0, to = this.length) {
    return this.index.points.slice(from < 0 ? Math.max(0, this.length + from) : Math.min(from, this.length),
      to < 0 ? Math.max(0, this.length + to) : Math.min(this.length, to));
  }
  hasValues() { return (this.index.numeric[0] ?? this.length) < this.length; }

  byFrame(index: number) {
    const point = this.at(byIndex(this, index));
    return point?.index === index ? point : undefined;
  }

  byId(sourceId: string) {
    const position = this.index.sourceRows.get(sourceId);
    return position === undefined ? undefined : this.at(position);
  }

  pointAtY(y: number, view: ScientificPlotViewport, current?: number) {
    const start = boundary(this, view.x[0], false), end = boundary(this, view.x[1], true);
    let best: ScientificPlotPoint | undefined;
    for (let row = start; row < end; row++) {
      const point = this.index.points[row];
      if (finiteY(point) && point.y! >= view.y[0] && point.y! <= view.y[1] &&
          closerByY(point, best, y, view, current)) best = point;
    }
    return best;
  }

  pointNear(x: number, y: number, spanX: number, spanY: number, view: ScientificPlotViewport, limit: number) {
    const start = boundary(this, Math.max(view.x[0], x - spanX), false);
    const end = boundary(this, Math.min(view.x[1], x + spanX), true);
    const minY = Math.max(view.y[0], y - spanY), maxY = Math.min(view.y[1], y + spanY);
    let best: ScientificPlotPoint | undefined, distance = limit;
    for (let row = start; row < end; row++) {
      const point = this.index.points[row];
      if (!finiteY(point) || point.y! < minY || point.y! > maxY) continue;
      const next = ((point.x - x) / spanX) ** 2 + ((point.y! - y) / spanY) ** 2;
      if (next <= distance) { best = point; distance = next; }
    }
    return best && {point: best, distance};
  }

  move(key: 'ArrowLeft' | 'ArrowRight' | 'Home' | 'End', view: ScientificPlotViewport, current?: number) {
    const backward = key === 'ArrowLeft' || key === 'End';
    const first = boundary(this, view.x[0], false), end = boundary(this, view.x[1], true);
    const pivot = current === undefined || key === 'Home' || key === 'End' ? undefined : byIndex(this, current);
    const start = backward ? Math.min(end - 1, (pivot ?? end) - 1) : Math.max(first, pivot === undefined ? first : pivot + 1);
    for (let row = start; row >= first && row < end; row += backward ? -1 : 1) {
      const point = this.index.points[row];
      if (finiteY(point) && point.y! >= view.y[0] && point.y! <= view.y[1]) return point;
    }
  }

  extrema(from: number, to: number) { return this.index.extrema(from, to); }
  nextSegment(from: number, to: number) {
    const transitions = this.index.segments;
    return Math.min(to, transitions[firstMatching(0, transitions.length, i => transitions[i] > from)] ?? to);
  }
  firstGap(from: number, to: number) {
    const gaps = this.index.gaps;
    const position = gaps[firstMatching(0, gaps.length, i => gaps[i] >= from)];
    return position < to ? this.at(position) : undefined;
  }
  nearest(x: number, window?: readonly [number, number]): ScientificPlotPoint | undefined {
    const numeric = this.index.numeric;
    const count = firstMatching(0, numeric.length, i => numeric[i] >= this.length);
    const end = window ? firstMatching(0, count, i => this.index.points[numeric[i]].x > window[1]) : count;
    const start = window ? firstMatching(0, end, i => this.index.points[numeric[i]].x >= window[0]) : 0;
    const right = firstMatching(start, end, i => this.index.points[numeric[i]].x >= x);
    const next = right < end ? this.index.points[numeric[right]] : undefined;
    if (right === start) return next;
    const previousX = this.index.points[numeric[right - 1]].x;
    if (next && next.x - x < x - previousX) return next;
    const firstAtX = firstMatching(start, right, i => this.index.points[numeric[i]].x >= previousX);
    return this.index.points[numeric[firstAtX]];
  }
}

export type FingertipPlotLine = Omit<ScientificPlotSeries, 'points'> & { points: FingertipPlotView };

function closerByY(point: ScientificPlotPoint, best: ScientificPlotPoint | undefined, y: number,
  range: ScientificPlotViewport, current?: number) {
  if (!best) return true;
  const tolerance = 8 * Number.EPSILON * Math.max(1, Math.abs(y), range.y[1] - range.y[0]);
  const distance = Math.abs(point.y! - y), bestDistance = Math.abs(best.y! - y);
  return distance < bestDistance - tolerance || Math.abs(distance - bestDistance) <= tolerance &&
    Math.abs(point.index! - (current ?? 0)) < Math.abs(best.index! - (current ?? 0));
}

export function fingertipTrajectoryPlotSource(lines: readonly FingertipPlotLine[], dense: boolean) {
  return {
    dense,
    pointById: (seriesId: string, sourceId: string) => lines.find(line => line.id === seriesId)?.points.byId(sourceId),
    pointNear(x: number, y: number, spanX: number, spanY: number, visible: readonly string[], range: ScientificPlotViewport) {
      if (!(spanX > 0 && spanY > 0)) return;
      let best: {id: string; point: ScientificPlotPoint} | undefined, distance = 1;
      for (const line of lines) {
        if (!visible.includes(line.id)) continue;
        const found = line.points.pointNear(x, y, spanX, spanY, range, distance);
        if (found) { best = {id: line.id, point: found.point}; distance = found.distance; }
      }
      return best;
    },
    pointAtY(y: number, visible: readonly string[], range: ScientificPlotViewport, current?: number) {
      let best: ScientificPlotPoint | undefined;
      for (const line of lines) {
        if (!visible.includes(line.id)) continue;
        const point = line.points.pointAtY(y, range, current);
        if (point && closerByY(point, best, y, range, current)) best = point;
      }
      return best;
    },
    move(key: 'ArrowLeft' | 'ArrowRight' | 'Home' | 'End', visible: readonly string[], range: ScientificPlotViewport, current?: number) {
      let best: ScientificPlotPoint | undefined;
      const backward = key === 'ArrowLeft' || key === 'End';
      for (const line of lines) {
        if (!visible.includes(line.id)) continue;
        const point = line.points.move(key, range, current);
        if (point?.index !== undefined && (!best || (backward ? point.index > best.index! : point.index < best.index!))) best = point;
      }
      return best;
    },
  };
}

export function nearestFingertipPlotPoint(lines: readonly FingertipPlotLine[], x: number, visible: readonly string[],
  window?: readonly [number, number]): ScientificPlotPoint | undefined {
  let best: ScientificPlotPoint | undefined;
  for (const line of lines) {
    if (!visible.includes(line.id)) continue;
    const point = line.points.nearest(x, window);
    if (point && (!best || Math.abs(point.x - x) < Math.abs(best.x - x))) best = point;
  }
  return best;
}

/** The controller certifies ordinary appends. Legacy/restored arrays still use
 * exact object comparison, and an edited branch retains its unaffected prefix. */
export function createFingertipPointProjection(makePoint: (frame: FingertipFrame,
  previous: ScientificPlotPoint | undefined) => ScientificPlotPoint) {
  let backingFrames: readonly FingertipFrame[] = [];
  let backing = new FingertipPointIndex();
  let framesSeen: readonly FingertipFrame[] | undefined;
  let view: FingertipPlotView | undefined;
  return (frames: readonly FingertipFrame[]): FingertipPlotView => {
    if (frames === framesSeen && view) return view;
    let prefix = fingertipFrameSharedPrefix(backingFrames, frames);
    if (prefix === undefined) {
      const limit = Math.min(frames.length, backingFrames.length);
      prefix = 0;
      while (prefix < limit && frames[prefix] === backingFrames[prefix]) prefix++;
    }
    if (prefix < frames.length) {
      if (prefix < backingFrames.length) {
        const replacement = new FingertipPointIndex();
        for (let i = 0; i < prefix; i++) replacement.append(backing.points[i]);
        backing = replacement;
      }
      for (let i = prefix; i < frames.length; i++) {
        const frame = frames[i];
        backing.append({ ...makePoint(frame, backing.points[i - 1]),
          sourceId: frame.id ?? JSON.stringify([frame.segmentId ?? null, frame.index]) });
      }
      backingFrames = frames;
    }
    framesSeen = frames;
    view = new FingertipPlotView(backing, frames.length);
    return view;
  };
}

type PointSource = readonly ScientificPlotPoint[] | FingertipPlotView;

function boundary(points: PointSource, x: number, afterEqual: boolean) {
  return firstMatching(0, points.length, i => {
    const value = points.at(i)!.x;
    return value > x || !afterEqual && value === x;
  });
}

/** Fingertip uses physical time or cumulative motion on X. Keep one adjacent
 * point on either side so a zoomed curve meets the edge at the right place. */
export function sampleFingertipEnergy(points: PointSource, width: number,
  window?: readonly [number, number]): readonly ScientificPlotPoint[] {
  if (!points.length) return [];
  const [from, to] = window ?? [points.at(0)!.x, points.at(-1)!.x];
  const first = window ? Math.max(0, boundary(points, from, false) - 1) : 0;
  const end = window ? Math.min(points.length, boundary(points, to, true) + 1) : points.length;
  const columns = Math.max(1, Math.floor(width));
  const store = points instanceof FingertipPlotView ? pointStores.get(points) : undefined;
  const values = store?.points ?? points as readonly ScientificPlotPoint[];
  const previous = window && store?.visibleSample;
  if (previous && previous.from === from && previous.to === to && previous.first === first &&
    previous.end === end && previous.columns === columns) return previous.points;
  const remember = (sampled: readonly ScientificPlotPoint[]) => {
    if (window && store) store.visibleSample = { from, to, first, end, columns, points: sampled };
    return sampled;
  };
  if (end - first <= columns) return remember(first === 0 && end === points.length && !store
    ? values : values.slice(first, end));
  // The short path is already bounded by the number of on-screen columns.
  const indexed = points instanceof FingertipPlotView && end - first > 16 * columns ? points : undefined;
  const column = (point: ScientificPlotPoint) => from === to ? 0
    : Math.max(0, Math.min(columns - 1, Math.floor((point.x - from) * columns / (to - from))));
  const sampled: ScientificPlotPoint[] = [];
  let start = first, last = first - 1;
  const keep = (index: number) => {
    if (index <= last) return;
    const point = values[index];
    if (sampled.length && sampled[sampled.length - 1].y !== null && point.y !== null) {
      const gap = firstGap(points, last + 1, index);
      if (gap) sampled.push(gap);
    }
    sampled.push(point);
    last = index;
  };
  while (start < end) {
    const firstPoint = values[start];
    const pixel = column(firstPoint);
    let stop = start, min = -1, max = -1;
    const segment = firstPoint.segment;
    if (indexed) {
      const edge = indexed.nextSegment(start, end);
      stop = firstMatching(start + 1, edge, i => column(values[i]) > pixel);
      [min, max] = indexed.extrema(start, stop);
    } else {
      while (stop < end) {
        const point = values[stop];
        if (point.segment !== segment || column(point) !== pixel) break;
        if (finiteY(point)) {
          if (min < 0 || point.y! < values[min].y!) min = stop;
          if (max < 0 || point.y! > values[max].y!) max = stop;
        }
        stop++;
      }
    }
    const segmentStart = start === first || values[start - 1].segment !== segment;
    const segmentEnd = stop === end || values[stop].segment !== segment;
    if (segmentStart || min < 0) keep(start);
    keep(Math.min(min, max));
    keep(Math.max(min, max));
    if (segmentEnd) keep(stop - 1);
    start = stop;
  }
  return remember(sampled);
}

function byIndex(points: PointSource, index: number) {
  return firstMatching(0, points.length, i => points.at(i)!.index! >= index);
}

function firstGap(points: PointSource, from: number, to: number): ScientificPlotPoint | undefined {
  if (points instanceof FingertipPlotView) return points.firstGap(from, to);
  for (let i = from; i < to; i++) if (!finiteY(points[i])) return points[i];
}

/** Export from the retained run, including missing values and original axis
 * units. Number's round-trip decimal representation preserves binary precision. */
export function fingertipEnergyText(frames: readonly FingertipFrame[]): string {
  const columns = ['frame_index', 'abscissa', 'abscissa_unit', 'model_energy_hartree',
    'external_energy_hartree', 'energy_definition'];
  return columns.join('\t') + '\n' + frames.map(frame => [
    frame.index, frame.abscissa, frame.abscissaUnit, frame.energyHartree,
    frame.externalEnergyHartree, frame.energyDefinition?.replace(/[\t\r\n]+/g, ' '),
  ].join('\t')).join('\n') + '\n';
}

/** Export the complete response, including gaps and source segment identity.
 * A displayed continuous dihedral does not replace its original value. */
export function fingertipResponseText(frames: readonly FingertipFrame[], series: readonly (ScientificPlotSeries | FingertipPlotLine)[],
  xUnit: string, yUnit: string, rawValue: (id: string, frame: FingertipFrame) => number | null | undefined): string {
  const clean = (value: string | undefined) => value?.replace(/[\t\r\n]+/g, ' ');
  const columns = ['frame_index', 'frame_number', 'frame_id', 'segment_id', 'x', 'x_unit',
    'series_id', 'series_label', 'value', 'display_value', 'unit'];
  const rows = [columns.join('\t')];
  for (const line of series) {
    const id = clean(line.id), label = clean(line.label);
    for (let position = 0; position < line.points.length; position++) {
      const point = line.points.at(position)!, frame = frames[position];
      rows.push([frame.index, frame.index + 1, clean(frame.id), clean(frame.segmentId),
        point.x, xUnit, id, label, rawValue(line.id, frame) ?? point.y, point.y, yUnit].join('\t'));
    }
  }
  return rows.join('\n') + '\n';
}
