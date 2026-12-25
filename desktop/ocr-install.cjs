'use strict';

const fs = require('node:fs/promises');
const { createReadStream, createWriteStream } = require('node:fs');
const { pipeline } = require('node:stream/promises');
const { randomUUID } = require('node:crypto');
const { spawn: nativeSpawn } = require('node:child_process');
const path = require('node:path');
const { assert, plain } = require('./security.cjs');
const { safeDirectory, safeMember } = require('./component-integrity.cjs');
const { tryAcquireStorageMutation, tryAcquireStorageReclaim } = require('./storage-activity.cjs');
const { createNetDownloadPool } = require('./net-download-pool.cjs');
const { pythonEnvironment } = require('./pes-runtime.cjs');
const { isolatedPythonArgs } = require('./python-spawn.cjs');
const { readUtf8Chunks } = require('./utf8-stream.cjs');
const manifest = require('./ocr/molvec-component.json');

const jarSource = 'gov/nih/ncats/molvec/0.9.8/' + manifest.jar;
const jreName = 'OpenJDK17U-jre_x64_windows_hotspot_17.0.20.1_1.zip';
const jreMirrorPath = '/Adoptium/17/jre/x64/windows/' + jreName;
const jar = Object.freeze({
  bytes: manifest.files[manifest.jar].bytes,
  sha256: manifest.sources.jarSHA256,
  url: 'https://repo.maven.apache.org/maven2/' + jarSource,
  mirrors: ['https://maven.aliyun.com/repository/central/' + jarSource],
});
const jre = Object.freeze({
  bytes: 43780109,
  sha256: manifest.sources.runtimeArchiveSHA256,
  url: 'https://github.com/adoptium/temurin17-binaries/releases/download/jdk-17.0.20.1%2B1/' + jreName,
  mirrors: ['https://mirrors.tuna.tsinghua.edu.cn', 'https://mirror.nju.edu.cn', 'https://mirrors.cstcloud.cn']
    .map(host => host + jreMirrorPath),
});

function extractTemurin(python, spawn, archive, target, signal) {
  assert(python && path.isAbsolute(python), 'OCR 缺少随包的解压运行库。');
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const args = isolatedPythonArgs(path.join(__dirname, 'ocr', 'extract-temurin.py'),
      archive, target, path.join(__dirname, 'ocr', 'molvec-component.json'), String(jre.bytes));
    const child = spawn(python, args, {
      cwd: path.dirname(python), env: pythonEnvironment(python),
      windowsHide: true, shell: false, signal, stdio: ['ignore', 'ignore', 'pipe'],
    });
    let error, diagnostic = '';
    readUtf8Chunks(child.stderr, text => { if (diagnostic.length < 2048) diagnostic += text.slice(0, 2048 - diagnostic.length); });
    child.once('error', cause => { error = cause; });
    child.once('close', (code, closeSignal) => {
      if (signal.aborted || error) return reject(signal.reason ?? error);
      if (code === 0) return resolve();
      const exit = Number.isInteger(code)
        ? 'exit 0x' + (code >>> 0).toString(16).toUpperCase().padStart(8, '0') + '（十进制 ' + code + '）'
        : closeSignal ? '进程信号 ' + closeSignal : '没有收到子进程退出码';
      reject(new Error('OCR 解压失败：' + (diagnostic.trim() || exit) + '。'));
    });
  });
}

const temporaryName = /^(?:\.o-[a-f\d]{12}|\.o-del-[a-f\d]{12}|\.o-prev|\.ocr-install-[a-z\d]{6}|\.(?:retained-molvec|ocr-removed)-[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i;
const ownId = () => randomUUID().replaceAll('-', '').slice(0, 12);
const componentNames = new Set([...Object.keys(manifest.files), 'component.json']);
function treeStamp(stat) { return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.nlink].join(':'); }

async function transientInventory(directory, installation, pinnedNames = componentNames) {
  const allowed = installation
    ? new Set([...Array.from(pinnedNames, name => 'molvec/' + name), jreName, 'temurin.zip', jar.sha256 + '.src', jre.sha256 + '.src'])
    : pinnedNames;
  const parents = new Set();
  for (const name of allowed) {
    const parts = name.split('/');
    while (parts.length > 1) { parts.pop(); parents.add(parts.join('/')); }
  }
  const files = [], directories = [];
  let foreign = false;
  async function visit(relative, dir) {
    await safeDirectory(dir);
    directories.push(dir);
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const name = relative + entry.name, file = safeMember(directory, name);
      if (entry.isDirectory() && !entry.isSymbolicLink() && parents.has(name)) await visit(name + '/', file);
      else if (entry.isFile() && allowed.has(name)) {
        const stat = await fs.lstat(file, { bigint: true });
        if (!stat.isFile() || stat.isSymbolicLink()) throw Error('OCR 临时文件身份已改变。');
        files.push({ file, stat, parent: dir });
      } else foreign = true;
    }
  }
  await visit('', directory);
  return { files, directories, foreign, bytes: files.reduce((sum, row) => sum + (row.stat.nlink === 1n ? Number(row.stat.size) : 0), 0) };
}

async function removeTransients(inventory) {
  let bytes = 0;
  for (const { file, stat, parent } of inventory.files) {
    await safeDirectory(parent);
    try {
      const current = await fs.lstat(file, { bigint: true });
      if (treeStamp(current) !== treeStamp(stat) || !current.isFile() || current.isSymbolicLink()) continue;
      await fs.unlink(file);
      if (current.nlink === 1n) bytes += Number(current.size);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  for (const directory of inventory.directories.toReversed()) {
    await safeDirectory(directory);
    await fs.rmdir(directory).catch(error => { if (!['ENOTEMPTY', 'ENOENT'].includes(error.code)) throw error; });
  }
  return bytes;
}

/** The managed OCR root belongs to the same single-instance desktop profile
 * as its running recognitions. Installation stages in an independent directory. */
function createOcrInstaller({ runtime, root, licenseRoot, fetchImpl = fetch,
  onChange = () => {}, isBusy = () => false, python, spawn = nativeSpawn,
  extract = (archive, target, signal) => extractTemurin(python, spawn, archive, target, signal) }) {
  root = path.resolve(root);
  const target = path.join(root, 'molvec');
  const prior = path.join(root, '.o-prev');
  const downloads = createNetDownloadPool({ root, fetcher: fetchImpl, idleMs: 60_000, mirrorConnectMs: 7000,
    sources: (artifact, policy) => ({
      mirrors: policy === 'official' ? [] : artifact.mirrors,
      official: [artifact.url],
    }),
  });
  let operation, mutation = false, controller, transfer = {}, error, idleTimer, idleWork, closed = false;
  const missing = { installed: false, bytes: 0 };
  let lastInstalled = missing;
  let operationEpoch = 0;
  let statusRefresh, statusRefreshStop;

  async function managedRoot() {
    await fs.mkdir(root, { recursive: true });
    await safeDirectory(root);
  }

  function exists(dir) {
    return safeDirectory(dir).then(() => true, cause => {
      if (cause.code === 'ENOENT') return false;
      throw cause;
    });
  }

  async function recoverPrior(signal) {
    if (await exists(target) || !await exists(prior)) return;
    try { await runtime.resolve('molvec', prior, { force: true, signal }); }
    catch { signal?.throwIfAborted(); return; }
    signal?.throwIfAborted();
    await fs.rename(prior, target);
  }

  async function acquireRecognition() {
    await managedRoot();
    if (!await exists(target) && await exists(prior)) {
      const recover = await tryAcquireStorageReclaim(root);
      if (recover) try { await recoverPrior(); } finally { recover(); }
    }
    const release = await tryAcquireStorageMutation(root);
    assert(release, 'OCR_BUSY: 识别组件正在切换或清理。');
    return () => {
      release();
      if (closed) return;
      scheduleIdle(5000);
    };
  }

  async function installed(signal) {
    try {
      const stat = await fs.lstat(target);
      assert(stat.isDirectory() && !stat.isSymbolicLink(), 'OCR 安装目录已被替换。');
      const component = await runtime.resolve('molvec', target, { signal });
      const bytes = Object.values(component.manifest.files).reduce((sum, member) => sum + member.bytes, 0)
        + (await fs.lstat(path.join(target, 'component.json'))).size;
      return { installed: true, bytes, path: target };
    } catch (cause) {
      return { installed: false, bytes: 0, ...(cause.code !== 'ENOENT' ? { error: cause.message } : {}) };
    }
  }

  async function readOcrInstall(signal) {
    const epoch = operationEpoch;
    const status = await installed(signal);
    if (!signal?.aborted && epoch === operationEpoch) lastInstalled = status;
    return { ...status, ...transfer, ...(error ? { error } : {}) };
  }

  function publish(status) {
    try { onChange(status); }
    catch { /* A detached listener cannot interrupt installation. */ }
  }

  function start(task, { connecting = false, upstreamSignal } = {}) {
    assert(!operation && !closed, 'OCR 组件操作正在进行或应用正在退出。');
    statusRefreshStop?.abort();
    controller = new AbortController();
    error = undefined;
    const epoch = ++operationEpoch;
    const signal = upstreamSignal ? AbortSignal.any([controller.signal, upstreamSignal]) : controller.signal;
    operation = Promise.resolve().then(async () => {
      signal.throwIfAborted();
      await managedRoot();
      signal.throwIfAborted();
      const release = await tryAcquireStorageReclaim(root, undefined, signal);
      assert(release, 'OCR_BUSY: 识别组件正在使用、安装或清理。');
      mutation = true;
      try {
        assert(!isBusy(), 'OCR_BUSY: 识别组件正在使用、安装或清理。');
        await recoverPrior(signal);
        signal.throwIfAborted();
        return await task(signal);
      }
      finally { await release(); }
    }).catch(cause => {
      if (!signal.aborted) error = cause.message;
      throw cause;
    }).finally(() => {
      // Cancellation stops and releases the transaction independently of the
      // later installed-status refresh. A newer operation owns the UI state.
      transfer = {};
      mutation = false;
      operation = controller = undefined;
      if (!closed) publish({ ...lastInstalled, downloading: false, ...(error ? { error } : {}) });
      statusRefreshStop = new AbortController();
      if (closed) statusRefreshStop.abort();
      statusRefresh = readOcrInstall(statusRefreshStop.signal).then(snapshot => {
        if (!closed && epoch === operationEpoch) publish(snapshot);
      }).catch(() => {});
    });
    if (connecting) {
      transfer = { downloading: true, stage: 'connecting', percent: null };
      publish({ installed: false, bytes: 0, ...transfer });
    }
    return operation;
  }

  function cancel() {
    if (!controller || !transfer.downloading || transfer.stage === 'publishing' || controller.signal.aborted) return false;
    controller.abort(new Error('OCR 下载已取消。重新开始可继续未完成的下载。'));
    return true;
  }

  async function copyMember(from, to, signal) {
    await pipeline(createReadStream(from), createWriteStream(to, { flags: 'wx' }), { signal });
  }

  async function install(signal, populate) {
    signal.throwIfAborted();
    const current = await installed(signal);
    signal.throwIfAborted();
    lastInstalled = current;
    if (current.installed) return;
    signal.throwIfAborted();
    const transaction = path.join(root, '.o-' + ownId());
    await fs.mkdir(transaction);
    let result;
    try {
      const stage = path.join(transaction, 'molvec');
      await fs.mkdir(stage);
      result = await populate(stage, transaction);
      updateStage('verifying');
      const component = await runtime.resolve('molvec', stage, { force: true, signal });
      const bytes = Object.values(component.manifest.files).reduce((sum, member) => sum + member.bytes, 0)
        + (await fs.lstat(path.join(stage, 'component.json'))).size;
      await safeDirectory(root);
      signal.throwIfAborted();
      updateStage('publishing');
      let saved = false;
      if (await exists(target)) {
        if (await exists(prior)) await fs.rename(prior, path.join(root, '.retained-molvec-' + randomUUID()));
        await fs.rename(target, prior);
        saved = true;
      }
      try {
        await fs.rename(stage, target);
        lastInstalled = { installed: true, bytes, path: target };
      }
      catch (cause) {
        if (saved) await fs.rename(prior, target).catch(() => {});
        throw cause;
      }
    } finally { await transientInventory(transaction, true).then(removeTransients).catch(() => {}); }
    await reclaimKnown(undefined, { clearPool: true, signal }).catch(() => {});
    return result;
  }

  function updateStage(stage) {
    transfer = { ...transfer, stage, downloading: stage !== 'removing', speedBytesPerSecond: undefined };
    publish({ installed: false, bytes: 0, ...transfer });
  }

  function installOcr(options) {
    assert(options === undefined || plain(options) && Object.keys(options).every(key => key === 'mirrorPolicy')
      && (options.mirrorPolicy === undefined || ['official', 'auto-cn'].includes(options.mirrorPolicy)), '无效的 OCR 下载设置。');
    return start(signal => install(signal, async (stage, transaction) => {
      assert(process.platform === 'win32' && process.arch === 'x64', '当前系统没有可用的 OCR 下载组件。');
      await safeDirectory(licenseRoot);
      const policy = options?.mirrorPolicy ?? 'auto-cn';
      let lastEvent = -Infinity;
      const acquire = (artifact, base) => {
        let sample, speed;
        return downloads.acquire(artifact, {
          policy, signal, transaction,
          onProgress({ receivedBytes, mirrorHost, host, resumedBytes, networkBytes = 0 }) {
            const now = performance.now(), route = mirrorHost ?? host;
            if (!sample || sample.route !== route) {
              sample = { bytes: networkBytes, time: now, route };
              speed = undefined;
            } else if (networkBytes > sample.bytes && now - sample.time >= 150) {
              speed = (networkBytes - sample.bytes) * 1000 / (now - sample.time);
              sample = { bytes: networkBytes, time: now, route };
            }
            const total = Math.max(transfer.progress?.receivedBytes ?? 0, base + receivedBytes);
            transfer = { downloading: true, stage: 'downloading', mirrorHost: route,
              progress: { receivedBytes: total, totalBytes: jar.bytes + jre.bytes }, resumedBytes, speedBytesPerSecond: speed };
            if (receivedBytes === artifact.bytes || now - lastEvent >= 150) {
              publish({ installed: false, bytes: 0, ...transfer });
              lastEvent = now;
            }
          },
        });
      };
      const jarTransfer = await acquire(jar, 0);
      await copyMember(jarTransfer.file, path.join(stage, manifest.jar), signal);
      const jreTransfer = await acquire(jre, jar.bytes);
      updateStage('extracting');
      const destination = path.join(stage, 'runtime');
      await fs.mkdir(destination);
      await extract(jreTransfer.file, destination, signal);
      for (const name of Object.keys(manifest.files).filter(name => name.endsWith('.txt') && !name.includes('/'))) {
        await copyMember(path.join(licenseRoot, name), path.join(stage, name), signal);
      }
      await fs.writeFile(path.join(stage, 'component.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
    }), { connecting: true });
  }

  async function readMigrationSource({ oldProfile, programRoot }, signal) {
    const locations = [
      path.join(oldProfile, 'ocr-components', 'molvec'),
      path.join(programRoot, 'runtime', 'ocr-components', 'molvec'),
      path.join(programRoot, 'ocr-components', 'molvec'),
    ];
    let invalid;
    for (const directory of locations) {
      signal?.throwIfAborted();
      try { await safeDirectory(directory); }
      catch (cause) {
        if (cause.code !== 'ENOENT') invalid ??= cause;
        continue;
      }
      try {
        const component = await runtime.resolve('molvec', directory, { signal });
        const sizes = Object.fromEntries(Object.entries(component.manifest.files).map(([name, member]) => [name, member.bytes]));
        sizes['component.json'] = (await fs.lstat(path.join(directory, 'component.json'))).size;
        return { directory, sizes };
      } catch (cause) {
        signal?.throwIfAborted();
        invalid ??= cause;
      }
    }
    if (invalid) throw invalid;
  }

  function importOffline(directory, onCopied = () => {}, upstreamSignal) {
    assert(typeof directory === 'string' && path.isAbsolute(directory), '请选择离线 OCR 组件目录。');
    return start(signal => install(signal, async stage => {
      const source = await runtime.resolve('molvec', directory, { force: true, signal });
      let bytes = 0, files = 0;
      for (const name of [...Object.keys(source.manifest.files), 'component.json']) {
        signal.throwIfAborted();
        const destination = safeMember(stage, name);
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await copyMember(safeMember(source.root, name), destination, signal);
        const size = source.manifest.files[name]?.bytes ?? (await fs.lstat(destination)).size;
        bytes += size;
        files++;
        onCopied(size);
      }
      return { bytes, files };
    }), { upstreamSignal });
  }

  function removeOcr() {
    return start(async signal => {
      updateStage('removing');
      let removedBytes = 0;
      if (await exists(target)) {
        let names = componentNames;
        try {
          const component = await runtime.resolve('molvec', target);
          names = new Set([...Object.keys(component.manifest.files), 'component.json']);
        } catch { /* A damaged managed component is still removable by exact members. */ }
        const inventory = await transientInventory(target, false, names);
        assert(!inventory.foreign, '识别组件目录包含未知文件，已保护原目录。');
        signal.throwIfAborted();
        const retired = path.join(root, '.o-del-' + ownId());
        await fs.rename(target, retired);
        removedBytes += await removeTransients(await transientInventory(retired, false, names));
      }
      lastInstalled = missing;
      const extra = await reclaimKnown(undefined, { clearPool: true, removed: true, signal });
      return { removedBytes: removedBytes + extra.removedBytes };
    });
  }

  async function consumeArchives(signal) {
    let bytes = 0;
    for (const artifact of [jar, jre]) {
      const file = path.join(root, 'artifact-pool', 'sha256', artifact.sha256);
      const stat = await fs.lstat(file).catch(cause => { if (cause.code !== 'ENOENT') throw cause; });
      if (stat?.isFile() && !stat.isSymbolicLink()) {
        const removed = await downloads.consume(artifact, { signal });
        if (removed !== false && stat.nlink === 1 && !await fs.lstat(file).catch(cause => {
          if (cause.code !== 'ENOENT') throw cause;
        })) bytes += stat.size;
      }
    }
    return bytes;
  }

  async function storedArchives() {
    const files = [];
    const folder = path.join(root, 'artifact-pool', 'sha256');
    if (!await exists(folder)) return files;
    for (const artifact of [jar, jre]) {
      const file = path.join(folder, artifact.sha256);
      const stat = await fs.lstat(file).catch(cause => { if (cause.code !== 'ENOENT') throw cause; });
      if (stat?.isFile() && !stat.isSymbolicLink()) files.push(stat);
    }
    return files;
  }

  async function inspectKnown({ busy = false, removed = false } = {}) {
    if (!await exists(root)) return [];
    const ready = (await installed()).installed;
    const candidates = [];
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !temporaryName.test(entry.name)) continue;
      const dir = path.join(root, entry.name);
      const installation = /^\.(?:o-[a-f\d]{12}$|ocr-install-)/.test(entry.name);
      if (!ready && !removed && entry.name === path.basename(prior)) continue;
      const inventory = await transientInventory(dir, installation).catch(() => null);
      if (inventory && !inventory.foreign) {
        candidates.push({ id: entry.name, path: dir, label: 'OCR 安装临时目录', detail: '识别组件安装事务或已退役组件。',
          bytes: inventory.bytes, fileCount: inventory.files.length, inUse: busy, inventory });
      }
    }
    const complete = await storedArchives();
    const partial = await downloads.storage(false);
    if (complete.length || partial.tempBytes) candidates.push({ id: 'ocr-artifact-pool', path: path.join(root, 'artifact-pool'),
      label: 'OCR 下载缓存', detail: '包括可续传的下载。清除后未完成的下载从头开始。',
      bytes: complete.reduce((sum, stat) => sum + (stat.nlink === 1 ? stat.size : 0), partial.tempBytes),
      fileCount: complete.length + (partial.fileCount ?? Number(Boolean(partial.tempBytes))), inUse: busy || partial.skippedActive });
    return candidates;
  }

  async function reclaimKnown(ids, { clearPool = false, removed = false, signal = new AbortController().signal } = {}) {
    const errors = [], skippedIds = [];
    let removedBytes = 0;
    const entries = await inspectKnown({ removed });
    const selected = new Set(ids ?? entries.filter(entry => clearPool || entry.inventory).map(entry => entry.id));
    for (const id of selected) {
      const entry = entries.find(candidate => candidate.id === id);
      if (!entry || entry.inUse) { skippedIds.push(id); continue; }
      try {
        if (entry.inventory) removedBytes += await removeTransients(entry.inventory);
        else {
          if (clearPool) removedBytes += await consumeArchives(signal);
          if (clearPool) removedBytes += (await downloads.storage(true)).removedBytes;
        }
      } catch (cause) { errors.push(cause.message); skippedIds.push(id); }
    }
    return { removedBytes, skippedIds, errors };
  }

  const cleanupKnown = () => reclaimKnown();

  async function temporaryStorage() {
    if (!await exists(root)) return [];
    const release = await tryAcquireStorageReclaim(root);
    try { return (await inspectKnown({ busy: !release })).map(({ inventory, ...entry }) => entry); }
    finally { await release?.(); }
  }

  async function reclaimTemporaryStorage(ids) {
    const release = await tryAcquireStorageReclaim(root);
    if (!release) return { removedBytes: 0, skippedIds: ids, errors: [] };
    try { await recoverPrior(); return await reclaimKnown(ids, { clearPool: true }); }
    finally { await release(); }
  }

  function scheduleIdle(delay, retry = 0) {
    if (closed) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      void cleanIdle(retry).catch(() => {});
    }, delay);
    idleTimer.unref();
  }

  function cleanIdle(retry = 0) {
    if (closed) return Promise.resolve();
    idleWork ??= (async () => {
      if (!await exists(root)) return;
      const release = operation ? null : await tryAcquireStorageReclaim(root);
      if (!release) {
        if (retry < 3 && !idleTimer) scheduleIdle(5000 * 2 ** retry, retry + 1);
        return;
      }
      try {
        await recoverPrior();
        await cleanupKnown();
        if ((await installed()).installed) await consumeArchives(new AbortController().signal);
        await downloads.storage(true, { maxAgeMs: 24 * 60 * 60 * 1000 });
      } finally { await release(); }
    })().finally(() => { idleWork = undefined; });
    return idleWork;
  }

  return { readOcrInstall, installOcr, cancel, importOffline, readMigrationSource, removeOcr,
    isOperating: () => !!operation, isMutating: () => mutation,
    acquireRecognition, temporaryStorage, reclaimTemporaryStorage, cleanIdle,
    async close() {
      closed = true;
      clearTimeout(idleTimer);
      controller?.abort(new Error('OCR 组件操作已取消。'));
      statusRefreshStop?.abort();
      await Promise.allSettled([operation, idleWork, statusRefresh]);
    },
  };
}

module.exports = { createOcrInstaller, extractTemurin };
