'use strict';

const { randomBytes } = require('node:crypto');
const { addAbortListener } = require('node:events');
const { createReadStream, existsSync } = require('node:fs');
const { lstat, realpath } = require('node:fs/promises');
const { createConnection } = require('node:net');
const { freemem } = require('node:os');
const { dirname, isAbsolute, join, relative, toNamespacedPath } = require('node:path');
const { createInterface } = require('node:readline');
const { StringDecoder } = require('node:string_decoder');
const { setImmediate: yieldTurn } = require('node:timers/promises');
const { METHODS, PERIODIC_METHODS, createNetModelRegistry, NetError } = require('./net-model-registry.cjs');
const { pythonEnvironment } = require('./pes-runtime.cjs');
const { isolatedPythonArgs } = require('./python-spawn.cjs');
const { installationPaths, ordinaryPathSpelling, requireOrdinary } = require('./net-install-paths.cjs');
const { holdStoragePaths, tryAcquireStorageMutation } = require('./storage-activity.cjs');
const { defaultNetDevice, readCpuResources } = require('./cpu-resources.cjs');

const GPU_BATCH_MODELS = new Set(['aimnet2', 'aimnet2-nse', 'aimnet2-rxn', 'orb-v3-omat', 'mace-mh1-omat-pbe', 'mace-mh1-oc20']);
const CPU_BATCH_MODELS = new Set(['aimnet2']);
const GPU_SHORT_STAGE_ATOM_LIMITS = new Map([['aimnet2', 80], ['orb-v3-omat', 8]]);
const COMPACT_SHA256 = 'f1983178f6987a74870044b9077d9f49bd5138aab532765841dabe0b3bf19b2d';
const CUDA_CONTEXT_LOST = 'PES_NET_DEVICE_LOST';
const BROKER_STALLED = 'PES_NET_BROKER_STALLED';
const BROKER_STARTUP_TIMEOUT_MS = 30_000;
const BROKER_CANCEL_GRACE_MS = 1500;
const PREWARM_MIN_FREE_RAM = 3 * 2 ** 30;
const PREWARM_TIMEOUT_MS = 45_000;
const RUNTIME_FILES_TIMEOUT_MS = 2500;
const MIB = 2 ** 20;
const PREWARM_TORCH_COMMON_FILES = [
  'torch/__init__.py', 'torch/version.py', 'torch/nn/__init__.py', 'torch/_dynamo/__init__.py',
  'numpy/__init__.py', 'scipy/__init__.py', 'ase/__init__.py',
];
function platformTorchLibFiles(platform = process.platform) {
  if (platform === 'win32') return ['torch/lib/c10.dll', 'torch/lib/torch_python.dll', 'torch/lib/torch_cpu.dll'];
  if (platform === 'darwin') return ['torch/lib/libc10.dylib', 'torch/lib/libtorch_python.dylib', 'torch/lib/libtorch_cpu.dylib'];
  return ['torch/lib/libc10.so', 'torch/lib/libtorch_python.so', 'torch/lib/libtorch_cpu.so'];
}
const PREWARM_TORCH_FILES = [...PREWARM_TORCH_COMMON_FILES, ...platformTorchLibFiles(process.platform)];
const PREWARM_BACKEND_FILES = {
  aimnet: ['aimnet/__init__.py', 'aimnet/calculators/calculator.py', 'aimnet/config.py'],
  'mace-torch': ['mace/__init__.py', 'mace/calculators/mace.py', 'mace/tools/__init__.py', 'mace/tools/train.py'],
  'orb-models': ['orb_models/__init__.py', 'orb_models/forcefield/pretrained.py',
    'orb_models/forcefield/inference/calculator.py', 'orb_models/forcefield/inference/d3_model.py'],
  upet: ['upet/__init__.py', 'upet/_models.py', 'upet/ase/__init__.py', 'upet/ase/calculator.py', 'metatomic_ase/_neighbors.py'],
};
function isNetMethod(method) { return METHODS.has(method); }
function usesNetCpuCorrection(request) {
  return (request.netSolvation ?? request.solvation)?.model === 'delta-alpb' ||
    Boolean(request.dispersion && request.dispersion.enabled !== false);
}
function netResourceCapability(request) {
  if ((request.parameters?.device ?? request.device) === 'gpu' && !usesNetCpuCorrection(request)) {
    return { maxThreads: 1, reason: 'GPU 求值使用单个 CPU 提交线程' };
  }
}
function resolvedNetModel(method, multiplicity) {
  if (method === 'aimnet2-auto') return multiplicity > 1 ? 'aimnet2-nse' : 'aimnet2';
  const entry = METHODS.get(method);
  return entry?.scope === 'molecule' ? entry.asset.assetId : method;
}
function netCandidateConcurrency(options, structure, stageTotal) {
  const multiplicity = structure?.multiplicity ?? options?.multiplicity ?? ((options?.uhf ?? 0) + 1);
  const model = resolvedNetModel(options?.method, multiplicity);
  const ready = Number.isSafeInteger(stageTotal) && stageTotal > 0 ? stageTotal : Infinity;
  if (options?.device === 'cpu') return CPU_BATCH_MODELS.has(model) ? Math.min(4, ready) : 1;
  if (!GPU_BATCH_MODELS.has(model)) return 1;
  if ([1, 2, 4, 8].includes(options?.netGpuBatchLimit)) return Math.min(options.netGpuBatchLimit, ready);
  // Packaged eight-candidate, four-step runs were faster with one driver
  // (AIMNet2: 0.96/3.91 s, periodic ORB: 1.43/3.42 s). Use the same short
  // work range for those measured model sizes. The solver owns every step.
  const steps = options?.maxSteps, atoms = structure?.atoms?.length;
  if (atoms > 0 && atoms <= GPU_SHORT_STAGE_ATOM_LIMITS.get(model)
    && Number.isSafeInteger(steps) && steps > 0 && ready * (steps + 1) <= 40) return 1;
  return Math.min(8, ready);
}

function netCandidateResources(resources, options, structure, stageTotal) {
  const parallelism = netCandidateConcurrency(options, structure, stageTotal);
  if (!usesNetCpuCorrection(options)) return { ...resources, netBatchParallelism: parallelism };
  const netBatchParallelism = Math.min(resources.threads, parallelism);
  const threads = Math.floor(resources.threads / netBatchParallelism);
  return { ...resources, threads, netBatchParallelism,
    ...(threads < resources.threads ? { threadLimitReason: '并发候选共用本阶段的 CPU 修正线程预算' } : {}) };
}

function waitForBroker(ready, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = addAbortListener(signal, () => {
      abort[Symbol.dispose]();
      reject(signal.reason);
    });
    void ready.then(resolve, reject).finally(() => abort[Symbol.dispose]());
  });
}

function retireBroker(entry) {
  if (entry.retiring || entry.stopped) return;
  entry.retiring = true;
  entry.child.kill('SIGKILL');
}

function netWorkerEnvironment(python, platform = process.platform) {
  const env = pythonEnvironment(python, platform);
  // An owned QA runner can move compilation into its private scratch even
  // when a portable window has its own default worker paths.
  for (const [setting, names] of [
    ['SCIYUE_QA_NET_TEMP', ['TEMP', 'TMP']],
    ['SCIYUE_QA_NET_WARP', ['WARP_CACHE_PATH']],
  ]) {
    const directory = env[setting];
    if (!directory) continue;
    if (!isAbsolute(directory)) throw new Error('NET QA 路径必须为绝对路径。');
    requireOrdinary(directory, true);
    for (const name of names) env[name] = directory;
  }
  return env;
}

async function prefetchRuntimeFiles(weight, signal, availableMemory, platform = process.platform) {
  // A CUDA-linked Torch import can load the driver even if the devices are
  // masked. Raw file reads warm the OS cache without mapping any DLL.
  const { pythonPaths, runtimeRoot, family, backend, pythonSitePackages } = weight;
  let roots = pythonPaths;
  if (!roots) {
    if (runtimeRoot && existsSync(join(runtimeRoot, 'common'))) {
      roots = [family, ...(family === 'pet' ? ['aimnet'] : []), 'common'].map(name => join(runtimeRoot, name));
    } else if (pythonSitePackages) {
      roots = Array.isArray(pythonSitePackages) ? pythonSitePackages : [pythonSitePackages];
    } else {
      return { state: 'deferred', reason: 'files-unavailable' };
    }
  }
  const torchFiles = [...PREWARM_TORCH_COMMON_FILES, ...platformTorchLibFiles(platform)];
  const names = [...(PREWARM_BACKEND_FILES[backend] ?? []), ...torchFiles].flatMap(name => {
    if (!name.endsWith('.py')) return [name];
    const slash = name.lastIndexOf('/');
    return [name, name.slice(0, slash + 1) + '__pycache__/' + name.slice(slash + 1, -3) + '.cpython-312.pyc'];
  });
  let bytesRead = 0, filesRead = 0;
  for (const name of names) {
    for (const directory of roots) {
      signal.throwIfAborted();
      const file = join(directory, name);
      let size;
      try {
        const ordinary = ordinaryPathSpelling(file);
        const location = toNamespacedPath(ordinary);
        const stat = await lstat(location);
        if (!stat.isFile() || stat.isSymbolicLink() || relative(ordinary, ordinaryPathSpelling(await realpath(location)))) {
          throw new Error('NET 安装位置经过链接或不属于预定目录。');
        }
        size = stat.size;
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      signal.throwIfAborted();
      if (!size) break;
      if (availableMemory() < PREWARM_MIN_FREE_RAM) return { state: 'deferred', reason: 'system-memory' };
      const isTorchCpu = name.endsWith('torch_cpu.dll') || name.endsWith('libtorch_cpu.dylib') || name.endsWith('libtorch_cpu.so');
      const maxBytes = (isTorchCpu ? 24 : 8) * MIB;
      const count = Math.min(size, maxBytes, 40 * MIB - bytesRead);
      for await (const block of createReadStream(file, { signal, end: count - 1 })) bytesRead += block.length;
      filesRead++;
      await yieldTurn(undefined, { signal });
      break;
    }
    if (bytesRead === 40 * MIB) break;
  }
  return filesRead ? { state: 'ready', mode: 'runtime-files', bytesRead, filesRead }
    : { state: 'deferred', reason: 'files-unavailable' };
}

function createNetRuntime({ root, managedRoot, cacheRoot, python, pythonError, spawn, importManagedWeight, report = () => {}, worker = join(__dirname, 'chemistry/pes_net_worker.py'),
  chemistryRoot,
  managedRuntime = managedRoot && installationPaths(managedRoot),
  periodicWorker = join(__dirname, 'chemistry/pes_net_periodic.py'), availableMemory = freemem,
  prewarmTimeoutMs = PREWARM_TIMEOUT_MS, startupTimeoutMs = BROKER_STARTUP_TIMEOUT_MS,
  sharedDataRoot, readOnlyManagedRoot, readOnlyWeightRoot, readOnlyLegacyWeightRoot, acquireStorageMutation = () => () => {},
  readHostCpu = readCpuResources,
  platform = process.platform, arch = process.arch, probeLocalRuntime, managedInstallSupported }) {
  const resolvedChemistryRoot = chemistryRoot ?? (root && existsSync(join(dirname(root), 'chemistry'))
    ? join(dirname(root), 'chemistry')
    : join(__dirname, 'chemistry'));
  const readOnlyRuntime = readOnlyManagedRoot && installationPaths(readOnlyManagedRoot);
  const registry = createNetModelRegistry({
    root, cacheRoot, python, pythonError, periodicWorker, managedRuntime, importManagedWeight,
    readOnlyRuntime, readOnlyWeightRoot, readOnlyLegacyWeightRoot,
    platform, arch, probeLocalRuntime, managedInstallSupported,
  });
  const brokers = new Map();
  const lifetime = new AbortController();
  const ownedSignal = signal => signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
  let closed = false, closing, warming, lastPrefetch;

  const brokerKey = (weight, device) => JSON.stringify([weight.runtimeRoot, weight.pythonPaths, weight.family, weight.assetId,
    weight.sha256, device, weight.warpArchiveSha256, weight.d3Table]);

  async function holdStorage(signal) {
    const unlock = sharedDataRoot ? await tryAcquireStorageMutation(sharedDataRoot, { signal, resolvingPaths: true }) : await acquireStorageMutation(signal);
    if (!unlock) throw new NetError('PES_NET_STORAGE_BUSY', '正在回收共享存储空间，请稍后重试。');
    return unlock;
  }

  async function start(key, weight, model, device, signal) {
    if (!python) {
      throw new NetError('PES_NET_RUNTIME', pythonError
        ? `未找到可用于神经网络势的 Python 运行环境。${pythonError}`
        : '未找到可用于神经网络势的 Python 运行环境。请在环境中使用 SCIYUE_PYTHON 或 SCIYUE_NET_PYTHON 指定包含 PyTorch 与模型后端的 Python。');
    }
    const { emulatedX64OnArm64 } = await readHostCpu();
    const paths = weight.pythonPaths ?? [weight.runtimeRoot];
    const archive = weight.warpArchiveSha256;
    const release = sharedDataRoot ? await holdStoragePaths(sharedDataRoot, [
      ...paths, weight.runtimeRoot, weight.weightPath, weight.d3Table,
      ...(archive ? [join(sharedDataRoot, 'cache', 'warp', archive)] : []),
    ], signal) : () => {};
    if (!release) throw new NetError('PES_NET_STORAGE_BUSY', '正在回收共享存储空间，请稍后重试。');
    try {
      signal.throwIfAborted();
      if (closed) throw new NetError('PES_NET_RUNTIME', 'NET 组件正在关闭。');
      const existing = brokers.get(key);
      if (existing) return existing;
      if (sharedDataRoot) {
        for (const location of paths) requireOrdinary(location, true);
        if (weight.weightPath) requireOrdinary(weight.weightPath, false);
        if (weight.d3Table) requireOrdinary(weight.d3Table, false);
      }
      return spawnBroker(key, weight, model, device, release, emulatedX64OnArm64);
    } finally {
      if (brokers.get(key)?.releaseStorage !== release) release();
    }
  }

  function spawnBroker(key, weight, model, device, releaseStorage, emulatedX64OnArm64) {
    const { family, sha256: weightSha256, runtimeRoot, weightPath, pythonPaths, d3Table, localPython } = weight;
    const token = randomBytes(32).toString('hex');
    const available = new Map(PERIODIC_METHODS);
    if (model === 'pet-omol-s') available.set(model, METHODS.get(model));
    const periodic = Object.fromEntries(Array.from(available, ([method, { asset, head }]) => {
      const selected = asset.assetId === weight.assetId;
      return [method, {
        assetId: asset.assetId, label: asset.label, scope: asset.scope ?? METHODS.get(method).scope, family: asset.family, sha256: selected ? weightSha256 : asset.sha256,
        bytes: selected ? weight.bytes : asset.bytes, head, distribution: asset.distribution,
        backend: asset.package, backendVersion: asset.runtimeVersion,
        weightPath: selected ? weightPath
          : (asset.distribution === 'user' || localPython)
            ? cacheRoot && join(cacheRoot, `${asset.assetId}-${asset.sha256}.model`)
            : join(runtimeRoot, 'weights', asset.file),
      }];
    }));
    const molecularModels = localPython
      ? Object.fromEntries(Array.from(METHODS).flatMap(([methodId, entry]) => {
          if (entry.scope !== 'molecule') return [];
          const asset = entry.asset;
          const record = {
            assetId: asset.assetId,
            family: asset.family,
            sha256: asset.sha256,
            bytes: asset.bytes,
            file: asset.file,
            label: asset.label,
            backend: asset.package,
            backendVersion: asset.runtimeVersion,
            version: asset.version,
            ...(entry.head ? { head: entry.head } : {}),
          };
          return asset.assetId !== methodId
            ? [[methodId, record], [asset.assetId, record]]
            : [[methodId, record]];
        }))
      : undefined;
    const workerCwd = runtimeRoot && existsSync(runtimeRoot)
      ? runtimeRoot
      : (resolvedChemistryRoot && existsSync(resolvedChemistryRoot) ? resolvedChemistryRoot : dirname(python));
    const child = spawn(python, isolatedPythonArgs(worker, runtimeRoot, family, device, String(process.pid)), {
      cwd: workerCwd, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...netWorkerEnvironment(python, platform), ES_NET_TOKEN: token, ES_NET_MODEL: model, ES_NET_WEIGHT_SHA256: weightSha256,
        SCIYUE_WINDOWS_X64_ON_ARM64: emulatedX64OnArm64 ? '1' : '',
        ES_NET_PERIODIC_MODELS: JSON.stringify(periodic), ES_NET_CHEMISTRY_ROOT: resolvedChemistryRoot,
        ES_NET_LOCAL_PYTHON: localPython ? '1' : '0',
        ...(molecularModels ? { ES_NET_MODELS: JSON.stringify(molecularModels) } : {}),
        ES_NET_SOLVENT_ROOT: '', ES_NET_PYTHON_PATHS: pythonPaths ? JSON.stringify(pythonPaths) : '',
        ES_NET_WEIGHT_PATH: (pythonPaths || localPython) ? (weightPath ?? '') : '', ES_NET_D3_TABLE: d3Table ?? '',
        ES_NET_WARP_ARCHIVE_SHA256: weight.warpArchiveSha256 ?? '',
        HF_HUB_OFFLINE: '1', OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1' },
    });
    const entry = { child, claimed: false, startWaiters: 0, releaseStorage, extraLeases: new Map() };
    entry.closed = new Promise(resolve => { child.once('close', () => {
      entry.stopped = true;
      releaseStorage();
      for (const release of entry.extraLeases.values()) release();
      entry.extraLeases.clear();
      if (brokers.get(key) === entry) brokers.delete(key);
      resolve();
    }); });
    let diagnostics = '';
    const stderr = new StringDecoder('utf8');
    const record = detail => { diagnostics = (diagnostics + detail).slice(-4000); };
    child.stderr.on('data', chunk => record(stderr.write(chunk)));
    child.stderr.once('end', () => record(stderr.end()));
    child.stderr.on('error', error => {
      record(`\nstderr: ${error.message}`);
      if (!closed) report('PES_NET_STDERR_FAILED', error.message);
    });
    child.stdin.on('error', error => record(`\nstdin: ${error.message}`));
    entry.ready = new Promise((resolve, reject) => {
      const output = createInterface({ input: child.stdout });
      let awaitingPort = true;
      const startupTimer = setTimeout(() => fail(
        new NetError(BROKER_STALLED, 'NET 工作进程启动后没有响应。请重试或检查 NET 运行环境。')), startupTimeoutMs);
      startupTimer.unref?.();
      function fail(error) {
        if (!awaitingPort) return;
        awaitingPort = false;
        clearTimeout(startupTimer);
        reject(error);
        // Only the failed bootstrap owns this shutdown. Aborting a waiter
        // never closes a broker that may serve other documents.
        try { retireBroker(entry); } catch (cause) { record(`\nshutdown: ${cause.message}`); }
      }
      child.on('error', fail);
      // The stream persists after readline closes. Handle its error at the
      // source and consume readline's duplicate event while attached.
      output.on('error', () => {});
      child.stdout.on('error', error => {
        record(`\nstdout: ${error.message}`);
        if (awaitingPort) fail(error);
        else if (!closed) report('PES_NET_STDOUT_FAILED', error.message);
      });
      child.once('close', code => {
        clearTimeout(startupTimer);
        if (awaitingPort) {
          awaitingPort = false;
          if (diagnostics.trim()) report('PES_NET_BROKER_STARTUP', diagnostics.trim());
          reject(new NetError('PES_NET_RUNTIME', `NET 工作进程启动失败（退出码 ${code ?? '未知'}）。请检查 NET 运行环境。`));
        }
      });
      output.on('line', line => {
        let reply;
        try { reply = JSON.parse(line); } catch { return; }
        if (awaitingPort && reply?.ready && Number.isInteger(reply.port) && reply.port > 0 && reply.port < 65536) {
          awaitingPort = false;
          clearTimeout(startupTimer);
          entry.started = true;
          resolve({ port: reply.port, token });
          return;
        }
        if (entry.started && !closed && !entry.retiring && brokers.get(key) === entry &&
            reply?.event === 'fatal' && reply.token === token &&
            (reply.code === BROKER_STALLED || device === 'gpu' && reply.code === CUDA_CONTEXT_LOST)) {
          // The worker has sent the owned request's failure. Retire only this
          // process, and hold its exact key until Windows releases the context.
          try { retireBroker(entry); } catch (error) { report('PES_NET_BROKER_SHUTDOWN', error.message); }
        }
      });
    });
    void entry.ready.catch(() => {});
    brokers.set(key, entry);
    return entry;
  }

  async function discardPrewarmBroker(entry) {
    if (entry.claimed) return;
    if (!closed) retireBroker(entry);
    await entry.closed;
  }

  function control(endpoint, packet, signal) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const request = JSON.stringify({ token: endpoint.token, ...packet }) + '\n';
      const client = createConnection({ host: '127.0.0.1', port: endpoint.port });
      const lines = createInterface({ input: client });
      let settled = false;
      const abort = addAbortListener(signal, () => finish(reject, signal.reason));
      const startupTimer = setTimeout(() => finish(reject,
        new NetError(BROKER_STALLED, 'NET 运行环境准备长时间没有响应。请重试。')), PREWARM_TIMEOUT_MS);
      startupTimer.unref?.();
      function finish(settle, value) {
        if (settled) return;
        settled = true;
        clearTimeout(startupTimer);
        abort[Symbol.dispose]();
        lines.close();
        client.destroy();
        settle(value);
      }
      const fail = error => {
        if (!settled) finish(reject, new NetError('PES_NET_TRANSPORT', `无法连接 NET 工作进程。${error.message}`, { cause: error }));
      };
      // readline forwards input errors. The socket can also report an error
      // after the readline interface has closed.
      lines.on('error', fail);
      client.on('error', fail);
      client.once('connect', () => client.write(request));
      client.once('close', () => finish(reject, new NetError('PES_NET_TRANSPORT', 'NET 工作进程关闭了请求。')));
      lines.once('line', line => {
        try { finish(resolve, JSON.parse(line)); }
        catch (error) {
          finish(reject, new NetError('PES_NET_TRANSPORT', 'NET 工作进程返回了无效的准备回执。', { cause: error }));
        }
      });
    });
  }

  async function configureSolvent(entry, endpoint, solventRoot, solventPaths, signal) {
    const key = JSON.stringify([solventRoot, solventPaths]);
    if (entry.solvent?.key !== key) {
      if (sharedDataRoot && !entry.extraLeases.has(key)) {
        const release = await holdStoragePaths(sharedDataRoot, [solventRoot, ...(solventPaths ?? [])], signal);
        if (!release) throw new NetError('PES_NET_STORAGE_BUSY', '正在回收溶剂组件，请稍后重试。');
        if (entry.stopped || entry.extraLeases.has(key)) release();
        else entry.extraLeases.set(key, release);
      }
      if (entry.solvent?.key === key) return waitForBroker(entry.solvent.done, signal);
      // The broker owns this one registration. A cancelled calculation must
      // not interrupt another waiter using the same resident model.
      const previous = entry.solvent?.done.catch(() => {}) ?? Promise.resolve();
      const done = previous.then(() => control(endpoint, { action: 'configure-solvent', solventRoot, solventPaths }, lifetime.signal)).then(reply => {
        if (reply?.ready !== true || reply.weightSha256 !== COMPACT_SHA256 ||
            typeof reply.solventRoot !== 'string' || !isAbsolute(reply.solventRoot)) {
          throw new NetError(reply?.code ?? 'PES_NET_SOLVATION', reply?.error || 'AnySolv Compact 准备失败。');
        }
        return { root: reply.solventRoot, weightSha256: reply.weightSha256 };
      });
      const registration = { key, done };
      entry.solvent = registration;
      void done.catch(() => { if (entry.solvent === registration) entry.solvent = null; });
    }
    await waitForBroker(entry.solvent.done, signal);
  }

  async function resolveBroker(request, signal, preparation) {
    if (closed) throw new NetError('PES_NET_RUNTIME', 'NET 组件正在关闭。');
    signal.throwIfAborted();
    if (!isNetMethod(request.method)) throw new NetError('PES_NET_INPUT', 'NET 计算级别无效。');
    const requestedDevice = request.parameters?.device;
    if (requestedDevice != null && !['gpu', 'cpu'].includes(requestedDevice)) throw new NetError('PES_NET_INPUT', 'NET 设备无效。');
    if (warming?.mode === 'runtime-files') warming.abort.abort('calculation-started');
    const model = resolvedNetModel(request.method, request.multiplicity ?? ((request.uhf ?? 0) + 1));
    let storage;
    try {
      const isPeriodicStructure = request.structure?.cell?.pbc?.some(Boolean) ?? false;
      const scope = METHODS.get(request.method)?.scope;
      if (scope !== 'both' && (scope === 'periodic') !== isPeriodicStructure) {
        throw new NetError('PES_NET_INPUT', '此 NET 模型与当前结构的周期性不匹配。');
      }
      storage = await holdStorage(signal);
      signal.throwIfAborted();
      const device = requestedDevice ?? await defaultNetDevice(readHostCpu);
      signal.throwIfAborted();
      const source = request.expectedNetModel;
      const lookupStart = performance.now();
      const weight = await registry.resolveConfigured(request.method, isPeriodicStructure ? undefined : model,
        { device, solvation: request.solvation, dispersion: request.dispersion, expectedSha256: source?.weightSha256 });
      if (preparation) preparation.lookupMs = performance.now() - lookupStart;
      if (source && (source.engine !== model || source.weightSha256 !== weight.sha256 || source.head !== (weight.head ?? null))) {
        throw new NetError('PES_NET_ASSET', '当前 NET 权重或模型头与原运行不同。可从保留帧开始新计算。');
      }
      signal.throwIfAborted();
      if (closed) throw new Error('NET 组件正在关闭。');
      // Exact asset identity and device own residency. A model head belongs to
      // the evaluation request, so both MH-1 heads use the same loaded weights.
      const key = brokerKey(weight, device);
      const brokerStart = performance.now();
      let entry, endpoint;
      do {
        signal.throwIfAborted();
        entry = brokers.get(key) ?? await start(key, weight, model, device, signal);
        if (!entry.retiring) {
          entry.claimed = true;
          entry.startWaiters++;
          try {
            endpoint = await waitForBroker(entry.ready, signal);
          } finally {
            entry.startWaiters--;
            if (signal.aborted && !entry.started && entry.startWaiters === 0) {
              const timer = setTimeout(() => {
                if (entry.started || entry.startWaiters !== 0) return;
                try { retireBroker(entry); } catch (error) { report('PES_NET_BROKER_SHUTDOWN', error.message); }
              }, BROKER_CANCEL_GRACE_MS);
              timer.unref?.();
            }
          }
        }
        if (entry.retiring) await waitForBroker(entry.closed, signal);
      } while (brokers.get(key) !== entry);
      if (preparation) {
        preparation.brokerWaitMs = performance.now() - brokerStart;
        preparation.entry = entry;
      }
      if (weight.solventRoot) await configureSolvent(entry, endpoint, weight.solventRoot, weight.solventPaths, signal);
      signal.throwIfAborted();
      if (closed) throw new NetError('PES_NET_RUNTIME', 'NET 组件正在关闭。');
      return { ...endpoint, model, device, weightSha256: weight.sha256, version: weight.version,
        ...(isPeriodicStructure ? { periodic: true } : {}),
        ...(weight.localPython ? { localPython: true } : {}),
        assetId: weight.assetId, head: weight.head,
        publisher: weight.publisher, source: weight.source, license: weight.license, weightDistribution: weight.distribution };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof NetError) throw error;
      throw new NetError('PES_NET_RUNTIME', `NET 运行组件不可用。${error.message}`, { cause: error });
    } finally { storage?.(); }
  }

  function resolve(request, signal) {
    return resolveBroker(request, ownedSignal(signal));
  }

  async function prepare(request, signal) {
    signal = ownedSignal(signal);
    const started = performance.now();
    const preparation = {};
    const descriptor = await resolveBroker(request, signal, preparation);
    const { model, weightSha256, device } = descriptor;
    const { entry, lookupMs, brokerWaitMs } = preparation;
    const timing = { lookupMs, brokerWaitMs };
    signal.throwIfAborted();
    // Recheck configuration and owner lifetime on every call. A head is reusable
    // only after that exact broker acknowledged loading it.
    if (entry.preparedModels?.has(model) && !entry.retiring && !entry.stopped &&
        entry.child.exitCode == null && entry.child.signalCode == null && !entry.child.killed) {
      return { model, weightSha256, device, weightCached: true, reusedPreparation: true,
        timing: { ...timing, totalMs: performance.now() - started } };
    }
    const controlStart = performance.now();
    const reply = await control(descriptor, { model, weightSha256, action: 'prepare' }, signal);
    if (reply?.ready !== true) throw new NetError(reply?.code ?? 'PES_NET_EVALUATION', reply?.error || 'NET 模型准备失败。');
    (entry.preparedModels ??= new Set()).add(model);
    return { model, weightSha256, device, weightCached: reply.weightCached, reusedPreparation: false,
      timing: { ...timing, controlMs: performance.now() - controlStart,
        totalMs: performance.now() - started, worker: reply.timing } };
  }

  async function warmWeights(method, model, weight, device, signal) {
    const key = brokerKey(weight, device);
    // Hold speculative work off a lane used by a real document, even if it has
    // not yet loaded the checkpoint. Foreground resolves may claim this broker.
    const existing = brokers.get(key);
    if (existing && (existing.claimed || existing.retiring || !existing.warmReply)) {
      return { state: 'deferred', reason: 'already-started' };
    }
    const entry = existing ?? await start(key, weight, model, device, signal);
    if (entry.claimed || entry.retiring) return { state: 'deferred', reason: 'already-started' };
    if (entry.warmReply?.ready === true && (!weight.solventRoot ||
        entry.solvent?.key === JSON.stringify([weight.solventRoot, weight.solventPaths]))) {
      return { state: 'deferred', reason: 'already-started' };
    }
    let retained = !!existing?.warmReply?.ready;
    try {
      const endpoint = await waitForBroker(entry.ready, signal);
      if (entry.claimed) return { state: 'deferred', reason: 'already-started' };
      const reply = entry.warmReply?.ready === true ? entry.warmReply :
        await control(endpoint, { action: 'prewarm-weights', model, weightSha256: weight.sha256 }, signal);
      entry.warmReply = reply;
      if (reply?.ready === true) {
        retained = true;
        if (!entry.claimed && weight.solventRoot) {
          await configureSolvent(entry, endpoint, weight.solventRoot, weight.solventPaths, signal);
        }
        return { state: 'ready', mode: 'with-weights', method, model, device, headroomBytes: reply.headroomBytes };
      }
      retained = reply?.reason === 'gpu-memory';
      return { state: 'deferred', reason: reply?.reason ?? 'unavailable', headroomBytes: reply?.headroomBytes,
        requiredBytes: reply?.requiredBytes };
    } finally {
      if (!retained) await discardPrewarmBroker(entry);
    }
  }

  async function performPrewarm(input, signal) {
    const { method, mode, multiplicity, solvation, dispersion } = input;
    const device = input.device ?? await defaultNetDevice(readHostCpu);
    signal.throwIfAborted();
    if (availableMemory() < PREWARM_MIN_FREE_RAM) return { state: 'deferred', reason: 'system-memory' };
    if (mode === 'with-weights' && (device !== 'gpu' || input.allowGpuWake !== true)) {
      return { state: 'deferred', reason: 'gpu-opt-in-required' };
    }
    const model = resolvedNetModel(method, multiplicity);
    const storage = await holdStorage(signal);
    try {
      signal.throwIfAborted();
      const weight = await registry.resolveConfigured(method, METHODS.get(method)?.scope === 'molecule' ? model : undefined, { device, solvation, dispersion });
      signal.throwIfAborted();
      if (availableMemory() < PREWARM_MIN_FREE_RAM) return { state: 'deferred', reason: 'system-memory' };
      if (mode === 'runtime-files') {
        if (brokers.has(brokerKey(weight, device))) return { state: 'deferred', reason: 'already-started' };
        const key = JSON.stringify([weight.pythonPaths ?? weight.runtimeRoot, weight.backend]);
        if (lastPrefetch?.key === key && performance.now() < lastPrefetch.until) {
          return { state: 'ready', mode, bytesRead: 0, filesRead: 0, recentlyRead: true };
        }
        const result = await prefetchRuntimeFiles(weight, signal, availableMemory, platform);
        if (result.state === 'ready') lastPrefetch = { key, until: performance.now() + 60_000 };
        return result;
      }
      return await warmWeights(method, model, weight, device, signal);
    } finally { storage(); }
  }

  function prewarm(owner, input) {
    const { method, mode = 'runtime-files', device, multiplicity = 1, allowGpuWake, solvation, dispersion } = input ?? {};
    if (!Number.isSafeInteger(owner) || owner < 0 || !isNetMethod(method) ||
        !['runtime-files', 'with-weights'].includes(mode) || device !== undefined && !['gpu', 'cpu'].includes(device) ||
        !Number.isSafeInteger(multiplicity) || multiplicity < 1 ||
        allowGpuWake !== undefined && typeof allowGpuWake !== 'boolean') {
      throw new NetError('PES_NET_INPUT', 'NET 预热参数无效。');
    }
    if (closed) return Promise.resolve({ state: 'deferred', reason: 'closed' });
    const key = JSON.stringify([owner, method, mode, device, multiplicity, allowGpuWake === true, solvation, dispersion]);
    if (warming) return warming.key === key ? warming.done : Promise.resolve({ state: 'deferred', reason: 'busy' });
    const abort = new AbortController();
    const limit = mode === 'runtime-files' ? Math.min(RUNTIME_FILES_TIMEOUT_MS, prewarmTimeoutMs) : prewarmTimeoutMs;
    const timeout = setTimeout(() => abort.abort('timeout'), limit);
    timeout.unref();
    const signal = ownedSignal(abort.signal);
    const done = performPrewarm({ method, mode, device, multiplicity, allowGpuWake, solvation, dispersion }, signal).catch(error => {
      if (!signal.aborted && !(error instanceof NetError)) report('PES_NET_PREWARM_FAILED', error.message);
      return { state: 'deferred', reason: abort.signal.reason ?? (closed ? 'closed' : 'unavailable') };
    }).finally(() => { clearTimeout(timeout); warming = undefined; });
    warming = { key, owner, mode, abort, done };
    return done;
  }

  function closePrewarmOwner(owner) {
    if (warming?.owner !== owner) return Promise.resolve();
    warming.abort.abort('cancelled');
    return warming.done;
  }

  function close() {
    if (closing) return closing;
    closed = true;
    lifetime.abort(new NetError('PES_NET_RUNTIME', 'NET 组件正在关闭。'));
    const entries = [...brokers.values()];
    for (const { child, retiring } of entries) {
      if (retiring && child.killed) continue;
      if (process.platform === 'win32') child.kill();
      else child.stdin.end();
    }
    closing = Promise.all([...entries.map(entry => entry.closed), warming?.done]);
    return closing;
  }

  return { resolve, prepare, prewarm, closePrewarmOwner, close, readModels: registry.readModels, validateModelImport: registry.validateModelImport,
    importModel: registry.importModel, modelLink: registry.modelLink, workerCount: () => brokers.size };
}

module.exports = { createNetRuntime, isNetMethod, netCandidateConcurrency, netCandidateResources, netResourceCapability, platformTorchLibFiles, PREWARM_TORCH_FILES, netWorkerEnvironment };
