'use strict';

const { constants } = require('node:fs');
const path = require('node:path');
const { createHash, verify } = require('node:crypto');
const { crc32 } = require('node:zlib');
const { setImmediate: yieldTurn } = require('node:timers/promises');
const { directoryIdentity, checkDirectory, identity, sameFile, readChecked, currentFile, atomicWrite } = require('./portable-storage.cjs');
const { compareVersions, windowsMember, updateDisk, updateFileSystem: fs, updatePublicKeys, pinUpdateTrust,
  runArchive, discardFiles, MANIFEST_LIMIT } = require('./update-package.cjs');
const { validateSingleTransport, inspectSinglePackage, openNetworkPackage,
  openLocalPackage, extractSingleLayer, transferSingleLayer, packageName, seedVersion } = require('./update-single-package.cjs');
const { openUpdatePart } = require('./update-resume-cache.cjs');
const { createReleaseDiscovery } = require('./update-release-discovery.cjs');
const { withIdleAbort } = require('./component-download.cjs');
const { resolvePortableLayout } = require('./portable-layout.cjs');
const { resolveInstalledSlotsRoot } = require('./installed-layout.cjs');

const SCHEMA = 'es-layered-update/v2';
const MANIFEST_FILE = '.es-wave-manifest.json';
const READY_FILE = 'update-staged.json';
const DEV_SOURCE_FILE = 'dev-update-source.json';
const ENVELOPE_LIMIT = Math.ceil(MANIFEST_LIMIT / 3) * 4 + 2048;
const SLOT_NAME = /^(?=.{1,63}$)v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-r(?:[2-9]|[1-9]\d{1,7})|-dev[1-9]\d{0,7})?$/;
const LAYERED_VERSION = /^((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:-dev([1-9]\d{0,7}))?$/;
const REVISION = /^(?:|r(?:[2-9]|[1-9]\d{1,7}))$/;
const SHA256 = /^[a-f0-9]{64}$/;
const ASSET_NAME = /^[a-z0-9][a-z0-9._-]*\.zip$/i;
const OFFICIAL_RELEASES = 'https://github.com/Ahey1/Ester-Studio/releases';
const OFFICIAL_BASE = OFFICIAL_RELEASES + '/download/';
const OFFICIAL_ASSET_HOSTS = new Set(['github.com', 'release-assets.githubusercontent.com',
  'objects.githubusercontent.com', 'github-releases.githubusercontent.com']);
const DECODER = new TextDecoder('utf-8', { fatal: true });
const invalid = () => Object.assign(new Error('分层更新清单或文件身份无效。'), { code: 'UPDATE_LAYER_INVALID' });
const checkedJson = bytes => JSON.parse(DECODER.decode(bytes));
const slotName = ({ version, revision }) => 'v' + version + (revision ? '-' + revision : '');
const officialInstallerPage = version => OFFICIAL_RELEASES + '/tag/v' + parseLayeredVersion(version).base;

function parseLayeredVersion(version) {
  const matched = typeof version === 'string' && LAYERED_VERSION.exec(version);
  if (!matched) throw invalid();
  return { base: matched[1], dev: matched[2] === undefined ? null : Number(matched[2]) };
}

function parseLayeredSlotName(tag) {
  if (typeof tag !== 'string' || !SLOT_NAME.test(tag)) return undefined;
  const [, version, revision = ''] = /^v(.+?)(?:-(r\d+))?$/.exec(tag);
  return { version, revision };
}

function compareLayeredVersions(left, right) {
  const a = parseLayeredVersion(left), b = parseLayeredVersion(right);
  const order = compareVersions(a.base, b.base);
  if (order !== 0 || a.dev === b.dev) return order;
  if (a.dev === null) return 1;
  if (b.dev === null) return -1;
  return Math.sign(a.dev - b.dev);
}

function isUpdateInstallerPage(value, version) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    if (url.origin !== 'https://github.com' || url.username || url.password || url.search
      || (url.hash && url.hash !== '#assets')) return false;
    const common = ['/Ahey1/Ester-Studio/releases', '/Ahey1/Ester-Studio/releases/latest'];
    if (common.includes(url.pathname)) return true;
    const match = /^\/Ahey1\/Ester-Studio\/releases\/tag\/v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/.exec(url.pathname);
    return Boolean(match && (version === undefined || match[1] === parseLayeredVersion(version).base));
  } catch { return false; }
}

function isNewerLayeredRelease(target, running) {
  const order = compareLayeredVersions(target.version, running.version);
  return order === 0 ? BigInt(target.revision?.slice(1) || '0') > BigInt(running.revision?.slice(1) || '0') : order > 0;
}

function validateLayeredManifest(manifest) {
  if (manifest?.schema !== SCHEMA || manifest.platform !== 'win32-x64'
    || !['stable', 'beta'].includes(manifest.channel) || typeof manifest.version !== 'string'
    || (manifest.revision === undefined ? manifest.requiresInstaller !== true : typeof manifest.revision !== 'string' || !REVISION.test(manifest.revision))
    || !SLOT_NAME.test(slotName(manifest))
    || (manifest.requiresInstaller !== undefined && typeof manifest.requiresInstaller !== 'boolean')
    || (manifest.downloadPageUrl !== undefined && !isUpdateInstallerPage(manifest.downloadPageUrl, manifest.version))
    || (manifest.bootstrapSha256 !== undefined
      && (typeof manifest.bootstrapSha256 !== 'string' || !SHA256.test(manifest.bootstrapSha256)))
    || (manifest.bridgeSha256 !== undefined
      && (typeof manifest.bridgeSha256 !== 'string' || !SHA256.test(manifest.bridgeSha256)))
    || typeof manifest.notes !== 'string' || (manifest.publishedAt !== undefined
      && (typeof manifest.publishedAt !== 'string' || !Number.isFinite(Date.parse(manifest.publishedAt))))) throw invalid();
  const { dev } = parseLayeredVersion(manifest.version);
  if (dev !== null && (manifest.channel !== 'beta' || manifest.revision)) throw invalid();
  if (manifest.requiresInstaller && !Object.hasOwn(manifest, 'transport')
    && (manifest.layers === undefined || Array.isArray(manifest.layers) && !manifest.layers.length)) return manifest;
  if (!Array.isArray(manifest.layers) || !manifest.layers.length) throw invalid();
  const assets = new Set(), ids = new Set(), files = new Set(), directories = new Map();
  let downloadBytes = 0, unpackedBytes = 0;
  for (const layer of manifest.layers) {
    if (typeof layer?.id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(layer.id) || ids.has(layer.id)
      || typeof layer.asset !== 'string' || !ASSET_NAME.test(layer.asset) || windowsMember(layer.asset).length !== 1
      || assets.has(layer.asset.toLowerCase()) || !Number.isSafeInteger(layer.bytes) || layer.bytes <= 0
      || typeof layer.sha256 !== 'string' || !SHA256.test(layer.sha256)
      || !Array.isArray(layer.files) || !layer.files.length) throw invalid();
    ids.add(layer.id);
    assets.add(layer.asset.toLowerCase());
    downloadBytes += layer.bytes;
    for (const member of layer.files) {
      const parts = windowsMember(member?.path);
      const name = member.path.toLowerCase();
      if (!(name === 'license.txt' || name === 'readme.txt' || name.startsWith('licenses/')
        || name.startsWith('runtime/') || name === 'harness/readme.md'
        || name === 'harness/exports/.keep' || name === 'harness/work/.keep' || name.startsWith('harness/skills/'))
        || /^(?:runtime\/(?:state|components)|runtime\/resources\/net)(?:\/|$)/.test(name)
        || /^(?:harness\/(?:exports|work)\/\.keep)\//.test(name)
        || files.has(name) || !Number.isSafeInteger(member.bytes) || member.bytes < 0
        || typeof member.sha256 !== 'string' || !SHA256.test(member.sha256)) throw invalid();
      files.add(name);
      unpackedBytes += member.bytes;
      for (let i = 1; i < parts.length; i++) {
        const spelling = parts.slice(0, i).join('/');
        const key = spelling.toLowerCase();
        if (directories.has(key) && directories.get(key) !== spelling) throw invalid();
        directories.set(key, spelling);
      }
    }
  }
  if (!Number.isSafeInteger(downloadBytes) || !Number.isSafeInteger(unpackedBytes)
    || [...files].some(name => directories.has(name))) throw invalid();
  const exact = new Set(manifest.layers.flatMap(layer => layer.files.map(file => file.path)));
  if (!ids.has('app-core') || !['LICENSE.txt', 'runtime/Ester-Studio-host.exe', 'runtime/portable-layout.json']
    .every(name => exact.has(name))) throw invalid();
  validateSingleTransport(manifest, compareLayeredVersions);
  return manifest;
}

function verifyLayeredManifest(envelope, trust, channel) {
  if (envelope.length > ENVELOPE_LIMIT) throw invalid();
  let metadata;
  try {
    metadata = checkedJson(envelope);
  } catch { throw invalid(); }
  if (typeof metadata?.manifest !== 'string'
    || typeof metadata.signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(metadata.signature)) throw invalid();
  const keys = updatePublicKeys(trust);
  const manifestBytes = Buffer.from(metadata.manifest, 'base64');
  if (manifestBytes.length > MANIFEST_LIMIT || metadata.manifest !== manifestBytes.toString('base64')
    || ![...keys.values()].some(key => verify(null, manifestBytes, key, Buffer.from(metadata.signature, 'base64')))) {
    throw Object.assign(new Error('分层更新签名验证失败。'), { code: 'UPDATE_SIGNATURE_INVALID' });
  }
  let raw;
  try { raw = checkedJson(manifestBytes); } catch { throw invalid(); }
  const manifest = validateLayeredManifest(raw);
  if (manifest.channel !== channel || (trust.channel !== undefined && trust.channel !== (channel === 'stable' ? 'official' : 'beta'))) {
    throw Object.assign(new Error('更新包不属于当前安装通道。'), { code: 'UPDATE_CHANNEL_MISMATCH' });
  }
  return { ...manifest, revision: manifest.revision ?? '', manifestSha256: createHash('sha256').update(manifestBytes).digest('hex') };
}

function verifyLayeredManifestForInstall(bytes, { channel, rings }) {
  if (channel === 'stable') return verifyLayeredManifest(bytes, rings.stable, 'stable');
  if (channel !== 'beta' || bytes.length > ENVELOPE_LIMIT) throw invalid();
  // The unsigned hint selects an allowed ring. No payload fields are used
  // until the result has authenticated with that ring and channel.
  let lane;
  try { lane = checkedJson(Buffer.from(checkedJson(bytes).manifest, 'base64')).channel; }
  catch { throw invalid(); }
  if (lane !== 'beta' && lane !== 'stable') {
    throw Object.assign(new Error('更新包不属于本安装可接续的发行通道。'), { code: 'UPDATE_CHANNEL_MISMATCH' });
  }
  return verifyLayeredManifest(bytes, rings[lane], lane);
}

async function readInstalledLayeredManifest(slotRoot, trust, channel) {
  const metadata = await readChecked(path.join(slotRoot, MANIFEST_FILE), ENVELOPE_LIMIT, fs);
  const manifest = verifyLayeredManifest(metadata.bytes, trust, channel);
  if (manifest.requiresInstaller || manifest.transport?.baseTag || slotName(manifest) !== path.basename(slotRoot)) throw invalid();
  return manifest;
}

function sameSignedFileSnapshot(previous, current) {
  if (!current.isFile() || current.isSymbolicLink() || previous.dev !== current.dev || previous.ino !== current.ino
    || previous.size !== current.size || previous.mtimeMs !== current.mtimeMs) return false;
  if (previous.ctimeMs !== current.ctimeMs) {
    // NTFS changes ctime when another install adds or removes a hard link.
    // A fresh read must still verify both the file identity and signed bytes.
    throw Object.assign(new Error('正在校验的更新文件暂时变化，请稍后重试。'), { code: 'UPDATE_FILE_METADATA_BUSY' });
  }
  return true;
}

async function readSignedFile(file, { bytes, sha256, crc }, signal, onVerified) {
  try {
    signal?.throwIfAborted();
    const parent = await directoryIdentity(path.dirname(file), fs);
    const initial = await fs.lstat(file);
    if (!initial.isFile() || initial.isSymbolicLink() || initial.size !== bytes) return false;
    const read = await fs.open(file, 'r');
    try {
      if (!sameSignedFileSnapshot(initial, await read.stat())) return false;
      const hash = createHash('sha256');
      const buffer = Buffer.allocUnsafe(Math.max(1, Math.min(bytes, 1024 * 1024)));
      let count = 0, checksum = 0;
      for (;;) {
        signal?.throwIfAborted();
        const { bytesRead } = await read.read(buffer, 0, buffer.length, null);
        signal?.throwIfAborted();
        if (!bytesRead) break;
        count += bytesRead;
        if (count > bytes) return false;
        const chunk = buffer.subarray(0, bytesRead);
        hash.update(chunk);
        if (crc !== undefined) checksum = crc32(chunk, checksum);
      }
      await checkDirectory(path.dirname(file), parent, fs);
      const valid = count === bytes && hash.digest('hex') === sha256 && (crc === undefined || crc === checksum)
        && sameSignedFileSnapshot(initial, await read.stat()) && sameSignedFileSnapshot(initial, await fs.lstat(file));
      if (valid) onVerified?.({ token: identity(initial), parent });
      return valid;
    } finally { await read.close(); }
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'PORTABLE_PATH_CHANGED'].includes(error.code)) return false;
    throw error;
  }
}

async function fileMatches(file, signed, signal, onVerified) {
  for (let attempt = 1; ; attempt++) {
    try { return await readSignedFile(file, signed, signal, onVerified); }
    catch (error) {
      signal?.throwIfAborted();
      if (error.code !== 'UPDATE_FILE_METADATA_BUSY' || attempt === 3) throw error;
    }
  }
}

async function allMatch(root, files, signal, onProgress) {
  let completed = 0, lastCount = 0, lastReport = performance.now();
  onProgress?.(0, files.length);
  for (const file of files) {
    signal?.throwIfAborted();
    if (!await fileMatches(path.join(root, file.path), file, signal)) return false;
    completed++;
    if (onProgress && (completed === files.length ||
        (completed - lastCount >= 250 && performance.now() - lastReport >= 200))) {
      onProgress(completed, files.length);
      lastReport = performance.now();
      lastCount = completed;
    }
  }
  return true;
}

async function onlySignedMembers(root, files) {
  const expected = new Set([MANIFEST_FILE, '.es-slot-lease']);
  const allowedDirs = new Set();
  for (const file of files) {
    expected.add(file.path);
    for (let dir = path.posix.dirname(file.path); dir !== '.'; dir = path.posix.dirname(dir)) allowedDirs.add(dir);
  }
  async function walk(directory = '') {
    const parent = path.join(root, directory);
    const token = await directoryIdentity(parent, fs);
    for (const entry of await fs.readdir(parent, { withFileTypes: true })) {
      const child = path.posix.join(directory, entry.name);
      if (entry.isDirectory() && allowedDirs.has(child)) await walk(child);
      else if (!entry.isFile() || !expected.has(child)) throw invalid();
    }
    await checkDirectory(parent, token, fs);
  }
  await walk();
}

async function verifyInstalledLayeredSlot(slotRoot, trust, channel, signal, onProgress) {
  const manifest = await readInstalledLayeredManifest(slotRoot, trust, channel);
  return verifyInstalledMembers(slotRoot, manifest, signal, onProgress);
}

async function verifyInstalledLayeredSlotForInstall(slotRoot, authority, signal) {
  const metadata = await readChecked(path.join(slotRoot, MANIFEST_FILE), ENVELOPE_LIMIT, fs);
  const manifest = verifyLayeredManifestForInstall(metadata.bytes, authority);
  if (manifest.requiresInstaller || manifest.transport?.baseTag || slotName(manifest) !== path.basename(slotRoot)) throw invalid();
  return verifyInstalledMembers(slotRoot, manifest, signal);
}

async function verifyInstalledMembers(slotRoot, manifest, signal, onProgress) {
  const files = manifest.layers.flatMap(layer => layer.files);
  await onlySignedMembers(slotRoot, files);
  if (!await allMatch(slotRoot, files, signal, onProgress)) throw invalid();
  resolvePortableLayout({ executable: path.join(slotRoot, 'runtime', 'Ester-Studio-host.exe'), version: manifest.version });
  return manifest;
}

// Discovery predicts which signed members could be reused, without trusting
// their bytes. Preparation verifies any candidate before publishing its slot.
async function estimateChangedLayers(manifest, activeRoot, installed, signal) {
  const signed = installed && new Map();
  let deadline = performance.now() + 3;
  const breathe = () => {
    signal?.throwIfAborted();
    if (performance.now() < deadline) return;
    return yieldTurn(undefined, { signal }).then(() => { deadline = performance.now() + 3; });
  };
  for (const layer of installed?.layers ?? []) {
    for (const file of layer.files) {
      const turn = breathe();
      if (turn) await turn;
      signed.set(file.path, file);
    }
  }
  const changed = [];
  for (const layer of manifest.layers) {
    for (const file of layer.files) {
      const turn = breathe();
      if (turn) await turn;
      const source = signed?.get(file.path);
      if (signed) {
        if (source?.sha256 === file.sha256 && source.bytes === file.bytes) continue;
        changed.push(layer.id);
        break;
      }
      const stat = await fs.lstat(path.join(activeRoot, file.path)).catch(error => {
        if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
      });
      if (!stat?.isFile() || stat.size !== file.bytes) {
        changed.push(layer.id);
        break;
      }
    }
  }
  return changed;
}

async function rootsMatch(manifest, installRoot, signal) {
  const components = [[manifest.bootstrapSha256, 'Ester-Studio.exe'], [manifest.bridgeSha256, 'mcp/es-mcp-bridge.exe']];
  for (const [sha256, relative] of components) {
    if (!sha256) continue;
    const file = path.join(installRoot, relative);
    try {
      const stat = await fs.lstat(file);
      if (!await fileMatches(file, { bytes: stat.size, sha256 }, signal)) return false;
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'PORTABLE_PATH_CHANGED'].includes(error.code)) return false;
      throw error;
    }
  }
  return true;
}

async function linkLayer(activeRoot, stage, files, signal) {
  const linked = new Map();
  let reusable = true;
  for (const file of files) {
    signal?.throwIfAborted();
    const source = path.join(activeRoot, file.path), target = path.join(stage, file.path);
    await directoryIdentity(path.dirname(source), fs);
    const original = await fs.lstat(source).catch(error => {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    });
    if (!original?.isFile() || original.size !== file.bytes) {
      reusable = false;
      break;
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    const parent = await directoryIdentity(path.dirname(target), fs);
    let hardlink = true;
    try { await fs.link(source, target); }
    catch (error) {
      if (!['EPERM', 'EXDEV', 'ENOTSUP', 'EMLINK', 'EACCES', 'EINVAL'].includes(error.code)) throw error;
      await fs.copyFile(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      hardlink = false;
    }
    const dest = await fs.lstat(target);
    const record = { parent, token: identity(dest) };
    linked.set(file, record);
    if (!dest.isFile() || (hardlink && (dest.dev !== original.dev || dest.ino !== original.ino))
      || !await fileMatches(target, file, signal, record => linked.set(file, record))) {
      reusable = false;
      break;
    }
  }
  if (reusable) return linked;
  for (const [file, record] of linked) {
    const target = path.join(stage, file.path);
    await checkDirectory(path.dirname(target), record.parent, fs);
    const stat = await fs.lstat(target);
    if (!stat.isFile() || identity(stat) !== record.token) throw invalid();
    await fs.unlink(target);
  }
  return null;
}

async function recheckLinkedMembers(stage, verified, signal) {
  for (const [file, snapshot] of verified) {
    signal?.throwIfAborted();
    const target = path.join(stage, file.path);
    await checkDirectory(path.dirname(target), snapshot.parent, fs);
    const current = await fs.lstat(target);
    if (!current.isFile() || identity(current) !== snapshot.token) {
      if (!await fileMatches(target, file, signal)) throw invalid();
    }
  }
}

function availableLayer(offer, layer, hasStableTrust) {
  const manifest = offer.manifest;
  return offer.single ? offer.single.members.has(layer.id)
    || Boolean(manifest.transport.layers[layer.id].kind === 'release' && hasStableTrust &&
      (offer.onlineSingle || offer.localBases?.has(manifest.transport.layers[layer.id].tag)))
    : !offer.archive || offer.localLayers.has(layer.asset);
}

function trustedAsset(url, hosts) {
  if (url.protocol !== 'https:' || !hosts.has(url.host) || url.username || url.password) throw invalid();
}

function invalidDevSource() {
  return Object.assign(new Error('内测更新源配置无效，请检查 ' + DEV_SOURCE_FILE + '。'), { code: 'UPDATE_DEV_SOURCE_INVALID' });
}

function parseDevUpdateSource(value) {
  const source = value?.source;
  if (value?.schemaVersion !== 1 || typeof source !== 'string' || !source.trim() || /[\u0000-\u001f]/.test(source)) {
    throw invalidDevSource();
  }
  if (/^https?:\/\//i.test(source)) {
    let url;
    try { url = new URL(source); } catch { throw invalidDevSource(); }
    if (!url.hostname || url.username || url.password || url.hash) throw invalidDevSource();
    if (url.pathname.endsWith('/')) url.pathname += 'update.json';
    return { kind: 'network', feedUrl: url.href, origin: url.origin };
  }
  const absoluteWindowsPath = /^[a-z]:[\\/]/i.test(source)
    || /^(?:\\\\|\/\/)(?![.?\s]+[\\/])[^\\/:]+[\\/][^\\/:]+/.test(source);
  if (!(process.platform === 'win32' ? absoluteWindowsPath : path.isAbsolute(source))) throw invalidDevSource();
  return { kind: 'filesystem', source: path.normalize(source) };
}

async function readConfiguredDevUpdateSource(sharedDataRoot) {
  const selected = await currentFile(path.join(sharedDataRoot, DEV_SOURCE_FILE), fs, 4096);
  if (!selected) return null;
  let parsed;
  try { parsed = checkedJson(selected.bytes); } catch { throw invalidDevSource(); }
  return parseDevUpdateSource(parsed);
}

async function openAsset(fetch, requested, hosts, options, devOrigin) {
  let url = new URL(requested);
  const releasePath = url.pathname;
  for (let i = 0; i <= 5; i++) {
    if (devOrigin) {
      if (!['http:', 'https:'].includes(url.protocol) || url.origin !== devOrigin || url.username || url.password) throw invalidDevSource();
    } else {
      trustedAsset(url, hosts);
      if (url.host === 'github.com' && url.pathname !== releasePath) throw invalid();
    }
    const response = await fetch(url.href, {
      ...options, ...(devOrigin ? { devHttpOrigin: devOrigin } : {}), redirect: 'manual', cache: 'no-store',
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) return { response, host: url.host, url };
    const next = response.headers.get('location');
    await response.body?.cancel();
    if (!next) break;
    url = new URL(next, url);
  }
  throw invalid();
}

async function readResponse(response, limit) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw Error('发行下载失败（HTTP ' + response.status + '）。');
  }
  const reader = response.body.getReader(), parts = [];
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(parts, received);
      received += value.byteLength;
      if (received > limit) throw invalid();
      parts.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
}

async function removeOwned(file, parentToken, expected) {
  await checkDirectory(path.dirname(file), parentToken, fs);
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1
    || (expected && identity(stat) !== expected)) throw invalid();
  await fs.unlink(file);
}

async function downloadLayer(fetch, url, hosts, layer, target, { signal, onProgress, devOrigin }) {
  const parent = await directoryIdentity(path.dirname(target), fs);
  if (await fileMatches(target, layer, signal)) {
    onProgress(layer.bytes, layer.bytes, new URL(url).host);
    return layer.bytes;
  }
  let offset = 0, initial;
  try {
    initial = await fs.lstat(target);
    if (!initial.isFile() || initial.isSymbolicLink() || initial.nlink !== 1) throw invalid();
    if (initial.size >= layer.bytes) {
      await removeOwned(target, parent);
      initial = undefined;
    } else offset = initial.size;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const reused = await withIdleAbort(signal ?? new AbortController().signal, 60000, async (requestSignal, touch) => {
    const headers = { Accept: 'application/octet-stream' };
    if (offset) headers.Range = 'bytes=' + offset + '-';
    const { response, host } = await openAsset(fetch, url, hosts, { headers, signal: requestSignal }, devOrigin);
    const reader = response.body?.getReader();
    let output;
    try {
      const range = response.headers.get('content-range');
      const encoding = response.headers.get('content-encoding');
      const validPartial = offset && response.status === 206 && range === 'bytes ' + offset + '-' + (layer.bytes - 1) + '/' + layer.bytes;
      if (!reader || (response.status !== 200 && !validPartial) || (encoding && encoding !== 'identity')) {
        throw Error('更新层下载失败（HTTP ' + response.status + '）。');
      }
      await checkDirectory(path.dirname(target), parent, fs);
      output = await fs.open(target, initial ? 'r+' : 'wx');
      if (initial && identity(await output.stat()) !== identity(initial)) throw invalid();
      if (!validPartial && initial) await output.truncate(0);
      let received = validPartial ? offset : 0;
      const resumed = received;
      onProgress(received, resumed, host);
      let lastReported = performance.now();
      for (;;) {
        touch();
        const { done, value } = await reader.read();
        requestSignal.throwIfAborted();
        if (done) break;
        if (received + value.byteLength > layer.bytes) throw invalid();
        for (let consumed = 0; consumed < value.byteLength;) {
          const { bytesWritten } = await output.write(value, consumed, value.byteLength - consumed, received + consumed);
          if (!bytesWritten) throw Error('更新层下载无法继续写入。');
          consumed += bytesWritten;
        }
        received += value.byteLength;
        if (received === layer.bytes || performance.now() - lastReported >= 250) {
          onProgress(received, resumed, host);
          lastReported = performance.now();
        }
      }
      if (received !== layer.bytes) throw Error('更新层下载未完成，可以重试续传。');
      await output.sync();
      return resumed;
    } finally {
      await reader?.cancel().catch(() => {});
      await output?.close();
    }
  });
  if (!await fileMatches(target, layer, signal)) {
    await removeOwned(target, parent);
    throw Object.assign(new Error('下载层与签名清单的 SHA-256 不一致。'), { code: 'UPDATE_LAYER_HASH_MISMATCH' });
  }
  return reused;
}

function partOwner(manifest, layer, objectSha256 = null) {
  return { sha256: layer.sha256, bytes: layer.bytes, slot: slotName(manifest), manifestSha256: manifest.manifestSha256, objectSha256 };
}

async function downloadSingleLayer(single, manifest, layer, target, { signal, onProgress }) {
  const member = single.members.get(layer.id);
  const rangeIdentity = single.reader.rangeIdentity();
  const objectSha256 = rangeIdentity ? createHash('sha256').update(JSON.stringify([
    single.manifest.manifestSha256, ...rangeIdentity, member.offset, member.length,
  ])).digest('hex') : null;
  const cache = await openUpdatePart(target, partOwner(manifest, layer, objectSha256), fs);
  const signed = { ...layer, crc: member.crc };
  if (cache.size === layer.bytes && await fileMatches(target, signed, signal)) {
    await cache.retainVerified();
    onProgress(layer.bytes, layer.bytes);
    return { cache, resumed: layer.bytes };
  }
  async function transfer(offset) {
    signal?.throwIfAborted();
    const output = await cache.start(offset);
    try { await transferSingleLayer(single, layer, output, offset, signal, count => onProgress(count, offset)); }
    finally {
      let written;
      try { written = await output.stat(); }
      finally { await output.close(); }
      await cache.refresh(written);
    }
    return fileMatches(target, signed, signal);
  }
  const offset = cache.canResume && cache.size < layer.bytes ? cache.size : 0;
  try {
    if (await transfer(offset)) return { cache, resumed: offset };
  } catch (error) {
    if (!offset || error.code !== 'UPDATE_RANGE_RESTART') throw error;
  }
  if (offset && await transfer(0)) return { cache, resumed: 0 };
  await cache.discard();
  throw Object.assign(new Error('下载层与签名清单的 SHA-256 或 ZIP 校验不一致。'), { code: 'UPDATE_LAYER_HASH_MISMATCH' });
}

function releaseDetails(manifest, changedLayers) {
  const bytes = manifest.layers.filter(layer => changedLayers.includes(layer.id)).reduce((sum, layer) => sum + layer.bytes, 0);
  const fullBytes = manifest.layers.reduce((sum, layer) => sum + layer.bytes, 0);
  return { version: manifest.version, revision: manifest.revision, notes: manifest.notes, publishedAt: manifest.publishedAt,
    channel: manifest.channel, changedLayers, bytes, fullBytes, deliveryKind: bytes < fullBytes ? 'delta' : 'full' };
}

function installerRelease(manifest) {
  return Object.freeze({
    version: manifest.version, revision: manifest.revision, notes: manifest.notes, publishedAt: manifest.publishedAt,
    channel: manifest.channel, requiresInstaller: true,
    downloadPageUrl: manifest.downloadPageUrl ? new URL(manifest.downloadPageUrl).href
      : manifest.channel === 'stable' ? officialInstallerPage(manifest.version) : undefined,
  });
}

function createLayeredUpdatePackages({ installRoot, slotRoot, slotsRoot, version, revision = '', channel, trust, stableTrust, python,
  betaFeed, devSource, fetchRelease, fetchDownload, discovery = createReleaseDiscovery(fetchRelease),
  acquireMutation = async () => () => {} }) {
  if (![installRoot, slotRoot, python].every(item => typeof item === 'string' && path.isAbsolute(item))) throw invalid();
  const rings = channel === 'stable'
    ? { stable: pinUpdateTrust(trust) }
    : { beta: pinUpdateTrust(trust), stable: stableTrust && pinUpdateTrust(stableTrust) };
  if (channel === 'beta' && rings.stable) {
    const official = updatePublicKeys(rings.stable);
    if ([...updatePublicKeys(rings.beta).keys()].some(key => official.has(key))) {
      throw Object.assign(new Error('Beta 与正式通道必须使用不同的更新签名公钥。'), { code: 'UPDATE_TRUST_OVERLAP' });
    }
  }
  const authority = { channel, rings };
  const running = { version, revision };
  const slots = resolveInstalledSlotsRoot(installRoot, updateDisk);
  if (!slots || slotsRoot && path.relative(slots, slotsRoot)) throw invalid();
  const downloadRoot = path.join(slots, '.wave-downloads');
  const readyFile = path.join(installRoot, READY_FILE);
  const offers = new WeakMap(), prepared = new WeakMap();
  const { verifyManifestInWorker } = require('./update-manifest-work.cjs');
  const verifyOffer = (bytes, lane, signal) => verifyManifestInWorker({ bytes, lane, authority, signal });
  function readInstalled(signal) {
    let pending;
    // Share only within the current operation. Another check reopens the
    // installed manifest and cannot reuse a stale channel or slot identity.
    return () => pending ??= verifyManifestInWorker({ file: path.join(slotRoot, MANIFEST_FILE), authority, signal })
      .then(installed => installed.version === version && installed.revision === revision && !installed.requiresInstaller
        && !installed.transport?.baseTag && slotName(installed) === path.basename(slotRoot) ? installed : undefined)
      .catch(() => { signal?.throwIfAborted(); return undefined; });
  }
  const slotPath = manifest => path.join(slots, slotName(manifest));
  if (path.relative(slotPath(running), slotRoot)) throw invalid();
  let sourceIssues = [];
  let devSourceConfigured = Boolean(betaFeed);

  async function forward(target, installed) {
    if (!isNewerLayeredRelease(target, running)) return false;
    if (channel !== 'beta' || !rings.stable || target.channel !== 'beta' || target.version !== version) return true;
    // A historical Beta rN is ordered only within its own lane. It cannot
    // replace an official slot of the same semantic version in the Dev root.
    return (await installed())?.channel === 'beta';
  }

  async function getSingleOffer(url, lane, signal, devOrigin) {
    const reader = openNetworkPackage(options => openAsset(fetchDownload, url, OFFICIAL_ASSET_HOSTS, options, devOrigin));
    const single = await inspectSinglePackage(reader, bytes => verifyOffer(bytes, lane, signal), ENVELOPE_LIMIT, signal);
    return { ...single, single, onlineSingle: true, mirrorHost: new URL(url).host };
  }

  async function officialSingle(tag, signal) {
    const offer = await getSingleOffer(OFFICIAL_BASE + tag + '/' + packageName(tag), 'stable', signal);
    const seed = seedVersion(tag);
    if (offer.manifest.version !== (seed ?? tag.slice(1)) || offer.manifest.revision
      || offer.manifest.transport.baseTag !== (seed ? tag : undefined)) throw invalid();
    return offer;
  }

  async function getGitHubOffer(signal) {
    const guessed = await discovery.latestTag({ signal });
    let previousError;
    if (guessed && compareLayeredVersions(guessed.slice(1), version) > 0) {
      try { return await officialSingle(guessed, signal); }
      catch (error) {
        if (!['UPDATE_SINGLE_ABSENT', 'UPDATE_SINGLE_UNAVAILABLE'].includes(error.code)) throw error;
        previousError = error;
      }
    } else if (guessed) return null;
    const release = await discovery.latestRelease({ signal });
    const timeout = AbortSignal.timeout(15000);
    const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;
    const targetVersion = typeof release.tag_name === 'string' ? release.tag_name.slice(1) : '';
    if (release?.draft || release?.prerelease || release?.tag_name !== 'v' + targetVersion) throw invalid();
    if (parseLayeredVersion(targetVersion).dev !== null) throw invalid();
    if (compareLayeredVersions(targetVersion, version) <= 0) return null;
    const index = 'Ester-Studio-v' + targetVersion + '-update.json';
    const base = OFFICIAL_BASE + 'v' + targetVersion + '/';
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const assetURL = name => {
      const matching = assets.filter(asset => typeof asset?.name === 'string' && asset.name.toLowerCase() === name.toLowerCase());
      if (matching.length !== 1 || matching[0].name !== name || matching[0].state !== 'uploaded'
        || matching[0].browser_download_url !== base + name) throw invalid();
      return base + name;
    };
    const updateZip = packageName(release.tag_name);
    if (assets.some(asset => typeof asset?.name === 'string' && asset.name.toLowerCase() === updateZip.toLowerCase())) {
      assetURL(updateZip);
      if (previousError && guessed === release.tag_name) throw previousError;
      return officialSingle(release.tag_name, signal);
    }
    if (previousError && previousError.code !== 'UPDATE_SINGLE_ABSENT' && guessed === release.tag_name) throw previousError;
    // An advertised signed descriptor must authenticate before Setup guidance.
    if (!assets.some(asset => typeof asset?.name === 'string' && asset.name.toLowerCase() === index.toLowerCase())) {
      const setup = 'Ester-Studio-v' + targetVersion + '-Setup.exe';
      const installers = assets.filter(asset => asset?.name === setup);
      const [asset] = installers;
      if (BigInt(targetVersion.split('.')[0]) <= BigInt(version.split('.')[0]) || installers.length !== 1
        || asset.state !== 'uploaded' || asset.browser_download_url !== base + setup
        || !Number.isSafeInteger(asset.size) || asset.size <= 0
        || (asset.digest != null && (typeof asset.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)))) throw invalid();
      return { manifest: { version: targetVersion, revision: '', channel: 'stable', requiresInstaller: true,
        notes: typeof release.body === 'string' ? release.body : '',
        publishedAt: typeof release.published_at === 'string' ? release.published_at : undefined } };
    }
    const { response } = await openAsset(fetchDownload, assetURL(index), OFFICIAL_ASSET_HOSTS, { signal: combined });
    const bytes = await readResponse(response, ENVELOPE_LIMIT);
    const manifest = await verifyOffer(bytes, 'stable', signal);
    if (manifest.version !== targetVersion || manifest.revision || manifest.transport) throw invalid();
    return { manifest, bytes, assetURL, hosts: OFFICIAL_ASSET_HOSTS };
  }

  async function localOffer(file, signal, lane, preview = false) {
    if (path.extname(file).toLowerCase() === '.zip') {
      const reader = await openLocalPackage(file, fs);
      const single = await inspectSinglePackage(reader, bytes => verifyOffer(bytes, lane, signal), ENVELOPE_LIMIT, signal, true);
      if (single) {
        if (single.manifest.transport.baseTag) throw invalid();
        const localBases = new Map();
        if (preview && single.manifest.channel === 'stable') {
          for (const locator of Object.values(single.manifest.transport.layers)) {
            if (locator.kind !== 'release' || localBases.has(locator.tag)) continue;
            const candidate = path.join(path.dirname(file), packageName(locator.tag));
            try {
              const stat = await fs.lstat(candidate);
              if (!stat.isFile() || stat.isSymbolicLink()) throw invalid();
              localBases.set(locator.tag, candidate);
            } catch (error) { if (error.code !== 'ENOENT') throw error; }
          }
        }
        return { ...single, single, localBases };
      }
      const { envelope, inventory } = await runArchive(python, ['read-offline', file], signal);
      const bytes = Buffer.from(envelope, 'base64');
      const manifest = await verifyOffer(bytes, lane, signal);
      if (manifest.transport) throw invalid();
      const expected = new Map((manifest.layers ?? []).map(layer => [layer.asset, layer.bytes]));
      const localLayers = new Set();
      for (const { name, size } of inventory) {
        if (expected.get(name) !== size) throw invalid();
        localLayers.add(name);
      }
      return { manifest, bytes, archive: file, localLayers };
    }
    const { bytes } = await readChecked(file, ENVELOPE_LIMIT, fs);
    const manifest = await verifyOffer(bytes, lane, signal);
    if (manifest.transport) throw invalid();
    return { manifest, bytes, assetPath: name => path.join(path.dirname(file), name) };
  }

  async function getDevOffer(source, signal) {
    if (source.kind === 'filesystem') {
      const stat = await fs.lstat(source.source);
      if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) throw invalidDevSource();
      if (!stat.isDirectory()) return path.extname(source.source).toLowerCase() === '.zip'
        ? localOffer(source.source, signal, undefined, true) : localOffer(source.source, signal, 'beta');
      try { return await localOffer(path.join(source.source, 'update.zip'), signal, undefined, true); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return localOffer(path.join(source.source, 'update.json'), signal, 'beta');
      }
    }
    if (/\.zip$/i.test(new URL(source.feedUrl).pathname)) {
      const offer = await getSingleOffer(source.feedUrl, undefined, signal, source.origin);
      if (offer.manifest.transport.baseTag) throw invalid();
      return offer;
    }
    const timeout = AbortSignal.timeout(15000);
    const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;
    const { response, url } = await openAsset(fetchDownload, source.feedUrl, undefined, { signal: combined }, source.origin);
    const bytes = await readResponse(response, ENVELOPE_LIMIT);
    const manifest = await verifyOffer(bytes, 'beta', signal);
    if (manifest.transport) throw invalid();
    const base = new URL('./', url);
    return { manifest, bytes, devOrigin: source.origin, assetURL: name => new URL(name, base).href };
  }

  async function describe(offer, signal, installed) {
    const { manifest } = offer;
    if (manifest.requiresInstaller) return installerRelease(manifest);
    const changed = await estimateChangedLayers(manifest, slotRoot, await installed(), signal);
    if (manifest.layers.some(layer => changed.includes(layer.id) && !availableLayer(offer, layer, rings.stable))) {
      return installerRelease(manifest);
    }
    const result = Object.freeze(releaseDetails(manifest, changed));
    offers.set(result, offer);
    return result;
  }

  async function check({ signal } = {}) {
    sourceIssues = [];
    let offer;
    const installed = readInstalled(signal);
    async function beta() {
      const configured = await devSource?.();
      devSourceConfigured = Boolean(configured || betaFeed);
      if (!configured && !betaFeed) return undefined;
      try { return await getDevOffer(configured ?? { kind: 'filesystem', source: betaFeed }, signal); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        throw Object.assign(new Error('尚未找到内测通道清单，可选择已签名的离线补丁。'), { code: 'UPDATE_BETA_FEED_UNAVAILABLE' });
      }
    }
    if (channel === 'stable') offer = await getGitHubOffer(signal);
    else if (!rings.stable) {
      offer = await beta();
      if (!offer) throw Object.assign(new Error('尚未配置内测更新源，可选择已签名的离线补丁。'), { code: 'UPDATE_DEV_SOURCE_UNAVAILABLE' });
    } else {
      const sources = ['stable', 'beta'];
      const reports = await Promise.allSettled([getGitHubOffer(signal), beta()]);
      signal?.throwIfAborted();
      const failures = [];
      for (const [index, report] of reports.entries()) {
        if (report.status === 'rejected') {
          const error = report.reason;
          const invalid = error instanceof SyntaxError || ['UPDATE_LAYER_INVALID', 'UPDATE_SIGNATURE_INVALID', 'UPDATE_DISCOVERY_INVALID',
            'UPDATE_CHANNEL_MISMATCH', 'UPDATE_TRUST_NOT_CONFIGURED', 'UPDATE_DEV_SOURCE_INVALID'].includes(error?.code);
          sourceIssues.push({ channel: sources[index], kind: invalid ? 'invalid' : 'unavailable', message: error?.message || '无法读取更新来源。' });
          failures.push(error);
          continue;
        }
        const candidate = report.value;
        if (candidate && await forward(candidate.manifest, installed)
          && (!offer || compareLayeredVersions(candidate.manifest.version, offer.manifest.version) > 0)) offer = candidate;
      }
      if (!offer && failures.length) throw failures[0];
    }
    if (!offer || !await forward(offer.manifest, installed)) return null;
    return describe(offer, signal, installed);
  }

  async function inspectStage(manifest, signal) {
    const target = slotPath(manifest);
    const installed = await verifyManifestInWorker({ file: path.join(target, MANIFEST_FILE), authority, lane: manifest.channel, signal });
    if (installed.requiresInstaller || installed.transport?.baseTag || slotName(installed) !== path.basename(target) ||
        installed.manifestSha256 !== manifest.manifestSha256) throw invalid();
    await verifyInstalledMembers(target, installed, signal);
    return target;
  }

  async function ownedLayerCaches(manifest) {
    const caches = new Map();
    for (const layer of manifest.layers) {
      const archive = path.join(downloadRoot, layer.sha256 + '.part');
      try {
        const cache = await openUpdatePart(archive, partOwner(manifest, layer), fs);
        if (cache.ownedByTarget) caches.set(archive, cache);
      } catch { /* A stale cache cannot invalidate verified slot content. */ }
    }
    return caches;
  }

  async function releaseLayerCaches(caches) {
    for (const cache of caches.values()) {
      try { await cache.discard(); }
      catch { /* Staged content is already verified and durable. */ }
    }
  }

  async function restore({ signal } = {}) {
    const ready = await currentFile(readyFile, fs, ENVELOPE_LIMIT);
    if (!ready) return null;
    const manifest = await verifyOffer(ready.bytes, undefined, signal);
    if (manifest.requiresInstaller || manifest.transport?.baseTag) throw invalid();
    if (!await forward(manifest, readInstalled(signal))) {
      const unlock = await acquireMutation(installRoot);
      if (!unlock) throw Object.assign(new Error('存储维护进行中，稍后将重新检查旧更新记录。'), { code: 'UPDATE_STAGED_PRUNE_BUSY' });
      try {
        await sameFile(readyFile, ready, fs, ENVELOPE_LIMIT);
        await checkDirectory(installRoot, ready.parent, fs);
        await fs.unlink(readyFile);
      } finally { await unlock(); }
      return null;
    }
    await validateRootsForSwitch(manifest, signal);
    const target = await inspectStage(manifest, signal);
    const unlock = await acquireMutation(installRoot);
    if (unlock) {
      try {
        await sameFile(readyFile, ready, fs, ENVELOPE_LIMIT);
        await releaseLayerCaches(await ownedLayerCaches(manifest));
      } finally { await unlock(); }
    }
    const result = { ...releaseDetails(manifest, []), stageRoot: target };
    prepared.set(result, manifest);
    return result;
  }

  async function prepare(offer, result, { signal, onProgress } = {}) {
    signal?.throwIfAborted();
    if (!await rootsMatch(offer.manifest, installRoot, signal)) return installerRelease(offer.manifest);
    const unlock = await acquireMutation(installRoot);
    if (!unlock) throw Error('存储维护进行中，请稍后重试。');
    const { manifest } = offer;
    const target = slotPath(manifest);
    let stage, token;
    const written = new Set();
    const changed = new Set(result.changedLayers);
    const verified = new Map();
    let consumed = new Map();
    const bases = new Map();
    try {
      const rootToken = await directoryIdentity(installRoot, fs);
      const slotsToken = await directoryIdentity(slots, fs);
      let exists;
      try { exists = await fs.lstat(target); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (exists) {
        // Previous preparation may have completed before publishing its receipt.
        await inspectStage(manifest, signal);
        consumed = await ownedLayerCaches(manifest);
      } else {
        stage = await fs.mkdtemp(path.join(slots, '.wave-stage-'));
        token = await directoryIdentity(stage, fs);
        written.add(MANIFEST_FILE);
        await atomicWrite(path.join(stage, MANIFEST_FILE), offer.bytes, null, token, fs, ENVELOPE_LIMIT);
        await fs.mkdir(downloadRoot, { recursive: true });
        onProgress?.({ phase: 'verifying' });
        for (const layer of manifest.layers) {
          if (changed.has(layer.id)) continue;
          for (const file of layer.files) written.add(file.path);
          const files = await linkLayer(slotRoot, stage, layer.files, signal);
          if (files) {
            for (const [file, proof] of files) verified.set(file, proof);
          } else {
            changed.add(layer.id);
          }
        }
        const transfers = manifest.layers.filter(layer => changed.has(layer.id));
        if (transfers.some(layer => !availableLayer(offer, layer, rings.stable))) {
          throw Object.assign(new Error('现有运行库未通过校验，本更新包缺少所需底座；请运行新版 Setup.exe。'),
            { code: 'UPDATE_INSTALLER_REQUIRED' });
        }
        result = releaseDetails(manifest, transfers.map(layer => layer.id));
        let receivedBytes = 0, resumedBytes = 0;
        for (const layer of transfers) {
          signal?.throwIfAborted();
          for (const file of layer.files) written.add(file.path);
          let archive;
          let temporaryArchive = false;
          if (offer.single) {
            const source = manifest.transport.layers[layer.id];
            let single = offer.single;
            if (source.kind === 'release') {
              const local = offer.localBases?.get(source.tag);
              if (!rings.stable || !offer.onlineSingle && !local) throw invalid();
              if (!bases.has(source.tag)) {
                if (local) {
                  const reader = await openLocalPackage(local, fs);
                  const single = await inspectSinglePackage(reader, bytes => verifyOffer(bytes, 'stable', signal), ENVELOPE_LIMIT, signal);
                  const seed = seedVersion(source.tag);
                  if (single.manifest.version !== (seed ?? source.tag.slice(1)) || single.manifest.revision ||
                      single.manifest.transport.baseTag !== (seed ? source.tag : undefined)) throw invalid();
                  bases.set(source.tag, { ...single, single });
                } else bases.set(source.tag, await officialSingle(source.tag, signal));
              }
              const base = bases.get(source.tag);
              const matching = base.manifest.layers.find(item => item.id === layer.id);
              const member = base.single.members.get(layer.id);
              if (!matching || !member || matching.sha256 !== layer.sha256 || member.offset !== source.offset
                || member.length !== source.length) throw invalid();
              const signedFiles = new Map(matching.files.map(file => [file.path, file]));
              if (signedFiles.size !== layer.files.length || layer.files.some(file => {
                const signedFile = signedFiles.get(file.path);
                return signedFile?.bytes !== file.bytes || signedFile.sha256 !== file.sha256;
              })) throw invalid();
              single = base.single;
            } else if (source.kind !== 'range') throw invalid();
            let lastReported = -Infinity;
            const progress = (count, offset = 0) => {
              const now = performance.now();
              if (count === layer.bytes || now - lastReported >= 250) {
                lastReported = now;
                onProgress?.({ phase: offer.onlineSingle ? 'download' : 'verifying', activeMirrorHost: offer.mirrorHost,
                  resumedBytes: resumedBytes + offset, receivedBytes: receivedBytes + count, totalBytes: result.bytes });
              }
            };
            if (offer.onlineSingle) {
              archive = path.join(downloadRoot, layer.sha256 + '.part');
              const downloaded = await downloadSingleLayer(single, manifest, layer, archive, { signal, onProgress: progress });
              resumedBytes += downloaded.resumed;
              consumed.set(archive, downloaded.cache);
            } else {
              const temporary = '.es-wave-archive-' + layer.id + '.zip';
              written.add(temporary);
              temporaryArchive = true;
              archive = path.join(stage, temporary);
              await checkDirectory(stage, token, fs);
              await extractSingleLayer(single, layer, archive, fs, signal, progress);
            }
          } else if (offer.archive) {
            const temporary = '.es-wave-archive-' + layer.id + '.zip';
            written.add(temporary);
            temporaryArchive = true;
            archive = path.join(stage, temporary);
            await runArchive(python, ['extract-offline-layer', offer.archive, archive], signal, JSON.stringify({
              assets: manifest.layers.map(item => item.asset), layer: { asset: layer.asset, bytes: layer.bytes, sha256: layer.sha256 },
              envelopeSha256: createHash('sha256').update(offer.bytes).digest('hex'),
            }));
          } else if (offer.assetPath) archive = offer.assetPath(layer.asset);
          else {
            archive = path.join(downloadRoot, layer.sha256 + '.part');
            const cache = await openUpdatePart(archive, partOwner(manifest, layer), fs);
            await cache.retainVerified();
            const options = {
              signal, devOrigin: offer.devOrigin, onProgress: (count, resumed, activeMirrorHost) => onProgress?.({ phase: 'download', activeMirrorHost,
                resumedBytes: resumedBytes + resumed, receivedBytes: receivedBytes + count, totalBytes: result.bytes }),
            };
            resumedBytes += await downloadLayer(fetchDownload, offer.assetURL(layer.asset), offer.hosts, layer, archive, options);
            await cache.refresh();
            consumed.set(archive, cache);
          }
          if (!await fileMatches(archive, layer, signal)) throw invalid();
          receivedBytes += layer.bytes;
          onProgress?.({ phase: 'verifying', receivedBytes, totalBytes: result.bytes });
          await runArchive(python, ['extract-layer', archive, stage], signal, JSON.stringify({ zipRoot: '', files: layer.files }));
          if (temporaryArchive) await removeOwned(archive, token);
        }
        resolvePortableLayout({ executable: path.join(stage, 'runtime', 'Ester-Studio-host.exe'), version: manifest.version });
        written.add('.es-slot-lease');
        await fs.writeFile(path.join(stage, '.es-slot-lease'), '', { flag: 'wx' });
        signal?.throwIfAborted();
        await checkDirectory(slots, slotsToken, fs);
        await checkDirectory(stage, token, fs);
        await recheckLinkedMembers(stage, verified, signal);
        signal?.throwIfAborted();
        await fs.rename(stage, target);
        stage = undefined;
      }
      const previous = await currentFile(readyFile, fs, ENVELOPE_LIMIT);
      signal?.throwIfAborted();
      await atomicWrite(readyFile, offer.bytes, previous, rootToken, fs, ENVELOPE_LIMIT);
      await releaseLayerCaches(consumed);
      const saved = { ...result, stageRoot: target };
      prepared.set(saved, manifest);
      return saved;
    } catch (error) {
      if (stage && token) {
        // Some files were hard-linked from the active slot. Unlink only the
        // names this invocation created; never alter their shared attributes.
        for (const name of written) {
          const member = path.join(stage, name);
          try {
            await checkDirectory(stage, token, fs);
            await directoryIdentity(path.dirname(member), fs);
            const stat = await fs.lstat(member);
            if (stat.isFile() && !stat.isSymbolicLink() && stat.nlink > 1) await fs.unlink(member);
          } catch (cause) { if (cause.code !== 'ENOENT') error.temporaryCleanupFailed = true; }
        }
        try { await discardFiles(stage, token, written); } catch { error.temporaryCleanupFailed = true; }
      }
      if (error.code === 'UPDATE_INSTALLER_REQUIRED' && !error.temporaryCleanupFailed) return installerRelease(manifest);
      throw error;
    } finally { await unlock(); }
  }

  async function validateRootsForSwitch(manifest, signal) {
    if (manifest.requiresInstaller || !await rootsMatch(manifest, installRoot, signal)) {
      throw Object.assign(new Error('新版需要更新安装目录中的启动器或 MCP 桥接器，请运行 Setup.exe。'),
        { code: 'UPDATE_INSTALLER_REQUIRED' });
    }
  }

  return {
    check, restore, getSourceIssues: () => sourceIssues.slice(), hasDevSource: () => devSourceConfigured,
    prepareOnline(release, options) {
      const offer = offers.get(release);
      if (!offer) throw invalid();
      return prepare(offer, release, options);
    },
    async prepareOffline(file, options) {
      if (typeof file !== 'string' || !path.isAbsolute(file)) throw invalid();
      const offer = await localOffer(file, options?.signal);
      const installed = readInstalled(options?.signal);
      if (!await forward(offer.manifest, installed)) throw Error('请选择比当前版本更新的已签名分层更新。');
      const details = await describe(offer, options?.signal, installed);
      return details.requiresInstaller ? details : prepare(offer, details, options);
    },
    getPreparedManifest: stage => prepared.get(stage),
    validateRootsForSwitch,
  };
}

module.exports = { createLayeredUpdatePackages, validateLayeredManifest, verifyLayeredManifest, verifyLayeredManifestForInstall,
  readInstalledLayeredManifest, verifyInstalledLayeredSlot, verifyInstalledLayeredSlotForInstall, isNewerLayeredRelease,
  readConfiguredDevUpdateSource, parseDevUpdateSource, DEV_SOURCE_FILE,
  isUpdateInstallerPage, compareLayeredVersions, parseLayeredSlotName, slotName,
  SCHEMA, MANIFEST_FILE, READY_FILE, ENVELOPE_LIMIT, SLOT_NAME };
