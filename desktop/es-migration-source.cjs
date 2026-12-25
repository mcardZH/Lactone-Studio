'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { checkedDirectory } = require('./portable-profile.cjs');
const { resolvePortableLayout } = require('./portable-layout.cjs');
const { readInstalledSettings, resolveInstalledLayout, resolveInstalledSlotsRoot } = require('./installed-layout.cjs');
const { checkedMetadata, updatePublicKeys, MANIFEST, SIGNATURE, MANIFEST_LIMIT } = require('./update-package.cjs');
const { loadWaveTrust } = require('./update-channel-trust.cjs');
const { compareLayeredVersions, parseLayeredSlotName, slotName, verifyLayeredManifest,
  verifyLayeredManifestForInstall, ENVELOPE_LIMIT, MANIFEST_FILE } = require('./update-layered-package.cjs');

const minimum = '2.2.1';
const firstInstalledVersion = '2.2.2-dev1';
const launcher = 'Ester-Studio.exe';
const host = 'runtime/Ester-Studio-host.exe';
const layoutMarker = 'runtime/portable-layout.json';
const appMetadata = 'runtime/resources/app/package.json';
const bootstrap = '.es-wave-bootstrap.json';
const config = 'installed-layout.ini';
const pointer = 'active-slot.txt';
const official221 = Object.freeze({ channel: 'official',
  publicKeyPem: '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEABSnYjREfPJziedxUP8+9iaBEBkeVlLYGb4Nx+1GYs1w=\n-----END PUBLIC KEY-----\n' });

// This public ring is for read-only migration. The Stable updater keeps its
// separate, Stable-only authority and never loads this module's fallback.
const betaMigrationTrust = Object.freeze({ channel: 'beta', publicKeys: Object.freeze([
  '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAZJmWogx5HdMXlvty1gnATeyotu23gSMOZiNksfmNXFQ=\n-----END PUBLIC KEY-----\n',
  '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEANu6Y7uOCiHpJ6E/ydTyqkzLTDa+HQrgxxWcN3o/wBqg=\n-----END PUBLIC KEY-----\n',
]) });
const messages = {
  'not-es-dir': '请选择可读取的 Ester Studio 完整程序目录。程序和数据目录不能经过链接。',
  'same-as-target': '来源程序或数据目录与当前安装或数据目录重叠，请选择独立的来源。',
  'manifest-missing': '无法验证此目录的发行签名和程序身份。仍可直接打开已有 .es 项目。',
  'version-unsupported': '支持已签名的 2.2.1 便携版和 2.2.2 起的安装版。仍可直接打开已有 .es 项目。',
  'version-newer': '来源版本高于当前版本。请使用相同或更新的 Ester Studio 导入。',
  'channel-unsupported': '来源安装和签名通道无法匹配受信的发行公钥。',
};
const pathError = Object.assign(new Error('Unsafe migration path'), { reason: 'not-es-dir' });
const signatureError = () => Object.assign(new Error('Migration program identity differs'), { reason: 'manifest-missing' });

function reject(sourceDir, rejectReason, detection) {
  return { valid: false, sourceDir, sameDrive: false, totalBytes: 0, items: [],
    rejectReason: rejectReason === 'channel-unsupported' ? 'manifest-missing' : rejectReason,
    message: messages[rejectReason], ...detection };
}

function present(file) {
  try { return fs.lstatSync(file, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}

function absolute(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\u0000-\u001f]/.test(value)
    || process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(value) || value.slice(2).includes(':'))) throw pathError;
  const resolved = path.resolve(value);
  if (resolved === path.parse(resolved).root) throw pathError;
  return resolved;
}

function directory(value, { missing = false } = {}) {
  let current = value;
  while (!present(current)) {
    if (!missing || path.dirname(current) === current) throw pathError;
    current = path.dirname(current);
  }
  try {
    const identity = checkedDirectory(fs, current);
    if (path.relative(fs.realpathSync.native(current), current)) throw pathError;
    return { identity, device: fs.statSync(current, { bigint: true }).dev };
  } catch { throw pathError; }
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

function overlaps(first, second) {
  return inside(first, second) || inside(second, first);
}

function checkedRead(file, { limit, member, exclusive = true }) {
  const parent = path.dirname(file);
  const parentToken = directory(parent).identity;
  const initial = present(file);
  if (!initial?.isFile() || initial.isSymbolicLink() || exclusive && initial.nlink !== 1n
      || path.relative(fs.realpathSync.native(file), file)
      || (limit !== undefined && initial.size > BigInt(limit))
      || (member && initial.size !== BigInt(member.bytes))) throw signatureError();
  const fd = fs.openSync(file, 'r');
  const same = info => info && ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(field => info[field] === initial[field]);
  try {
    if (!same(fs.fstatSync(fd, { bigint: true }))) throw signatureError();
    let bytes;
    if (member && limit === undefined) {
      const sha = createHash('sha256'), buffer = Buffer.allocUnsafe(1024 * 1024);
      let remaining = member.bytes;
      while (remaining > 0) {
        const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, remaining), null);
        if (count === 0) throw signatureError();
        sha.update(buffer.subarray(0, count));
        remaining -= count;
      }
      if (sha.digest('hex') !== member.sha256) throw signatureError();
    } else {
      bytes = fs.readFileSync(fd);
      if (BigInt(bytes.length) !== initial.size) throw signatureError();
      if (member && createHash('sha256').update(bytes).digest('hex') !== member.sha256) throw signatureError();
    }
    if (!same(fs.fstatSync(fd, { bigint: true })) || !same(present(file))
        || directory(parent).identity !== parentToken) throw signatureError();
    return bytes;
  } finally { fs.closeSync(fd); }
}

function expected(files, name) {
  const member = files.find(file => file.path === name);
  if (!member) throw signatureError();
  return member;
}

function verifyMembers(programRoot, files, members) {
  for (const name of members) checkedRead(path.join(programRoot, name), { member: expected(files, name), exclusive: false });
}

function optionalOwnRing(channel) {
  try { return loadWaveTrust(channel); } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function migrationAuthority() {
  return { rings: { stable: optionalOwnRing('stable') ?? official221, beta: optionalOwnRing('beta') ?? betaMigrationTrust } };
}

function admitRange(version, current, kind) {
  const first = kind === 'installed-root' ? firstInstalledVersion : minimum;
  if (compareLayeredVersions(version, first) < 0) throw Object.assign(new Error('Older migration source'), { reason: 'version-unsupported' });
  if (compareLayeredVersions(version, current) > 0) throw Object.assign(new Error('Newer migration source'), { reason: 'version-newer' });
}

// This recognizes an older packaging shape only to describe a rejection.
// Unsigned metadata cannot opt into import or supply a trust anchor.
function unsignedOlderPortableVersion(sourceDir) {
  try {
    if (present(path.join(sourceDir, SIGNATURE))) return undefined;
    const metadata = JSON.parse(checkedRead(path.join(sourceDir, appMetadata), { limit: 256 * 1024 }).toString('utf8'));
    if (metadata.name !== 'sciyue-input-studio' || compareLayeredVersions(metadata.version, minimum) >= 0) return undefined;
    const executable = path.join(sourceDir, host);
    const layout = resolvePortableLayout({ executable, version: metadata.version });
    if (layout.layoutVersion !== 2) return undefined;
    const entries = [path.join(sourceDir, launcher), executable];
    if (entries.some(file => !present(file)?.isFile() || path.relative(fs.realpathSync.native(file), file))) return undefined;
    return metadata.version;
  } catch { return undefined; }
}

function portableSource(sourceDir, legacyTaskRoot) {
  const manifest = checkedMetadata(checkedRead(path.join(sourceDir, MANIFEST), { limit: MANIFEST_LIMIT }),
    checkedRead(path.join(sourceDir, SIGNATURE), { limit: 88 }), official221);
  const version = manifest.version;
  const detection = { detectedVersion: version, detectedChannel: 'official', sourceKind: 'portable-v221' };
  return { detection, manifest, legacyTaskRoot };
}

function installedSource(sourceDir, authority) {
  const layoutFile = path.join(sourceDir, config), controlFile = path.join(sourceDir, pointer);
  const initialConfig = checkedRead(layoutFile, { limit: 64 * 1024 });
  const active = checkedRead(controlFile, { limit: 128 });
  const parsed = /^([^\r\n]+)\r?\n$/.exec(active.toString('latin1'));
  const tag = parsed?.[1];
  const slot = parseLayeredSlotName(tag);
  if (!slot) throw signatureError();
  const settings = readInstalledSettings(sourceDir);
  const channel = settings?.channel;
  const rings = authority?.rings;
  if (!rings?.[channel]) throw Object.assign(new Error('Missing migration channel ring'), { reason: 'channel-unsupported' });
  if (rings.stable && rings.beta) {
    const stableKeys = updatePublicKeys(rings.stable);
    if ([...updatePublicKeys(rings.beta).keys()].some(key => stableKeys.has(key))) {
      throw Object.assign(new Error('Migration channels share a public key'), { reason: 'channel-unsupported' });
    }
  }
  const rootProof = verifyLayeredManifest(checkedRead(path.join(sourceDir, bootstrap), { limit: ENVELOPE_LIMIT }), rings[channel], channel);
  if (rootProof.requiresInstaller || !rootProof.bootstrapSha256) throw signatureError();
  const slotsRoot = resolveInstalledSlotsRoot(sourceDir);
  if (!slotsRoot) throw signatureError();
  const programRoot = path.join(slotsRoot, tag);
  directory(programRoot);
  const manifest = verifyLayeredManifestForInstall(checkedRead(path.join(programRoot, MANIFEST_FILE), { limit: ENVELOPE_LIMIT }),
    { channel, rings });
  if (manifest.requiresInstaller || slotName(manifest) !== tag
    || slotName(rootProof) === tag && rootProof.manifestSha256 !== manifest.manifestSha256) throw signatureError();
  const detection = { detectedVersion: slot.version, detectedChannel: channel, sourceKind: 'installed-root',
    programChannel: manifest.channel };
  return { detection, manifest, rootProof, programRoot, slot, settings,
    checkControl() {
      if (!checkedRead(controlFile, { limit: 128 }).equals(active)
          || !checkedRead(layoutFile, { limit: 64 * 1024 }).equals(initialConfig)) throw signatureError();
    } };
}

function finishPortable(sourceDir, { detection, manifest, legacyTaskRoot }) {
  if (detection.detectedVersion !== minimum || manifest.revision !== '') throw signatureError();
  const layout = resolvePortableLayout({ executable: path.join(sourceDir, host), version: minimum });
  if (layout.layoutVersion !== 2) throw signatureError();
  verifyMembers(sourceDir, manifest.files, [launcher, host, layoutMarker, 'LICENSE.txt']);
  const sharedDataRoot = layout.stateRoot, data = path.join(sharedDataRoot, 'data');
  const oldProfile = path.join(data, 'profiles', 'v' + minimum);
  return { programRoot: sourceDir, sharedDataRoot, data, oldProfile,
    oldCache: path.join(sharedDataRoot, 'cache', 'v' + minimum),
    licenseRoot: data, taskRoot: legacyTaskRoot ? absolute(legacyTaskRoot) : undefined,
    netRoot: path.join(data, 'net-runtime'), weightRoot: path.join(oldProfile, 'net-models'),
    licenseSha256: expected(manifest.files, 'LICENSE.txt').sha256 };
}

function finishInstalled(sourceDir, bound) {
  const { programRoot, slot, manifest, rootProof, settings } = bound;
  checkedRead(path.join(sourceDir, launcher), { limit: 16 * 1024 * 1024, member: {
    bytes: Number(fs.lstatSync(path.join(sourceDir, launcher), { bigint: true }).size),
    sha256: rootProof.bootstrapSha256,
  } });
  const files = manifest.layers.flatMap(layer => layer.files);
  verifyMembers(programRoot, files, [host, layoutMarker, 'LICENSE.txt']);
  const metadata = JSON.parse(checkedRead(path.join(programRoot, appMetadata), {
    limit: 256 * 1024, member: expected(files, appMetadata), exclusive: false,
  }).toString('utf8'));
  if (metadata.version !== slot.version || (metadata.sciyueBuildRevision ?? '') !== slot.revision) throw signatureError();
  const layout = resolveInstalledLayout({ executable: path.join(programRoot, host), ...slot });
  if (layout?.installRoot !== sourceDir || layout.channel !== settings.channel) throw signatureError();
  const { sharedDataRoot, stateRoot: channelStateRoot } = layout;
  const data = path.join(sharedDataRoot, 'data'), licenseRoot = path.join(channelStateRoot, 'data');
  return { programRoot, sharedDataRoot, channelStateRoot, data, licenseRoot,
    oldProfile: path.join(licenseRoot, 'profile'), oldCache: path.join(channelStateRoot, 'cache', 'chromium'),
    taskRoot: path.join(licenseRoot, 'task-system'), netRoot: path.join(data, 'net-runtime'),
    weightRoot: path.join(data, 'net-models'), mcpClientsRoot: path.join(sourceDir, 'mcp', 'v1', 'clients'),
    licenseSha256: expected(files, 'LICENSE.txt').sha256 };
}

/** Resolves data paths before reading any user data. Source code is never executed. */
function resolveMigrationSource(value, { profile, legacyTaskRoot, authority } = {}) {
  let sourceDir = '', detection;
  try {
    sourceDir = absolute(value);
    const targetProgram = absolute(profile?.layout?.installRoot);
    const targetShared = absolute(profile?.layout?.sharedDataRoot);
    const targetData = absolute(profile?.paths?.data ?? targetShared);
    const targetRoots = [targetProgram, targetShared, targetData];
    const targetDevice = directory(targetData, { missing: true }).device;
    for (const root of targetRoots) directory(root, { missing: true });
    if (targetRoots.some(root => overlaps(root, sourceDir))) return reject(sourceDir, 'same-as-target');
    const sourceIdentity = directory(sourceDir).identity;
    const installed = [config, pointer, bootstrap].some(name => present(path.join(sourceDir, name)));
    if (!installed && !present(path.join(sourceDir, SIGNATURE))) {
      const historicalVersion = unsignedOlderPortableVersion(sourceDir);
      return historicalVersion ? reject(sourceDir, 'version-unsupported', { detectedVersion: historicalVersion })
        : reject(sourceDir, 'manifest-missing');
    }
    const bound = installed ? installedSource(sourceDir, authority ?? migrationAuthority()) : portableSource(sourceDir, legacyTaskRoot);
    detection = bound.detection;
    admitRange(detection.detectedVersion, profile.version, detection.sourceKind);
    const dataPaths = installed ? finishInstalled(sourceDir, bound) : finishPortable(sourceDir, bound);
    const relevantSourceRoots = [dataPaths.sharedDataRoot, dataPaths.taskRoot].filter(Boolean);
    if (relevantSourceRoots.some(source => targetRoots.some(target => overlaps(source, target)))) {
      return reject(sourceDir, 'same-as-target', detection);
    }
    const sourceData = directory(dataPaths.data, { missing: true });
    for (const name of ['sharedDataRoot', 'channelStateRoot', 'licenseRoot', 'oldProfile', 'oldCache',
      'taskRoot', 'netRoot', 'weightRoot', 'mcpClientsRoot']) {
      if (dataPaths[name]) directory(dataPaths[name], { missing: true });
    }
    bound.checkControl?.();
    if (directory(sourceDir).identity !== sourceIdentity) throw pathError;
    return { valid: true, sourceDir, ...detection, sourceVersion: detection.detectedVersion,
      ...dataPaths, manifestSha256: bound.manifest.manifestSha256, sameDrive: sourceData.device === targetDevice };
  } catch (error) {
    const reason = error.reason ?? (error.code === 'UPDATE_CHANNEL_MISMATCH' || error.code === 'UPDATE_TRUST_NOT_CONFIGURED'
      ? 'channel-unsupported' : 'manifest-missing');
    return reject(sourceDir, reason, detection);
  }
}

function runMigrationSourceCheck(argv, authority, output) {
  const flags = ['--check-migration-source', '--target-root', '--target-data', '--current-version'];
  const values = new Map();
  for (let index = 0; Array.isArray(argv) && index < argv.length; index += 2) {
    const field = argv[index], value = argv[index + 1];
    if (!flags.includes(field) || values.has(field) || typeof value !== 'string') break;
    values.set(field, value);
  }
  const result = values.size === flags.length && argv.length === flags.length * 2 && authority?.rings
    ? resolveMigrationSource(values.get(flags[0]), { authority, profile: { version: values.get(flags[3]),
      layout: { installRoot: values.get(flags[1]), sharedDataRoot: values.get(flags[2]) } } })
    : reject('', 'not-es-dir');
  const { valid, detectedVersion, detectedChannel, sourceKind, rejectReason, message } = result;
  output(JSON.stringify({ valid, detectedVersion, detectedChannel, sourceKind, rejectReason, message }) + '\n');
  return valid ? 0 : 2;
}

module.exports = { resolveMigrationSource, runMigrationSourceCheck };
