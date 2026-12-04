/**
 * Display-only geometric & numeric formatting utilities for Ester Studio.
 *
 * Scientific honesty invariant (U01–U04):
 * - Geometric coordinates / offsets / radii / angles clamp floating-point residual noise
 *   (e.g. -6.661e-16 or 6.88e-6 Å grid-center quantization drift) to "0" FOR DISPLAY ONLY.
 *   Unedited fields MUST preserve their original underlying numeric value on blur/commit.
 * - True physical observables (electron density, energy deltas, gradients) continue using
 *   `formatResultValue` so genuinely tiny physical quantities are never rounded away.
 */

export interface GeometryFormatOptions {
  /** Maximum decimal places shown (trailing zeros stripped). Default: 4. */
  decimals?: number;
  /** Absolute values strictly smaller than this display as "0". Default: 1e-5. */
  zeroEpsilon?: number;
}

export function formatGeometryDisplay(
  value: number,
  options: GeometryFormatOptions = {},
): string {
  if (!Number.isFinite(value)) return '';
  const { decimals = 4, zeroEpsilon = 1e-5 } = options;
  if (Math.abs(value) < zeroEpsilon) return '0';
  const rounded = Number(value.toFixed(decimals));
  if (Object.is(rounded, -0) || Math.abs(rounded) < zeroEpsilon) return '0';
  return String(rounded);
}

/**
 * Default display formatter for general numeric inputs (`InputSettingsNumericControl`).
 * Cleans IEEE-754 representation artifacts (0.30000000000000004, -0, 1e-16) without
 * swallowing real scientific inputs like 1e-6.
 */
export function formatNumericInputDefault(value: number): string {
  if (!Number.isFinite(value)) return '';
  if (Math.abs(value) < 1e-12) return '0';
  const cleaned = Number(value.toPrecision(12));
  if (Object.is(cleaned, -0) || cleaned === 0) return '0';
  return String(cleaned);
}

export function formatGeometryVector(
  vector: readonly [number, number, number],
  options: GeometryFormatOptions = {},
): string {
  return vector.map((axis) => formatGeometryDisplay(axis, options)).join(', ');
}
