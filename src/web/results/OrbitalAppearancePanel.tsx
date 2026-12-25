import type { ReactNode } from 'react';
import { useProjectState } from '../../projects/ui-state';
import { SliderNumberInput } from '../SliderNumberInput';
import { InputSettingsCheckbox } from '../InputSettingsLayout';
import {
  DEFAULT_ORBITAL_LAYER,
  ORBITAL_COLOR_PRESETS,
  orbitalColorPreset,
  type OrbitalLayerSettings,
  type OrbitalPhaseMode,
} from './orbital-display';
import MeshFinishControls from './MeshFinishControls';
import SurfaceAppearanceControls from './SurfaceAppearanceControls';
import { orbitalAppearance } from './surface-appearance';
import { useSurfaceAppearanceDefaults } from './useSurfaceAppearanceDefaults';
import SaveSurfaceAppearanceDefault from './SaveSurfaceAppearanceDefault';
import { captureOrbitalAppearance, restoreOrbitalAppearance } from './surface-appearance-defaults';
import { AnalysisPlotSettings } from './AnalysisTaskLayout';
import './orbital.css';

export {
  DEFAULT_ORBITAL_LAYER,
  ORBITAL_COLOR_PRESETS,
  orbitalColorPreset,
  type OrbitalLayerSettings,
  type OrbitalPhaseMode,
} from './orbital-display';

/**
 * Pure UI orbital surface appearance & VESTA finish selector (DEC-34 / J-13 FOUND-02).
 * Completely decoupled from Multiwfn / useOrbitalField / desktop orbital bridges so
 * native L2 wavefunction kernels and CP2K/ORCA/QE periodic orbital panels can reuse
 * authentic ES orbital appearance, color presets, VESTA translucent finish, and
 * saved defaults without importing any Multiwfn module.
 */
export interface OrbitalAppearanceOptionsProps {
  value: OrbitalLayerSettings;
  onChange(value: OrbitalLayerSettings): void;
  children?: ReactNode;
  label?: string;
  showSaveDefault?: boolean;
  showNamedPresets?: boolean;
}

export function OrbitalAppearanceOptions({
  value,
  onChange,
  children,
  label = '轨道',
  showSaveDefault = true,
  showNamedPresets = true,
}: OrbitalAppearanceOptionsProps) {
  const defaults = useSurfaceAppearanceDefaults();
  const [name, setName] = useProjectState('OrbitalControls.name', '');
  const [selection, setSelection] = useProjectState<{ name: string; appearance: string } | null>(
    'OrbitalAppearanceOptions.namedSelection',
    null,
  );
  const current = JSON.stringify(captureOrbitalAppearance(value));
  const selected =
    selection?.appearance === current && typeof selection.name === 'string'
      ? selection.name
      : undefined;
  const named = defaults.snapshot?.namedOrbitalPresets ?? [];

  const selectNamed = (id: string) => {
    const row = named.find((item) => `saved:${item.name}` === id);
    if (!row) return;
    const next = restoreOrbitalAppearance(value, { ...row.appearance, presetId: 'custom' });
    setSelection({ name: id, appearance: JSON.stringify(captureOrbitalAppearance(next)) });
    onChange(next);
  };

  const save = async () => {
    const requestedName = name;
    try {
      await defaults.saveNamed(requestedName.trim(), captureOrbitalAppearance(value));
      setName((currentName) => (currentName === requestedName ? '' : currentName));
    } catch {
      /* Shared preference action reports the accepted failure. */
    }
  };

  return (
    <SurfaceAppearanceControls
      label={label}
      presets={['orbital']}
      value={value.appearancePreset}
      namedPresets={named.map((row) => ({ id: `saved:${row.name}`, label: row.name }))}
      selectedNamedPreset={selected}
      onNamedPreset={selectNamed}
      onChange={(id) => {
        setSelection(null);
        onChange(orbitalAppearance(value, id));
      }}
      actions={
        showSaveDefault ? (
          <SaveSurfaceAppearanceDefault
            family="orbital"
            appearance={captureOrbitalAppearance(value)}
          />
        ) : undefined
      }
    >
      {children}
      {showNamedPresets && (
        <div className="orbital-draw-row orbital-draw-flow">
          <label>
            预设名称{' '}
            <input
              className="appearance-preset-name"
              aria-label={`${label}外观预设名称`}
              type="text"
              maxLength={80}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <button
            type="button"
            aria-label={`${label}保存命名预设`}
            disabled={!name.trim() || !defaults.ready || !defaults.snapshot?.writable || defaults.busy}
            onClick={() => void save()}
          >
            保存为新预设
          </button>
        </div>
      )}
    </SurfaceAppearanceControls>
  );
}

export interface OrbitalDrawOptionsProps {
  value: OrbitalLayerSettings;
  onChange(value: OrbitalLayerSettings): void;
  qualityControl?: ReactNode;
  embedded?: boolean;
  labelPrefix?: string;
  showVisibleToggle?: boolean;
  showPhaseSelector?: boolean;
  /** Official periodic Bloch-state phase slot (`real` ± isosurface vs `complex` phase-angle color). */
  phaseMode?: OrbitalPhaseMode;
  onPhaseModeChange?(mode: OrbitalPhaseMode): void;
  showPhaseModeSelector?: boolean;
  showSaveDefault?: boolean;
  showNamedPresets?: boolean;
  isovalueUnit?: string;
  isovalueRange?: readonly [min: number, max: number, step: number];
}

export function OrbitalDrawOptions({
  value,
  onChange,
  qualityControl,
  embedded = false,
  labelPrefix = '轨道',
  showVisibleToggle = true,
  showPhaseSelector = true,
  phaseMode,
  onPhaseModeChange,
  showPhaseModeSelector,
  showSaveDefault = true,
  showNamedPresets = true,
  isovalueUnit = 'bohr⁻³ᐟ²',
  isovalueRange = [0.001, 0.2, 0.001],
}: OrbitalDrawOptionsProps) {
  const patch = (next: Partial<OrbitalLayerSettings>) => onChange({ ...value, ...next });
  const effectivePhaseMode: OrbitalPhaseMode = phaseMode ?? value.phaseMode ?? 'real';
  const renderPhaseModeSlot = Boolean(showPhaseModeSelector || phaseMode !== undefined || onPhaseModeChange);
  const handlePhaseMode = (next: OrbitalPhaseMode) => {
    if (onPhaseModeChange) onPhaseModeChange(next);
    else patch({ phaseMode: next });
  };
  const [isoMin, isoMax, isoStep] = isovalueRange;
  const controls = (
    <>
      <OrbitalAppearanceOptions
        value={value}
        onChange={onChange}
        label={labelPrefix}
        showSaveDefault={showSaveDefault}
        showNamedPresets={showNamedPresets}
      >
        <div className="orbital-draw-row orbital-draw-appearance orbital-draw-flow">
          <label>
            配色{' '}
            <select
              aria-label={`${labelPrefix}配色`}
              value={orbitalColorPreset(value)}
              onChange={(event) => {
                const preset = ORBITAL_COLOR_PRESETS.find((row) => row.id === event.target.value);
                if (preset) {
                  patch({
                    positiveColor: preset.positiveColor,
                    negativeColor: preset.negativeColor,
                  });
                }
              }}
            >
              {ORBITAL_COLOR_PRESETS.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.label}
                </option>
              ))}
              <option value="custom" disabled>
                自定义
              </option>
            </select>
          </label>
          <div className="orbital-draw-color-pair">
            <label>
              正{' '}
              <input
                aria-label={`${labelPrefix}正相位颜色`}
                type="color"
                value={value.positiveColor}
                onChange={(event) => patch({ positiveColor: event.target.value })}
              />
            </label>
            <label>
              负{' '}
              <input
                aria-label={`${labelPrefix}负相位颜色`}
                type="color"
                value={value.negativeColor}
                onChange={(event) => patch({ negativeColor: event.target.value })}
              />
            </label>
          </div>
          <MeshFinishControls
            inline
            labelPrefix={labelPrefix}
            value={value.finish}
            onChange={(finish) => patch({ finish })}
          />
        </div>
      </OrbitalAppearanceOptions>

      {(showVisibleToggle || showPhaseSelector || renderPhaseModeSlot || qualityControl) && (
        <div className="orbital-draw-row orbital-draw-appearance orbital-draw-flow">
          {showVisibleToggle && (
            <InputSettingsCheckbox
              label={`显示${labelPrefix}`}
              ariaLabel={`显示${labelPrefix}等值面`}
              checked={value.visible}
              onChange={(visible) => patch({ visible })}
            />
          )}
          {showPhaseSelector && (
            <select
              aria-label={`${labelPrefix}显示相位`}
              value={value.phase ?? 'both'}
              onChange={(event) =>
                patch({ phase: event.target.value as OrbitalLayerSettings['phase'] })
              }
            >
              <option value="both">正负双相位</option>
              <option value="positive">仅正相位</option>
              <option value="negative">仅负相位</option>
            </select>
          )}
          {renderPhaseModeSlot && (
            <select
              aria-label={`${labelPrefix}相位模式`}
              data-testid="orbital-phase-mode-select"
              value={effectivePhaseMode}
              onChange={(event) => handlePhaseMode(event.target.value as OrbitalPhaseMode)}
            >
              <option value="real">实相位（正/负）</option>
              <option value="complex">复相位（相位角）</option>
            </select>
          )}
          {qualityControl && <div className="orbital-draw-quality">{qualityControl}</div>}
        </div>
      )}

      <div className="orbital-draw-row orbital-draw-numbers">
        {SliderNumberInput({
          className: 'orbital-numeric-control',
          label: '不透明度',
          ariaLabel: `${labelPrefix}不透明度`,
          value: value.opacity,
          min: 0,
          max: 1,
          step: 0.01,
          adaptiveStep: 0.1,
          onChange: (opacity) => patch({ opacity }),
        })}
        {SliderNumberInput({
          className: 'orbital-numeric-control',
          label: '等值',
          ariaLabel: `${labelPrefix}等值`,
          title: `等值单位 ${isovalueUnit}`,
          value: value.isovalue,
          min: isoMin,
          max: isoMax,
          step: isoStep,
          inputMin: 0.000001,
          allowOutOfSliderBounds: true,
          adaptiveStep: 0.01,
          onChange: (isovalue) => patch({ isovalue }),
        })}
      </div>
    </>
  );

  return embedded ? (
    <div className="orbital-draw-options is-embedded" aria-label={`${labelPrefix}绘制选项`}>
      {controls}
    </div>
  ) : (
    <AnalysisPlotSettings>
      <div className="orbital-draw-options is-embedded" aria-label={`${labelPrefix}绘制选项`}>
        {controls}
      </div>
    </AnalysisPlotSettings>
  );
}

/**
 * Canonical standalone alias for zero-Multiwfn orbital / periodic band appearance editing.
 * Defaults to `embedded={true}` so callers inside cards/sections get clean inline layout.
 */
export function OrbitalAppearancePanel({
  embedded = true,
  ...props
}: OrbitalDrawOptionsProps) {
  return <OrbitalDrawOptions embedded={embedded} {...props} />;
}

export default OrbitalAppearancePanel;
