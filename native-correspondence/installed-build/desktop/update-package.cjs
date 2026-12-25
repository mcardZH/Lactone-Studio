'use strict';

const { createHash, createPublicKey, verify } = require('node:crypto');
const { spawn } = require('node:child_process');
// The signed inventory names files on disk, including physical .asar
// archives. Electron's patched fs treats them as virtual directories.
const disk = process.versions.electron ? require('original-fs') : require('node:fs');
const fs = disk.promises;
const path = require('node:path');
const { TextDecoder } = require('node:util');
const { directoryIdentity, checkDirectory, readChecked } = require('./portable-storage.cjs');
const { resolvePortableLayout } = require('./portable-layout.cjs');
const { pythonEnvironment } = require('./python-environment.cjs');

const SCHEMA = 'es-portable-update/v1';
const MANIFEST = 'runtime/provenance/update-manifest.json';
const SIGNATURE = 'runtime/provenance/update-manifest.sig';
const MANIFEST_LIMIT = 32 * 1024 * 1024; // Bounds metadata, not ZIP payloads.
const RELEASE_API = 'https://api.github.com/repos/Ahey1/Ester-Studio/releases/latest';
const RELEASE_DOWNLOAD = 'https://github.com/Ahey1/Ester-Studio/releases/download/';
const DOWNLOAD_HOSTS = new Set(['github.com', 'release-assets.githubusercontent.com',
  'objects.githubusercontent.com', 'github-releases.githubusercontent.com']);
const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const REVISION = /^(?:|r\d+)$/;
const SHA256 = /^[a-f\d]{64}$/;
const DECODER = new TextDecoder('utf-8', { fatal: true });
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const problem = (code, message) => Object.assign(new Error(message), { code });
const invalid = () => problem('UPDATE_PACKAGE_INVALID', '更新包文件清单无效。');

function compareVersions(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !VERSION.test(left) || !VERSION.test(right)) throw invalid();
  const a = left.split('.');
  const b = right.split('.');
  for (let i = 0; i < 3; i++) {
    if (a[i].length !== b[i].length) return Math.sign(a[i].length - b[i].length);
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

function windowsMember(member) {
  if (typeof member !== 'string' || member.normalize('NFC') !== member) throw invalid();
  const parts = member.split('/');
  for (const part of parts) {
    if (!part || /[\u0000-\u001f\u007f<>:"\\|?*]/.test(part) || /[. ]$/.test(part)
        || /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])$/i.test(part.split('.')[0].trimEnd())) {
      throw invalid();
    }
  }
  return parts;
}

function validateManifest(manifest) {
  if (manifest?.schema !== SCHEMA || typeof manifest.version !== 'string' || !VERSION.test(manifest.version)
      || typeof manifest.revision !== 'string' || !REVISION.test(manifest.revision)
      || !['official', 'internal'].includes(manifest.channel) || manifest.platform !== 'win32-x64'
      || !Array.isArray(manifest.files) || !manifest.files.length) throw invalid();
  const members = new Map([[MANIFEST, 'file'], [SIGNATURE, 'file']]);
  const spellings = new Map();
  let totalBytes = 0;
  for (const row of manifest.files) {
    const parts = windowsMember(row?.path);
    const relative = parts.join('/');
    const normalized = relative.toLowerCase();
    const harness = normalized === 'harness/readme.md' || normalized === 'harness/exports/.keep'
      || normalized === 'harness/work/.keep' || normalized === 'harness/skills/ester-studio-skill.zip'
      || normalized.startsWith('harness/skills/ester-studio/');
    if (!(normalized === 'ester-studio.exe' || normalized === 'license.txt' || normalized === 'readme.txt'
        || normalized.startsWith('licenses/') || normalized.startsWith('runtime/') || harness)
        || /^(?:runtime\/(?:state|components)|runtime\/resources\/net)(?:\/|$)/.test(normalized)
        || members.has(normalized) || !Number.isSafeInteger(row.bytes) || row.bytes < 0
        || typeof row.sha256 !== 'string' || !SHA256.test(row.sha256)) throw invalid();
    members.set(normalized, 'file');
    totalBytes += row.bytes;
    if (!Number.isSafeInteger(totalBytes)) throw invalid();
    for (let i = 1; i <= parts.length; i++) {
      const original = parts.slice(0, i).join('/');
      const lower = original.toLowerCase();
      if (spellings.has(lower) && spellings.get(lower) !== original) throw invalid();
      spellings.set(lower, original);
    }
  }
  for (const name of members.keys()) {
    const parts = name.split('/');
    for (let i = 1; i < parts.length; i++) {
      if (members.has(parts.slice(0, i).join('/'))) throw invalid();
    }
  }
  const exact = new Set(manifest.files.map(row => row.path));
  for (const required of ['Ester-Studio.exe', 'LICENSE.txt', 'runtime/Ester-Studio-host.exe', 'runtime/portable-layout.json']) {
    if (!exact.has(required)) throw invalid();
  }
  if (spellings.get('runtime/provenance') && spellings.get('runtime/provenance') !== 'runtime/provenance') throw invalid();
  return manifest;
}

function updatePublicKeys(trust) {
  try {
    const { publicKeyPem, publicKeys } = trust ?? {};
    if ((publicKeyPem !== undefined && typeof publicKeyPem !== 'string')
      || (publicKeys !== undefined && (!Array.isArray(publicKeys) || !publicKeys.length))) throw invalid();
    const values = [...(publicKeyPem === undefined ? [] : [publicKeyPem]), ...(publicKeys ?? [])];
    if (!values.length) throw invalid();
    const keys = new Map();
    for (const pem of values) {
      if (typeof pem !== 'string') throw invalid();
      const key = createPublicKey(pem);
      if (key.asymmetricKeyType !== 'ed25519') throw invalid();
      keys.set(key.export({ type: 'spki', format: 'der' }).toString('hex'), key);
    }
    return keys;
  } catch {
    throw problem('UPDATE_TRUST_NOT_CONFIGURED', '此安装缺少更新签名公钥。');
  }
}

function pinUpdateTrust(trust) {
  const { channel, publicKeyPem, publicKeys } = trust ?? {};
  return Object.freeze({ channel, publicKeyPem, publicKeys: Array.isArray(publicKeys) ? Object.freeze([...publicKeys]) : publicKeys });
}

function legacyKeys(trust) {
  if (!['official', 'internal'].includes(trust?.channel)) {
    throw problem('UPDATE_TRUST_NOT_CONFIGURED', '此安装缺少更新签名公钥。');
  }
  return updatePublicKeys(trust);
}

function checkedMetadata(manifestBytes, signatureBytes, trust) {
  const keys = legacyKeys(trust);
  const signature = signatureBytes.toString('latin1');
  const signed = Buffer.from(signature, 'base64');
  if (manifestBytes.length > MANIFEST_LIMIT || !/^[A-Za-z0-9+/]{86}==$/.test(signature)
      || signatureBytes.length !== 88 || ![...keys.values()].some(key => verify(null, manifestBytes, key, signed))) {
    throw problem('UPDATE_SIGNATURE_INVALID', '更新包签名验证失败。');
  }
  let parsed;
  try { parsed = JSON.parse(DECODER.decode(manifestBytes)); } catch { throw invalid(); }
  const manifest = validateManifest(parsed);
  if (manifest.channel !== trust.channel) throw problem('UPDATE_CHANNEL_MISMATCH', '更新包不属于本安装的发行渠道。');
  return {
    version: manifest.version,
    revision: manifest.revision,
    channel: manifest.channel,
    manifestSha256: digest(manifestBytes),
    files: [
      ...manifest.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
      { path: MANIFEST, bytes: manifestBytes.length, sha256: digest(manifestBytes) },
      { path: SIGNATURE, bytes: signatureBytes.length, sha256: digest(signatureBytes) },
    ],
  };
}

async function readInstalledManifest({ installRoot, trust }) {
  const rootIdentity = await directoryIdentity(installRoot);
  const [manifest, signature] = await Promise.all([
    readChecked(path.join(installRoot, MANIFEST), MANIFEST_LIMIT),
    readChecked(path.join(installRoot, SIGNATURE), 88),
  ]);
  await checkDirectory(installRoot, rootIdentity);
  return { ...checkedMetadata(manifest.bytes, signature.bytes, trust), stageRoot: installRoot };
}

function runArchive(python, args, signal, input) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-IB', '-X', 'utf8', path.join(__dirname, 'update-package-archive.py'), ...args],
      { shell: false, windowsHide: true, signal, env: pythonEnvironment(python),
        cwd: path.dirname(python), stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    let error;
    let stderr = '';
    let length = 0;
    const output = [];
    child.on('error', cause => { error = cause; });
    child.stdout.on('data', bytes => {
      length += bytes.length;
      if (length <= MANIFEST_LIMIT * 2) output.push(bytes);
      else if (!error) {
        error = invalid();
        child.kill();
      }
    });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4096); });
    child.once('close', code => {
      if (error) reject(error);
      else if (code !== 0) reject(problem('UPDATE_ZIP_INVALID', stderr.trim() || '无法读取或校验更新 ZIP。'));
      else {
        try { resolve(JSON.parse(DECODER.decode(Buffer.concat(output)))); } catch { reject(invalid()); }
      }
    });
    if (input) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

async function discardFiles(base, token, relatives) {
  const directories = new Set();
  for (const relative of relatives) {
    const file = path.join(base, relative);
    for (let dir = path.dirname(file); dir !== base; dir = path.dirname(dir)) directories.add(dir);
    try {
      await directoryIdentity(path.dirname(file), fs);
      await checkDirectory(base, token, fs);
      const stat = await fs.lstat(file);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1) await fs.unlink(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  for (const dir of [...directories, base].sort((a, b) => b.length - a.length)) {
    try {
      await directoryIdentity(dir, fs);
      await checkDirectory(base, token, fs);
      await fs.rmdir(dir);
    } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error;
    }
  }
}

async function assetResponse(fetchImpl, reference, signal) {
  let url = new URL(reference);
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (!DOWNLOAD_HOSTS.has(url.host) || url.protocol !== 'https:'
        || url.username || url.password) throw problem('UPDATE_RELEASE_INVALID', '更新下载地址不属于已配置的发行源。');
    const response = await fetchImpl(url.href, { redirect: 'manual', signal, headers: { Accept: 'application/octet-stream' } });
    if (![301, 302, 303, 307, 308].includes(response.status)) {
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw problem('UPDATE_DOWNLOAD_FAILED', `更新下载失败（HTTP ${response.status}）。`);
      }
      return response;
    }
    const next = response.headers.get('location');
    await response.body?.cancel();
    if (!next) break;
    url = new URL(next, url);
  }
  throw problem('UPDATE_DOWNLOAD_FAILED', '更新下载重定向无效。');
}

async function downloadAsset(fetchImpl, release, target, { signal, onProgress }) {
  const response = await assetResponse(fetchImpl, release.url, signal);
  const reader = response.body.getReader();
  let file;
  try {
    file = await fs.open(target, 'wx');
    const hash = createHash('sha256');
    let receivedBytes = 0;
    let lastReported = -Infinity;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      signal?.throwIfAborted();
      receivedBytes += value.byteLength;
      if (receivedBytes > release.bytes) throw invalid();
      hash.update(value);
      await file.writeFile(value);
      if (onProgress && (receivedBytes === release.bytes || performance.now() - lastReported >= 250)) {
        lastReported = performance.now();
        onProgress({ phase: 'download', receivedBytes, totalBytes: release.bytes });
      }
    }
    if (receivedBytes !== release.bytes || hash.digest('hex') !== release.sha256) {
      throw problem('UPDATE_DOWNLOAD_MISMATCH', '下载文件与官方发布的大小或摘要不匹配。');
    }
    await file.sync();
  } finally {
    await reader.cancel().catch(() => {});
    await file?.close();
  }
}

function createUpdatePackages({ version, trust, python, scratchRoot,
  fetchImpl = require('./component-download.cjs').componentFetch, fetchRelease = fetchImpl }) {
  if (typeof version !== 'string' || !VERSION.test(version) || !path.isAbsolute(python) || !path.isAbsolute(scratchRoot)) throw invalid();
  const pinnedTrust = pinUpdateTrust(trust);
  const scratch = path.resolve(scratchRoot);
  const offers = new WeakSet();
  const prepared = new WeakMap();

  async function check({ signal } = {}) {
    legacyKeys(pinnedTrust);
    // Limit only the metadata request so an unreachable API releases the ZIP chooser.
    const deadline = AbortSignal.timeout(12000);
    let release;
    try {
      const response = await fetchRelease(RELEASE_API, {
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        redirect: 'error', credentials: 'omit', cache: 'no-store',
        headers: { Accept: 'application/vnd.github+json' },
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw problem('UPDATE_CHECK_FAILED', `GitHub 更新检查失败（HTTP ${response.status}）。`);
      }
      release = await response.json();
    } catch (error) {
      signal?.throwIfAborted();
      if (error.code === 'UPDATE_CHECK_FAILED') throw error;
      if (deadline.aborted) throw problem('UPDATE_CHECK_FAILED', 'GitHub 更新检查超时，可重试或选择本地 ZIP。');
      if (error instanceof SyntaxError) throw problem('UPDATE_RELEASE_INVALID', '未能读取 GitHub 的发行信息，请重新检查。');
      throw problem('UPDATE_CHECK_FAILED', `无法连接 GitHub 检查更新（${error.message}）。`);
    }
    const targetVersion = typeof release?.tag_name === 'string' ? release.tag_name.replace(/^v/, '') : '';
    if (!VERSION.test(targetVersion) || release.draft || release.prerelease) {
      throw problem('UPDATE_RELEASE_INVALID', 'GitHub 返回的正式发行版本无效。');
    }
    if (compareVersions(targetVersion, version) <= 0) return null;
    const assetName = `Ester-Studio-v${targetVersion}-Windows-x64.zip`;
    const assets = Array.isArray(release.assets) ? release.assets.filter(asset => asset?.name === assetName) : [];
    const [asset] = assets;
    const url = asset?.browser_download_url;
    const expectedUrl = `${RELEASE_DOWNLOAD}v${targetVersion}/${assetName}`;
    if (assets.length !== 1 || url !== expectedUrl || asset.state !== 'uploaded' || !Number.isSafeInteger(asset.size)
        || asset.size <= 0 || typeof asset.digest !== 'string' || !/^sha256:[a-f\d]{64}$/.test(asset.digest)) {
      throw problem('UPDATE_RELEASE_INVALID', '新版缺少可校验的 Windows x64 便携 ZIP。');
    }
    const offer = Object.freeze({ version: targetVersion, notes: typeof release.body === 'string' ? release.body : '',
      bytes: asset.size, sha256: asset.digest.slice(7), url });
    offers.add(offer);
    return offer;
  }

  async function prepare(source, request = {}) {
    legacyKeys(pinnedTrust);
    const { signal, onProgress } = request;
    signal?.throwIfAborted();
    const rootToken = await directoryIdentity(scratch);
    const base = await fs.mkdtemp(path.join(scratch, 'ester-update-'));
    const token = await directoryIdentity(base);
    await checkDirectory(scratch, rootToken);
    const online = typeof source !== 'string';
    const zipPath = online ? path.join(base, 'release.zip') : source;
    const paths = online ? ['release.zip'] : [];
    let signed;
    try {
      if (online) await downloadAsset(fetchImpl, source, zipPath, request);
      const metadata = await runArchive(python, ['read', zipPath], signal);
      signed = checkedMetadata(Buffer.from(metadata.manifest, 'base64'), Buffer.from(metadata.signature, 'base64'), pinnedTrust);
      if (compareVersions(signed.version, version) <= 0) throw problem('UPDATE_VERSION_NOT_NEWER', '请选择比当前版本更新的便携 ZIP。');
      if (online && signed.version !== source.version) throw problem('UPDATE_RELEASE_INVALID', '更新包版本与官方发布条目不一致。');
      const stageRoot = path.join(base, 'stage');
      await checkDirectory(base, token);
      await fs.mkdir(stageRoot);
      paths.push(...signed.files.map(row => `stage/${row.path}`));
      onProgress?.({ phase: 'verifying', receivedBytes: online ? source.bytes : 0, totalBytes: online ? source.bytes : undefined });
      await runArchive(python, ['extract', zipPath, stageRoot], signal, JSON.stringify({
        zipRoot: metadata.root, files: signed.files,
      }));
      await checkDirectory(base, token);
      resolvePortableLayout({ executable: path.join(stageRoot, 'runtime', 'Ester-Studio-host.exe'), version: signed.version });
      if (online) await fs.unlink(zipPath);
      const result = { ...signed, stageRoot };
      prepared.set(result, { base, token, paths });
      return result;
    } catch (error) {
      try { await discardFiles(base, token, paths); } catch { error.temporaryCleanupFailed = true; }
      throw error;
    }
  }

  return Object.freeze({
    check,
    prepareOnline(release, options) {
      if (!offers.has(release)) throw problem('UPDATE_RELEASE_INVALID', '请重新检查更新并选择官方发行版。');
      return prepare(release, options);
    },
    prepareOffline(zipPath, options) {
      if (typeof zipPath !== 'string' || !path.isAbsolute(zipPath)) throw invalid();
      return prepare(zipPath, options);
    },
    async discardPrepared(result) {
      const item = prepared.get(result);
      if (!item) return;
      await discardFiles(item.base, item.token, item.paths);
      prepared.delete(result);
    },
  });
}

module.exports = { createUpdatePackages, readInstalledManifest, checkedMetadata, validateManifest, compareVersions, windowsMember,
  updateDisk: disk, updateFileSystem: fs, updatePublicKeys, pinUpdateTrust, runArchive, discardFiles, assetResponse,
  MANIFEST_LIMIT, SCHEMA, MANIFEST, SIGNATURE, RELEASE_API };
