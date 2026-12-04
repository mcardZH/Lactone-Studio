import type { Structure, Vector3 } from '../../core/types';
import { InputSettingsField, InputSettingsRow } from '../InputSettingsFields';
import { InputSettingsAction } from '../InputSettingsLayout';
import {
  resolveSpatialDirectionPreset,
  spatialDirectionPresets,
  type SpatialDirectionPresetId,
} from './spatial-definition';

export interface SpatialDirectionPickerProps {
  label?: string;
  structure?: Structure | null;
  value: Vector3;
  disabled?: boolean;
  onChange(direction: Vector3): void;
  onReverse?(): void;
  onPickBond?(): void;
  bondLabel?: string;
  compact?: boolean;
}

/**
 * Shared quick-direction picker unifying CUBE, Fingertip, Geometry Transform,
 * and Rigid-Alignment direction selection (Cartesian axes, crystal [100]/[010]/[001],
 * molecular principal axes, selected bond, and one-click reverse).
 */
export function SpatialDirectionPicker({
  label = '快捷定向',
  structure,
  value,
  disabled,
  onChange,
  onReverse,
  onPickBond,
  bondLabel = '沿所选化学键',
}: SpatialDirectionPickerProps) {
  const presets = spatialDirectionPresets(structure);
  return (
    <InputSettingsRow className="opus-spatial-quick-row">
      <InputSettingsField label={label} controlWidth="select">
        <select
          aria-label={label}
          value=""
          disabled={disabled}
          onChange={(event) => {
            const id = event.target.value as SpatialDirectionPresetId | '';
            if (!id) return;
            const resolved = resolveSpatialDirectionPreset(id, structure);
            if (resolved) onChange(resolved);
          }}
        >
          <option value="">选择参考轴 / 主轴…</option>
          {presets.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
        </select>
      </InputSettingsField>
      {onPickBond && (
        <InputSettingsAction variant="surface" disabled={disabled} onClick={onPickBond}>
          {bondLabel}
        </InputSettingsAction>
      )}
      <InputSettingsAction
        variant="surface"
        disabled={disabled}
        onClick={() => {
          if (onReverse) onReverse();
          else onChange([-value[0], -value[1], -value[2]]);
        }}
      >
        反向
      </InputSettingsAction>
    </InputSettingsRow>
  );
}

export default SpatialDirectionPicker;
