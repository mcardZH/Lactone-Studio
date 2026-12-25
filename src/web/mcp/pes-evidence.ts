import { periodicEvidence } from '../../modeling/pes/net-boundaries';
import { pesOriginRetry } from '../../modeling/pes/result-adapter';
import { fragmentSeparation } from '../../modeling/pes/fragment-separation';
import type { Vector3 } from '../../core/types';
import type { PesFrame, PesRun } from '../../modeling/pes/contracts';
import { netDispersionEvidence } from './net-dispersion-tools';

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function scalarFields(record: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(keys.flatMap(key => {
    const value = record[key];
    return typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)
      ? [[key, value]] : [];
  }));
}

function nestedScalars(record: Record<string, unknown>, key: string, fields: readonly string[]) {
  const child = object(record[key]);
  if (!child) return {};
  const data = scalarFields(child, fields);
  return Object.keys(data).length ? { [key]: data } : {};
}

const displacementCounts = [
  'displacementEvaluations','attemptedDisplacementEvaluations','displacementCenterEvaluations',
  'attemptedDisplacementCenterEvaluations','displacementPairsCompleted','attemptedDisplacementPairs',
];

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function widthMap(value: unknown, maximum?: number) {
  const record = object(value);
  if (!record) return;
  const widths = Object.fromEntries(Object.entries(record).filter(([width, count]) =>
    /^[1-9]\d*$/.test(width) && Number.isSafeInteger(Number(width)) &&
    (maximum === undefined || Number(width) <= maximum) && nonnegativeInteger(count)));
  if (Object.keys(widths).length) return widths;
}

function deltaAlpbEvidence(value: unknown) {
  const work = object(value);
  if (!work) return;
  const provider = (key: 'gas' | 'alpb') => {
    const context = object(work[key]);
    if (!context) return {};
    const threading = nestedScalars(object(context.providerSettings) ?? {}, 'threading', ['grantThreads','blasThreads','ompThreads']);
    return { [key]: {
      ...scalarFields(context, ['engine','version','accuracy','maxSccIterations','libxtbEvaluations','attemptedLibxtbEvaluations',
        'createdElectronicNodes','activeElectronicNodes','releasedElectronicNodes','coldStarts','warmStarts']),
      ...nestedScalars(context, 'engineIdentity', ['version','apiVersion','librarySha256']),
      ...nestedScalars(context, 'lastEvaluation', ['convergenceCriterion','sccIterations']),
      ...nestedScalars(context, 'solvationEvidence', ['model','solvent','sourceField','settingsId']),
      ...(Object.keys(threading).length && { providerSettings: threading }),
    } };
  };
  const batches = object(work.batches);
  const widths = widthMap(batches?.widths);
  const batchDetails = batches && scalarFields(batches, ['concurrent']);
  const stop = object(work.correctionStop);
  return {
    ...scalarFields(work, ['completePairs','reusedPairs','diagnosticRuns']),
    ...nestedScalars(work, 'seconds', ['gas','alpb']),
    ...nestedScalars(work, 'cpuGrant', ['totalThreads','baseThreads','gasThreads','alpbThreads','schedule']),
    ...((widths || batchDetails && Object.keys(batchDetails).length) && { batches: { ...batchDetails, ...(widths && { widths }) } }),
    ...(stop && { correctionStop: {
      ...scalarFields(stop, ['requested','allWorkersClosed']),
      ...(Array.isArray(stop.interruptedLanes) && stop.interruptedLanes.every(lane => lane === 'gas' || lane === 'alpb')
        ? { interruptedLanes: stop.interruptedLanes } : {}),
    } }),
    ...provider('gas'),
    ...provider('alpb'),
  };
}

function branchEndpoint(frames: readonly PesFrame[], direction: unknown) {
  let last: PesFrame | undefined;
  for (const frame of frames) {
    if (frame.ircDirection !== direction || typeof frame.ircStep !== 'number') continue;
    if (!last || frame.ircStep > Number(last.ircStep)) last = frame;
  }
  return last && {
    frameId: last.id, seriesId: last.seriesId, step: last.ircStep,
    status: last.status, converged: last.converged, energyHartree: last.energyHartree,
  };
}

function netSolvationEvidence(value: unknown) {
  const nativeMedium = object(value);
  if (!nativeMedium) return;
  const medium = scalarFields(nativeMedium, ['method','solvent','correctionDevice','templateSolvent','epsTransform',
    'baseEnergyHartree','correctionEnergyHartree','gasEnergyHartree','alpbEnergyHartree','weightSha256','library','libraryVersion',
    'neighborMode','neighborPrecision','edgeCount','edgeCapacity','warpBackend','warpVersion','warpGraphReused','warpFallback',
    'canonicalBackend','canonicalGraphReused','solventBatchSize']);
  const descriptors = nativeMedium.descriptors;
  if (Object.keys(medium).length) return { ...medium,
    ...(Array.isArray(descriptors) && descriptors.length === 7 && descriptors.every(Number.isFinite) ? { descriptors } : {}) };
}

/** Components travel with one accepted geometry. Run-level evidence can't fill a missing row. */
export function pesFrameNetEvidence(frame: Record<string, unknown>) {
  const dispersion = netDispersionEvidence(frame.netDispersion);
  const solvation = netSolvationEvidence(frame.netSolvation);
  return {
    ...(dispersion && { netDispersion: dispersion }),
    ...(solvation && { netSolvation: solvation,
      ...scalarFields(frame, ['netSolvationEvaluationMode','netSolvationExecutionMode']) }),
  };
}

function vjpEvidence(hessian: Record<string, unknown>) {
  const vjp = object(hessian.vjp);
  if (hessian.derivativeMethod !== 'net-autograd-active' || !vjp) return;
  const widths = widthMap(vjp.widthCounts);
  const peaks = widthMap(vjp.measuredPeakBytesByWidth);
  const sources = vjp.budgetSources;
  const evidence = {
    ...scalarFields(vjp, ['activeDofCount','maximumVjpWidth','minimumHeadroomBytes','scalarCalibrationRows','oomRetries','headroomUnknown']),
    ...(widths && { widthCounts: widths }),
    ...(peaks && { measuredPeakBytesByWidth: peaks }),
    ...(Array.isArray(sources) && sources.every(source => ['cpu','cuda+dxgi','cuda-only','unavailable','unconfigured'].includes(source))
      ? { budgetSources: sources } : {}),
  };
  if (Object.keys(evidence).length) return evidence;
}

function vector3(value: unknown): value is Vector3 {
  return Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
}

export function pesHessianMode(run: PesRun, modeId: number, requestedFrameId?: string) {
  const result = run.result;
  const oci=result?.lastPathRecordId&&requestedFrameId?retainedOciVibrations(run,result.lastPathRecordId,requestedFrameId):undefined;
  const hessian = object(oci?.hessian??result?.hessian);
  const frequencies = oci?.frequencies??result?.frequencies;
  const frameId = hessian?.frameId;
  if (!result || !hessian || typeof frameId !== 'string' || !Array.isArray(frequencies))
    return { status: 'unavailable' as const, reason: 'native-hessian-modes-missing' };
  if (requestedFrameId !== undefined && requestedFrameId !== frameId)
    return { status: 'unavailable' as const, reason: 'hessian-belongs-to-another-frame', frameId };
  const summaries = frequencies.map(object);
  const matches = summaries.filter(mode => mode?.mode === modeId);
  if (matches.length !== 1 || !Number.isFinite(matches[0]?.wavenumberCm1) || typeof matches[0]?.imaginary !== 'boolean')
    return { status: 'unavailable' as const, reason: 'native-mode-missing', frameId,
      availableModes: summaries.flatMap(mode => Number.isSafeInteger(mode?.mode) ? [mode!.mode] : []) };
  const mode = matches[0]!;
  const summary = { mode: modeId, wavenumberCm1: mode.wavenumberCm1, imaginary: mode.imaginary };
  const atoms = run.request.structure.atoms, positions = hessian.geometryAngstrom, ids = hessian.atomIds;
  const frames = result.frames.filter(frame => frame.id === frameId);
  const frame = frames[0];
  if (frames.length !== 1 || !Array.isArray(ids) || ids.length !== atoms.length || ids.some((id, index) => !id || id !== atoms[index].id) ||
      !Array.isArray(positions) || positions.length !== atoms.length || frame.positions.length !== atoms.length ||
      !positions.every((row, index) => vector3(row) && row.every((value, axis) => frame.positions[index]?.[axis] === value)))
    return { status: 'unavailable' as const, reason: 'hessian-frame-or-atom-identity-mismatch', frameId, ...summary };
  const vectors = mode.displacements;
  if (!Array.isArray(vectors) || vectors.length !== atoms.length || !vectors.every(vector3))
    return { status: 'unavailable' as const, reason: 'native-displacements-missing', frameId, ...summary };
  const displacementNormL2 = vectors.reduce((total, [x,y,z]) => Math.hypot(total,x,y,z), 0);
  if (!(displacementNormL2 > 0) || !Number.isFinite(displacementNormL2))
    return { status: 'unavailable' as const, reason: 'invalid-native-displacement-norm', frameId, ...summary };
  return {
    status: 'available' as const, frameId, seriesId: frame.seriesId, ...summary,
    coordinateUnit: 'angstrom', displacementConvention: 'cartesian-direction', displacementNormL2,
    atoms: atoms.map((atom, index) => ({ atomId: atom.id, element: atom.element, positionAngstrom: positions[index], displacement: vectors[index] })),
    source: hessian.source,
  };
}

export function netRunEvidence(provenance: Record<string, unknown>) {
  const actual = scalarFields(provenance, ['method','engine','version','optimizer','coordinateSystem','pathInitializer',
    'convergencePreset','accuracy','threads','physicalEvaluations','attemptedPhysicalEvaluations',
    'assetId','head','weightSha256','device','publisher','license','weightDistribution',
    'electronicStateMode','effectiveCharge','effectiveMultiplicity']);
  if (typeof provenance.weightSha256 === 'string') {
    if (typeof provenance.source === 'string' && /^https?:\/\//i.test(provenance.source)) actual.source = provenance.source;
    const nativeRuntime = object(provenance.netRuntime) ?? {};
    const runtime = {
      ...periodicEvidence(nativeRuntime),
      ...scalarFields(nativeRuntime, ['backend','backendVersion','torchVersion','torchThreads',
        'device','precision','head','charge','multiplicity','electronicStateMode',
        'energyGradientMode','energyPredictionMode','runtimeMode','netGraphPhase',
        'neighbourCutoffAngstrom','maxNeighbours','stressRequested','stressComputed','coordinateConvention','gradientMode',
        'netModelBatchRows','netNeighborMode','gpuMemoryLimited',
        'petEvaluationMode','petEnergyAccumulation','petFallback','petNeighborEdges','petGraphBucketWidth','petGraphReused',
        'netSolvationEvaluationMode','netSolvationExecutionMode','netSolvationSeconds','netSolvationOverlapWallSeconds']),
      ...nestedScalars(nativeRuntime, 'netSolvationEvaluationCounts', ['eager','cuda-graph','batch-eager','batch-warp-eager']),
      ...nestedScalars(nativeRuntime, 'netDispersionTiming',
        ['route','modelSeconds','dispersionSeconds','dispersionSubmitSeconds','dispersionOverlapWallSeconds','batchSize']),
      ...nestedScalars(nativeRuntime, 'netDispersionPrimeCounts', ['hits','fallbacks']),
    };
    const calls = scalarFields(object(provenance.netCalls) ?? {}, ['e','eg','hessian']);
    const nativeTransport = object(provenance.netTransport) ?? {};
    const widths = widthMap(nativeTransport.gradientBatchWidths, 32);
    const transport = {
      ...scalarFields(nativeTransport, ['roundTripSeconds','brokerSeconds','connections','protocol']),
      ...(widths && { gradientBatchWidths: widths }),
      ...nestedScalars(nativeTransport, 'lastGradientBatch',
        ['size','mode','seconds','freeBytesBefore','peakBytes','guardedHeadroomBytesBefore','memoryLimited']),
    };
    const workload = object(provenance.netGradientWorkload);
    const gradientWork = workload && scalarFields(workload, ['upperBound','plannedRowsHint','dispatched','source']);
    if (Object.keys(runtime).length) actual.netRuntime = runtime;
    if (Object.keys(calls).length) actual.netCalls = calls;
    if (Object.keys(transport).length) actual.netTransport = transport;
    if (gradientWork && Object.keys(gradientWork).length) actual.netGradientWorkload = gradientWork;
    const dispersion = netDispersionEvidence(provenance.netDispersion ?? nativeRuntime.netDispersion);
    if (dispersion) actual.netDispersion = dispersion;
    const medium = netSolvationEvidence(object(provenance.netSolvation) ?? nativeRuntime.netSolvation);
    if (medium) actual.netSolvation = medium;
    const delta = deltaAlpbEvidence(provenance.deltaAlpbWork);
    if (delta && Object.keys(delta).length) actual.deltaAlpbWork = delta;
  }
  return actual;
}

export function netMdEvidence(aseEvidence: unknown) {
  const calculator = object(object(aseEvidence)?.calculatorEvidence);
  const identity = object(calculator?.identity);
  if (calculator?.engine === 'net' && typeof identity?.weightSha256 === 'string') return netRunEvidence(identity);
}

function pesProvenanceEvidence(provenance: Record<string, unknown>, result?: PesRun['result']) {
  const actual = netRunEvidence(provenance);
  const separation = fragmentSeparation(provenance.fragmentSeparation);
  const finalId = result?.frames.at(-1)?.id ?? object(result?.finalObservation)?.id;
  const bondOrders = object(provenance.finalBondOrders);
  if (bondOrders && typeof bondOrders.frameId === 'string' && bondOrders.sourceField === 'wbo') {
    actual.finalBondOrders = {
      ...scalarFields(bondOrders, ['frameId','definition','sourceField','providerSourceField','threshold','version']),
      ...(Array.isArray(bondOrders.entries) ? { entryCount: bondOrders.entries.length } : {}),
    };
  }
  const electronic = object(provenance.lastEvaluation);
  if (electronic) {
    const observed = scalarFields(electronic, ['provider','coldStart','convergenceCriterion','seconds']);
    const iterations = electronic.sccIterations;
    if (nonnegativeInteger(iterations))
      observed.sccIterations = iterations;
    if (Object.keys(observed).length) actual.lastEvaluation = observed;
  }
  return {
    ...actual,
    ...(separation && (!result || finalId === separation.frameId) && {fragmentSeparation: separation}),
    ...scalarFields(provenance, displacementCounts),
    ...nestedScalars(provenance, 'hessianParallelism', ['lanes','actualLanes','threadsPerLane','transport','evaluationCountsComplete','transportHealthy']),
  };
}

export function pesOptimizationEvidence(diagnostics: unknown) {
  const provenance = object(object(diagnostics)?.provenance);
  if (!provenance) return;
  const actual = pesProvenanceEvidence(provenance);
  if (Object.keys(actual).length) return actual;
}

function hessianSpaceEvidence(value: unknown, atomCount?: number) {
  const space = object(value);
  if (space?.kind === 'cartesian-full') return { kind: space.kind };
  const axes = space?.activeDofs;
  if (space?.kind === 'cartesian-active' && Array.isArray(axes) &&
    axes.every(axis => Number.isSafeInteger(axis) && axis >= 0 && (atomCount === undefined || axis < 3 * atomCount)) &&
    new Set(axes).size === axes.length) return { kind: space.kind, activeDofs: axes };
}

/** Read terminal scientific evidence from the same run which owns the frames.
 * Keep dense Hessian matrices and mode displacements in their native readers. */
export function pesRunScientificEvidence(run: PesRun) {
  const result = run.result;
  if (!result) return {};
  const hessian = object(result.hessian), irc = object(result.irc);
  const retry = pesOriginRetry(run);
  const actual = { ...pesProvenanceEvidence(result.provenance ?? {}, result), ...(retry && {originRetry:retry}) };
  const neb=run.request.algorithm==='ci-neb'?nebResultEvidence(result.provenance):undefined;
  const vjp = hessian && vjpEvidence(hessian);
  const hessianEvidence = hessian && {
    runId: run.request.runIdentity.runId, frameId: hessian.frameId,
    derivativeMethod: hessian.derivativeMethod, derivativeEvaluations: hessian.derivativeEvaluations,
    nativeHessianCalls: hessian.nativeHessianCalls, netHessianCalls: hessian.netHessianCalls, displacementBohr: hessian.displacementBohr,
    maximumRawAntisymmetryHartreePerBohr2: hessian.maximumRawAntisymmetryHartreePerBohr2,
    frozenAtomIds: hessian.frozenAtomIds, projectedDegreesOfFreedom: hessian.projectedDegreesOfFreedom,
    vibrationalDegreesOfFreedom: hessian.vibrationalDegreesOfFreedom, imaginaryCount: hessian.imaginaryCount,
    source: hessian.source, space: hessianSpaceEvidence(hessian.space, run.request.structure?.atoms?.length),
    ...scalarFields(hessian, ['displacementExecution','displacementSeedPolicy','displacementSeedFallback',...displacementCounts]),
    ...(vjp && { vjp }),
    ...(typeof hessian.frameId==='string' && Array.isArray(result.frequencies) &&
      result.frequencies.some(value=>Array.isArray(object(value)?.displacements)) ? {
      readMode: {tool:'es_pes_mode_read',arguments:{runId:run.request.runIdentity.runId,frameId:hessian.frameId},requiredArgument:'mode'},
    } : {}),
    modes: Array.isArray(result.frequencies) ? result.frequencies.flatMap(value => {
      const mode = object(value);
      return mode ? [{ mode: mode.mode, wavenumberCm1: mode.wavenumberCm1, imaginary: mode.imaginary }] : [];
    }) : [],
  };
  const ircEvidence = irc && {
    kind: irc.kind, mode: irc.mode, imaginaryCount: irc.imaginaryCount,
    originFrameId: result.frames.find(frame => frame.ircDirection === 'origin')?.id,
    branches: Array.isArray(irc.branches) ? irc.branches.flatMap(value => {
      const branch = object(value);
      return branch ? [{
        direction: branch.direction, status: branch.status, attemptedSteps: branch.attemptedSteps,
        acceptedSteps: branch.acceptedSteps, error: branch.error,
        endpoint: branchEndpoint(result.frames, branch.direction),
      }] : [];
    }) : [],
  };
  return {
    ...(Object.keys(actual).length && { actual }),
    ...(run.request.operation === 'ts' && { stationaryPoint: result.stationaryPoint, converged: result.converged, verificationMode:result.provenance.verificationMode, lowestModes:result.provenance.lowestModes }),
    ...(hessianEvidence && { hessian: hessianEvidence }),
    ...(ircEvidence && { irc: ircEvidence }),
    ...(neb && { neb:{ ...neb, recordId:result.lastPathRecordId,
      ...(result.lastPathRecordId&&result.ociVibrations?.length?{vibrations:result.ociVibrations.flatMap(entry=>{
        const retained=retainedOciVibrations(run,result.lastPathRecordId!,entry.frameId);
        return retained?[{bead:entry.bead,frameId:entry.frameId,
          readMode:{tool:'es_pes_mode_read',arguments:{runId:run.request.id,frameId:entry.frameId},requiredArgument:'mode'}}]:[];
      })}:{}) } }),
  };
}
import {nebResultEvidence,retainedOciVibrations} from '../../modeling/pes/neb-result';
