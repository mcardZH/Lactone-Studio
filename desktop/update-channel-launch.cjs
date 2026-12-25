'use strict';

const path = require('node:path');
const { readChecked, currentFile, directoryIdentity, checkDirectory, sameFile } = require('./portable-storage.cjs');
const { readInstalledSettings, resolveInstalledLayout, resolveInstalledSlotsRoot } = require('./installed-layout.cjs');
const { verifyLayeredManifest, verifyInstalledLayeredSlotForInstall, parseLayeredSlotName, ENVELOPE_LIMIT } = require('./update-layered-package.cjs');

const LAUNCHER = 'Ester-Studio.exe';
const BOOTSTRAP = '.es-wave-bootstrap.json';
const LIMIT = 16 * 1024 * 1024;

async function oppositeInstallation({ installRoot, sharedDataRoot, channel, loadTrust, loadInstallationTrust, registeredRoots, signal }) {
  const installName = channel === 'beta' ? 'ES-Beta' : 'ES-Stable';
  const localDefault = process.env.LOCALAPPDATA;
  const candidates = new Set([path.join(path.dirname(installRoot), installName)]);
  if (localDefault && path.isAbsolute(localDefault)) candidates.add(path.join(localDefault, 'Ester Studio', installName));
  for (const record of await registeredRoots(sharedDataRoot)) {
    if (record?.channel === channel && path.isAbsolute(record.installRoot)) candidates.add(path.resolve(record.installRoot));
  }
  const app = path.join(installRoot, LAUNCHER);
  const original = await readChecked(app, LIMIT);
  for (const candidate of candidates) {
    signal?.throwIfAborted();
    if (!path.relative(installRoot, candidate)) continue;
    try {
      const token = await directoryIdentity(candidate);
      const config = readInstalledSettings(candidate);
      if (config?.channel !== channel || path.relative(sharedDataRoot, config.sharedDataRoot)) continue;
      const pointer = path.join(candidate, 'active-slot.txt');
      const active = await readChecked(pointer, 128);
      const name = active.bytes.toString('latin1').replace(/\r?\n$/, '');
      const identity = parseLayeredSlotName(name);
      if (!identity || !active.bytes.toString('latin1').endsWith('\n')) continue;
      const slots = resolveInstalledSlotsRoot(candidate);
      if (!slots) continue;
      const slot = path.join(slots, name);
      const alternate = resolveInstalledLayout({ executable: path.join(slot, 'runtime', 'Ester-Studio-host.exe'), ...identity });
      if (alternate?.mode !== 'installed' || alternate.channel !== channel
        || path.relative(sharedDataRoot, alternate.sharedDataRoot)) continue;
      const launcher = path.join(candidate, LAUNCHER);
      const found = await readChecked(launcher, LIMIT);
      const authority = loadInstallationTrust
        ? loadInstallationTrust({ installRoot: candidate, channel })
        : { channel, rings: { [channel]: loadTrust(channel) } };
      const bootstrap = await currentFile(path.join(candidate, BOOTSTRAP), undefined, ENVELOPE_LIMIT);
      const pin = bootstrap ? verifyLayeredManifest(bootstrap.bytes, authority.rings[channel], channel).bootstrapSha256 : undefined;
      if (found.sha256 !== (pin ?? original.sha256)) continue;
      await verifyInstalledLayeredSlotForInstall(slot, authority, signal);
      return {
        installRoot: candidate,
        async verifyCurrent() {
          await checkDirectory(candidate, token);
          await sameFile(pointer, active, undefined, 128);
          await sameFile(launcher, found, undefined, LIMIT);
          const current = readInstalledSettings(candidate);
          if (current?.channel !== channel || path.relative(sharedDataRoot, current.sharedDataRoot)) throw Error('目标通道安装已变化，请重试。');
        },
      };
    } catch {
      signal?.throwIfAborted();
      // An unrelated stale registration never prevents another known root.
    }
  }
  return null;
}

module.exports = { oppositeInstallation };
