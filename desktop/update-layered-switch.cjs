'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { createHash, randomBytes } = require('node:crypto');
const path = require('node:path');
const { currentFile, sameFile, atomicWrite, directoryIdentity, checkDirectory, readChecked } = require('./portable-storage.cjs');
const { compareLayeredVersions, ENVELOPE_LIMIT, MANIFEST_FILE, READY_FILE, isNewerLayeredRelease, parseLayeredSlotName,
  SLOT_NAME, slotName, verifyLayeredManifest, verifyLayeredManifestForInstall } = require('./update-layered-package.cjs');
const { readInstalledSettings, resolveInstalledSlotsRoot } = require('./installed-layout.cjs');

const ACTIVE = 'active-slot.txt';
const TRIAL = 'update-trial.txt';
const ROLLBACK = '.es-wave-last-rollback.txt';
const HEALTHY = '.es-wave-last-healthy.txt';
const ANCHOR = '.es-wave-anchor-slot.txt';
const RESET_COMMAND = 'reset-es-dev-to-anchor.cmd';
const RESET_MEMBER = 'runtime/resources/app/desktop/' + RESET_COMMAND;
const ID = /^[a-f0-9]{32}$/;
const LIMIT = 1024;
const LICENSE = 'LICENSE.txt';
const LICENSE_LIMIT = 256 * 1024;
const invalid = () => Error('分层更新启动记录与本次升级不匹配。');
const invalidLicense = () => Object.assign(Error('安装目录的许可与已验证的程序槽不一致。请检查安装目录。'), { code: 'UPDATE_LICENSE_MISMATCH' });

function pinRoot(root) {
  if (!path.isAbsolute(root) || path.relative(fs.realpathSync.native(root), root) || !fs.lstatSync(root).isDirectory()) throw invalid();
}

function readControl(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > LIMIT
    || path.relative(fs.realpathSync.native(file), file)) throw invalid();
  return fs.readFileSync(file, 'latin1');
}

function parseActive(value) {
  if (typeof value !== 'string' || !value.endsWith('\n')) throw invalid();
  const name = value.replace(/\r?\n$/, '');
  if (!SLOT_NAME.test(name)) throw invalid();
  return name;
}

function readDevAnchorSlot(installRoot) {
  pinRoot(installRoot);
  if (readInstalledSettings(installRoot)?.channel !== 'beta') return null;
  try {
    const name = parseActive(readControl(path.join(installRoot, ANCHOR)));
    const slot = parseLayeredSlotName(name);
    if (slot.revision || name.includes('-dev')) throw invalid();
    return name;
  } catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

async function readStableAnchor(slotRoot, stableTrust) {
  const file = path.join(slotRoot, MANIFEST_FILE);
  if ((await fsp.lstat(file)).nlink !== 1) throw invalid();
  const selected = await readChecked(file, ENVELOPE_LIMIT);
  const manifest = verifyLayeredManifest(selected.bytes, stableTrust, 'stable');
  if (manifest.requiresInstaller || manifest.transport?.baseTag || manifest.revision ||
      slotName(manifest) !== path.basename(slotRoot)) throw invalid();
  return { manifest, selected };
}

function syncHealthyDevRoot(installRoot, slotRoot, target, readTrust) {
  if (readInstalledSettings(installRoot)?.channel !== 'beta') return;
  const command = path.join(installRoot, RESET_COMMAND);
  const installCommand = !fs.existsSync(command);
  const advance = !target.includes('-');
  if (!installCommand && !advance) return;
  pinRoot(slotRoot);
  const { loadInstallationWaveTrust } = require('./update-channel-trust.cjs');
  const { rings } = (readTrust ?? loadInstallationWaveTrust)({ installRoot, channel: 'beta' });
  const expected = path.join(slotRoot, MANIFEST_FILE), stat = fs.lstatSync(expected);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > ENVELOPE_LIMIT) throw invalid();
  const manifest = verifyLayeredManifestForInstall(fs.readFileSync(expected), { channel: 'beta', rings });
  if (manifest.requiresInstaller || manifest.transport?.baseTag || slotName(manifest) !== target) throw invalid();
  if (advance && manifest.channel === 'stable') {
    const current = readDevAnchorSlot(installRoot);
    if (!current || compareLayeredVersions(target.slice(1), current.slice(1)) > 0) writeControl(installRoot, ANCHOR, target + '\n');
  }
  if (installCommand) {
    const member = manifest.layers.flatMap(layer => layer.files).find(file => file.path === RESET_MEMBER);
    if (!member || !member.bytes || member.bytes > 16384) return;
    const from = path.join(slotRoot, RESET_MEMBER), source = fs.lstatSync(from);
    pinRoot(path.dirname(from));
    if (!source.isFile() || source.isSymbolicLink() || source.size !== member.bytes) throw invalid();
    const bytes = fs.readFileSync(from);
    if (bytes.length !== member.bytes || createHash('sha256').update(bytes).digest('hex') !== member.sha256) throw invalid();
    writeControl(installRoot, RESET_COMMAND, bytes, { exclusive: true });
  }
}

function parseTrial(value) {
  const [id, previous, target, empty, extra] = value.split(/\r?\n/);
  if (!ID.test(id) || !SLOT_NAME.test(previous) || !SLOT_NAME.test(target) || previous === target
    || empty !== '' || extra !== undefined) throw invalid();
  return { id, previous, target };
}

function verdictName(id) {
  if (!ID.test(id)) throw invalid();
  return '.es-wave-' + id + '.verdict';
}

function writeControl(root, leaf, value, { exclusive = false } = {}) {
  pinRoot(root);
  const target = path.join(root, leaf);
  const draft = target + '.' + randomBytes(8).toString('hex') + '.tmp';
  const fd = fs.openSync(draft, 'wx');
  try {
    try { fs.writeFileSync(fd, value, 'ascii'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    if (exclusive) {
      try { fs.linkSync(draft, target); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      finally { fs.unlinkSync(draft); }
    } else fs.renameSync(draft, target);
  } catch (error) {
    try { fs.unlinkSync(draft); } catch {}
    throw error;
  }
}

function inspectWaveUpdate({ installRoot, slotRoot, version, revision = '', argv = process.argv, readAnchorTrust }) {
  pinRoot(installRoot);
  const target = slotName({ version, revision });
  const slots = resolveInstalledSlotsRoot(installRoot);
  if (parseActive(readControl(path.join(installRoot, ACTIVE))) !== target
    || !slots || path.relative(slotRoot, path.join(slots, target))) throw invalid();
  if (/-dev[1-9]\d{0,7}$/.test(version)) {
    const readLicense = file => {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1 || stat.size > LICENSE_LIMIT) throw invalidLicense();
      return { stat, bytes: fs.readFileSync(file) };
    };
    const rootLicense = readLicense(path.join(installRoot, LICENSE));
    if (rootLicense.stat.nlink !== 1 || (rootLicense.stat.mode & 0o222) ||
      !rootLicense.bytes.equals(readLicense(path.join(slotRoot, LICENSE)).bytes)) throw invalidLicense();
  }
  const args = argv.filter(item => item.startsWith('--es-wave-update='));
  if (!args.length) {
    // A pending trial must be admitted by the stable launcher; direct child
    // starts cannot bypass its rollback supervisor.
    try {
      const trial = parseTrial(readControl(path.join(installRoot, TRIAL)));
      if (trial.target === path.basename(slotRoot)) throw invalid();
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return null;
  }
  const id = args[0].slice('--es-wave-update='.length);
  if (args.length !== 1 || !ID.test(id)) throw invalid();
  const trial = parseTrial(readControl(path.join(installRoot, TRIAL)));
  if (trial.id !== id || trial.target !== target) throw invalid();
  let reported = false;
  const report = value => {
    if (reported) return;
    writeControl(installRoot, verdictName(id), value);
    reported = true;
    if (value === 'healthy') {
      try { syncHealthyDevRoot(installRoot, slotRoot, target, readAnchorTrust); }
      catch { /* Keep the previous trusted anchor if the optional update fails. */ }
    }
  };
  return { transactionId: id, acknowledge: () => report('healthy'), reject: () => report('failed') };
}

function readWaveUpdateResult(installRoot) {
  const read = name => {
    try {
      const file = path.join(installRoot, name);
      const initial = fs.lstatSync(file, { bigint: true });
      const slot = parseActive(readControl(file));
      const saved = fs.lstatSync(file, { bigint: true });
      if (initial.dev !== saved.dev || initial.ino !== saved.ino || initial.mtimeNs !== saved.mtimeNs) throw invalid();
      return { slot, timestamp: saved.mtimeNs };
    }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  const failed = read(ROLLBACK);
  if (!failed) return null;
  const healthy = read(HEALTHY);
  if (healthy) {
    const wonTie = healthy.timestamp === failed.timestamp
      && (healthy.slot === failed.slot || isNewerLayeredRelease(parseLayeredSlotName(healthy.slot), parseLayeredSlotName(failed.slot)));
    if (healthy.timestamp > failed.timestamp || wonTie) return null;
  }
  return { status: 'rolled-back', slot: failed.slot };
}

async function readSlotLicense(slot, expected) {
  const selected = await readChecked(path.join(slot, LICENSE), LICENSE_LIMIT);
  if (!selected.bytes.length || expected && (selected.sha256 !== expected.sha256 || selected.bytes.length !== expected.bytes)) throw invalidLicense();
  return selected;
}

/** Change only the install-owned license projection and leave the active slot's copy intact. */
async function publishRootLicense(installRoot, token, desired, alternate) {
  const file = path.join(installRoot, LICENSE);
  const identify = async record => {
    await sameFile(file, record, undefined, LICENSE_LIMIT);
    const stat = await fsp.lstat(file);
    if (stat.nlink !== 1 || !stat.isFile() || stat.isSymbolicLink()) throw invalidLicense();
    return stat;
  };
  const readKnown = async () => {
    await checkDirectory(installRoot, token);
    const current = await currentFile(file, undefined, LICENSE_LIMIT);
    if (current && current.sha256 !== desired.sha256 && current.sha256 !== alternate.sha256) throw invalidLicense();
    return current;
  };
  let failure;
  try {
    let existing = await readKnown();
    if (existing?.sha256 !== desired.sha256) {
      if (existing) {
        const before = await identify(existing);
        if (!(before.mode & 0o200)) await fsp.chmod(file, before.mode | 0o200);
        const updated = await readKnown();
        const after = await identify(updated);
        if (updated.sha256 !== existing.sha256 || before.dev !== after.dev || before.ino !== after.ino) throw invalidLicense();
        existing = updated;
      }
      await atomicWrite(file, desired.bytes, existing, token, undefined, LICENSE_LIMIT);
    }
  } catch (error) { failure = error; }
  try {
    const published = await readKnown();
    if (published) {
      const stat = await identify(published);
      if (stat.mode & 0o222) await fsp.chmod(file, 0o444);
      const final = await readKnown();
      if (!final || ((await identify(final)).mode & 0o222) || (!failure && final.sha256 !== desired.sha256)) throw invalidLicense();
    } else if (!failure) throw invalidLicense();
  } catch (error) {
    if (!failure) throw error;
    failure.licenseProtectionPending = true;
  }
  if (failure) throw failure;
}

async function beginLayeredUpdate({ installRoot, slotRoot, stage, manifest, acquireMutation, beforeSwitch, afterSwitch }) {
  const previous = path.basename(slotRoot), target = slotName(manifest);
  const slots = resolveInstalledSlotsRoot(installRoot);
  if (!SLOT_NAME.test(previous) || !SLOT_NAME.test(target) || previous === target
    || !slots || path.relative(path.join(slots, previous), slotRoot)
    || path.relative(path.join(slots, target), stage.stageRoot)) throw invalid();
  const rootToken = await directoryIdentity(installRoot);
  const targetToken = await directoryIdentity(stage.stageRoot);
  const activeFile = path.join(installRoot, ACTIVE), trialFile = path.join(installRoot, TRIAL);
  const expectedLicense = manifest.layers.flatMap(layer => layer.files).find(member => member.path === LICENSE);
  if (!expectedLicense) throw invalidLicense();
  const id = randomBytes(16).toString('hex');
  let committed = false;
  return {
    async commitShutdown() {
      if (committed) return;
      const unlock = await acquireMutation(installRoot);
      if (!unlock) throw Error('存储维护进行中，已准备的更新将留待下次退出。');
      try {
        await checkDirectory(stage.stageRoot, targetToken);
        const active = await currentFile(activeFile, undefined, LIMIT);
        if (!active || parseActive(active.bytes.toString('latin1')) !== previous) throw invalid();
        const existing = await currentFile(trialFile, undefined, LIMIT);
        // The pointer replacement is the commit. A valid earlier intent with
        // the old pointer still active is recoverable after a power interruption.
        if (existing && parseTrial(existing.bytes.toString('latin1')).previous !== previous) throw invalid();
        await beforeSwitch?.();
        const oldLicense = await readSlotLicense(slotRoot);
        const newLicense = await readSlotLicense(stage.stageRoot, expectedLicense);
        await atomicWrite(trialFile, Buffer.from(id + '\n' + previous + '\n' + target + '\n'), existing, rootToken, undefined, LIMIT);
        try {
          await publishRootLicense(installRoot, rootToken, newLicense, oldLicense);
          await atomicWrite(activeFile, Buffer.from(target + '\n'), active, rootToken, undefined, LIMIT);
          committed = true;
        } catch (error) {
          // Recover against the actual pointer, including an atomic pointer
          // write that committed before its readback reported a failure.
          try {
            const observed = await readChecked(activeFile, LIMIT);
            const selected = parseActive(observed.bytes.toString('latin1'));
            if (selected === previous) await publishRootLicense(installRoot, rootToken, oldLicense, newLicense);
            else if (selected === target) {
              await publishRootLicense(installRoot, rootToken, newLicense, oldLicense);
              committed = true;
              try { await afterSwitch?.(id); } catch { /* Committed pointer still needs to launch. */ }
              return;
            }
          } catch { error.licenseRecoveryPending = true; }
          throw error;
        }
        try { await afterSwitch?.(id); } catch { /* Committed pointer still needs to launch. */ }
      } finally { await unlock(); }
    },
    cancel() {},
  };
}

async function beginDevAnchorReset({ installRoot, slotRoot, stableTrust, acquireMutation, verifyAnchor, scheduleCleanup, signal }) {
  const target = readDevAnchorSlot(installRoot);
  const previous = path.basename(slotRoot);
  const expected = parseLayeredSlotName(target);
  const active = parseLayeredSlotName(previous);
  if (!expected || !active || !isNewerLayeredRelease(active, expected)) throw Error('当前版本没有可切回的正式锚点。');
  const stageRoot = path.join(resolveInstalledSlotsRoot(installRoot), target);
  const { manifest, selected } = await readStableAnchor(stageRoot, stableTrust);
  await verifyAnchor?.(stageRoot, manifest, signal);
  signal?.throwIfAborted();
  return beginLayeredUpdate({ installRoot, slotRoot, stage: { stageRoot }, manifest, acquireMutation,
    async beforeSwitch() {
      if (readDevAnchorSlot(installRoot) !== target) throw invalid();
      // Catch a replacement of the prepared anchor or its signature before committing.
      const file = path.join(stageRoot, MANIFEST_FILE);
      await sameFile(file, selected, undefined, ENVELOPE_LIMIT);
      if ((await fsp.lstat(file)).nlink !== 1) throw invalid();
    },
    async afterSwitch(id) {
      const location = path.join(installRoot, READY_FILE);
      try {
        const ready = await currentFile(location, undefined, ENVELOPE_LIMIT);
        if (ready && (await fsp.lstat(location)).nlink === 1) {
          await sameFile(location, ready, undefined, ENVELOPE_LIMIT);
          await fsp.unlink(location);
        }
      } finally { await scheduleCleanup?.({ id, previous, target, stageRoot }); }
    },
  });
}

module.exports = { beginLayeredUpdate, beginDevAnchorReset, readDevAnchorSlot, inspectWaveUpdate, readWaveUpdateResult,
  ACTIVE, TRIAL, HEALTHY, ROLLBACK, ANCHOR };
