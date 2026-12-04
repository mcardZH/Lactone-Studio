import type { Structure, Vector3 } from '../../core/types';
import { InputSettingsField, InputSettingsRow } from '../InputSettingsFields';
import { InputSettingsAction } from '../InputSettingsLayout';
import {
  resolveSpatialPlanePreset,
  spatialPlanePresets,
  stepPlaneOffsetToAtomicLayer,
  type SpatialPlanePresetId,
} from './spatial-definition';

export interface SpatialPlanePickerProps {
  label?: string;
  structure?: Structure | null;
  center: Vector3;
  normal: Vector3;
  offset?: number;
  disabled?: boolean;
  onChangeNormal(normal: Vector3, miller?: [number, number, number]): void;
  onChangeOffset?(offset: number): void;
  onReverse?(): void;
  showLayerSteps?: boolean;
}

/**
 * Shared quick-plane picker distilled from CUBE's gold-standard plane definition UX:
 * coordinate planes (XY/XZ/YZ), crystal planes (100)/(010)/(001), molecular principal plane,
 * reverse normal, offset zeroing, and ↓/↑ atomic layer stepping.
 */
export function SpatialPlanePicker({
  label = '快捷定面',
  structure,
  center,
  normal,
  offset,
  disabled,
  onChangeNormal,
  onChangeOffset,
  onReverse,
  showLayerSteps = true,
}: SpatialPlanePickerProps) {
  const presets = spatialPlanePresets(structure);
  const positions = structure?.atoms.map((atom) => [atom.x, atom.y, atom.z] as Vector3) ?? [];
  const prevLayer = showLayerSteps && offset !== undefined && onChangeOffset && positions.length
    ? stepPlaneOffsetToAtomicLayer(center, normal, offset, positions, -1)
    : undefined;
  const nextLayer = showLayerSteps && offset !== undefined && onChangeOffset && positions.length
    ? stepPlaneOffsetToAtomicLayer(center, normal, offset, positions, 1)
    : undefined;

  return (
    <InputSettingsRow className="opus-spatial-quick-row">
      <InputSettingsField label={label} controlWidth="select">
        <select
          aria-label={label}
          value=""
          disabled={disabled}
          onChange={(event) => {
            const id = event.target.value as SpatialPlanePresetId | '';
            if (!id) return;
            const resolved = resolveSpatialPlanePreset(id, structure);
            if (resolved) onChangeNormal(resolved.normal, resolved.miller);
          }}
        >
          <option value="">选择参考面 / 晶面…</option>
          {presets.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
        </select>
      </InputSettingsField>
      <div className="opus-spatial-plane-actions">
        <InputSettingsAction
          variant="surface"
          disabled={disabled}
          onClick={() => {
            if (onReverse) onReverse();
            else onChangeNormal([-normal[0], -normal[1], -normal[2]]);
          }}
        >
          反转法向
        </InputSettingsAction>
        {offset !== undefined && onChangeOffset && (
          <InputSettingsAction variant="surface" disabled={disabled || Math.abs(offset) < 1e-6} onClick={() => onChangeOffset(0)}>
            偏移归零
          </InputSettingsAction>
        )}
        {showLayerSteps && offset !== undefined && onChangeOffset && positions.length > 0 && (
          <>
            <InputSettingsAction
              variant="surface"
              ariaLabel="沿法向上一原子层"
              disabled={disabled || prevLayer === undefined}
              onClick={() => { if (prevLayer !== undefined) onChangeOffset(Number(prevLayer.toFixed(4))); }}
            >
              ↓ 上一层
            </InputSettingsAction>
            <InputSettingsAction
              variant="surface"
              ariaLabel="沿法向下一原子层"
              disabled={disabled || nextLayer === undefined}
              onClick={() => { if (nextLayer !== undefined) onChangeOffset(Number(nextLayer.toFixed(4))); }}
            >
              ↑ 下一层
            </InputSettingsAction>
          </>
        )}
      </div>
    </InputSettingsRow>
  );
}

export default SpatialPlanePicker;
