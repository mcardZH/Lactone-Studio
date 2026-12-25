import { baseElectronicStateError, initialBaseElectronicState, type BaseElectronicStateValues } from '../../core/base-electronic-state';
import { electronicInventorySignature } from '../../core/modeling/electronic-state-policy';
import type { PesGeometry, PesGroup, PesNode, PesRun } from './contracts';
import { validPesFrame } from './frames';

export function pesEditableElectronicNode(group: PesGroup, geometry: PesGeometry): PesNode | undefined {
  const source=geometry.source;
  if(geometry.inputSnapshotId || source?.runId || source?.frameId || source?.recordId || geometry.originFrame?.frameId && !source) return;
  if(source) {
    if(source.groupId!==group.id)return;
    return group.nodes.find(node=>node.id===source.nodeId&&node.geometry.documentId===geometry.documentId&&(node.kind==='initial'||node.kind==='workbench'));
  }
  return group.nodes.find(node=>node.geometry.documentId===geometry.documentId&&(node.kind==='initial'||node.kind==='workbench'));
}

export function pesElectronicSourceKey(group: PesGroup, geometry: PesGeometry): string {
  const members=electronicInventorySignature(geometry.structure);
  const editable=pesEditableElectronicNode(group,geometry), source=geometry.source;
  const owner=geometry.inputSnapshotId ? ['snapshot',geometry.inputSnapshotId]
    : editable ? ['model',editable.id,geometry.structure.id]
    : source?.runId ? ['run',source.groupId,source.nodeId,source.runId,source.seriesId,source.frameId,source.recordId]
    : ['source',source?.groupId,source?.nodeId,geometry.originFrame??[geometry.documentId,geometry.revision]];
  return JSON.stringify([group.id, owner, members]);
}

export function pesElectronicDraft(group: PesGroup, geometry: PesGeometry) {
  const electronic=group.electronic;
  const key=pesElectronicSourceKey(group,geometry);
  const saved=electronic.drafts?.[key];
  if(electronic.pendingUnscopedEdit || electronic.sourceKey===key || !electronic.drafts && pesEditableElectronicNode(group,geometry)?.id===group.initialNodeId)
    return {charge:electronic.charge,multiplicity:electronic.multiplicity};
  if(saved)return saved;
  const {charge,multiplicity}=initialBaseElectronicState(geometry.structure);
  return {charge:String(charge),multiplicity:String(multiplicity)};
}

function parseKey(key: string): unknown[] {
  try {
    const value: unknown = JSON.parse(key);
    return Array.isArray(value) ? value : [];
  } catch { return []; }
}

function matchingPair(left: BaseElectronicStateValues | undefined, right: BaseElectronicStateValues) {
  return left !== undefined && left.charge === right.charge && left.multiplicity === right.multiplicity;
}

function confirmedRunSource(group: PesGroup, geometry: PesGeometry, values: BaseElectronicStateValues) {
  const source=geometry.source;
  const run=source?.groupId===group.id&&source.runId&&group.runs[source.runId];
  if(!run||run.nodeId!==source?.nodeId||!source.frameId||!run.workerSettled||
    values.charge!==run.request.charge||values.multiplicity!==run.request.uhf+1||
    geometry.structure.charge!==values.charge||geometry.structure.multiplicity!==values.multiplicity||
    electronicInventorySignature(geometry.structure)!==electronicInventorySignature(run.request.structure))return false;
  const frames=source.recordId?run.result?.pathRecords?.find(record=>record.id===source.recordId)?.frames:run.result?.frames;
  return frames?.some(frame=>frame.id===source.frameId&&frame.seriesId===source.seriesId)===true;
}

export function pesElectronicConfirmation(group: PesGroup, geometry: PesGeometry): BaseElectronicStateValues | undefined {
  const electronic=group.electronic;
  const {charge,multiplicity}=pesElectronicDraft(group,geometry);
  if(!/^[+-]?\d+$/.test(charge)||!/^\+?\d+$/.test(multiplicity)||electronic.pendingUnscopedEdit)return;
  const values={charge:Number(charge),multiplicity:Number(multiplicity)};
  if(baseElectronicStateError(geometry.structure,values))return;
  const key=pesElectronicSourceKey(group,geometry);
  if(electronic.awaitingConfirmation?.[key])return;
  const node=pesEditableElectronicNode(group,geometry);
  const members=electronicInventorySignature(geometry.structure);
  const nodeStructure=node?.geometry.structure;
  if(nodeStructure&&geometry.revision<node.geometry.revision&&
    (nodeStructure.charge!==geometry.structure.charge||nodeStructure.multiplicity!==geometry.structure.multiplicity||
      electronicInventorySignature(nodeStructure)!==members))return;
  const confirmed=electronic.confirmationHistory?.[JSON.stringify([key,values.charge,values.multiplicity])];
  if(matchingPair(confirmed,values))return confirmed;
  // A scoped draft without a receipt is awaiting confirmation. In particular,
  // re-entering a formerly confirmed pair must not bypass a manual edit.
  if(electronic.drafts?.[key])return;
  if(geometry.structure.charge!==values.charge||geometry.structure.multiplicity!==values.multiplicity)return;
  if(geometry.electronicStateConfirmed===true||confirmedRunSource(group,geometry,values))return values;
  if(!nodeStructure||electronicInventorySignature(nodeStructure)!==members||
    nodeStructure.charge!==values.charge||nodeStructure.multiplicity!==values.multiplicity)return;
  for(const [receipt,accepted] of Object.entries(electronic.confirmationHistory??{})){
    if(!matchingPair(accepted,values))continue;
    const [sourceKey,q,m]=parseKey(receipt);
    if(typeof sourceKey!=='string'||q!==values.charge||m!==values.multiplicity)continue;
    const [groupId,,inventory]=parseKey(sourceKey);
    if(groupId===group.id&&inventory===members)return accepted;
  }
  // Older projects may retain a settled scientific result without the editable
  // confirmation draft. The input snapshot records the actual q/M for that run.
  for(const run of Object.values(group.runs)){
    if(!run.workerSettled||run.request.runIdentity.groupId!==group.id||
      run.request.charge!==values.charge||run.request.uhf+1!==values.multiplicity)continue;
    const result=run.result;
    if(!result||!result.frames.length&&!result.pathRecords?.some(record=>record.frames.length)&&!result.finalObservation)continue;
    if(electronicInventorySignature(run.request.structure)===members)return values;
  }
}

export function pesElectronicConfirmed(group: PesGroup, geometry: PesGeometry): boolean {
  return pesElectronicConfirmation(group,geometry)!==undefined;
}

export function savePesElectronicDraft(electronic: PesGroup['electronic'], key: string,
  draft: { charge: string; multiplicity: string }, confirmed?: BaseElectronicStateValues): PesGroup['electronic'] {
  const {charge,multiplicity}=draft;
  const receiptKey=JSON.stringify([key,Number(charge),Number(multiplicity)]);
  const confirmationHistory={...electronic.confirmationHistory};
  const awaitingConfirmation={...electronic.awaitingConfirmation};
  if(confirmed){
    confirmationHistory[receiptKey]=confirmed;
    delete awaitingConfirmation[key];
  } else awaitingConfirmation[key]=true;
  return {charge,multiplicity,confirmed,sourceKey:key,confirmationHistory,
    ...(Object.keys(awaitingConfirmation).length?{awaitingConfirmation}:{}),
    drafts:{...electronic.drafts,[key]:{charge,multiplicity}}};
}

export function successfulWorkbenchFrame(run: Pick<PesRun, 'request' | 'status' | 'result' | 'error'> | undefined) {
  if (!run || run.status !== 'completed' || run.error || !run.result ||
    !['completed', 'converged'].includes(run.result.status) || !['ts', 'hessian'].includes(run.request.operation)) return;
  if (run.request.operation === 'ts' && run.result.converged === true &&
    run.result.provenance.verificationMode === 'lanczos-3mode-check') {
    const frame = run.result.frames.at(-1);
    return frame && validPesFrame(frame, run.request.structure.atoms.length) ? frame : undefined;
  }
  const hessian = run.result.hessian as {frameId?:string; projectedDegreesOfFreedom?:number; vibrationalDegreesOfFreedom?:number} | undefined;
  const frequencies = run.result.frequencies;
  const frequencyResult = Array.isArray(frequencies) && (frequencies.length > 0 || hessian?.vibrationalDegreesOfFreedom === 0 ||
    hessian?.projectedDegreesOfFreedom === 0 && hessian.vibrationalDegreesOfFreedom === undefined);
  return frequencyResult && hessian?.frameId ? run.result.frames.find(frame => frame.id === hessian.frameId) : undefined;
}

export function hasSuccessfulWorkbenchResult(run: Pick<PesRun, 'request' | 'status' | 'result' | 'error'> | undefined): boolean {
  return !!successfulWorkbenchFrame(run);
}

export class PesCompositionChange extends Error {
  constructor(readonly groupId: string, readonly atomCount: number, readonly existingAtomCounts: readonly number[],
    readonly conflictingResults: readonly { atomCount: number; label: string }[],
    readonly continueInNewGroup: () => PesNode) {
    const results = conflictingResults.map(result => `${result.label}（${result.atomCount} 个原子）`).join('、');
    super(`本次输入有 ${atomCount} 个原子。本组已有结果 ${results}。是否在新势能面组继续本次计算？`);
    this.name = 'PesCompositionChange';
  }
}

export class PesSubmissionChanged extends Error {
  constructor() {
    super('输入或任务已变化，请从当前计算卡或结构重新提交。');
    this.name = 'PesSubmissionChanged';
  }
}
