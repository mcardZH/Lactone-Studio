import { NetPeriodicityNote } from '../NetPeriodicityNote';
import type { Structure } from '../../../core/types';
import { isPesTrainedStateNetMethod, type PesMethodDraft } from '../../../modeling/pes/contracts';
import { isXtbMethod, XTB_METHOD_LABELS } from '../../../core/xtb-capabilities';
import { NET_MODELS, type NetMethod } from '../../../modeling/pes/net-model-settings';
import { netSolvationLabel } from '../../../modeling/pes/net-solvation';
import BaseElectronicStateFields, { type BaseElectronicStateFieldsProps } from '../../BaseElectronicStateFields';
import { InputSettingsCard, InputSettingsField, InputSettingsRow } from '../../InputSettingsFields';
import OpusInfoBadge from '../../OpusInfoBadge';
import { isPesNetMethod, PesMethodFields } from '../../advanced/pes-fields';
import { trainedElectronicStateNotice } from '../net-diagnostic-format';

export interface FingertipBaseSettingsProps {
  ownerKey: string;
  structure: Structure | null;
  level: PesMethodDraft;
  onLevelChange(patch: Partial<PesMethodDraft>): void;
  electronic: BaseElectronicStateFieldsProps;
}

export function FingertipBaseSettings({ ownerKey, structure, level, onLevelChange, electronic, readOnly = false }: FingertipBaseSettingsProps & { readOnly?: boolean }) {
  const method = isXtbMethod(level.method) ? XTB_METHOD_LABELS[level.method] : NET_MODELS[level.method as NetMethod]?.label ?? level.method;
  const periodic = Boolean(structure?.cell?.pbc.some(Boolean));
  const net = isPesNetMethod(level.method);
  const trainedState = isPesTrainedStateNetMethod(level.method, periodic);
  const trainedNotice = trainedState ? trainedElectronicStateNotice(electronic.charge, electronic.multiplicity, periodic) : null;
  const medium = level.netSolvation;
  const solvent = periodic ? undefined : net ? (medium && netSolvationLabel({ ...medium, method: medium.model }))
    : level.solvationModel !== 'none' ? `${level.solvationModel.toUpperCase()} · ${level.solvent}` : undefined;
  return <InputSettingsCard title="基础设置" ariaLabel="基础设置 · 项目共用计算级别" className="opus-unified-base-settings" stack
      actions={<>
        {net && <OpusInfoBadge label="模型头电子态说明" items={['模型按所选模型头的电子态能力运行，来源电荷和多重度随任务记录。']} align="right"/>}
        <small className="muted-note">{readOnly ? '本帧来源' : '项目共用'}</small>
      </>}>
    {net&&!readOnly&&<NetPeriodicityNote structure={structure}/>}
    {readOnly ? <InputSettingsRow>
      <InputSettingsField label="计算级别"><output>{method}</output></InputSettingsField>
      {net && <InputSettingsField label="设备"><output>{(level.device ?? 'gpu').toUpperCase()}</output></InputSettingsField>}
      {solvent && <InputSettingsField label="溶剂"><output>{solvent}</output></InputSettingsField>}
    </InputSettingsRow> : <PesMethodFields value={level} periodic={periodic}
      ownerKey={ownerKey} multiplicity={electronic.multiplicity} onChange={onLevelChange}/>}
    <BaseElectronicStateFields {...electronic} key={ownerKey} embedded preserveNumericDraft trainedState={trainedState}
      chargeFieldLabel={trainedState ? '来源电荷' : '电荷'} multiplicityFieldLabel={trainedState ? '来源多重度' : '自旋多重度'}
      warning={trainedState ? null : electronic.warning}
      confirmationLabel="确认指尖建模基础电子态" confirmButtonText="确认"
      onConfirm={readOnly ? undefined : electronic.onConfirm} disabled={readOnly || electronic.disabled || !structure?.atoms.length}>
      {trainedNotice && <p className="trained-electronic-state-note" data-nonstandard={trainedNotice.nonstandard ? 'true' : undefined} role="status">{trainedNotice.text}</p>}
    </BaseElectronicStateFields>
  </InputSettingsCard>;
}
