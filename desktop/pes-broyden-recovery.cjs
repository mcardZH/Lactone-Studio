'use strict';

const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { checkDirectory } = require('./portable-storage.cjs');
const { assert } = require('./security.cjs');
const { validateEvent } = require('./pes-security.cjs');

// libgfortran can flush stderr before the two stdout diagnostics.
const broydenStop = /(?:Error in Broyden linear equation solve!\s+Error code\s+\d+\s+ERROR STOP\b|\bERROR STOP\s+Error in Broyden linear equation solve!\s+Error code\s+\d+\b)/i;

// The Fortran library may terminate the interpreter before it can emit a
// terminal packet. Only inspect the bounded tail of the owned worker log.
async function isBroydenStop(session, code, signal, fs) {
  if (session.terminal || session.userStop || session.failure || session.workerReleased
    || signal || code !== 1 || session.evaluationBackend !== 'libxtb' || !session.launch?.libxtbRoot
    || session.reader?.incomplete() || session.terminalOnlyFrames.size) return false;
  if (broydenStop.test(session.stderr)) return true;
  const { directory, identity } = session.workspace;
  await checkDirectory(directory, identity, fs);
  const file = path.join(directory, 'stderr.log');
  const info = await fs.lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) return false;
  const handle = await fs.open(file, 'r');
  try {
    const opened = await handle.stat();
    if (opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size) return false;
    const tail = Buffer.alloc(Math.min(8192, info.size));
    const { bytesRead } = await handle.read(tail, 0, tail.length, info.size - tail.length);
    return bytesRead === tail.length && broydenStop.test(tail.toString('utf8'));
  } finally {
    await handle.close();
  }
}

function canRestartTs(request) {
  return request.operation === 'ts' && !request.parameters.adaptiveRelay
    && ['tric-prfo', 'lanczos-minmode'].includes(request.algorithm)
    && !request.structure.cell && ['gfn1', 'gfn2'].includes(request.method);
}

function restartPlan(request, frames) {
  const prefix = Array.from(frames.values());
  const anchor = prefix.at(-1);
  if (anchor?.status !== 'accepted' || anchor.seriesId !== 'ts'
    || !anchor.convergence?.constraintsSatisfied || !Number.isFinite(anchor.energyHartree)) return;
  // Re-evaluating the accepted point with a fresh electronic state consumes
  // one slot. Do not overwrite its original energy or reuse its frame ID.
  const offset = anchor.step + 1;
  const remaining = (request.parameters.maxSteps ?? 500) - offset;
  if (!Number.isSafeInteger(remaining) || remaining < 1) return;
  const atoms = request.structure.atoms.map((atom, i) => {
    const [x, y, z] = anchor.positions[i];
    return { ...atom, x, y, z };
  });
  const resumed = { ...request, structure: { ...request.structure, atoms },
    parameters: { ...request.parameters, maxSteps: remaining } };
  const record = { reason: 'libxtb-broyden-error-stop', seedFrameId: anchor.id,
    seedStep: anchor.step, remainingSteps: remaining, coldElectronicRestart: true,
    evaluationCountScope: 'restarted-worker' };
  const local = new Map();
  let seq = 0, physicalStarted = false;
  const mapped = frame => {
    const origin = frame.seriesId === 'ts-origin' && request.method === 'gfn2'
      && request.algorithm === 'lanczos-minmode' && request.parameters.fullFrequencyVerification !== false
      && !request.constraints.frozenAtomIds.length && !request.constraints.coordinates.length
      && !request.constraints.centroids?.length;
    assert((frame.seriesId === 'ts' || origin) && frame.step <= remaining, 'Invalid restart TS frame');
    const step = offset + frame.step;
    return { ...frame, step, id: `${request.runIdentity.runId}:${frame.seriesId}:${step}` };
  };
  function accept(packet) {
    const value = validateEvent(packet, resumed, seq++, local);
    if (value.event === 'evaluation-started') {
      assert(!physicalStarted && value.backend === 'libxtb', 'Unexpected restart evaluator');
      physicalStarted = true;
      return;
    }
    if (value.event === 'frame' || value.event === 'terminal-frame') {
      assert(!local.has(value.frame.id) && value.frame.step === local.size, 'Repeated or missing restart TS frame');
      if (value.frame.seriesId === 'ts-origin' && !record.originSeries) {
        assert(local.size && isDeepStrictEqual(value.frame.positions, reference.origin),
          'Independent TS must start at the submitted input');
        record.originSeries = 'ts-origin';
        record.originStartStep = value.frame.step + offset;
      }
      assert(!record.originSeries || value.frame.seriesId === record.originSeries, 'Interleaved TS attempts');
      local.set(value.frame.id, value.frame);
      return { ...value, frame: mapped(value.frame) };
    }
    if (value.event === 'progress') return value;
    assert(value.event === 'terminal', 'Unexpected restart TS event');
    if (!value.result) return value;
    const result = value.result;
    const ids = new Map();
    const tail = result.frames.map((frame, index) => {
      assert(frame.step === index, 'Restart TS frame order changed');
      assert(!local.has(frame.id) || isDeepStrictEqual(frame, local.get(frame.id)), 'Changed restart TS frame');
      const next = mapped(frame);
      ids.set(frame.id, next.id);
      return next;
    });
    assert([...local.keys()].every(id => ids.has(id)), 'Restart TS omitted a live frame');
    const frames = [...prefix, ...tail];
    const split = frames.findIndex(frame => frame.seriesId === 'ts-origin');
    if (split >= 0) {
      assert(record.originStartStep === frames[split].step && frames.slice(split).every(f => f.seriesId === 'ts-origin'),
        'Origin retry must be a distinct terminal series');
      const retry = result.provenance.originRetry;
      const first = record.originStartStep - offset;
      assert(retry?.reason === 'PES_XTB_SCC' && retry.separateSeries === record.originSeries
        && retry.retainedSteps === first - 1 && retry.remainingSteps === remaining - first,
        'Invalid TS origin retry budget');
      if (result.status === 'completed' || result.hessian) {
        assert(result.hessian?.frameId === result.frames.at(-1)?.id
          && result.frames.at(-1)?.converged === true, 'Independent TS Hessian must belong to its final frame');
      }
    }
    const series = [{ id: 'ts', label: 'TS', frameIds: frames.filter(f => f.seriesId === 'ts').map(f => f.id) }];
    if (split >= 0) series.push({ id: 'ts-origin', label: 'TS 原始输入重求', frameIds: frames.slice(split).map(f => f.id) });
    return { ...value, result: { ...result, frames, series,
      ...(result.hessian ? { hessian: { ...result.hessian, frameId: ids.get(result.hessian.frameId) } } : {}) } };
  }
  const reference = { origin: request.structure.atoms.map(({ x, y, z }) => [x, y, z]),
    energyHartree: anchor.energyHartree };
  for (const field of ['maxForceHartreePerBohr', 'rmsForceHartreePerBohr']) {
    if (Number.isFinite(anchor.convergence[field])) reference[field] = anchor.convergence[field];
  }
  return { request: resumed, accept, record, reference };
}

module.exports = { canRestartTs, isBroydenStop, restartPlan };
