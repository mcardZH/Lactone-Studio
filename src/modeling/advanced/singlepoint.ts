import type { AdvancedTaskSpec, AdvancedXtbOptions } from './contracts';
import type { AdvancedFrameRef, AdvancedFrameSource } from './frame-source';
import { isPeriodic } from '../../core/periodic';
import { isPesNetMethod, type PesBridge, type PesEvent, type PesMethodDraft, type PesNetMethod, type PesRequestBase } from '../pes/contracts';
import { netMethodMatchesScope } from '../pes/net-model-settings';
import { dispersionForNewNetRun, matchesNetDispersionDevice, type NetDispersionSettings } from '../pes/dispersion';
import { appliedNetSolvation, matchesNetSolvationEvidence, netMethodSupportsSolvation, type NetSolvation } from '../pes/net-solvation';
import type { ComputeResourceEvidence } from '../resource-preferences';

/** Retain a selected NET method so an unavailable or mismatched run can be explained. */
export function resolveSinglepointMethod(level: Pick<PesMethodDraft,'method'> | undefined, periodic: boolean,
  draftMethod?: string): 'gfn2' | 'gxtb' | PesNetMethod {
  const method = level?.method;
  if (method && isPesNetMethod(method)) return method;
  if (periodic || method === 'gfn2') return 'gfn2';
  return method === 'gxtb' || draftMethod === 'gxtb' ? 'gxtb' : 'gfn2';
}

export interface AdvancedNetSinglepointOptions {
  method: PesNetMethod;
  device: 'cpu' | 'gpu';
  dispersion?: NetDispersionSettings;
  netSolvation?: NetSolvation;
}
export type AdvancedSinglepointOptions =
  | { backend: 'xtb'; options: AdvancedXtbOptions }
  | { backend: 'net'; options: AdvancedNetSinglepointOptions };
export interface NetSinglepointRequest extends PesRequestBase {
  operation: 'singlepoint';
  algorithm: 'energy';
  method: PesNetMethod;
  dispersion?: NetDispersionSettings;
}
export interface NetSinglepointBridge extends Pick<PesBridge, 'onPesEvent' | 'stopPes'> {
  startNetSinglepoint(request: NetSinglepointRequest): Promise<void>;
}
export interface NetSinglepointEvidence {
  energyHartree: number;
  energyUnit: 'hartree';
  requested: AdvancedNetSinglepointOptions;
  effective: Record<string, unknown>;
  resourceGrant?: ComputeResourceEvidence;
}

interface SinglepointController {
  createTask(spec: AdvancedTaskSpec): string;
  start(taskId: string): string;
}

export function startAdvancedSinglepoint(controller: SinglepointController, source: AdvancedFrameSource,
  selection: AdvancedSinglepointOptions, originFrame?: AdvancedFrameRef) {
  let applied = selection;
  if (selection.backend === 'net') {
    const { method, device, dispersion, netSolvation } = selection.options;
    const settings = dispersionForNewNetRun(method, dispersion);
    const periodic = isPeriodic(source.structure);
    if (!netMethodMatchesScope(method, periodic)) throw Error('所选 NET 单点方法不支持当前体系。');
    const medium = netMethodSupportsSolvation(method, periodic) ? appliedNetSolvation(netSolvation) : undefined;
    applied = { backend: 'net', options: { method, device, ...(settings ? { dispersion: settings } : {}),
      ...(medium ? { netSolvation: medium } : {}) } };
  }
  const taskId = controller.createTask({ kind: 'singlepoint', source, ...applied, ...(originFrame ? { originFrame } : {}) });
  return { taskId, runId: controller.start(taskId) };
}

export function startNetSinglepointSession(bridge: NetSinglepointBridge, request: NetSinglepointRequest) {
  const identity = request.runIdentity;
  let unsubscribe: (() => void) | undefined, resourceGrant: ComputeResourceEvidence | undefined;
  let lastSeq = -1, stop: Promise<void> | undefined;
  const terminal = new Promise<{event: Extract<PesEvent, {event:'terminal'}>; resourceGrant?: ComputeResourceEvidence}>((resolve, reject) => {
    unsubscribe = bridge.onPesEvent(event => {
      if (event.runIdentity.runId !== identity.runId || event.runIdentity.taskId !== identity.taskId ||
          event.runIdentity.groupId !== identity.groupId || event.schema !== request.schema ||
          !Number.isSafeInteger(event.seq) || event.seq <= lastSeq) return;
      lastSeq = event.seq;
      if (event.event === 'started') resourceGrant = event.resourceGrant;
      if (event.event === 'terminal' && event.workerSettled === true) resolve({ event, resourceGrant });
    });
    void bridge.startNetSinglepoint(request).catch(reject);
  }).finally(() => unsubscribe?.());
  return { terminal, stop: () => stop ??= bridge.stopPes(identity).catch(error => { stop = undefined; throw error; }) };
}

export function readNetSinglepointEvidence(request: NetSinglepointRequest, options: AdvancedNetSinglepointOptions,
  event: Extract<PesEvent, {event:'terminal'}>, resourceGrant?: ComputeResourceEvidence): NetSinglepointEvidence {
  const data = event.result, provenance = data?.provenance;
  const frame = data?.frames[0], energy = frame?.energyHartree;
  const calls = provenance?.netCalls as {e?: number; eg?: number; hessian?: number} | undefined;
  const sameGeometry = frame?.positions.length === request.structure.atoms.length && frame.positions.every((xyz, i) => {
    const {x, y, z} = request.structure.atoms[i];
    return xyz[0] === x && xyz[1] === y && xyz[2] === z;
  });
  if (event.status !== 'completed' || data?.status !== 'completed' || data.frames.length !== 1
    || frame?.phase !== 'singlepoint' || !sameGeometry || typeof energy !== 'number' || !Number.isFinite(energy)
    || provenance?.method !== request.method || provenance?.device !== options.device
    || provenance.energyUnit !== 'hartree' || provenance.charge !== request.charge || provenance.uhf !== request.uhf
    || provenance.sourceDocumentId !== request.sourceDocumentId || provenance.algorithm !== 'energy'
    || calls?.e !== 1 || calls.eg !== 0 || calls.hessian !== 0
    || typeof provenance.weightSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(provenance.weightSha256)) {
    throw new Error(event.error?.detail ?? event.error?.message ?? 'NET 单点能量、来源或原生求值回执不匹配。');
  }
  const runtime = provenance.netRuntime as Record<string, unknown> | undefined;
  const dispersion = (provenance.netDispersion ?? runtime?.netDispersion) as Record<string, unknown> | undefined;
  const medium = provenance.netSolvation as Record<string, unknown> | undefined;
  const coefficient = medium?.correctionEnergyHartree;
  if (request.solvation) {
    if (!medium || !matchesNetSolvationEvidence(request.solvation, medium, options.device)
      || typeof coefficient !== 'number' || !Number.isFinite(coefficient)
      || typeof medium.baseEnergyHartree !== 'number' || !Number.isFinite(medium.baseEnergyHartree)
      || Math.abs(medium.baseEnergyHartree + coefficient - energy) > 1e-10
      || request.solvation.model === 'delta-alpb' && (
        typeof medium.gasEnergyHartree !== 'number' || !Number.isFinite(medium.gasEnergyHartree)
        || typeof medium.alpbEnergyHartree !== 'number' || !Number.isFinite(medium.alpbEnergyHartree)
        || Math.abs(medium.alpbEnergyHartree - medium.gasEnergyHartree - coefficient) > 1e-10)) {
      throw Error('NET 单点缺少与本次请求一致的隐式溶剂能量分项。');
    }
  } else if (medium) throw Error('NET 单点返回了未提交的隐式溶剂。');
  const baseEnergy = typeof coefficient === 'number' ? energy - coefficient : energy;
  if (request.dispersion) {
    const model = dispersion?.modelEnergyHartree, d3 = dispersion?.dispersionEnergyHartree;
    if (dispersion?.method !== (request.dispersion.method ?? 'pbe-d3-bj') || dispersion.pairCutoffAngstrom !== request.dispersion.pairCutoffAngstrom
      || dispersion.coordinationCutoffAngstrom !== request.dispersion.coordinationCutoffAngstrom
      || !matchesNetDispersionDevice(request.dispersion, options.device, dispersion.device)
      || typeof model !== 'number' || !Number.isFinite(model) || typeof d3 !== 'number' || !Number.isFinite(d3)
      || Math.abs(model + d3 - baseEnergy) > 16 * Number.EPSILON * Math.max(1, Math.abs(model), Math.abs(baseEnergy))) {
      throw new Error('NET 单点缺少与提交配方相符的外加 D3 能量分项。');
    }
  } else if (dispersion !== undefined) throw new Error('NET 单点返回了未提交的外加 D3 修正。');
  return { energyHartree: energy, energyUnit: 'hartree', requested: structuredClone(options),
    effective: structuredClone(provenance), ...(resourceGrant ? { resourceGrant: structuredClone(resourceGrant) } : {}) };
}
