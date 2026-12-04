'use strict';

const { createHash } = require('node:crypto');
const { createReadStream, createWriteStream } = require('node:fs');
const { lstat, mkdir, readFile, readdir, rename, rmdir, unlink, writeFile } = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { ASSETS, NetError } = require('./net-model-registry.cjs');
const { activeLocation, activeName, installationPaths, requireOrdinary, anysolvAssetId } = require('./net-install-paths.cjs');
const { bytecodePlan } = require('./net-install-layers.cjs');
const { createLayerIntegrity } = require('./net-layer-integrity.cjs');
const { withIdleAbort } = require('./component-download.cjs');
const { createNetTransaction, finishNetTransaction, leafNames, netTemporaryStorage, pinNetHelper } = require('./net-install-temp.cjs');
const { stageWeight, weightMismatch } = require('./net-weight-transfer.cjs');
const { pythonEnvironment } = require('./pes-runtime.cjs');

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

function weightUrl(asset, artifact, mirror) {
  let address = artifact?.url;
  if (!address && asset.distribution === 'user') {
    const source = new URL(asset.source);
    if (source.hostname === 'github.com' && source.pathname.includes('/releases/tag/'))
      address = asset.source.replace('/releases/tag/', '/releases/download/') + '/' + encodeURIComponent(asset.fileName);
  }
  if (!address) return undefined;
  const url = new URL(address);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('权重下载地址无效。');
  if (mirror === 'hf-mirror' && url.hostname === 'huggingface.co') url.hostname = 'hf-mirror.com';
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

async function fetchAsset(fetcher, location, signal) {
  // Upstream repositories delegate immutable assets to HTTPS object storage.
  for (let redirects = 0; redirects <= 10; redirects++) {
    const url = new URL(location);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('NET 下载跳转地址无效。');
    const response = await fetcher(url, { signal, redirect: 'manual' });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    await response.body?.cancel();
    const target = response.headers.get('location');
    if (!target) throw new Error('NET 下载跳转缺少目标。');
    location = new URL(target, url);
  }
  throw new Error('NET 下载跳转过多。');
}

async function download(fetcher, artifact, file, signal, onBytes) {
  const response = await fetchAsset(fetcher, artifact.url, signal);
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('NET 官方下载源返回 HTTP ' + response.status + '。');
  }
  let size = 0;
  const digest = createHash('sha256');
  const check = new Transform({ transform(chunk, _encoding, done) {
    size += chunk.length;
    if (size > artifact.bytes) return done(new Error('NET 下载大小不符合发行清单。'));
    digest.update(chunk);
    onBytes(chunk.length);
    done(null, chunk);
  } });
  await pipeline(Readable.fromWeb(response.body), check, createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal });
  if (size !== artifact.bytes || digest.digest('hex') !== artifact.sha256) {
    throw new Error('NET 下载的 SHA-256 或字节数与发行清单不符。');
  }
}

function runHelper({ python, spawn, helper, workingDirectory, signal }, command, onProgress) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-I', '-B', '-X', 'utf8', helper], {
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

function createNetInstaller({ root, cacheRoot, python, spawn, safeStorage, downloadIdleMs = 60_000, onChange = () => {}, recipe, platform, assets = ASSETS, legacySourceRoots = [],
  fetch: fetcher = require('./component-download.cjs').componentFetch, helper = path.join(__dirname, 'chemistry', 'net_install.py') }) {
  const paths = installationPaths(root, recipe, platform, assets);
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

  function publish(job, details) {
    job.state = { ...job.state, ...details };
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
    return { phase, stage, host: undefined, fileName: undefined, speedBytesPerSec: undefined,
      itemIndex: undefined, itemTotal: undefined, ...extra };
  }

  function component(artifact) { return paths.weightContainer(artifact); }
  const instance = container => path.join(container, 'instance-' + randomUUID());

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
    const [major, minor] = version.split('.');
    const cacheTag = 'cpython-' + major + minor;
    const destination = paths.layerRoot;
    const jobs = [];
    for (const artifact of artifacts) {
      const receipt = path.join(destination, 'receipts', '.pyc-v1-' + artifact.key);
      try {
        requireOrdinary(receipt, false);
        const recorded = JSON.parse(await readFile(receipt, 'utf8'));
        if (recorded.key === artifact.key && recorded.cacheTag === cacheTag && recorded.python === version) continue;
      } catch { /* Old shared layers keep working until their next explicit installation. */ }
      const job = bytecodePlan(artifact, cacheTag);
      if (job.members.length) jobs.push(job);
    }
    if (!jobs.length) return;
    const names = jobs.flatMap(({ key, members }) => {
      const staging = 'bytecode-' + key + '/';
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
    } finally {
      await finishNetTransaction(transaction);
      activeTransactions.delete(path.basename(transaction));
      await netTemporaryStorage(root, true, path.basename(transaction));
    }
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

  async function recordProbe(view, device) {
    requireOrdinary(view, true);
    const receipt = path.join(view, paths.deviceProbeFile(device));
    await writeFile(receipt, '', { flag: 'wx' }).catch(error => {
      if (error.code !== 'EEXIST' || !paths.deviceProbed(view, device)) throw error;
    });
  }

  function legacySources() {
    return [paths, ...legacySourceRoots.map(source => installationPaths(source, recipe, platform, assets))]
      .flatMap(source => source.legacyRoots())
      .map(root => ({ ...root, targets: root.artifact && new Map(root.artifact.members.map(row => [row.target, row])) }));
  }

  function legacyFiles(artifact, roots, checkFiles) {
    const alternatives = roots.filter(root => !root.artifact || root.sha256 === artifact.sha256);
    function choose(row) {
      for (const { location, targets, relocated } of alternatives) {
        for (const old of row.legacyTargets ?? [row.target]) {
          const target = relocated ? old.replace(/^common\//, 'aimnet/') : old;
          const known = targets?.get(target);
          if (targets && (known?.sha256 !== row.sha256 || known.bytes !== row.bytes)) continue;
          const candidate = path.join(location, target);
          if (!checkFiles && known) return candidate;
          try {
            if (requireOrdinary(candidate, false).size === row.bytes) return candidate;
          } catch { /* An incomplete old instance is not a donor for this member. */ }
        }
      }
      return null;
    }
    const files = [];
    for (const row of artifact.members) {
      const file = choose(row);
      if (!file) return null;
      files.push(file);
    }
    return files;
  }

  async function describe(plan, device, mirror = 'official', weightCompletion = false) {
    const model = installedModel(plan, device);
    const env = paths.installedEnvironment(plan, device) ?? paths.installedEnvironment(plan.legacy, device);
    const view = model ?? (damagedViews.has(env) ? null : env);
    const weightArtifact = plan.artifacts.find(entry => entry.kind === 'weight');
    const asset = paths.assetFor(plan.assetId);
    const importedPath = cacheRoot && path.join(cacheRoot, plan.assetId + '-' + asset.sha256 + '.model');
    const imported = plan.requiresImport && importedPath && (weightCompletion
      ? await lstat(importedPath).then(stat => stat.isFile() && stat.size === asset.bytes, () => false)
      : await matches(cacheRoot, [{ target: path.basename(importedPath), bytes: asset.bytes, sha256: asset.sha256 }], lifetime.signal));
    let donors;
    const present = new Set();
    for (const artifact of plan.artifacts) {
      if (artifact.layer && view || artifact === weightArtifact && model || await existing(artifact)) {
        present.add(artifact.key);
        continue;
      }
      if (weightCompletion) continue;
      const retained = legacyFiles(artifact, donors ??= legacySources(), false);
      if (retained && (artifact.layer || await matches(path.dirname(retained[0]),
        [{ ...artifact.members[0], target: path.basename(retained[0]) }], lifetime.signal))) present.add(artifact.key);
    }
    const common = plan.environmentArtifacts.filter(artifact => artifact.members.some(member => member.target.startsWith('common/')));
    const deviceVerified = Boolean(view && paths.deviceProbed(view, device));
    const compatible = !deviceVerified && (paths.legacyCompatibleRoot(plan.assetId, device) || paths.legacyEnvironment(plan.assetId, device));
    const upgradeReason = compatible ? 'shared-ops' : !deviceVerified && paths.legacyGasRoot(plan.assetId, device) ? 'missing-d3' : undefined;
    const layout = model ? paths.locations(model, plan.assetId, device)
      : env && paths.installedEnvironment(plan, device) === env ? paths.sharedLocations(plan) : null;
    const environment = { ready: Boolean(view), sharedReady: Boolean(view) || common.every(artifact => present.has(artifact.key)),
      ...(view ? { sharedPath: layout?.roots.common?.[0] ?? path.join(view, 'common') } : {}),
      downloadBytes: view ? 0 : plan.environmentArtifacts.reduce((sum, artifact) => sum + (present.has(artifact.key) ? 0 : artifact.bytes), 0),
      python: plan.config.python, torch: plan.config.torch, cuda: plan.config.cuda,
      deviceVerified, ...(upgradeReason ? { upgradeRequired: true, upgradeReason } : {}) };
    const weightReady = plan.requiresImport ? Boolean(imported) : !weightArtifact || present.has(weightArtifact.key);
    const url = asset.assetId === anysolvAssetId ? undefined : weightUrl(asset, weightArtifact, mirror);
    const official = asset.assetId === anysolvAssetId ? undefined : weightUrl(asset, weightArtifact);
    const stored = weightArtifact && paths.cachedWeight(plan.assetId, device);
    let origin;
    if (stored) {
      try { origin = JSON.parse(await readFile(path.join(stored.root,'.weight-source.json'),'utf8')).origin; } catch { /* Older verified weights have no acquisition receipt. */ }
    }
    const weight = { ready: weightReady, requiresImport: plan.requiresImport, fileName:asset.fileName, bytes:asset.bytes,
      downloadUrl:url, host:url && new URL(url).hostname, mirrorAvailable:!!official && new URL(official).hostname === 'huggingface.co',
      installedPath: imported ? importedPath : stored?.file, origin: imported ? 'local' : origin,
      downloadBytes: weightReady || !weightArtifact ? 0 : weightArtifact.bytes };
    return { downloadBytes: environment.downloadBytes + weight.downloadBytes, requiresImport: plan.requiresImport,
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

  async function acquireWeight(plan, device, artifact, signal, job, { legacyFile, beforePublish } = {}) {
    const asset = paths.assetFor(plan.assetId);
    const member = artifact.members[0];
    const report = details => publish(job, details);
    return locked('artifact:' + artifact.key, signal, async () => {
      const { sourcePath, mirror } = job;
      if (!sourcePath) {
        const installed = await existing(artifact, signal) ?? await recoverComponent(artifact, signal);
        if (installed) {
          await beforePublish?.();
          return { location: installed, downloadBytes: 0 };
        }
      }
      await ownDirectory(root);
      const container = await ownDirectory(component(artifact));
      const transaction = await createNetTransaction(root, [...leafNames([artifact]), 'component-' + artifact.key + '/.weight-source.json']);
      activeTransactions.add(path.basename(transaction));
      const staging = path.join(transaction, 'component-' + artifact.key);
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
            if (requireOrdinary(selected, false).size !== asset.bytes) throw mismatch();
            await stageWeight(createReadStream(selected, { signal }), file, member, { signal, mismatch });
          } catch (error) {
            signal.throwIfAborted();
            if (sourcePath) throw error;
            await unlink(file).catch(failure => { if (failure.code !== 'ENOENT') throw failure; });
            origin = 'download';
          }
        } else origin = 'download';

        if (origin === 'download') {
          downloadBytes = artifact.bytes;
          const url = weightUrl(asset, artifact, mirror);
          let sampleTime = performance.now(), sampleBytes = 0;
          report({ phase: 'downloading', stage: 'connecting', host: new URL(url).hostname, fileName: asset.fileName,
            downloadBytes, speedBytesPerSec: undefined, progress: { receivedBytes: 0, totalBytes: downloadBytes } });
          await withIdleAbort(signal, downloadIdleMs, async (network, touch) => {
            const response = await fetchAsset(fetcher, url, network);
            touch();
            if (!response.ok || !response.body) {
              await response.body?.cancel();
              throw new Error('NET 官方下载源返回 HTTP ' + response.status + '。');
            }
            await stageWeight(Readable.fromWeb(response.body), file, member, { signal: network,
              mismatch: () => new Error('NET 下载的 SHA-256 或字节数与发行清单不符。'),
              onBytes(receivedBytes) {
                touch();
                const now = performance.now(), elapsed = now - sampleTime;
                if (job.state.stage !== 'connecting' && receivedBytes !== downloadBytes && elapsed < 250) return;
                const speedBytesPerSec = elapsed >= 250 ? (receivedBytes - sampleBytes) * 1000 / elapsed : job.state.speedBytesPerSec;
                if (elapsed >= 250) { sampleTime = now; sampleBytes = receivedBytes; }
                report({ phase: 'downloading', stage: 'downloading', speedBytesPerSec,
                  progress: { receivedBytes, totalBytes: downloadBytes } });
              },
            });
          });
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

  async function installWeight(plan, device, signal, job) {
    const report = details => publish(job, details);
    report(localStage('verifying', 'verifying', { requiresImport: plan.requiresImport }));
    let environment;
    const beforePublish = async () => {
      await job.beforeCommit?.();
      environment = await probeWeightEnvironment(plan, device, signal);
    };
    let downloadBytes = 0;
    if (plan.requiresImport) {
      const asset = paths.assetFor(plan.assetId);
      const selected = job.sourcePath;
      const mismatch = () => weightMismatch(asset);
      const stat = await lstat(selected);
      if (!stat.isFile() || stat.size !== asset.bytes) throw mismatch();
      await locked('user-weight:' + asset.assetId, signal, async () => {
        await ownDirectory(cacheRoot);
        const target = path.join(cacheRoot, `${asset.assetId}-${asset.sha256}.model`);
        const temporary = path.join(cacheRoot, '.import-' + randomUUID() + '.tmp');
        try {
          await stageWeight(createReadStream(selected, { signal }), temporary, asset, { signal, mismatch });
          await beforePublish();
          signal.throwIfAborted();
          try { requireOrdinary(target, false); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
          await rename(temporary, target);
          verified.set(fileIdentity(requireOrdinary(target, false)) + ':' + asset.sha256, true);
        } finally {
          await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
        }
      });
    } else {
      const artifact = plan.artifacts.find(row => row.kind === 'weight');
      ({ downloadBytes } = await acquireWeight(plan, device, artifact, signal, job, { beforePublish }));
    }
    if (environment && !environment.readyModel) await activateWeightModel(plan, device);
    return report(localStage('ready', undefined, { ...await describe(plan, device, job.mirror, true), downloadBytes }));
  }

  async function prepareEnvironment(artifacts, local, locations, helpers, transaction, report) {
    const { signal } = helpers;
    const itemTotal = artifacts.length;
    let downloadBytes = 0;
    let receivedBytes = 0;
    let lastProgress = -Infinity;
    let sampleTime = performance.now();
    let sampleBytes = 0;
    let speedBytesPerSec;
    const destination = paths.layerRoot;

    const fileName = artifact => path.posix.basename(new URL(artifact.url).pathname);

    async function acquire({ artifact, itemIndex }, group, stopSiblings) {
      return wheelSlot(group, async () => {
        const source = path.join(transaction, artifact.key + '.download');
        const url = new URL(artifact.url);
        const requestStage = (stage, force = false) => {
          const now = performance.now();
          if (!force && now - lastProgress < 250) return;
          const elapsed = now - sampleTime;
          if (elapsed >= 250) {
            speedBytesPerSec = (receivedBytes - sampleBytes) * 1000 / elapsed;
            sampleTime = now;
            sampleBytes = receivedBytes;
          }
          lastProgress = now;
          report({ phase: 'downloading', stage, downloadBytes, host: url.hostname, fileName: fileName(artifact), speedBytesPerSec,
            itemIndex, itemTotal, progress: { receivedBytes, totalBytes: downloadBytes } });
        };
        requestStage(receivedBytes ? 'downloading' : 'connecting', true);
        try {
          await withIdleAbort(group, downloadIdleMs, (network, touch) =>
            download(fetcher, artifact, source, network, bytes => {
              touch();
              const first = receivedBytes === 0;
              receivedBytes += bytes;
              requestStage('downloading', first || receivedBytes === downloadBytes);
            }));
        } catch (error) {
          stopSiblings.abort(error);
          throw error;
        }
        return source;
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
        fileName: fileName(artifacts[itemIndex - 1]), itemIndex, itemTotal, downloadBytes,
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
        if (command.source) await unlink(command.source);
        const { artifact } = command;
        if (!paths.installedLayer(artifact)) throw new Error('NET 运行库未生成安装回执。');
        locations.set(artifact.key, destination);
        damagedComponents.delete(artifact.key);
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
        await clearFiles(path.join(transaction, 'component-' + artifact.key),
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
    return { receivedBytes, downloadBytes };
  }

  async function install(plan, device, part, signal, job) {
    if (part === 'weight') return installWeight(plan, device, signal, job);
    const report = details => publish(job, details);
    const { mirror } = job;
    const environmentOnly = part === 'environment';
    report(localStage('verifying', 'verifying', { requiresImport: plan.requiresImport }));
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
        const files = legacyFiles(artifact, donors ??= legacySources(), true);
        if (files) local.set(artifact.key, files);
      }
    }
    const recheck = installed && plan.artifacts.every(artifact => locations.has(artifact.key)) ? installed
      : view && plan.environmentArtifacts.every(artifact => locations.has(artifact.key))
        && !unrequested.every(artifact => locations.has(artifact.key) || local.has(artifact.key)) ? view : null;
    if (recheck) {
      await locked('shared-bytecode', signal, () => prepareBytecode(plan.environmentArtifacts, plan.config.python, helpers, report));
      await runHelper(helpers, { action: 'probe', view: recheck, config: plan.config, device, layout: paths.sharedLocations(plan) });
      await recordProbe(recheck, device);
      damagedViews.delete(recheck);
      return report(localStage('ready', undefined, { ...(await describe(plan, device, mirror)), downloadBytes: 0 }));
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
    const viewNames = ['runtime.json', '.installed.json', paths.deviceProbeFile(device)];
    const transaction = await createNetTransaction(root, leafNames(toPrepare.filter(artifact => artifact.layer), viewKey, viewNames));
    activeTransactions.add(path.basename(transaction));
    let activated = false;
    let transfers;
    try {
      transfers = await prepareEnvironment(toPrepare.filter(artifact => artifact.layer), local, locations, helpers, transaction, report);
      for (const artifact of toPrepare.filter(artifact => !artifact.layer)) {
        const acquired = await acquireWeight(plan, device, artifact, signal, job,
          { legacyFile: local.get(artifact.key)?.[0] });
        locations.set(artifact.key, acquired.location);
        transfers.downloadBytes += acquired.downloadBytes;
        transfers.receivedBytes += acquired.downloadBytes;
      }
      await locked('shared-bytecode', signal, () => prepareBytecode(plan.environmentArtifacts, plan.config.python, helpers, report));
      report(localStage('installing', 'activating', { progress: { receivedBytes: transfers.receivedBytes, totalBytes: transfers.downloadBytes } }));
      const layout = paths.sharedLocations(plan, { verifyReceipts: true });
      if (!layout) throw new Error('NET 共享运行库的安装未完成。');
      await runHelper(helpers, { action: 'view', transaction, destination: modelDirectory,
        config: plan.config, key: viewKey, runtime: complete ? plan.runtime : plan.environmentRuntime, device, layout });
      await recordProbe(modelDirectory, device);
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
    return report(localStage('ready', undefined, { ...(await describe(plan,device,mirror)), downloadBytes: transfers.downloadBytes }));
  }

  async function dispatch(input, sourcePath, beforeCommit) {
    if (input?.action === 'status') return snapshot;
    if (input?.action === 'storage' || input?.action === 'clear-temp') {
      const report = root ? await netTemporaryStorage(root, input.action === 'clear-temp', null, activeTransactions)
        : { tempBytes: 0, removedBytes: 0, skippedActive: false };
      return { phase: 'idle', ...report };
    }
    if (input?.action === 'cancel') {
      const matching=[...activeJobs.values()].filter(job=>(!input.assetId || job.state.assetId===input.assetId)
        && (!input.device || job.state.device===input.device) && (!input.part || job.state.part===input.part));
      if(matching.length===1) {matching[0].stop.abort(new Error('已取消 NET 安装。'));return matching[0].done;}
      return snapshot;
    }
    if (!['plan', 'install'].includes(input?.action) || typeof input.assetId !== 'string'
        || input.mirror!==undefined && !['official','hf-mirror'].includes(input.mirror)
        || !paths.assetFor(input.assetId) || !['gpu', 'cpu'].includes(input.device ?? 'gpu')
        || input.part !== undefined && !['environment', 'weight'].includes(input.part)) {
      throw new NetError('NET_INSTALL_INPUT', '请选择已登记的 NET 模型和计算设备。');
    }
    const { assetId, part } = input;
    const device = input.device ?? 'gpu';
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
    try { plan = root && python && paths.sharedPlan(assetId, device); }
    catch (error) { return { phase: 'unavailable', assetId, device, part, error: error.message }; }
    if (!plan) return { phase: 'unavailable', assetId, device, part, error: '此版本暂无该模型和设备的安装清单。' };
    if (input.action === 'plan') {
      return { phase: 'idle', assetId, device, part, ...await describe(plan, device, input.mirror) };
    }
    if (part === 'weight' && assetId === anysolvAssetId) {
      return { phase: 'unavailable', assetId, device, part, error: 'AnySolv Compact 随官方组件一并安装。' };
    }
    if (part === 'weight' && plan.requiresImport && (!sourcePath || !cacheRoot)) {
      return { phase: 'unavailable', assetId, device, part, requiresImport: true,
        error: '请按官方许可取得模型权重后导入。' };
    }
    lifetime.signal.throwIfAborted();
    const key=jobKey(assetId,device,part);
    const existingJob=activeJobs.get(key);
    if(existingJob){
      if(sourcePath && sourcePath!==existingJob.sourcePath){
        await existingJob.done;return dispatch(input,sourcePath,beforeCommit);
      }
      return existingJob.done;
    }
    const stop=new AbortController(), signal=AbortSignal.any([lifetime.signal,stop.signal]);
    const job={key,stop,sourcePath,beforeCommit,mirror:input.mirror??'official',state:{key,phase:'installing',stage:'queued',assetId,part,device}};
    activeJobs.set(key,job);
    job.done=(async()=>{
      let acquired=false;
      try{
        await enterSlot(signal);acquired=true;
        return await locked('model:'+assetId+':'+device,signal,()=>install(plan,device,part,signal,job));
      }catch(error){
        const raw=[error.code,error.cause?.code,error.message].filter(Boolean).join(' · ');
        const detail=transferError(error);
        return publish(job,{phase:'failed',stage:undefined,error:detail ? detail+'（'+raw+'）' : raw,errorDetail:detail||raw});
      }finally{
        activeJobs.delete(key);
        if(acquired) leaveSlot();
      }
    })();
    publish(job,{});
    return job.done;
  }

  function handle(input){return dispatch(input);}
  function importWeight(assetId,device,sourcePath,beforeCommit){
    if(typeof sourcePath!=='string'||!path.isAbsolute(sourcePath))throw Error('请选择本地权重文件。');
    return dispatch({action:'install',assetId,device,part:'weight'},sourcePath,beforeCommit);
  }

  function close() {
    lifetime.abort(new Error('ES 已退出。再次启动后可以继续安装 NET。'));
    return Promise.allSettled([...activeJobs.values()].map(job=>job.done));
  }

  return { handle, importWeight, close, installing: () => activeJobs.size>0 };
}

module.exports = { createNetInstaller };
