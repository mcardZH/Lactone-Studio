'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { updateDisk: fs } = require('./update-package.cjs');
const { checkedDirectory } = require('./portable-profile.cjs');
const { resolveInstalledLayout } = require('./installed-layout.cjs');
const { loadInstallationWaveTrust } = require('./update-channel-trust.cjs');
const { ENVELOPE_LIMIT, MANIFEST_FILE, parseLayeredSlotName, slotName,
  verifyLayeredManifestForInstall } = require('./update-layered-package.cjs');

const SLOT_DIRECTORIES = new Set(['app', 'apps']);
const PROTECTED = new Set(['runtime/provenance/dependencies.json', 'runtime/resources/chemistry/_internal/libtblite-0.dll',
  'runtime/resources/chemistry/engine.exe']);
const receipts = new Map(), members = new Map();
const fingerprint = value => [value.dev, value.ino, value.size, value.mtimeMs, value.ctimeMs].join(':');

function readPinned(file, stat, consume) {
  const parent = path.dirname(file), pin = checkedDirectory(fs, parent), stamp = fingerprint(stat);
  assert(stat.isFile() && !stat.isSymbolicLink() && path.relative(file, fs.realpathSync.native(file)) === '',
    'INSTALLED_RUNTIME_INVALID: filesystem object is outside its signed slot');
  const handle = fs.openSync(file, 'r');
  try {
    assert.equal(fingerprint(fs.fstatSync(handle)), stamp, 'INSTALLED_RUNTIME_CHANGED: file moved before verification');
    const result = consume(handle);
    assert.equal(fingerprint(fs.fstatSync(handle)), stamp, 'INSTALLED_RUNTIME_CHANGED: file changed during verification');
    assert.equal(fingerprint(fs.lstatSync(file)), stamp, 'INSTALLED_RUNTIME_CHANGED: path changed during verification');
    assert.equal(checkedDirectory(fs, parent), pin, 'INSTALLED_RUNTIME_CHANGED: parent changed during verification');
    return result;
  } finally { fs.closeSync(handle); }
}

function installedRuntimeProof(resourcesPath) {
  const runtime = path.dirname(resourcesPath), slot = path.dirname(runtime), slots = path.dirname(slot);
  if (path.basename(resourcesPath) !== 'resources' || path.basename(runtime) !== 'runtime'
    || !SLOT_DIRECTORIES.has(path.basename(slots))) return undefined;
  if (!fs.existsSync(path.join(path.dirname(slots), 'installed-layout.ini'))) return undefined;
  const executable = path.join(runtime, 'Ester-Studio-host.exe');
  const version = parseLayeredSlotName(path.basename(slot));
  const layout = version && resolveInstalledLayout({ executable, ...version, fs });
  assert(layout && path.relative(layout.slotRoot, slot) === '', 'INSTALLED_RUNTIME_INVALID: install slot is unavailable');
  const receipt = path.join(slot, MANIFEST_FILE), receiptStat = fs.lstatSync(receipt);
  assert(receiptStat.isFile() && !receiptStat.isSymbolicLink() && receiptStat.nlink === 1
    && receiptStat.size > 0 && receiptStat.size <= ENVELOPE_LIMIT, 'INSTALLED_RUNTIME_INVALID: signed slot inventory is unavailable');
  const key = [layout.channel, checkedDirectory(fs, slot), fingerprint(receiptStat)].join(':');
  let verified = receipts.get(slot);
  if (verified?.key !== key) {
    const authority = loadInstallationWaveTrust(layout);
    const manifest = verifyLayeredManifestForInstall(readPinned(receipt, receiptStat, file => fs.readFileSync(file)), authority);
    assert(!manifest.requiresInstaller && !manifest.transport?.baseTag && slotName(manifest) === path.basename(slot),
      'INSTALLED_RUNTIME_INVALID: signed runtime inventory belongs to another slot');
    verified = { key, inventory: new Map(manifest.layers.flatMap(layer => layer.files.map(row => [row.path, row]))) };
    if (receipts.size >= 4) receipts.clear();
    receipts.set(slot, verified);
  }

  return file => {
    const relative = path.relative(slot, file).split(path.sep).join('/');
    assert(PROTECTED.has(relative) || relative.startsWith('runtime/resources/xtb/'),
      'INSTALLED_RUNTIME_INVALID: file is outside the packaged native runtime');
    const expected = verified.inventory.get(relative), stat = fs.lstatSync(file);
    assert(expected && stat.isFile() && !stat.isSymbolicLink() && stat.size === expected.bytes,
      'INSTALLED_RUNTIME_INVALID: signed runtime member missing or wrong size');
    const parent = checkedDirectory(fs, path.dirname(file));
    const memberKey = [key, parent, fingerprint(stat), expected.sha256].join(':');
    if (members.get(file) !== memberKey) {
      const value = readPinned(file, stat, handle => {
        const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(Math.min(stat.size || 1, 1024 * 1024));
        let length;
        while ((length = fs.readSync(handle, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, length));
        return hash.digest('hex');
      });
      assert.equal(value, expected.sha256, 'INSTALLED_RUNTIME_CHANGED: signed runtime member SHA-256 differs');
      if (members.size >= 256) members.clear();
      members.set(file, memberKey);
    }
    return expected;
  };
}

module.exports = { installedRuntimeProof };
