import {useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent} from 'react';
import {assertResultNotAborted} from '../../results/contracts';
import {boundedInsetBox, plotCoordinateRange, plotPointKey, type PlotFigureEdits, type PlotGuide, type PlotInset, type PlotPaneEdits, type PlotPosition, type PlotStyle} from '../../results/scientific-plot-editing';
import {nearestScientificPlotIndex, nearestScientificStickIndex, plotDataBounds, validPlotViewport, type ScientificPlotPoint, type ScientificPlotSeries, type ScientificPlotViewport} from '../../results/scientific-plot';
import {fullPrecisionValue, formatResultValue, decimalEnergyValue} from '../../results/numeric-format';
import {DismissibleNotice} from '../DismissibleNotice';
import {useScientificPlotViewport, type ScientificPlotProps} from './ScientificPlot';
import {plotFontFamily, usePlotAppearance, usePlotFont} from './ScientificPlotSettings';
import {useScientificPlotSize} from './ScientificPlotSize';
import {usePlotFigure, usePlotPresetLibrary, heatmapPresetId, fallbackPlotStyle, plotPresetSnapshot, applyPlotPreset, figureViewport, plotTextInput, type PlotFigureRecord} from './scientific-plot-figure';
import {editCurrentPlot,plotCanvasConfiguration,plotEditorPane,plotPartCapabilities, plotMapping, insetCoordinateKey} from './plot-editor-pane';
import {plotGeometry, resolveExplicitBandIndex, ScientificPlotDrawing} from './ScientificPlotDrawing';
import {canRemovePlotTarget, hasPlotSettingsTarget, matchesRemovedPlotTarget, PlotEditorToolbar, PlotInspector, PlotPresetControls, PlotQuickControls, PlotQuickPopover, plotPanels, type InsetInspector, type PlotEditorContext, type PlotPanel, type PlotTarget} from './ScientificPlotEditor';
import {editPlotPane, usePlotGestures, targetFromPlotHit, insidePlot, isPlotAxisHit, clampPlot, minimumInsetSize,
  type InteractivePlotPane, type PlotHit, type PlotPart, type PlotSelection} from './use-plot-gestures';
import {PlotSettingsWindow} from './VisualizationPresetDialog';
import {captureScientificSvgPng, optimizationSvgPng, serializeOptimizationSvg} from './optimization-export';
import {scatterScaleGutter, ScatterColorScaleFields, ScientificScatterColorScale} from './ScientificScatterColorScale';
import {exportBlob} from './export-image';
import {ScientificImageCopyButton} from '../ScientificImageCopyButton';
import {ScientificPlotExportMenu, readPlotImageExportPrefs, type ScientificPlotImageExportOptions} from './ScientificPlotExportMenu';
import {ResultsMcpPlotRegistration,type NativeMcpSettings,type PlotExportFormat} from './results-mcp-context';
import {settingArray,settingBool,settingColor,settingEnum,settingNumber,settingNumberFormat,settingPositive,settingText} from './analysis-mcp-settings';
import {objectSchema} from '../mcp/types';
import {applyThemePlotAccent, getOpusPlotAccent, useOpusVisualEdition} from '../opus-review-edition';
import {useInterfaceParadigm} from '../interface-paradigm-preferences';
import {AnalysisDrawer} from './AnalysisDrawer';
import './scientific-plot-editing.css';

const available = (value: ScientificPlotViewport | null | undefined): ScientificPlotViewport => value ?? {x: [0, 1], y: [0, 1]};

function plottedBounds(series:readonly ScientificPlotSeries[],startsAtZero:boolean) {
  const bounds=plotDataBounds(series);
  if(bounds && startsAtZero && bounds.y[0]<0 && series.every(line=>line.points.every(point=>point.y===null||point.y>=0))
    && bounds.y[1]>0)
    bounds.y[0]=0;
  return bounds;
}

function orderedPlotPoints(series: readonly ScientificPlotSeries[]) {
  return series.map(line => line.kind === 'stick' || line.kind === 'histogram' ? null : {
    id: line.id,
    points: line.points.flatMap((point, row) => point.y !== null && Number.isFinite(point.x) && Number.isFinite(point.y)
      ? [{point, row}] : []).sort((a,b) => a.point.x-b.point.x),
  }).filter(item => item !== null);
}

function closestPlotRow(hit: PlotHit, at: PlotPosition, pane: InteractivePlotPane, ordered: ReturnType<typeof orderedPlotPoints>): PlotHit {
  const g = pane.geometry;
  const limits = [g.xValue(at.x-8, false),g.xValue(at.x+8,false)].sort((a,b)=>a-b);
  let score = 64, closer = hit;
  for (const line of ordered) {
    let first = 0, last = line.points.length;
    while (first < last) {
      const mid = (first+last) >>> 1;
      if (line.points[mid].point.x < limits[0]) first = mid+1;
      else last = mid;
    }
    for (let index=first; index<line.points.length && line.points[index].point.x<=limits[1]; index++) {
      const entry = line.points[index], point = entry.point;
      const distance = (g.x(point.x)-at.x)**2+(g.y(point.y!)-at.y)**2;
      if (distance < score) {score=distance; closer={...hit,key:line.id,row:entry.row};}
    }
  }
  return closer;
}

function closestOrbitalLevel(hit: PlotHit, at: PlotPosition, pane: InteractivePlotPane): PlotHit {
  const {context, geometry} = pane;
  let best = hit;
  let bestDistance = Infinity;
  for (const line of context.series) {
    if (context.seriesStyle(line.id).hidden) continue;
    const [start, end] = line.points;
    if (start?.y == null || !end || !Number.isFinite(start.y)) continue;
    const y = geometry.y(start.y);
    if (y < geometry.top || y > geometry.bottom) continue;
    const x1 = geometry.x(start.x), x2 = geometry.x(end.x);
    const left = Math.max(geometry.left, Math.min(x1, x2));
    const right = Math.min(geometry.right, Math.max(x1, x2));
    if (!(left <= right)) continue;
    const dx = Math.max(left - at.x, at.x - right, 0);
    const distance = dx ** 2 + (y - at.y) ** 2;
    if (distance < bestDistance || distance === bestDistance && line.id === hit.key) {
      best = {...hit, key: line.id, row: 0};
      bestDistance = distance;
    }
  }
  return best;
}

function nearestVisibleFrameByEnergy(pane:InteractivePlotPane, value:number, current?:number):number|undefined {
  const {x,y} = pane.context.range;
  const tolerance = 8 * Number.EPSILON * Math.max(1, Math.abs(value), y[1] - y[0]);
  let index:number|undefined, distance=Infinity, frameDistance=Infinity;
  for (const line of pane.context.series) {
    if (pane.context.pane.series?.[line.id]?.hidden ?? pane.context.style.line.hidden) continue;
    for (const point of line.points) {
      if (point.index === undefined || point.y === null || !Number.isFinite(point.x) || !Number.isFinite(point.y) ||
          point.x < x[0] || point.x > x[1] || point.y < y[0] || point.y > y[1]) continue;
      const nextDistance = Math.abs(point.y-value);
      const nextFrameDistance = Math.abs(point.index-(current ?? 0));
      if (nextDistance < distance - tolerance ||
          Math.abs(nextDistance-distance) <= tolerance && nextFrameDistance < frameDistance) {
        index=point.index; distance=nextDistance; frameDistance=nextFrameDistance;
      }
    }
  }
  return index;
}

export default function InteractiveScientificPlot(p: ScientificPlotProps) {
  const appearance = usePlotAppearance(p.appearanceKey, p.plotStyle !== 'spectrum');
  const identity = p.appearanceKey ?? p.exportFileName ?? appearance.key;
  const props = {...p, appearance, identity};
  return p.figureRecord ? <PlotEditor {...props} record={p.figureRecord}/> : <LocalPlotEditor {...props}/>;
}

type PlotEditorProps = ScientificPlotProps & {appearance: ReturnType<typeof usePlotAppearance>; identity: string | number};
function LocalPlotEditor(p: PlotEditorProps) {
  const record = usePlotFigure(p.identity);
  return <PlotEditor {...p} record={record}/>;
}

function PlotEditor({record, appearance, identity, ...p}: PlotEditorProps & {record: PlotFigureRecord}) {
  const spectrum = p.plotStyle === 'spectrum', histogram = p.plotStyle === 'histogram', orbital=p.plotStyle==='orbital', band = p.plotStyle === 'band' || Boolean(p.bandStructure), source = p.spectrumInset;
  const raster = p.raster, ruler = raster?.scale, scale = ruler?.value;
  const supportsInset=!raster&&(Boolean(source)||!spectrum&&!histogram&&!orbital&&!band);
  const family=raster?'heatmap':spectrum?'spectrum':histogram?'histogram':orbital?'orbital':'line';
  const category=spectrum?p.plotPresetScope??'uv-vis':family;
  const legacy = appearance.value, library = usePlotPresetLibrary(family,p.plotPresetScope);
  const [draft, preview] = useState<PlotFigureEdits>();
  const visualEdition = useOpusVisualEdition();
  const [interfaceParadigm] = useInterfaceParadigm();
  const darkPreview = interfaceParadigm === 'dark-studio';
  const plotAccent = getOpusPlotAccent(visualEdition);
  const figure = draft ?? record.figure, inset = supportsInset ? figure.inset : undefined;
  const fallbackStyle = fallbackPlotStyle(library, appearance.stored);
  const defaultPlotStyle = band ? { ...fallbackStyle, line: { ...fallbackStyle.line, points: false } } : fallbackStyle;
  const rawStyle = figure.style ?? defaultPlotStyle;
  const activePresetId = figure.presetId ?? appearance.stored.linePreset;
  const style = useMemo(() => {
    const themed = applyThemePlotAccent(rawStyle, activePresetId, plotAccent);
    if (!p.integerXAxis || themed.axis.tickNumbers?.x !== undefined) return themed;
    return { ...themed, axis: { ...themed.axis, tickNumbers: { ...themed.axis.tickNumbers, x: 'integer' as const } } };
  }, [rawStyle, activePresetId, plotAccent, p.integerXAxis]);
  useEffect(()=>{
    if(!record.figure.style)record.initializeStyle(rawStyle,appearance.stored.linePreset??library.defaultId??library.builtins[0]?.id);
  },[record.figure.style,rawStyle,identity]);
  const axisKey = p.axisContext ?? 'default', axes = figure.coordinates?.[axisKey] ?? {};
  const mapping = plotMapping(p.axisTransforms, source?.axisUnit), insetMapping = plotMapping(source?undefined:p.axisTransforms, source?.axisUnit);
  const full = useMemo(() => {
    const explicitY: [number, number] | undefined =
      p.yDomain && p.yDomain.every(Number.isFinite) && p.yDomain[0] < p.yDomain[1]
        ? [p.yDomain[0], p.yDomain[1]]
        : undefined;
    if (raster) {
      return explicitY ? { x: raster.bounds.x, y: explicitY } : raster.bounds;
    }
    if (band && p.bandStructure?.tightY !== false) {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const line of p.series) {
        for (const point of line.points) {
          if (point.y !== null && Number.isFinite(point.x) && Number.isFinite(point.y)) {
            if (point.x < minX) minX = point.x;
            if (point.x > maxX) maxX = point.x;
            if (point.y < minY) minY = point.y;
            if (point.y > maxY) maxY = point.y;
          }
        }
      }
      if (Number.isFinite(minX) && Number.isFinite(minY)) {
        const xMid = (minX + maxX) / 2;
        const xSpanRaw = maxX - minX;
        const xFlat = xSpanRaw <= Math.max(Math.abs(xMid) * 1e-11, 1e-12);
        const xBounds: [number, number] = p.xDomain && p.xDomain.every(Number.isFinite) && p.xDomain[0] < p.xDomain[1]
          ? p.xDomain
          : xFlat ? [minX - 0.5, minX + 0.5] : [minX, maxX];
        if (explicitY) {
          return { x: xBounds, y: explicitY };
        }
        const yMid = (minY + maxY) / 2;
        const ySpanRaw = maxY - minY;
        const yFlat = ySpanRaw <= Math.max(Math.abs(yMid) * 1e-7, 1e-12);
        const ySpan = yFlat ? Math.max(Math.abs(yMid) * 1e-4, 1) : ySpanRaw;
        const visibleLegendCount = p.series.filter(line => !line.hideFromLegend).length;
        const legendShown = figure.showLegend ?? (visibleLegendCount > 1 && style.showLegend);
        const bottomPad = yFlat ? ySpan * 0.5 : ySpan * 0.02;
        const topPad = yFlat ? ySpan * 0.5 : (legendShown ? ySpan * 0.10 : ySpan * 0.02);
        return { x: xBounds, y: [minY - bottomPad, maxY + topPad] as [number, number] };
      }
    }
    const data = plottedBounds(p.series,spectrum||histogram);
    if(!data)return p.tableExports&&p.xDomain&&p.xDomain[1]>p.xDomain[0] ? {x:p.xDomain,y:explicitY ?? ([-1,1] as [number,number])} : data;
    const x=p.xDomain&&p.xDomain.every(Number.isFinite)&&p.xDomain[0]<p.xDomain[1]?p.xDomain:data.x;
    if (explicitY) {
      return { x, y: explicitY };
    }
    const scale=p.secondaryYAxis?.toPrimaryScale;
    if(spectrum&&scale&&Number.isFinite(scale)&&scale>0)for(const line of p.secondaryYAxis!.series)for(const point of line.points){
      if(point.y!==null&&Number.isFinite(point.y)&&point.x>=x[0]&&point.x<=x[1])data.y[1]=Math.max(data.y[1],point.y*scale*1.12);
    }
    return {...data,x};
  }, [raster?.bounds,p.series,p.secondaryYAxis,p.xDomain?.[0],p.xDomain?.[1],p.yDomain?.[0],p.yDomain?.[1],!!p.tableExports,spectrum,histogram,band,p.bandStructure?.tightY,figure.showLegend,style.showLegend]);
  const canonical = full && mapping.viewport(full, true);
  const baseView=canonical && {x:axes.x?.bounds??canonical.x,y:axes.y?.bounds??canonical.y};
  const zoomScope = p.axisTransforms || source?.axisUnit ? axisKey : p.resetKey;
  const restored = useScientificPlotViewport(baseView, {
    viewport: p.viewport && mapping.viewport(p.viewport, true),
    onViewportChange: p.onViewportChange && (value => p.onViewportChange?.(value && mapping.viewport(value))),
    resetKey: zoomScope,
    appearanceKey: JSON.stringify(['editor', identity, axisKey]),
  });
  const view=figureViewport(record,baseView,restored.zoomed?restored.viewport:null,zoomScope);
  const zoomCallback=useRef(p.onViewportChange);zoomCallback.current=p.onViewportChange;
  const trackedZoom=record.figure.zoom?.scope===zoomScope?record.figure.zoom:undefined;
  useEffect(()=>{if(trackedZoom)zoomCallback.current?.(trackedZoom.range&&mapping.viewport(trackedZoom.range));},[trackedZoom]);
  const range = view.viewport && mapping.viewport(view.viewport);
  const sizing = useScientificPlotSize(identity,record), svg = useRef<SVGSVGElement>(null), stage = useRef<HTMLDivElement>(null), host = useRef<HTMLDivElement>(null);
  const assignStage = useCallback((node: HTMLDivElement | null) => {stage.current = node; sizing.stageRef(node);}, [sizing.stageRef]);
  const id = `chart-${useId().replace(/[^a-z0-9-]/gi, '')}`;
  usePlotFont(host.current?.ownerDocument);
  const [advanced, setAdvanced] = useState(false), [panel, setPanel] = useState<PlotPanel>(raster&&!ruler?'canvas':'series'), [part, setPart] = useState<PlotPart>('main');
  const [selected, setSelected] = useState<PlotSelection>(), [hover, setHover] = useState<{point: ScientificPlotPoint; location: PlotPosition}>();
  const [scalePopup, setScalePopup] = useState<PlotPosition>();
  const [creatingInset, setCreatingInset] = useState(false);
  const [message, setMessage] = useState(''), [exporting, setExporting] = useState(false), exportController = useRef<AbortController | null>(null);
  const selectionIdentity = JSON.stringify([p.selectedIndex, p.selectedPoint?.x, p.selectedPoint?.y, p.selectedPoint?.index]);
  const [cursorDismissedKey, setCursorDismissedKey] = useState<string | null>(null);
  useEffect(() => {
    setCursorDismissedKey(previous => (previous && previous !== selectionIdentity ? null : previous));
  }, [selectionIdentity]);
  const cursorDismissed = cursorDismissedKey === selectionIdentity;
  const effectiveSelectedIndex = cursorDismissed ? undefined : p.selectedIndex;
  const effectiveSelectedPoint = cursorDismissed ? null : p.selectedPoint;
  const closeSettings = () => {
    setSelected(undefined);
    setScalePopup(undefined);
    svg.current?.focus({preventScroll: true});
  };
  function dismissRemovedObject(which: PlotPart, target: PlotTarget) {
    if (selected?.part === which && matchesRemovedPlotTarget(selected.target, target)) closeSettings();
  }
  const location = ({clientX, clientY}: {clientX: number; clientY: number}) => {
    const rect = stage.current?.getBoundingClientRect();
    return {x: clientX - (rect?.left ?? 0), y: clientY - (rect?.top ?? 0)};
  };
  function scaleAt(position: PlotPosition) {
    const screen=svg.current?.getScreenCTM();
    if (!screen) return position;
    const point=svg.current!.createSVGPoint();
    point.x=position.x; point.y=position.y;
    const pixel=point.matrixTransform(screen);
    return location({clientX:pixel.x,clientY:pixel.y});
  }
  function selectTarget(which: PlotPart, target: PlotTarget, at: PlotPosition = {x: 16, y: 16}, point?: ScientificPlotPoint, editText = false) {
    setScalePopup(undefined);
    setPart(which); setSelected({part: which, target, location: at, point, editText});
    if (advanced) setPanel(target.kind === 'axis' ? 'axes' : target.kind === 'text' ? 'text' : target.kind === 'guide' ? 'guides' : target.kind === 'inset' ? 'inset' : 'series');
  }
  useEffect(() => {setExporting(false); return () => exportController.current?.abort();}, [p.resetKey]);

  const insetAxes = inset?.coordinates?.[insetCoordinateKey] ?? {};
  const insetX = insetAxes.x?.bounds && plotCoordinateRange(insetAxes.x.bounds, value => insetMapping.displayValue('x', value));
  const insetY = insetAxes.y?.bounds && plotCoordinateRange(insetAxes.y.bounds, value => insetMapping.displayValue('y', value));
  const insetBuilder = source?.build;
  const insetSettings = inset && (inset.spectrum ?? source?.settings);
  const projection = useMemo(() => {
    if (!insetSettings || !insetBuilder) return null;
    try { return {data: insetBuilder(insetSettings, insetX), error: ''}; }
    catch (cause) { return {data: null, error: cause instanceof Error ? cause.message : String(cause)}; }
  }, [insetBuilder, insetSettings, insetX?.[0], insetX?.[1]]);
  const insetSeries = projection?.data?.series ?? p.series, insetSecondary = projection?.data ? projection.data.secondaryYAxis : p.secondaryYAxis;
  const totalPlotPoints = useMemo(() => {
    let total = 0;
    for (const line of p.series) total += line.points.length;
    if (p.secondaryYAxis) {
      for (const line of p.secondaryYAxis.series) total += line.points.length;
    }
    return total;
  }, [p.series, p.secondaryYAxis]);
  const dense = p.trajectorySource?.dense === true || p.dense === true || totalPlotPoints > 500;
  const mainOrder = useMemo(() => dense ? [] : orderedPlotPoints(p.series), [dense, p.series]);
  const insetOrder = useMemo(() => !inset || dense ? [] : insetSeries === p.series ? mainOrder : orderedPlotPoints(insetSeries),
    [inset, insetSeries, p.series, mainOrder, dense]);
  const insetPeaks = projection?.data?.peaks ?? p.spectrumPeaks;
  const builtRange = inset && plottedBounds(insetSeries,spectrum);
  const insetRange = builtRange && {x: insetX ?? builtRange.x, y: insetY ?? builtRange.y};
  const insetStyle = useMemo(() => inset?.style ?? {...style, line:{...style.line,width:Math.min(style.line.width,1)}, showAnnotation: false, showLegend: false,
    fonts: Object.fromEntries(Object.entries(style.fonts).map(([key, font]) => [key, {...font, size: Math.min(font.size, key === 'ticks' ? 4.5 : 5.5)}])) as PlotStyle['fonts'],
    frame: {left: 0, right: 0, top: 0, bottom: 0}}, [inset?.style, style]);
  const titles = {title: legacy.title ?? p.title, x: legacy.xLabel ?? p.xLabel, y: legacy.yLabel ?? p.yLabel, secondary: p.secondaryYAxis?.label};
  const insetTitles = {...titles, title: 'Inset', y: projection?.data?.yLabel ?? titles.y, secondary: insetSecondary?.label};
  const effectiveAspectGuard = p.aspectGuard ?? (p.plotStyle === 'scatter' || Boolean(raster) ? 'square' : band ? 'band' : undefined);
  const baseNominalWidth = style.canvas.width * 96 / 25.4, baseNominalHeight = style.canvas.height * 96 / 25.4;
  const rasterAspect = raster?.bounds
    ? (() => {
        const dx = Math.abs(raster.bounds.x[1] - raster.bounds.x[0]);
        const dy = Math.abs(raster.bounds.y[1] - raster.bounds.y[0]);
        return dx > 1e-6 && dy > 1e-6 ? Math.max(0.65, Math.min(1.8, dx / dy)) : 1;
      })()
    : 1;
  const wideNominalHeight = Math.max(baseNominalHeight, 260);
  const nominalWidth = !raster && effectiveAspectGuard === 'wide'
    ? Math.max(baseNominalWidth, Math.round(wideNominalHeight * 1.55))
    : baseNominalWidth;
  const nominalHeight = raster && effectiveAspectGuard !== 'wide'
    ? Math.round(baseNominalWidth / rasterAspect)
    : effectiveAspectGuard === 'square'
      ? baseNominalWidth
      : effectiveAspectGuard === 'band'
        ? Math.max(baseNominalHeight, Math.round(baseNominalWidth / 1.18))
        : effectiveAspectGuard === 'wide'
          ? wideNominalHeight
          : baseNominalHeight;
  const drawingScale = Math.max(1, 220 / nominalWidth, 220 / nominalHeight);
  const isRaster = !!raster;
  const showScale = !!scale && raster?.showScale !== false && (figure.showLegend ?? style.showLegend);
  const xStep = axes.x?.step === undefined ? undefined : mapping.displayStep('x', axes.x.step);
  const yStep = axes.y?.step === undefined ? undefined : mapping.displayStep('y', axes.y.step);
  const useSquareFrame = !isRaster && (effectiveAspectGuard === 'square' || (!effectiveAspectGuard && style.canvas.width === style.canvas.height));
  const mainGeometry = useMemo(() => range && validPlotViewport(range) ? plotGeometry({width: nominalWidth * drawingScale, height: nominalHeight * drawingScale,
    title: titles.title, xLabel: titles.x, yLabel: titles.y, histogram, showXTicks: p.showXTicks, subtitle: p.subtitle,
    range, edits: figure, style, editable: true, secondary: p.secondaryYAxis,
    squareFrame: useSquareFrame, wideFrame: true, equalAspect: isRaster, compactColorScale: isRaster,
    ...(showScale && scale ? scatterScaleGutter(scale, isRaster) : {}),
    reverseX: !!p.reverseX, reverseY: !!p.reverseY,
    xStep, yStep}) : undefined,
  [range?.x[0], range?.x[1], range?.y[0], range?.y[1], nominalWidth, nominalHeight, drawingScale, titles.title, titles.x, titles.y,
    histogram, p.showXTicks, p.subtitle, figure, style, p.secondaryYAxis, isRaster, useSquareFrame, effectiveAspectGuard, showScale, scale, p.reverseX, p.reverseY, xStep, yStep]);
  const insetBox = inset && mainGeometry && {x: inset.box.x * mainGeometry.width, y: inset.box.y * mainGeometry.height,
    width: inset.box.width * mainGeometry.width, height: inset.box.height * mainGeometry.height};
  const insetGeometry = useMemo(() => inset && insetBox && validPlotViewport(insetRange) ? plotGeometry({...insetBox, range: insetRange,
    title: insetTitles.title, xLabel: insetTitles.x, yLabel: insetTitles.y, showXTicks: p.showXTicks,
    edits: inset, style: insetStyle, editable: true, compact: true, secondary: insetSecondary,
    reverseX: !!p.reverseX, reverseY: !!p.reverseY, xStep: insetAxes.x?.step, yStep: insetAxes.y?.step}) : undefined,
  [inset, insetBox?.x, insetBox?.y, insetBox?.width, insetBox?.height, insetRange?.x[0], insetRange?.x[1],
    insetRange?.y[0], insetRange?.y[1], insetTitles.title, insetTitles.x, insetTitles.y, insetStyle, insetSecondary,
    p.showXTicks, p.reverseX, p.reverseY, insetAxes.x?.step, insetAxes.y?.step]);
  const widthOfData = mainGeometry && Math.max(1, Math.floor((mainGeometry.right - mainGeometry.left) *
    Math.min(sizing.width / mainGeometry.width, (sizing.height ?? Infinity) / mainGeometry.height)));
  useEffect(() => {
    if (widthOfData !== undefined) p.onDataWidthChange?.(widthOfData);
  }, [widthOfData, p.onDataWidthChange]);

  function update(which: PlotPart, change: Partial<PlotPaneEdits>, group?: string) {
    record.replace(previous => {
      const next=editPlotPane(previous,which,change), proposed=change.coordinates?.[axisKey], before=previous.coordinates?.[axisKey];
      if (raster && which==='main' && 'frame' in change && change.frame===undefined && 'position' in change &&
        change.position===undefined && next.scatterScale)
        next.scatterScale={...next.scatterScale,dx:0,dy:0};
      if (which === 'main' && 'position' in change && !change.position && previous.position && next.inset) {
        const {x, y} = previous.position, box = next.inset.box;
        next.inset = {...next.inset, box: boundedInsetBox({...box, x: box.x - x, y: box.y - y},box)};
      }
      const rangeChanged=proposed && (proposed.x?.bounds!==before?.x?.bounds||proposed.y?.bounds!==before?.y?.bounds);
      return which==='main' && rangeChanged && view.zoomed ? {...next,zoom:{scope:zoomScope,range:null,back:[]}} : next;
    }, group && which+'-'+group);
  }
  const hasMarkerLabels = useMemo(
    () => p.series.some(line => line.points.some(point => Boolean(point.markerLabel))) || Boolean(p.secondaryYAxis?.series.some(line => line.points.some(point => Boolean(point.markerLabel)))),
    [p.series, p.secondaryYAxis],
  );
  const main = {...plotEditorPane({pane: figure, style, range: available(range), axisKey, mapping, titles,
    series: p.secondaryYAxis ? [...p.series, ...p.secondaryYAxis.series] : p.series,
    peaks: p.spectrumPeaks, canAnnotate: spectrum || !!p.onSelectIndex || hasMarkerLabels, indexedPoints: dense,
    autoMultiSeriesLegend: !raster && !orbital,
    edit: (value, group) => update('main', value, group), endEdit: record.endGroup, onDismiss: target => dismissRemovedObject('main', target),
    onTarget: target => selectTarget('main', target, undefined, undefined, true), legacyNames: legacy.names}),
    tickIntervals:{x:mainGeometry?.xTicks.step,y:mainGeometry?.yTicks.step},
    xSamplingControls:p.xSamplingControls,spectrum:spectrum?{hasSticks:!!p.hasSpectrumSticks}:undefined};
  if (scale) {
    main.textDefaults={...main.textDefaults,'color-legend':{content:scale.title.content,role:'legend',label:'色尺标题'}};
    main.style={...main.style,fonts:{...main.style.fonts,legend:{
      font:scale.title.font??scale.font,size:scale.title.size??scale.numberPt,bold:!!scale.title.bold,italic:!!scale.title.italic,
    }}};
  }
  const child = inset && {...plotEditorPane({pane: inset, style: insetStyle, range: available(insetRange), axisKey: insetCoordinateKey, mapping: insetMapping,
    titles: insetTitles, series: insetSecondary ? [...insetSeries, ...insetSecondary.series] : insetSeries,
    peaks: insetPeaks, canAnnotate: true, indexedPoints: dense,
    edit: (value, group) => update('inset', value, group), endEdit: record.endGroup, onDismiss: target => dismissRemovedObject('inset', target),
    onTarget: target => selectTarget('inset', target, undefined, undefined, true)}),
    tickIntervals:{x:insetGeometry?.xTicks.step,y:insetGeometry?.yTicks.step},
    spectrum:spectrum?{hasSticks:insetSeries.some(line=>line.kind==='stick')}:undefined};
  const panes: Partial<Record<PlotPart, InteractivePlotPane>> = {
    main: mainGeometry && {context: main, geometry: mainGeometry, offset: {x: 0, y: 0}, axisKey, secondarySeries: p.secondaryYAxis?.series},
    inset: child && insetGeometry && insetBox ? {context: child, geometry: insetGeometry, offset: insetBox, axisKey: insetCoordinateKey,
      secondarySeries: insetSecondary?.series} : undefined,
  };
  const controlsFor = (which: PlotPart) => which === 'inset' && child ? child : main;
  const current = controlsFor(part);
  const focused = selected?.part === 'inset' ? child : main;
  const selectedSourceId = selected?.target.kind === 'point' ? selected.target.sourceId : undefined;
  const canInspect = !!selected && !!focused && hasPlotSettingsTarget(selected.target, focused) &&
    (selectedSourceId === undefined || selected.target.kind === 'point' && !!p.trajectorySource?.pointById(selected.target.id, selectedSourceId));
  useEffect(() => {if (selected && !canInspect) setSelected(undefined);}, [selected, canInspect]);
  const findPoint = (hit: PlotHit) => hit.peak ? (hit.part === 'main' ? p.spectrumPeaks : insetPeaks)?.[hit.row]
    : controlsFor(hit.part).series.find(line => line.id === hit.key)?.points[hit.row];
  function resolveHit(hit: PlotHit, at?: PlotPosition) {
    const pane = panes[hit.part], order = hit.part === 'inset' ? insetOrder : mainOrder;
    if (hit.kind !== 'point' || spectrum || histogram || !at || !pane) return hit;
    return orbital ? closestOrbitalLevel(hit, at, pane) : closestPlotRow(hit, at, pane, order);
  }
  const pick = useCallback((point?: ScientificPlotPoint) => {
    if (p.selectingZero && point) p.onSetZeroPoint?.(point);
    else if (point?.index !== undefined) p.onSelectIndex?.(point.index);
  }, [p.selectingZero, p.onSetZeroPoint, p.onSelectIndex]);
  const visibleLines = (context: PlotEditorContext = main) => context.series.filter(line => !(context.pane.series?.[line.id]?.hidden ?? context.style.line.hidden));
  function indexedPointNear(part: PlotPart, position: PlotPosition) {
    const pane = panes[part];
    if (!pane || !insidePlot(position, pane.geometry)) return;
    const g = pane.geometry, {range} = pane.context;
    const radius = 8;
    if (p.trajectorySource) {
      const spanX = (range.x[1] - range.x[0]) * radius / (g.right - g.left);
      const spanY = (range.y[1] - range.y[0]) * radius / (g.bottom - g.top);
      return p.trajectorySource.pointNear(g.xValue(position.x), g.yValue(position.y), spanX, spanY,
        visibleLines(pane.context).map(line => line.id), range);
    }
    const maxDistSq = radius * radius;
    let best: {id: string; point: ScientificPlotPoint} | undefined;
    let bestDistSq = maxDistSq;
    const secondarySet = new Set(pane.secondarySeries ?? []);
    for (const line of visibleLines(pane.context)) {
      const projectY = secondarySet.has(line) && g.secondaryRange ? g.secondaryY : g.y;
      const yRange = secondarySet.has(line) && g.secondaryRange ? g.secondaryRange : range.y;
      for (const point of line.points) {
        if (point.y === null || !Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
        if (point.x < range.x[0] || point.x > range.x[1] || point.y < yRange[0] || point.y > yRange[1]) continue;
        const dx = g.x(point.x) - position.x;
        const dy = projectY(point.y) - position.y;
        const distSq = dx * dx + dy * dy;
        if (distSq <= bestDistSq) {
          bestDistSq = distSq;
          best = {id: line.id, point};
        }
      }
    }
    return best;
  }
  function resolveSourcePoint(hit: PlotHit, position?: PlotPosition) {
    if (!p.resolvePointAtX || p.selectingZero || hit.part !== 'main' || !position || !mainGeometry ||
      !insidePlot(position, mainGeometry)) return undefined;
    const visible = visibleLines();
    const series = hit.kind === 'point' || hit.kind === 'line' ? visible.filter(line => line.id === hit.key) : visible;
    return p.resolvePointAtX(mainGeometry.xValue(position.x), series.map(line => line.id), main.range.x);
  }
  function applyRange(viewport: ScientificPlotViewport, which: PlotPart, create: boolean) {
    if (create && mainGeometry) {
      const g = mainGeometry;
      const width = Math.min(.43, (g.right-g.left) / g.width * .87), height = Math.min(.42, (g.bottom-g.top) / g.height * .72);
      const box = boundedInsetBox({x: g.right / g.width - width - .02, y: g.top / g.height + .02, width, height},minimumInsetSize(g));
      const x = plotCoordinateRange(viewport.x, value => mapping.sourceValue('x', value));
      const y = plotCoordinateRange(viewport.y, value => insetMapping.sourceValue('y', value));
      record.replace(previous => ({...previous, inset: {box, unit: source?.axisUnit,
        text: {x: {hidden: true}, y: {hidden: true}, 'secondary-y': {hidden: true}},
        coordinates: {[insetCoordinateKey]: {x: {bounds: x}, y: {bounds: y}}}}}));
      setCreatingInset(false); setPart('inset'); setPanel('inset');
    } else if (which === 'main') view.zoom(mapping.viewport(viewport, true));
  }
  const gesture = usePlotGestures({
    figure: record.figure, stage, ...panes, makeInset: creatingInset, selectingZero: p.selectingZero, reverseX: p.reverseX, reverseY: p.reverseY,
    location, preview, commit: record.replace, zoom: applyRange, indexedPoints: dense, hoverPaper: !!raster?.readout,
    hover(hit, at, local) {
      if (raster) {
        const g=mainGeometry;
        raster.readout?.(g && local && insidePlot(local,g) ? {x:g.xValue(local.x),y:g.yValue(local.y)} : undefined);
        return;
      }
      const point = dense && local && ['paper', 'point', 'line'].includes(hit.kind)
        ? indexedPointNear(hit.part, local)?.point : p.resolvePointAtX && local && (hit.kind === 'point' || hit.kind === 'line')
        ? resolveSourcePoint(hit, local) : hit.kind === 'point' && findPoint(resolveHit(hit, local));
      setHover(previous => point ? previous?.point === point ? previous : {point, location: at} : undefined);
    },
    select(rawHit, local) {
      if(rawHit.part==='inset'||(rawHit.kind==='text'&&rawHit.key.startsWith('peak:')))return;
      if(band && p.bandStructure?.onSelectBand && !p.selectingZero){
        if(rawHit.kind==='line' || rawHit.kind==='point'){
          const hit = resolveHit(rawHit, local);
          const near = dense ? indexedPointNear(rawHit.part, local) : undefined;
          const point = near?.point ?? findPoint(hit);
          const seriesIndex = p.series.findIndex(line => line.id === hit.key);
          const matchedLine = seriesIndex >= 0 ? p.series[seriesIndex] : undefined;
          const resolvedBand = matchedLine ? (resolveExplicitBandIndex(matchedLine) ?? seriesIndex) : null;
          setCursorDismissedKey(null);
          p.bandStructure.onSelectBand(resolvedBand, point);
          return;
        }
        if(rawHit.kind==='paper'){
          p.bandStructure.onSelectBand(null);
          setCursorDismissedKey(selectionIdentity);
          setHover(undefined);
          p.onClearSelection?.();
          return;
        }
      }
      if(raster?.select&&rawHit.kind==='paper'&&mainGeometry&&insidePlot(local,mainGeometry)){
        raster.select({x:mainGeometry.xValue(local.x),y:mainGeometry.yValue(local.y)});
        return;
      }
      if (p.resolvePointAtX && !p.selectingZero && (rawHit.kind === 'paper' || rawHit.kind === 'point' || rawHit.kind === 'line')) {
        setCursorDismissedKey(null);
        pick(resolveSourcePoint(rawHit, local));
        return;
      }
      const hit = resolveHit(rawHit, local);
      const point = findPoint(hit) ?? (dense && !p.trajectorySource && (rawHit.kind === 'paper' || rawHit.kind === 'line') ? indexedPointNear(rawHit.part, local)?.point : undefined);
      if (point) {setCursorDismissedKey(null); pick(point); return;}
      if (p.onClearSelection && !p.selectingZero) {
        if (hit.kind === 'paper' || hit.kind === 'line') {
          setCursorDismissedKey(selectionIdentity);
          setHover(undefined);
          if (p.selectedIndex !== undefined || p.selectedPoint != null) p.onClearSelection();
        }
        return;
      }
      const pane = panes[hit.part], geometry = pane?.geometry;
      if (!pane || !geometry || p.selectingZero) return;
      if (hit.part === 'main' && hit.axis === 'y' && isPlotAxisHit(hit) && p.pointReadout?.kind === 'Frame') {
        if (!p.onSelectIndex) return;
        const value = hit.axisValue ?? geometry.yValue(local.y);
        const index = p.trajectorySource ? p.trajectorySource.pointAtY(value, visibleLines().map(line => line.id), main.range, p.selectedIndex)?.index
          : nearestVisibleFrameByEnergy(pane, value, p.selectedIndex);
        if (index !== undefined) { setCursorDismissedKey(null); p.onSelectIndex(index); }
        return;
      }
      if (orbital || !insidePlot(local, geometry) || (hit.kind !== 'line' && hit.kind !== 'paper')) return;
      const data = controlsFor(hit.part).series, secondary = hit.part === 'inset' ? insetSecondary : p.secondaryYAxis;
      const index = nearestScientificStickIndex(secondary?.series ?? data, local, geometry.x, secondary ? geometry.secondaryY : geometry.y)
        ?? (!spectrum ? nearestScientificPlotIndex(data, geometry.xValue(local.x)) : null);
      if (index !== null && p.onSelectIndex) { setCursorDismissedKey(null); p.onSelectIndex(index); return; }
      if (hit.kind === 'paper') {
        setCursorDismissedKey(selectionIdentity);
        setHover(undefined);
      }
    },
    inspect(rawHit, at, local) {
      if (dense && (rawHit.kind === 'paper' || rawHit.kind === 'line')) {
        const found = indexedPointNear(rawHit.part, local);
        if (found?.point.sourceId !== undefined && found.point.index !== undefined) {
          selectTarget(rawHit.part, {kind:'point', id:found.id, index:found.point.index, sourceId:found.point.sourceId}, at, found.point);
          return;
        }
      }
      const hit = resolveHit(rawHit, local);
      const target = targetFromPlotHit(hit) ?? (hit.part === 'inset' && hit.kind === 'paper' ? {kind:'inset'} : undefined);
      const point = target?.kind === 'point' ? findPoint(hit) : undefined;
      if (target) selectTarget(hit.part, target.kind === 'point' && point?.sourceId !== undefined ? {...target, sourceId:point.sourceId} : target, at, point);
    },
  });
  const activeAxis = useRef(JSON.stringify([identity, axisKey]));
  useEffect(() => {
    const key = JSON.stringify([identity, axisKey]);
    if (activeAxis.current !== key) {activeAxis.current = key; gesture.cancel(); setSelected(undefined); setHover(undefined); setCreatingInset(false);}
  }, [identity, axisKey]);

  const insetControls: InsetInspector | undefined = supportsInset ? {
    inset, fwhmUnit: source?.fwhmUnit??'', settings: source?.settings,
    create() {setCreatingInset(true);},
    remove() {
      record.replace(previous => ({...previous, inset: undefined}));
      setPart('main'); setPanel('series'); dismissRemovedObject('inset', {kind:'inset'});
    },
    change(change: Partial<PlotInset>, group) {
      record.replace(previous => previous.inset ? {...previous, inset: {...previous.inset, ...change,
        box:change.box?boundedInsetBox(change.box,mainGeometry?minimumInsetSize(mainGeometry,insetGeometry):undefined)
          :previous.inset.box}}:previous,group);
    },
  }:undefined;
  function removeTarget() {
    if (!selected) return;
    const {target, part} = selected, edit = controlsFor(part);
    if (target.kind === 'text') edit.removeText(target.id);
    else if (target.kind === 'guide') edit.removeGuide(target.id);
    else if (target.kind === 'inset') insetControls?.remove();
  }
  function keyboard(event: KeyboardEvent) {
    if (plotTextInput(event.target)) return;
    const key = event.key.toLowerCase(), modifier = event.ctrlKey || event.metaKey;
    if (p.trajectorySource && dense && !modifier && !event.altKey && event.target === svg.current) {
      const direction = event.key;
      if (direction === 'ArrowLeft' || direction === 'ArrowRight' || direction === 'Home' || direction === 'End') {
        event.preventDefault();
        event.stopPropagation();
        pick(p.trajectorySource?.move(direction, visibleLines().map(line => line.id), main.range, p.selectedIndex));
        return;
      }
    }
    if (modifier && (key === 'z' || key === 'y')) {
      event.preventDefault(); event.stopPropagation();
      if (key === 'y' || event.shiftKey) record.redo(); else record.undo();
    } else if (key === 'escape' && (creatingInset || gesture.resizePart)) {
      event.preventDefault(); event.stopPropagation(); setCreatingInset(false); gesture.hideResizeHandles();
    }
  }

  const capture = async (doc: Document, signal: AbortSignal, imageOptions?: Partial<ScientificPlotImageExportOptions>) => {
    if (p.exportReady===false) throw new Error('请等当前参数的图表更新完成。');
    const prefs = readPlotImageExportPrefs();
    const pngOptions = {
      dpi: imageOptions?.dpi ?? prefs.dpi,
      transparent: imageOptions?.transparent ?? prefs.transparent,
      keepDarkBackground: imageOptions?.keepDarkBackground ?? false,
    };
    if (!raster) return captureScientificSvgPng(svg.current, doc, signal, undefined, pngOptions);
    const node=svg.current;
    if(!node||!raster.ready)throw Error('格点图的像素层尚未准备好。');
    return optimizationSvgPng(await raster.captureSvg(node,signal),doc,signal,undefined,pngOptions);
  };
  const tableFormats = (['csv','tsv'] as const).filter(format => p.tableExports?.[format]);
  const formats: PlotExportFormat[] = ['svg','png',...(p.exportText?['txt' as const]:[]),...(p.exportRawText?['raw' as const]:[]),...tableFormats];
  async function captureExport(format:PlotExportFormat,signal:AbortSignal,imageOptions?:Partial<ScientificPlotImageExportOptions>) {
    if (p.exportReady===false) throw new Error('请等当前参数的图表更新完成。');
    const node=svg.current;
    if(!node?.isConnected)throw new Error('图窗尚未准备好或已关闭。');
    const data=format==='raw'?p.exportRawText:format==='csv'||format==='tsv'?p.tableExports?.[format]:p.exportText;
    if(format!=='svg'&&format!=='png'&&!data)throw new Error('当前图形没有该格式的导出。');
    if(format==='svg'&&raster&&!raster.ready)throw Error('格点图的像素层尚未准备好。');
    const transparent = imageOptions?.transparent ?? readPlotImageExportPrefs().transparent;
    const keepDarkBackground = imageOptions?.keepDarkBackground ?? false;
    const rawText=format!=='png'&&format!=='svg'?(typeof data?.text==='function'?data.text():data?.text??''):'';
    const textPayload=format==='csv'&&rawText&&!rawText.startsWith('\uFEFF')?`\uFEFF${rawText}`:rawText;
    const blob=format==='png'?await capture(node.ownerDocument,signal,imageOptions)
      :format==='svg'?new Blob([raster?await raster.captureSvg(node,signal):serializeOptimizationSvg(node,{transparent,keepDarkBackground})],{type:'image/svg+xml;charset=utf-8'})
      :new Blob([textPayload],{type:format==='csv'?'text/csv;charset=utf-8':format==='tsv'?'text/tab-separated-values;charset=utf-8':'text/plain;charset=utf-8'});
    assertResultNotAborted(signal);
    return {blob,filename:format!=='svg'&&format!=='png'&&data?data.fileName:`${p.exportFileName??'Ester-Studio-plot'}.${format}`};
  }
  function choose(which: PlotPart, id: string, saved?: PlotStyle, restore=false) {
    if (saved) { update(which,{presetId:id}); return; }
    const pane=controlsFor(which).pane, change=applyPlotPreset(pane,id,library.style(id));
    const scale=pane.scatterScale;
    if (restore) {
      change.points={};
      change.position=undefined;
      change.frame=undefined;
      for (const id of [...Object.keys(style.fonts), 'color-legend']) {
        const note=change.text?.[id];
        if (change.text && note) change.text[id]={...note,position:undefined,hidden:undefined};
      }
    }
    if (restore && band && change.style) {
      change.style = { ...change.style, line: { ...change.style.line, points: false } };
    }
    if(raster&&change.style&&!change.style.heatmapPalette)change.style={...change.style,heatmapPalette:raster.palette};
    if (raster&&(scale||raster.retainedRange)) change.scatterScale={range:scale?.range??raster.retainedRange,
      dx:restore?0:scale?.dx,dy:restore?0:scale?.dy,tickValues:scale?.tickValues,
      tickMode:scale?.tickMode==='custom'?'custom':undefined};
    update(which,change);
  }
  function presetSnapshot(which: PlotPart) {
    const {pane,style}=controlsFor(which);
    if (!scale) return plotPresetSnapshot(style,pane);
    const {direction,length,thickness,font,numberPt,ink,decimals,numberFormat,tickCount,tickMode}=scale;
    return plotPresetSnapshot({...style,...(raster?{heatmapPalette:raster.palette}:{}),scatterColors:scale.colors,
      scatterScaleStyle:{direction,length,thickness,font,numberPt,ink,decimals,
      numberFormat,tickCount,tickMode:tickMode==='custom'?undefined:tickMode}},pane);
  }
  const assertFigureIdle=()=>{if(draft||gesture.inProgress()||creatingInset)throw new Error('图形手势正在进行。');};
  const colorConfiguration: NativeMcpSettings|undefined = ruler&&{
    schema:objectSchema({range:settingArray(settingNumber,2,2),direction:settingEnum(['vertical','horizontal']),
      length:{type:'number',minimum:12,maximum:100},thickness:{type:'number',minimum:3,maximum:24},
      dx:settingNumber,dy:settingNumber,font:settingText,numberPt:{type:'number',minimum:5,maximum:24},ink:settingColor,
      tickMode:settingEnum(['ends','automatic','custom']),tickCount:{type:'integer',minimum:2,maximum:10},
      tickValues:settingArray(settingNumber),numberFormat:settingNumberFormat,
      title:objectSchema({content:settingText,visible:settingBool,font:settingText,size:settingPositive,bold:settingBool,italic:settingBool,dx:settingNumber,dy:settingNumber})}),
    read:()=>{const {zeroCentered,logarithmic,...linear}=ruler.value;return linear;},
    apply(values) {
      assertFigureIdle();
      const change=values as Parameters<typeof ruler.change>[0];
      if (change.range && !(change.range[0] < change.range[1])) throw Error('请输入递增的色尺范围。');
      ruler.change({...change,...(change.title?{title:{...ruler.value.title,...change.title}}:{})});
    },
  };
  const selectionConfiguration:NativeMcpSettings|undefined=p.onClearSelection&&{
    schema:objectSchema({action:settingEnum(['clear'])},['action']),
    read:()=>({selectedIndex:p.selectedIndex??null}),
    apply(){assertFigureIdle();if (p.selectedIndex!==undefined) p.onClearSelection?.();},
  };
  const insetConfiguration:NativeMcpSettings|undefined=insetControls&&{
    schema:objectSchema({action:settingEnum(inset?['update','remove']:['create']),
      range:{...objectSchema({x:settingArray({type:'number'},2,2),y:settingArray({type:'number'},2,2)},['x','y']),description:'Two ascending limits per axis in displayed units. Required when creating an inset.'},
      ...(inset?{box:{...objectSchema({x:{type:'number',minimum:0,maximum:1},y:{type:'number',minimum:0,maximum:1},
        width:{type:'number',exclusiveMinimum:0,maximum:1},height:{type:'number',exclusiveMinimum:0,maximum:1}}),description:'Inset position and size as fractions of the plot area. Use with action=update.'}}:{}),
      ...(source?{spectrum:objectSchema({mode:settingEnum(['linked','local']),fwhm:settingPositive,peakShape:settingEnum(['gaussian','lorentzian']),normalize:settingBool})}:{})},['action']),
    read:()=>({inset:inset??null,range:insetRange,mainRange:range,mainSettings:source?.settings,fwhmUnit:source?.fwhmUnit}),
    apply(values){
      assertFigureIdle();
      const {action,range:viewport,box,spectrum}=values as {action:'create'|'update'|'remove';range?:ScientificPlotViewport;box?:Partial<PlotInset['box']>;
        spectrum?:{mode?:'linked'|'local'}&Partial<NonNullable<PlotInset['spectrum']>>};
      if(viewport&&(!validPlotViewport(viewport)||source?.axisUnit==='nm'&&viewport.x[0]<=0))throw new Error('副图范围无效。');
      if(action==='create'){
        if(inset||!mainGeometry||!viewport||box||spectrum)throw new Error('新建副图需要一个有效的坐标范围。框位置和独立展宽在创建后编辑。');
        applyRange(viewport,'main',true);return;
      }
      if(!inset)throw new Error('当前主图没有副图。');
      if(action==='remove'){
        if(viewport||box||spectrum)throw new Error('关闭副图时请单独提交移除动作。');
        insetControls.remove();return;
      }
      if(!viewport&&!box&&!spectrum)throw new Error('请选择要修改的副图参数。');
      const patch:Partial<PlotInset>={};
      if(viewport){
        const mapped=insetMapping.viewport(viewport,true),previous=inset.coordinates?.[insetCoordinateKey];
        if(!validPlotViewport(mapped))throw new Error('副图范围无法转换为当前数据单位。');
        patch.coordinates={...inset.coordinates,[insetCoordinateKey]:{...previous,x:{...previous?.x,bounds:mapped.x},y:{...previous?.y,bounds:mapped.y}}};
      }
      if(box)patch.box={...inset.box,...box};
      if(spectrum){
        const {mode,...broadening}=spectrum,existing=inset.spectrum??insetControls.settings;
        if(mode==='linked'&&Object.keys(broadening).length)throw new Error('跟随主图时使用主图展宽。');
        if(mode!=='linked'&&!existing)throw new Error('该图形没有可编辑的副图展宽。');
        patch.spectrum=mode==='linked'?undefined:{...existing!,...broadening};
      }
      insetControls.change(patch);
    },
  };
  const mcpPort=mainGeometry&&range?<ResultsMcpPlotRegistration chartId={id} chartKey={p.appearanceKey===undefined?undefined:String(p.appearanceKey)} figureIdentity={`${identity}:${String(p.resetKey)}`} port={{
    read:()=>{
      const mainPart=plotPartCapabilities(main);
      const {heatmapThreshold,...saved}=figure as PlotFigureEdits&{heatmapThreshold?:number};
      const {zeroCentered,logarithmic,...linear}=saved.scatterScale??{};
      const reported=raster ? {...saved,presetId:heatmapPresetId(saved.presetId),
        style:saved.style ? {...saved.style,heatmapPalette:raster.palette} : saved.style,
        scatterScale:saved.scatterScale ? linear : undefined} : figure;
      return {title:figure.text?.title?.content??titles.title,xLabel:figure.text?.x?.content??titles.x,yLabel:figure.text?.y?.content??titles.y,
        family,figure:reported,range,metadata:p.metadata,formats,
        series:mainPart.series,textIds:mainPart.textIds,edits:mainPart.editOperations,parts:child?['main','inset']:['main'],
        partCapabilities:{main:mainPart,...(child?{inset:plotPartCapabilities(child)}:{})},
        presets:[...library.builtins,...library.personal].map(({id,label})=>({id,label})),defaultPresetId:library.defaultId,canUndo:record.canUndo,canRedo:record.canRedo};
    },
    edit:(change,which='main')=>{
      assertFigureIdle();
      if(which==='inset'&&!child)throw new Error('当前主图没有副图。');
      editCurrentPlot(change,which==='inset'?child!:main,record);
    },
    configuration:{canvas:plotCanvasConfiguration(main,assertFigureIdle),...(colorConfiguration?{'color-scale':colorConfiguration}:{}),
      ...(selectionConfiguration?{selection:selectionConfiguration}:{}),
      ...Object.fromEntries(Object.entries(p.mcpConfigurations??{}).map(([scope,settings])=>[scope,
      {...settings,apply:(patch:Record<string,unknown>)=>{assertFigureIdle();settings.apply(patch);}}])),...(p.mcpConfiguration?{presentation:{...p.mcpConfiguration,
      apply:(patch:Record<string,unknown>)=>{assertFigureIdle();p.mcpConfiguration!.apply(patch);}}}:{}),...(insetConfiguration?{inset:insetConfiguration}:{})},
    preset:presetId=>{assertFigureIdle();choose('main',presetId);},
    savePreset:label=>{
      assertFigureIdle();
      const snapshot=presetSnapshot('main'),id=library.save(label,snapshot);choose('main',id,snapshot);return id;
    },
    defaultPreset:library.makeDefault,
    export:(format,signal)=>captureExport(format,signal),
    canSelectPoint:Boolean(p.onSelectIndex&&!p.selectingZero),
    point(seriesId,pointIndex,action){
      const series=main.series.find(item=>item.id===seriesId),point=series?.points[pointIndex];
      if(!point)return;
      if(action==='select'){
        assertFigureIdle();
        if(!p.onSelectIndex||p.selectingZero||point.index===undefined||
          (main.pane.series?.[seriesId]?.hidden??main.style.line.hidden))return;
        pick(point);
      }
      return point;
    },
    isVisible:()=>!!svg.current?.getClientRects().length,
  }}/>:null;
  async function exportFigure(format: Exclude<PlotExportFormat,'raw'>, imageOptions?: Partial<ScientificPlotImageExportOptions>) {
    const node = svg.current;
    if (!node || exportController.current) return;
    const controller = new AbortController();
    exportController.current = controller; setExporting(true); setMessage('');
    try {
      const {blob,filename}=await captureExport(format,controller.signal,imageOptions);
      exportBlob(blob,filename,node.ownerDocument);
      setMessage(`已发起 ${format.toUpperCase()} 下载。`);
    } catch (error) {
      if (!controller.signal.aborted) setMessage(error instanceof Error ? error.message : '图表导出失败。');
    } finally {
      if (exportController.current === controller) exportController.current = null;
      if (!controller.signal.aborted) setExporting(false);
    }
  }

  if (!mainGeometry || !range) return <div ref={host}><p className="optimization-plot-empty">没有可绘制的数值。</p></div>;
  const box = gesture.box, geometry = mainGeometry;
  const imagePending=!!raster&&!raster.ready;
  const scaleFields=ruler&&<>
    {ruler.extraControls}
    <ScatterColorScaleFields value={ruler.value} onChange={ruler.change} endEdit={record.endGroup}/>
  </>;
  const actions = <div className="optimization-plot-options scientific-plot-tools scientific-plot-actions opus-segmented-plot-bar" aria-label="图像操作">
    <span className="opus-plot-btn-group">
      <button type="button" aria-label="返回上一级" disabled={!view.canGoBack} onClick={view.back} title="返回上一缩放视图"><span aria-hidden="true">↩</span><span className="opus-sr-only">返回上一级</span></button>
      <button type="button" aria-label="恢复视图" onClick={() => view.reset()} title="恢复坐标轴视图范围"><span aria-hidden="true">视图</span><span className="opus-sr-only">恢复视图</span></button>
      <button type="button" aria-label="恢复布局" onClick={current.resetLayout} title="恢复画布与标注默认布局"><span aria-hidden="true">布局</span><span className="opus-sr-only">恢复布局</span></button>
    </span>
    <span className="opus-plot-btn-group">
      <button type="button" aria-label="插入文字" onClick={current.insertText} title="在图上插入文字标注"><span aria-hidden="true">＋字</span><span className="opus-sr-only">插入文字</span></button>
      {insetControls && <button type="button" aria-label="框选副图区域" aria-pressed={creatingInset} onClick={insetControls.create} title="框选局部放大副图"><span aria-hidden="true">副图</span><span className="opus-sr-only">框选副图区域</span></button>}
      {!orbital&&(!raster||ruler&&raster.showScale!==false)&&<label className="plot-edit-check"><input type="checkbox" checked={current.showLegend} onChange={event => current.edit({showLegend: event.target.checked})}/><span aria-hidden="true">{raster?'色尺':'图例'}</span><span className="opus-sr-only">{raster?'显示色尺':'显示图例'}</span></label>}
    </span>
    <span className="opus-plot-btn-group">
      <button type="button" disabled={!record.canUndo} onClick={record.undo} aria-label="撤销" title="撤销">↶</button>
      <button type="button" disabled={!record.canRedo} onClick={record.redo} aria-label="重做" title="重做">↷</button>
    </span>
    <span className="opus-plot-btn-group opus-plot-btn-group-end">
      <ScientificImageCopyButton resetKey={p.resetKey} disabled={imagePending||p.exportReady===false} capture={capture}/>
      <ScientificPlotExportMenu disabled={exporting||p.exportReady===false}
        imagePreview={{
          title: p.exportLabel || titles.title,
          disabled: imagePending || p.exportReady === false,
          darkPreview,
          baseSize: () => ({ width: Math.round(nominalWidth), height: Math.round(nominalHeight) }),
          captureImage: (imageOptions, _owner, signal) => captureExport(imageOptions.format, signal, imageOptions),
          onExport: (imageOptions) => exportFigure(imageOptions.format, imageOptions),
        }}
        options={[
        {key: 'svg', disabled:imagePending, label: `${p.exportLabel ? `${p.exportLabel} · ` : ''}SVG`, run: () => void exportFigure('svg')},
        {key: 'png', disabled:imagePending, label: `${p.exportLabel ? `${p.exportLabel} · ` : ''}PNG`, run: () => void exportFigure('png')},
        ...(p.exportText&&!tableFormats.length ? [{key: 'txt', label: '数据 TXT', run: () => void exportFigure('txt')}] : []),
        ...tableFormats.map(format=>({key:format,label:'数据 '+format.toUpperCase(),run:()=>void exportFigure(format)})),
      ]}/>{p.children}
    </span>
  </div>;
  const canvasAspect = geometry.width / geometry.height;
  const guardedFloor = effectiveAspectGuard === 'square' ? 280 : effectiveAspectGuard === 'band' ? 300 : effectiveAspectGuard === 'wide' ? 280 : 0;
  const minStageHeight = p.minHeight !== undefined ? Math.max(p.minHeight, guardedFloor) : guardedFloor;
  const autoStageHeight = Math.max(minStageHeight, Math.round(sizing.width / canvasAspect));
  const stageHeight = sizing.height ?? autoStageHeight;
  const stageStyle: CSSProperties = {
    ...sizing.style(stageHeight),
    ...(minStageHeight > 0 ? { minHeight: minStageHeight } : {}),
    '--plot-canvas-width': geometry.width + 'px',
    '--plot-canvas-ratio': canvasAspect,
    '--scientific-plot-aspect': canvasAspect,
  } as CSSProperties;
  const displayScale = Math.min(sizing.width / geometry.width, stageHeight / geometry.height);
  const metadataJson = useMemo(() => JSON.stringify({
    ...(p.metadata && typeof p.metadata === 'object' ? p.metadata : { metadata: p.metadata }),
    appearance: style,
    viewport: range,
    reverseX: p.reverseX ?? false,
    reverseY: p.reverseY ?? false,
    ...(ruler ? { colorScale: ruler.value } : {}),
    ...(p.secondaryYAxis ? { secondaryYAxis: { label: p.secondaryYAxis.label, range: geometry.secondaryRange, toPrimaryScale: p.secondaryYAxis.toPrimaryScale } } : {}),
    ...(inset ? { inset: { box: inset.box, viewport: insetRange, spectrum: inset.spectrum } } : {}),
  }), [p.metadata, style, range, p.reverseX, p.reverseY, ruler?.value, p.secondaryYAxis, geometry.secondaryRange, inset, insetRange]);
  const externalGuides = p.guides ?? [];
  const mergeGuides = useCallback(
    (base: readonly PlotGuide[], displayValue: (axis: 'x' | 'y', value: number) => number) => {
      const merged: (PlotGuide & { displayValue: number; readOnly?: boolean })[] = base.map(guide => ({
        ...guide,
        displayValue: guide.followsZero ? 0 : displayValue(guide.axis, guide.value),
      }));
      const seen = new Set(merged.map(guide => guide.id));
      for (const guide of externalGuides) {
        if (seen.has(guide.id)) continue;
        seen.add(guide.id);
        merged.push({
          ...guide,
          displayValue: guide.followsZero ? 0 : displayValue(guide.axis, guide.value),
          readOnly: true,
        });
      }
      return merged;
    },
    [externalGuides],
  );
  const mainGuides = useMemo(() => mergeGuides(main.guides, main.displayValue), [mergeGuides, main.guides, main.displayValue]);
  const insetGuides = useMemo(() => child ? mergeGuides(child.guides, child.displayValue) : [], [mergeGuides, child?.guides, child?.displayValue]);
  function drawing(which: PlotPart) {
    const sub = which === 'inset', pane = panes[which]!, edit = pane.context, labels = sub ? insetTitles : titles;
    return <ScientificPlotDrawing id={`${id}-${which}`} geometry={pane.geometry} range={edit.range} part={which} edits={edit.pane} style={edit.style}
      title={labels.title} xLabel={labels.x} yLabel={labels.y} subtitle={sub ? undefined : p.subtitle}
      series={sub ? insetSeries : p.series} secondary={sub ? insetSecondary : p.secondaryYAxis} peaks={sub ? insetPeaks : p.spectrumPeaks}
      dataLayer={!sub&&(p.xRegions?.length||raster)?<>{p.xRegions?.map(({from,to,label},index)=>{
        const {x,top,bottom}=pane.geometry,left=x(from),right=x(to);
        return <rect key={index} data-plot-x-region={label} x={Math.min(left,right)} y={top}
          width={Math.abs(right-left)} height={bottom-top} fill={plotAccent} fillOpacity={.10}><title>{label}</title></rect>;
      })}{raster?.render(pane.geometry)}</>:undefined} selectionLabel={p.pointReadout?.kind ?? (p.trajectorySource ? 'Frame' : undefined)}
      legendLabels={sub ? undefined : legacy.names}
      selectedIndex={sub?undefined:effectiveSelectedIndex} selectedPoint={sub?undefined:effectiveSelectedPoint}
      indexedPoints={dense} pointById={p.trajectorySource?.pointById} showXTicks={p.showXTicks} showLegend={!raster && edit.showLegend} editable
      selectionMode={p.selectionMode??'x'} spectrum={spectrum} scatter={p.plotStyle==='scatter'} scatterSeriesIds={p.scatterSeriesIds} decimals={p.decimals}
      darkPreview={darkPreview} bandStructure={sub ? undefined : p.bandStructure}
      showResizeHandles={gesture.resizePart === which} gripScale={displayScale} themeAccent={plotAccent}
      guides={sub ? insetGuides : mainGuides}
      activeText={selected?.part === which && selected.target.kind === 'text' ? selected.target.id : undefined}
      onKeyboardPoint={!sub&&!dense&&(p.onSelectIndex||p.onSetZeroPoint)?pick:undefined}/>;
  }
  const renderedHeight = stage.current?.clientHeight ?? stageHeight;
  const tooltip = hover && !canInspect && hover.point.y !== null && <PlotPointReadout {...hover} p={p}
    width={stage.current?.clientWidth ?? 320} height={renderedHeight}/>;
  const annotate = spectrum && selected?.target.kind === 'point' && selected.point && focused ? () => {
    const {part, target, point, location} = selected;
    if (target.kind !== 'point' || !point) return;
    const peaks = part === 'inset' ? insetPeaks : p.spectrumPeaks;
    const primary = part === 'inset' ? insetSeries[0] : p.series[0];
    const row = peaks?.findIndex(item => item.index !== undefined && item.index === point.index) ?? -1;
    const labelId = `peak:${plotPointKey(row >= 0 && primary ? primary.id : target.id, row >= 0 ? row : target.index)}`;
    if (focused.pane.text?.[labelId]?.content === undefined) {
      focused.editText(labelId, {content: `${Number(point.x.toPrecision(7))}${p.pointReadout?.xUnit ? ' ' + p.pointReadout.xUnit : ''}`});
    }
    selectTarget(part, {kind: 'text', id: labelId}, location, undefined, true);
  } : undefined;
  const canvas = <div className="scientific-plot-viewport"><div ref={assignStage} className="scientific-plot-stage"
    data-plot-size={sizing.height === undefined ? 'automatic' : undefined}
    data-plot-screen-size={sizing.height === undefined ? 'auto' : 'manual'}
    data-aspect-guard={effectiveAspectGuard} style={stageStyle}>
    <svg ref={svg} xmlns="http://www.w3.org/2000/svg" width={geometry.width} height={geometry.height} viewBox={`0 0 ${geometry.width} ${geometry.height}`}
      className={`optimization-energy-svg scientific-plot-svg is-editable${creatingInset || p.selectingZero ? ' is-picking' : ''}`}
      role="group" tabIndex={0} aria-label={p.ariaLabel ?? p.title} data-testid={p.testId} fontFamily={plotFontFamily(style.fonts.ticks.font)}
      aria-keyshortcuts={p.trajectorySource && dense ? 'ArrowLeft ArrowRight Home End' : undefined}
      data-plot-style={p.plotStyle ?? 'numeric'} data-line-preset={spectrum ? undefined : style.line.point.hollow ? 'hollow' : 'solid'}
      data-aspect-guard={effectiveAspectGuard} data-plot-dark-preview={darkPreview ? 'true' : undefined}
      data-plot-page-mm={style.canvas.width} data-plot-page-height-mm={style.canvas.height}
      data-plot-left={geometry.left} data-plot-right={geometry.right} data-plot-top={geometry.top} data-plot-bottom={geometry.bottom}
      data-x-min={range.x[0]} data-x-max={range.x[1]} data-y-min={range.y[0]} data-y-max={range.y[1]} data-reverse-x={p.reverseX ?? false} data-reverse-y={p.reverseY ?? false}
      onPointerDown={event => {event.currentTarget.setAttribute('data-pointer-focus', 'true'); gesture.start(event);}}
      onBlur={event => event.currentTarget.removeAttribute('data-pointer-focus')}
      onKeyDown={event => event.currentTarget.removeAttribute('data-pointer-focus')}
      onPointerMove={gesture.move} onPointerUp={event => gesture.finish(event)} onPointerCancel={event => gesture.finish(event, true)}
      onLostPointerCapture={event=>gesture.finish(event,true)} onAuxClick={event=>{if(event.button===1)event.preventDefault();}}
      onPointerLeave={() => {gesture.leave(); setHover(undefined); raster?.readout?.();}} onContextMenu={gesture.contextMenu}>
      <title>{main.pane.text?.title?.content ?? titles.title}</title><desc>{`${titles.x}；${titles.y}`}</desc>
      <metadata>{metadataJson}</metadata>
      {drawing('main')}
      {showScale && ruler && <ScientificScatterColorScale value={ruler.value} frame={geometry} onChange={ruler.change}
        positionForScalar={ruler.positionForScalar} caption={ruler.caption} darkPreview={darkPreview}
        titleSelected={selected?.target.kind==='text'&&selected.target.id==='color-legend'}
        onOpenSettings={at=>{setSelected(undefined);setPanel('series');setScalePopup(scaleAt(at));}}
        onOpenTitle={(at,editText)=>selectTarget('main',{kind:'text',id:'color-legend'},scaleAt(at),undefined,editText)}
        onDeleteTitle={()=>main.removeText('color-legend')}/>}
      {insetBox && insetGeometry && <g data-plot-part="inset" data-plot-inset="true" transform={`translate(${insetBox.x} ${insetBox.y})`}>
        {drawing('inset')}
      </g>}
      {box && <rect data-plot-interaction="zoom" x={Math.min(box.start.x, box.end.x)} y={Math.min(box.start.y, box.end.y)}
        width={Math.abs(box.start.x-box.end.x)} height={Math.abs(box.start.y-box.end.y)} fill={`${plotAccent}1c`} stroke={plotAccent} pointerEvents="none"/>}
    </svg>
    {tooltip}
    {scalePopup && ruler ? <PlotQuickPopover title="色尺" anchor={scalePopup} onClose={closeSettings}
      remove={()=>{main.edit({showLegend:false});closeSettings();}}>{scaleFields}</PlotQuickPopover>
    : canInspect && selected && focused && <PlotQuickControls key={JSON.stringify([selected.part, selected.target, selected.editText])}
      context={focused} target={selected.target} anchor={selected.location} onClose={closeSettings} inset={insetControls}
      editText={selected.editText} onAnnotate={annotate}
      onSetZero={selected.point && selected.part === 'main' && p.onSetZeroPoint ? () => p.onSetZeroPoint?.(selected.point!) : undefined}
      remove={canRemovePlotTarget(selected.target) ? removeTarget : undefined}/>}
  </div></div>;
  const notices = (message || projection?.error) && <DismissibleNotice role={projection?.error ? 'alert' : 'status'}>{projection?.error || message}</DismissibleNotice>;
  const drawerNode = p.drawer ? (
    <AnalysisDrawer
      title={p.drawerTitle ?? '数据与辅助设置'}
      summary={p.drawerSummary}
      defaultOpen={p.drawerDefaultOpen}
      onDetach={p.onDetachDrawer}
    >
      {p.drawer}
    </AnalysisDrawer>
  ) : null;
  const content = <>{canvas}{actions}{drawerNode}{notices}</>;
  const sidebar=<>
        <PlotPresetControls library={library} active={raster?heatmapPresetId(current.pane.presetId):current.pane.presetId??appearance.stored.linePreset} style={presetSnapshot(part)}
          onChoose={(id, saved) => choose(part, id, saved)} onRestore={() => choose(part, library.defaultId, undefined, true)}/>
        <nav className="plot-edit-tabs" aria-label="绘图参数">
          {plotPanels.filter(([key])=>(part!=='inset'||key!=='canvas')&&(!raster||ruler||key!=='series')).map(([key,label])=>
            <button key={key} type="button" aria-selected={panel===key} onClick={()=>setPanel(key)}>
              {key==='series'&&raster?'色尺':histogram&&key==='series'?'柱形':label}</button>)}
          {insetControls && <button type="button" aria-selected={panel === 'inset'} onClick={() => {setPart(inset ? 'inset' : 'main'); setPanel('inset');}}>副图</button>}
        </nav>
        {inset && <label>编辑对象<select value={part} aria-label="编辑对象" onChange={event => {
          const next=event.target.value as PlotPart;
          setPart(next);
          if(next==='inset'&&panel==='canvas')setPanel('inset');
        }}>
          <option value="main">主图</option><option value="inset">副图</option>
        </select></label>}
        {ruler&&panel==='series' ? scaleFields : <PlotInspector panel={panel} context={panel === 'inset' && child ? child : current}
          target={canInspect && selected?.part === part ? selected.target : undefined} inset={insetControls}/>}
  </>;
  return <div ref={host} className={`scientific-plot interactive-scientific-plot${p.responsive !== false ? ' optimization-plot-responsive' : ''}`} onKeyDown={keyboard}>
    {mcpPort}
    {p.embeddedPresetEditor?<div className="plot-preset-dialog-body">
      <div className="plot-preset-art">{content}</div><aside className="plot-preset-fields">{sidebar}</aside>
    </div>:<>
      <PlotEditorToolbar data={p.toolbar} library={library} active={raster?heatmapPresetId(figure.presetId):figure.presetId??appearance.stored.linePreset}
        onChoose={(id,saved)=>choose('main',id,saved)} style={presetSnapshot('main')} onAdvanced={()=>{gesture.hideResizeHandles();setAdvanced(true);}}/>
      {advanced ? <PlotSettingsWindow category={category} ownerDocument={host.current?.ownerDocument} onKeyDown={keyboard}
        onClose={() => {gesture.hideResizeHandles();closeSettings();setAdvanced(false);setPart('main');setCreatingInset(false);}}
        figure={content} sidebar={sidebar}/> : content}
    </>}
  </div>;
}

function PlotPointReadout({point, location, width, height, p}: {
  point: ScientificPlotPoint; location: PlotPosition; width: number; height: number; p: ScientificPlotProps;
}) {
  const config = p.pointReadout;
  const label = config?.kind ?? (
    p.plotStyle === 'spectrum' ? 'Peak'
      : p.plotStyle === 'band' || Boolean(p.bandStructure) ? 'Band'
        : p.trajectorySource ? 'Frame'
          : 'Point'
  );
  const index = point.readoutId ?? (label === 'Iteration' || label === 'Source Node' ? point.x : point.index === undefined ? '' : point.index + 1);
  const value = (number: number, unit?: string) => {
    const text = p.decimals === undefined ? fullPrecisionValue(number) : formatResultValue(number, p.decimals);
    return (unit === 'Eh' || unit === 'hartree' ? decimalEnergyValue(text) : text) + (unit ? ` ${unit}` : '');
  };
  const headerText =
    point.label && !config?.kind && label !== 'Frame' && label !== 'Source Node'
      ? point.label
      : `${label}${index !== '' ? ` ${index}` : ''}${label === 'Source Node' && point.markerLabel ? ` · ${point.markerLabel}` : ''}`;
  return <div className="plot-point-readout" data-testid="plot-point-readout" style={{
    left: clampPlot(location.x + 9, 5, Math.max(5, width - 164)),
    top: clampPlot(location.y - 25, 3, Math.max(3, height - 51)),
  }}>{label==='Orbital'&&point.tooltip ? point.tooltip.split('\n').map((line,i)=><span key={i}>{line}</span>):<>
    <span>{headerText}</span>
    <span>X {label==='Bin'&&point.xEnd!==undefined
      ? `${value(point.x)} – ${value(point.xEnd,config?.xUnit)}` : value(point.x,config?.xUnit)}</span>
    <span>Y {value(point.y!, config?.yUnit)}</span></>}</div>;
}
