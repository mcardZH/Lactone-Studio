'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { pythonEnvironment: portableEnvironment } = require('./python-environment.cjs');
const { isolatedPythonArgs } = require('./python-spawn.cjs');
const { requiresResidentLibrary, usesFixedCellTblite } = require('./pes-security.cjs');
const { resolveMdTblite } = require('./current-runtime.cjs');
const defaultLockPath = path.join(__dirname, 'packaging', 'pes-runtime.lock.json');
const defaultLock = require(defaultLockPath);
const SUPPORTED_POSIX_PES_PLATFORMS = new Set(['darwin-arm64', 'darwin-x64', 'linux-x64']);
const digests = new Map();

function loadPesLock(platformId) {
  if (platformId === 'win32-x64') {
    return { lockPath: defaultLockPath, lock: JSON.parse(fs.readFileSync(defaultLockPath, 'utf8')) };
  }
  if (!SUPPORTED_POSIX_PES_PLATFORMS.has(platformId)) {
    throw new Error(`The bundled PES runtime is not supported on ${platformId}`);
  }
  const lockPath = path.join(__dirname, 'packaging', `pes-runtime.${platformId}.lock.json`);
  if (!fs.existsSync(lockPath)) {
    throw new Error(`PES_RUNTIME_NOT_STAGED: 当前平台（${platformId}）尚未安装内置 PES 势能面探索原生运行时（xtb 6.8.0 + libxtb），将在下一阶段提供。`);
  }
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  if (lock.platform && lock.platform !== platformId) {
    throw new Error(`PES runtime lock platform mismatch: expected ${platformId}`);
  }
  return { lockPath, lock };
}

function digest(file) {
  const signature = stat => JSON.stringify([stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
  const initial = signature(fs.statSync(file));
  const previous = digests.get(file);
  if (previous?.signature === initial) return previous.value;
  const handle = fs.openSync(file, 'r');
  try {
    if (signature(fs.fstatSync(handle)) !== initial) throw new Error('PES runtime member changed before reading');
    const value = crypto.createHash('sha256').update(fs.readFileSync(handle)).digest('hex');
    if (signature(fs.fstatSync(handle)) !== initial) throw new Error('PES runtime member changed during reading');
    digests.set(file, { signature: initial, value });
    return value;
  } finally {
    fs.closeSync(handle);
  }
}

function pythonEnvironment(executable, platform = process.platform) {
  const python = path.dirname(executable);
  if (platform === 'win32') {
    const environment = portableEnvironment(executable);
    const inheritedPython = /^(?:python|conda_|_conda_|_ce_conda$|_ce_m$|virtual_env$|electron_run_as_node$)/i;
    for (const name of Object.keys(environment)) {
      if (inheritedPython.test(name)) delete environment[name];
    }
    return environment;
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:PATH$|CONDA_|_CONDA_|VIRTUAL_ENV$|PYTHON|_PYTHON_|_CE_CONDA$|_CE_M$|DYLD_|LD_|RDBASE$|ELECTRON_RUN_AS_NODE$)/i.test(key)));
  env.PATH = [python, '/usr/bin', '/bin'].join(path.delimiter);
  const libPaths = [path.resolve(python, '..', 'lib'), python, ...(platform === 'darwin' ? ['/usr/lib'] : [])].join(path.delimiter);
  if (platform === 'darwin') env.DYLD_FALLBACK_LIBRARY_PATH = libPaths;
  else env.LD_LIBRARY_PATH = libPaths;
  return env;
}

function pesWorkerEnvironment(executable, cwd, threads, platform = process.platform) {
  return { ...pythonEnvironment(executable, platform), PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1', OMP_NUM_THREADS: String(threads),
    OMP_MAX_ACTIVE_LEVELS: '1', OMP_DYNAMIC: 'FALSE', OPENBLAS_NUM_THREADS: String(threads), MKL_NUM_THREADS: String(threads),
    MPLCONFIGDIR: path.join(cwd, 'mpl-cache'), NUMBA_CACHE_DIR: path.join(cwd, 'numba-cache') };
}

function ownedMember(root, relative) {
  const displacement = typeof relative === 'string' ? path.relative(root, path.resolve(root, relative)) : '..';
  if (typeof relative !== 'string' || !relative || path.isAbsolute(relative)
    || path.isAbsolute(displacement) || displacement.split(path.sep).includes('..')) {
    throw new Error('PES runtime member escaped its declared location');
  }
  const member = path.join(root, relative);
  const identity = fs.lstatSync(member);
  const actual = fs.realpathSync.native(member);
  if (!identity.isFile() || path.relative(member, actual) !== '') {
    throw new Error('PES runtime member escaped its declared location');
  }
  return member;
}

function resolveResidentLibrary(root, declaration = defaultLock.residentLibrary, expectedPlatform = 'win32-x64') {
  const displacement = typeof declaration?.subdirectory === 'string'
    ? path.relative(root, path.resolve(root, declaration.subdirectory)) : '..';
  if (!declaration || typeof declaration.subdirectory !== 'string' || !declaration.subdirectory
    || path.isAbsolute(declaration.subdirectory)
    || path.isAbsolute(displacement) || displacement.split(path.sep).includes('..')) {
    throw new Error('The resident PES library is not declared in this runtime lock');
  }
  const libraryRoot = path.resolve(root, declaration.subdirectory);
  const manifestPath = ownedMember(libraryRoot, declaration.manifestPath);
  if (!/^[a-f0-9]{64}$/.test(declaration.manifestSha256 ?? '') || digest(manifestPath) !== declaration.manifestSha256) {
    throw new Error('PES resident library manifest identity changed');
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.schema !== declaration.schema || manifest.platform !== expectedPlatform
    || !Array.isArray(manifest.files)) throw new Error('PES resident library manifest is invalid');
  // The worker verifies the full native closure at load. The host rechecks the
  // small set of members that may be reopened for every task.
  const fallbackDirectory = manifest.parameterDirectory ?? 'data';
  const additional = [['gfn0', 'param_gfn0-xtb.txt'], ['gfnff', '.param_gfnff.xtb']]
    .map(([method, filename]) => manifest.parameters?.[method] ?? `${fallbackDirectory}/${filename}`)
    .filter(relative => manifest.files.some(entry => entry.path === relative));
  for (const relative of [manifest.libraryRelativePath, manifest.parameters?.gfn1, manifest.parameters?.gfn2, ...additional]) {
    const entry = manifest.files.find(row => row.path === relative);
    const member = ownedMember(libraryRoot, relative);
    if (!entry || !/^[a-f0-9]{64}$/.test(entry.sha256 ?? '') || fs.statSync(member).size !== entry.bytes
      || digest(member) !== entry.sha256) throw new Error('PES resident library or parameter identity changed');
  }
  return { libxtbRoot: libraryRoot, libxtbManifestSha256: declaration.manifestSha256 };
}

function pesRuntimeRoot({ packaged, resourcesPath, appPath, platform = process.platform, arch = process.arch }) {
  const platformId = `${platform}-${arch}`;
  const { lockPath, lock } = loadPesLock(platformId);
  const parent = packaged ? resourcesPath : appPath;
  if (typeof parent !== 'string' || !path.isAbsolute(parent)) {
    throw new Error('PES runtime requires an absolute application location');
  }
  return {
    root: path.join(parent, packaged ? lock.subdirectory : lock.developmentRoot),
    lockPath,
    lock,
    platformId
  };
}

function resolveMdResidentLibrary(location, request) {
  if (request?.solvation?.model === 'delta-alpb') {
    const worker = resolvePesRuntime({ ...location, request });
    if (!worker.libxtbRoot) throw new Error(worker.libxtbError || 'Δ-ALPB 常驻 xTB 运行环境不可用。');
    return { libxtbRoot: worker.libxtbRoot, libxtbManifestSha256: worker.libxtbManifestSha256,
      deltaAlpbWorker: worker.deltaAlpbWorker };
  }
  const { root, lock, platformId } = pesRuntimeRoot(location);
  return resolveResidentLibrary(root, lock.residentLibrary, platformId);
}

function resolvePesRuntime({ request, fingertip = false, ...location }) {
  const { root, lockPath, lock, platformId } = pesRuntimeRoot(location);
  try {
    const manifest = JSON.parse(fs.readFileSync(ownedMember(root, 'runtime.json'), 'utf8'));
    if (manifest.schema !== lock.schema || manifest.lockSha256 !== digest(lockPath)) {
      throw new Error('The runtime manifest belongs to another dependency lock');
    }
    const executable = ownedMember(root, lock.entrypoints.python);
    const bootstrap = ownedMember(root, lock.entrypoints.bootstrap);
    const workerKey = fingertip ? 'fingertipWorker' : 'worker';
    const workerPath = lock.entrypoints[workerKey];
    const worker = ownedMember(root, workerPath);
    const workerMember = fingertip ? manifest.members?.find(entry => entry.path === workerPath) : undefined;
    if (fingertip && (!workerMember || workerMember.bytes !== fs.statSync(worker).size)) {
      throw new Error('The fingertip worker is absent from the PES runtime member manifest');
    }
    const entrypointIdentities = [
      ['python', executable, lock.pythonSha256],
      ['bootstrap', bootstrap, lock.bootstrapSha256],
      [workerKey, worker, fingertip ? workerMember.sha256 : manifest.entrypointSha256?.worker],
    ];
    for (const [name, file, expected] of entrypointIdentities) {
      if (typeof expected !== 'string' || digest(file) !== expected) {
        throw new Error(`PES runtime ${name} identity changed`);
      }
    }
    const resolved = { executable, args: isolatedPythonArgs(bootstrap, fingertip ? '--fingertip-worker' : '--pes-worker'), bootstrap, cwd: root,
      workerIdentity: entrypointIdentities.map(([, , expected]) => expected).join(':') };
    if (request?.parameters?.solverOnly === true) return resolved;
    if (request?.solvation?.model === 'delta-alpb') resolved.deltaAlpbWorker = { executable, bootstrap };
    if (requiresResidentLibrary(request)) {
      try { Object.assign(resolved, resolveResidentLibrary(root, lock.residentLibrary, platformId)); }
      catch (error) { resolved.libxtbError = error.message; }
    }
    if (usesFixedCellTblite(request)) {
      try { resolved.tblite = resolveMdTblite(location); }
      catch (error) { resolved.tbliteError = error.message; }
    }
    return resolved;
  } catch (error) {
    throw new Error(`The bundled PES runtime is unavailable: ${error.message}`, { cause: error });
  }
}

let background, nextResolution = 0;
const resolutions = new Map();

function failResolutions(worker, error) {
  if (background !== worker) return;
  background = undefined;
  for (const { reject } of resolutions.values()) reject(error);
  resolutions.clear();
}

function runtimeResolver() {
  if (background) return background;
  const worker = new Worker(__filename, { workerData: { esPesRuntimeResolver: true } });
  background = worker;
  worker.on('message', ({ id, value, error }) => {
    if (background !== worker) return;
    const pending = resolutions.get(id);
    if (!pending) return;
    resolutions.delete(id);
    if (error === undefined) pending.resolve(value);
    else {
      const failure = new Error(error.message);
      if (error.code !== undefined) failure.code = error.code;
      pending.reject(failure);
    }
    if (!resolutions.size) worker.unref();
  });
  worker.on('error', error => failResolutions(worker, error));
  worker.on('exit', () => failResolutions(worker, new Error('PES runtime resolver exited before verification completed')));
  return worker;
}

function resolveInWorker(operation, payload) {
  return new Promise((resolve, reject) => {
    const worker = runtimeResolver(), id = ++nextResolution;
    resolutions.set(id, { resolve, reject });
    worker.ref();
    try { worker.postMessage({ id, operation, payload }); }
    catch (error) {
      resolutions.delete(id);
      if (!resolutions.size) worker.unref();
      reject(error);
    }
  });
}

function resolvePesRuntimeAsync({ request, fingertip = false, packaged, resourcesPath, appPath }) {
  // The resolver only inspects backend/method flags. Do not copy a trajectory,
  // the current geometry or untrusted user buffers into this worker.
  const { method, operation, parameters, solvation, structure } = request;
  const payload = { fingertip, packaged, resourcesPath, appPath, request: {
    method, operation,
    parameters: { solverOnly: parameters?.solverOnly, policyVersion: parameters?.policyVersion,
      executionProfile: parameters?.executionProfile },
    solvation: { model: solvation?.model },
    structure: { cell: { pbc: structure?.cell?.pbc } },
  } };
  return resolveInWorker('pes', payload);
}

async function resolvePesXtbRuntimeAsync({ packaged, resourcesPath, appPath, method, operation, periodic, signal }) {
  if (!packaged || method === 'gxtb') throw new Error('Background PES xTB resolution requires a bundled method');
  signal?.throwIfAborted();
  const runtime = await resolveInWorker('pes-xtb', { packaged, resourcesPath, appPath, method, operation, periodic });
  signal?.throwIfAborted();
  return runtime;
}

function closePesRuntimeResolver() {
  const worker = background;
  if (!worker) return;
  failResolutions(worker, new Error('PES runtime resolver is closing'));
  return worker.terminate();
}

if (!isMainThread && workerData?.esPesRuntimeResolver === true) {
  parentPort.on('message', async ({ id, operation, payload }) => {
    try {
      let value;
      if (operation === 'pes') value = resolvePesRuntime(payload);
      else if (operation === 'pes-xtb') {
        // Keep signature verification, native inventory, variant and engine
        // identity checks in the same route as normal bundled xTB.
        value = await require('./xtb-runtime.cjs').xtbRuntime(payload);
      } else throw new Error('Unknown background PES runtime operation');
      parentPort.postMessage({ id, value });
    } catch (error) { parentPort.postMessage({ id, error: { message: error.message, code: error.code } }); }
  });
}

module.exports = { pythonEnvironment, pesWorkerEnvironment, resolvePesRuntime, resolvePesRuntimeAsync, resolvePesXtbRuntimeAsync,
  resolveResidentLibrary, resolveMdResidentLibrary, closePesRuntimeResolver };
