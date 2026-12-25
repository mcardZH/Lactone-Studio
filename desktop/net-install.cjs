'use strict';

const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { lstat, mkdir, readFile, readdir, rename, rmdir, unlink, writeFile } = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { ASSETS, NetError, activateImportedWeight, importedWeightPath, mirroredWeightUrl, readImportedWeight,
  weightBySize } = require('./net-model-registry.cjs');
const { activeLocation, activeName, createProjectionInventory, installationPaths, ordinaryPathSpelling, requireOrdinary, anysolvAssetId, sharedTorchAssetId } = require('./net-install-paths.cjs');
const { bytecodePlan } = require('./net-install-layers.cjs');
const { createLayerIntegrity } = require('./net-layer-integrity.cjs');
const { createNetDownloadPool, stageNetComponentArchive } = require('./net-download-pool.cjs');
const { createNetTransaction, finishNetTransaction, leafNames, netTemporaryStorage, pinNetHelper,
  componentStageName, bytecodeStageName } = require('./net-install-temp.cjs');
const { stageWeight, weightMismatch } = require('./net-weight-transfer.cjs');
const { pythonEnvironment } = require('./pes-runtime.cjs');
const { isolatedPythonArgs } = require('./python-spawn.cjs');
const { storageOwnerIdentity } = require('./storage-owner-identity.cjs');
const { defaultNetDevice } = require('./cpu-resources.cjs');
const { pythonVersion, pythonSha256 } = require('./packaging/pes-runtime.lock.json');

const projectedReceiptName = /^[a-f0-9]{64}$/;
const compiledReceiptName = /^\.pyc-v1-[a-f0-9]{64}$/;
const verifiedReceiptPrefix = '.pyc-v1-verified-';
const verifiedReceiptName = /^\.pyc-v1-verified-[a-f0-9]{64}$/;
const bytecodeLock = createHash('sha256').update('es-net-bytecode-verification-v1').digest('hex');
const cacheTagFor = version => {
  const [major, minor] = version.split('.');
  return 'cpython-' + major + minor;
};

// A single directory read proves the managed receipt-set identity. This
// witness only gates optional startup work; it never authorizes imports,
// component installation, or execution. Explicit verification still checks
// the component bytes and CPython checks the derived cache on import.
async function readBytecodeWitness(receipts, identity) {
  const entries = await readdir(receipts, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const projection = [];
  const compiled = [];
  const verified = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (projectedReceiptName.test(entry.name)) projection.push(entry.name);
    else if (compiledReceiptName.test(entry.name)) compiled.push(entry.name);
    else if (verifiedReceiptName.test(entry.name)) verified.push(entry.name);
  }
  const fingerprint = createHash('sha256').update(JSON.stringify([identity, projection.sort(), compiled.sort()])).digest('hex');
  const name = verifiedReceiptPrefix + fingerprint;
  return { name, projection, verified, hit: verified.includes(name) };
}

async function ownDirectory(location) {
  try { requireOrdinary(location, true); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await ownDirectory(path.dirname(location));
    await mkdir(location).catch(error => { if (error.code !== 'EEXIST') throw error; });
    requireOrdinary(location, true);
  }
  return location;
}

async function clearFiles(root, names) {
  const directories = new Set([root]);
  for (const name of names) {
    const file = path.join(root, name);
    for (let directory = path.dirname(file); directory !== root; directory = path.dirname(directory)) {
      directories.add(directory);
    }
    try {
      requireOrdinary(file, false);
      await unlink(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  for (const dir of [...directories].sort((first, second) => second.length - first.length)) {
    try {
      requireOrdinary(dir, true);
      await rmdir(dir);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error;
    }
  }
}

async function activate(location, pointer = activeName, signal) {
  const container = path.dirname(location);
  requireOrdinary(container, true);
  const temporary = path.join(container, '.activate-' + randomUUID());
  await writeFile(temporary, path.basename(location), { flag: 'wx' });
  try {
    signal?.throwIfAborted();
    await rename(temporary, path.join(container, pointer));
  }
  finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

const jobKey = (id, device, part) => [id, device, part ?? 'all'].join(':');
const fileIdentity = stat => JSON.stringify([stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
const userSource = async file => {
  const stat = await lstat(path.toNamespacedPath(file));
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('请选择普通的本机文件。');
  return stat;
};

function weightUrl(asset, artifact, mirror = 'official') {
  if (artifact?.mirrorUrl && mirror !== 'official') return artifact.mirrorUrl;
  let address = artifact?.url;
  if (!address && asset.distribution === 'user') {
    if (mirror === 'hf-mirror') {
      const variant = asset.weightVariants?.find(identity => identity.downloadUrl);
      address = mirroredWeightUrl(variant?.downloadUrl);
    }
    const source = new URL(asset.source);
    if (!address && source.hostname === 'github.com' && source.pathname.includes('/releases/tag/'))
      address = asset.source.replace('/releases/tag/', '/releases/download/') + '/' + encodeURIComponent(asset.fileName);
  }
  if (!address) return undefined;
  const url = new URL(address);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('权重下载地址无效。');
  if (mirror !== 'official' && url.hostname === 'huggingface.co') url.hostname = 'hf-mirror.com';
  return url.href;
}

function transferError(error) {
  const raw = [error?.code, error?.cause?.code, error?.message].filter(Boolean).join(' · ');
  if (/TIMED?OUT|TIMED_OUT/i.test(raw)) return '连接超时。请检查系统代理，或使用浏览器下载后导入。';
  if (/ECONNRESET|CONNECTION_RESET|ERR_CONNECTION_CLOSED/i.test(raw)) return '连接被中断。可以重试，或用浏览器下载后导入。';
  if (/ENOTFOUND|EAI_AGAIN|NAME_NOT_RESOLVED/i.test(raw)) return '无法解析下载主机。请检查网络、DNS 和代理设置。';
  if (/HTTP 4\d\d/.test(raw)) return '下载地址拒绝访问或文件已不可用。请打开直链核对。';
  if (/HTTP 5\d\d/.test(raw)) return '下载服务暂时不可用。请稍后重试或切换可用镜像。';
  return '';
}

function runHelper({ python, spawn, helper, workingDirectory, signal }, command, onProgress) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(python, isolatedPythonArgs(helper), {
      cwd: workingDirectory, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...pythonEnvironment(python), HF_HUB_OFFLINE: '1', OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1' },
    });
    let output = '';
    let failure;
    let pin;
    const stop = () => child.kill();
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    child.stderr.setEncoding('utf8').on('data', text => { output = (output + text).slice(-4000); });
    if (onProgress) {
      let lines = '';
      child.stdout.setEncoding('utf8').on('data', text => {
        lines += text;
        let end;
        while ((end = lines.indexOf('\n')) >= 0) {
          const line = lines.slice(0, end);
          lines = lines.slice(end + 1);
          try { onProgress(JSON.parse(line)); } catch { /* Helper diagnostics are not progress. */ }
        }
      });
    } else child.stdout.resume();
    child.once('error', error => { failure = error; });
    child.stdin.on('error', error => { failure ??= error; });
    child.once('close', async code => {
      signal.removeEventListener('abort', stop);
      const marker = await pin.catch(() => null);
      if (marker) await unlink(marker).catch(() => {});
      if (signal.aborted || failure || code !== 0) {
        reject(signal.reason ?? failure ?? new Error(output.trim() || 'NET 安装辅助进程未完成。'));
      } else resolve();
    });
    pin = pinNetHelper(command.transaction, child.pid);
    pin.then(() => {
      if (!signal.aborted) child.stdin.end(JSON.stringify(command), 'utf8');
    }, error => { failure = error; child.stdin.destroy(); stop(); });
  });
}

const POSIX_MANAGED_UNAVAILABLE_ERROR =
  'macOS / Linux 暂不提供自动下载托管运行库，请使用本地/Conda Python（通过 SCIYUE_PYTHON 或 SCIYUE_NET_PYTHON 指定）并安装对应依赖，然后在下方直接导入或下载模型权重。';

// Directory scans amortize receipt validation across wheels. CPython still
// checks cached bytecode against its source during import.
async function checkedBytecodeReceipt(layerRoot, job, version, inventory, signal) {
  const receipt = path.join(layerRoot, 'receipts', '.pyc-v1-' + job.key);
  try {
    if (requireOrdinary(receipt, false).size > 4096) return false;
    const record = JSON.parse(await readFile(receipt, 'utf8'));
    if (record.key !== job.key || record.cacheTag !== cacheTagFor(version) || record.python !== version
        || !Number.isSafeInteger(record.files) || record.files < 0
        || !Number.isSafeInteger(record.skippedSyntax) || record.skippedSyntax < 0
        || record.files + record.skippedSyntax !== job.members.length) return false;
    let present = 0;
    for (const { cache } of job.members) {
      signal?.throwIfAborted();
      if (await inventory.member(layerRoot, path.join(layerRoot, cache))) present++;
    }
    return present === record.files;
  } catch { signal?.throwIfAborted(); return false; }
}

async function planInstalledBytecode({ root, projection, version, platform, recipe, assets = ASSETS, signal }, accept) {
  const paths = installationPaths(root, recipe, platform, assets);
  const seen = new Set();
  const keys = new Set(projection);
  const inventory = createProjectionInventory();
  let known = 0;
  let safeToSeal = true;
  async function project(candidate) {
    for (const artifact of candidate?.environmentArtifacts ?? []) {
      signal?.throwIfAborted();
      if (!keys.has(artifact.key) || seen.has(artifact.key)) continue;
      seen.add(artifact.key);
      if (!paths.installedLayer(artifact) || candidate.config.python !== version) { safeToSeal = false; continue; }
      known++;
      const job = bytecodePlan(artifact, cacheTagFor(version));
      if (!job.members.length || await checkedBytecodeReceipt(paths.layerRoot, job, version, inventory, signal)) continue;
      let complete = true;
      for (const { target, bytes } of job.members) {
        signal?.throwIfAborted();
        if (!await inventory.member(paths.layerRoot, path.join(paths.layerRoot, target), bytes)) { complete = false; break; }
      }
      if (complete) await accept(job);
    }
  }
  for (const assetId of [...Object.keys(assets), sharedTorchAssetId, anysolvAssetId]) {
    for (const device of ['cpu', 'gpu']) {
      signal?.throwIfAborted();
      let plan, compatible;
      try {
        plan = paths.sharedPlan(assetId, device);
        if (device === 'cpu' && plan?.config.warpCpu) compatible = paths.sharedPlan(assetId, device, true);
      } catch { /* An unavailable family cannot prevent repair of other installed layers. */ }
      await project(plan);
      if (compatible) await project(compatible);
    }
  }
  return known > 0 && safeToSeal;
}

async function planBytecodeInWorker(input, signal, accept) {
  signal.throwIfAborted();
  const worker = new Worker(path.join(__dirname, 'net-bytecode-plan-worker.cjs'), { workerData: input });
  let abort;
  try {
    return await new Promise((resolve, reject) => {
      let job;
      worker.on('message', message => {
        try {
          signal.throwIfAborted();
          if (message.kind === 'members') {
            job ??= { key: message.key, members: [] };
            if (job.key !== message.key) throw new Error('NET 字节码计划身份不一致。');
            job.members.push(...message.rows);
            if (message.final) {
              accept(job);
              job = undefined;
            }
            worker.postMessage('ack');
          } else if (message.kind === 'done' && !job) resolve(message.safeToSeal);
          else reject(new Error('无法读取 NET 字节码计划。'));
        } catch (error) { reject(error); }
      });
      worker.once('error', reject);
      worker.once('exit', code => reject(new Error('NET 字节码计划进程已退出：' + code)));
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
    await worker.terminate();
  }
}

function createNetInstaller({ root, cacheRoot, python, spawn, safeStorage, downloadIdleMs = 60_000, onChange = () => {}, recipe, platform, assets = ASSETS, legacySourceRoots = [],
  mirrorPolicyPath = root && path.join(root, 'mirror-policy.json'), acquireStorageMutation = () => () => {}, acquireStorageReclaim,
  recordInstalledStorage, bytecodeDelayMs = 6000,
  fetch: fetcher = require('./component-download.cjs').componentFetch, helper = path.join(__dirname, 'chemistry', 'net_install.py') }) {
  const paths = installationPaths(root, recipe, platform, assets);
  const receipts = path.join(paths.layerRoot, 'receipts');
  const version = recipe?.python ?? pythonVersion;
  const bytecodeIdentity = JSON.stringify([cacheTagFor(version), version, pythonSha256,
    ordinaryPathSpelling(receipts), platform ?? process.platform + '-' + process.arch]);
  const pool = createNetDownloadPool({ root, fetcher, idleMs: downloadIdleMs });
  const integrity = createLayerIntegrity(paths.layerRoot, safeStorage);
  const lifetime = new AbortController();
  const activeJobs = new Map();
  const activeTransactions = new Set();
  const latest = new Map();
  const locks = new Map();
  const waiting = [];
  let usedSlots = 0;
  const wheelWaiting = [];
  let activeWheels = 0;
  let snapshot = { phase: 'idle' };
  const verified = new Map();
  const damagedComponents = new Set();
  const damagedViews = new Set();
  let mirrorPolicy = 'auto-cn';
  let loadPolicy;

  function readPolicy() {
    return loadPolicy ??= (async () => {
      if (!mirrorPolicyPath) return;
      try {
        const stat = await lstat(mirrorPolicyPath);
        if (!stat.isFile() || stat.size > 1024) return;
        const record = JSON.parse(await readFile(mirrorPolicyPath, 'utf8'));
        if (record?.schema === 1 && ['auto-cn', 'official'].includes(record.policy)) mirrorPolicy = record.policy;
      } catch (error) {
        if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code) && !(error instanceof SyntaxError)) throw error;
      }
    })();
  }

  function lightweightAvailable(assetId) {
    const options = assetId ? [assetId] : Object.keys(assets);
    return options.some(id => {
      try {
        const cpu = paths.sharedPlan(id, 'cpu');
        const gpu = paths.sharedPlan(id, 'gpu');
        return !!cpu && !!gpu && cpu.config.torch !== gpu.config.torch;
      } catch { return false; }
    });
  }

  function metadata(assetId) {
    return { mirrorPolicy, sharedNetRoot: root, cpuLightweightAvailable: lightweightAvailable(assetId) };
  }

  async function setPolicy(policy) {
    if (!['auto-cn', 'official'].includes(policy)) throw new NetError('NET_INSTALL_INPUT', '请选择有效的 NET 镜像策略。');
    if (!mirrorPolicyPath) return { ...snapshot, ...metadata(snapshot.assetId) };
    return locked('mirror-policy', lifetime.signal, async () => {
      await ownDirectory(path.dirname(mirrorPolicyPath));
      const temporary = mirrorPolicyPath + '.' + randomUUID() + '.tmp';
      try {
        await writeFile(temporary, JSON.stringify({ schema: 1, policy }), { flag: 'wx', mode: 0o600 });
        await rename(temporary, mirrorPolicyPath);
      } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
      mirrorPolicy = policy;
      snapshot = { ...snapshot, ...metadata(snapshot.assetId) };
      try { onChange(snapshot); } catch { /* A closed window does not own this setting. */ }
      return snapshot;
    });
  }

  function publish(job, details) {
    job.state = { ...job.state, ...details, ...metadata(job.state.assetId) };
    latest.set(job.key, job.state);
    snapshot = { ...job.state, jobs: [...latest.values()] };
    job.result = snapshot;
    try { onChange(snapshot); } catch { /* A closed window does not own this job. */ }
    return snapshot;
  }

  async function locked(key, signal, execute) {
    let queue = locks.get(key);
    if (queue) {
      await new Promise((resolve, reject) => {
        const take = () => { signal.removeEventListener('abort', cancel); resolve(); };
        const cancel = () => {
          const index = queue.indexOf(take);
          if (index >= 0) queue.splice(index, 1);
          reject(signal.reason);
        };
        queue.push(take);
        signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted) cancel();
      });
    } else {
      queue = [];
      locks.set(key, queue);
    }
    try {
      signal.throwIfAborted();
      return await execute();
    } finally {
      const next = queue.shift();
      if (next) next();
      else locks.delete(key);
    }
  }

  async function enterSlot(signal) {
    if (usedSlots < 3) { usedSlots++; return; }
    await new Promise((resolve,reject) => {
      const take = () => { signal.removeEventListener('abort', cancel); resolve(); };
      const cancel = () => { const index=waiting.indexOf(take); if(index>=0)waiting.splice(index,1); reject(signal.reason); };
      waiting.push(take);
      signal.addEventListener('abort', cancel, {once:true});
      if(signal.aborted) cancel();
    });
  }
  function leaveSlot() { const next = waiting.shift(); if(next) next(); else usedSlots--; }

  async function wheelSlot(signal, execute) {
    if (activeWheels < 5) activeWheels++;
    else await new Promise((resolve, reject) => {
      const take = () => { signal.removeEventListener('abort', cancel); resolve(); };
      const cancel = () => {
        const index = wheelWaiting.indexOf(take);
        if (index >= 0) wheelWaiting.splice(index, 1);
        reject(signal.reason);
      };
      wheelWaiting.push(take);
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
    });
    try { signal.throwIfAborted(); return await execute(); }
    finally {
      const next = wheelWaiting.shift();
      if (next) next();
      else activeWheels--;
    }
  }

  function lockWheels(keys, signal, execute, index = 0) {
    return index === keys.length ? execute()
      : locked('artifact:' + keys[index], signal, () => lockWheels(keys, signal, execute, index + 1));
  }

  function localStage(phase, stage, extra) {
    return { phase, stage, host: undefined, activeMirrorHost: undefined, fileName: undefined, speedBytesPerSec: undefined,
      itemIndex: undefined, itemTotal: undefined, ...extra };
  }

  function component(artifact) { return paths.weightContainer(artifact); }
  const instance = container => path.join(container, 'r-' + randomUUID().replaceAll('-', '').slice(0, 16));
  const retiredWeights = new Map();
  let idleCleanup;
  let idleRetry;
  let checkedOldContainers = false;

  async function findOldWeightContainers() {
    if (checkedOldContainers || !root) return;
    checkedOldContainers = true;
    const modelIds = await readdir(path.join(root, 'models')).catch(() => []);
    for (const assetId of modelIds) {
      if (!Object.hasOwn(assets, assetId)) continue;
      try {
        const artifact = paths.sharedPlan(assetId, 'gpu')?.artifacts.find(row => row.kind === 'weight');
        if (!artifact) continue;
        const container = component(artifact);
        if (activeLocation(container)) retiredWeights.set(container, { artifact,
          names: [...artifact.members.map(member => member.target), '.component.json', '.weight-source.json'] });
      } catch { /* An unrelated or unsupported model has no automatic cleanup. */ }
    }
  }

  async function clearEndedImports() {
    if (!cacheRoot) return 0;
    let names;
    try { requireOrdinary(cacheRoot, true); names = await readdir(cacheRoot); }
    catch { return 0; }
    const importName = /^\.import-(?:([1-9]\d*)-)?[a-f0-9-]{36}\.tmp$/;
    let removed = 0;
    for (const name of new Set(names.map(name => name.replace(/\.owner\.json$/, '')))) {
      const match = importName.exec(name);
      if (!match) continue;
      const file = path.join(cacheRoot, name);
      const marker = file + '.owner.json';
      try {
        const stat = await lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
        if (stat && !stat.isFile()) continue;
        if (match[1]) {
          const proof = requireOrdinary(marker, false);
          if (proof.size > 8192) continue;
          const owner = JSON.parse(await readFile(marker, 'utf8'));
          if (owner.schema !== 1 || owner.pid !== Number(match[1]) || !storageOwnerIdentity.classify
              || await storageOwnerIdentity.classify({ ...owner, legacyFileTimeMs: Math.max(proof.mtimeMs, proof.birthtimeMs) }) !== 'dead') continue;
        } else if (!stat || Date.now() - stat.mtimeMs < 86400000) continue;
        if (stat) {
          requireOrdinary(file, false);
          await unlink(file);
          if (stat.nlink === 1) removed += stat.size;
        }
        if (match[1]) await unlink(marker);
      } catch { /* An unfamiliar or busy temporary import remains recoverable. */ }
    }
    return removed;
  }

  async function drainRetiredWeights() {
    const instanceName = /^(?:instance-[a-f0-9-]{36}|r-[a-f0-9]{16})$/;
    for (const [container, { artifact, names }] of retiredWeights) {
      const current = activeLocation(container);
      if (!current) continue;
      const knownLeaves = new Set(names);
      const knownParents = new Set(names.flatMap(name => {
        const parts = name.split('/');
        return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join('/'));
      }));
      async function managedContents(directory, parent = '') {
        requireOrdinary(directory, true);
        for (const row of await readdir(directory, { withFileTypes: true })) {
          const child = parent ? parent + '/' + row.name : row.name;
          if (row.isFile() && knownLeaves.has(child)) continue;
          if (!row.isDirectory() || !knownParents.has(child)
              || !await managedContents(path.join(directory, row.name), child)) return false;
        }
        return true;
      }
      let incomplete = false;
      for (const name of await readdir(container).catch(() => [])) {
        const target = path.join(container, name);
        try {
          if (instanceName.test(name) && target !== current) {
            const receipt = path.join(target, '.component.json');
            if (!await managedContents(target) || requireOrdinary(receipt, false).size !== artifact.key.length
                || await readFile(receipt, 'utf8') !== artifact.key) continue;
            await clearFiles(target, names);
          } else if (/^\.activate-[a-f0-9-]{36}$/.test(name) && requireOrdinary(target, false).size <= 64
              && instanceName.test(await readFile(target, 'utf8'))) await unlink(target);
        } catch { incomplete = true; }
      }
      if (!incomplete) retiredWeights.delete(container);
    }
  }

  function cleanIdle(retry = 0) {
    if (!acquireStorageReclaim || activeJobs.size || lifetime.signal.aborted) return Promise.resolve();
    return idleCleanup ??= (async () => {
      await findOldWeightContainers();
      const release = await acquireStorageReclaim();
      if (!release) {
        if (retry < 3 && !lifetime.signal.aborted && !idleRetry) {
          idleRetry = setTimeout(() => { idleRetry = null; void cleanIdle(retry + 1); }, 5000 * 2 ** retry);
          idleRetry.unref();
        }
        return;
      }
      try { await clearEndedImports(); await drainRetiredWeights(); }
      finally { release(); }
    })().catch(() => {}).finally(() => { idleCleanup = null; });
  }

  async function matches(location, members, signal) {
    try {
      for (const member of members) {
        signal.throwIfAborted();
        const file = path.join(location, member.target);
        const stat = requireOrdinary(file, false);
        if (stat.size !== member.bytes) return false;
        const before = fileIdentity(stat);
        // Hard-linked profiles share the same file identity on supported volumes.
        const key = before + ':' + member.sha256;
        if (verified.has(key) && stat.ino !== 0) continue;
        const digest = createHash('sha256');
        for await (const bytes of createReadStream(file, { signal })) digest.update(bytes);
        if (fileIdentity(requireOrdinary(file, false)) !== before || digest.digest('hex') !== member.sha256) return false;
        verified.set(key, true);
      }
      return true;
    } catch {
      signal.throwIfAborted();
      return false;
    }
  }

  async function existing(artifact, signal, location) {
    try {
      if (artifact.layer) {
        const installed = paths.installedLayer(artifact);
        if (!installed || !signal && damagedComponents.has(artifact.key)) return null;
        if (!signal || await integrity.validate(artifact, signal).catch(() => {
          signal.throwIfAborted();
          return false;
        })) {
          damagedComponents.delete(artifact.key);
          return installed;
        }
        damagedComponents.add(artifact.key);
        return null;
      }
      location ??= activeLocation(component(artifact));
      if (!location) return null;
      if (!signal && damagedComponents.has(location)) return null;
      const receipt = path.join(location, '.component.json');
      requireOrdinary(receipt, false);
      if ((await readFile(receipt, 'utf8')) !== artifact.key) return null;
      if (!signal) return artifact.members.every(member => requireOrdinary(path.join(location, member.target), false).size === member.bytes)
        ? location : null;
      if (!await matches(location, artifact.members, signal)) {
        damagedComponents.add(location);
        return null;
      }
      damagedComponents.delete(location);
      return location;
    } catch {
      signal?.throwIfAborted();
      return null;
    }
  }

  async function prepareBytecode(artifacts, version, helpers, report) {
    const inventory = createProjectionInventory();
    const jobs = [];
    for (const artifact of artifacts) {
      helpers.signal.throwIfAborted();
      const job = bytecodePlan(artifact, cacheTagFor(version));
      if (!job.members.length) continue;
      if (!await checkedBytecodeReceipt(paths.layerRoot, job, version, inventory, helpers.signal)) jobs.push(job);
    }
    return compileBytecode(jobs, version, helpers, report);
  }

  async function compileBytecode(jobs, version, helpers, report, verifyOutput = false) {
    const cacheTag = cacheTagFor(version);
    const destination = paths.layerRoot;
    if (!jobs.length) return true;
    const names = jobs.flatMap(({ key, members }) => {
      const staging = bytecodeStageName(key) + '/';
      return [staging + '.bytecode.json', ...members.map(({ cache }) => staging + cache)];
    });
    const transaction = await createNetTransaction(root, names);
    activeTransactions.add(path.basename(transaction));
    const itemTotal = jobs.reduce((sum, job) => sum + job.members.length, 0);
    report(localStage('installing', 'compiling', { itemIndex: 1, itemTotal }));
    try {
      await runHelper(helpers, { action: 'bytecode', transaction, destination, cacheTag, python: version, jobs }, update => {
        if (Number.isSafeInteger(update.itemIndex) && update.itemIndex >= 1 && update.itemIndex <= itemTotal)
          report(localStage('installing', 'compiling', { itemIndex: update.itemIndex, itemTotal }));
      });
    } catch (error) {
      helpers.signal.throwIfAborted();
      // The verified source remains importable if the optional cache cannot be written.
      report({ bytecodeWarning: error.message });
      return false;
    } finally {
      await finishNetTransaction(transaction);
      activeTransactions.delete(path.basename(transaction));
      await netTemporaryStorage(root, true, path.basename(transaction));
    }
    if (!verifyOutput) return true;
    const written = createProjectionInventory();
    for (const job of jobs) {
      if (!await checkedBytecodeReceipt(paths.layerRoot, job, version, written, helpers.signal)) return false;
    }
    return true;
  }

  async function clearBytecodeWitness() {
    const existing = await readBytecodeWitness(receipts, bytecodeIdentity);
    if (!existing.verified.length) return;
    requireOrdinary(receipts, true);
    for (const name of existing.verified) {
      const file = path.join(receipts, name);
      try { requireOrdinary(file, false); await unlink(file); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }

  // Explicit environment operations keep their verification and purge a
  // previous shortcut even if they repair files under the same artifact key.
  async function prepareInstalledBytecode(plan, helpers, report) {
    try {
      return await locked('shared-bytecode', helpers.signal, () =>
        pool.withArtifactLock(bytecodeLock, helpers.signal, async () => {
          await clearBytecodeWitness();
          return prepareBytecode(plan.environmentArtifacts, plan.config.python, helpers, report);
        }));
    } catch (error) {
      helpers.signal.throwIfAborted();
      report({ bytecodeWarning: error.message });
      return false;
    } finally { prepareMigratedBytecode(); }
  }

  let bytecodeTimer, bytecodeRepair, stopBytecode;
  let bytecodeRequested = false, bytecodeInvalidated = false;
  // Existing managed installations may have come from a migration that copied
  // the layer receipts but omitted the derived files. This work needs no probe,
  // wheel downloads, or CUDA access, and yields to an explicit install.
  function prepareMigratedBytecode({ invalidate = false } = {}) {
    bytecodeRequested = true;
    bytecodeInvalidated ||= invalidate;
    scheduleBytecode();
  }

  function scheduleBytecode(retry = 0) {
    if (!bytecodeRequested || !root || !python || lifetime.signal.aborted
        || activeJobs.size || bytecodeTimer || bytecodeRepair) return;
    bytecodeTimer = setTimeout(() => {
      bytecodeTimer = undefined;
      if (activeJobs.size) return;
      bytecodeRequested = false;
      const invalidated = bytecodeInvalidated;
      bytecodeInvalidated = false;
      stopBytecode = new AbortController();
      const signal = AbortSignal.any([lifetime.signal, stopBytecode.signal]);
      let nextRetry = 0;
      bytecodeRepair = repairInstalledBytecode(signal, invalidated).then(acquired => {
        if (!acquired && retry < 3) {
          bytecodeRequested = true;
          bytecodeInvalidated ||= invalidated;
          nextRetry = retry + 1;
        }
      }).catch(() => {
        if (stopBytecode.signal.aborted) {
          bytecodeRequested = true;
          bytecodeInvalidated ||= invalidated;
        }
      }).finally(() => {
        bytecodeRepair = stopBytecode = undefined;
        scheduleBytecode(nextRetry);
      });
    }, bytecodeDelayMs * 2 ** retry);
    bytecodeTimer.unref();
  }

  async function repairInstalledBytecode(signal, invalidated) {
    const before = await readBytecodeWitness(receipts, bytecodeIdentity);
    signal.throwIfAborted();
    if (before.hit && !invalidated || !before.projection.length) return true;
    const release = await acquireStorageMutation();
    if (!release) return false;
    try {
      await locked('shared-bytecode', signal, () => pool.withArtifactLock(bytecodeLock, signal, async () => {
        const current = await readBytecodeWitness(receipts, bytecodeIdentity);
        if (current.hit && !invalidated || !current.projection.length) return;
        requireOrdinary(receipts, true);
        await clearBytecodeWitness();
        const jobs = [];
        const input = { root, projection: current.projection, version, platform };
        const append = job => jobs.push(job);
        const safeToSeal = recipe === undefined && assets === ASSETS
          ? await planBytecodeInWorker(input, signal, append)
          : await planInstalledBytecode({ ...input, recipe, assets, signal }, append);
        const helpers = { python, spawn, helper, workingDirectory: root, signal };
        if (!await compileBytecode(jobs, version, helpers, () => {}, true) || !safeToSeal) return;
        const verified = await readBytecodeWitness(receipts, bytecodeIdentity);
        signal.throwIfAborted();
        // Another process may stage a new projection while we compile. A
        // changed set is verified on the next scheduled pass.
        if (current.projection.join(',') !== verified.projection.join(',')) {
          bytecodeRequested = true;
          return;
        }
        requireOrdinary(receipts, true);
        await writeFile(path.join(receipts, verified.name), '', { flag: 'wx' }).catch(error => {
          if (error.code !== 'EEXIST') throw error;
        });
      }));
    } finally { release(); }
    return true;
  }

  async function recoverComponent(artifact, signal) {
    const directory = component(artifact);
    try { requireOrdinary(directory, true); }
    catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^(?:instance-[a-f0-9-]{36}|r-[a-f0-9]{16})$/.test(entry.name)) continue;
      const location = path.join(directory, entry.name);
      if (!await existing(artifact, signal, location)) continue;
      await activate(location);
      return location;
    }
    return null;
  }

  function installedModel(plan, device) {
    const location = paths.installedRoot(plan.assetId, device);
    return location && !damagedViews.has(location) ? location : null;
  }

  async function recordProbe(view, device, torchOnly = false) {
    requireOrdinary(view, true);
    const receipt = path.join(view, paths.deviceProbeFile(device, torchOnly));
    await writeFile(receipt, '', { flag: 'wx' }).catch(error => {
      if (error.code !== 'EEXIST' || !paths.deviceProbed(view, device, torchOnly)) throw error;
    });
  }

  function legacySources() {
    return [paths, ...legacySourceRoots.map(source => installationPaths(source, recipe, platform, assets))]
      .flatMap(source => source.legacyRoots())
      .map(root => ({ ...root, targets: root.artifact && new Map(root.artifact.members.map(row => [row.target, row])) }));
  }

  function* donorCandidates(row, alternatives) {
    for (const { location, targets, relocated, layerMounts } of alternatives) {
      for (const old of row.legacyTargets ?? [row.target]) {
        const target = relocated ? old.replace(/^common\//, 'aimnet/') : old;
        const known = targets?.get(target);
        if (targets && (known?.sha256 !== row.sha256 || known.bytes !== row.bytes)) continue;
        const [group, ...relative] = target.split('/');
        const candidates = layerMounts
          ? (layerMounts[group] ?? []).map(folder => path.join(location, folder, ...relative))
          : [path.join(location, target)];
        for (const candidate of candidates) yield { location, candidate };
      }
    }
  }

  function legacyFiles(artifact, roots) {
    const alternatives = roots.filter(root => !root.artifact || root.sha256 === artifact.sha256);
    const files = [];
    for (const row of artifact.members) {
      let file;
      for (const { candidate } of donorCandidates(row, alternatives)) {
        try {
          if (requireOrdinary(candidate, false).size === row.bytes) { file = candidate; break; }
        } catch { /* An incomplete old instance is not a donor for this member. */ }
      }
      if (!file) return null;
      files.push(file);
    }
    return files;
  }

  async function availableDonor(artifact, roots, inventory) {
    const alternatives = roots.filter(root => !root.artifact || root.sha256 === artifact.sha256);
    const files = [];
    for (const row of artifact.members) {
      let file;
      for (const { location, candidate } of donorCandidates(row, alternatives)) {
        if (await inventory.member(location, candidate, artifact.layer ? undefined : row.bytes)) {
          file = candidate;
          break;
        }
      }
      if (!file) return null;
      files.push(file);
    }
    return files;
  }

  async function projectedMembers(artifact, root, inventory) {
    for (const { target } of artifact.members) {
      if (!await inventory.member(root, path.join(root, target))) return false;
    }
    return true;
  }

  async function presentLayer(artifact, inventory) {
    return !!await existing(artifact) && projectedMembers(artifact, paths.layerRoot, inventory);
  }

  function archiveBytes(artifacts) {
    return [...new Map(artifacts.map(artifact => [artifact.sha256, artifact.bytes])).values()]
      .reduce((sum, bytes) => sum + bytes, 0);
  }

  async function describeTorch(plan, device) {
    let donors;
    let installed = true;
    const inventory = createProjectionInventory();
    const downloads = [];
    for (const artifact of plan.artifacts) {
      if (await presentLayer(artifact, inventory)) continue;
      installed = false;
      if (!await pool.has(artifact) && !await availableDonor(artifact, donors ??= legacySources(), inventory)) downloads.push(artifact);
    }
    const downloadBytes = archiveBytes(downloads);
    let sharedPath;
    let ready = false;
    if (installed) {
      // A model probe exercises the same versioned Torch files when all common
      // artifacts are installed, so a working device need not be installed twice.
      const view = installedModel(plan, device);
      const probed = (view && paths.deviceProbed(view, device, true)) ||
        [...Object.keys(assets), anysolvAssetId].some(assetId => {
          const model = paths.installedSharedRoot(assetId, device);
          return model && !damagedViews.has(model) && paths.deviceProbed(model, device);
        });
      try {
        sharedPath = paths.sharedLocations(plan, { verifyReceipts: true })?.roots.common[0];
        ready = Boolean(sharedPath && probed);
      } catch { /* A missing shared directory is repaired during install. */ }
    }
    const { python, torch, cuda } = plan.config;
    return { downloadBytes, requiresImport: false, environment: {
      ready, sharedReady: ready, deviceVerified: ready, downloadBytes, python, torch, cuda, sharedPath,
    } };
  }

  async function describe(plan, device, mirror = 'official', weightOnly = false) {
    if (plan.torchOnly) return describeTorch(plan, device);
    const shared = paths.installedSharedRoot(plan.assetId, device);
    const sharedModel = shared && !damagedViews.has(shared) ? shared : null;
    const env = paths.installedEnvironment(plan, device);
    const installed = sharedModel ?? (damagedViews.has(env) ? null : env);
    const weightArtifact = plan.artifacts.find(entry => entry.kind === 'weight');
    const asset = paths.assetFor(plan.assetId);
    const importedState = plan.requiresImport ? await readImportedWeight(cacheRoot, asset, () => !weightOnly) : null;
    const imported = importedState?.status === 'imported' ? importedState : null;
    let donors;
    const present = new Set();
    const cached = new Set();
    const installedLayers = new Set();
    const inventory = createProjectionInventory();
    for (const artifact of plan.artifacts) {
      const exists = artifact.layer && !weightOnly
        ? await presentLayer(artifact, inventory) : await existing(artifact);
      if (exists || artifact.layer && weightOnly && installed || artifact === weightArtifact && sharedModel) {
        present.add(artifact.key);
        if (artifact.layer && exists) installedLayers.add(artifact.key);
        continue;
      }
      if (weightOnly) continue;
      if (await pool.has(artifact)) {
        cached.add(artifact.key);
        continue;
      }
      const retained = await availableDonor(artifact, donors ??= legacySources(), inventory);
      if (retained && (artifact.layer || await matches(path.dirname(retained[0]),
        [{ ...artifact.members[0], target: path.basename(retained[0]) }], lifetime.signal))) present.add(artifact.key);
    }
    const current = installed && (weightOnly || plan.environmentArtifacts.every(artifact => installedLayers.has(artifact.key)))
      ? installed : null;
    let standalone, legacy;
    if (!current) {
      const olderModel = paths.installedStandaloneRoot(plan.assetId, device);
      const olderEnv = paths.installedEnvironment(plan.legacy, device);
      const candidates = new Set([olderModel, olderEnv]);
      for (const candidate of candidates) {
        if (!candidate || damagedViews.has(candidate)) continue;
        let complete = true;
        if (!weightOnly) {
          for (const artifact of plan.legacy?.environmentArtifacts ?? []) {
            if (!await projectedMembers(artifact, candidate, inventory)) { complete = false; break; }
          }
        }
        if (!complete) continue;
        standalone = candidate;
        if (candidate === olderModel && weightArtifact) present.add(weightArtifact.key);
        break;
      }
      if (!standalone) {
        const legacyModel = paths.legacyShared?.(plan.assetId, device);
        legacy = legacyModel || paths.legacyShared?.(plan.assetId, device, true);
        if (legacyModel && weightArtifact) present.add(weightArtifact.key);
      }
    }
    const view = current || standalone || legacy?.view;
    const common = plan.environmentArtifacts.filter(artifact => artifact.members.some(member =>
      member.legacyTargets?.some(target => target.startsWith('common/')) ?? member.target.startsWith('common/')));
    const deviceVerified = Boolean(view && paths.deviceProbed(view, device));
    const compatible = !deviceVerified && (paths.legacyCompatibleRoot(plan.assetId, device) || paths.legacyEnvironment(plan.assetId, device));
    const upgradeReason = compatible ? 'shared-ops' : !deviceVerified && paths.legacyGasRoot(plan.assetId, device) ? 'missing-d3' : undefined;
    const layout = view && view === legacy?.view ? legacy.layout : sharedModel && current ? paths.locations(sharedModel, plan.assetId, device)
      : env && current ? paths.sharedLocations(plan) : null;
    const environment = { ready: Boolean(view), sharedReady: Boolean(view) || common.every(artifact => present.has(artifact.key)),
      ...(view ? { sharedPath: layout?.roots.common?.[0] ?? path.join(view, 'common') } : {}),
      downloadBytes: current || standalone || weightOnly && view ? 0 : archiveBytes(plan.environmentArtifacts.filter(artifact =>
        !present.has(artifact.key) && !cached.has(artifact.key))),
      python: plan.config.python, torch: view && view === legacy?.view ? legacy.torch : plan.config.torch,
      cuda: view && view === legacy?.view ? legacy.cuda : plan.config.cuda,
      deviceVerified, ...(upgradeReason ? { upgradeRequired: true, upgradeReason } : {}) };
    const weightReady = plan.requiresImport ? Boolean(imported) : !weightArtifact || present.has(weightArtifact.key);
    const downloadable = cacheRoot && plan.userWeightDownload;
    const download = downloadable ?? weightArtifact;
    const requiresImport = plan.requiresImport && !downloadable;
    const url = asset.assetId === anysolvAssetId ? undefined : weightUrl(asset, download, mirror);
    const official = asset.assetId === anysolvAssetId ? undefined : weightUrl(asset, download);
    const alternate = official && weightUrl(asset, download, 'hf-mirror');
    const linkedVariant = plan.requiresImport && mirror === 'hf-mirror' && asset.weightVariants?.find(variant => variant.downloadUrl);
    const shownIdentity = imported?.identity ?? (linkedVariant || asset);
    const stored = weightArtifact && paths.cachedWeight(plan.assetId, device);
    let origin;
    if (stored) {
      try { origin = JSON.parse(await readFile(path.join(stored.root,'.weight-source.json'),'utf8')).origin; } catch { /* Older verified weights have no acquisition receipt. */ }
    }
    const weightCached = download && (downloadable ? weightOnly || await pool.has(download) : cached.has(download.key));
    const weight = { ready: weightReady, requiresImport, fileName:asset.fileName, bytes:shownIdentity.bytes,
      ...(imported ? { sha256: shownIdentity.sha256, source: shownIdentity.source } : {}),
      downloadUrl:url, host:url && new URL(url).hostname, mirrorAvailable:Boolean(alternate && alternate !== official),
      ...(downloadable ? { officialDownloadUrl: official, mirrorDownloadUrl: alternate } : {}),
      installedPath: imported?.file ?? stored?.file, origin: imported && !downloadable ? 'local' : origin,
      downloadBytes: weightReady || !download || weightCached ? 0 : download.bytes };
    return { downloadBytes: environment.downloadBytes + weight.downloadBytes, requiresImport,
      environment, weight };
  }

  function legacyWeightFile(plan, device, member) {
    const sources = [paths, ...legacySourceRoots.map(source => installationPaths(source, recipe, platform, assets))];
    for (const source of sources) {
      const alternate = device === 'cpu' ? 'gpu' : 'cpu';
      for (const candidate of [device, alternate]) {
        const stored = source.cachedWeight(plan.assetId, candidate);
        const views = [source.installedRoot(plan.assetId, candidate), source.legacyCompatibleRoot(plan.assetId, candidate),
          source.legacyGasRoot(plan.assetId, candidate)];
        const files = views.filter(Boolean).map(view => path.join(view, member.target));
        if (stored && !damagedComponents.has(stored.root)) files.unshift(stored.file);
        for (const file of new Set(files)) {
          try { if (requireOrdinary(file, false).size === member.bytes) return file; }
          catch { /* An incomplete old weight is no donor. */ }
        }
      }
    }
    return undefined;
  }

  async function recordLocalWeight(location, signal) {
    const temporary = path.join(location, '.weight-source-' + randomUUID() + '.tmp');
    await writeFile(temporary, JSON.stringify({ schema: 1, origin: 'local' }), { flag: 'wx' });
    try {
      signal.throwIfAborted();
      await rename(temporary, path.join(location, '.weight-source.json'));
    } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  }

  function fetchWeight(asset, artifact, signal, job, transaction) {
    const { mirror } = job;
    const url = weightUrl(asset, artifact, mirror);
    let sampleTime = performance.now(), sampleBytes = 0;
    return pool.acquire(artifact, { signal, policy: mirror, transaction,
      onProgress: ({ receivedBytes, resumedBytes, networkBytes, host, mirrorHost, reused }) => {
        if (reused) return;
        const now = performance.now(), elapsed = now - sampleTime;
        const reset = mirrorHost !== job.state.activeMirrorHost || networkBytes < sampleBytes;
        if (job.state.stage === 'downloading' && receivedBytes !== artifact.bytes && elapsed < 250
            && !reset) return;
        const speedBytesPerSec = reset ? undefined : elapsed >= 250
          ? (networkBytes - sampleBytes) * 1000 / elapsed : job.state.speedBytesPerSec;
        if (reset || elapsed >= 250) { sampleTime = now; sampleBytes = networkBytes; }
        publish(job, { phase: 'downloading', stage: networkBytes > 0 ? 'downloading' : 'connecting',
          host: host ?? new URL(url).hostname, fileName: asset.fileName, downloadBytes: artifact.bytes,
          activeMirrorHost: mirrorHost, resumedBytes, speedBytesPerSec,
          progress: { receivedBytes, totalBytes: artifact.bytes } });
      },
    });
  }

  async function acquireWeight(plan, device, artifact, signal, job, { legacyFile, beforePublish } = {}) {
    const asset = paths.assetFor(plan.assetId);
    const member = artifact.members[0];
    const report = details => publish(job, details);
    return locked('artifact:' + artifact.key, signal, async () => {
      const { sourcePath } = job;
      if (!sourcePath) {
        const installed = await existing(artifact, signal) ?? await recoverComponent(artifact, signal);
        if (installed) {
          await beforePublish?.();
          return { location: installed, downloadBytes: 0 };
        }
      }
      await ownDirectory(root);
      const container = await ownDirectory(component(artifact));
      const stagingName = componentStageName(artifact.key);
      const transaction = await createNetTransaction(root, [...leafNames([artifact]), stagingName + '/.weight-source.json']);
      activeTransactions.add(path.basename(transaction));
      const staging = path.join(transaction, stagingName);
      const file = path.join(staging, member.target);
      const names = [member.target, '.component.json', '.weight-source.json'];
      // All possible leaves, including provenance, must be known to temporary storage.
      let destination;
      let promoted = false;
      let active = false;
      try {
        await ownDirectory(path.dirname(file));
        const mismatch = () => weightMismatch(asset);
        let origin = sourcePath ? 'local' : 'verified';
        let downloadBytes = 0;
        const selected = sourcePath ?? legacyFile ?? legacyWeightFile(plan, device, member);
        if (selected) {
          try {
            const stat = sourcePath ? await userSource(selected) : requireOrdinary(selected, false);
            if (stat.size !== asset.bytes) throw mismatch();
            await stageWeight(createReadStream(selected, { signal }), file, member, { signal, mismatch });
          } catch (error) {
            signal.throwIfAborted();
            if (sourcePath) throw error;
            await unlink(file).catch(failure => { if (failure.code !== 'ENOENT') throw failure; });
            origin = 'download';
          }
        } else origin = 'download';

        if (origin === 'download') {
          const fetched = await fetchWeight(asset, artifact, signal, job, transaction);
          if (fetched.reused) { origin = 'verified'; downloadBytes = 0; }
          else downloadBytes = fetched.networkBytes;
          await stageWeight(createReadStream(fetched.file, { signal }), file, member, { signal, mismatch });
        }
        report(localStage('verifying', 'verifying'));
        await beforePublish?.();

        // An exact active copy verified in this process needs only the new provenance.
        if (sourcePath) {
          const installed = await existing(artifact);
          if (installed) {
            const stat = requireOrdinary(path.join(installed, member.target), false);
            if (stat.ino !== 0 && verified.has(fileIdentity(stat) + ':' + member.sha256)) {
              await recordLocalWeight(installed, signal);
              return { location: installed, downloadBytes };
            }
          }
        }

        await writeFile(path.join(staging, '.component.json'), artifact.key, { flag: 'wx' });
        await writeFile(path.join(staging, '.weight-source.json'), JSON.stringify({ schema: 1, origin }), { flag: 'wx' });
        signal.throwIfAborted();
        destination = instance(container);
        await rename(staging, destination);
        promoted = true;
        const stat = requireOrdinary(path.join(destination, member.target), false);
        verified.set(fileIdentity(stat) + ':' + member.sha256, true);
        await activate(destination, activeName, signal);
        active = true;
        retiredWeights.set(container, { artifact, names });
        await pool.consume(artifact).catch(() => {});
        return { location: destination, downloadBytes };
      } finally {
        try {
          if (promoted && !active) await clearFiles(destination, names);
        } finally {
          await finishNetTransaction(transaction);
          activeTransactions.delete(path.basename(transaction));
          await netTemporaryStorage(root, true, path.basename(transaction));
        }
      }
    });
  }

  async function probeWeightEnvironment(plan, device, signal) {
    const currentModel = paths.installedSharedRoot(plan.assetId, device);
    const readyModel = paths.readyRoot(plan.assetId, device);
    const ready = paths.readyEnvironment(plan, device);
    const installed = ready ?? paths.installedEnvironment(plan, device) ?? currentModel;
    const family = paths.assetFor(plan.assetId).family;
    const verifiedSibling = () => Object.values(assets).some(({ assetId, family: otherFamily }) => {
      if (otherFamily !== family || assetId === plan.assetId) return false;
      try {
        const sibling = paths.sharedPlan(assetId, device);
        if (sibling?.environmentKey !== plan.environmentKey) return false;
        const model = paths.readyRoot(assetId, device);
        const siblingView = paths.readyEnvironment(sibling, device)
          ?? (model && paths.locations(model, assetId, device) && model);
        return siblingView && !damagedViews.has(siblingView);
      } catch { return false; }
    });
    if (plan.environmentArtifacts.some(row => damagedComponents.has(row.key))) return null;
    if ((!installed || damagedViews.has(installed)) && !verifiedSibling()) return null;
    let layout;
    try { layout = paths.sharedLocations(plan, { verifyReceipts: true }); }
    catch { return null; }
    if (!layout) return null;
    if (readyModel && paths.locations(readyModel, plan.assetId, device) && !damagedViews.has(readyModel)) {
      return { readyModel: true };
    }
    if (!installed || damagedViews.has(installed)) return { readyModel: false };
    await locked('family-probe:' + plan.environmentKey + ':' + device, signal, async () => {
      if (paths.deviceProbed(installed, device)) return;
      if (!verifiedSibling()) {
        await runHelper({ python, spawn, helper, workingDirectory: root, signal },
          { action: 'probe', view: installed, config: plan.config, device, layout });
      }
      signal.throwIfAborted();
      await recordProbe(installed, device);
    });
    return { readyModel: false };
  }

  async function activateWeightModel(plan, device) {
    const model = paths.readyRoot(plan.assetId, device);
    if (model && !damagedViews.has(model) && paths.locations(model, plan.assetId, device)) return;
    const directory = await ownDirectory(path.join(paths.setPath(plan), 'r-' + randomUUID().replaceAll('-', '').slice(0, 16)));
    let active = false;
    try {
      await writeFile(path.join(directory, 'runtime.json'), JSON.stringify(plan.runtime), { flag: 'wx' });
      await writeFile(path.join(directory, '.installed.json'), plan.key, { flag: 'wx' });
      await recordProbe(directory, device);
      await activate(directory, paths.modelPointer(device));
      active = true;
      if (!paths.readyRoot(plan.assetId, device)) throw new Error('NET 环境就绪校验失败。');
    } finally {
      if (!active) await clearFiles(directory, ['runtime.json', '.installed.json', paths.deviceProbeFile(device)]);
    }
  }

  async function installUserWeight(plan, device, signal, job) {
    const asset = paths.assetFor(plan.assetId);
    const { sourcePath } = job;
    const download = sourcePath ? undefined : plan.userWeightDownload;
    const mismatch = () => weightMismatch(asset);
    const identity = sourcePath ? weightBySize(asset, (await userSource(sourcePath)).size) : asset;
    if (!identity) throw mismatch();
    return locked('user-weight:' + asset.assetId, signal, async () => {
      let environment;
      async function preparePublication() {
        publish(job, localStage('verifying', 'verifying'));
        await job.beforeCommit?.();
        environment = await probeWeightEnvironment(plan, device, signal);
        signal.throwIfAborted();
      }
      if (download && (await readImportedWeight(cacheRoot, asset, () => true)).status === 'imported') {
        await preparePublication();
        if (environment && !environment.readyModel) await activateWeightModel(plan, device);
        return 0;
      }

      await ownDirectory(cacheRoot);
      const target = importedWeightPath(cacheRoot, asset, identity);
      const temporary = path.join(cacheRoot, '.import-' + process.pid + '-' + randomUUID() + '.tmp');
      const marker = temporary + '.owner.json';
      let transaction;
      try {
        let fetched;
        if (download) {
          await ownDirectory(root);
          transaction = await createNetTransaction(root, [download.sha256 + '.src']);
          activeTransactions.add(path.basename(transaction));
          fetched = await fetchWeight(asset, download, signal, job, transaction);
        }
        await writeFile(marker, JSON.stringify({ schema: 1, pid: process.pid,
          ownerIdentity: await storageOwnerIdentity.current() }), { flag: 'wx', mode: 0o600 });
        await stageWeight(createReadStream(sourcePath ?? fetched.file, { signal }), temporary, identity, { signal, mismatch });
        await preparePublication();
        try { requireOrdinary(target, false); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        await rename(temporary, target);
        if (environment && !environment.readyModel) await activateWeightModel(plan, device);
        await activateImportedWeight(cacheRoot, asset, identity, signal);
        verified.set(fileIdentity(requireOrdinary(target, false)) + ':' + identity.sha256, true);
        if (download) await pool.consume(download).catch(() => {});
        return fetched?.networkBytes ?? 0;
      } finally {
        try {
          await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
          await unlink(marker).catch(error => { if (error.code !== 'ENOENT') throw error; });
        } finally {
          if (transaction) {
            await finishNetTransaction(transaction);
            activeTransactions.delete(path.basename(transaction));
            await netTemporaryStorage(root, true, path.basename(transaction));
          }
        }
      }
    });
  }

  async function installWeight(plan, device, signal, job) {
    const report = details => publish(job, details);
    report(localStage('verifying', 'verifying', { requiresImport: plan.requiresImport && !plan.userWeightDownload }));
    let downloadBytes;
    if (plan.requiresImport) {
      downloadBytes = await installUserWeight(plan, device, signal, job);
    } else {
      let environment;
      const beforePublish = async () => {
        await job.beforeCommit?.();
        environment = await probeWeightEnvironment(plan, device, signal);
      };
      const artifact = plan.artifacts.find(row => row.kind === 'weight');
      const acquired = await acquireWeight(plan, device, artifact, signal, job, { beforePublish });
      downloadBytes = acquired.downloadBytes;
      if (environment && !environment.readyModel) await activateWeightModel(plan, device);
      if (!job.sourcePath) await recordStorage(plan, acquired.location);
    }
    // Completion is scoped to the verified weight. Any explicit follow-up
    // plan, including a weight plan, inspects the installed environment.
    return report(localStage('ready', undefined, { ...await describe(plan, device, job.mirror, true), downloadBytes }));
  }

  async function recordStorage(plan, weightRoot) {
    try { await recordInstalledStorage?.(plan, { weightRoot }); }
    catch { /* Maintenance bookkeeping must not change the installed runtime's status. */ }
  }

  async function prepareEnvironment(artifacts, local, locations, helpers, transaction, report, policy) {
    const { signal } = helpers;
    const itemTotal = artifacts.length;
    let downloadBytes = 0;
    let receivedBytes = 0;
    let resumedBytes = 0;
    let transferredBytes = 0;
    let lastProgress = -Infinity;
    let sampleTime = performance.now();
    let sampleBytes = 0;
    let speedBytesPerSec;
    const destination = paths.layerRoot;

    const fileName = artifact => path.posix.basename(new URL(artifact.url).pathname);

    async function acquire({ artifact, itemIndex }, group, stopSiblings) {
      return wheelSlot(group, async () => {
        let wheelBytes = 0, wheelResumed = 0, wheelTransferred = 0, firstUpdate = true;
        let host = new URL(artifact.url).hostname, activeMirrorHost;
        const requestStage = (stage, force = false) => {
          const now = performance.now();
          if (!force && now - lastProgress < 250) return;
          const elapsed = now - sampleTime;
          if (elapsed >= 250) {
            speedBytesPerSec = Math.max(0, transferredBytes - sampleBytes) * 1000 / elapsed;
            sampleTime = now;
            sampleBytes = transferredBytes;
          }
          lastProgress = now;
          report({ phase: 'downloading', stage, downloadBytes, host, activeMirrorHost, resumedBytes,
            fileName: fileName(artifact), speedBytesPerSec,
            itemIndex, itemTotal, progress: { receivedBytes, totalBytes: downloadBytes } });
        };
        try {
          const fetched = await pool.acquire(artifact, { signal: group, policy, transaction,
            onProgress: update => {
              if (update.reused) {
                if (receivedBytes === 0) downloadBytes -= artifact.bytes;
                else receivedBytes += artifact.bytes;
                return;
              }
              const changedHost = update.mirrorHost !== activeMirrorHost;
              const nextTransferred = update.networkBytes;
              host = update.host ?? host;
              activeMirrorHost = update.mirrorHost;
              receivedBytes += update.receivedBytes - wheelBytes;
              resumedBytes += update.resumedBytes - wheelResumed;
              transferredBytes += nextTransferred - wheelTransferred;
              wheelBytes = update.receivedBytes;
              wheelResumed = update.resumedBytes;
              wheelTransferred = nextTransferred;
              requestStage(receivedBytes ? 'downloading' : 'connecting', firstUpdate || changedHost || receivedBytes === downloadBytes);
              firstUpdate = false;
            },
          });
          return await stageNetComponentArchive(artifact, fetched.file, path.join(transaction, artifact.key + '.download'), group);
        } catch (error) {
          stopSiblings.abort(error);
          throw error;
        }
      });
    }

    async function batch(jobs) {
      if (!jobs.length) return [];
      const siblings = new AbortController();
      const group = AbortSignal.any([signal, siblings.signal]);
      const withoutSource = jobs.filter(command => !command.localFiles);
      downloadBytes += withoutSource.reduce((sum, { artifact }) => sum + artifact.bytes, 0);
      const fetching = await Promise.allSettled(withoutSource.map(async command => {
        command.source = await acquire(command, group, siblings);
      }));
      group.throwIfAborted();
      const failed = fetching.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;

      const fallback = new Set();
      const extracting = itemIndex => report(localStage('installing', 'extracting', {
        fileName: fileName(artifacts[itemIndex - 1]), itemIndex, itemTotal, downloadBytes, resumedBytes,
        progress: { receivedBytes, totalBytes: downloadBytes },
      }));
      extracting(jobs[0].itemIndex);
      await locked('shared-layer-commit', signal, () => runHelper(helpers,
        { action: 'components', transaction, jobs }, update => {
          if (Number.isSafeInteger(update.itemIndex) && update.itemIndex >= 1 && update.itemIndex <= itemTotal)
            extracting(update.itemIndex);
          if (Number.isSafeInteger(update.fallbackIndex)) fallback.add(update.fallbackIndex);
        }));
      for (const command of jobs) {
        if (fallback.has(command.itemIndex)) continue;
        const { artifact } = command;
        if (!paths.installedLayer(artifact)) throw new Error('NET 运行库未生成安装回执。');
        locations.set(artifact.key, destination);
        damagedComponents.delete(artifact.key);
        await pool.consume(artifact).catch(() => {});
      }
      return jobs.filter(command => fallback.has(command.itemIndex));
    }

    await lockWheels(artifacts.map(artifact => artifact.key).sort(), signal, async () => {
      const jobs = [];
      for (const [index, artifact] of artifacts.entries()) {
        const shared = await existing(artifact, signal);
        if (shared) locations.set(artifact.key, shared);
        else jobs.push({ artifact, destination, itemIndex: index + 1, localFiles: local.get(artifact.key) });
      }
      const fallback = await batch(jobs);
      for (const command of fallback) {
        const { artifact } = command;
        await clearFiles(path.join(transaction, componentStageName(artifact.key)),
          ['.component.json', ...artifact.members.map(member => member.target)]);
        delete command.localFiles;
      }
      await batch(fallback);
      if (integrity.cacheEnabled && jobs.length) {
        for (const { artifact, itemIndex } of jobs) {
          report(localStage('verifying', 'verifying', { fileName: fileName(artifact), itemIndex, itemTotal }));
          if (!await integrity.validate(artifact, signal)) throw new Error('NET 运行库安装后校验失败。');
        }
      }
    });
    return { receivedBytes, downloadBytes, resumedBytes, transferredBytes };
  }

  async function install(plan, device, part, signal, job) {
    if (part === 'weight') return installWeight(plan, device, signal, job);
    const report = details => publish(job, details);
    const { mirror } = job;
    const environmentOnly = part === 'environment';
    const userWeightBytes = !environmentOnly && cacheRoot && plan.userWeightDownload
      ? await installUserWeight(plan, device, signal, job) : 0;
    report(localStage('verifying', 'verifying', { requiresImport: plan.requiresImport && !plan.userWeightDownload }));
    const installed = paths.installedSharedRoot(plan.assetId, device);
    const view = environmentOnly ? paths.installedEnvironment(plan, device) : null;
    const requested = environmentOnly ? plan.environmentArtifacts : plan.artifacts;
    const unrequested = environmentOnly ? plan.artifacts.filter(artifact => artifact.kind !== 'archive') : [];
    const helpers = { python, spawn, helper, workingDirectory: root, signal };
    const locations = new Map();
    const local = new Map();
    let donors;
    for (const artifact of plan.artifacts) {
      signal.throwIfAborted();
      const location = await existing(artifact, signal)
        ?? (!artifact.layer && requested.includes(artifact) ? await recoverComponent(artifact, signal) : null);
      if (location) locations.set(artifact.key, location);
      else {
        const files = legacyFiles(artifact, donors ??= legacySources());
        if (files) local.set(artifact.key, files);
      }
    }
    const recheck = installed && plan.artifacts.every(artifact => locations.has(artifact.key)) ? installed
      : view && plan.environmentArtifacts.every(artifact => locations.has(artifact.key))
        && !unrequested.every(artifact => locations.has(artifact.key) || local.has(artifact.key)) ? view : null;
    if (recheck) {
      await prepareInstalledBytecode(plan, helpers, report);
      await runHelper(helpers, { action: 'probe', view: recheck, config: plan.config, device, layout: paths.sharedLocations(plan) });
      await recordProbe(recheck, device, plan.torchOnly);
      damagedViews.delete(recheck);
      await recordStorage(plan);
      return report(localStage('ready', undefined, { ...(await describe(plan, device, mirror)), downloadBytes: userWeightBytes }));
    }
    if (installed) damagedViews.add(installed);
    if (view) damagedViews.add(view);

    const complete = unrequested.every(artifact => locations.has(artifact.key) || local.has(artifact.key));
    const viewKey = complete ? plan.key : plan.environmentKey;
    const toPrepare = (complete ? plan.artifacts : requested).filter(artifact => !locations.has(artifact.key));
    report(localStage('installing', undefined, {
      downloadBytes: toPrepare.reduce((sum, artifact) => sum + (local.has(artifact.key) ? 0 : artifact.bytes), 0),
    }));
    await ownDirectory(path.join(paths.layerRoot, 'receipts'));
    await ownDirectory(paths.setPath(plan));
    const modelDirectory = path.join(paths.setPath(plan), 'r-' + randomUUID().replaceAll('-', '').slice(0, 16));
    const viewNames = ['runtime.json', '.installed.json', paths.deviceProbeFile(device, plan.torchOnly)];
    const transaction = await createNetTransaction(root, leafNames(toPrepare.filter(artifact => artifact.layer), viewKey, viewNames));
    activeTransactions.add(path.basename(transaction));
    let activated = false;
    let transfers;
    let weightRoot;
    try {
      transfers = await prepareEnvironment(toPrepare.filter(artifact => artifact.layer), local, locations, helpers, transaction, report, mirror);
      for (const artifact of toPrepare.filter(artifact => !artifact.layer)) {
        const acquired = await acquireWeight(plan, device, artifact, signal, job,
          { legacyFile: local.get(artifact.key)?.[0] });
        locations.set(artifact.key, acquired.location);
        weightRoot = acquired.location;
        transfers.downloadBytes += acquired.downloadBytes;
        transfers.receivedBytes += acquired.downloadBytes;
        transfers.transferredBytes += acquired.downloadBytes;
      }
      await prepareInstalledBytecode(plan, helpers, report);
      report(localStage('installing', 'activating', { progress: { receivedBytes: transfers.receivedBytes, totalBytes: transfers.downloadBytes } }));
      const layout = paths.sharedLocations(plan, { verifyReceipts: true });
      if (!layout) throw new Error('NET 共享运行库的安装未完成。');
      await runHelper(helpers, { action: 'view', transaction, destination: modelDirectory,
        config: plan.config, key: viewKey, runtime: complete ? plan.runtime : plan.environmentRuntime, device, layout });
      await recordProbe(modelDirectory, device, plan.torchOnly);
      signal.throwIfAborted();
      await activate(modelDirectory, complete ? paths.modelPointer(device) : paths.environmentPointer(device));
      activated = true;
      const ready = complete ? paths.readyRoot(plan.assetId, device) : paths.readyEnvironment(plan, device);
      if (!ready) throw new Error('NET 环境就绪校验失败。');
    } finally {
      try {
        if (!activated) await clearFiles(modelDirectory, viewNames);
      } finally {
        await finishNetTransaction(transaction);
        activeTransactions.delete(path.basename(transaction));
        await netTemporaryStorage(root, true, path.basename(transaction));
      }
    }
    await recordStorage(plan, weightRoot);
    return report(localStage('ready', undefined, { ...(await describe(plan,device,mirror)),
      downloadBytes: transfers.transferredBytes + userWeightBytes }));
  }

  async function dispatch(input, sourcePath, beforeCommit) {
    await readPolicy();
    if (input?.action === 'status') return { ...snapshot, ...metadata(snapshot.assetId) };
    if (input?.action === 'set-mirror-policy') return setPolicy(input.policy);
    if (input?.action === 'storage' || input?.action === 'clear-temp') {
      const clear = input.action === 'clear-temp';
      if (!root) return { phase: 'idle', ...metadata(), tempBytes: 0, removedBytes: 0, skippedActive: false };
      const release = clear ? await (acquireStorageReclaim ?? acquireStorageMutation)() : undefined;
      if (clear && !release) return { ...await dispatch({ action: 'storage' }), skippedActive: true };
      try {
        const [transactions, partials] = await Promise.all([
          netTemporaryStorage(root, clear, null, activeTransactions), pool.storage(clear, { includeOffline: true }),
        ]);
        const imports = clear && acquireStorageReclaim ? await clearEndedImports() : 0;
        if (clear && acquireStorageReclaim) await drainRetiredWeights();
        return { phase: 'idle', ...metadata(), tempBytes: transactions.tempBytes + partials.tempBytes,
          removedBytes: transactions.removedBytes + partials.removedBytes + imports, skippedActive: transactions.skippedActive || partials.skippedActive };
      } finally { release?.(); }
    }
    if (input?.action === 'cancel') {
      const matching=[...activeJobs.values()].filter(job=>(!input.assetId || job.state.assetId===input.assetId)
        && (!input.device || job.state.device===input.device) && (!input.part || job.state.part===input.part));
      for (const job of matching) job.stop.abort(new Error('已取消 NET 安装。'));
      if (matching.length === 1) return matching[0].done;
      if (matching.length > 1) await Promise.all(matching.map(job => job.done));
      return snapshot;
    }
    const torchOnly = input?.assetId === sharedTorchAssetId;
    if (!['plan', 'install'].includes(input?.action) || typeof input.assetId !== 'string'
        || input.mirror!==undefined && !['official','hf-mirror'].includes(input.mirror)
        || !torchOnly && !paths.assetFor(input.assetId) || !['gpu', 'cpu'].includes(input.device ?? 'gpu')
        || input.part !== undefined && !['environment', 'weight'].includes(input.part)) {
      throw new NetError('NET_INSTALL_INPUT', '请选择已登记的 NET 模型和计算设备。');
    }
    const { assetId } = input;
    const part = input.part ?? (torchOnly && input.action === 'install' ? 'environment' : undefined);
    const device = input.device ?? await defaultNetDevice();
    if (!paths.hasProfile()) {
      const asset = paths.assetFor(assetId);
      let weight;
      if (asset && asset.assetId !== anysolvAssetId) {
        const fallbackArtifact = paths.weightFallback(assetId);
        let url;
        let official;
        try {
          url = weightUrl(asset, fallbackArtifact, input.mirror);
          official = weightUrl(asset, fallbackArtifact);
        } catch {
          url = undefined;
          official = undefined;
        }
        const importedPath = cacheRoot && path.join(cacheRoot, asset.assetId + '-' + asset.sha256 + '.model');
        const imported = importedPath
          ? await lstat(importedPath).then(stat => stat.isFile() && stat.size === asset.bytes, () => false)
          : false;
        weight = {
          ready: imported,
          requiresImport: true,
          fileName: asset.fileName,
          bytes: asset.bytes,
          downloadUrl: url,
          host: url && new URL(url).hostname,
          mirrorAvailable: !!official && new URL(official).hostname === 'huggingface.co',
          installedPath: imported ? importedPath : undefined,
          origin: imported ? 'local' : undefined,
          downloadBytes: imported ? 0 : asset.bytes,
        };
      }
      return {
        phase: 'unavailable',
        assetId,
        device,
        part,
        ...(asset && asset.assetId !== anysolvAssetId ? { requiresImport: true } : {}),
        environment: { ready: false, unsupportedManagedInstall: true },
        ...(weight ? { weight } : {}),
        error: POSIX_MANAGED_UNAVAILABLE_ERROR,
      };
    }
    let plan;
    try {
      plan = root && python && paths.sharedPlan(assetId, device);
      if (device === 'cpu' && plan) plan = paths.compatibleCpuPlan(assetId, plan) ?? plan;
    }
    catch (error) { return { phase: 'unavailable', assetId, device, part, error: error.message }; }
    if (!plan) return { phase: 'unavailable', assetId, device, part, error: '此版本暂无该模型和设备的安装清单。' };
    const mirror = input.mirror ?? mirrorPolicy;
    if (torchOnly && part === 'weight') {
      return { phase: 'unavailable', assetId, device, part, error: '共用 Torch 环境无需模型权重。' };
    }
    if (input.action === 'plan') {
      return { phase: 'idle', assetId, device, part, ...metadata(assetId), ...await describe(plan, device, mirror) };
    }
    if (part === 'weight' && assetId === anysolvAssetId) {
      return { phase: 'unavailable', assetId, device, part, error: 'AnySolv Compact 随官方组件一并安装。' };
    }
    if (part === 'weight' && plan.requiresImport && (!cacheRoot || !sourcePath && !plan.userWeightDownload)) {
      return { phase: 'unavailable', assetId, device, part, requiresImport: true,
        error: '请按官方许可取得模型权重后导入。' };
    }
    const key=jobKey(assetId,device,part);
    const existingJob=activeJobs.get(key);
    if(existingJob){
      if(sourcePath && sourcePath!==existingJob.sourcePath){
        await existingJob.done;return dispatch(input,sourcePath,beforeCommit);
      }
      return existingJob.done;
    }
    const job = { key, sourcePath, beforeCommit, mirror, state: { assetId, part, device } };
    return startJob(job, signal => locked('model:' + assetId + ':' + device, signal,
      () => install(plan, device, part, signal, job)));
  }

  function startJob(job, execute) {
    lifetime.signal.throwIfAborted();
    const { key } = job;
    stopBytecode?.abort(new Error('正在安装 NET，暂停后台字节码补齐。'));
    job.stop = new AbortController();
    job.state = { ...job.state, key, phase: 'installing', stage: 'queued' };
    const signal = AbortSignal.any([lifetime.signal, job.stop.signal]);
    activeJobs.set(key,job);
    job.done=(async()=>{
      let acquired=false;
      let release;
      try{
        await enterSlot(signal);acquired=true;
        if (idleCleanup) await idleCleanup;
        signal.throwIfAborted();
        release = await acquireStorageMutation();
        if (!release) throw new Error('正在清理共享存储，请在清理结束后重试 NET 操作。');
        return await execute(signal);
      }catch(error){
        const raw=[error.code,error.cause?.code,error.message].filter(Boolean).join(' · ');
        const detail=transferError(error);
        return publish(job,{phase:'failed',stage:undefined,error:detail ? detail+'（'+raw+'）' : raw,errorDetail:detail||raw});
      }finally{
        release?.();
        activeJobs.delete(key);
        if(acquired) leaveSlot();
        scheduleBytecode();
        void cleanIdle();
      }
    })();
    publish(job,{});
    return job.done;
  }

  async function importOfflineBundle(archivePath, device) {
    if (typeof archivePath !== 'string' || !path.isAbsolute(archivePath)
        || device !== undefined && !['cpu', 'gpu'].includes(device)) {
      throw new NetError('NET_INSTALL_INPUT', '请选择本机 NET 离线环境包和计算设备。');
    }
    if (!root || !python) return { phase: 'unavailable', error: '当前未配置 NET 共享运行库。' };
    const source = path.resolve(archivePath);
    await userSource(source);
    await readPolicy();
    const key = 'offline-bundle';
    const previous = activeJobs.get(key);
    if (previous) {
      if (previous.sourcePath === source && previous.requestedDevice === device) return previous.done;
      await previous.done;
      return importOfflineBundle(source, device);
    }
    const allowed = {};
    const artifacts = new Map();
    const projections = new Map();
    for (const target of device ? [device] : ['cpu', 'gpu']) {
      const entries = {};
      for (const assetId of [...Object.keys(assets), anysolvAssetId]) {
        const plan = paths.sharedPlan(assetId, target);
        for (const artifact of plan?.artifacts ?? []) {
          entries[artifact.sha256] = artifact.bytes;
          artifacts.set(artifact.sha256, artifact);
          const key = target + ':' + artifact.sha256;
          const references = projections.get(key) ?? new Map();
          references.set(artifact.key, artifact);
          projections.set(key, references);
        }
      }
      if (Object.keys(entries).length) allowed[target] = entries;
    }
    const job = { key, sourcePath: source, requestedDevice: device, state: { device, part: 'environment' } };
    return startJob(job, async signal => {
      await ownDirectory(root);
      const transaction = await createNetTransaction(root, [...artifacts.keys()].map(digest => digest + '.offline'));
      activeTransactions.add(path.basename(transaction));
      try {
        let found;
        await runHelper({ python, spawn, helper, workingDirectory: root, signal },
          { action: 'offline', source, transaction, allowed }, update => {
            if (Array.isArray(update.digests)) { found = update; return; }
            const { device: chosen, itemIndex, itemTotal, receivedBytes, totalBytes } = update;
            if (Number.isSafeInteger(receivedBytes) && Number.isSafeInteger(totalBytes)) {
              publish(job, localStage('verifying', 'verifying', { device: chosen, itemIndex, itemTotal,
                progress: { receivedBytes, totalBytes } }));
            }
          });
        if (!found?.digests.length || !Object.hasOwn(allowed, found.device)
            || !found.digests.every(digest => Object.hasOwn(allowed[found.device], digest))) {
          throw new Error('NET 离线包没有生成有效的组件回执。');
        }
        let importedBytes = 0;
        for (const digest of found.digests) {
          const artifact = artifacts.get(digest);
          const pending = [];
          for (const reference of projections.get(found.device + ':' + digest).values()) {
            if (!await existing(reference, signal)) pending.push(reference.key);
          }
          if (pending.length) await pool.accept(path.join(transaction, digest + '.offline'), artifact, signal, { pending });
          importedBytes += artifact.bytes;
        }
        return publish(job, localStage('ready', undefined, { device: found.device, downloadBytes: 0,
          offlineBundleImportedBytes: importedBytes, offlineBundleArtifactCount: found.digests.length }));
      } finally {
        await finishNetTransaction(transaction);
        activeTransactions.delete(path.basename(transaction));
        await netTemporaryStorage(root, true, path.basename(transaction));
      }
    });
  }

  function handle(input){return dispatch(input);}
  function importWeight(assetId,device,sourcePath,beforeCommit){
    if(typeof sourcePath!=='string'||!path.isAbsolute(sourcePath))throw Error('请选择本地权重文件。');
    return dispatch({action:'install',assetId,device,part:'weight'},sourcePath,beforeCommit);
  }

  function close() {
    lifetime.abort(new Error('ES 已退出。再次启动后可以继续安装 NET。'));
    clearTimeout(idleRetry);
    clearTimeout(bytecodeTimer);
    return Promise.allSettled([...activeJobs.values()].map(job=>job.done)).then(() => Promise.allSettled([idleCleanup, bytecodeRepair]));
  }

  void cleanIdle();
  return { handle, importWeight, importOfflineBundle, prepareMigratedBytecode, close, installing: () => activeJobs.size>0 };
}

module.exports = { createNetInstaller, planBytecodeInWorker, planInstalledBytecode, readBytecodeWitness };
