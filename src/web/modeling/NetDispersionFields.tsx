import { useContext, useState } from 'react';
import { checkedNetDispersion, DEFAULT_NET_DISPERSION, netDispersionMethodLabel, type NetDispersionSettings } from '../../modeling/pes/dispersion';
import { InputSettingsField, InputSettingsRow } from '../InputSettingsFields';
import { InputSettingsAction, InputSettingsCheckbox, InputSettingsSection } from '../InputSettingsLayout';
import OpusInfoBadge from '../OpusInfoBadge';
import { ProjectOptimizationContext } from './project-calculation-level';

const fields = [
  ['pairCutoffAngstrom', '两体截断'],
  ['coordinationCutoffAngstrom', '配位数截断'],
] as const;

export function NetDispersionFields({ method, value, onChange, disabled }: {
  method: string;
  value?: NetDispersionSettings;
  onChange(value: NetDispersionSettings): void;
  disabled?: boolean;
}) {
  const label = netDispersionMethodLabel(method);
  if (!label) return null;
  const settings = value ?? DEFAULT_NET_DISPERSION;
  return <DispersionEditor key={`${settings.pairCutoffAngstrom}:${settings.coordinationCutoffAngstrom}`} label={label}
    settings={settings} onChange={onChange} disabled={disabled}/>;
}

function DispersionEditor({ label, settings, onChange, disabled }: {
  label: string;
  settings: NetDispersionSettings;
  onChange(value: NetDispersionSettings): void;
  disabled?: boolean;
}) {
  const [draft, setDraft] = useState(() => ({
    pairCutoffAngstrom: String(settings.pairCutoffAngstrom),
    coordinationCutoffAngstrom: String(settings.coordinationCutoffAngstrom),
  }));
  const fieldValue = (value: string) =>
    /^\+?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim()) ? Number(value) : NaN;
  const next = checkedNetDispersion({
    pairCutoffAngstrom: fieldValue(draft.pairCutoffAngstrom),
    coordinationCutoffAngstrom: fieldValue(draft.coordinationCutoffAngstrom),
  });
  const changed = fields.some(([field]) => draft[field] !== String(settings[field]));
  const enabled = settings.enabled !== false;
  return <InputSettingsSection title={label} level="subcard" collapsible stack>
    <InputSettingsRow>
      <span className="opus-inline-label-group">
        <InputSettingsCheckbox label="外加色散" checked={enabled} disabled={disabled}
          onChange={checked => onChange({ ...settings, enabled: checked })}/>
        {enabled && <OpusInfoBadge label="色散设备说明" items={['色散设备由计算自动选择，结果会记录实际使用的设备。']} align="left"/>}
      </span>
    </InputSettingsRow>
    <InputSettingsRow>
      {fields.map(([field, fieldLabel]) => {
        const value = fieldValue(draft[field]);
        const minimum = field === 'pairCutoffAngstrom' ? 2 : 0;
        return <InputSettingsField key={field} label={fieldLabel} unit="Å" controlWidth="number">
          <input type="text" className="numeric-input-direct" inputMode="decimal" aria-label={fieldLabel} aria-invalid={!Number.isFinite(value) || value <= minimum || undefined}
            aria-description={field === 'pairCutoffAngstrom' ? '须大于平滑区宽度 2 Å' : '须为正数'}
            value={draft[field]} disabled={disabled || !enabled} onChange={event => setDraft({ ...draft, [field]: event.currentTarget.value })}/>
        </InputSettingsField>;
      })}
    </InputSettingsRow>
    <InputSettingsRow variant="actions">
      <InputSettingsAction className="opus-param-add" disabled={disabled || !enabled || !next || !changed}
        onClick={() => { if (next) onChange({ ...settings, ...next }); }}>应用</InputSettingsAction>
      <InputSettingsAction reset ariaLabel="恢复默认" disabled={disabled} onClick={() => {
        setDraft({ pairCutoffAngstrom: '20', coordinationCutoffAngstrom: '20' });
        onChange({ ...DEFAULT_NET_DISPERSION });
      }}>恢复默认</InputSettingsAction>
    </InputSettingsRow>
  </InputSettingsSection>;
}

export function ProjectNetDispersionFields({ method, disabled }: { method: string; disabled?: boolean }) {
  const context = useContext(ProjectOptimizationContext);
  if (!context) return null;
  return <NetDispersionFields method={method} value={context.preferences.calculationLevel.dispersion}
    disabled={disabled} onChange={dispersion => {
      const current = context.read();
      context.write({ ...current, calculationLevel: { ...current.calculationLevel, dispersion } });
    }}/>;
}
