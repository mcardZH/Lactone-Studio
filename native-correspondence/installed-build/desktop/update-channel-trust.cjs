'use strict';

const path = require('node:path');
const { createHash } = require('node:crypto');
const { updatePublicKeys, updateDisk: disk } = require('./update-package.cjs');
const { ENVELOPE_LIMIT, verifyLayeredManifest } = require('./update-layered-package.cjs');

const TRUST_FILES = { beta: 'update-beta-trust.json', stable: 'update-package-trust.json' };
const BETA_BOOTSTRAP_SPKI = Object.freeze([
  '8ce5e0533d80cf6008f7f72ceba3a8d7b3c56c7cb8cc4b23c3bc59ad70407b57',
  '51c23506eb94093d421eb7fd5bad863c10330032e04e023ef83e1fb6b468e41b',
]);
const json = bytes => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size
  && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

function readRootProof(installRoot, name, limit) {
  const file = path.join(installRoot, name);
  const selected = disk.lstatSync(file);
  if (!selected.isFile() || selected.nlink !== 1 || selected.size > limit
    || path.relative(file, disk.realpathSync.native(file))) throw Error('原安装的更新验签凭据无法核对。');
  const fd = disk.openSync(file, 'r');
  try {
    if (!sameFile(selected, disk.fstatSync(fd))) throw Error('原安装的更新验签凭据已变化。');
    const bytes = disk.readFileSync(fd);
    if (!sameFile(selected, disk.lstatSync(file)) || bytes.length !== selected.size) throw Error('原安装的更新验签凭据已变化。');
    return bytes;
  } finally { disk.closeSync(fd); }
}

function checkedRing(channel, trust) {
  if (trust?.channel !== (channel === 'beta' ? 'beta' : 'official')) throw Error('更新签名公钥与发行通道不匹配。');
  updatePublicKeys(trust);
  return trust;
}

function readRing(channel, root) {
  return checkedRing(channel, json(disk.readFileSync(path.join(root, TRUST_FILES[channel]))));
}

function optional(operation) {
  try { return operation(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return undefined;
}

function ensureDisjoint(beta, stable) {
  if (!beta || !stable) return;
  const official = updatePublicKeys(stable);
  if ([...updatePublicKeys(beta).keys()].some(key => official.has(key))) {
    throw Error('Beta 与正式通道必须使用不同的更新签名公钥。');
  }
}

function loadWaveTrust(channel, root = __dirname) {
  if (!Object.hasOwn(TRUST_FILES, channel)) throw Error('未知的更新通道。');
  const ring = readRing(channel, root);
  const counterpart = optional(() => readRing(channel === 'beta' ? 'stable' : 'beta', root));
  ensureDisjoint(ring, counterpart);
  return ring;
}

/** A Dev installation can keep its original ring when the running official
 * slot has no Beta key file. The bootstrap cannot authorize its own keys. */
function readRetainedBetaTrust(installRoot, betaFingerprints = BETA_BOOTSTRAP_SPKI) {
  const trust = readRootProof(installRoot, '.es-wave-uninstall-trust.json', 64 * 1024);
  const ring = checkedRing('beta', json(trust));
  const pinned = new Set(betaFingerprints);
  if ([...updatePublicKeys(ring).keys()].some(key => !pinned.has(digest(Buffer.from(key, 'hex'))))) {
    throw Error('原安装的 Beta 验签公钥不属于已批准的信任环。');
  }
  const bootstrap = readRootProof(installRoot, '.es-wave-bootstrap.json', ENVELOPE_LIMIT);
  const signed = verifyLayeredManifest(bootstrap, ring, 'beta');
  const member = signed.layers?.flatMap(layer => layer.files)
    .find(file => file.path === 'runtime/resources/app/desktop/' + TRUST_FILES.beta);
  if (!member || member.bytes !== trust.length || member.sha256 !== digest(trust)) {
    throw Error('原安装的 Beta 验签公钥与签名安装清单不一致。');
  }
  return ring;
}

function loadInstallationWaveTrust({ installRoot, channel, root = __dirname, betaFingerprints }) {
  if (channel === 'stable') return { channel, rings: { stable: readRing('stable', root) } };
  if (channel !== 'beta') throw Error('未知的更新通道。');
  const beta = optional(() => readRing('beta', root)) ?? readRetainedBetaTrust(installRoot, betaFingerprints);
  const stable = optional(() => readRing('stable', root));
  ensureDisjoint(beta, stable);
  return { channel, rings: { beta, stable } };
}

module.exports = { loadWaveTrust, loadInstallationWaveTrust, readRetainedBetaTrust, BETA_BOOTSTRAP_SPKI };
