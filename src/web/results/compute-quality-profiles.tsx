import type { ReactNode } from 'react';
import type { OrbitalField, OrbitalGridSpec, WavefunctionMetadata } from '../../results/orbital-contracts';
import NumericInput from '../NumericInput';
import { InputSettingsAction } from '../InputSettingsLayout';
import {
  CalculationQualityControl,
  SpatialGridSummary,
  type CalculationQualityTier,
  type SpatialGridPreview,
} from './AnalysisTaskLayout';

/**
 * System-aware grid domain contract (DEC-34 / J-13 FOUND-06, Shackle #5).
 * Decouples 2D slabs and 3D periodic cells from legacy 0D Multiwfn padded orthogonal boxes.
 */
export type GridDomainSpec =
  | { kind: '0d-padded-box'; paddingAngstrom: number }
  | { kind: '2d-slab-vacuum'; vacuumClipAngstrom?: number; zRangeAngstrom?: readonly [number, number] }
  | { kind: '3d-periodic-cell'; fftMesh?: readonly [number, number, number] };

/**
 * Engine-supplied quality tier profile (DEC-34 / J-13 FOUND-06, Shackle #1).
 * Preserves the familiar ES 5-tier quality vocabulary (`玩具/粗糙/中等/精细/艺术/自定义`)
 * while removing hardcoded Multiwfn Menu 1/2/3 counts (`125k/512k/1728k`),
 * `relativeTime: 15.6`, and `points * 256` budget heuristics.
 */
export interface QualityProfile<T extends string = CalculationQualityTier> {
  value: T;
  tier: CalculationQualityTier;
  spacingAngstrom?: number;
  spacingBohr?: number;
  /** Optional human-readable effective parameter summary (e.g. "格距 0.12 Å" or "FFT 96 × 96 × 96"). */
  effectiveLabel?: string;
  disabled?: boolean;
}

/**
 * Capability flags advertised by a compute backend (DEC-34 / J-13 FOUND-06, Shackle #3).
 * Sub-second native kernels set `instantRefresh: true` so changing quality/orbital refreshes
 * smoothly without legacy two-step "应用质量" confirmation buttons.
 */
export interface ComputeEngineCapabilities {
  instantRefresh?: boolean;
  supportsPeriodicKPoints?: boolean;
  supportsCustomSpacing?: boolean;
  domainKind?: GridDomainSpec['kind'];
}

/**
 * Pluggable orbital field data provider (DEC-34 / J-13 FOUND-06, Shackle #4).
 * Decouples pure UI shells (`<OrbitalList>` + `<OrbitalAppearancePanel>` + `<DynamicQualityControl>`)
 * from legacy single-orbital Multiwfn temp-cube scheduling (`useOrbitalField`).
 */
export interface OrbitalFieldProvider {
  metadata: WavefunctionMetadata | null;
  selectedKey: string | null;
  field: OrbitalField | null;
  plannedGrid?: OrbitalGridSpec | null;
  capabilities: ComputeEngineCapabilities;
  selectOrbital(key: string): void;
  cancel?(): void;
}

/** Clean spacing-only defaults for native 0D molecular engines (zero Multiwfn menu counts). */
export const DEFAULT_MOLECULAR_QUALITY_PROFILES: readonly QualityProfile<CalculationQualityTier>[] = [
  { value: 'toy', tier: 'toy', spacingAngstrom: 0.28, effectiveLabel: '格距 0.28 Å' },
  { value: 'coarse', tier: 'coarse', spacingAngstrom: 0.20, effectiveLabel: '格距 0.20 Å' },
  { value: 'medium', tier: 'medium', spacingAngstrom: 0.14, effectiveLabel: '格距 0.14 Å' },
  { value: 'fine', tier: 'fine', spacingAngstrom: 0.09, effectiveLabel: '格距 0.09 Å' },
  { value: 'artistic', tier: 'artistic', spacingAngstrom: 0.06, effectiveLabel: '格距 0.06 Å' },
  { value: 'custom', tier: 'custom' },
];

/** Clean spacing/grid defaults for 2D/3D periodic engines (CP2K / QE / periodic native). */
export const DEFAULT_PERIODIC_QUALITY_PROFILES: readonly QualityProfile<CalculationQualityTier>[] = [
  { value: 'toy', tier: 'toy', spacingAngstrom: 0.30, effectiveLabel: '粗略晶胞格距 0.30 Å' },
  { value: 'coarse', tier: 'coarse', spacingAngstrom: 0.22, effectiveLabel: '晶胞格距 0.22 Å' },
  { value: 'medium', tier: 'medium', spacingAngstrom: 0.15, effectiveLabel: '晶胞格距 0.15 Å' },
  { value: 'fine', tier: 'fine', spacingAngstrom: 0.10, effectiveLabel: '精细晶胞格距 0.10 Å' },
  { value: 'artistic', tier: 'artistic', spacingAngstrom: 0.06, effectiveLabel: '出版晶胞格距 0.06 Å' },
  { value: 'custom', tier: 'custom' },
];

export interface DynamicQualityControlProps<T extends string = CalculationQualityTier> {
  label?: string;
  ariaLabel?: string;
  value: T;
  profiles: readonly QualityProfile<T>[];
  onChange(value: T, profile: QualityProfile<T>): void;
  /** Custom spacing value when the active profile has `tier === 'custom'`. */
  customSpacing?: number;
  customSpacingUnit?: 'Å' | 'Bohr';
  onCustomSpacingChange?(spacing: number): void;
  /** Optional real planned/actual grid preview rendered via native `<SpatialGridSummary>`. */
  plannedGrid?: SpatialGridPreview | null;
  actualGrid?: SpatialGridPreview | null;
  /** When `capabilities.instantRefresh === false` and `hasPendingChange` is true, renders explicit apply button. */
  capabilities?: ComputeEngineCapabilities;
  hasPendingChange?: boolean;
  onApply?(): void;
  applyLabel?: string;
  disabled?: boolean;
  children?: ReactNode;
}

/**
 * Multiwfn-free 5-tier quality control backed by engine-provided `QualityProfile[]`.
 */
export function DynamicQualityControl<T extends string = CalculationQualityTier>({
  label = '质量',
  ariaLabel,
  value,
  profiles,
  onChange,
  customSpacing,
  customSpacingUnit = 'Å',
  onCustomSpacingChange,
  plannedGrid,
  actualGrid,
  capabilities,
  hasPendingChange = false,
  onApply,
  applyLabel = '应用质量',
  disabled = false,
  children,
}: DynamicQualityControlProps<T>) {
  const activeProfile = profiles.find((item) => item.value === value) ?? profiles[0];
  const isCustom = activeProfile?.tier === 'custom';
  const showExplicitApply =
    capabilities?.instantRefresh === false && hasPendingChange && typeof onApply === 'function';

  return (
    <>
      <CalculationQualityControl
        label={label}
        ariaLabel={ariaLabel ?? label}
        value={value}
        disabled={disabled}
        options={profiles.map((item) => ({
          value: item.value,
          tier: item.tier,
          disabled: item.disabled,
        }))}
        effectiveParameters={!isCustom ? activeProfile?.effectiveLabel : undefined}
        onChange={(next) => {
          const matched = profiles.find((item) => item.value === next);
          if (matched) onChange(next, matched);
        }}
      >
        {isCustom && onCustomSpacingChange && customSpacing !== undefined && (
          <label>
            格距 / {customSpacingUnit}
            <NumericInput
              aria-label={`${ariaLabel ?? label}自定义格距`}
              min={0.000001}
              step={0.01}
              value={customSpacing}
              disabled={disabled}
              onChange={(event) => {
                const parsed = Number(event.target.value);
                if (Number.isFinite(parsed) && parsed > 0) onCustomSpacingChange(parsed);
              }}
            />
          </label>
        )}
        {children}
      </CalculationQualityControl>
      {(plannedGrid || actualGrid) && (
        <SpatialGridSummary
          unit={customSpacingUnit}
          preview={plannedGrid ?? null}
          actual={actualGrid ?? null}
        />
      )}
      {showExplicitApply && (
        <InputSettingsAction disabled={disabled} onClick={onApply}>
          {applyLabel}
        </InputSettingsAction>
      )}
    </>
  );
}
