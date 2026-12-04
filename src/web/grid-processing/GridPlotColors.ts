import {interpolateColor} from '../../results/zero-centered-color';
import {canonicalHeatmapPalette, defaultHeatmapPalette, type PlotHeatmapPalette, type SavedPlotHeatmapPalette} from '../../results/scientific-plot-editing';
import {surfaceAppearancePreset} from '../../results/surface-appearance-presets';

export type GridPlotColorKind = PlotHeatmapPalette;
const viridis = ['#440154','#482878','#3e4989','#31688e','#26828e','#1f9e89','#35b779','#6ece58','#b5de2b','#fde725'];
const redBlue = ['#053061','#2166ac','#4393c3','#92c5de','#d1e5f0','#f7f7f7','#fddbc7','#f4a582','#d6604d','#b2182b','#67001f'];
const bgr = ['#0000cd','#00cce0','#00ce00','#e4e000','#df0000'];
const sequential = ['#eff9f4','#b2e5d1','#68bda8','#26877d','#0a453f'];

const esp = surfaceAppearancePreset('gallery-esp')!;
const paletteColors:Record<GridPlotColorKind,readonly string[]> = {
  'blue-white-red':[esp.lowColor,esp.middleColor,esp.highColor], green:sequential,
  viridis, 'navy-white-burgundy':redBlue, vesta:bgr,
};

export function gridPlotPaletteColors(palette:SavedPlotHeatmapPalette) {
  return paletteColors[canonicalHeatmapPalette(palette) ?? defaultHeatmapPalette];
}

export function storedGridPlotPalette({stored,presetId,card,legacy,fallback}: {
  stored?:SavedPlotHeatmapPalette; presetId?:string; card?:SavedPlotHeatmapPalette;
  legacy?:SavedPlotHeatmapPalette; fallback:PlotHeatmapPalette;
}) {
  // Earlier charts recorded a metadata-based guess in the generic source preset.
  const oldGuess=stored && canonicalHeatmapPalette(stored)!==stored && (!presetId||presetId==='source');
  return (oldGuess ? undefined : stored) ?? card ?? legacy ?? fallback;
}

export interface GridPlotColorMapping {
  range:readonly [number,number];
  colors:readonly string[];
  tickValues:readonly number[];
  decimals:number;
  position(value:number):number;
}

export function gridPlotDataExtent(values:readonly (number|null)[], readMissing?:(index:number)=>number|null):[number,number] {
  let low = Infinity, high = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const value = values[i] ?? readMissing?.(i) ?? null;
    if (value === null || !Number.isFinite(value)) continue;
    low = Math.min(value,low);
    high = Math.max(value,high);
  }
  if (low > high) return [0,1];
  if (low === high) {
    if (!low) return [-1,1];
    const delta = Math.abs(low)/10;
    const bounds:[number,number] = [low-delta,high+delta];
    if (bounds.every(Number.isFinite) && bounds[0] !== bounds[1]) return bounds;
    return low > 0 ? [0,low] : [low,0];
  }
  return [low,high];
}

export function gridPlotColorMapping(kind:SavedPlotHeatmapPalette, extent:readonly [number,number],
  overrides?:{range?:readonly [number,number];colors?:readonly string[]}):GridPlotColorMapping {
  const limit = (value:number) => Math.max(0, Math.min(1,value));
  const colors = overrides?.colors ?? gridPlotPaletteColors(kind);
  const [low,high] = overrides?.range ?? restoredHeatmapRange(kind,extent);
  const range = [low,high] as const;
  const widthScale = Math.max(Math.abs(low),Math.abs(high));
  const scaledLow = low/widthScale, scaledSpan = high/widthScale-scaledLow;
  const span=high-low;
  const position = (value:number) => limit(Number.isFinite(span) ? (value-low)/span : (value/widthScale-scaledLow)/scaledSpan);
  const tickValues = Array.from({length:5},(_,i) => low*(1-i/4) + high*(i/4));
  const step = high/4-low/4;
  const decimals = Math.max(0, Math.min(8,1-Math.floor(Math.log10(Math.abs(step) || 1))));
  return {range,colors,tickValues,decimals,position};
}

/** Only an explicitly retained legacy preset carries its historical automatic endpoints. */
function restoredHeatmapRange(kind:SavedPlotHeatmapPalette,extent:readonly [number,number]):readonly [number,number] {
  if (kind==='elf') return [0,1];
  if (kind!=='signed' && kind!=='spin-density') return extent;
  const magnitude=Math.max(Math.abs(extent[0]),Math.abs(extent[1])) || 1;
  const formerLimit=kind==='spin-density' ? 10**Math.ceil(Math.log10(magnitude)) : magnitude;
  const maximum=Number.isFinite(formerLimit) ? formerLimit : magnitude;
  return [-maximum,maximum];
}

const pixelPalettes = new WeakMap<readonly string[],Uint8ClampedArray>();

export function gridPlotPixelLut(mapping:GridPlotColorMapping) {
  const cached = pixelPalettes.get(mapping.colors);
  if (cached) return cached;
  const pixels = new Uint8ClampedArray(4097*4);
  for (let index = 0; index <= 4096; index++) {
    const color = interpolateColor(index/4096,mapping.colors);
    const offset = 4*index;
    pixels[offset] = parseInt(color.slice(1,3),16);
    pixels[offset+1] = parseInt(color.slice(3,5),16);
    pixels[offset+2] = parseInt(color.slice(5,7),16);
    pixels[offset+3] = 255;
  }
  pixelPalettes.set(mapping.colors,pixels);
  return pixels;
}
