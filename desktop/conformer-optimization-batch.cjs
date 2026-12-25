'use strict';
const { isDeepStrictEqual } = require('node:util');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { assert, plain } = require('./security.cjs');
const { createConformerBatchStore } = require('./conformer-batch-store.cjs');
const { captureScope, createRecoveryAccess } = require('./conformer-recovery-store.cjs');
const token = value => typeof value === 'string' && /^[A-Za-z0-9_:-]{1,200}$/.test(value);
const failure = error => ({ code: token(error?.code) ? error.code : 'CONFORMER_BATCH_FAILED', message: String(error?.message ?? error).slice(0, 8192) });
const recordHash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Scheduling only: all scientific validation stays in the trusted existing
 * engine adapters. launch.promise observes actual native close; release runs
 * only after the canonical terminal record and manifest have been committed. */
function createConformerOptimizationBatch({ root, store = createConformerBatchStore({ root }), launchCandidate, resolveCapacity,
  assertCurrent = () => {}, sendToOwner = () => {}, resolveResources, captureRuntime, onRunStart, now = Date.now, limits = {} }) {
  assert(typeof launchCandidate === 'function' && typeof resolveCapacity === 'function', 'Trusted batch launch and resource adapters required');
  const policy = { maxUploadBytes: 8 * 1024 ** 2, readPageTargetBytes: 8 * 1024 ** 2, maxUploadCount: 32, maxReadCount: 64, ...limits };
  const batches = new Map(), closedOwners = new Set(), closingOwners = new Set(), producerEpoch = randomUUID(); let disposed = false, disposing = false;
  function owned(owner, id) { assert(!disposed && !closedOwners.has(owner), 'Conformer batch owner closed'); const batch = batches.get(id); assert(batch && batch.owner === owner, 'Conformer batch is not owned'); return batch; }
  function counts(b) { const c = { succeeded: 0, discarded: 0, pending: 0, running: 0 }; for (const status of b.states) c[status]++; return c; }
  function snapshot(b) {
    const c = counts(b), elapsedMs = b.elapsedMs + (b.startedAt === undefined ? 0 : Math.max(0, now() - b.startedAt));
    const processed = c.succeeded + c.discarded - (b.baseline ?? 0), remaining = c.pending + c.running;
    return { schema: 1, batchId: b.id, identity: structuredClone(b.request.identity), seq: b.seq, phase: b.phase, total: b.request.total, ...c,
      elapsedMs, etaMs: processed > 0 && b.startedAt !== undefined ? Math.max(0, now() - b.startedAt) / processed * remaining : null,
      ...(b.actualGpuBatchWidth === undefined ? {} : { actualGpuBatchWidth: b.actualGpuBatchWidth }),
      ...(['completed', 'stopped', 'error'].includes(b.phase) && b.request.resources ? { requestedResources: structuredClone(b.request.resources) } : {}),
      ...(b.diagnosticWarning ? { diagnosticWarning: { ...b.diagnosticWarning } } : {}),
      ...(b.error ? { error: { ...b.error } } : {}) };
  }
  function emit(b) { b.seq++; const value = snapshot(b); try { sendToOwner(b.owner, value); } catch { /* Owner shutdown calls closeOwner; event delivery cannot corrupt a commit. */ } return value; }
  function manifest(b) { return { schema: 1, id: b.id, owner: b.owner, request: b.request, received: b.received, sealed: b.sealed,
    states: b.states, commits: b.commits, uncommitted: [...b.uncommitted],
    ...(b.inputHashesDigest ? { inputHashesDigest: b.inputHashesDigest } : { inputHashes: b.inputHashes }),
    producerEpoch, createdAt: b.createdAt, updatedAt: new Date().toISOString(), ...(b.scope ? { scope: b.scope } : {}),
    ...(b.recoverySource ? { recoverySource: b.recoverySource } : {}),
    phase: b.phase, seq: b.seq, elapsedMs: b.elapsedMs, error: b.error,
    diagnosticWarning: b.diagnosticWarning, runResources: b.runResources, actualGpuBatchWidth: b.actualGpuBatchWidth }; }
  const runtimeRequest = b => ({ ...structuredClone(b.request), requestedResources: structuredClone(b.request.resources), resources: structuredClone(b.runResources) });
  const save = b => store.write(b.id, 'manifest.json', manifest(b));
  // Serialize metadata publications while candidate work remains concurrent.
  function transaction(b, operation) { const task = b.io.then(operation); b.io = task.catch(() => {}); return task; }
  async function begin(owner, request, rawScope) {
    assert(!disposed && !disposing && Number.isSafeInteger(owner) && owner >= 0 && !closedOwners.has(owner) && !closingOwners.has(owner) && plain(request), 'Invalid batch owner/request');
    const identity = request.identity;
    assert(plain(identity) && ['taskId', 'runId', 'stageId'].every(key => token(identity[key])) && Number.isSafeInteger(identity.revision) && identity.revision >= 0, 'Invalid batch identity');
    assert(Number.isSafeInteger(request.total) && request.total > 0 && ['xtb', 'net'].includes(request.method?.backend), 'Invalid batch input/method');
    assert(request.total <= 0xffffffff, 'Candidate count exceeds the batch index representation');
    assert(Buffer.byteLength(JSON.stringify(request)) <= policy.maxUploadBytes, 'Batch metadata exceeds bound');
    assertCurrent(owner, request);
    const id = `cb-${randomBytes(16).toString('hex')}`, b = { id, owner, request: structuredClone(request), received: 0, sealed: false, states: Array(request.total).fill('pending'), commits: {}, inputHashes: {}, uncommitted: new Set(), phase: 'registering', seq: 0, elapsedMs: 0, active: new Map(), ids: new Set(), io: Promise.resolve(), createdAt: new Date().toISOString(), scope: captureScope(rawScope) };
    await store.create(id, manifest(b));
    if(disposed || disposing || closedOwners.has(owner) || closingOwners.has(owner)) { await store.destroy(id); throw Error('Conformer batch owner closed during registration'); }
    batches.set(id, b); return { batchId: id };
  }
  async function upload(owner, id, { offset, inputs }) {
    const b = owned(owner, id);
    return transaction(b, async () => {
      assert(b.phase === 'registering' && offset === b.received && Array.isArray(inputs) && inputs.length > 0 && inputs.length <= policy.maxUploadCount && offset + inputs.length <= b.request.total, 'Invalid contiguous batch upload');
      const ids = new Set();
      for (const input of inputs) { assert(plain(input) && token(input.candidateId) && !ids.has(input.candidateId) && !b.ids.has(input.candidateId) && plain(input.source) && Array.isArray(input.source.structure?.atoms) && input.source.structure.atoms.length > 0, 'Invalid or duplicate batch candidate'); ids.add(input.candidateId); }
      assertCurrent(owner, b.request);
      let packetBytes = 1; // Each record's newline accounts for one comma or the opening bracket.
      const encoded = inputs.map(input => {
        const bytes = Buffer.from(JSON.stringify(input) + '\n');
        packetBytes += bytes.length;
        assert(inputs.length === 1 || packetBytes <= policy.maxUploadBytes, 'Batch upload must send a large candidate by itself');
        return bytes;
      });
      // The packet owns disjoint atomic files. Wait for every writer before
      // acknowledging or allowing a retry of this range.
      let firstWriteFailure;
      const hashes = await Promise.all(inputs.map(async (input, index) => {
        try { return await store.write(id, `input-${offset + index}.json`, input, encoded[index]) ?? recordHash(input); }
        catch (error) { firstWriteFailure ??= { error }; return undefined; }
      }));
      if (firstWriteFailure) throw firstWriteFailure.error;
      for (let index = 0; index < hashes.length; index++) b.inputHashes[offset + index] = hashes[index];
      if (offset === 0) {
        const original = inputs[0].originalInput ?? inputs[0].source;
        b.recoverySource = original.ref ?? original.stamp;
      }
      b.received += inputs.length;
      try { await save(b); }
      catch (error) {
        b.received -= inputs.length;
        if (offset === 0) b.recoverySource = undefined;
        for (let index = 0; index < hashes.length; index++) delete b.inputHashes[offset + index];
        throw error;
      }
      for (const value of ids) b.ids.add(value);
      return { received: b.received };
    });
  }
  async function seal(owner, id) {
    const b = owned(owner, id);
    return transaction(b, async () => {
      assert(b.phase === 'registering' && b.received === b.request.total, 'Batch inputs incomplete');
      // Publish immutable registration digests once. Each subsequent atomic
      // checkpoint still proves input identity without rewriting every digest.
      b.inputHashesDigest = await store.write(id, 'input-hashes.json', b.inputHashes) ?? recordHash(b.inputHashes);
      b.sealed = true; b.phase = 'ready';
      try { await save(b); }
      catch (error) { b.inputHashesDigest = undefined; b.sealed = false; b.phase = 'registering'; throw error; }
      return emit(b);
    });
  }
  function halt(b, error) {
    b.error ??= failure(error);
    if (b.phase === 'running') { b.phase = 'stopping'; b.runtimeAbort?.abort(); emit(b); }
    for (const record of b.active.values()) void Promise.resolve().then(() => record.job?.stop()).catch(error => { b.error ??= failure(error); });
  }
  function observeNetBatch(b, index, record, value) {
    if (b.active.get(index) !== record || !['running', 'stopping'].includes(b.phase) ||
      b.request.method.backend !== 'net' || b.request.method.options.device !== 'gpu') return;
    const { size, batchSequence } = value;
    const limit = b.request.method.options.netGpuBatchLimit;
    if (!Number.isSafeInteger(size) || size < 1 || size > (Number.isInteger(limit) ? limit : 32)) return;
    if (batchSequence !== undefined && (!Number.isSafeInteger(batchSequence) || batchSequence < 1)) return;
    if (b.netBatchSequence !== undefined && (batchSequence === undefined || batchSequence <= b.netBatchSequence)) return;
    if (batchSequence !== undefined) b.netBatchSequence = batchSequence;
    if (size === b.actualGpuBatchWidth) return;
    b.actualGpuBatchWidth = size;
    emit(b);
  }
  function checkpointCandidateLaunch(b, record) {
    return transaction(b, async () => {
      if (record.launchRecorded || b.phase !== 'running') return;
      const covered = [...b.active].filter(([index, candidate]) => b.states[index] === 'running' && !candidate.launchRecorded);
      await save(b);
      for (const [, candidate] of covered) candidate.launchRecorded = true;
    });
  }
  async function candidate(b, index, record) {
    let job, committed = false, releaseStarted = false;
    try {
      const input = await readRegisteredInput(b.id, index, b.inputHashes[index]);
      if (b.phase !== 'running') { b.states[index] = 'pending'; return; }
      assertCurrent(b.owner, b.request);
      await checkpointCandidateLaunch(b, record);
      if (b.phase !== 'running') { b.states[index] = 'pending'; return; }
      job = record.job = launchCandidate(b.owner, { batchId: b.id, ...runtimeRequest(b), capturedRuntime:b.capturedRuntime, input, index,
        onNetBatch: value => observeNetBatch(b, index, record, value) });
      assert(job && job.promise && typeof job.stop === 'function', 'Invalid native batch adapter');
      if (b.phase !== 'running') void Promise.resolve(job.stop()).catch(error => halt(b, error));
      const outcome = await job.promise;
      assert(outcome && ['succeeded', 'discarded', 'pending'].includes(outcome.status), 'Invalid native candidate outcome');
      const diagnosticWarning = outcome.diagnosticWarning && { ...outcome.diagnosticWarning, index, candidateId: input.candidateId };
      b.diagnosticWarning ??= diagnosticWarning;
      if (outcome.status === 'pending' && b.phase === 'running')
        throw Object.assign(Error(outcome.reason?.message ?? 'Native candidate did not start'), { code: outcome.reason?.code, nativeStarted: false });
      if (outcome.status === 'succeeded' || outcome.result)
        assert(outcome.result && Number.isFinite(outcome.result.energyHartree) && Array.isArray(outcome.result.structure?.atoms), 'Native candidate has no accepted canonical result');
      await transaction(b, async () => {
        const result = { index, candidateId: input.candidateId, status: outcome.status,
          ...(outcome.result ? { result: outcome.result } : {}), ...(outcome.reason ? { reason: outcome.reason } : {}),
          ...(diagnosticWarning ? { diagnosticWarning } : {}) };
        const digest = recordHash(result);
        await store.write(b.id, `result-${index}.json`, result);
        b.states[index] = outcome.status; b.commits[index] = digest;
        try { await save(b); }
        catch (error) { b.states[index] = 'running'; delete b.commits[index]; throw error; }
        committed = true; emit(b);
      });
      releaseStarted = true; await job.release?.({ committed: true, ...(outcome.preserveDiagnostics ? { preserveDiagnostics: true } : {}) });
    } catch (error) {
      // Protocol, persistence and start errors are batch errors, never silent D.
      if (!committed && !job) b.states[index] = 'pending';
      if (!committed && job) {
        b.states[index] = 'pending';
        // A registered adapter is not evidence of spawn. A possible native
        // result without a committed manifest must remain available for recovery.
        if (error.nativeStarted !== false) b.uncommitted.add(index);
      }
      if (error?.diagnosticWarning) b.diagnosticWarning ??= { ...error.diagnosticWarning, index };
      halt(b, error);
      // Keep an uncommitted engine result/its owned files available to recover.
      if(job && !releaseStarted) { releaseStarted = true; await Promise.resolve().then(() => job.release?.({ committed: false, error: failure(error) })).catch(releaseError => { b.error ??= failure(releaseError); }); }
    } finally {
      b.active.delete(index);
    }
  }
  async function run(b) {
    let releaseStage;
    try {
      // Renderer resources are provenance/request hints only. A trusted host
      // snapshot is captured once for this start and passed to every child.
      if(captureRuntime){b.runtimeAbort=new AbortController();b.capturedRuntime = await captureRuntime(b.owner, structuredClone(b.request),{signal:b.runtimeAbort.signal});}
      const firstPending = b.states.indexOf('pending');
      const netInput = b.request.method.backend === 'net' && firstPending >= 0
        ? await readRegisteredInput(b.id, firstPending, b.inputHashes[firstPending]) : undefined;
      b.runResources = await resolveResources?.(b.owner, structuredClone(b.request), netInput?.source.structure);
      if (b.phase !== 'running') return;
      if(b.runResources) { assert(Number.isSafeInteger(b.runResources.threads) && b.runResources.threads > 0 && Number.isSafeInteger(b.runResources.memoryBudgetBytes) && b.runResources.memoryBudgetBytes > 0, 'Invalid trusted batch resources'); b.runResources = structuredClone(b.runResources); }
      releaseStage = await onRunStart?.(b.owner, runtimeRequest(b));
      assert(releaseStage === undefined || typeof releaseStage === 'function', 'Invalid batch lifecycle release');
      if (b.phase !== 'running') return;
      const capacity = await resolveCapacity(b.owner, runtimeRequest(b));
      assert(Number.isSafeInteger(capacity) && capacity > 0 && capacity <= 1024, 'Invalid native batch capacity');
      while (b.phase === 'running' || b.active.size) {
        while (b.phase === 'running' && b.active.size < capacity) {
          const index = b.states.indexOf('pending'); if (index < 0) break;
          b.states[index] = 'running'; const record = {}; b.active.set(index, record);
          record.task = candidate(b, index, record); emit(b);
        }
        if (!b.active.size) break;
        await Promise.race([...b.active.values()].map(record => record.task));
      }
    } catch (error) { if(!b.runtimeAbort?.signal.aborted)halt(b, error); }
    finally {
      // Promise.race/one failed release cannot announce a terminal while its
      // sibling candidates still own native closes or queued canonical writes.
      const settled = await Promise.allSettled([...b.active.values()].map(record => record.task));
      for (const result of settled) if (result.status === 'rejected') b.error ??= failure(result.reason);
      await b.io;
      try { await releaseStage?.(); } catch(error) { b.error ??= failure(error); }
      b.elapsedMs += Math.max(0, now() - b.startedAt); b.startedAt = undefined;
      b.phase = b.error ? 'error' : b.states.includes('pending') ? 'stopped' : 'completed';
      await transaction(b, () => save(b)).catch(error => { b.error ??= failure(error); b.phase = 'error'; }); emit(b);
    }
  }
  async function start(owner, id) {
    const b = owned(owner, id);
    return transaction(b, async () => {
      assert(!disposing && !closingOwners.has(owner) && batches.get(id) === b && b.sealed && b.received === b.request.total
        && ['ready', 'stopped', 'error'].includes(b.phase) && !b.runTask && !b.uncommitted.size && !b.states.includes('running'), 'Batch not ready to start; recover the uncommitted terminal first'); assertCurrent(owner, b.request);
      const previous = b.phase, previousError = b.error, previousWidth = b.actualGpuBatchWidth;
      b.error = undefined; b.baseline = b.states.filter(status => status === 'succeeded' || status === 'discarded').length;
      b.actualGpuBatchWidth = undefined; b.netBatchSequence = undefined;
      b.phase = 'running'; b.startedAt = now();
      try { await save(b); } catch (error) { b.phase = previous; b.error = previousError; b.actualGpuBatchWidth = previousWidth; b.startedAt = undefined; throw error; }
      b.runTask = run(b).finally(() => { b.runTask = undefined; }); return emit(b);
    });
  }
  async function stop(owner, id) {
    const b = owned(owner, id);
    const active = await transaction(b, async () => {
      if (['registering', 'ready'].includes(b.phase)) {
        const previous = b.phase; b.phase = 'stopped';
        try { await save(b); } catch (error) { b.phase = previous; throw error; }
        emit(b);
      }
      if (b.phase === 'running') { b.phase = 'stopping'; b.runtimeAbort?.abort(); emit(b); }
      return { task: b.runTask, jobs: [...b.active.values()] };
    });
    if (active.task) {
      await Promise.all(active.jobs.map(record => Promise.resolve().then(() => record.job?.stop()).catch(error => { b.error ??= failure(error); })));
      await active.task;
    }
    return snapshot(b);
  }
  async function read(owner, id, { offset, limit }) {
    const b = owned(owner, id); await b.io;
    if (['completed', 'stopped', 'error'].includes(b.phase) && b.runTask) await b.runTask;
    assert(!b.runTask && ['completed', 'stopped', 'error'].includes(b.phase) && Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(limit) && limit > 0 && limit <= policy.maxReadCount, 'Invalid terminal batch page');
    const entries = []; let bytes = 0;
    for (let index = offset; index < Math.min(offset + limit, b.received); index++) {
      if (entries.length && bytes >= policy.readPageTargetBytes) break;
      try {
        assert(!b.uncommitted.has(index) && b.states[index] !== 'running',
          'CONFORMER_BATCH_UNCOMMITTED: ' + (b.error?.message ?? 'Native result was not durably committed'));
        const input = await readRegisteredInput(id, index, b.inputHashes[index]);
        const terminal = b.states[index] === 'pending' ? { index, candidateId: input.candidateId, status: 'pending' } : await store.read(id, `result-${index}.json`);
        assert(terminal.index === index && terminal.candidateId === input.candidateId && terminal.status === b.states[index], 'Canonical result identity/state mismatch');
        if (b.states[index] !== 'pending' && b.commits[index])
          assert(recordHash(terminal) === b.commits[index], 'Canonical result does not match its committed digest');
        const entry = { ...input, index, status: terminal.status, result: terminal.result, reason: terminal.reason,
          diagnosticWarning: terminal.diagnosticWarning };
        const size = Buffer.byteLength(JSON.stringify(entry)) + (entries.length ? 1 : 2);
        if (entries.length && bytes + size > policy.readPageTargetBytes) break;
        entries.push(entry); bytes += size;
      } catch (error) {
        if (entries.length) break; // Publish the readable prefix before reporting the affected record.
        throw Error(`CONFORMER_BATCH_RECORD[${index}]: ${failure(error).message}`);
      }
    }
    return { entries, total: b.request.total };
  }
  async function restore(owner, id) {
    if (batches.has(id)) return snapshot(owned(owner, id));
    assert(!disposed && !closedOwners.has(owner), 'Batch owner closed'); const value = await store.read(id, 'manifest.json');
    assert(value.schema === 1 && value.id === id && value.owner === owner && value.producerEpoch === producerEpoch && value.states.length === value.request.total
      && Number.isSafeInteger(value.received) && value.received >= 0 && value.received <= value.request.total
      && value.states.every((status, index) => ['pending', 'running', 'succeeded', 'discarded'].includes(status) && (index < value.received || status === 'pending')), 'Batch recovery ownership/manifest mismatch');
    const commits = value.commits ?? {}, uncommitted = value.uncommitted ?? [];
    assert(plain(commits) && Object.entries(commits).every(([index, digest]) => /^\d+$/.test(index) && Number(index) < value.received && /^[a-f0-9]{64}$/.test(digest))
      && Array.isArray(uncommitted) && uncommitted.every(index => Number.isSafeInteger(index) && index >= 0 && index < value.received && value.states[index] === 'pending'), 'Invalid batch commit manifest');
    const b = { ...value, commits, inputHashes: await registeredInputHashes(id, value) ?? {}, uncommitted: new Set(uncommitted), sealed: value.sealed ?? (value.phase !== 'registering'), active: new Map(), ids: new Set(), io: Promise.resolve() };
    assertCurrent(owner, b.request);
    // A durably closed batch is readable as stored. Leave every original
    // record intact and validate each requested entry at the read boundary.
    if (['completed', 'stopped', 'error'].includes(b.phase) && !b.states.includes('running')) {
      batches.set(id, b); return snapshot(b);
    }
    // A child from an earlier host is never resumed or inferred converged.
    b.states = [...value.states];
    for (let index = 0; index < value.received; index++) {
      let input, terminal;
      try {
        input = await readRegisteredInput(id, index, b.inputHashes[index]);
        assert(token(input.candidateId) && !b.ids.has(input.candidateId), 'Recovery candidate identity mismatch');
        b.ids.add(input.candidateId);
        if (value.states[index] !== 'running' && value.states[index] !== 'pending') continue;
        try { terminal = await store.read(id, `result-${index}.json`); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (terminal) assert(terminal.index === index && terminal.candidateId === input.candidateId
          && ['pending', 'succeeded', 'discarded'].includes(terminal.status), 'Recovery terminal identity mismatch');
      } catch (error) {
        if (value.states[index] !== 'running' && value.states[index] !== 'pending') continue;
        b.states[index] = 'pending'; b.uncommitted.add(index); b.error ??= failure(error);
        continue;
      }
      if (terminal && terminal.status !== 'pending') {
        // Presence of a result file does not commit it. Keep both the file and
        // the manifest's unresolved slot; other slots remain readable.
        b.states[index] = 'pending'; b.uncommitted.add(index);
      } else if (value.states[index] === 'running') {
        b.states[index] = 'pending';
      }
    }
    if (b.uncommitted.size) { b.phase = 'error'; b.error ??= failure(Error('Native batch has an uncommitted canonical record')); }
    else if (['running', 'stopping'].includes(b.phase)) b.phase = 'stopped';
    await save(b); batches.set(id, b); return snapshot(b);
  }
  async function destroy(owner, id) {
    const b = owned(owner, id);
    return transaction(b, async () => {
      assert(!b.runTask && !b.active.size && batches.get(id) === b, 'Cannot destroy an active or released native batch');
      batches.delete(id); return { destroyed: true, recoveryRetained: true };
    });
  }

  async function readRegisteredInput(id, index, digest) {
    const input = await store.read(id, `input-${index}.json`);
    assert(digest === undefined || recordHash(input) === digest, 'Recovered conformer candidate input differs from its registered digest');
    return input;
  }

  async function checkedRecoveryInput(id, index, digest) {
    const input = await readRegisteredInput(id, index, digest);
    assert(plain(input) && token(input.candidateId) && plain(input.source) && Array.isArray(input.source.structure?.atoms)
      && input.source.structure.atoms.length > 0 && plain(input.request), 'Invalid recovered conformer candidate source');
    return { input, digest: digest ?? recordHash(input) };
  }

  async function registeredInputHashes(id, value) {
    if (value.inputHashesDigest === undefined) return value.inputHashes;
    assert(value.sealed === true && value.received === value.request.total && value.inputHashes === undefined
      && /^[a-f0-9]{64}$/.test(value.inputHashesDigest), 'Invalid conformer batch input registration');
    const hashes = await store.read(id, 'input-hashes.json');
    assert(plain(hashes) && recordHash(hashes) === value.inputHashesDigest
      && Object.keys(hashes).length === value.received, 'Conformer batch input registration differs from its sealed digest');
    return hashes;
  }

  async function checkedRecoveryTerminal(id, index, state, candidateId, digest) {
    const terminal = await store.read(id, `result-${index}.json`);
    assert(plain(terminal) && terminal.index === index && terminal.candidateId === candidateId && terminal.status === state
      && recordHash(terminal) === digest, 'Conformer recovery result differs from its committed identity');
    if (state === 'succeeded') assert(Number.isFinite(terminal.result?.energyHartree) && Array.isArray(terminal.result?.structure?.atoms)
      && terminal.result.structure.atoms.length > 0, 'Recovered conformer result has no accepted geometry or energy');
    return terminal;
  }

  async function recoveryManifest(id) {
    const value = await store.read(id, 'manifest.json'), request = value.request, identity = request?.identity;
    assert(value.schema === 1 && value.id === id && plain(identity) && ['taskId', 'runId', 'stageId'].every(key => token(identity[key]))
      && Number.isSafeInteger(identity.revision) && identity.revision >= 0 && ['xtb', 'net'].includes(request.method?.backend)
      && Number.isSafeInteger(request.total) && request.total > 0 && Number.isSafeInteger(value.received) && value.received >= 0
      && value.received <= request.total && Array.isArray(value.states) && value.states.length === request.total
      && plain(value.commits ?? {}) && plain(value.inputHashes ?? {}), 'Invalid conformer batch recovery manifest');
    return value;
  }

  async function summarizeRecovery(id) {
    const value = await recoveryManifest(id), scope = captureScope(value.scope);
    const expectedCount = value.request.total, uncommitted = new Set(value.uncommitted ?? []);
    let recoverableCount = 0;
    for (const [index, hash] of Object.entries(value.commits ?? {})) {
      const ordinal = Number(index);
      if (String(ordinal) === index && Number.isSafeInteger(ordinal) && ordinal >= 0 && ordinal < value.received
        && !uncommitted.has(ordinal) && ['succeeded','discarded'].includes(value.states[ordinal]) && /^[a-f0-9]{64}$/.test(hash)) recoverableCount++;
    }
    const phase = value.phase === 'completed' && recoverableCount === expectedCount ? 'completed' : value.phase === 'stopped' ? 'stopped' : 'partial';
    return { id, kind: 'optimization', identity: value.request.identity, source: value.recoverySource ?? null,
      phase, expectedCount, recoverableCount, verification: 'manifest-only',
      ...(value.createdAt ? { createdAt: value.createdAt } : {}), ...(value.updatedAt ? { updatedAt: value.updatedAt } : {}), ...(scope ? { scope } : {}) };
  }

  async function loadRecovery(id) {
    const value = await recoveryManifest(id), request = value.request, identity = request.identity;
    const inputHashes = await registeredInputHashes(id, value);
    const scope = captureScope(value.scope), slots = [], issues = [];
    const uncommitted = new Set(value.uncommitted ?? []);
    let firstSource, firstIndex, bytesLength = 0;
    for (let index = 0; index < value.received; index++) {
      const status = value.states[index];
      if (uncommitted.has(index) || !['succeeded', 'discarded'].includes(status)) continue;
      try {
        const resultHash = value.commits?.[index], inputHash = inputHashes?.[index];
        assert(/^[a-f0-9]{64}$/.test(resultHash ?? '') && (inputHashes === undefined || /^[a-f0-9]{64}$/.test(inputHash ?? '')), 'Conformer recovery needs both canonical commit and candidate identity');
        const { input, digest } = await checkedRecoveryInput(id, index, inputHash);
        const terminal = await checkedRecoveryTerminal(id, index, status, input.candidateId, resultHash);
        firstSource ??= input.originalInput ?? input.source;
        firstIndex ??= index;
        const bytes = Buffer.byteLength(JSON.stringify(input)) + Buffer.byteLength(JSON.stringify(terminal)) + 2;
        bytesLength += bytes;
        slots.push({ index, status, candidateId: input.candidateId, inputHash: digest, resultHash, bytes,
          ...(Number.isFinite(terminal.result?.energyHartree) ? { energyHartree: terminal.result.energyHartree } : {}) });
      } catch (error) { issues.push({ index, message: String(error.message).slice(0, 2048) }); }
    }
    const phase = !issues.length && value.phase === 'completed' && slots.length === request.total ? 'completed'
      : !issues.length && value.phase === 'stopped' ? 'stopped' : 'partial';
    const descriptor = { id, kind: 'optimization', identity, source: value.recoverySource ?? firstSource?.ref ?? firstSource?.stamp ?? null,
      phase, expectedCount: request.total, recoverableCount: slots.length, bytesLength, verification: 'verified',
      ...(value.createdAt ? { createdAt: value.createdAt } : {}), ...(value.updatedAt ? { updatedAt: value.updatedAt } : {}),
      ...(scope ? { scope } : {}), ...(issues.length ? { issues } : {}) };
    return { value, descriptor, slots, firstSource, firstIndex, manifestHash: recordHash(value) };
  }

  const recovery = createRecoveryAccess({
    listIds: () => store.list?.() ?? [],
    available: id => typeof id === 'string' && /^cb-[a-f0-9]{32}$/.test(id) && !batches.has(id),
    summarize: summarizeRecovery,
    load: loadRecovery,
    async read({ descriptor, slots }, offset, limit, summaryOnly) {
      const records = [];
      let bytes = 0;
      for (const slot of slots.slice(offset, offset + limit)) {
        const { index, status, candidateId, inputHash, resultHash, energyHartree } = slot;
        if (summaryOnly) { records.push({ index, status, ...(energyHartree === undefined ? {} : { energyHartree }) }); continue; }
        if (records.length && bytes + slot.bytes > policy.readPageTargetBytes) break;
        const { input } = await checkedRecoveryInput(descriptor.id, index, inputHash);
        assert(input.candidateId === candidateId, 'Recovered conformer candidate identity changed');
        const terminal = await checkedRecoveryTerminal(descriptor.id, index, status, candidateId, resultHash);
        records.push({ ...input, index, status, ...(terminal.result ? { result: terminal.result } : {}), ...(terminal.reason ? { reason: terminal.reason } : {}),
          ...(terminal.diagnosticWarning ? { diagnosticWarning: terminal.diagnosticWarning } : {}) });
        bytes += slot.bytes;
      }
      return records;
    },
    describeOpen: ({ value, firstSource, firstIndex }) => ({ request: value.request,
      initial: { structure: firstSource.structure, stamp: firstSource.stamp, ref: firstSource.ref, index: firstIndex } }),
    async discard({ descriptor, manifestHash, slots }) {
      const current = await loadRecovery(descriptor.id);
      assert(current.manifestHash === manifestHash && !current.descriptor.issues?.length
        && isDeepStrictEqual(current.slots, slots), 'Conformer recovery changed before explicit discard');
      await store.destroy(descriptor.id);
    },
  });
  async function closeOwner(owner) {
    if (closedOwners.has(owner)) return;
    closingOwners.add(owner);
    try {
      const ownedBatches = [...batches.values()].filter(b => b.owner === owner);
      await Promise.all([recovery.closeRecoveryOwner(owner), ...ownedBatches.map(async b => {
        await stop(owner, b.id);
        await b.io;
        batches.delete(b.id);
      })]);
      closedOwners.add(owner);
    } finally { closingOwners.delete(owner); }
  }
  async function dispose() {
    disposing = true;
    await Promise.all([recovery.closeRecoveryOwner(), ...[...new Set([...batches.values()].map(b => b.owner))].map(closeOwner)]);
    disposed = true;
  }
  return { begin, upload, seal, start, stop, read, restore, destroy,
    listRecovery: recovery.listRecovery, openRecovery: recovery.openRecovery, readRecovery: recovery.readRecovery,
    closeRecovery: recovery.closeRecovery, discardRecovery: recovery.discardRecovery,
    status: async (owner, id) => snapshot(owned(owner, id)), closeOwner, dispose,
    settle: async owner => Promise.all([...batches.values()].filter(b => owner === undefined || b.owner === owner).map(b => b.runTask)),
    activeCount: () => [...batches.values()].reduce((sum, b) => sum + Math.max(b.active.size,b.runTask?1:0), 0) };
}
module.exports = { createConformerOptimizationBatch };
