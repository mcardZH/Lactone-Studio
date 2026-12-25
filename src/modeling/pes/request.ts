import { deepJsonEqual } from '../../core/deep-equal';
import { baseElectronicStateParameterError as baseElectronicStateError } from '../../core/base-electronic-state';
import { pesElectronicConfirmation } from './input-state';
import type { Structure } from '../../core/types';
import { isPeriodic, requireConfirmedPeriodicity } from '../../core/periodic';
import { periodicPesOperationAvailable } from './periodic-capabilities';
import type { SharedModelConstraints } from '../../core/modeling/contracts';
import { supportsXtbAlpb, usesXtbSccIterations } from '../../core/xtb-capabilities';
import { confirmCoordinateSelection } from '../application/coordinate-selection';
import {isNetGpuBatchLimit,validXtbResourceOverride} from '../resource-preferences';
import { modelCoordinateKey, projectSharedConstraintsByAtomNumber, retainSharedConstraints } from '../constraints';
import { PES_SCHEMA, isPesNetMethod, type PesCard, type PesCoordinate, type PesExpressionDraft, type PesGeometry, type PesGroup,
  type PesHessianReference, type PesMethodDraft, type PesParameters, type PesRequest, type PesRun, type PesRunIdentity } from './contracts';
import { defaultParameters, effectivePesPathParameters, legacyDefaultParameters, nebPresetParameters, parameterVisible, pesParameterSections, usesPesExecutionProfile, isSellaTsAlgorithm, isPesScanOptimizer, effectivePesScanAlgorithm, sellaPresetParameters, projectedForcePreset, PES_CONVERGENCE_OPTIONS, GSM_CONVERGENCE_PRESETS, PES_DEFAULT_HESSIAN_STEP_BOHR, PES_IRC_NUMBER_FIELDS, type PesParameterField } from './defaults';
import { compilePesExpression, scanAxisDefinition } from './expressions';
import { createPesFfModel, pesFfModelMatches, pesSourceFfModel } from './ff-model';
import { dispersionForNewNetRun, matchesNetDispersionDevice, observedNetDispersion, sameNetDispersion } from './dispersion';
import { appliedNetSolvation, matchesNetSolvationEvidence, netMethodSupportsSolvation, sameNetSolvation } from './net-solvation';
import { netMethodMatchesScope } from './net-model-settings';
import { periodicEvidence } from './net-boundaries';
import { pesPathCellAlignment } from './path-cell-alignment';
import { CI_NEB_PATH_INITIALIZERS } from './defaults';

export function numberDraft(raw: string, label: string): number {
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw.trim()) || !Number.isFinite(Number(raw)))
    throw Error(`${label}需要有效数字。`);
  return Number(raw);
}

export function parameterValue(field: PesParameterField, raw: unknown): number | string | boolean | undefined {
  if (field.options) {
    if (typeof raw === 'string' && Object.hasOwn(field.options, raw)) return raw;
    throw Error(`请检查${field.label}。`);
  }
  if (typeof field.initial === 'boolean') {
    if (typeof raw === 'boolean') return raw;
    throw Error(`请检查${field.label}。`);
  }
  if (field.optional && raw === '') return undefined;
  const value = numberDraft(String(raw), field.label);
  if ((field.integer && !Number.isSafeInteger(value)) || (field.minimum !== undefined && (field.exclusiveMinimum ? value <= field.minimum : value < field.minimum)))
    throw Error(`${field.label}超出允许范围。`);
  return value;
}

function compileParameters(algorithm: string, draft: PesParameters, allowed?: ReadonlySet<string>, method?: PesMethodDraft['method']) {
  const current = usesPesExecutionProfile(draft) || isPesScanOptimizer(algorithm);
  const merged = { ...(current ? defaultParameters(algorithm) : legacyDefaultParameters(algorithm)), ...effectivePesPathParameters(algorithm, draft) };
  if (algorithm==='ci-neb' && draft.nebV2!==true) delete merged.nebV2;
  if (draft.pathSemantics === undefined) delete merged.pathSemantics;
  const parameters: Record<string, unknown> = {};
  for (const { fields } of pesParameterSections(algorithm, merged)) for (const field of fields) {
    if (method!==undefined&&!usesXtbSccIterations(method)&&['electronicTemperatureK', 'maxSccIterations'].includes(field.key)) continue;
    if ((allowed && !allowed.has(field.key)) || !parameterVisible(field.key, merged)) continue;
    const value = parameterValue(field, merged[field.key]);
    if (value !== undefined) parameters[field.key] = value;
  }
  if (algorithm === 'ci-neb' && !allowed && (current || draft.nebOptimizer !== undefined)) {
    if (merged.nebOptimizer !== 'fire2' && merged.nebOptimizer !== 'fire' && merged.nebOptimizer !== 'lbfgs' && merged.nebOptimizer !== 'sqnm') throw Error('请选择有效的路径优化器。');
    parameters.nebOptimizer = merged.nebOptimizer;
  }
  if (current && !allowed) {
    parameters.executionProfile = merged.executionProfile;
    if (method===undefined||usesXtbSccIterations(method)) {
      parameters.electronicTemperatureK = parameterValue({ key: 'electronicTemperatureK', label: '电子温度', initial: '300', minimum: 0 }, merged.electronicTemperatureK);
      parameters.maxSccIterations = parameterValue({ key: 'maxSccIterations', label: 'SCC迭代上限', initial: '250', minimum: 1, integer: true }, merged.maxSccIterations);
    }
    if (isSellaTsAlgorithm(algorithm) || (isPesScanOptimizer(algorithm) && algorithm !== 'tric-scan')) {
      if (merged.coordinateSystem !== 'xyz' && merged.coordinateSystem !== 'ric') throw Error('请选择有效的Sella坐标系。');
      parameters.coordinateSystem = merged.coordinateSystem;
    }
    if (merged.convergencePreset !== undefined) parameters.convergencePreset = merged.convergencePreset;
    if (algorithm === 'ci-neb') {
      if (!['loose', 'medium', 'tight', 'custom'].includes(String(merged.nebConvergencePreset))) throw Error('请选择有效的路径收敛标准。');
      parameters.coordinateSystem = 'xyz'; parameters.nebConvergencePreset = merged.nebConvergencePreset;
      if (typeof merged.pathInitializer!=='string'||!Object.hasOwn(CI_NEB_PATH_INITIALIZERS,merged.pathInitializer)) throw Error('请选择有效的路径初猜方式。');
      parameters.pathInitializer = merged.pathInitializer;
      if (draft.nebV2===true) {
        parameters.nebV2=true;
        parameters.energyWeightedSprings=true;
      }
    }
    if (algorithm === 'de-gsm') {
      if (merged.gsmGrowth !== 'native' && merged.gsmGrowth !== 'sidpp') throw Error('请选择有效的GSM生长方式。');
      parameters.gsmGrowth = merged.gsmGrowth;
    }
    if (algorithm === 'fsm') {
      if (merged.fsmGrowth !== 'native' && merged.fsmGrowth !== 'sidpp') throw Error('请选择有效的FSM生长方式。');
      parameters.fsmGrowth = merged.fsmGrowth;
    }
    if (['ci-neb','fsm','de-gsm'].includes(algorithm) && merged.pathSemantics !== undefined) {
      if (merged.pathSemantics !== 'v223') throw Error('路径初始化设置的版本不受支持。');
      parameters.pathSemantics = merged.pathSemantics;
    }
  }
  return parameters;
}

function validateStructure(structure: Structure) {
  if (structure.dimension === 2 || structure.periodicSource?.completeness === 'partial') throw Error('请选择真实三维结构或具有完整晶胞的周期结构。');
  if (isPeriodic(structure)) requireConfirmedPeriodicity(structure);
  if (!structure.atoms.length || structure.atoms.some(atom => !atom.id || ![atom.x, atom.y, atom.z].every(Number.isFinite)))
    throw Error('所选结构缺少原子、稳定身份或有效的三维坐标。');
  if (new Set(structure.atoms.map(atom => atom.id)).size !== structure.atoms.length) throw Error('所选结构含重复原子身份。');
}

export function resolvePesConstraintTarget(raw:string|undefined,type:PesCoordinate['type'],fallback:number,label='约束目标'):number{
  const value=raw?.trim()?numberDraft(raw,label):fallback;
  if(!Number.isFinite(value)||type==='B'&&value<=0||type==='A'&&(value<=0||value>=180))throw Error(`${label}超出允许范围。`);
  return value;
}
type PesConstraintOwner=Pick<PesGroup,'constraints'|'constraintTargets'>&Partial<Pick<PesGroup,'initialNodeId'|'nodes'|'cards'|'runs'>>;
export function pesConstraintReference(group:PesConstraintOwner,fallback:Structure):Structure{
  return group.nodes?.find(node=>node.id===group.initialNodeId)?.geometry.structure??fallback;
}

/** Old groups can contain rows recorded with another member's IDs. Retain ambiguous rows for correction. */
export function pesTaskConstraintDefinitions(group:PesConstraintOwner,fallback:Structure):SharedModelConstraints{
  const reference=pesConstraintReference(group,fallback),definitions=group.constraints;
  const ids=new Set(reference.atoms.map(atom=>atom.id));
  if(definitions.frozenAtomIds.every(id=>ids.has(id))&&definitions.coordinates.every(row=>row.atomIds.every(id=>ids.has(id))))return definitions;
  const sources=[...(group.nodes??[]).map(node=>node.geometry.structure),
    ...(group.cards??[]).flatMap(card=>Object.values(card.slots).flatMap(slot=>slot?[slot.structure]:[])),
    ...Object.values(group.runs??{}).map(run=>run.request.structure)];
  const map=(path:string[])=>{
    if(path.every(id=>ids.has(id)))return path;
    const alternatives=new Map<string,string[]>();
    for(const source of sources){
      const projected=projectSharedConstraintsByAtomNumber({frozenAtomIds:path,coordinates:[]},source,reference);
      if(!projected.unmatchedAtomIds.length)alternatives.set(JSON.stringify(projected.constraints.frozenAtomIds),projected.constraints.frozenAtomIds);
    }
    return alternatives.size===1?[...alternatives.values()][0]:path;
  };
  return {...definitions,frozenAtomIds:[...new Set(definitions.frozenAtomIds.map(id=>map([id])[0]))],coordinates:definitions.coordinates.map(row=>{
    const atomIds=map(row.atomIds);
    return atomIds===row.atomIds?row:{...row,id:row.id??modelCoordinateKey(row),atomIds};
  })};
}

export function projectPesConstraintDefinitions(group:PesConstraintOwner,structure:Structure,sourceDocumentId?:string){
  const reference=pesConstraintReference(group,structure),definitions=pesTaskConstraintDefinitions(group,structure);
  const coordinates=definitions.coordinates.map(row=>row.id||reference===structure?row:{...row,id:modelCoordinateKey(row)});
  const ownerDocument=group.nodes?.find(node=>node.id===group.initialNodeId)?.geometry.documentId;
  if(sourceDocumentId && sourceDocumentId===ownerDocument && reference.atoms.length!==structure.atoms.length){
    // In the same editable source, surviving stable identities still own the definitions after insertion or deletion.
    const elements=new Map(structure.atoms.map(atom=>[atom.id,atom.element]));
    const ids=new Set(reference.atoms.flatMap(atom=>atom.id&&elements.get(atom.id)===atom.element?[atom.id]:[]));
    return {constraints:retainSharedConstraints({...definitions,coordinates},ids),
      unmatchedAtomIds:definitions.frozenAtomIds.filter(id=>!ids.has(id)),
      unmatchedCoordinates:coordinates.filter(row=>row.atomIds.some(id=>!ids.has(id)))};
  }
  return projectSharedConstraintsByAtomNumber({...definitions,coordinates},reference,structure);
}

/** Commit just the authored change, so a stale peer cannot replace the whole task set. */
export function mergePesConstraintEdit(group:PesConstraintOwner,structure:Structure,previous:SharedModelConstraints,next:SharedModelConstraints):SharedModelConstraints{
  const reference=pesConstraintReference(group,structure),definitions=pesTaskConstraintDefinitions(group,structure);
  const beforeIds=new Set(previous.frozenAtomIds),afterIds=new Set(next.frozenAtomIds);
  const beforeRows=new Map(previous.coordinates.map(row=>[modelCoordinateKey(row),row]));
  const afterRows=new Map(next.coordinates.map(row=>[modelCoordinateKey(row),row]));
  const project=(constraints:SharedModelConstraints)=>{
    const result=projectSharedConstraintsByAtomNumber(constraints,structure,reference);
    if(result.unmatchedAtomIds.length||result.unmatchedCoordinates.length)throw Error('当前结构的原子编号与任务初始结构无法对应，未更改全局定义。');
    return result.constraints;
  };
  const removed=project({frozenAtomIds:previous.frozenAtomIds.filter(id=>!afterIds.has(id)),coordinates:previous.coordinates.filter(row=>!afterRows.has(modelCoordinateKey(row)))});
  const updated=project({frozenAtomIds:next.frozenAtomIds.filter(id=>!beforeIds.has(id)),coordinates:next.coordinates.filter(row=>{
    const old=beforeRows.get(modelCoordinateKey(row));
    return !old||old.value!==row.value||old.action!==row.action||!deepJsonEqual([old.atomIds,old.images], [row.atomIds,row.images]);
  })});
  const excludedIds=new Set(removed.frozenAtomIds),excludedRows=new Set(removed.coordinates.map(modelCoordinateKey));
  const replacements=new Map(updated.coordinates.map(row=>[modelCoordinateKey(row),row]));
  const replacementsById=new Map(updated.coordinates.filter(row=>row.id).map(row=>[row.id,row]));
  const coordinates=definitions.coordinates.flatMap(row=>{
    const key=modelCoordinateKey(row);
    const replacement=replacements.get(key)??(row.id?replacementsById.get(row.id):undefined);
    if(excludedRows.has(key)&&!replacement)return [];
    if(!replacement)return [row];
    const replacementKey=modelCoordinateKey(replacement);
    replacements.delete(replacementKey);
    return [{...replacement,id:row.id??replacement.id,objectId:replacementKey===key?row.objectId:replacement.objectId}];
  });
  coordinates.push(...replacements.values());
  const knownIds=new Set(reference.atoms.map(atom=>atom.id)),knownCoordinate=(row:SharedModelConstraints['coordinates'][number])=>row.atomIds.every(id=>knownIds.has(id));
  const frozenAtomIds=[...new Set([...definitions.frozenAtomIds.filter(id=>!excludedIds.has(id)),...updated.frozenAtomIds])];
  return {...definitions,canonical:next.canonical??definitions.canonical,
    ...(previous.enabled!==next.enabled?{enabled:next.enabled}:{}),
    frozenAtomIds:[...frozenAtomIds.filter(id=>knownIds.has(id)),...frozenAtomIds.filter(id=>!knownIds.has(id))],
    coordinates:[...coordinates.filter(knownCoordinate),...coordinates.filter(row=>!knownCoordinate(row))]};
}

/** Shared by the PES request and the modeling preoptimization handoff. */
export function resolvePesConstraintDefinitions(group:PesConstraintOwner,structure:Structure,sourceDocumentId?:string):SharedModelConstraints{
  if(group.constraints.enabled===false)return group.constraints;
  const {constraints,unmatchedAtomIds,unmatchedCoordinates}=projectPesConstraintDefinitions(group,structure,sourceDocumentId);
  if(unmatchedAtomIds.length||unmatchedCoordinates.some(row=>row.action==='freeze'))throw Error('所选结构的原子编号与全局冻结或内坐标定义无法对应，请核对原子顺序或改选来源。');
  return { ...constraints, coordinates: constraints.coordinates.filter(row => row.action === 'freeze').map((row, index) => {
    const measured = confirmCoordinateSelection(structure, row.atomIds, row.images);
    if (measured.type !== row.type) throw Error('全局约束的原子与内坐标类型不匹配。');
    const draft = group.constraintTargets?.[row.id ?? modelCoordinateKey(row)];
    const value=resolvePesConstraintTarget(draft,row.type,draft===undefined?row.value??measured.value:measured.value,`全局约束目标${index+1}`);
    return {...row,atomIds:[...row.atomIds],value};
  }) };
}
function prepareConstraints(group: PesGroup, source: PesGeometry): PesRequest['constraints'] {
  const resolved=resolvePesConstraintDefinitions(group,source.structure,source.documentId);
  if(resolved.enabled===false)return {frozenAtomIds:[],coordinates:[]};
  const used = new Set(resolved.coordinates.map(row => row.id));
  return {frozenAtomIds:resolved.frozenAtomIds,coordinates:resolved.coordinates.map((row, index) => {
    let id = row.id;
    if (!id) {
      let nextFallback = index + 1;
      do { id = `global-coordinate-${nextFallback++}`; } while (used.has(id));
      used.add(id);
    }
    return { id, type:row.type,atomIds:row.atomIds,value:row.value!,...(row.images ? { images: row.images } : {}) };
  })};
}

function prepareExpression(draft: PesExpressionDraft, source: Structure, constraints: PesRequest['constraints']) {
  const expression = compilePesExpression(draft, source);
  const coordinates = draft.coordinates.filter(row => expression.coordinateIds.has(row.id)).map(({ id, name, type, atomIds, images }) => ({ id, name, type, atomIds, ...(images ? { images } : {}) }));
  const frozen = new Set(constraints.frozenAtomIds);
  const fixed = new Set(constraints.coordinates.map(modelCoordinateKey));
  if (coordinates.every(row => row.atomIds.every(id => frozen.has(id)) || fixed.has(modelCoordinateKey(row))))
    throw Error('内坐标表达式引用的定义均被全局冻结或内坐标约束固定。请调整相关定义。');
  return { expression, coordinates };
}

export function cardSource(group: PesGroup, card: PesCard, currentScanGeometry?: PesGeometry): PesGeometry {
  if (card.kind === 'scan') {
    if (!currentScanGeometry) throw Error('当前科学帧尚未显示。');
    return currentScanGeometry;
  }
  const slot = card.kind === 'path' ? 'reactant' : 'start';
  if (!card.slots[slot] && card.requiredSlots?.includes(slot)) throw Error('请重新记录或选择起始结构。');
  return card.slots[slot] ?? group.nodes.find(node => node.id === group.initialNodeId)!.geometry;
}

export function pesStructureCompatibilityIssues(source: Structure, target: Structure, name: string, referenceName = '反应物'): string[] {
  try { validateStructure(target); } catch (error) { return [`${name}：${error instanceof Error ? error.message : String(error)}`]; }
  const issues: string[] = [];
  if (source.atoms.length !== target.atoms.length)
    issues.push(`${name}与${referenceName}的原子数不同（${target.atoms.length} / ${source.atoms.length}）。`);
  const index = target.atoms.findIndex((atom, index) => source.atoms[index] && atom.element !== source.atoms[index].element);
  if (index >= 0)
    issues.push(`${name}第${index + 1}个原子的元素与${referenceName}不同（${target.atoms[index].element} / ${source.atoms[index].element}）。`);
  if (isPeriodic(source) !== isPeriodic(target)) issues.push(`${name}与${referenceName}的周期性不同。`);
  else if (isPeriodic(source)) {
    try {
      const alignment = pesPathCellAlignment(requireConfirmedPeriodicity(source), target.cell!);
      if (alignment.issue) issues.push(`${name}与${referenceName}${alignment.issue}`);
    } catch (error) { issues.push(`${referenceName}：${error instanceof Error ? error.message : String(error)}`); }
  }
  return issues;
}

export function pesPathStructureIssue(source: Structure, target: Structure, name: string): string | undefined {
  return pesStructureCompatibilityIssues(source, target, name)[0];
}

function orderedPathStructure(source: Structure, target: Structure, name: string): Structure {
  const issue = pesPathStructureIssue(source, target, name);
  if (issue) throw Error(issue);
  const cell = isPeriodic(source) ? source.cell : undefined;
  const transform = cell ? pesPathCellAlignment(cell, target.cell!).transform : undefined;
  // Display order is the scientific correspondence. Stable IDs and legacy maps
  // must never sort or permute an endpoint; normalize only this run-owned copy.
  return { ...target, ...(cell ? { cell } : {}), atoms: target.atoms.map((atom, index) => {
    const [x, y, z] = transform ? transform([atom.x, atom.y, atom.z]) : [atom.x, atom.y, atom.z];
    return { ...atom, id: source.atoms[index].id, x, y, z };
  }) };
}

export type PesWorkbenchInput = { operation: 'ts' | 'hessian' | 'irc' };

type StoredPesHessian = Partial<PesHessianReference> & {
  derivativeMethod?: string;
  xtbCurvature?: unknown;
  source?: { runId?: string; frameId?: string; netSolvation?: unknown; xtbCurvature?: unknown };
};

const xtbCurvatureFingerprints = {
  libxtb: ['librarySha256', 'manifestSha256'],
  tblite: ['librarySha256'],
  'native-xtb': ['executableSha256', 'parameterDigest'],
} as const;

function curvatureRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function checkedXtbCurvature(value: unknown, method: PesRequest['method']) {
  const data = curvatureRecord(value);
  const provider = data?.provider;
  if (provider !== 'libxtb' && provider !== 'tblite' && provider !== 'native-xtb') return;
  const identity = curvatureRecord(data?.engineIdentity);
  if (!identity) return;
  const accuracy = data?.accuracy, temperature = data?.electronicTemperatureK;
  if (typeof accuracy !== 'number' || !Number.isFinite(accuracy) || accuracy <= 0) return;
  if (temperature !== null && (typeof temperature !== 'number' || !Number.isFinite(temperature) || temperature < 0)) return;
  if (usesXtbSccIterations(method) !== (temperature !== null)) return;
  const engineIdentity: Record<string, string> = {};
  for (const key of xtbCurvatureFingerprints[provider]) {
    const digest = identity[key];
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) return;
    engineIdentity[key] = digest;
  }
  return { provider, accuracy, electronicTemperatureK: temperature, engineIdentity };
}

function observedXtbCurvature(owner: PesRun, hessian: StoredPesHessian) {
  if (hessian.xtbCurvature !== undefined) return checkedXtbCurvature(hessian.xtbCurvature, owner.request.method);
  const result = owner.result?.provenance;
  const nativeHessian = hessian.derivativeMethod === 'native-xtb-unprojected-hessian.out';
  if (!nativeHessian && hessian.derivativeMethod !== 'central-unprojected-physical-gradient-difference') return;
  // In historical runs the frame evaluator and the unprojected Hessian can
  // come from different engines. Use the evidence of the actual derivative.
  const evidence = nativeHessian && result?.engine !== 'native-xtb' ? curvatureRecord(result?.nativeAuxiliaryProvider) : result;
  if (nativeHessian && (evidence?.engine !== 'native-xtb' ||
    curvatureRecord(evidence.lastHessianEvaluation)?.sourceField !== 'hessian.out' ||
    (owner.request.operation !== 'irc' && owner.request.parameters.policyVersion !== 'v212'))) return;
  const settings = curvatureRecord(evidence?.engine === 'native-xtb' ? evidence.requestedElectronicSettings : evidence?.providerSettings);
  const accuracy = settings?.accuracy ?? evidence?.accuracy;
  const temperature = usesXtbSccIterations(owner.request.method)
    ? settings?.electronicTemperatureK ?? evidence?.electronicTemperatureK : null;
  return checkedXtbCurvature({ provider: evidence?.engine, accuracy, electronicTemperatureK: temperature,
    engineIdentity: evidence?.engineIdentity }, owner.request.method);
}

function savedXtbCurvature(group: PesGroup, candidate: PesRun) {
  const seen = new Set<string>();
  let owner = candidate;
  while (!seen.has(owner.request.id)) {
    seen.add(owner.request.id);
    const hessian = owner.result?.hessian as StoredPesHessian | undefined;
    if (!hessian) return;
    if (hessian.derivativeMethod !== 'reused-physical-hessian') return observedXtbCurvature(owner, hessian);
    const source = hessian.source;
    if (source?.xtbCurvature !== undefined) return checkedXtbCurvature(source.xtbCurvature, owner.request.method);
    const previous = typeof source?.runId === 'string' ? group.runs[source.runId] : undefined;
    const previousHessian = previous?.result?.hessian as StoredPesHessian | undefined;
    if (!previous || !source?.frameId || previousHessian?.frameId !== source.frameId ||
      previous.request.method !== owner.request.method || previous.request.charge !== owner.request.charge ||
      previous.request.uhf !== owner.request.uhf || !sameNetSolvation(previous.request.solvation, owner.request.solvation)) return;
    owner = previous;
  }
}

function checkedAnySolvNeighbors(value: unknown, atomCount: number) {
  if (!value || typeof value !== 'object') return;
  const { correctionDevice, neighborMode, neighborPrecision } = value as {
    correctionDevice?: unknown; neighborMode?: unknown; neighborPrecision?: unknown;
  };
  if (correctionDevice !== 'cpu' && correctionDevice !== 'cuda') return;
  if (neighborPrecision !== undefined && neighborPrecision !== 'float32') return;
  const directMode = atomCount > 2000 ? 'cell-list-direct-distance-fp32' : 'direct-distance-fp32';
  if (neighborMode === directMode)
    return { correctionDevice, neighborMode, ...(neighborPrecision ? { neighborPrecision } : {}) };
  // The pinned legacy cdist switches to GEMM only above 25 atoms. Above
  // 2,000 the legacy and current builds use the same direct cell-list kernel.
  // The expanded dot-product distances can change cutoff membership on
  // either CPU or CUDA, including with full float32 multiplication.
  const legacyDirect = atomCount <= 25 || atomCount > 2000;
  if (neighborMode === undefined && legacyDirect) return { correctionDevice };
}

function anySolvCurvatureNeighbors(group: PesGroup, candidate: PesRun) {
  const seen = new Set<string>();
  let owner = candidate;
  while (!seen.has(owner.request.id)) {
    seen.add(owner.request.id);
    const hessian = owner.result?.hessian as StoredPesHessian | undefined;
    if (!hessian || owner.request.solvation?.model !== 'anysolv') return;
    const atomCount = owner.request.structure.atoms.length;
    if (hessian.derivativeMethod !== 'reused-physical-hessian')
      return checkedAnySolvNeighbors(owner.result?.provenance.netSolvation, atomCount);
    const source = hessian.source;
    if (source?.netSolvation !== undefined) return checkedAnySolvNeighbors(source.netSolvation, atomCount);
    // A reused Hessian describes its original derivative route. The receiving
    // IRC's own energy and gradient provenance belongs to its new evaluations.
    const original = typeof source?.runId === 'string' ? group.runs[source.runId] : undefined;
    const originalHessian = original?.result?.hessian as StoredPesHessian | undefined;
    if (!original || !source?.frameId || originalHessian?.frameId !== source.frameId
      || original.request.structure.atoms.length !== atomCount
      || original.request.method !== owner.request.method || original.request.charge !== owner.request.charge
      || original.request.uhf !== owner.request.uhf || !sameNetSolvation(original.request.solvation, owner.request.solvation)
      || !sameNetDispersion(original.request.dispersion, owner.request.dispersion)) return;
    owner = original;
  }
}

/** Older MACE slab derivatives could be evaluated with only two axes. Never
 * infer their boundary from the axes of the new IRC or its force calls. */
function sameNetCurvatureCell(group: PesGroup, candidate: PesRun, structure: Structure): boolean {
  const periodic = isPeriodic(structure);
  if (!periodic) return !isPeriodic(candidate.request.structure);
  const cell = structure.cell!;
  const seen = new Set<PesRun>();
  let owner = candidate;
  while (!seen.has(owner)) {
    seen.add(owner);
    const original = owner.request.structure.cell;
    if (!original || !deepJsonEqual(original.pbc, cell.pbc) || !deepJsonEqual(original.vectors, cell.vectors)) return false;
    // Legacy full-periodic NET runs already used XYZ.
    if (cell.pbc.every(Boolean)) return true;
    const h = owner.result?.hessian as StoredPesHessian | undefined;
    if (h?.derivativeMethod !== 'reused-physical-hessian') {
      const runtime = periodicEvidence((owner.result?.provenance.netRuntime ?? {}) as Record<string, unknown>);
      return deepJsonEqual(runtime.periodicBoundaryFlags, [true,true,true])
        && deepJsonEqual(runtime.sourcePeriodicBoundaryFlags, cell.pbc);
    }
    const previous = h.source?.runId && group.runs[h.source.runId];
    if (!previous || !h.source?.frameId || (previous.result?.hessian as StoredPesHessian | undefined)?.frameId !== h.source.frameId) return false;
    owner = previous;
  }
  return false;
}

function initialIrcHessian(group: PesGroup, source: PesGeometry,
  current: Pick<PesRequest, 'method' | 'charge' | 'uhf' | 'solvation' | 'dispersion' | 'constraints' | 'parameters'>) {
  const run = source.source?.runId ? group.runs[source.source.runId] : undefined;
  const candidates = run ? [run, ...Object.values(group.runs).filter(item => item !== run).reverse()] : Object.values(group.runs).reverse();
  const atoms = source.structure.atoms;
  const fixedCellTblite = isPeriodic(source.structure) && (current.method === 'gfn1' || current.method === 'gfn2');
  const temperature = usesXtbSccIterations(current.method)
    ? (fixedCellTblite ? 300 : current.parameters.electronicTemperatureK ?? 300) : null;
  const frozen = new Set(current.constraints.frozenAtomIds);
  const neededDofs = atoms.flatMap((atom, index) => frozen.has(atom.id!) ? [] : [3 * index, 3 * index + 1, 3 * index + 2]);
  for (const candidate of candidates) {
    const request = candidate.request;
    if (request.method !== current.method || request.charge !== current.charge || request.uhf !== current.uhf
      || !sameNetDispersion(request.dispersion, current.dispersion)
      || !sameNetSolvation(request.solvation, current.solvation)) continue;
    const provenance = candidate.result?.provenance;
    const net = isPesNetMethod(request.method);
    if (net && !sameNetCurvatureCell(group, candidate, source.structure)) continue;
    const primaryDevice = request.parameters.device === 'cpu' ? 'cpu' : 'gpu';
    if (net && !matchesNetSolvationEvidence(request.solvation, provenance?.netSolvation, primaryDevice)) continue;
    const observedDispersion = observedNetDispersion(provenance?.netDispersion);
    if (!sameNetDispersion(observedDispersion, request.dispersion)) continue;
    const dispersionDevice = (provenance?.netDispersion as { device?: unknown } | undefined)?.device;
    if (net && request.dispersion && dispersionDevice !== undefined &&
      !matchesNetDispersionDevice(request.dispersion, primaryDevice, dispersionDevice)) continue;
    const weightSha256 = provenance?.weightSha256;
    const engine = provenance?.engine;
    const head = typeof provenance?.head === 'string' ? provenance.head : null;
    if (net && (typeof weightSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(weightSha256)
      || typeof engine !== 'string' || !engine)) continue;
    const h = candidate.result?.hessian as StoredPesHessian | undefined;
    if (!Array.isArray(h?.matrixHartreePerBohr2) || h.atomIds?.length !== atoms.length || h.geometryAngstrom?.length !== atoms.length || !atoms.every((atom, i) =>
      h.atomIds?.[i] === atom.id && h.geometryAngstrom?.[i]?.length === 3 && h.geometryAngstrom[i].every((value, axis) => value === [atom.x, atom.y, atom.z][axis]))) continue;
    if (h.space?.kind === 'cartesian-active') {
      const activeDofs = h.space.activeDofs;
      if (!Array.isArray(activeDofs)) continue;
      const availableDofs = new Set(activeDofs);
      if (h.matrixHartreePerBohr2.length !== activeDofs.length ||
        !neededDofs.every(index => availableDofs.has(index))) continue;
    } else if (h.matrixHartreePerBohr2.length !== 3 * atoms.length) continue;
    // Only the initial derivative of this explicit IRC is affected. The
    // saved Hessian, modes and energy stay available in their original run.
    const anySolvNeighbors = request.solvation?.model === 'anysolv' ? anySolvCurvatureNeighbors(group, candidate) : undefined;
    if (request.solvation?.model === 'anysolv' && !anySolvNeighbors) continue;
    const xtbCurvature = net ? undefined : savedXtbCurvature(group, candidate);
    const adoptedOci = request.operation === 'ts' && provenance?.ociSource !== undefined
      && source.source?.runId === request.id;
    if (!net && (!xtbCurvature || !adoptedOci && xtbCurvature.accuracy !== current.parameters.accuracy ||
      xtbCurvature.electronicTemperatureK !== temperature ||
      (fixedCellTblite ? xtbCurvature.provider === 'libxtb' : xtbCurvature.provider !== 'libxtb'))) continue;
    return { matrixHartreePerBohr2: h.matrixHartreePerBohr2, atomIds: h.atomIds, geometryAngstrom: h.geometryAngstrom,
      ...(h.space ? { space: h.space } : {}), ...(h.cell ? { cell: h.cell } : {}),
      ...(h.frozenAtomIds ? { frozenAtomIds: h.frozenAtomIds } : {}),
      source: { runId: request.id, frameId: h.frameId ?? '', method: request.method, charge: request.charge,
        uhf: request.uhf, solvation: current.solvation ?? null,
        ...(net && isPeriodic(source.structure) && !source.structure.cell?.pbc.every(Boolean)
          ? { periodicBoundaryFlags: [true, true, true] } : {}),
        ...(adoptedOci && { ociRefined: true }),
        ...(anySolvNeighbors ? { netSolvation: anySolvNeighbors } : {}),
        ...(xtbCurvature ? { xtbCurvature } : {}),
        ...(observedDispersion && { dispersion: request.dispersion, dispersionMethod: observedDispersion.method }),
        ...(dispersionDevice === 'cpu' || dispersionDevice === 'cuda' ? { dispersionDevice } : {}),
        ...(weightSha256 && engine ? { weightSha256, engine, head } : {}) } };
  }
}

export function preparePesRequest(group: PesGroup, identity: PesRunIdentity, source: PesGeometry,
  input: { card: PesCard } | PesWorkbenchInput): PesRequest {
  if ('card' in input && input.card.kind === 'explore') throw Error('单端反应探索已停用，已有结果仍可查看和导出。');
  validateStructure(source.structure);
  const card = 'card' in input ? input.card : undefined;
  let pathProduct: Structure | undefined;
  if (card?.kind === 'path') {
    const product = card.slots.product;
    if (!product) throw Error('请选择产物结构或记录产物快照。');
    pathProduct = orderedPathStructure(source.structure, product.structure, '产物');
  }
  const electronic = pesElectronicConfirmation(group, source);
  if (!electronic) throw Error('请先确定本次输入结构的电荷和自旋多重度。');
  const electronicIssue = baseElectronicStateError(source.structure, electronic);
  if (electronicIssue) throw Error(electronicIssue);
  const operation = 'card' in input ? input.card.kind : input.operation;
  const draft = card ?? group.ts;
  const method: PesMethodDraft = group.sharedMethod ?? draft.method;
  const net = isPesNetMethod(method.method);
  const dispersion = dispersionForNewNetRun(method.method, method.dispersion);
  const periodic = isPeriodic(source.structure);
  if (isPesNetMethod(method.method) && !netMethodMatchesScope(method.method, periodic))
    throw Error('所选 NET 计算级别不支持当前体系。');
  // validateStructure checks the source cell. The NET evaluator alone selects
  // XYZ for fixed-cell calculations, preserving the original axes in requests.
  if (method.method === 'gxtb') throw Error('本工程选用 g-xTB。此势能面操作尚未支持该方法，请修改工程计算级别。');
  if (method.method === 'mcgfnff') throw Error('mcGFN-FF 已停用，请重新选择计算级别。');
  const constraints = prepareConstraints(group, source);
  const mobile=source.structure.atoms.length-constraints.frozenAtomIds.length;
  const calculationAlgorithm = operation==='hessian' ? 'numeric' : operation==='irc' ? 'sella-irc'
    : operation==='scan' ? effectivePesScanAlgorithm(draft.algorithm,periodic,source.structure,mobile)
    : draft.algorithm;
  if (!periodic && calculationAlgorithm === 'precon-exp-scan') throw Error('Exp 预条件扫描需要固定晶胞。');
  if (operation==='scan' && calculationAlgorithm==='sella-scan') throw Error('历史 Sella 扫描可查看；新扫描请选择其他优化器。');
  if (periodic && !periodicPesOperationAvailable(method.method, operation, calculationAlgorithm))
    throw Error('所选计算级别尚未开放该周期计算入口。');
  if (operation === 'irc' && method.method === 'gfnff') throw Error('请选择支持反应路径追踪的 GFN-xTB 或 NET 计算级别。');
  const gasOnly = periodic || net || method.method === 'gfn0';
  if (!gasOnly && method.solvationModel !== 'none' && (method.solvationModel !== 'alpb' || !supportsXtbAlpb(method.method, method.solvent)))
    throw Error('当前计算级别不支持所选溶剂，请改选气相或可用的ALPB溶剂。');
  const solvation = netMethodSupportsSolvation(method.method, periodic) ? appliedNetSolvation(method.netSolvation)
    : !gasOnly && method.solvationModel === 'alpb' ? { model: 'alpb' as const, solvent: method.solvent } : undefined;
  const algorithm = operation === 'scan' || operation === 'ts' ? calculationAlgorithm : draft.algorithm;
  const inputParameters = draft.parametersByAlgorithm[draft.algorithm] ?? {};
  if (inputParameters.executionProfile !== undefined && !usesPesExecutionProfile(inputParameters)) throw Error('此计算设置的执行版本暂不受支持，原草稿已保留。');
  let selected = inputParameters;
  if(algorithm==='ci-neb'&&usesPesExecutionProfile(inputParameters)){
    const preset=inputParameters.nebConvergencePreset??'loose';
    if(preset==='loose'||preset==='medium'||preset==='tight')selected=nebPresetParameters(inputParameters,preset);
  }
  if (operation === 'scan' || operation === 'ts') {
    const defaultPreset = operation === 'scan' ? 'loose' : 'medium';
    const preset = projectedForcePreset(inputParameters, card?.scanConvergencePreset ?? defaultPreset);
    selected = sellaPresetParameters(algorithm, inputParameters, preset);
    if (operation === 'scan' && algorithm !== 'sella-scan') selected.coordinateSystem = 'xyz';
    if (operation === 'ts' && isSellaTsAlgorithm(algorithm)) selected.coordinateSystem = group.ts.sellaCoordinateSystem ?? selected.coordinateSystem ?? 'xyz';
  }
  const parameters = compileParameters(algorithm, selected, operation === 'hessian' ? new Set(['maxSccIterations']) : undefined, method.method);
  parameters.policyVersion = 'v212';
  if (operation==='ts' && algorithm==='auto-ts') {
    parameters.adaptiveRelay = true;
    if (periodic) parameters.coordinateSystem = 'xyz';
  }
  if (operation === 'scan' && algorithm !== 'sella-scan' && algorithm !== 'slsqp') parameters.scanWarmStart = true;
  if (!net) parameters.accuracy = operation === 'ts' || operation === 'hessian' || operation === 'irc' ? .1 : 1;
  parameters.hessianStepBohr = group.hessianStepBohr ?? PES_DEFAULT_HESSIAN_STEP_BOHR;
  if (periodic) parameters.coordinateSystem = 'xyz';
  if (net) {
    parameters.device = method.device ?? 'gpu';
    if(algorithm==='ci-neb'&&parameters.device==='gpu'&&card?.netGpuBatchLimit!==undefined){
      if(!isNetGpuBatchLimit(card.netGpuBatchLimit))throw Error('GPU 每批最大构象数无效。');
      parameters.netGpuBatchLimit=card.netGpuBatchLimit;
    }
    delete parameters.maxSccIterations;
    delete parameters.electronicTemperatureK;
  }
  if (algorithm === 'de-gsm') {
    const preset = inputParameters.gsmConvergencePreset ?? 'loose';
    if (typeof preset !== 'string' || !Object.hasOwn(PES_CONVERGENCE_OPTIONS, preset)) throw Error('请选择有效的节点收敛标准。');
    parameters.gsmConvergencePreset = preset;
    if (preset !== 'custom') {
      const limits = GSM_CONVERGENCE_PRESETS[preset as keyof typeof GSM_CONVERGENCE_PRESETS];
      parameters.gsmMaxGradient = Number(limits.gsmMaxGradient);
      parameters.gsmRmsGradient = Number(limits.gsmRmsGradient);
    }
  }
  if (operation === 'irc') {
    const settings = group.ircParameters ?? {};
    for (const [key, field] of Object.entries(PES_IRC_NUMBER_FIELDS)) {
      const value = numberDraft(String(settings[key] ?? field.initial), key);
      if ('integer' in field ? !Number.isSafeInteger(value) || value < field.minimum : value <= field.exclusiveMinimum)
        throw Error(`IRC 参数 ${key} 无效。`);
      parameters[key] = value;
    }
    const mode = settings.mode;
    if (mode !== undefined && mode !== 'auto' && mode !== '') {
      if (!Number.isSafeInteger(Number(mode)) || Number(mode) < 1) throw Error('请选择有效的 IRC 起始模态。');
      parameters.mode = Number(mode);
    }
    const hessian = initialIrcHessian(group, source, { method: method.method, charge: electronic.charge,
      uhf: electronic.multiplicity - 1, solvation, dispersion, constraints, parameters });
    if (hessian) {
      parameters.initialHessian = hessian;
      if (hessian.source.ociRefined && hessian.source.xtbCurvature)
        parameters.accuracy = hessian.source.xtbCurvature.accuracy;
    }
  }
  const coordinates = new Map<string, PesCoordinate>();
  function includeCoordinates(definitions: readonly PesCoordinate[]) {
    for (const definition of definitions) {
      const old = coordinates.get(definition.id);
      if (old && (old.type !== definition.type || old.atomIds.some((id, index) => definition.atomIds[index] !== id)
        || old.atomIds.some((_, index) => [0, 1, 2].some(axis => (old.images?.[index]?.[axis] ?? 0) !== (definition.images?.[index]?.[axis] ?? 0)))))
        throw Error('同一内坐标身份存在冲突定义。');
      if (!old) coordinates.set(definition.id, definition);
    }
  }
  if (operation === 'scan' && card) {
    const axes = card.axes.slice(0, card.dimension).map((axis, index) => {
      const { expression, coordinates: definitions } = prepareExpression(scanAxisDefinition(card, axis), source.structure, constraints);
      const automatic = axis.lowerMode === 'automatic' || axis.lowerMode === undefined && !axis.lower;
      const start = automatic ? expression.value : numberDraft(axis.lower, `坐标${index + 1}起点`);
      const end = numberDraft(axis.upper, `坐标${index + 1}终点`);
      if (axis.rangeDriver === 'step' && numberDraft(axis.step ?? '', `坐标${index + 1}步长`) <= 0) throw Error('扫描步长须大于零。');
      const points = numberDraft(axis.points, `坐标${index + 1}点数`);
      if (!Number.isSafeInteger(points) || points < 2 || start === end) throw Error('扫描坐标需要至少两点及不同的起止值。');
      includeCoordinates(definitions);
      return { ...(expression.coordinateId ? { coordinateId: expression.coordinateId } : {}), expression: expression.wire, start, end, points, name: axis.name, unit: expression.unit };
    });
    if (!Number.isSafeInteger(axes.reduce((product, axis) => product * axis.points, 1))) throw Error('扫描总点数超出整数表示范围。');
    parameters.axes = axes;
  }
  if (card && pathProduct) {
    parameters.product = pathWireStructure(pathProduct);
    const beads = Number(parameters.beads);
    if (card.keys.length > beads - 2) throw Error('珠子数量不足以容纳已选关键构型。');
    let previous = 1;
    parameters.keyframes = card.keys.map((key, index) => {
      const geometry = card.slots[key.id];
      if (!geometry) throw Error(`请选择第${index + 1}个关键构型。`);
      const position = key.position.trim() ? numberDraft(key.position, '关键构型位置') : 'auto';
      if (position !== 'auto') {
        if (!Number.isSafeInteger(position) || position <= previous || position >= beads) throw Error('关键构型的显式珠子位置须按列表严格递增，且位于两端之间。');
        previous = position;
      }
      return { position, structure: pathWireStructure(orderedPathStructure(source.structure, geometry.structure, `关键构型${index + 1}`)) };
    });
  }
  if (operation==='ts' && ['auto-ts','tric-prfo','exp-prfo','lanczos-minmode'].includes(algorithm) && group.ts.reaction.coordinates.length) {
    const bonds=group.ts.reaction.coordinates;
    const atoms=new Set(source.structure.atoms.map(atom=>atom.id));
    if (bonds.length>3 || bonds.some(b=>b.type!=='B' || b.atomIds.length!==2 || b.atomIds[0]===b.atomIds[1] || !b.atomIds.every(id=>atoms.has(id))))
      throw Error('关键反应键引导需要 1–3 对当前结构中的原子。');
    parameters.reactionBonds=bonds.map(b=>({atomIds:[...b.atomIds]}));
  }
  if (operation === 'ts' && algorithm === 'climb') {
    const reaction = prepareExpression(group.ts.reaction, source.structure, constraints);
    parameters.expression = reaction.expression.wire;
    if (reaction.expression.coordinateId) parameters.coordinateId = reaction.expression.coordinateId;
    includeCoordinates(reaction.coordinates);
  }
  const inherited = !card ? pesSourceFfModel(group, source) : undefined;
  const ffSolvation = solvation?.model === 'alpb' ? solvation : undefined;
  const ffModel = method.method === 'gfnff' ? (pesFfModelMatches(inherited, source.structure, electronic.charge, electronic.multiplicity, ffSolvation)
    ? structuredClone(inherited) : createPesFfModel(identity.runId, source.structure, electronic.charge, electronic.multiplicity, ffSolvation)) : undefined;
  const overrides=draft.resourceOverrides;
  const field=algorithm==='ci-neb'||algorithm==='fsm'?'xtbBatchParallelism':'xtbSingleTaskThreads';
  const override=net?undefined:(field==='xtbBatchParallelism'?card?.resourceOverrides?.xtbBatchParallelism:overrides?.xtbSingleTaskThreads);
  if(!validXtbResourceOverride(override))throw Error('任务的 xTB 线程数或并行数须为正整数。');
  return { schema: PES_SCHEMA, id: identity.runId, sourceDocumentId: source.documentId, runIdentity: identity, operation, algorithm: calculationAlgorithm,
    method: method.method, structure: { ...source.structure, ...electronic }, charge: electronic.charge, uhf: electronic.multiplicity - 1,
    ...(override===undefined?{}:{resourceOverrides:{[field]:override}}),
    ...(solvation ? { solvation } : {}), ...(dispersion ? { dispersion } : {}), ...(ffModel ? { ffModel } : {}), constraints, coordinates: [...coordinates.values()], parameters };
}

function pathWireStructure(structure: Structure): Structure {
  const { id, name, format, charge, multiplicity, dimension, cell } = structure;
  return { id, name, format, charge, multiplicity, notes: [], ...(dimension ? { dimension } : {}), ...(cell ? { cell } : {}),
    atoms: structure.atoms.map(({ id, element, x, y, z }) => ({ id, element, x, y, z })) };
}
