'use strict';
const { readUtf8Chunks } = require('./utf8-stream.cjs');

const { validateNetDispersion } = require('./net-dispersion.cjs');

const path = require('node:path');
const { createHash } = require('node:crypto');
const { assert, plain, string, within } = require('./security.cjs');
const { checkDirectory, directoryIdentity } = require('./portable-storage.cjs');
const { cleanTaskDirectory } = require('./task-cache.cjs');
const { createPesJsonLineReader } = require('./pes-host.cjs');
const { pesWorkerEnvironment } = require('./pes-runtime.cjs');
const { cpuResourceSnapshot, defaultNetDevice } = require('./cpu-resources.cjs');
const { isWindowsJobChild } = require('./native-process.cjs');
const { SCHEMA: PES_SCHEMA, NET_METHODS, validateData, validateStart, requiresResidentLibrary, usesFixedCellTblite } = require('./pes-security.cjs');

const SCHEMA = 'es-fingertip/v1';
const PREPARATION_EXIT_GRACE_MS = 2000;
const FRAME_BATCH_MAX_COUNT = 32;
const FRAME_BATCH_COORDINATE_BYTES = 512 * 1024;
const FRAME_BATCH_MS = 16;
const terminalEvents = new Set(['completed', 'stopped', 'failed']);
const index = value => Number.isSafeInteger(value) && value >= 0;
const vector = value => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
const optionalNumber = value => value === undefined || Number.isFinite(value);
const optionalEnergy = value => value === null || optionalNumber(value);
const optionalVector = value => value === undefined || vector(value);
const identityFields = ['documentId', 'runId', 'trajectoryId', 'gestureId'];
const copyRequest = value => {
  validateData(value, 'FINGERTIP_INPUT: 请求中包含无效数据。', { request: true });
  return JSON.parse(JSON.stringify(value));
};

function readIdentity(raw) {
  assert(plain(raw) && string(raw.documentId) && string(raw.runId, 100) &&
    ['trajectoryId', 'gestureId'].every(key => raw[key] === undefined || string(raw[key], 100)), 'FINGERTIP_INPUT: 运行身份无效。');
  return Object.fromEntries(identityFields.filter(key => raw[key] !== undefined).map(key => [key, raw[key]]));
}

const sameIdentity = (provided, expected) => provided.documentId === expected.documentId && provided.runId === expected.runId &&
  (provided.trajectoryId === undefined || provided.trajectoryId === expected.trajectoryId) &&
  (provided.gestureId === undefined || provided.gestureId === expected.gestureId);

function validateImages(images, length, structure) {
  assert(images === undefined || Array.isArray(images) && images.length === length && images.every(image =>
    vector(image) && image.every((n, axis) => Number.isSafeInteger(n) && (n === 0 || structure.cell?.pbc[axis]))),
  'FINGERTIP_INPUT: 晶格像与起始晶胞不相容。');
}

function validateEndpoints(atomIds, images, ids, structure, count) {
  assert(Array.isArray(atomIds) && (count === undefined || atomIds.length === count) &&
    atomIds.every(id => ids.has(id)), 'FINGERTIP_INPUT: 原子引用不属于本次运行。');
  validateImages(images, atomIds.length, structure);
  assert(new Set(atomIds.map((id, i) => JSON.stringify([id, images?.[i] ?? [0, 0, 0]]))).size === atomIds.length,
    'FINGERTIP_INPUT: 操作包含重复原子端点。');
}

function internalTarget(row, ids, structure) {
  assert(plain(row) && ['B', 'A', 'D'].includes(row.type), 'FINGERTIP_INPUT: 内坐标类型无效。');
  validateEndpoints(row.atomIds, row.images, ids, structure, { B: 2, A: 3, D: 4 }[row.type]);
  assert(row.value === undefined || (Number.isFinite(row.value) &&
    (row.type !== 'B' || row.value > 0) && (row.type !== 'A' || row.value > 0 && row.value < 180)),
  'FINGERTIP_INPUT: 内坐标数值无效。');
}

function validateRows(rows, seen, inspect) {
  if (rows === undefined) return;
  assert(Array.isArray(rows), 'FINGERTIP_INPUT: 对象定义必须为列表。');
  for (const row of rows) {
    assert(plain(row) && string(row.id) && !seen.has(row.id), 'FINGERTIP_INPUT: 对象身份无效或重复。');
    seen.add(row.id);
    inspect(row);
  }
}

function validateDeformation(request, ids, structure) {
  const config = request.operation === 'finger' ? request : request.card;
  const objects = new Set();
  const staged = config.loadingSchedule === 'staged-v1';
  assert(config.loadingSchedule === undefined || staged, 'FINGERTIP_INPUT: 加载时序无效。');
  if (request.operation !== 'finger') {
    assert(config.mode === undefined || config.mode === request.operation, 'FINGERTIP_INPUT: 形变卡与运行过程不匹配。');
    if (staged || request.operation === 'optimize') {
      assert(index(config.steps) && config.steps > 0, 'FINGERTIP_INPUT: 缺少有效的形变步进格数。');
    }
    if (request.operation === 'md') {
      const { thermostat, thermostatTimeConstantFs, seed } = config;
      assert((thermostat === undefined || thermostat === 'v-rescale' || thermostat === 'off') &&
        (thermostatTimeConstantFs === undefined || Number.isFinite(thermostatTimeConstantFs) && thermostatTimeConstantFs > 0) &&
        (seed === undefined || index(seed) && seed <= 0xffffffff) &&
        (!staged || thermostat === 'off' || config.temperature === undefined || config.temperature > 0),
      'FINGERTIP_INPUT: 恒温方式、时间常数或种子无效。');
    }
    validateRows(config.groups, objects, group => validateEndpoints(group.atoms, group.images, ids, structure));
    const groups = new Set((config.groups ?? []).map(group => group.id));
    validateRows(config.loads, objects, row => {
      const kinds = staged ? (request.operation === 'md' ? ['constant', 'spring'] : ['displacement']) :
        ['constant', 'target', 'displacement'];
      assert(groups.has(row.group) && kinds.includes(row.kind) && vector(row.direction) &&
        [row.force, row.target, row.ramp].every(optionalNumber), 'FINGERTIP_INPUT: 拉伸对象与加载组或参数不相容。');
      if (row.kind === 'spring') assert(staged && Number.isFinite(row.target) &&
        Number.isFinite(row.stiffness) && row.stiffness >= 0, 'FINGERTIP_INPUT: 弹簧牵引位移或刚度无效。');
    });
  }
  validateRows(config.walls, objects, row => {
    assert(['plane', 'sphere', 'cylinder'].includes(row.shape) && ['speed', 'force', 'distance', 'static'].includes(row.mode) &&
      (request.operation !== 'finger' || row.mode === 'static') && optionalVector(row.center) && optionalVector(row.direction) &&
      [row.position, row.speed, row.travel, row.force, row.stiffness, row.radius, row.duration, row.targetRadius].every(optionalNumber),
    'FINGERTIP_INPUT: 墙或球形边界定义无效。');
    if (staged) assert(['distance', 'static'].includes(row.mode) && Number.isFinite(row.stiffness) && row.stiffness >= 0,
      'FINGERTIP_INPUT: 分段加载的边界方式或刚度无效。');
    if (row.atoms !== undefined || row.images !== undefined) validateEndpoints(row.atoms, row.images, ids, structure);
    if (row.image !== undefined) validateImages([row.image], 1, structure);
  });
  validateRows(config.springs, objects, row => {
    validateEndpoints(row.atoms, row.images, ids, structure);
    const mode = row.mode === undefined ? 'centroid' : row.mode;
    assert(mode === 'centroid' || mode === 'per-atom', 'FINGERTIP_INPUT: 未知弹簧约束模式。');
    assert((mode === 'centroid' || row.anchor !== undefined ? vector(row.anchor) : true) &&
      Number.isFinite(row.stiffness) && row.stiffness >= 0, 'FINGERTIP_INPUT: 弹簧锚点或刚度无效。');
    if (row.referencePositions !== undefined) assert(mode === 'per-atom' &&
      Array.isArray(row.referencePositions) && row.referencePositions.length === row.atoms.length &&
      row.referencePositions.every(vector), 'FINGERTIP_INPUT: 逐原子锚点与作用原子不匹配。');
  });
  validateRows(config.restraints, objects, row => {
    internalTarget(row, ids, structure);
    assert(Number.isFinite(row.value) && Number.isFinite(row.stiffness), 'FINGERTIP_INPUT: 内坐标约束参数无效。');
  });
  return objects;
}

function validateRestart(restart, operation, atomCount, label) {
  assert(operation === 'md' && plain(restart) && restart.schemaVersion === 1 && index(restart.steps) &&
    Number.isFinite(restart.timeFs) && restart.timeFs >= 0 && Array.isArray(restart.velocitiesAngstromPerFs) &&
    restart.velocitiesAngstromPerFs.length === atomCount && restart.velocitiesAngstromPerFs.every(vector) &&
    (restart.integratorState === undefined || plain(restart.integratorState)), label);
  validateData(restart, label);
}

function validateFingerOptimization(settings) {
  const { optimizer, convergencePreset, fmaxHartreePerBohr, maxOptimizerStep, relax, finalRelax, interactiveBudgetMs } = settings;
  assert((optimizer === undefined || ['lbfgs','fire2','tric-rfo','tric','sqnm','bfgs','precon-exp'].includes(optimizer)) &&
    (convergencePreset === undefined || ['loose', 'medium', 'tight', 'custom'].includes(convergencePreset)) &&
    (convergencePreset !== 'custom' || Number.isFinite(fmaxHartreePerBohr) && fmaxHartreePerBohr > 0) &&
    (maxOptimizerStep === undefined || Number.isFinite(maxOptimizerStep) && maxOptimizerStep > 0),
  'FINGERTIP_INPUT: 优化器、收敛阈值或最大步长无效。');
  assert((relax === undefined || index(relax)) && (finalRelax === undefined || index(finalRelax) && finalRelax > 0),
    'FINGERTIP_INPUT: 交互或松手优化步数无效。');
  assert(settings.releaseOptimizer===undefined||['tric-rfo','tric','sqnm','lbfgs','fire2','bfgs','precon-exp'].includes(settings.releaseOptimizer),'Invalid release optimizer');
  assert(settings.adaptiveBudget === undefined || typeof settings.adaptiveBudget === 'boolean','Invalid adaptive interaction budget');
  assert(interactiveBudgetMs === undefined || Number.isFinite(interactiveBudgetMs) && interactiveBudgetMs > 0,
    'FINGERTIP_INPUT: 轻量交互预算与默认步数不匹配。');
}

function validatedStart(raw, defaultDevice) {
  const identity = readIdentity(raw);
  assert(raw.schemaVersion === 1 && string(raw.modelId) && index(raw.sourceRevision) &&
    typeof raw.sourceKey === 'string' && raw.sourceKey.length > 0 && string(raw.taskId, 100) &&
    ['md', 'optimize', 'finger'].includes(raw.operation) && plain(raw.level) && Number.isSafeInteger(raw.charge) &&
    index(raw.multiplicity) && raw.multiplicity > 0 && Array.isArray(raw.frozenAtomIds) && Array.isArray(raw.constraints) &&
    plain(raw.operation === 'finger' ? raw.finger : raw.card), 'FINGERTIP_INPUT: 起始快照或任务配方不完整。');
  const request = copyRequest(raw);
  if (request.operation === 'finger') validateFingerOptimization(request.finger);
  if (request.operation === 'optimize') validateFingerOptimization(request.card);
  const { level, structure, charge, multiplicity } = request;
  const net = NET_METHODS.includes(level.method);
  const dispersion = validateNetDispersion(level.method, level.dispersion);
  const gasOnly = net || structure?.cell?.pbc?.some(Boolean) || ['gfn0', 'gxtb'].includes(level.method);
  assert(['alpb', 'gbsa', 'none'].includes(level.solvationModel), 'FINGERTIP_INPUT: 溶剂模型无效。');
  assert(gasOnly || ['alpb', 'none'].includes(level.solvationModel), 'FINGERTIP_INPUT: 当前求力级别支持气相或可用的 ALPB 溶剂。');
  const solvation = net ? level.netSolvation :
    !gasOnly && level.solvationModel === 'alpb' ? { model: 'alpb', solvent: level.solvent } : undefined;
  const parameters = { executionProfile: 'pes-v222', policyVersion: 'v212', ...(net ? { device: level.device ?? defaultDevice } : {}) };
  let ffModel;
  if (level.method === 'gfnff' && Array.isArray(structure?.atoms)) {
    const atoms = structure.atoms.map(({ id, element, x, y, z }) => ({ id, element, x, y, z }));
    const reference = { atoms, charge, multiplicity };
    const modelId = 'finger-' + createHash('sha256').update(JSON.stringify({ reference, solvation })).digest('hex');
    ffModel = { schemaVersion: 1, method: 'gfnff', modelId, reference, atomOrder: atoms.map(atom => atom.id), ...(solvation ? { solvation } : {}) };
  }
  const calculation = validateStart({
    schema: PES_SCHEMA, id: request.runId, runIdentity: { groupId: request.taskId, taskId: request.taskId, runId: request.runId },
    sourceDocumentId: request.documentId, operation: 'opt', algorithm: 'lbfgs',
    method: level.method, structure, charge, uhf: multiplicity - 1, solvation, parameters, ffModel, ...(dispersion && { dispersion }),
    ...(request.expectedNetModel && { expectedNetModel: request.expectedNetModel }),
    constraints: { frozenAtomIds: request.frozenAtomIds, coordinates: [] }, coordinates: [],
  });
  const ids = new Set(structure.atoms.map(atom => atom.id));
  const objectIds = validateDeformation(request, ids, structure);
  if (request.restart !== undefined) validateRestart(request.restart, request.operation, ids.size, 'FINGERTIP_INPUT: 续算积分状态无效。');
  // Keep implicit targets unresolved until the worker measures the same
  // source geometry and lattice images used by its constraint space.
  const coordinates = request.constraints.filter(row => row?.action === 'freeze').map(({ id, type, atomIds, images, value }, i) =>
    ({ id: id ?? 'fingertip-freeze-' + i, type, atomIds, images, value }));
  for (const row of coordinates) {
    assert(string(row.id), 'FINGERTIP_INPUT: 冻结内坐标身份无效。');
    internalTarget(row, ids, structure);
  }
  assert(new Set(coordinates.map(row => row.id)).size === coordinates.length, 'FINGERTIP_INPUT: 冻结内坐标身份重复。');
  calculation.constraints.coordinates = coordinates;
  return { identity, request, calculation, ids, objectIds };
}

function validatedStep(raw, session) {
  assert(plain(raw) && index(raw.sequence) && raw.sequence > session.lastStep &&
    ['distance', 'angle', 'internal'].includes(raw.axis) && Number.isFinite(raw.increment) &&
    (raw.pivot === undefined || vector(raw.pivot)) &&
    (raw.rotationAxis === undefined || vector(raw.rotationAxis) && Math.hypot(...raw.rotationAxis) > 0),
  'FINGERTIP_INPUT: 位移步无效或已过期。');
  const { request, ids } = session;
  validateEndpoints(raw.atomIds, raw.images, ids, request.structure);
  assert(Array.isArray(raw.targets) && raw.targets.length === raw.atomIds.length && raw.targets.every(vector) &&
    (raw.atomIds.length > 0 || raw.axis === 'internal'), 'FINGERTIP_INPUT: 缺少有效的位移目标。');
  if (raw.axis === 'internal') {
    internalTarget(raw.coordinate, ids, request.structure);
    assert(Number.isFinite(raw.coordinate.value), 'FINGERTIP_INPUT: 缺少内坐标目标。');
  }
  return copyRequest(raw);
}

function decodeFrameCoordinates(frame, atomCount) {
  if (!plain(frame) || !Object.hasOwn(frame, 'coordinatesF64LE')) return frame;
  const { coordinatesF64LE, ...publicFrame } = frame;
  // Three float64 coordinates make 24 bytes per atom, so base64 has no padding.
  assert(!Object.hasOwn(frame, 'coordinates') && typeof coordinatesF64LE === 'string' &&
    coordinatesF64LE.length === atomCount * 32 && !/[^A-Za-z0-9+/]/.test(coordinatesF64LE),
  'FINGERTIP_OUTPUT: 工作进程返回的坐标编码无效。');
  const bytes = Buffer.from(coordinatesF64LE, 'base64');
  assert(bytes.byteLength === atomCount * 24, 'FINGERTIP_OUTPUT: 工作进程返回的坐标长度无效。');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const coordinates = new Array(atomCount);
  for (let i = 0, offset = 0; i < atomCount; i++, offset += 24) {
    coordinates[i] = [view.getFloat64(offset, true), view.getFloat64(offset + 8, true), view.getFloat64(offset + 16, true)];
  }
  return { ...publicFrame, coordinates };
}

function validateFrame(frame, session) {
  assert(session.ready && plain(frame) && frame.index === session.nextFrame && Array.isArray(frame.coordinates) &&
    frame.coordinates.length === session.ids.size && frame.coordinates.every(vector) &&
    Object.hasOwn(frame, 'energyHartree') && (frame.energyHartree === null || Number.isFinite(frame.energyHartree)) &&
    optionalEnergy(frame.externalEnergyHartree) && optionalNumber(frame.timeFs) && Number.isFinite(frame.abscissa) &&
    ['fs', 'step', 'angstrom', 'degree'].includes(frame.abscissaUnit) && (frame.steps === undefined || index(frame.steps)) &&
    (frame.converged === undefined || typeof frame.converged === 'boolean') &&
    (frame.energyDefinition === undefined || typeof frame.energyDefinition === 'string') &&
    (frame.relaxationStage === undefined || frame.relaxationStage === 'release') &&
    (frame.measures === undefined || plain(frame.measures) && Object.values(frame.measures).every(Number.isFinite)),
  'FINGERTIP_OUTPUT: 工作进程返回了不相容的结果帧。');
  if (frame.objects !== undefined) {
    assert(plain(frame.objects) && Object.entries(frame.objects).every(([id, state]) => session.objectIds.has(id) && plain(state) &&
      [state.position, state.radius].every(optionalNumber) && [state.center, state.centroid, state.direction].every(optionalVector) &&
      (state.metrics === undefined || plain(state.metrics) && Object.values(state.metrics).every(Number.isFinite))),
    'FINGERTIP_OUTPUT: 帧的对象姿态或响应数据无效。');
    validateData(frame.objects, 'FINGERTIP_OUTPUT: 帧的对象姿态或响应数据无效。');
  }
  if (frame.relaxationStage === 'release') {
    const last = session.lastAcceptedStep;
    assert(session.request.operation === 'finger' && session.drainRequested && last && !session.receivedRelease &&
      session.inFlight === undefined && frame.stepSequence === last.sequence &&
      frame.abscissa === last.abscissa && frame.abscissaUnit === last.abscissaUnit,
    'FINGERTIP_OUTPUT: 松手优化帧与最后确认的位移目标不匹配。');
    session.receivedRelease = true;
    return session.stopMode !== 'cancel';
  }
  if (frame.stepSequence !== undefined) {
    assert(session.request.operation === 'finger' && session.inFlight !== undefined && frame.stepSequence === session.inFlight,
      'FINGERTIP_OUTPUT: 位移步回执与运行不匹配。');
    session.inFlight = undefined;
    session.lastAcceptedStep = { sequence: frame.stepSequence, abscissa: frame.abscissa, abscissaUnit: frame.abscissaUnit };
  } else {
    assert(session.request.operation !== 'finger' || frame.index === 0,
      'FINGERTIP_OUTPUT: 位移步回执缺少序号。');
  }
  return true;
}

function createFingertipHost({
  spawn, spawnPrepared, terminate, resolveRuntime, resolveXtbRuntime, resolveNetRuntime, prepareNetRuntime, admit, sendToWindow, jobRoot,
  report = () => {}, fs = require('node:fs/promises'),
}) {
  assert(path.isAbsolute(jobRoot) && typeof admit === 'function', 'Trusted fingertip job root and admission required');
  const sessions = new Map(), preparations = new Set(), closedOwners = new Set();
  const keyFor = (owner, identity) => JSON.stringify([owner, identity.documentId, identity.runId]);
  const documentKey = (owner, documentId) => JSON.stringify([owner, documentId]);
  const lanes = new Map(), residentWorkers = new Set();
  let disposed = false, rootIdentity, preparation;

  function send(session, type, payload = {}) {
    if (session.ownerClosed) return;
    try { sendToWindow(session.owner, { ...session.identity, type, ...payload }); }
    catch (error) {
      report('FINGERTIP_EVENT_DELIVERY_FAILED', error.message);
      // A dropped frame breaks this run's ordered stream. Window retirement
      // is owned by the window lifecycle and can stop other documents there.
      if (!session.finalizing || type === 'frames') controlFailure(session, error);
    }
  }

  function flushFrames(session) {
    clearTimeout(session.frameTimer);
    session.frameTimer = undefined;
    const frames = session.frameBatch;
    session.frameBatch = undefined;
    if (frames) send(session, 'frames', { frames });
  }

  function publishFrame(session, frame) {
    if (session.request.operation === 'finger' || frame.index === 0) {
      send(session, 'frame', { frame });
      return;
    }
    // Bound the size and age of an IPC batch, regardless of total trajectory length.
    const frames = session.frameBatch ??= [];
    frames.push(frame);
    if (frames.length >= session.frameBatchLimit) flushFrames(session);
    else session.frameTimer ??= setTimeout(() => flushFrames(session), FRAME_BATCH_MS);
  }

  async function createWorkspace() {
    const parent = path.dirname(jobRoot);
    const parentIdentity = await directoryIdentity(parent, fs);
    try { await fs.mkdir(jobRoot); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    await checkDirectory(parent, parentIdentity, fs);
    const current = await directoryIdentity(jobRoot, fs);
    rootIdentity ??= current;
    assert(current === rootIdentity, 'FINGERTIP_RUNTIME: 工作目录身份已变化。');
    const directory = await fs.mkdtemp(path.join(jobRoot, 'run-'));
    assert(path.dirname(directory) === path.resolve(jobRoot) && within(jobRoot, directory), 'FINGERTIP_RUNTIME: 无效的临时目录。');
    return { directory, identity: await directoryIdentity(directory, fs) };
  }

  function preparationKey(owner, documentId, calculation) {
    const periodic = calculation.structure?.cell?.pbc?.some(Boolean) ?? false;
    return JSON.stringify([owner, documentId, calculation.method,
      NET_METHODS.includes(calculation.method) ? calculation.parameters?.device ?? 'gpu' : null,
      periodic, calculation.uhf + 1]);
  }

  async function finishPreparation(entry, error) {
    if (entry.finished) return;
    entry.finished = entry.closing = true;
    clearTimeout(entry.timer);
    clearTimeout(entry.discardTimer);
    entry.abort.abort();
    entry.rejectReady(error ?? new Error('FINGERTIP_PREPARE: 工作进程已关闭。'));
    try {
      if (entry.workspace) {
        await checkDirectory(jobRoot, rootIdentity, fs);
        await checkDirectory(entry.workspace.directory, entry.workspace.identity, fs);
        await cleanTaskDirectory(entry.workspace.directory, fs);
      }
    } catch (cause) { report('FINGERTIP_PREPARATION_WORKSPACE_RETAINED', cause.message); }
    if (preparation === entry) preparation = undefined;
    preparations.delete(entry);
    entry.resolveClosed();
  }

  function closeLane(entry) {
    if (entry.closingPromise) return entry.closingPromise;
    if (lanes.get(entry.key) === entry) lanes.delete(entry.key);
    clearTimeout(entry.discardTimer);
    entry.closingPromise = (async () => {
      const released = await Promise.allSettled([Promise.resolve().then(() => entry.releaseNet?.()), (async () => {
        await checkDirectory(jobRoot, rootIdentity, fs);
        await checkDirectory(entry.workspace.directory, entry.workspace.identity, fs);
        if (entry.failure) {
          await fs.writeFile(path.join(entry.workspace.directory, 'resident-diagnostics.json'), JSON.stringify(entry.failure) + '\n', { flag: 'wx' });
        } else {
          await cleanTaskDirectory(entry.workspace.directory, fs);
        }
      })()]);
      for (const result of released) if (result.status === 'rejected')
        report('FINGERTIP_RESIDENT_RELEASE_FAILED', result.reason.message);
      entry.finished = true;
      residentWorkers.delete(entry);
      entry.resolveClosed();
    })();
    return entry.closingPromise;
  }

  function retireLane(entry) {
    if (!entry || entry.finished) return entry?.closed ?? Promise.resolve();
    if (lanes.get(entry.key) === entry) lanes.delete(entry.key);
    if (!entry.retiring) {
      entry.retiring = true;
      entry.discardTimer = setTimeout(() => terminatePreparation(entry), PREPARATION_EXIT_GRACE_MS);
      entry.discardTimer.unref?.();
      if (entry.session) stopSession(entry.session, 'cancel');
    }
    if (!entry.session && !entry.closing) {
      entry.closing = true;
      try { entry.child.stdin.write(JSON.stringify({ schema: SCHEMA, command: 'discard' }) + '\n'); }
      catch { terminatePreparation(entry); }
    }
    return entry.closed;
  }

  function terminatePreparation(entry) {
    if (entry.finished || entry.terminationRequested) return;
    entry.terminationRequested = true;
    clearTimeout(entry.discardTimer);
    const child = entry.child;
    void Promise.resolve().then(() => {
      if (!entry.finished) return terminate(child);
    }).catch(error => report('FINGERTIP_PREPARATION_TERMINATE_FAILED', error.message)).then(() => {
      if (entry.finished || child.exitCode != null || child.signalCode != null) return;
      // A Windows tree-termination helper can exit without closing the
      // target. This idle worker has no scientific job; use its owned handle.
      try { child.kill('SIGKILL'); }
      catch (error) { report('FINGERTIP_PREPARATION_TERMINATE_FAILED', error.message); }
    });
  }

  function discardPreparation(entry = preparation) {
    if (!entry) return Promise.resolve();
    if (!entry.closing && !entry.session) {
      entry.closing = true;
      clearTimeout(entry.timer);
      entry.abort.abort();
      entry.rejectReady(new Error('FINGERTIP_PREPARE: 工作进程准备已取消。'));
      if (entry.child && entry.ready) {
        // The prepared worker is waiting for its first init packet. Release
        // its resident libraries through the same input pipe.
        entry.discardTimer = setTimeout(() => terminatePreparation(entry), PREPARATION_EXIT_GRACE_MS);
        entry.discardTimer.unref?.();
        try { entry.child.stdin.write(JSON.stringify({ schema: SCHEMA, command: 'discard' }) + '\n'); }
        catch { terminatePreparation(entry); }
      } else if (entry.child) {
        terminatePreparation(entry);
      }
    }
    return entry.closed;
  }

  function attachChild(entry, child) {
    const fail = error => {
      if (entry.session) {
        if (!entry.session.terminal) controlFailure(entry.session, error);
      } else if (entry.resident) {
        report('FINGERTIP_RESIDENT_FAILED', error.message);
        void retireLane(entry);
      } else if (!entry.closing) {
        report('FINGERTIP_PREPARATION_FAILED', error.message);
        entry.rejectReady(error);
        void discardPreparation(entry);
      } else if (entry.discardTimer) {
        terminatePreparation(entry);
      }
    };
    const reader = entry.reader = createPesJsonLineReader(packet => {
      if (entry.session) { observe(entry.session, packet); return; }
      assert(plain(packet) && packet.schema === SCHEMA && packet.event === 'prepared' && !entry.ready &&
        Object.keys(packet).length === 2, 'FINGERTIP_PREPARE: 无效的准备回执。');
      if (!entry.closing) {
        entry.ready = true;
        clearTimeout(entry.timer);
        entry.resolveReady();
      }
    });
    if (entry.session) entry.session.reader = reader;
    child.stdout.on('data', chunk => {
      if (entry.session?.failure || entry.closing) return;
      try { reader.write(chunk); } catch (error) { fail(error); }
    });
    readUtf8Chunks(child.stderr, text => {
      const target = entry.session ?? entry;
      target.stderr = (target.stderr + text).slice(-8192);
    });
    child.stdout.on('error', fail);
    child.stderr.on('error', error => {
      const target = entry.session ?? entry;
      target.stderr = (target.stderr + '\nstderr: ' + error.message).slice(-8192);
      report('FINGERTIP_STDERR_FAILED', error.message);
    });
    child.stdin.on('error', fail);
    child.once('error', fail);
    child.once('close', (code, closeSignal) => {
      if (entry.resident) {
        if (lanes.get(entry.key) === entry) lanes.delete(entry.key);
        entry.closing = true;
        void Promise.resolve(entry.session && finalize(entry.session, code, closeSignal)).finally(() => closeLane(entry));
      } else if (entry.session) void finalize(entry.session, code, closeSignal);
      else void finishPreparation(entry, new Error(entry.stderr.trim() || 'FINGERTIP_PREPARE: 工作进程已关闭。'));
    });
  }

  function workerIdentity(worker) {
    return JSON.stringify([worker.workerIdentity, worker.executable, worker.args, worker.libxtbRoot, worker.libxtbManifestSha256, worker.tblite]);
  }

  function verifiedWorker(worker) {
    assert(path.isAbsolute(worker.executable ?? '') && Array.isArray(worker.args) && worker.args.includes('--fingertip-worker'),
      'FINGERTIP_RUNTIME: 未验证的指尖计算程序。');
    return worker;
  }

  async function prepare(owner, raw, assertCurrent) {
    assert(plain(raw) && string(raw.documentId) && string(raw.token, 100), 'FINGERTIP_PREPARE: 无效的准备身份。');
    if (raw.cancel === true) {
      const current = preparation;
      if (current?.owner === owner && current.documentId === raw.documentId && current.token === raw.token) {
        if (current) await discardPreparation(current);
      }
      return { state: 'deferred' };
    }
    assert(index(owner) && !closedOwners.has(owner) && !disposed, 'FINGERTIP_PREPARE: 运行窗口不可用。');
    assert(['gfn0', 'gfn1', 'gfn2', 'gfnff', 'gxtb', ...NET_METHODS].includes(raw.method) &&
      typeof raw.periodic === 'boolean' && index(raw.multiplicity) && raw.multiplicity > 0 &&
      (raw.device === undefined || ['gpu', 'cpu'].includes(raw.device)) &&
      (raw.allowGpuWake === undefined || typeof raw.allowGpuWake === 'boolean') &&
      (raw.purpose === undefined || raw.purpose === 'finger'), 'FINGERTIP_PREPARE: 无效的准备设置。');
    assertCurrent();
    if (!spawnPrepared || sessions.size) return { state: 'deferred' };
    const device = raw.device ?? (cpuResourceSnapshot().emulatedX64OnArm64 ? 'cpu' : undefined);
    const current = preparation;
    if (current && !current.closing && (current.owner !== owner || current.documentId !== raw.documentId ||
        current.token === raw.token)) return { state: 'deferred' };
    const calculation = { operation: 'opt', method: raw.method, parameters: { device }, uhf: raw.multiplicity - 1,
      structure: raw.periodic ? { cell: { pbc: [true, true, true] } } : {} };
    const held = lanes.get(documentKey(owner, raw.documentId));
    if (held?.preparationKey === preparationKey(owner, raw.documentId, calculation)) return { state: 'ready' };
    const entry = { owner, documentId: raw.documentId, token: raw.token,
      key: preparationKey(owner, raw.documentId, calculation), abort: new AbortController(), stderr: '' };
    entry.waitReady = new Promise((resolve, reject) => { entry.resolveReady = resolve; entry.rejectReady = reject; });
    entry.waitReady.catch(() => {});
    entry.closed = new Promise(resolve => { entry.resolveClosed = resolve; });
    preparation = entry;
    preparations.add(entry);
    // Protect only a worker that has not acknowledged its bootstrap. A ready
    // slot remains attached to its visible owner until consumed or revoked.
    entry.timer = setTimeout(() => { void discardPreparation(entry); }, 30000);
    entry.timer.unref?.();
    const signal = entry.abort.signal;
    const profile = NET_METHODS.includes(raw.method) ? 'net' : usesFixedCellTblite(calculation) ? 'tblite'
      : requiresResidentLibrary(calculation) ? 'libxtb' : 'external';
    try {
      if (current) await discardPreparation(current);
      signal.throwIfAborted();
      assertCurrent();
      const worker = verifiedWorker(await resolveRuntime(calculation));
      entry.workerIdentity = workerIdentity(worker);
      const library = profile === 'libxtb' ? { libxtbRoot: worker.libxtbRoot, libxtbManifestSha256: worker.libxtbManifestSha256 } : undefined;
      assert(profile !== 'libxtb' || path.isAbsolute(library.libxtbRoot ?? '') &&
        /^[a-f0-9]{64}$/.test(library.libxtbManifestSha256 ?? ''), 'FINGERTIP_PREPARE: 常驻库身份未核验。');
      assert(profile !== 'tblite' || worker.tblite, 'FINGERTIP_PREPARE: 无可用 tblite 运行库。');
      signal.throwIfAborted();
      entry.workspace = await createWorkspace();
      const { directory, identity } = entry.workspace;
      await checkDirectory(jobRoot, rootIdentity, fs);
      await checkDirectory(directory, identity, fs);
      signal.throwIfAborted();
      assertCurrent();
      const child = entry.child = spawnPrepared(worker.executable, worker.args, {
        cwd: directory, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        env: pesWorkerEnvironment(worker.executable, directory, 1, process.platform),
      });
      attachChild(entry, child);
      // The hint changes imports only. The same prepared worker can still
      // accept either scientific operation for this document and provider.
      child.stdin.write(JSON.stringify({ schema: SCHEMA, command: 'prepare', profile,
        ...(raw.purpose ? { purpose: raw.purpose } : {}), ...(library ? { library } : {}) }) + '\n');
      // Selecting a NET panel can prepare the local solver. Weight loading on
      // a GPU requires an explicit opt-in or an actual calculation.
      const canPrepareNet = profile === 'net' && (device === 'cpu' || raw.allowGpuWake === true);
      const [local, net] = await Promise.allSettled([entry.waitReady,
        canPrepareNet ? prepareNetRuntime?.(calculation, signal) : true]);
      if (local.status === 'rejected') throw local.reason;
      if (net.status === 'rejected' && !signal.aborted) report('FINGERTIP_PREPARATION_NET_FAILED', net.reason.message);
      return { state: entry.closing || entry.finished || net.status === 'rejected' || !net.value ? 'deferred' : 'ready' };
    } catch (error) {
      if (!entry.closing) report('FINGERTIP_PREPARATION_FAILED', error.message);
      if (entry.child) await discardPreparation(entry);
      else await finishPreparation(entry, error);
      return { state: 'deferred' };
    }
  }

  async function takePreparation(session, worker, assertCurrent) {
    const entry = preparation, signal = session.abort.signal;
    if (!entry || entry.closing || entry.owner !== session.owner || entry.documentId !== session.identity.documentId) return;
    if (entry.key !== preparationKey(session.owner, session.identity.documentId, session.calculation)) {
      void discardPreparation(entry);
      return;
    }
    const cancel = () => { void discardPreparation(entry); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (signal.aborted) cancel();
      await entry.waitReady;
    } catch { return; }
    finally { signal.removeEventListener('abort', cancel); }
    if (preparation !== entry || entry.closing || entry.finished) return;
    if (entry.workerIdentity !== workerIdentity(worker) || entry.child.exitCode != null || entry.child.signalCode != null) {
      void discardPreparation(entry);
      return;
    }
    const { directory, identity } = entry.workspace;
    try {
      await checkDirectory(jobRoot, rootIdentity, fs);
      await checkDirectory(directory, identity, fs);
    } catch (error) {
      report('FINGERTIP_PREPARATION_WORKSPACE_UNAVAILABLE', error.message);
      void discardPreparation(entry);
      return;
    }
    signal.throwIfAborted();
    assertCurrent();
    // Recheck after I/O: another start or the departing editor may have won.
    if (preparation !== entry || entry.closing || entry.finished ||
        entry.child.exitCode != null || entry.child.signalCode != null) return;
    clearTimeout(entry.timer);
    preparation = undefined;
    preparations.delete(entry);
    entry.session = session;
    session.preparation = entry;
    session.child = entry.child;
    session.workspace = entry.workspace;
    session.reader = entry.reader;
    session.stderr = entry.stderr;
    return directory;
  }


  async function hostRuntime(session, signal) {
    const { calculation } = session;
    const worker = await resolveRuntime(calculation);
    signal.throwIfAborted();
    if (usesFixedCellTblite(calculation)) {
      assert(worker.tblite, 'FINGERTIP_RUNTIME: 固定晶胞 tblite 不可用。' + (worker.tbliteError ?? ''));
      return { worker, runtime: { tblite: worker.tblite } };
    }
    const net = NET_METHODS.includes(calculation.method);
    const resident = requiresResidentLibrary(calculation);
    assert(!resident || path.isAbsolute(worker.libxtbRoot ?? '') && /^[a-f0-9]{64}$/.test(worker.libxtbManifestSha256 ?? ''),
      'FINGERTIP_RUNTIME: 常驻 xTB 运行库不可用。' + (worker.libxtbError ?? ''));
    let xtb;
    if (!net || resident) {
      xtb = await resolveXtbRuntime(net ? { ...calculation, method: 'gfn2' } : calculation, signal);
      assert(xtb && ['executable', 'directory', 'dataDirectory'].every(key =>
        typeof xtb[key] === 'string' && path.isAbsolute(xtb[key])), 'FINGERTIP_RUNTIME: xTB 运行组件不可用。');
      signal.throwIfAborted();
    }
    const runtime = { ...xtb, ...(worker.deltaAlpbWorker ? { deltaAlpbWorker: worker.deltaAlpbWorker } : {}), ...(resident ? {
      libxtbRoot: worker.libxtbRoot, libxtbManifestSha256: worker.libxtbManifestSha256,
    } : {}) };
    if (net) {
      const { release, ...descriptor } = await resolveNetRuntime(calculation, signal);
      session.releaseNet = release;
      runtime.net = descriptor;
    }
    return { worker, runtime };
  }

  function potentialIdentity(worker, calculation, runtime) {
    const { structure, method, charge, uhf, solvation, dispersion, parameters, ffModel, threads } = calculation;
    return JSON.stringify([workerIdentity(worker), structure.atoms.map(({ id, element }) => [id, element]),
      structure.cell, method, charge, uhf, solvation, dispersion, parameters, ffModel, threads, runtime]);
  }

  async function startResident(session, worker, runtime, assertCurrent) {
    const key = documentKey(session.owner, session.identity.documentId);
    const potential = potentialIdentity(worker, session.calculation, runtime);
    const signal = session.abort.signal;
    await Promise.all([...residentWorkers].filter(entry => entry.key === key && (entry.retiring || entry.closing))
      .map(entry => entry.closed));
    signal.throwIfAborted();
    let entry = lanes.get(key);
    if (entry && entry.potential !== potential) {
      await retireLane(entry);
      entry = undefined;
    }
    signal.throwIfAborted();
    session.workspace = await createWorkspace();
    const { directory, identity } = session.workspace;
    await checkDirectory(jobRoot, rootIdentity, fs);
    await checkDirectory(directory, identity, fs);
    signal.throwIfAborted();
    assertCurrent();
    if (!entry) {
      // Claim a compatible bootstrap if the view already prepared it. Keep that
      // working directory for provider state, separate from a gesture's files.
      const workspace = session.workspace;
      const preparedDirectory = await takePreparation(session, worker, assertCurrent);
      entry = session.preparation;
      session.workspace = workspace;
      session.preparation = undefined;
      if (!entry) {
        const residentWorkspace = await createWorkspace();
        try {
          signal.throwIfAborted();
          assertCurrent();
          const child = (spawnPrepared ?? spawn)(worker.executable, worker.args, {
            cwd: residentWorkspace.directory, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
            env: pesWorkerEnvironment(worker.executable, residentWorkspace.directory, session.calculation.threads, process.platform),
          });
          entry = { child, workspace: residentWorkspace, owner: session.owner, documentId: session.identity.documentId, ready: true, stderr: '' };
          entry.closed = new Promise(resolve => { entry.resolveClosed = resolve; });
          attachChild(entry, child);
        } catch (error) {
          await cleanTaskDirectory(residentWorkspace.directory, fs);
          throw error;
        }
      } else {
        assert(preparedDirectory === entry.workspace.directory, 'FINGERTIP_PREPARE: 工作目录不匹配。');
      }
      Object.assign(entry, { key, potential, preparationKey: preparationKey(session.owner, session.identity.documentId, session.calculation),
        resident: true, releaseNet: session.releaseNet });
      session.releaseNet = undefined;
      lanes.set(key, entry);
      residentWorkers.add(entry);
    } else {
      assert(!entry.retiring && !entry.closing && !entry.session && entry.child.exitCode == null && entry.child.signalCode == null,
        'FINGERTIP_RUNTIME: 常驻进程已关闭或正在使用。');
    }
    session.lane = entry;
    session.child = entry.child;
    session.reader = entry.reader;
    entry.session = session;
    // On installed Windows the native job launcher is the worker's parent.
    const parentPid = isWindowsJobChild(entry.child) ? entry.child.pid : process.pid;
    write(session, 'init', { request: session.request, calculation: session.calculation, runtime, workspace: directory,
      resident: { workspace: entry.workspace.directory, parentPid } });
  }

  function write(session, command, payload) {
    session.child.stdin.write(JSON.stringify({ schema: SCHEMA, command,
      ...(session.lane && command !== 'init' && session.identity), ...payload }) + '\n');
  }

  function controlFailure(session, error) {
    session.failure ??= error;
    if (!session.child || session.finalizing || session.termination) return;
    session.termination = Promise.resolve().then(() => terminate(session.child))
      .catch(terminationError => report('FINGERTIP_TERMINATE_FAILED', terminationError.message));
  }

  function dispatchStep(session, step) {
    session.inFlight = step.sequence;
    write(session, 'step', { step });
  }

  function dispatchPendingStep(session) {
    if (!session.pendingStep || session.inFlight !== undefined || session.failure || session.stopMode === 'cancel') return;
    const step = session.pendingStep;
    session.pendingStep = undefined;
    dispatchStep(session, step);
    if (session.drainRequested) write(session, 'stop', { drain: true });
  }

  function observe(session, packet) {
    if (session.failure) return;
    assert(plain(packet) && packet.schema === SCHEMA && !session.terminal &&
      identityFields.every(key => packet[key] === session.identity[key]), packet?.frame?.relaxationStage === 'release'
      ? 'FINGERTIP_OUTPUT: 松手优化帧与本次运行不匹配。'
      : 'FINGERTIP_OUTPUT: 工作进程回执与本次运行不匹配。');
    const { event, backend, message, provenance, restart, errorCode } = packet;
    assert((backend === undefined || typeof backend === 'string') &&
      (message === undefined || typeof message === 'string'), 'FINGERTIP_OUTPUT: 工作进程状态无效。');
    if (restart !== undefined) {
      assert(terminalEvents.has(event), 'FINGERTIP_OUTPUT: 非终态回执中包含续算状态。');
      validateRestart(restart, session.request.operation, session.ids.size, 'FINGERTIP_OUTPUT: 工作进程返回的续算积分状态无效。');
    }
    if (provenance !== undefined) {
      assert(plain(provenance), 'FINGERTIP_OUTPUT: 计算来源回执无效。');
      validateData(provenance, 'FINGERTIP_OUTPUT: 计算来源回执无效。');
    }
    const evidence = { ...(backend ? { backend } : {}), ...(provenance ? { provenance } : {}) };
    if (event === 'frame') {
      const frame = decodeFrameCoordinates(packet.frame, session.ids.size);
      if (!validateFrame(frame, session)) return;
      session.nextFrame++;
      if (session.request.operation !== 'finger' || session.stopMode !== 'cancel') publishFrame(session, frame);
      if (frame.stepSequence !== undefined && frame.relaxationStage !== 'release') dispatchPendingStep(session);
    } else if (event === 'ready') {
      assert(!session.ready, 'FINGERTIP_OUTPUT: 重复的工作进程就绪回执。');
      session.ready = true;
      send(session, 'ready', { ...evidence, resourceGrant: session.release.resources });
    } else {
      assert(terminalEvents.has(event), 'FINGERTIP_OUTPUT: 未知的工作进程事件。');
      assert(errorCode === undefined || event === 'failed' && typeof errorCode === 'string'
        && errorCode.length > 0 && errorCode.length <= 128, 'FINGERTIP_OUTPUT: 工作进程错误代码无效。');
      assert(event !== 'completed' || (session.ready && session.nextFrame > 0 && session.inFlight === undefined),
        'FINGERTIP_OUTPUT: 工作进程未提供已确认的完整运行结果。');
      assert(event !== 'stopped' || session.stopMode !== 'drain' || (!session.pendingStep && session.inFlight === undefined),
        'FINGERTIP_OUTPUT: 松手前的最后位移目标未被工作进程确认。');
      flushFrames(session);
      session.terminal = { type: event, ...(message ? { message } : {}), ...(errorCode ? { errorCode } : {}),
        ...evidence, ...(restart ? { restart } : {}) };
      if (packet.residentIdle === true) {
        assert(session.lane && event !== 'failed', 'FINGERTIP_OUTPUT: 无效的常驻进程空闲回执。');
        void finalize(session, 0, undefined, true);
      }
    }
  }

  async function finalize(session, code, signal, residentIdle = false) {
    if (session.finalizing) return;
    session.finalizing = true;
    session.pendingStep = undefined;
    flushFrames(session);
    session.preparation?.abort.abort();
    let result = session.terminal;
    if (!residentIdle && !session.failure && session.child && session.reader?.incomplete()) {
      session.failure = new Error('FINGERTIP_OUTPUT: 工作进程回执未完整写出。');
    }
    if (!session.child && session.stopMode && !session.failure) result = { type: 'stopped' };
    if (!session.failure && (!result || session.child && code !== 0 && result.type !== 'failed')) {
      const suffix = session.stderr?.trim() || [code, signal].filter(value => value != null).join(', ');
      session.failure = new Error('FINGERTIP_RUNTIME: 工作进程结束时未确认科学终态。' + (suffix ? '\n' + suffix : ''));
    }
    const releases = await Promise.allSettled([session.termination,
      Promise.resolve().then(() => session.releaseNet?.()),
      Promise.resolve().then(() => session.release?.()),
    ]);
    const rejected = releases.find(release => release.status === 'rejected');
    if (rejected) session.failure ??= rejected.reason;
    if (session.workspace) {
      try {
        await checkDirectory(jobRoot, rootIdentity, fs);
        await checkDirectory(session.workspace.directory, session.workspace.identity, fs);
        if (session.failure || result?.type === 'failed') {
          await fs.writeFile(path.join(session.workspace.directory, 'run-diagnostics.json'), JSON.stringify({
            identity: session.identity, method: session.calculation.method, sourceKey: session.request.sourceKey,
            sourceRevision: session.request.sourceRevision, taskId: session.request.taskId, resourceGrant: session.release?.resources,
            validFrames: session.nextFrame, code, signal, stderr: session.stderr,
            message: session.failure ? String(session.failure.message ?? session.failure) : result?.message,
          }) + '\n', { flag: 'wx' });
        } else {
          await cleanTaskDirectory(session.workspace.directory, fs);
        }
      } catch (error) { report('FINGERTIP_WORKSPACE_RETAINED', error.message); }
    }
    sessions.delete(session.key);
    if (session.lane?.session === session) {
      session.lane.session = undefined;
      if (session.failure || result?.type === 'failed') session.lane.failure = {
        identity: session.identity, method: session.calculation.method,
        message: session.failure ? String(session.failure.message ?? session.failure) : result?.message,
      };
      if (!residentIdle && session.lane.closing) await closeLane(session.lane);
      else if (session.lane.retiring || session.failure && residentIdle) void retireLane(session.lane);
    }
    const { type, ...payload } = session.failure ? { type: 'failed', message: String(session.failure.message ?? session.failure) } : result;
    send(session, type, payload);
    session.resolveFinished();
    session.preparation?.resolveClosed();
  }

  async function start(owner, raw, assertCurrent) {
    assert(!disposed && index(owner) && !closedOwners.has(owner), 'FINGERTIP_RUNTIME: 运行窗口不可用。');
    const defaultDevice = raw?.level?.device == null && NET_METHODS.includes(raw?.level?.method)
      ? await defaultNetDevice() : undefined;
    assert(!disposed && !closedOwners.has(owner), 'FINGERTIP_RUNTIME: 运行窗口不可用。');
    const accepted = validatedStart(raw, defaultDevice), key = keyFor(owner, accepted.identity);
    assert(!sessions.has(key), 'FINGERTIP_RUNTIME: 此运行仍由工作进程持有。');
    const resident = accepted.request.operation === 'finger' && accepted.identity.gestureId !== undefined;
    if (resident) assert(![...sessions.values()].some(entry => entry.resident && entry.owner === owner &&
      entry.identity.documentId === accepted.identity.documentId), 'FINGERTIP_BUSY: 请等同文档的指尖手势结束。');
    const frameBatchLimit = Math.max(1, Math.min(FRAME_BATCH_MAX_COUNT,
      Math.floor(FRAME_BATCH_COORDINATE_BYTES / (accepted.ids.size * 24))));
    const session = { ...accepted, key, owner, resident, abort: new AbortController(), nextFrame: 0, lastStep: -1, stderr: '', frameBatchLimit };
    session.finished = new Promise(resolve => { session.resolveFinished = resolve; });
    sessions.set(key, session);
    const { signal } = session.abort;
    try {
      assertCurrent();
      // Await even a grant that arrives after cancellation, so stop waits for its release.
      const release = await admit(owner, session.calculation, { signal });
      assert(typeof release === 'function', 'FINGERTIP_RUNTIME: 缺少计算资源释放接口。');
      session.release = release;
      const actual = release.resources;
      assert(Number.isSafeInteger(actual?.threads) && actual.threads > 0 &&
        Number.isSafeInteger(actual.memoryBudgetBytes) && actual.memoryBudgetBytes > 0, 'FINGERTIP_RUNTIME: 缺少本次计算的资源授予。');
      session.calculation.threads = actual.threads;
      session.calculation.memoryBudgetBytes = actual.memoryBudgetBytes;
      signal.throwIfAborted();
      const { worker, runtime } = await hostRuntime(session, signal);
      verifiedWorker(worker);
      signal.throwIfAborted();
      if (resident) {
        await startResident(session, worker, runtime, assertCurrent);
        return;
      }
      let directory = await takePreparation(session, worker, assertCurrent);
      if (!directory) {
        signal.throwIfAborted();
        session.workspace = await createWorkspace();
        ({ directory } = session.workspace);
        await checkDirectory(jobRoot, rootIdentity, fs);
        await checkDirectory(directory, session.workspace.identity, fs);
        signal.throwIfAborted();
        assertCurrent();
        const child = session.child = spawn(worker.executable, worker.args, {
          cwd: directory, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
          env: pesWorkerEnvironment(worker.executable, directory, actual.threads, process.platform),
        });
        attachChild({ session }, child);
      }
      write(session, 'init', { request: session.request, calculation: session.calculation, runtime, workspace: directory });
    } catch (error) {
      if (session.child) controlFailure(session, error);
      else {
        if (!session.stopMode || !signal.aborted) session.failure = error;
        await finalize(session);
      }
    }
  }

  function step(owner, raw, input) {
    const identity = readIdentity(raw);
    const session = sessions.get(keyFor(owner, identity));
    assert(session && sameIdentity(identity, session.identity) && session.request.operation === 'finger',
      'FINGERTIP_BUSY: 请等当前位移步结束。');
    // A queued pointer message cannot extend a gesture after its finish request.
    if (session.stopMode || session.terminal || session.finalizing) return;
    assert(session.ready && !session.failure, 'FINGERTIP_BUSY: 指尖运行尚未就绪。');
    const next = validatedStep(input, session);
    session.lastStep = next.sequence;
    try {
      if (session.inFlight === undefined) dispatchStep(session, next);
      else {
        const notify = session.pendingStep === undefined;
        session.pendingStep = next;
        if (notify) write(session, 'pointer-pending', {});
      }
    }
    catch (error) { controlFailure(session, error); }
  }

  function stopSession(session, mode) {
    if (!session.finalizing && !session.terminal && session.stopMode !== 'cancel' && session.stopMode !== mode) {
      if (mode === 'drain') session.drainRequested = true;
      session.stopMode = mode;
      if (mode === 'cancel') session.pendingStep = undefined;
      if (!session.child) session.abort.abort();
      else if (!session.pendingStep) {
        try { write(session, 'stop', { drain: mode === 'drain' }); }
        catch (error) { controlFailure(session, error); }
      }
    }
    return session.finished;
  }

  function stop(owner, raw, drain = false) {
    const identity = readIdentity(raw);
    const session = sessions.get(keyFor(owner, identity));
    return session && sameIdentity(identity, session.identity) ? stopSession(session, drain ? 'drain' : 'cancel') : Promise.resolve();
  }

  function invalidatePreparation() {
    return Promise.all([...preparations].map(entry => discardPreparation(entry)).concat(
      [...lanes.values()].filter(entry => !entry.session).map(entry => retireLane(entry))));
  }

  function retire(owner, documentId) {
    const owned = entry => entry.owner === owner && entry.documentId === documentId;
    return Promise.all([...residentWorkers].filter(owned).map(entry => retireLane(entry)).concat(
      [...preparations].filter(owned).map(entry => discardPreparation(entry)),
      [...sessions.values()].filter(session => session.owner === owner && session.identity.documentId === documentId &&
        session.request.operation === 'finger').map(session => stopSession(session, 'cancel'))));
  }

  function closeDocument(owner, documentId) {
    const pending = [retire(owner, documentId)];
    return Promise.all([...pending, ...[...sessions.values()]
      .filter(session => session.owner === owner && session.identity.documentId === documentId)
      .map(session => stopSession(session, 'cancel'))]);
  }

  function closeOwner(owner) {
    closedOwners.add(owner);
    for (const entry of preparations) if (entry.owner === owner) void discardPreparation(entry);
    for (const session of sessions.values()) if (session.owner === owner) {
      session.ownerClosed = true;
      flushFrames(session);
      stopSession(session, 'cancel');
    }
    for (const entry of residentWorkers) if (entry.owner === owner) void retireLane(entry);
    return settle(owner);
  }

  function settle(owner) {
    const pending = [...preparations].filter(entry => owner === undefined || entry.owner === owner).map(entry => entry.closed);
    pending.push(...[...residentWorkers].filter(entry => (entry.retiring || entry.closing) &&
      (owner === undefined || entry.owner === owner)).map(entry => entry.closed));
    return Promise.all([...pending, ...[...sessions.values()].filter(session => owner === undefined || session.owner === owner)
      .map(session => session.finished)]);
  }

  function dispose() {
    disposed = true;
    void invalidatePreparation();
    for (const session of sessions.values()) stopSession(session, 'cancel');
    for (const entry of residentWorkers) void retireLane(entry);
  }

  function workerCount() {
    return [...preparations, ...residentWorkers].filter(entry => entry.child && !entry.finished &&
      entry.child.exitCode == null && entry.child.signalCode == null).length;
  }

  return { start, step, stop, prepare, retire, invalidatePreparation, closeDocument, closeOwner, dispose, settle, workerCount,
    activeCount: () => sessions.size };
}

module.exports = { createFingertipHost };
