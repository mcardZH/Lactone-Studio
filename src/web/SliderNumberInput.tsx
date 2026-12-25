import type { ChangeEvent, CSSProperties, InputHTMLAttributes } from 'react';
import NumericInput, { type NumericInputSize } from './NumericInput';
import { matchingSliderRange } from './numeric-step';

export type EsRangeSliderProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>;

/**
 * Canonical ES fine-track range slider (DEC-36 — sole owner of `<input type="range">`).
 * Computes `--es-slider-pct` automatically so every slider across ES renders the unified
 * 4px accent-filled track and 14px bordered circular thumb in both light & dark-studio.
 */
export function EsRangeSlider({ className, style, min = 0, max = 100, value, defaultValue, ...props }: EsRangeSliderProps) {
  const numMin = Number(min);
  const numMax = Number(max);
  const numVal = Number(value ?? defaultValue ?? numMin);
  const span = Number.isFinite(numMax - numMin) ? numMax - numMin : 0;
  const pct =
    span > 0 && Number.isFinite(numVal)
      ? Math.max(0, Math.min(100, ((numVal - numMin) / span) * 100))
      : 0;
  const mergedStyle = {
    '--es-slider-pct': `${pct.toFixed(2)}%`,
    ...style,
  } as CSSProperties;
  return (
    <input
      {...props}
      type="range"
      min={min}
      max={max}
      value={value}
      defaultValue={defaultValue}
      className={['es-range-slider', className].filter(Boolean).join(' ')}
      style={mergedStyle}
    />
  );
}

export interface SliderNumberInputProps {
  /** Optional explicit id for the range input. */
  id?: string;
  /** Visible control label. */
  label: string;
  /** Accessible aria-label override (defaults to `label`). */
  ariaLabel?: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  /** Optional adaptive numeric stepper increment (passed to `<NumericInput>`). */
  adaptiveStep?: number;
  /** Optional physical unit shown to the right of the numeric box (e.g. `Å`, `eV`, `bohr⁻³ᐟ²`). */
  unit?: string;
  disabled?: boolean;
  /** Minimum value enforced on manual numeric input (defaults to `min`). */
  inputMin?: number;
  /** Maximum value enforced on manual numeric input (defaults to `max`). */
  inputMax?: number;
  /** Allow typing values slightly outside slider track range (e.g. orbital isovalue > slider max). */
  allowOutOfSliderBounds?: boolean;
  /** Render stepper arrows on `<NumericInput>` (default false for continuous physical sliders; opt-in for discrete steps). */
  stepper?: boolean;
  /** Semantic width tier for the paired numeric input (defaults to `sm`). */
  size?: NumericInputSize;
  /** Optional raw value shown inside `<NumericInput>` (defaults to `value`; useful when mixed/blank). */
  numericValue?: number | '';
  /** Optional placeholder shown inside `<NumericInput>`. */
  placeholder?: string;
  /** Optional `aria-valuetext` override. */
  ariaValueText?: string;
  title?: string;
  className?: string;
  testId?: string;
  onChange(value: number): void;
  onCommit?(): void;
}

/**
 * Canonical ES paired slider + numeric input control (DEC-35 / J-14 F2).
 *
 * Replaces all bare `<input type="range">` controls across business panels so users always get
 * instant smooth scrubbing AND exact typed numeric entry with units, keyboard stepping, and
 * full ES theme token integration.
 */
export function SliderNumberInput({
  id,
  label,
  ariaLabel,
  value,
  min,
  max,
  step = 0.01,
  adaptiveStep,
  unit,
  disabled = false,
  inputMin,
  inputMax,
  allowOutOfSliderBounds = false,
  stepper = false,
  size = 'sm',
  numericValue,
  placeholder,
  ariaValueText,
  title,
  className,
  testId,
  onChange,
  onCommit,
}: SliderNumberInputProps) {
  const baseLabel = ariaLabel ?? label;
  const effectiveInputMin = inputMin ?? min;
  const effectiveInputMax = allowOutOfSliderBounds ? inputMax : (inputMax ?? max);
  const sliderRange = matchingSliderRange(value, min, max, step);

  const clampForSlider = (raw: number) => Math.min(sliderRange.max, Math.max(sliderRange.min, raw));
  const sliderVal = Number.isFinite(value) ? clampForSlider(value) : min;
  const span = sliderRange.max - sliderRange.min;
  const pct = span > 0 ? Math.max(0, Math.min(100, ((sliderVal - sliderRange.min) / span) * 100)) : 0;
  const sliderStyle = { '--es-slider-pct': `${pct.toFixed(2)}%` } as CSSProperties;

  const handleSliderChange = (event: ChangeEvent<HTMLInputElement>) => {
    const parsed = Number(event.target.value);
    if (!Number.isFinite(parsed)) return;
    onChange(clampForSlider(parsed));
  };

  const handleNumericChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (!event.target.value.trim()) return;
    const parsed = Number(event.target.value);
    if (!Number.isFinite(parsed)) return;
    if (effectiveInputMin !== undefined && parsed < effectiveInputMin) return;
    if (effectiveInputMax !== undefined && parsed > effectiveInputMax) return;
    onChange(parsed);
  };

  return (
    <label
      className={`es-slider-number-input${className ? ` ${className}` : ''}`}
      data-testid={testId ?? 'es-slider-number-input'}
      data-disabled={disabled ? 'true' : undefined}
      data-stepper={stepper ? 'enabled' : 'disabled'}
      title={title ?? (unit ? `${label} (${unit})` : label)}
    >
      <span className="es-slider-number-label">{label}</span>
      <input
        id={id}
        type="range"
        className="es-slider-number-range es-range-slider"
        aria-label={`${baseLabel}滑杆`}
        aria-valuetext={ariaValueText}
        disabled={disabled}
        min={sliderRange.min}
        max={sliderRange.max}
        step={sliderRange.step}
        value={sliderVal}
        style={sliderStyle}
        onChange={handleSliderChange}
        onPointerUp={() => onCommit?.()}
        onKeyUp={() => onCommit?.()}
      />
      <span className="es-slider-number-field">
        <NumericInput
          stepper={stepper}
          adaptiveStep={adaptiveStep}
          size={size}
          aria-label={baseLabel}
          aria-valuetext={ariaValueText}
          placeholder={placeholder}
          disabled={disabled}
          min={effectiveInputMin}
          max={effectiveInputMax}
          step={stepper ? step : 'any'}
          value={numericValue !== undefined ? numericValue : value}
          onChange={handleNumericChange}
          onBlur={() => onCommit?.()}
        />
        {unit && <span className="es-slider-number-unit">{unit}</span>}
      </span>
    </label>
  );
}

export default SliderNumberInput;
