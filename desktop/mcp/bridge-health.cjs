'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { directoryIdentity, readChecked, identity } = require('../portable-storage.cjs');
const { loadInstallationWaveTrust } = require('../update-channel-trust.cjs');
const { ENVELOPE_LIMIT, verifyLayeredManifest } = require('../update-layered-package.cjs');
const { sameExecutable } = require('./identity.cjs');
const { stableBridgePath, usesLegacySlots, legacyBridgeConnection, isMcpBridgeHealthy } = require('./installed-connection.cjs');

const BOOTSTRAP = '.es-wave-bootstrap.json';
const SHA256 = /^[a-f0-9]{64}$/;
// Byte identity of the prior installed r7 bridge, recorded by its Setup
// receipt. Its bootstrap predates the signed bridge digest.
const LEGACY_R7_BRIDGE = '0dd81080b3a363406bd78bcdf15494aecffa609dbc64e6cdef1eb146cfd7e708';

async function fileIdentity(file) {
  const stat = await fs.promises.lstat(file, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('MCP bridge file is not ordinary');
  return { stamp: `${identity(stat)}:${stat.mtimeNs}:${stat.ctimeNs}`, cacheable: stat.ino !== 0n };
}

async function addonIdentity(bridge) {
  const directory = path.join(path.dirname(bridge), 'native');
  try {
    const parent = await directoryIdentity(directory);
    const addons = (await fs.promises.readdir(directory)).filter(name => /^es-mcp-dpapi-[a-f0-9]{64}\.node$/.test(name)).sort();
    const members = await Promise.all(addons.map(async name => (await fileIdentity(path.join(directory, name))).stamp));
    return JSON.stringify([parent, addons, members]);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function legacyMatches(file) {
  const digest = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) digest.update(chunk);
  return digest.digest('hex') === LEGACY_R7_BRIDGE;
}

function createInstalledMcpBridgeHealth({ installRoot, channel, loadTrust, probe = isMcpBridgeHealthy,
  legacyEnvironment = process.env }) {
  const rootedBridge = stableBridgePath(installRoot);
  const bootstrapPath = path.join(installRoot, BOOTSTRAP);
  let accepted;

  return async function bridgeHealthy(executable) {
    try {
      const bootstrap = await readChecked(bootstrapPath, ENVELOPE_LIMIT);
      // The installer pins its root bridge. Its signing channel can differ
      // from the running program after a Dev installation adopts a Stable slot.
      const trust = loadTrust ? loadTrust(channel) : loadInstallationWaveTrust({ installRoot, channel }).rings[channel];
      const signed = verifyLayeredManifest(bootstrap.bytes, trust, channel);
      if (signed.requiresInstaller) return false;
      const expected = signed.bridgeSha256;
      const legacy = expected === undefined && usesLegacySlots(installRoot);
      const former = legacy && legacyBridgeConnection(installRoot, legacyEnvironment);
      const candidate = former && sameExecutable(executable, former.executable) ? former.executable : rootedBridge;
      if (!sameExecutable(candidate, executable) || !sameExecutable(await fs.promises.realpath(candidate), candidate)) return false;
      if (expected === undefined ? !legacy : typeof expected !== 'string' || !SHA256.test(expected)) return false;

      const [parent, file] = await Promise.all([directoryIdentity(path.dirname(candidate)), fileIdentity(candidate)]);
      const addons = expected && await addonIdentity(candidate);
      const key = JSON.stringify([bootstrap.sha256, parent, file.stamp]);
      if (file.cacheable && accepted?.key === key && accepted.addons === addons) return true;
      const healthy = expected === undefined ? await legacyMatches(candidate) : await probe(candidate, { expectedSha256: expected });
      const [current, directory, finalFile] = await Promise.all([
        fileIdentity(candidate), directoryIdentity(path.dirname(candidate)), fs.promises.lstat(bootstrapPath),
      ]);
      if (!healthy || current.stamp !== file.stamp || directory !== parent ||
          !finalFile.isFile() || finalFile.isSymbolicLink() || identity(finalFile) !== bootstrap.identity) return false;
      if (file.cacheable) accepted = { key, addons: expected && await addonIdentity(candidate) };
      return true;
    } catch { return false; }
  };
}

module.exports = { createInstalledMcpBridgeHealth };
