import type { MeshFinishSettings } from '../mesh-appearance';
import type { SurfaceAppearancePresetId } from '../surface-appearance-presets';

export const SURFACE_DISPLAY_FAMILIES = ['orbital', 'electron-hole', 'surface:esp', 'surface:alie', 'surface:hirshfeld', 'interaction:iri', 'interaction:rdg', 'interaction:igmh', 'interaction:migm', 'interaction:igm', 'vibration'] as const;
export type SurfaceDisplayFamily = typeof SURFACE_DISPLAY_FAMILIES[number];
export interface MeshAppearanceSnapshot {
  presetId: SurfaceAppearancePresetId | 'custom';
  /** Orbital: positive, negative. Electron-hole: hole, electron. Maps: low to high; ESP/ALIE one color means a solid density surface. */
  colors: string[];
  finish: MeshFinishSettings;
  /** Optional in all mesh families; absence in legacy defaults preserves Local opacity. */
  opacity?: number;
}
export interface VibrationAppearanceSnapshot {
  presetId: 'standard' | 'teal' | 'custom';
  vector: { color: string; radius: number; radiusRatio: number; mid: number };
}
export type SurfaceAppearanceSnapshot = MeshAppearanceSnapshot | VibrationAppearanceSnapshot;
export interface NamedOrbitalAppearance { name: string; appearance: MeshAppearanceSnapshot & { opacity: number } }
export interface SurfaceDisplayPreferencesSnapshot {
  value: Partial<Record<SurfaceDisplayFamily, SurfaceAppearanceSnapshot>>;
  writable: boolean;
  error?: string;
  version: string;
  namedOrbitalPresets?: NamedOrbitalAppearance[];
}
export interface SurfaceDisplayPreferencesBridge {
  readSurfaceDisplayPreferences(): Promise<SurfaceDisplayPreferencesSnapshot>;
  writeSurfaceDisplayPreferences(request: { baseVersion: string; family: SurfaceDisplayFamily; appearance: SurfaceAppearanceSnapshot; name?: string }): Promise<SurfaceDisplayPreferencesSnapshot>;
  restoreSurfaceDisplayPreferences(request: { baseVersion: string; family: SurfaceDisplayFamily }): Promise<SurfaceDisplayPreferencesSnapshot>;
}
