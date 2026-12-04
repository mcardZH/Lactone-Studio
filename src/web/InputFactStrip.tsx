import type { ReactNode } from 'react';

export interface InputFactItem {
  label: string;
  value: ReactNode;
  unit?: string;
  ariaLabel?: string | false;
}

/**
 * Compact inline key-value fact strip for non-editable constants/derived readouts
 * (e.g. "积分器 速度 Verlet", "方式 精确质心位移", "最大原子力 0.0025 Eh/Bohr").
 * Replaces oversized disabled <select> or full <InputSettingsField> grid slots.
 */
export function InputFactStrip({
  items,
  className = '',
  ariaLabel,
}: {
  items: readonly InputFactItem[];
  className?: string;
  ariaLabel?: string;
}) {
  const visible = items.filter((item) => item.value !== null && item.value !== undefined && item.value !== '');
  if (!visible.length) return null;
  return (
    <div className={`opus-fact-strip${className ? ` ${className}` : ''}`} aria-label={ariaLabel}>
      {visible.map((item) => (
        <span className="opus-fact-chip" key={item.label}>
          <span className="opus-fact-label">{item.label}</span>
          <output aria-label={item.ariaLabel === false ? undefined : (item.ariaLabel ?? item.label)}>
            {item.value}
          </output>
          {item.unit && <span className="opus-fact-unit">{item.unit}</span>}
        </span>
      ))}
    </div>
  );
}

export default InputFactStrip;
