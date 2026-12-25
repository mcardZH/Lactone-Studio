import type { PesNetMethod } from '../../modeling/pes/contracts';
import { isPesNetMethod, isPesTrainedStateNetMethod } from '../../modeling/pes/contracts';
import type { NetInstallDevice } from '../../modeling/pes/net-install';
import { InputSettingsField } from '../InputSettingsFields';
import { DismissibleNotice } from '../DismissibleNotice';
import { NET_PICKER_LABEL, NET_PICKER_OPTION, useNetModelPicker } from '../modeling/NetModelPicker';
import { useNetPrewarm } from '../modeling/net-prewarm';
import { molecularNetMethods, netMethods, periodicNetMethods } from '../modeling/tool-session';
import { NET_SAMPLING_METHODS, NET_PERIODIC_SAMPLING_METHODS } from '../../modeling/pes/net-model-settings';

export function conformerNetMethods(periodic: boolean, sampling = false): PesNetMethod[] {
  if (sampling) return [...(periodic ? NET_PERIODIC_SAMPLING_METHODS : NET_SAMPLING_METHODS)];
  return Object.keys(periodic ? periodicNetMethods : molecularNetMethods) as PesNetMethod[];
}

export function ConformerMethodField({ method, onChange, ariaLabel, xtb, net = [], disabled, retainedLabel, periodic = false, ownerKey = ariaLabel, multiplicity, singlepoint, device }: {
  method: string; onChange(method: string): void; ariaLabel: string;
  xtb: readonly (readonly [string, string])[]; net?: readonly PesNetMethod[];
  disabled?: boolean; retainedLabel?: string; periodic?: boolean; ownerKey?: string; multiplicity?: number; singlepoint?: boolean;
  device?: NetInstallDevice;
}) {
  const selected = xtb.find(([id]) => id === method)?.[1] ?? (isPesNetMethod(method) ? netMethods[method] : method);
  const retained = !xtb.some(([id]) => id === method) && !net.some(id => id === method);
  const methodTitle=isPesTrainedStateNetMethod(method,periodic)?`${selected} 使用训练态，电荷和多重度用于记录结构来源。`:selected;
  useNetPrewarm(method, device, multiplicity, !disabled && isPesNetMethod(method), { periodic });
  const picker = useNetModelPicker({ ownerKey, periodic, method, disabled, allowed: net, multiplicity, singlepoint, device, onApply: onChange });
  return <><InputSettingsField label="计算级别" className="conformer-choice-field" controlWidth="select">
    <select aria-label={ariaLabel} title={retainedLabel ?? methodTitle} value={method} disabled={disabled} onChange={event => {
      if (event.currentTarget.value === NET_PICKER_OPTION) void picker.open();
      else onChange(event.currentTarget.value);
    }}>
      {retained && <option value={method} disabled>{retainedLabel ?? `${selected}（当前体系不可用）`}</option>}
      <optgroup label="xTB">{xtb.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</optgroup>
      {net.length > 0 && (picker.available ? <>
        {isPesNetMethod(method) && !retained && <option value={method}>{selected}</option>}
        <option value={NET_PICKER_OPTION}>{NET_PICKER_LABEL}</option>
      </> : <optgroup label="神经网络势">{net.map(id => <option key={id} value={id}>{netMethods[id]}</option>)}</optgroup>)}
    </select>
  </InputSettingsField>{picker.issue&&<DismissibleNotice identity={picker.issue}>{picker.issue}</DismissibleNotice>}</>;
}

export function ConformerDeviceField({ device = 'gpu', onChange, ariaLabel, disabled }: {
  device?: 'cpu' | 'gpu'; onChange(device: 'cpu' | 'gpu'): void; ariaLabel: string; disabled?: boolean;
}) {
  return <InputSettingsField label="设备" controlWidth="select">
    <select aria-label={ariaLabel} value={device} disabled={disabled} onChange={event => onChange(event.currentTarget.value === 'cpu' ? 'cpu' : 'gpu')}>
      <option value="gpu">GPU</option><option value="cpu">CPU</option>
    </select>
  </InputSettingsField>;
}
