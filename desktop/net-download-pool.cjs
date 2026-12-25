'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { createReadStream, createWriteStream } = require('node:fs');
const { copyFile, link, lstat, mkdir, readFile, readdir, realpath, rename, rmdir, truncate, unlink, writeFile } = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createZstdDecompress } = require('node:zlib');
const { withIdleAbort } = require('./component-download.cjs');
const { setTimeout: delay } = require('node:timers/promises');
const { storageOwnerIdentity, ownerState } = require('./storage-owner-identity.cjs');
const { listNetArchiveLeases } = require('./net-install-temp.cjs');
const { ordinaryPathSpelling } = require('./net-install-paths.cjs');

const sha256 = /^[a-f0-9]{64}$/;
const partialName = /^([a-f0-9]{64})\.(ready|[1-9]\d*)\.[a-f0-9-]{36}$/;
const pypiMirrors = [
  'https://mirrors.tuna.tsinghua.edu.cn/pypi/web',
  'https://mirrors.aliyun.com/pypi',
  'https://mirrors.ustc.edu.cn/pypi/web',
];
const torchMirrors = [
  ['https://mirror.nju.edu.cn/pytorch', ''],
  ['https://mirror.sjtu.edu.cn/pytorch-wheels', '/whl'],
  ['https://mirrors.aliyun.com/pytorch-wheels', '/whl'],
];
const condaMirrors = [
  'https://mirrors.tuna.tsinghua.edu.cn/anaconda/cloud',
  'https://mirror.nju.edu.cn/anaconda/cloud',
  'https://mirrors.ustc.edu.cn/anaconda/cloud',
];

function checkedUrl(address) {
  const url = new URL(address);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('NET 下载地址无效。');
  return url;
}

function downloadSources(artifact, policy) {
  const official = checkedUrl(artifact.url);
  const mirrors = [];
  if (policy !== 'official') {
    if (artifact.mirrorUrl) {
      mirrors.push(checkedUrl(artifact.mirrorUrl).href);
    } else if (official.hostname === 'huggingface.co') {
      mirrors.push('https://hf-mirror.com' + official.pathname + official.search);
    } else if (official.hostname === 'files.pythonhosted.org' && official.pathname.startsWith('/packages/')) {
      mirrors.push(...pypiMirrors.map(mirror => mirror + official.pathname));
    } else if (['download.pytorch.org', 'download-r2.pytorch.org'].includes(official.hostname) && official.pathname.startsWith('/whl/')) {
      mirrors.push(...torchMirrors.map(([mirror, prefix]) => mirror + official.pathname.slice(prefix.length)));
    } else if (official.hostname === 'conda.anaconda.org' && official.pathname.startsWith('/conda-forge/win-64/')) {
      mirrors.push(...condaMirrors.map(mirror => mirror + official.pathname));
    }
  }
  const officialSources = policy === 'hf-mirror' && (artifact.mirrorUrl || official.hostname === 'huggingface.co') ? []
    : [...new Set([official.href, ...(artifact.fallbackUrls ?? []).map(address => checkedUrl(address).href)])];
  return { mirrors, official: officialSources };
}

async function fetchAsset(fetcher, location, signal, headers) {
  for (let redirects = 0; redirects <= 10; redirects++) {
    const url = checkedUrl(location);
    const response = await fetcher(url, { signal, headers, redirect: 'manual' });
    if (![301, 302, 303, 307, 308].includes(response.status)) return { response, host: url.hostname };
    await response.body?.cancel();
    const target = response.headers.get('location');
    if (!target) throw new Error('NET 下载跳转缺少目标。');
    location = new URL(target, url);
  }
  throw new Error('NET 下载跳转过多。');
}

const ignoreMissing = error => { if (error.code !== 'ENOENT') throw error; };
const mismatch = () => Object.assign(new Error('NET 下载的 SHA-256 或字节数与发行清单不符。'),
  { code: 'NET_ARTIFACT_MISMATCH' });
function checkIdentity({ bytes, sha256: digest }) {
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || !sha256.test(digest)) throw new Error('NET 下载清单身份无效。');
}

async function stageNetComponentArchive(artifact, file, destination, signal) {
  if (artifact.format !== 'conda-zstd') return file;
  const { offset, bytes, tarBytes } = artifact.payload ?? {};
  if (![artifact.bytes, offset, bytes, tarBytes].every(size => Number.isSafeInteger(size) && size > 0)
      || offset + bytes > artifact.bytes) throw new Error('CPU Warp 压缩包索引与发行清单不符。');
  let expanded = 0;
  const check = new Transform({ transform(chunk, _encoding, done) {
    expanded += chunk.length;
    if (expanded > tarBytes) return done(new Error('CPU Warp 压缩包超过锁定的解包大小。'));
    done(null, chunk);
  } });
  await pipeline(createReadStream(file, { start: offset, end: offset + bytes - 1 }),
    createZstdDecompress(), check, createWriteStream(destination, { flags: 'wx', mode: 0o600 }), { signal });
  if (expanded !== tarBytes) throw new Error('CPU Warp 压缩包解包大小与发行清单不符。');
  return destination;
}
async function ordinary(file, directory = false) {
  const target = ordinaryPathSpelling(file);
  const stat = await lstat(target);
  if (!(directory ? stat.isDirectory() : stat.isFile()) || path.relative(target, ordinaryPathSpelling(await realpath(target)))) {
    throw new Error('NET 下载库包含非普通路径。');
  }
  return stat;
}
async function ensureDirectory(directory) {
  try { await ordinary(directory, true); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await ensureDirectory(path.dirname(directory));
    await mkdir(directory).catch(failure => { if (failure.code !== 'EEXIST') throw failure; });
    await ordinary(directory, true);
  }
}
// Other transactions may drop a hard link while we hash the same unchanged object.
const identity = stat => [stat.dev, stat.ino, stat.size, stat.mtimeMs].join(':');
async function verifiedFile(file, artifact, signal) {
  const before = await ordinary(file).catch(error => { ignoreMissing(error); return null; });
  if (before?.size !== artifact.bytes) return false;
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal, highWaterMark: 1024 * 1024 })) digest.update(chunk);
  return digest.digest('hex') === artifact.sha256 && identity(before) === identity(await ordinary(file));
}

async function readRecord(file) {
  try {
    if ((await ordinary(file)).size > 65536) return null;
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

async function knownDead(record, stat, location) {
  const knownLocal = process.platform !== 'win32' || !ordinaryPathSpelling(location).startsWith('\\\\');
  if (!record.ownerIdentity && !knownLocal) return false;
  if (storageOwnerIdentity.classify) {
    return await storageOwnerIdentity.classify({ ...record,
      legacyFileTimeMs: Math.max(stat.birthtimeMs, stat.mtimeMs) }) === 'dead';
  }
  return ownerState(record, await storageOwnerIdentity.snapshot([record.pid])) === 'dead';
}

async function discardDirectory(directory, marker) {
  if (marker) await ordinary(path.join(directory, marker)).then(() => unlink(path.join(directory, marker))).catch(ignoreMissing);
  await rmdir(directory).catch(error => {
    if (!['ENOTEMPTY', 'EEXIST', 'EBUSY', 'EPERM'].includes(error.code)) ignoreMissing(error);
  });
}

async function withDigestLock(lockRoot, digest, signal, action) {
  if (typeof digest !== 'string' || !sha256.test(digest)) throw new Error('NET 下载清单身份无效。');
  signal?.throwIfAborted();
  await ensureDirectory(lockRoot);
  const ownerIdentity = await storageOwnerIdentity.current();
  if (!ownerIdentity) throw new Error('无法确定本机下载进程身份。');
  const token = randomUUID();
  const marker = token + '.json';
  const attempt = path.join(lockRoot, digest + '.' + token);
  const target = path.join(lockRoot, digest);
  await mkdir(attempt);
  let held = false;
  let nextInspection = -Infinity;
  try {
    await writeFile(path.join(attempt, marker), JSON.stringify({ pid: process.pid, ownerIdentity }), { flag: 'wx', mode: 0o600 });
    for (;;) {
      signal?.throwIfAborted();
      try {
        // Every published owner directory already contains its unique marker.
        // An old reaper may only remove its observed marker and an empty directory.
        await rename(attempt, target);
        held = true;
        break;
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
        const other = await ordinary(target, true).catch(failure => { ignoreMissing(failure); return null; });
        if (!other) {
          if (error.code === 'EACCES') throw error;
          await delay(25, undefined, { signal });
          continue;
        }
      }
      if (performance.now() >= nextInspection) {
        nextInspection = performance.now() + 2500;
        const names = await readdir(target).catch(error => { ignoreMissing(error); return []; });
        if (names.length === 1 && /^[a-f0-9-]{36}\.json$/.test(names[0])) {
          const file = path.join(target, names[0]);
          const stat = await ordinary(file).catch(error => { ignoreMissing(error); return null; });
          const record = stat && await readRecord(file);
          if (record?.ownerIdentity && Number.isSafeInteger(record.pid) && await knownDead(record, stat, file)) {
            await discardDirectory(target, names[0]);
            continue;
          }
        } else if (!names.length) {
          await discardDirectory(target);
          continue;
        }
      }
      await delay(175, undefined, { signal });
    }
    signal?.throwIfAborted();
    return await action();
  } finally { await discardDirectory(held ? target : attempt, marker); }
}

function strongETag(value) {
  return typeof value === 'string' && /^"[^"\r\n]+"$/.test(value) ? value : undefined;
}

async function media(fetcher, url, offset, prior, artifact, signal) {
  const validator = offset && prior?.url === url ? strongETag(prior.etag) : undefined;
  const headers = { 'Accept-Encoding': 'identity',
    ...(offset && { Range: 'bytes=' + offset + '-', ...(validator && { 'If-Range': validator }) }) };
  const { response, host } = await fetchAsset(fetcher, url, signal, headers);
  const reject = async (message, canRestart = false) => {
    await response.body?.cancel().catch(() => {});
    throw Object.assign(new Error(message), { canRestart });
  };
  if (!response.body || ![200, 206].includes(response.status)) {
    return reject('NET 下载源返回 HTTP ' + response.status + '。', offset > 0 && response.status === 416);
  }
  const encoding = response.headers.get('content-encoding');
  const type = response.headers.get('content-type');
  if (encoding && encoding !== 'identity' || type && /^(text\/html|multipart\/byteranges)(?:;|$)/i.test(type)) {
    return reject('NET 下载源返回的文件格式无效。');
  }
  const etag = strongETag(response.headers.get('etag'));
  if (offset && (response.status !== 206 || validator && validator !== etag)) {
    return reject('NET 下载源无法续传当前文件版本。', true);
  }
  let end = artifact.bytes;
  if (response.status === 206) {
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
    if (!range || Number(range[1]) !== offset || Number(range[2]) < offset
        || Number(range[2]) >= artifact.bytes || Number(range[3]) !== artifact.bytes) {
      return reject('NET 下载源返回错误的 Content-Range。', offset > 0);
    }
    end = Number(range[2]) + 1;
  }
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) !== end - offset)) {
    return reject('NET 下载源返回的文件长度与发行清单不符。');
  }
  return { response, host, end, etag };
}

function createNetDownloadPool({ root, fetcher, idleMs, mirrorConnectMs = 7000, sources = downloadSources }) {
  const directory = path.join(root ?? '.', 'artifact-pool');
  const completeRoot = path.join(directory, 'sha256');
  const partialRoot = path.join(directory, 'partials');
  const lockRoot = path.join(directory, 'locks');
  const complete = digest => path.join(completeRoot, digest);
  const offline = digest => path.join(completeRoot, digest + '.offline.json');
  const partial = location => ({ location, body: path.join(location, 'body'), metadata: path.join(location, 'source.json'),
    owner: path.join(location, '.owner.json') });
  const ownedName = digest => path.join(partialRoot, digest + '.' + process.pid + '.' + randomUUID());
  const bodySize = entry => ordinary(entry.body).then(stat => stat.size, error => { ignoreMissing(error); return 0; });

  async function retainable(digest, inventory = false) {
    const entries = await readdir(partialRoot, { withFileTypes: true }).catch(error => { ignoreMissing(error); return []; });
    return (await Promise.all(entries.map(async entry => {
      const match = partialName.exec(entry.name);
      if (!entry.isDirectory() || !match || digest && match[1] !== digest) return null;
      const location = path.join(partialRoot, entry.name);
      const info = partial(location);
      try {
        const stat = await ordinary(location, true);
        if (match[2] !== 'ready') {
          const pid = Number(match[2]);
          const record = await readRecord(info.owner);
          if (!await knownDead(record?.pid === pid ? record : { pid }, stat, location)) return { active: true, digest: match[1] };
        }
        return { ...info, digest: match[1], bytes: await bodySize(info), modifiedMs: stat.mtimeMs };
      } catch (error) {
        if (error.code === 'ENOENT' || inventory) return null;
        throw error;
      }
    }))).filter(Boolean);
  }

  async function claim(entry) {
    const location = ownedName(entry.digest);
    try { await rename(entry.location, location); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    const claimed = partial(location);
    await writeOwner(claimed);
    return claimed;
  }

  async function discard(entry) {
    for (const file of [entry.body, entry.metadata, entry.owner]) {
      await ordinary(file).then(() => unlink(file)).catch(ignoreMissing);
    }
    await rmdir(entry.location).catch(error => { if (error.code !== 'ENOTEMPTY') ignoreMissing(error); });
  }

  async function keep(entry, artifact) {
    const size = await bodySize(entry);
    if (!size || size > artifact.bytes) return discard(entry);
    const saved = path.join(partialRoot, artifact.sha256 + '.ready.' + randomUUID());
    await rename(entry.location, saved);
  }

  async function fresh(digest) {
    const location = ownedName(digest);
    await mkdir(location);
    const entry = partial(location);
    await writeOwner(entry);
    return entry;
  }

  async function writeOwner(entry) {
    await writeFile(entry.owner, JSON.stringify({ pid: process.pid, ownerIdentity: await storageOwnerIdentity.current() }), { mode: 0o600 });
  }

  async function publishComplete(file, artifact, signal) {
    checkIdentity(artifact);
    await ensureDirectory(completeRoot);
    if (!await verifiedFile(file, artifact, signal)) throw mismatch();
    signal?.throwIfAborted();
    // Same-volume rename publishes one immutable content identity. Competing successful
    // publishers carry the same pinned bytes. An existing reader can prevent Windows replace.
    const destination = complete(artifact.sha256);
    try { await rename(file, destination); }
    catch (error) {
      if (!['EACCES', 'EPERM', 'EEXIST'].includes(error.code) || !await verifiedFile(destination, artifact, signal)) throw error;
      await unlink(file);
    }
    return destination;
  }

  async function writePending(digest, pending) {
    const marker = offline(digest);
    const temporary = marker + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temporary, JSON.stringify({ schema: 1, sha256: digest, pending }), { flag: 'wx', mode: 0o600 });
      await rename(temporary, marker);
    } finally { await unlink(temporary).catch(ignoreMissing); }
  }

  async function accept(file, artifact, signal, { pending } = {}) {
    checkIdentity(artifact);
    if (pending !== undefined && (!Array.isArray(pending) || !pending.every(key => sha256.test(key)))) {
      throw new Error('NET 离线归档引用身份无效。');
    }
    if (!await verifiedFile(file, artifact, signal)) throw mismatch();
    return withDigestLock(lockRoot, artifact.sha256, signal, async () => {
      if (pending?.length) {
        await ensureDirectory(completeRoot);
        const prior = await readRecord(offline(artifact.sha256));
        const previous = prior?.schema === 1 && Array.isArray(prior.pending) ? prior.pending : [];
        await writePending(artifact.sha256, [...new Set([...previous, ...pending])]);
      }
      return publishComplete(file, artifact, signal);
    });
  }

  async function consume(artifact, { signal } = {}) {
    checkIdentity(artifact);
    const digest = artifact.sha256;
    const present = await lstat(complete(digest)).catch(error => { ignoreMissing(error); return null; });
    const pending = await lstat(offline(digest)).catch(error => { ignoreMissing(error); return null; });
    if (!present && !pending) return;
    await withDigestLock(lockRoot, digest, signal, async () => {
      const marker = offline(digest);
      const record = await readRecord(marker);
      if (record?.schema === 1 && record.sha256 === digest && Array.isArray(record.pending)) {
        const pending = record.pending.filter(key => key !== artifact.key);
        if (pending.length) {
          if (pending.length !== record.pending.length) await writePending(digest, pending);
          return;
        }
        await ordinary(marker).then(() => unlink(marker)).catch(ignoreMissing);
      } else if (await ordinary(marker).catch(error => { ignoreMissing(error); return null; })) return;
      await ordinary(complete(digest)).then(() => unlink(complete(digest))).catch(ignoreMissing);
    });
  }

  async function listStorage({ includeOffline = false, maxAgeMs = 86400000 } = {}) {
    const results = [];
    const age = Date.now() - maxAgeMs;
    for (const entry of await retainable(undefined, true)) {
      if (entry.active || entry.modifiedMs > age) continue;
      const names = await readdir(entry.location).catch(error => { ignoreMissing(error); return []; });
      if (!names.length || names.some(name => !['body', 'source.json', '.owner.json'].includes(name))) continue;
      const members = [];
      for (const name of names) {
        const file = path.join(entry.location, name);
        const stat = await ordinary(file).catch(() => null);
        if (stat) members.push({ path: name, bytes: stat.size, ...(name === '.owner.json' && { removeLast: true }) });
      }
      if (members.length !== names.length) continue;
      results.push({ kind: 'temp-downloads', path: entry.location, members, independent: true,
        label: '已停止的安装下载', detail: '清除后可重新下载。' });
    }
    if (includeOffline) {
      const files = await readdir(completeRoot).catch(error => { ignoreMissing(error); return []; });
      const blockers = new Set(await readdir(lockRoot).catch(error => { ignoreMissing(error); return []; }));
      for (const digest of new Set(files.map(file => file.replace(/\.offline\.json$/, '')).filter(file => sha256.test(file)))) {
        if (blockers.has(digest)) continue;
        const members = [];
        for (const file of [digest, digest + '.offline.json']) {
          if (!files.includes(file)) continue;
          const stat = await ordinary(path.join(completeRoot, file)).catch(() => null);
          if (stat) members.push({ path: file, bytes: stat.size, ...(file !== digest && { removeLast: true }) });
        }
        if (members.length) results.push({ kind: 'offline-net-pool', path: complete(digest), containerRoot: completeRoot,
          members, independent: true, policy: 'user-confirm', label: '本地安装缓存', detail: '清除后，尚未安装的组件需重新下载或导入。' });
      }
    }
    return results;
  }

  async function storage(clear, { includeOffline = false, maxAgeMs = 0 } = {}) {
    let tempBytes = 0, removedBytes = 0, skippedActive = false;
    const age = Date.now() - maxAgeMs;
    for (const entry of await retainable(undefined, true)) {
      if (entry.active) { skippedActive = true; continue; }
      if (entry.modifiedMs > age) continue;
      if (!clear) { tempBytes += entry.bytes; continue; }
      await withDigestLock(lockRoot, entry.digest, undefined, async () => {
        const owned = await claim(entry);
        if (!owned) { skippedActive = true; return; }
        const size = await bodySize(owned);
        await discard(owned);
        removedBytes += size;
      });
    }
    if (includeOffline) {
      for (const row of (await listStorage({ includeOffline, maxAgeMs: 0 })).filter(row => row.containerRoot)) {
        if (!clear) { tempBytes += row.members[0]?.bytes ?? 0; continue; }
        await withDigestLock(lockRoot, path.basename(row.path), undefined, async () => {
          for (const member of row.members) {
            const file = path.join(row.containerRoot, member.path);
            const stat = await ordinary(file).catch(error => { ignoreMissing(error); return null; });
            if (stat) {
              await unlink(file).catch(ignoreMissing);
              if (stat.nlink === 1) removedBytes += stat.size;
            }
          }
        });
      }
    }
    return { tempBytes, removedBytes, skippedActive };
  }

  async function has(artifact) {
    checkIdentity(artifact);
    // Plans use this size estimate only. Acquisition still hashes the entire file.
    try { return (await ordinary(complete(artifact.sha256))).size === artifact.bytes; }
    catch (error) { ignoreMissing(error); return false; }
  }

  async function acquire(artifact, options) {
    checkIdentity(artifact);
    return withDigestLock(lockRoot, artifact.sha256, options.signal, () => acquireLocked(artifact, options));
  }

  async function acquireLocked(artifact, { signal, policy, onProgress = () => {}, transaction }) {
    checkIdentity(artifact);
    const destination = complete(artifact.sha256);
    await ensureDirectory(completeRoot);
    async function lease(file, reused, networkBytes = 0, resumedBytes = 0) {
      if (transaction) {
        await ordinary(transaction, true);
        const target = path.join(transaction, artifact.sha256 + '.src');
        try { await link(file, target); }
        catch (error) {
          if (error.code === 'EEXIST' && await verifiedFile(target, artifact, signal)) return { file: target, reused, networkBytes, resumedBytes };
          if (!['EXDEV', 'ENOTSUP', 'ENOSYS', 'EPERM', 'EOPNOTSUPP'].includes(error.code)) throw error;
          await copyFile(file, target, constants.COPYFILE_EXCL);
        }
        file = target;
      }
      return { file, reused, networkBytes, resumedBytes };
    }
    if (await verifiedFile(destination, artifact, signal)) {
      onProgress({ receivedBytes: artifact.bytes, resumedBytes: 0, networkBytes: 0, reused: true });
      return lease(destination, true);
    }
    for (const saved of transaction ? await listNetArchiveLeases(root, artifact.sha256) : []) {
      if (!await verifiedFile(saved, artifact, signal).catch(() => false)) continue;
      try {
        const result = await lease(saved, true);
        onProgress({ receivedBytes: artifact.bytes, resumedBytes: 0, networkBytes: 0, reused: true });
        return result;
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    await ensureDirectory(partialRoot);
    let entry;
    const candidates = (await retainable(artifact.sha256)).filter(candidate => !candidate.active);
    for (const invalid of candidates.filter(candidate => candidate.bytes > artifact.bytes)) {
      const owned = await claim(invalid);
      if (owned) await discard(owned);
    }
    const retained = candidates.filter(candidate => candidate.bytes <= artifact.bytes);
    retained.sort((left, right) => right.bytes - left.bytes);
    for (const candidate of retained) {
      entry = await claim(candidate);
      if (entry) break;
    }
    entry ??= await fresh(artifact.sha256);
    let backup;
    let failure;
    let highWater = 0;
    let networkBytes = 0;
    let carriedBytes = await bodySize(entry);
    const restartable = new Set();
    const retriedAtZero = new Set();
    const { mirrors, official } = sources(artifact, policy);
    let lastProgress, lastSource, lastNetworkBytes = 0, sourceStartBytes = 0;
    const progress = (position, host, mirrorHost, verified = false) => {
      // Received bytes may drop after retrying an invalid partial. Completion is
      // observable only when the exact bytes and digest have been verified.
      highWater = Math.max(highWater, verified ? artifact.bytes : Math.min(position, artifact.bytes - 1));
      const now = performance.now();
      const source = mirrorHost ?? host ?? lastSource;
      if (source !== lastSource) sourceStartBytes = networkBytes;
      const firstNetworkBytes = lastNetworkBytes === sourceStartBytes && networkBytes > sourceStartBytes;
      if (!verified && !firstNetworkBytes && source === lastSource && lastProgress !== undefined && now - lastProgress < 150) return;
      lastProgress = now;
      lastSource = source;
      lastNetworkBytes = networkBytes;
      onProgress({ receivedBytes: highWater, resumedBytes: carriedBytes, networkBytes, host, mirrorHost });
    };

    async function previous(file) {
      try {
        if ((await ordinary(file)).size > 8192) return undefined;
        return JSON.parse(await readFile(file, 'utf8'));
      } catch (error) {
        if (error.code === 'ENOENT' || error instanceof SyntaxError) return undefined;
        throw error;
      }
    }

    async function attempt(candidates, racing) {
      const remaining = new Set(candidates);
      let retryUrl;
      while (remaining.size) {
        signal.throwIfAborted();
        const offset = await bodySize(entry);
        const prior = await previous(entry.metadata);
        const contenders = (retryUrl ? [retryUrl] : [...remaining]).map(url => ({ url, stop: new AbortController() }));
        retryUrl = undefined;
        const pending = contenders.map(async contender => {
          const { url, stop } = contender;
          const request = AbortSignal.any([signal, stop.signal]);
          const bounded = racing && contenders.length > 1 ? AbortSignal.any([request, AbortSignal.timeout(mirrorConnectMs)]) : request;
          // Limit the header race only. The selected body keeps its own idle timeout.
          const opening = new AbortController();
          const cancel = () => opening.abort(bounded.reason);
          bounded.addEventListener('abort', cancel, { once: true });
          if (bounded.aborted) cancel();
          try {
            const mediaResult = await withIdleAbort(request, idleMs, async (network) => {
              const idle = () => opening.abort(network.reason);
              network.addEventListener('abort', idle, { once: true });
              try { return await media(fetcher, url, offset, prior, artifact, opening.signal); }
              finally { network.removeEventListener('abort', idle); }
            });
            return { ...mediaResult, contender, opening };
          } catch (error) {
            if (!stop.signal.aborted) {
              remaining.delete(url);
              if (error.canRestart) restartable.add(url);
              failure = error;
            }
            throw error;
          } finally { bounded.removeEventListener('abort', cancel); }
        });
        let selected;
        try { selected = await Promise.any(pending); }
        catch { signal.throwIfAborted(); break; }
        for (const contestant of contenders) {
          if (contestant !== selected.contender) contestant.stop.abort(new Error('另一下载源已响应。'));
        }
        // Do not let slower responses retain connections or change this race's candidate set.
        await Promise.allSettled(pending.map(async result => {
          const ready = await result;
          if (ready !== selected) await ready.response.body?.cancel().catch(() => {});
        }));
        const { url } = selected.contender;
        let receivedBytes = offset;
        let outOfBounds = false;
        const mirrorHost = new URL(url).hostname;
        const report = () => progress(receivedBytes, selected.host, mirrorHost);
        try {
          await writeFile(entry.metadata, JSON.stringify({ url, etag: selected.etag }), { mode: 0o600 });
          if (!offset && await ordinary(entry.body).catch(error => { ignoreMissing(error); return null; })) await unlink(entry.body);
          report();
          await withIdleAbort(signal, idleMs, async (network, touch) => {
            const stop = () => selected.opening.abort(network.reason);
            network.addEventListener('abort', stop, { once: true });
            const check = new Transform({ transform(chunk, _encoding, done) {
              touch();
              if (receivedBytes + chunk.length > selected.end) {
                outOfBounds = true;
                return done(mismatch());
              }
              receivedBytes += chunk.length;
              networkBytes += chunk.length;
              report();
              done(null, chunk);
            } });
            try {
              await pipeline(Readable.fromWeb(selected.response.body), check,
                createWriteStream(entry.body, { flags: offset ? 'a' : 'wx', mode: 0o600 }), { signal: network });
            } finally { network.removeEventListener('abort', stop); }
          });
          if (receivedBytes !== selected.end) throw new Error('NET 下载在文件传输完成前中断。');
          if (receivedBytes < artifact.bytes) continue;
        } catch (error) {
          if (outOfBounds) await truncate(entry.body, offset).catch(ignoreMissing);
          signal.throwIfAborted();
          failure = error;
          remaining.delete(url);
          continue;
        } finally {
          selected.opening.abort();
          await selected.response.body?.cancel().catch(() => {});
        }
        try {
          const file = await publishComplete(entry.body, artifact, signal);
          progress(artifact.bytes, selected.host, mirrorHost, true);
          return file;
        }
        catch (error) {
          signal.throwIfAborted();
          if (error.code !== 'NET_ARTIFACT_MISMATCH') throw error;
          failure = error;
          if (offset && !retriedAtZero.has(url)) {
            retriedAtZero.add(url);
            retryUrl = url;
          } else remaining.delete(url);
          await discard(entry);
          entry = await fresh(artifact.sha256);
          carriedBytes = 0;
        }
      }
    }

    try {
      if (await bodySize(entry) === artifact.bytes) {
        if (await verifiedFile(entry.body, artifact, signal)) {
          const file = await publishComplete(entry.body, artifact, signal);
          progress(artifact.bytes, undefined, undefined, true);
          return lease(file, false, networkBytes, carriedBytes);
        }
        await discard(entry);
        entry = await fresh(artifact.sha256);
        carriedBytes = 0;
      }
      progress(carriedBytes);
      let file = mirrors.length ? await attempt(mirrors, true) : undefined;
      for (const url of official) {
        if (file) break;
        file = await attempt([url], false);
      }
      if (!file && restartable.size && await bodySize(entry)) {
        // A source may ignore Range instead of returning 206. Keep the old partial
        // available until a fresh download checks out or a longer prefix is saved.
        backup = entry;
        entry = await fresh(artifact.sha256);
        carriedBytes = 0;
        for (const url of [...official, ...mirrors].filter(url => restartable.has(url))) {
          file = await attempt([url], false);
          if (file) break;
        }
      }
      if (!file) throw failure ?? new Error('NET 下载源暂不可用。');
      if (backup) { await discard(backup); backup = undefined; }
      return lease(file, false, networkBytes, carriedBytes);
    } finally {
      if (backup) {
        if (await bodySize(entry) >= await bodySize(backup)) await discard(backup);
        else { await discard(entry); entry = backup; }
      }
      await keep(entry, artifact);
    }
  }

  return { accept, acquire, consume, has, storage, listStorage,
    withArtifactLock: (digest, signal, action) => withDigestLock(lockRoot, digest, signal, action) };
}

async function listPoolStorage(root, options) {
  return createNetDownloadPool({ root }).listStorage(options);
}

module.exports = { createNetDownloadPool, downloadSources, stageNetComponentArchive, listPoolStorage };
