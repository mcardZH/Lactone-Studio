import type { MeshFinishSettings } from '../../results/mesh-appearance';
import type { MeshAppearanceSnapshot, SurfaceDisplayFamily } from '../../results/platform/surface-display-preferences';
import type { AppearancePresetCard } from '../AppearancePresetPicker';
import surfaceVestaDensityPreview from './appearance-previews/surface-vesta-density.png';
import surfaceVestaEspPreview from './appearance-previews/surface-vesta-esp.png';
import surfaceVestaHirshfeldPreview from './appearance-previews/surface-vesta-hirshfeld.png';
import surfaceVestaIgmhPreview from './appearance-previews/surface-vesta-igmh.png';
import surfaceVestaIriPreview from './appearance-previews/surface-vesta-iri.png';
import type { InteractionDisplaySettings } from './interaction-controls-contracts';
import type { SurfaceDisplaySettings } from './surface-controls-contracts';

export type VestaSurfacePresetId =
  | 'vesta:esp'
  | 'vesta:density'
  | 'vesta:hirshfeld'
  | 'vesta:iri'
  | 'vesta:igmh';

export interface VestaSurfacePreset {
  id: VestaSurfacePresetId;
  label: string;
  coloring: 'mapped' | 'solid';
  colors: readonly string[];
  finish: MeshFinishSettings;
  opacity: number;
  preview: string;
}

/** Exact VESTA signed/translucent Fresnel material parameters supported by ES's locked WebGL shader
 * and Electron desktop surface-display-preferences validator (`facingOpacity: true`). */
export const VESTA_MESH_FINISH: MeshFinishSettings = Object.freeze({
  preset: 'custom',
  specular: 0,
  exponent: 127,
  ambient: 0.235,
  diffuse: 0.69,
  facingOpacity: true,
});

export const VESTA_MESH_OPACITY = 0.76;

const PRESET_LIST: readonly VestaSurfacePreset[] = Object.freeze([
  {
    id: 'vesta:esp',
    label: 'VESTA 透光·ESP',
    coloring: 'mapped',
    colors: ['#0000ff', '#ffffff', '#ff0000'],
    finish: { ...VESTA_MESH_FINISH },
    opacity: VESTA_MESH_OPACITY,
    preview: surfaceVestaEspPreview,
  },
  {
    id: 'vesta:density',
    label: 'VESTA 透光·单色密度',
    coloring: 'solid',
    colors: ['#ffe838'],
    finish: { ...VESTA_MESH_FINISH },
    opacity: VESTA_MESH_OPACITY,
    preview: surfaceVestaDensityPreview,
  },
  {
    id: 'vesta:hirshfeld',
    label: 'VESTA 透光·Hirshfeld',
    coloring: 'mapped',
    colors: ['#ff0000', '#ffffff', '#0000ff'],
    finish: { ...VESTA_MESH_FINISH },
    opacity: VESTA_MESH_OPACITY,
    preview: surfaceVestaHirshfeldPreview,
  },
  {
    id: 'vesta:iri',
    label: 'VESTA 透光·IRI',
    coloring: 'mapped',
    colors: ['#0000ff', '#00ff00', '#ff0000'],
    finish: { ...VESTA_MESH_FINISH },
    opacity: VESTA_MESH_OPACITY,
    preview: surfaceVestaIriPreview,
  },
  {
    id: 'vesta:igmh',
    label: 'VESTA 透光·IGMH',
    coloring: 'mapped',
    colors: ['#0000ff', '#00ff00', '#ff0000'],
    finish: { ...VESTA_MESH_FINISH },
    opacity: VESTA_MESH_OPACITY,
    preview: surfaceVestaIgmhPreview,
  },
]);

export function vestaSurfacePreset(id: string): VestaSurfacePreset | undefined {
  return PRESET_LIST.find(item => item.id === id);
}

export function isVestaFinish(finish?: MeshFinishSettings): boolean {
  if (!finish || finish.facingOpacity !== true) return false;
  return finish.specular === 0
    && finish.exponent === 127
    && Math.abs((finish.ambient ?? 0) - 0.235) < 1e-4
    && Math.abs((finish.diffuse ?? 0) - 0.69) < 1e-4;
}

export function vestaPresetCardsFor(ids: readonly VestaSurfacePresetId[]): readonly AppearancePresetCard[] {
  return ids.flatMap(id => {
    const preset = vestaSurfacePreset(id);
    return preset ? [{ id: preset.id, label: preset.label, preview: preset.preview }] : [];
  });
}

export function vestaPresetIdsForFamily(family: Exclude<SurfaceDisplayFamily, 'vibration'>): readonly VestaSurfacePresetId[] {
  if (family === 'surface:esp' || family === 'surface:alie') return ['vesta:esp', 'vesta:density'];
  if (family === 'surface:hirshfeld') return ['vesta:hirshfeld'];
  if (family === 'interaction:iri' || family === 'interaction:rdg') return ['vesta:iri'];
  if (family === 'interaction:igmh' || family === 'interaction:igm' || family === 'interaction:migm') return ['vesta:igmh'];
  return [];
}

const customFromVestaOwners = new WeakSet<object>();
export function markVestaCustomEdit<T extends object>(target: T): T {
  customFromVestaOwners.add(target);
  return target;
}

export function matchVestaPresetId(
  ids: readonly VestaSurfacePresetId[],
  colors: readonly string[] | undefined,
  finish: MeshFinishSettings | undefined,
  opacity: number | undefined,
  coloring?: 'mapped' | 'solid',
  owner?: object,
): VestaSurfacePresetId | undefined {
  if (owner && customFromVestaOwners.has(owner)) return undefined;
  if (!colors?.length || !isVestaFinish(finish)) return undefined;
  if (opacity !== undefined && Math.abs(opacity - VESTA_MESH_OPACITY) > 0.005) return undefined;
  const lower = colors.map(c => c.toLowerCase());
  for (const id of ids) {
    const preset = vestaSurfacePreset(id);
    if (!preset) continue;
    if (coloring && preset.coloring !== coloring) continue;
    if (preset.colors.length === lower.length && preset.colors.every((c, idx) => c.toLowerCase() === lower[idx])) {
      return id;
    }
  }
  return undefined;
}

export function vestaAppearanceSnapshot(id: VestaSurfacePresetId): MeshAppearanceSnapshot {
  const preset = vestaSurfacePreset(id)!;
  return {
    presetId: 'custom',
    colors: [...preset.colors],
    finish: { ...preset.finish },
    opacity: preset.opacity,
  };
}

export function applyVestaToMappedSurface(display: SurfaceDisplaySettings, id: VestaSurfacePresetId): SurfaceDisplaySettings {
  const preset = vestaSurfacePreset(id);
  if (!preset) return display;
  if (preset.coloring === 'solid') {
    return {
      ...display,
      appearancePreset: 'custom',
      coloring: 'solid',
      solidColor: preset.colors[0],
      finish: { ...preset.finish },
      opacity: preset.opacity,
    };
  }
  return {
    ...display,
    appearancePreset: 'custom',
    coloring: 'mapped',
    colors: [...preset.colors],
    reverse: false,
    finish: { ...preset.finish },
    opacity: preset.opacity,
  };
}

export function applyVestaToInteraction(display: InteractionDisplaySettings, id: VestaSurfacePresetId): InteractionDisplaySettings {
  const preset = vestaSurfacePreset(id);
  if (!preset) return display;
  return {
    ...display,
    appearancePreset: 'custom',
    color: display.color ? { ...display.color, colors: [...preset.colors], reverse: false } : null,
    finish: { ...preset.finish },
    opacity: preset.opacity,
  };
}

export function applyVestaToHirshfeld<T extends { opacity: number; finish?: MeshFinishSettings; reverse: boolean; colors?: readonly string[] }>(
  display: T,
  id: VestaSurfacePresetId,
): T & { appearancePreset: 'custom'; colors: string[] } {
  const preset = vestaSurfacePreset(id)!;
  return {
    ...display,
    appearancePreset: 'custom',
    colors: [...preset.colors],
    reverse: false,
    finish: { ...preset.finish },
    opacity: preset.opacity,
  };
}
