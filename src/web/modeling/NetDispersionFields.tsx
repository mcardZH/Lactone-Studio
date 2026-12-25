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

export function NetDispersionFields({ method, value, onChange, disabled, variant }: {
  method: string;
  variant?: 'toggle' | 'settings';
  value?: NetDispersionSettings;
  onChange(value: NetDispersionSettings): void;
  disabled?: boolean;
}) {
  const label = netDispersionMethodLabel(method);
  if (!label) return null;
  const settings = value ?? DEFAULT_NET_DISPERSION;
  const enabled = settings.enabled !== false;
  const toggle = <InputSettingsCheckbox label={label} ariaLabel={`外加色散 ${label}`} checked={enabled}
    disabled={disabled} onChange={checked => onChange({ ...settings, enabled: checked })}/>;
  if (variant === 'toggle') return toggle;
  const editor = enabled ? <DispersionEditor key={`${method}:${settings.pairCutoffAngstrom}:${settings.coordinationCutoffAngstrom}`}
    settings={settings} onChange={onChange} disabled={disabled}/> : null;
  if (variant === 'settings') return editor;
  return <><InputSettingsRow>{toggle}</InputSettingsRow>{editor}</>;
}

function DispersionEditor({ settings, onChange, disabled }: {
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
  return <InputSettingsSection title={`色散截断 · ${settings.pairCutoffAngstrom} / ${settings.coordinationCutoffAngstrom} Å`} level="subcard" collapsible stack>
    <InputSettingsRow>
      {fields.map(([field, fieldLabel]) => {
        const value = fieldValue(draft[field]);
        const minimum = field === 'pairCutoffAngstrom' ? 2 : 0;
        return <InputSettingsField key={field} label={fieldLabel} unit="Å" controlWidth="number">
          <input type="text" className="numeric-input-direct" inputMode="decimal" aria-label={fieldLabel} aria-invalid={!Number.isFinite(value) || value <= minimum || undefined}
            aria-description={field === 'pairCutoffAngstrom' ? '须大于平滑区宽度 2 Å' : '须为正数'}
            value={draft[field]} disabled={disabled} onChange={event => setDraft({ ...draft, [field]: event.currentTarget.value })}/>
        </InputSettingsField>;
      })}
    </InputSettingsRow>
    <InputSettingsRow variant="actions">
      <OpusInfoBadge label="色散设备说明" items={['色散设备由计算自动选择，结果会记录实际使用的设备。']} align="left"/>
      <InputSettingsAction className="opus-param-add" disabled={disabled || !next || !changed}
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
