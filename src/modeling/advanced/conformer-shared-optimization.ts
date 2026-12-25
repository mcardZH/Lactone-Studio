import { deepJsonEqual } from '../../core/deep-equal';
import {FOUR_KEYS,OPT_CONVERGENCE_PRESETS} from '../pes/convergence';
import { matchesNetDispersionDevice, observedNetDispersion, sameNetDispersion, type NetDispersionSettings } from '../pes/dispersion';
import { appliedNetSolvation, matchesNetSolvationEvidence, netMethodSupportsSolvation, type NetSolvation } from '../pes/net-solvation';
import type { Structure, Vector3 } from '../../core/types';
import { XTB_METHOD_LABELS, type XtbRequest } from '../xtb/contracts';
import { isPesNetMethod, PES_CALC_PROFILE, PES_SCHEMA, type PesFfModel, type PesNetMethod, type PesFrame, type PesGeometryLimits, type PesRequest, type PesResult } from '../pes/contracts';
import { createPesFfModel } from '../pes/ff-model';
import {isNetGpuBatchLimit,validXtbResourceOverride,type ComputeResourceEvidence,type NetGpuBatchLimit,type XtbResourceOverrides} from '../resource-preferences';
import { builderCoordinateValue } from '../../core/builder-geometry';
import { isPeriodic, validatePeriodicEndpointImages } from '../../core/periodic';
import { netMethodMatchesScope } from '../pes/net-model-settings';
import { periodicPesOperationAvailable } from '../pes/periodic-capabilities';
import { supportsXtbOperation } from '../../core/xtb-capabilities';
import type { AdvancedOptimizationMethod, ConformerOptimizerSettings } from './contracts';
import {defaultGeometryOptimizer,defaultGeometrySteps,mobileAtomCount} from '../pes/optimizer-routing';
import netCatalog from '../../../desktop/net-catalog.json';

export type ConformerOptimizationRequest = Omit<XtbRequest, 'method'> & {
  method: XtbRequest['method'] | PesNetMethod;
  device?: 'cpu' | 'gpu';
  dispersion?: NetDispersionSettings;
  netSolvation?: NetSolvation;
  /** Older saved batches retain their original comparison identity. */
  netRecipeVersion?: 1;
  netGpuBatchLimit?: NetGpuBatchLimit;
  resourceOverrides?: XtbResourceOverrides;
  ffModel?: PesFfModel;
};

type BatchOptRequest = PesRequest & { operation: 'opt' };
const limitKeys = ['energyDifferenceHartree', 'gradientNormHartreePerBohr'] as const;
const historicalLimitKeys = FOUR_KEYS;
const limitValues = (values?: PesGeometryLimits) => values as Record<string, number> | undefined;
const same = (left: unknown, right: unknown) => deepJsonEqual(left, right);
const equalityTolerance = 1e-7;
const energyMatches = (left: number, right: number) => Number.isFinite(left) && Number.isFinite(right)
  && Math.abs(left - right) <= 1e-10 + 16 * Number.EPSILON * Math.max(Math.abs(left), Math.abs(right));

export const DEFAULT_CONFORMER_CONVERGENCE = 'medium' as const;
export const LEGACY_CONFORMER_CONVERGENCE = 'loose' as const;

export function defaultConformerOptimizer(_method:string,periodic:boolean,_preset?:ConformerOptimizerSettings['convergencePreset'],structure?:Structure, frozenAtomIds?:readonly string[]):ConformerOptimizerSettings['algorithm'] {
  return defaultGeometryOptimizer(periodic,structure,mobileAtomCount(structure,frozenAtomIds));
}

export function usesNativeConformerOptimizer(method:AdvancedOptimizationMethod):boolean{
  return method.backend==='xtb'&&method.optimizer?.algorithm==='native-rf';
}

export function conformerNativeOptimizationPreset(settings:ConformerOptimizerSettings):NonNullable<XtbRequest['nativeOptimizationPreset']>{
  if(settings.algorithm!=='native-rf'||!validConformerOptimizer(settings,true))throw Error('原生 RF 需要受支持的收敛档。');
  if(settings.convergencePreset==='tight'||settings.convergencePreset==='loose')return settings.convergencePreset;
  return 'normal';
}

/** Validate the grant against the requested memory budget, when one was captured. */
function assertConformerBatchGrant(grant: ComputeResourceEvidence | undefined, singleThreaded: boolean, memoryBudgetBytes?: number): void {
  if (!grant && memoryBudgetBytes === undefined) return;
  const positive = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0;
  if (!grant || !positive(grant.threads) || (singleThreaded && grant.threads !== 1) || !positive(grant.memoryBudgetBytes)
    || !/^[a-f0-9]{64}$/.test(grant.version) || typeof grant.source !== 'string' || !grant.source.trim()
    || grant.memoryEnforced !== false || !positive(grant.configured?.threads) || !positive(grant.configured?.memoryBudgetBytes)
    || !positive(grant.requested?.threads) || !positive(grant.requested?.memoryBudgetBytes)
    || (memoryBudgetBytes !== undefined && (grant.requested.threads !== 1 || grant.requested.memoryBudgetBytes !== memoryBudgetBytes))
    || grant.threads > grant.configured.threads
    || (grant.configured.threads !== grant.threads && !(typeof grant.threadLimitReason === 'string' && grant.threadLimitReason.trim()))
    || !Number.isSafeInteger(grant.reservedBytes) || grant.reservedBytes < 0
    || grant.memoryBudgetBytes + grant.reservedBytes !== grant.configured.memoryBudgetBytes)
    throw new Error('构象优化缺少匹配的受管全局资源回执。');
}

export interface ConformerSharedOptimizationEvidence {
  frameId: string;
  steps: number;
  converged: boolean;
  maxFrozenDisplacementAngstrom?: number;
  provenance: PesResult['provenance'];
}

export function matchesCurrentConformerNetModel(method: PesNetMethod, multiplicity: number,
  provenance: PesResult['provenance'] | undefined): boolean {
  const entry = netCatalog.methods[method];
  if (!entry) return false;
  const assetId = method === 'aimnet2-auto' && multiplicity > 1 ? 'aimnet2-nse' : entry.assetId;
  const model = entry.scope === 'molecule' ? assetId : method;
  return provenance?.engine === model && provenance.weightSha256 === netCatalog.assets[assetId as keyof typeof netCatalog.assets].sha256
    && (provenance.head ?? null) === ('head' in entry ? entry.head : null);
}

export function normalizeConformerOptimizationMethod(method: AdvancedOptimizationMethod,
  fallback?: ConformerOptimizerSettings, periodic=false, structure?:Structure, frozenAtomIds?:readonly string[]): AdvancedOptimizationMethod {
  if (method.backend === 'forcefield') return method;
  fallback??={algorithm:defaultConformerOptimizer(method.options.method,periodic,method.optimizer?.convergencePreset,structure,frozenAtomIds),convergencePreset:DEFAULT_CONFORMER_CONVERGENCE};
  const optimizer = method.optimizer?.convergencePreset !== undefined ? method.optimizer
    : { ...fallback, ...method.optimizer, convergencePreset: fallback.convergencePreset };
  if (method.backend === 'net') return { ...method, optimizer };
  const { optimizationStepPolicy: _legacyPolicy, ...options } = method.options;
  return {
    ...method,
    options: { ...options, maxSteps: options.maxSteps ?? defaultGeometrySteps(structure?.atoms.length ?? 0) },
    optimizer,
  };
}

export function validConformerOptimizer(settings: ConformerOptimizerSettings, historical = false, restoring = historical): boolean {
  if(!restoring && (settings.algorithm==='native-rf'||settings.algorithm==='sella-ric'||settings.algorithm==='sella-xyz'))return false;
  if(settings.algorithm==='native-rf')
    return ['loose','medium','tight'].includes(settings.convergencePreset)&&settings.convergenceLimits===undefined;
  const limits = limitValues(settings.convergenceLimits);
  return ['lbfgs', 'precon-exp', 'fire2', 'sella-xyz', 'sella-ric', 'tric','tric-rfo','sqnm','bfgs'].includes(settings.algorithm)
    && ['loose', 'medium', 'tight', 'custom'].includes(settings.convergencePreset)
    && (settings.convergencePreset !== 'custom' || (restoring && limitKeys.every(key=>Number.isFinite(limits?.[key]) && limits![key]>0))
      || (!!limits && !limitKeys.some(key=>key in limits) && FOUR_KEYS.every(key=>limits[key]===undefined || Number.isFinite(limits[key]) && limits[key]>0)));
}

/** The persisted candidate carries the ordinary source, electronics and constraints;
 * only the trusted desktop host chooses the actual executable and resource grant. */
export function conformerOptimizerAvailable(method: string, periodic: boolean, algorithm: ConformerOptimizerSettings['algorithm'], historical=false): boolean {
  if(algorithm==='sella-ric'||algorithm==='sella-xyz')return historical && (!periodic || algorithm==='sella-xyz' && !['gfn0','gfnff'].includes(method) && periodicPesOperationAvailable(method,'opt'));
  if(algorithm==='native-rf')return historical&&!periodic&&supportsXtbOperation(method,'optimize');
  if (isPesNetMethod(method) && !netMethodMatchesScope(method, periodic)) return false;
  return periodic ? periodicPesOperationAvailable(method, 'opt', algorithm) : algorithm !== 'precon-exp';
}

export function conformerCoordinateImages(structure: Structure, row: Pick<ConformerOptimizationRequest['constraints'][number], 'atomIds' | 'images'>): Vector3[] | undefined {
  return row.images ?? (isPeriodic(structure) ? row.atomIds.map(() => [0, 0, 0]) : undefined);
}

export function conformerPesRequest(input: ConformerOptimizationRequest, settings: ConformerOptimizerSettings, sessionId: string, historical = false, restoring = historical): BatchOptRequest {
  const periodic = isPeriodic(input.structure), net = isPesNetMethod(input.method);
  if(settings.algorithm==='sella-ric' && input.structure.atoms.length>500 && !restoring)throw Error('Sella-RIC 最多支持 500 个原子。');
  if(settings.algorithm==='bfgs' && 3*(input.structure.atoms.length-new Set(input.frozenAtomIds).size)>1500)throw Error('Full BFGS 最多支持 1500 个可动笛卡尔分量。');
  if (settings.algorithm==='native-rf' || !validConformerOptimizer(settings, historical, restoring) || !conformerOptimizerAvailable(input.method, periodic, settings.algorithm, restoring)
    || (net ? input.device !== 'cpu' && input.device !== 'gpu' : input.device !== undefined)
    || input.netGpuBatchLimit!==undefined&&(!net||input.device!=='gpu'||!isNetGpuBatchLimit(input.netGpuBatchLimit))
    || input.resourceOverrides!==undefined&&(net||!validXtbResourceOverride(input.resourceOverrides.xtbBatchParallelism))
    || (periodic || net) && input.solvation || input.netSolvation && !netMethodSupportsSolvation(input.method, periodic)
    || input.calculation !== 'optimize' || !input.maxSteps
    || input.solvation && input.solvation.model !== 'alpb' || input.constraints.length && !input.internalConstraintsConfirmed)
    throw Error('构象共用优化的方法、步数、ALPB 或 B/A/D 确认无效。');
  const multiplicity = input.structure.multiplicity ?? (input.uhf ?? 0) + 1;
  const xtbSolvation = input.solvation ? { model: 'alpb' as const, solvent: input.solvation.solvent } : undefined;
  const solvation = net ? appliedNetSolvation(input.netSolvation) : xtbSolvation;
  const constraints = input.constraints.map((row, index) => {
    const images = conformerCoordinateImages(input.structure, row);
    validatePeriodicEndpointImages(input.structure, row.atomIds, images);
    return { id: `freeze-${index}`, type: row.type, atomIds: row.atomIds, value: row.value!, ...(images ? { images } : {}) };
  });
  return {
    schema: PES_SCHEMA, id: sessionId, runIdentity: { groupId: sessionId, taskId: sessionId, runId: sessionId },
    operation: 'opt', method: input.method, algorithm: settings.algorithm,
    sourceDocumentId: input.stamp.documentId, structure: input.structure, charge: input.charge, uhf: multiplicity - 1,
    ...(input.dispersion ? { dispersion: input.dispersion } : {}),
    ...(solvation ? { solvation } : {}), ...(input.method === 'gfnff'
      ? { ffModel: input.ffModel ?? createPesFfModel(sessionId, input.structure, input.charge, multiplicity, xtbSolvation) } : {}),
    constraints: { frozenAtomIds: input.frozenAtomIds, coordinates: constraints },
    ...(input.resourceOverrides?.xtbBatchParallelism===undefined?{}:{resourceOverrides:{xtbBatchParallelism:input.resourceOverrides.xtbBatchParallelism}}),
    coordinates: [], threads: 1, ...(input.memoryBudgetBytes === undefined ? {} : { memoryBudgetBytes: input.memoryBudgetBytes }),
    parameters: { calcProfile: PES_CALC_PROFILE, policyVersion: 'v212', maxSteps: input.maxSteps,
      maxStepAngstrom: .1, maxSccIterations: input.maxSccIterations ?? 250, convergencePreset: settings.convergencePreset,
      ...(settings.convergencePreset === 'custom' ? settings.convergenceLimits : {}), ...(net ? { device: input.device } : {}),
      ...(input.netGpuBatchLimit===undefined?{}:{netGpuBatchLimit:input.netGpuBatchLimit}) },
  };
}

/** Compact terminal-only receipt. The same authority validates the host's
 * native handoff and the renderer's recovery from the canonical batch store. */
export function acceptConformerPesResult(input: ConformerOptimizationRequest, settings: ConformerOptimizerSettings, sessionId: string,
  frame: PesFrame, provenance: PesResult['provenance'], converged: boolean, grant: ComputeResourceEvidence, restoring = false) {
  const optimizerLimits = (provenance?.optimizer as Record<string, unknown> | undefined)?.limits as PesGeometryLimits | undefined;
  const limits = limitValues(optimizerLimits);
  const modern = provenance?.convergenceCriterion === 'four-criteria-tangent-cartesian';
  const historical = !modern && restoring && !limitKeys.every(key => Number.isFinite(limits?.[key]));
  const activeKeys = modern || historical ? historicalLimitKeys : limitKeys;
  const request = conformerPesRequest(input, settings, sessionId, historical, restoring);
  const custom = limitValues(settings.convergenceLimits);
  const optimizer = provenance?.optimizer as Record<string, unknown> | undefined;
  const metrics = provenance?.convergence as (PesGeometryLimits & {constraintsSatisfied?: boolean; constraintResiduals?: Record<string, number>}) | undefined;
  const values = limitValues(metrics);
  const energyDifference = values?.stationaryEnergyVerificationHartree ?? values?.energyDifferenceHartree;
  const missingInitialDifference = !historical && !converged && frame.step === 0
    && optimizer?.terminationReason === 'no-feasible-step' && energyDifference === undefined;
  const metric = (key: string) => key === 'energyDifferenceHartree' ? energyDifference : values?.[key];
  const modernLimits = settings.convergencePreset==='custom'
    ? {...OPT_CONVERGENCE_PRESETS.medium,...settings.convergenceLimits} : OPT_CONVERGENCE_PRESETS[settings.convergencePreset];
  const energyResolution=values?.energyResolutionHartree ?? 0;
  const expectedChannel=provenance?.convergenceChannel;
  const meetsFour=FOUR_KEYS.every(key=>(metric(key)??Infinity)<=(limits?.[key]??-Infinity));
  const halfForce=FOUR_KEYS.slice(0,2).every(key=>(metric(key)??Infinity)<=.5*(limits?.[key]??-Infinity));
  const lowNoise=halfForce && frame.step>=1 && (values?.energyDifferenceHartree??Infinity)<=Math.max(5e-6,2*energyResolution);
  const verifiedStart=frame.step>0 || (metrics as Record<string,unknown>)?.stationaryVerificationSameGeometry===true
    && Number.isFinite(values?.stationaryEnergyVerificationHartree);
  // Reconstruct the numerical channel independently. Measured frozen drift is retained
  // below as candidate-local evidence, and prevents acceptance by the batch owner.
  const verifiedModern=verifiedStart && (meetsFour || lowNoise);
  const residuals = metrics?.constraintResiduals;
  const solvent = provenance?.solvationEvidence as Record<string, unknown> | null | undefined;
  const version = provenance?.version;
  const net = isPesNetMethod(input.method), periodic = isPeriodic(input.structure);
  const recipeTracked = net && input.netRecipeVersion === 1;
  const dispersion = observedNetDispersion(provenance?.netDispersion);
  const medium = provenance?.netSolvation;
  if (recipeTracked) {
    const mediumEnergies = medium as {baseEnergyHartree:number;correctionEnergyHartree:number;
      gasEnergyHartree?:number;alpbEnergyHartree?:number}|undefined;
    const dispersionEnergies = provenance?.netDispersion as {modelEnergyHartree:number;dispersionEnergyHartree:number;device?:string}|undefined;
    if (!sameNetDispersion(dispersion, input.dispersion) || !matchesNetSolvationEvidence(input.netSolvation, medium, input.device)
      || (mediumEnergies || dispersionEnergies) && provenance?.netEnergyFrameId !== frame.id
      || mediumEnergies && (!energyMatches(mediumEnergies.baseEnergyHartree + mediumEnergies.correctionEnergyHartree, frame.energyHartree!)
        || input.netSolvation?.model === 'delta-alpb'
          && !energyMatches(mediumEnergies.alpbEnergyHartree! - mediumEnergies.gasEnergyHartree!, mediumEnergies.correctionEnergyHartree))
      || dispersionEnergies && (!input.dispersion || !input.device ||
        !matchesNetDispersionDevice(input.dispersion, input.device, dispersionEnergies.device)
        || !energyMatches(dispersionEnergies.modelEnergyHartree + dispersionEnergies.dispersionEnergyHartree,
          mediumEnergies?.baseEnergyHartree ?? frame.energyHartree!)))
      throw Error('构象优化的 NET 色散、溶剂或终态能量分项与接受帧不符。');
  }
  const actualNetMethod = input.method === 'aimnet2-auto' ? (request.uhf > 0 ? 'aimnet2-nse' : 'aimnet2')
    : input.method === 'aimnet2-wb97m-d3' ? 'aimnet2' : input.method;
  const runtime = net ? { engine: provenance?.engine, version, weightSha256: provenance?.weightSha256,
    head: provenance?.head, assetId: provenance?.assetId, device: provenance?.device,
    runtime: provenance?.netRuntime && (provenance.netRuntime as Record<string, unknown>).backend } : provenance?.engineIdentity;
  const ffRuntime = provenance?.ffModelRuntime as Record<string, unknown> | undefined;
  const mayUseCpuCorrection = input.netSolvation?.model === 'delta-alpb' ||
    Boolean(input.dispersion && input.dispersion.enabled !== false);
  assertConformerBatchGrant(grant, !net || input.device === 'gpu' && !mayUseCpuCorrection, input.memoryBudgetBytes);
  const coordinateSystem = ['tric','tric-rfo'].includes(settings.algorithm) ? 'tric' : settings.algorithm === 'sella-ric' ? 'ric' : 'xyz';
  if ((!restoring && !modern) || !grant || provenance?.sourceDocumentId !== request.sourceDocumentId || provenance.method !== request.method
    || provenance.algorithm !== request.algorithm || provenance.charge !== request.charge || provenance.uhf !== request.uhf
    || provenance.coordinateUnit !== 'angstrom' || provenance.energyUnit !== 'hartree' || provenance.threads !== grant.threads
    || provenance.memoryBudgetBytes !== grant.memoryBudgetBytes || !runtime || typeof version !== 'string' || !version
    || net && (provenance.engine !== actualNetMethod || provenance.device !== input.device
      || typeof provenance.weightSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(provenance.weightSha256))
    || periodic && !same(optimizer?.fixedCellAngstrom, input.structure.cell!.vectors)
    || periodic && request.ffModel && (!ffRuntime || ffRuntime.modelId !== request.ffModel.modelId || !ffRuntime.parameterIdentity
      || typeof ffRuntime.referenceSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(ffRuntime.referenceSha256))
    || request.ffModel && !same(provenance.ffModel,request.ffModel)
    || (net ? !!solvent
      : request.solvation ? solvent?.model !== request.solvation.model || solvent?.solvent !== request.solvation.solvent : !!solvent)
    || optimizer?.name !== request.algorithm || optimizer?.coordinateSystem !== coordinateSystem
    || optimizer?.maximumSteps !== input.maxSteps || optimizer?.maxStepAngstrom !== request.parameters.maxStepAngstrom
    || !Number.isSafeInteger(frame.step) || frame.step < 0 || frame.step > input.maxSteps!
    || frame.id !== `${sessionId}:opt:${frame.step}` || frame.phase !== 'opt' || frame.seriesId !== 'opt'
    || provenance.acceptedSteps !== frame.step || !Number.isFinite(frame.energyHartree)
    || frame.converged !== converged || frame.status !== (converged ? 'converged' : 'accepted')
    || (converged ? optimizer.terminationReason !== 'converged' : !['step-limit', 'no-feasible-step'].includes(String(optimizer.terminationReason)))
    || typeof metrics?.constraintsSatisfied !== 'boolean' || !residuals || Object.keys(residuals).length !== request.constraints.coordinates.length
    || !request.constraints.coordinates.every(row => Number.isFinite(residuals[row.id]) && Math.abs(residuals[row.id]) <= equalityTolerance)
    || !activeKeys.every(key => (Number.isFinite(metric(key)) || key === 'energyDifferenceHartree' && missingInitialDifference)
      && Number.isFinite(limits?.[key]) && limits![key] > 0
      && (settings.convergencePreset !== 'custom' || limits![key] === (custom?.[key] ?? (modern ? OPT_CONVERGENCE_PRESETS.medium[key as keyof typeof OPT_CONVERGENCE_PRESETS.medium] : undefined))))
    || (modern && !FOUR_KEYS.every(key=>limits?.[key]===modernLimits[key]))
    || (modern && !converged && expectedChannel!==undefined)
    || (modern && converged && (expectedChannel!==((metrics as Record<string,unknown>)?.convergenceChannel)
        || expectedChannel!==(meetsFour?'four-criteria':'mlip-half-force-bypass')))
    || converged !== (modern ? verifiedModern : activeKeys.every(key => (metric(key) ?? Infinity) <= limits![key])))
    throw Error('构象共用优化终态、算法、冻结残差、收敛或资源回执不符。');
  if (!Array.isArray(frame.positions) || frame.positions.length !== input.structure.atoms.length)
    throw Error('构象优化终态的原子数不符。');
  const structure = structuredClone(input.structure), fixed = new Set(input.frozenAtomIds);
  let maxFrozenDisplacementAngstrom = 0;
  structure.atoms = input.structure.atoms.map((atom, index) => {
    const point = frame.positions[index];
    if (!Array.isArray(point) || point.length !== 3 || !point.every(value => Number.isFinite(value) && Math.abs(value) <= 1e6))
      throw Error('构象优化终态坐标无效。');
    const [x, y, z] = point;
    if (fixed.has(atom.id!)) {
      maxFrozenDisplacementAngstrom = Math.max(maxFrozenDisplacementAngstrom, Math.hypot(x - atom.x, y - atom.y, z - atom.z));
    }
    return { ...atom, x, y, z };
  });
  structure.preparation = undefined;
  structure.molfile = undefined;
  if (!metrics.constraintsSatisfied && maxFrozenDisplacementAngstrom === 0)
    throw Error('构象共用优化的精确约束回执不符。');
  if (periodic || maxFrozenDisplacementAngstrom > 0) for (const row of request.constraints.coordinates) {
    const difference = builderCoordinateValue(structure, row.type, row.atomIds, row.images) - row.value;
    const residual = row.type === 'D' ? ((difference + 180) % 360 + 360) % 360 - 180 : difference;
    if (modern ? Math.abs(residual) >= equalityTolerance : Math.abs(residual) > equalityTolerance) throw Error('构象优化实际坐标的 B/A/D 冻结残差超出求解精度。');
  }
  const evidence: ConformerSharedOptimizationEvidence = { frameId: frame.id, steps: frame.step, converged, provenance,
    ...(maxFrozenDisplacementAngstrom > 0 ? { maxFrozenDisplacementAngstrom } : {}) };
  return { structure, evidence, identity: {
    method: `${isPesNetMethod(input.method) ? input.method : XTB_METHOD_LABELS[input.method]}:${version}`,
    solvent: request.solvation ? `${request.solvation.model}:${request.solvation.solvent}` : 'none',
    energyKind: input.method === 'gfnff' ? 'forcefield-potential' as const : 'electronic' as const,
    charge: request.charge, multiplicity: request.uhf + 1,
    settingsKey: JSON.stringify({ constraints: input.constraints, frozenAtomIds: input.frozenAtomIds,
      runtime, ...(recipeTracked ? { dispersion: dispersion ?? null, netSolvation: input.netSolvation ?? null } : {}),
      ...(periodic ? { fixedCell: { vectors: input.structure.cell!.vectors, pbc: input.structure.cell!.pbc,
        origin: input.structure.cell!.origin ?? [0, 0, 0] },
        ...(request.ffModel ? { ffReferenceSha256: ffRuntime?.referenceSha256, parameterIdentity: ffRuntime?.parameterIdentity } : {}) } : {}),
      optimizer: settings, maxSteps: input.maxSteps, maxSccIterations: request.parameters.maxSccIterations }),
  } };
}

export function restoreConformerPesFrame(structure: Structure, energyHartree: number, evidence: ConformerSharedOptimizationEvidence): PesFrame {
  return { id: evidence.frameId, step: evidence.steps, converged: evidence.converged,
    phase: 'opt', seriesId: 'opt', status: evidence.converged ? 'converged' : 'accepted',
    energyHartree, positions: structure.atoms.map(atom => [atom.x, atom.y, atom.z]) };
}
