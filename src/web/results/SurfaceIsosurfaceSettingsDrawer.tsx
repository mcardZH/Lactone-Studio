import type { ReactNode } from 'react';
import type { MeshFinishSettings } from '../../results/mesh-appearance';
import {
  applySurfaceAppearancePreset,
  customizeSurfaceAppearance,
  surfaceAppearancePreset,
  type SurfaceAppearancePresetId,
} from '../../results/surface-appearance-presets';
import { InputSettingsStack } from '../InputSettingsFields';
import { InputSettingsCheckbox } from '../InputSettingsLayout';
import { SliderNumberInput } from '../SliderNumberInput';
import { AnalysisDrawer } from './AnalysisDrawer';
import AnalysisColorbarLayoutControls from './AnalysisColorbarLayoutControls';
import type { AnalysisColorbarLayout } from './analysis-colorbar-layout';
import type { AnalysisColorbar } from './analysis-display';
import MeshFinishControls from './MeshFinishControls';
import type { OrbitalPhaseMode } from './orbital-display';
import SurfaceAppearanceControls, { type LocalAppearanceId } from './SurfaceAppearanceControls';
import {
  vestaPresetCardsFor,
  vestaSurfacePreset,
  type VestaSurfacePresetId,
} from './vesta-surface-presets';

export type SurfaceIsosurfacePresetFamily =
  | 'orbital'
  | 'igmh'
  | 'iri'
  | 'rdg'
  | 'esp'
  | 'density'
  | 'hirshfeld';

export interface SurfaceIsosurfaceLayerState {
  visible?: boolean;
  isovalue: number;
  opacity: number;
  positiveColor?: string;
  negativeColor?: string;
  colors?: readonly string[];
  finish?: MeshFinishSettings;
  appearancePreset?: LocalAppearanceId;
  namedVestaPresetId?: VestaSurfacePresetId;
}

export interface SurfaceIsosurfaceSettingsDrawerProps {
  /** Drawer heading (default `"绘图设置"`). */
  title?: string;
  /** Concise collapsed summary (defaults to current isovalue & opacity). */
  summary?: string;
  /** Controlled open state. */
  open?: boolean;
  /** Default open state (defaults to `false` so plots & lists keep vertical focus). */
  defaultOpen?: boolean;
  onOpenChange?(open: boolean): void;
  /** Scientific family used to filter mutually-exclusive appearance & VESTA presets. */
  presetFamily: SurfaceIsosurfacePresetFamily;
  layer: SurfaceIsosurfaceLayerState;
  onLayerChange(next: SurfaceIsosurfaceLayerState): void;
  isovalueLabel?: string;
  isovalueUnit?: string;
  isovalueRange?: readonly [min: number, max: number, step: number];
  showVisibleToggle?: boolean;
  visibleLabel?: string;
  /** Periodic Bloch-state phase slot (`real` ± vs `complex` phase color) for S06 crystal orbitals. */
  phaseMode?: OrbitalPhaseMode;
  onPhaseModeChange?(mode: OrbitalPhaseMode): void;
  /** Optional 3D colorbar layout controls for mapped surfaces / IGMH / IRI / RDG (S08). */
  colorbarLayout?: AnalysisColorbarLayout;
  onColorbarLayoutChange?(layout: AnalysisColorbarLayout): void;
  colorbar?: AnalysisColorbar | null;
  disabled?: boolean;
  /** Optional extra controls rendered at the bottom of the drawer (e.g. export actions). */
  extraControls?: ReactNode;
  className?: string;
  testId?: string;
}

function familyPresets(family: SurfaceIsosurfacePresetFamily): {
  presets: readonly SurfaceAppearancePresetId[];
  vestaIds: readonly VestaSurfacePresetId[];
} {
  switch (family) {
    case 'orbital':
      return { presets: ['orbital'], vestaIds: [] };
    case 'igmh':
      return { presets: ['gallery-igmh'], vestaIds: ['vesta:igmh'] };
    case 'iri':
    case 'rdg':
      return { presets: ['gallery-iri'], vestaIds: ['vesta:iri'] };
    case 'esp':
      return { presets: ['gallery-esp'], vestaIds: ['vesta:esp'] };
    case 'hirshfeld':
      return { presets: ['hirshfeld'], vestaIds: ['vesta:hirshfeld'] };
    case 'density':
    default:
      return { presets: ['gallery-density'], vestaIds: ['vesta:density'] };
  }
}

/**
 * Unified Multiwfn-free collapsible isosurface & colorbar plot-settings drawer (DEC-36).
 *
 * Aligns molecular and periodic orbitals (`S06`) and non-covalent interaction panels (`S08` IGMH/IRI/RDG)
 * under one tucked-away "绘图设置" drawer with mutually-exclusive presets, VESTA translucent finish,
 * `<SliderNumberInput>` continuous sliders (no plastic frames), and optional 3D colorbar settings.
 */
export function SurfaceIsosurfaceSettingsDrawer({
  title = '绘图设置',
  summary,
  open,
  defaultOpen = false,
  onOpenChange,
  presetFamily,
  layer,
  onLayerChange,
  isovalueLabel = '等值面阈值',
  isovalueUnit = 'a.u.',
  isovalueRange = [0.001, 0.2, 0.001],
  showVisibleToggle = true,
  visibleLabel = '显示等值面',
  phaseMode,
  onPhaseModeChange,
  colorbarLayout,
  onColorbarLayoutChange,
  colorbar,
  disabled = false,
  extraControls,
  className,
  testId,
}: SurfaceIsosurfaceSettingsDrawerProps) {
  const { presets, vestaIds } = familyPresets(presetFamily);
  const namedPresets = vestaIds.length > 0 ? vestaPresetCardsFor(vestaIds) : [];
  const computedSummary =
    summary ??
    `等值 ${Number.isFinite(layer.isovalue) ? layer.isovalue.toFixed(3) : '—'} · 不透明度 ${Math.round(
      (layer.opacity ?? 1) * 100,
    )}%`;

  const applyPreset = (id: LocalAppearanceId) => {
    if (id === 'custom') {
      onLayerChange({
        ...customizeSurfaceAppearance(layer),
        namedVestaPresetId: undefined,
      });
      return;
    }
    const row = surfaceAppearancePreset(id);
    if (!row) {
      onLayerChange({ ...layer, appearancePreset: id, namedVestaPresetId: undefined });
      return;
    }
    if (presetFamily === 'orbital') {
      const next = applySurfaceAppearancePreset(
        {
          positiveColor: layer.positiveColor ?? '#2563eb',
          negativeColor: layer.negativeColor ?? '#dc2626',
          opacity: layer.opacity,
          finish: layer.finish,
          appearancePreset: layer.appearancePreset,
        },
        id,
      );
      onLayerChange({
        ...layer,
        positiveColor: next.positiveColor,
        negativeColor: next.negativeColor,
        opacity: next.opacity,
        finish: next.finish,
        appearancePreset: next.appearancePreset,
        namedVestaPresetId: undefined,
      });
      return;
    }
    onLayerChange({
      ...layer,
      appearancePreset: id,
      namedVestaPresetId: undefined,
      colors: [row.lowColor, row.middleColor, row.highColor],
      finish: { ...row.finish },
      opacity: row.opacity ?? layer.opacity,
    });
  };

  const applyVestaPreset = (id: string) => {
    const preset = vestaSurfacePreset(id as VestaSurfacePresetId);
    if (!preset) return;
    onLayerChange({
      ...layer,
      appearancePreset: 'custom',
      namedVestaPresetId: preset.id,
      colors: [...preset.colors],
      finish: { ...preset.finish },
      opacity: preset.opacity,
    });
  };

  const [isoMin, isoMax, isoStep] = isovalueRange;

  return (
    <AnalysisDrawer
      title={title}
      summary={computedSummary}
      open={open}
      defaultOpen={defaultOpen}
      onOpenChange={onOpenChange}
      className={`es-surface-settings-drawer${className ? ` ${className}` : ''}`}
      testId={testId ?? 'es-surface-settings-drawer'}
    >
      <InputSettingsStack className="es-surface-settings-stack">
        {showVisibleToggle && (
          <InputSettingsCheckbox
            label={visibleLabel}
            checked={layer.visible !== false}
            disabled={disabled}
            onChange={(visible) => onLayerChange({ ...layer, visible })}
          />
        )}

        <SliderNumberInput
          label={isovalueLabel}
          value={layer.isovalue}
          min={isoMin}
          max={isoMax}
          step={isoStep}
          unit={isovalueUnit}
          allowOutOfSliderBounds
          disabled={disabled}
          onChange={(isovalue) => onLayerChange({ ...layer, isovalue })}
        />

        <SliderNumberInput
          label="不透明度"
          value={layer.opacity}
          min={0.05}
          max={1}
          step={0.01}
          disabled={disabled}
          onChange={(opacity) => onLayerChange({ ...layer, opacity })}
        />

        {onPhaseModeChange && (
          <label className="es-surface-phase-row">
            <span>波函数相位</span>
            <select
              aria-label="等值面波函数相位模式"
              value={phaseMode ?? 'real'}
              disabled={disabled}
              onChange={(event) => onPhaseModeChange(event.target.value as OrbitalPhaseMode)}
            >
              <option value="real">实相位（±等值面）</option>
              <option value="complex">复相位（相位角着色）</option>
            </select>
          </label>
        )}

        <SurfaceAppearanceControls
          label="等值面外观"
          presets={phaseMode === 'complex' ? [] : presets}
          value={layer.appearancePreset ?? 'custom'}
          namedPresets={phaseMode === 'complex' ? [] : namedPresets}
          selectedNamedPreset={layer.namedVestaPresetId}
          onNamedPreset={applyVestaPreset}
          onChange={applyPreset}
        >
          {presetFamily === 'orbital' && phaseMode === 'complex' && (
            <p className="es-surface-complex-phase-note" data-testid="es-surface-complex-phase-note">
              复相位模式按波函数相位角 arg(ψ) ∈ [−π, π] 连续着色，颜色由下方色条统一控制。
            </p>
          )}
          {presetFamily === 'orbital' && phaseMode !== 'complex' && (
            <div className="orbital-draw-row">
              <label>
                正相位
                <input
                  type="color"
                  aria-label="等值面正相位颜色"
                  disabled={disabled}
                  value={layer.positiveColor ?? '#2563eb'}
                  onChange={(event) =>
                    onLayerChange({
                      ...layer,
                      appearancePreset: 'custom',
                      namedVestaPresetId: undefined,
                      positiveColor: event.target.value,
                    })
                  }
                />
              </label>
              <label>
                负相位
                <input
                  type="color"
                  aria-label="等值面负相位颜色"
                  disabled={disabled}
                  value={layer.negativeColor ?? '#dc2626'}
                  onChange={(event) =>
                    onLayerChange({
                      ...layer,
                      appearancePreset: 'custom',
                      namedVestaPresetId: undefined,
                      negativeColor: event.target.value,
                    })
                  }
                />
              </label>
            </div>
          )}
          <MeshFinishControls
            labelPrefix="等值面"
            value={layer.finish}
            onChange={(finish) =>
              onLayerChange({
                ...layer,
                appearancePreset: 'custom',
                namedVestaPresetId: undefined,
                finish,
              })
            }
          />
        </SurfaceAppearanceControls>

        {onColorbarLayoutChange && (
          <AnalysisColorbarLayoutControls
            layout={colorbarLayout}
            onChange={onColorbarLayoutChange}
            disabled={disabled}
            colorbar={colorbar}
          />
        )}

        {extraControls}
      </InputSettingsStack>
    </AnalysisDrawer>
  );
}

export default SurfaceIsosurfaceSettingsDrawer;
