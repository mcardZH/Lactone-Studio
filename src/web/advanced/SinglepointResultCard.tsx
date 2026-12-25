import { netBoundaryLabel } from '../../modeling/pes/net-boundaries';
import type {AdvancedCalculationResult, AdvancedTaskRecord, AdvancedTaskRun} from '../../modeling/advanced/contracts';
import {isPesNetMethod} from '../../modeling/pes/contracts';
import {netDispersionLabel} from '../../modeling/pes/dispersion';
import {netSolvationLabel} from '../../modeling/pes/net-solvation';
import {isXtbMethod,XTB_METHOD_LABELS} from '../../core/xtb-capabilities';
import {InputSettingsAction,InputSettingsLayout,InputSettingsSection} from '../InputSettingsLayout';
import {InputSettingsRow} from '../InputSettingsFields';
import {netMethods} from '../modeling/tool-session';
import {netModelChoiceLabel} from '../modeling/net-model-picker-data';

interface SinglepointResultProps {
  task: AdvancedTaskRecord;
  run: AdvancedTaskRun;
  result: AdvancedCalculationResult;
}

function receipt(task: AdvancedTaskRecord, run: AdvancedTaskRun, result: AdvancedCalculationResult) {
  return {
    taskId: task.id, runId: run.id, source: result.input.ref, origin: run.sourceIdentity?.origin ?? task.spec.originFrame,
    sourceLabel: result.input.label, charge: result.input.structure.charge, multiplicity: result.input.structure.multiplicity,
    energyHartree: result.energyHartree, energyUnit: 'hartree', frameId: result.frameId,
    method: task.spec.kind === 'singlepoint' ? task.spec.options.method : undefined,
    net: result.netSinglepoint,
    xtb: result.metadata && {
      engine: result.metadata.engine, version: result.metadata.version, method: result.metadata.method,
      effectiveResources: result.metadata.resourceGrant, solvation: result.metadata.solvation,
    },
    electronic: result.electronic && {status: result.electronic.status},
  };
}

export function singlepointResultText(task: AdvancedTaskRecord, run: AdvancedTaskRun, result: AdvancedCalculationResult) {
  return JSON.stringify({ ...receipt(task,run,result), geometry: result.input.structure },null,2)+'\n';
}

export function SinglepointResultCard({task,run,result,saving,onExport}:SinglepointResultProps & {
  saving:boolean;onExport?():void;
}) {
  const value=receipt(task,run,result);
  const method=value.method && (isPesNetMethod(value.method)?netMethods[value.method]??netModelChoiceLabel(value.method)
    :isXtbMethod(value.method)?XTB_METHOD_LABELS[value.method]:value.method);
  const effective=value.net?.effective;
  const observedAxes = netBoundaryLabel(effective);
  const runtime=effective?.netRuntime as Record<string,unknown>|undefined;
  const dispersion=(effective?.netDispersion??runtime?.netDispersion) as Record<string,unknown>|undefined;
  const solvation=effective?.netSolvation as Record<string,unknown>|undefined;
  const source=value.origin??value.source;
  return <InputSettingsLayout><InputSettingsSection title="单点能" sectionKey="singlepoint-energy">
    <p className="singlepoint-energy-hero" data-testid="singlepoint-total-energy">{value.energyHartree} Eh</p>
    <p className="singlepoint-meta-line">{method}{typeof effective?.head==='string'?' · '+effective.head:''}{value.method==='aimnet2-auto'&&typeof effective?.engine==='string'?' → '+effective.engine:''}{value.net?' · '+value.net.requested.device.toUpperCase():''}</p>
    <p className="singlepoint-meta-line">来源 {value.sourceLabel}{source.sourceFrameIndex===undefined?'':' · 帧 '+(source.sourceFrameIndex+1)}</p>
    {observedAxes&&<p className="singlepoint-meta-line">{observedAxes}</p>}
    {typeof dispersion?.modelEnergyHartree==='number'&&<p className="singlepoint-breakdown-line">模型能 {dispersion.modelEnergyHartree} Eh</p>}
    {typeof dispersion?.dispersionEnergyHartree==='number'&&<p className="singlepoint-breakdown-line">{netDispersionLabel({netDispersion:dispersion}) ?? '外加色散'} {dispersion.dispersionEnergyHartree} Eh</p>}
    {typeof solvation?.correctionEnergyHartree==='number'&&<p className="singlepoint-breakdown-line">{netSolvationLabel(solvation)} · {solvation.correctionEnergyHartree} Eh</p>}
    {runtime?.electronicStateMode==='trained-state'&&<p className="singlepoint-trained-pill">使用模型训练态</p>}
    {onExport&&<InputSettingsRow variant="actions"><InputSettingsAction disabled={saving} onClick={onExport}>导出单点结果</InputSettingsAction></InputSettingsRow>}
  </InputSettingsSection></InputSettingsLayout>;
}
