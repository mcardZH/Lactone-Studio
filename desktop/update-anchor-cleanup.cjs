'use strict';
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const { physicalFs: fs, ordinary } = require('./storage-activity.cjs');
const { capture, removeInventory, validateHashes } = require('./storage-file-inventory.cjs');
const { atomicWrite, currentFile, directoryIdentity, readChecked, sameFile } = require('./portable-storage.cjs');
const { readDevAnchorSlot, ACTIVE, TRIAL, HEALTHY, ROLLBACK } = require('./update-layered-switch.cjs');
const { loadInstallationWaveTrust } = require('./update-channel-trust.cjs');
const { resolveInstalledSlotsRoot } = require('./installed-layout.cjs');
const { compareLayeredVersions, ENVELOPE_LIMIT, MANIFEST_FILE, READY_FILE, parseLayeredSlotName, slotName,
  verifyLayeredManifest } = require('./update-layered-package.cjs');

const LEASE = '.es-slot-lease';
const REPORT = '.es-wave-anchor-reset-cleanup.json';
const fsPromises = fs.promises;
const previousHealthy = '.es-wave-previous-healthy.txt';
const isDev = name => Boolean(parseLayeredSlotName(name)?.version.includes('-dev'));
const sharingFailure = error => ['EBUSY', 'EACCES', 'EPERM'].includes(error.code);
const anchorDesktop = 'runtime/resources/app/desktop/';
const anchorReclaimMembers = [
  'storage-activity.cjs', 'storage-owner-identity.cjs', 'task-system/platform/process-identity.cjs',
  'task-system/platform/windows-process-identity.ps1', 'task-system/platform/windows-process-identity.dll',
  'task-system/platform/windows-process-identity.cs',
].map(file => anchorDesktop + file);

async function optional(file, limit) {
  try {
    if (ordinary(file, false).nlink !== 1n) throw Error('程序槽控制记录经过链接。');
    return await currentFile(file, fsPromises, limit);
  } catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

async function control(root, leaf) {
  const record = await optional(path.join(root, leaf), 1024);
  const tag = record?.bytes.toString('latin1').replace(/\r?\n$/, '');
  return parseLayeredSlotName(tag) ? tag : undefined;
}

function leaseFree(slot) {
  try {
    const lease = path.join(slot, LEASE);
    const stat = ordinary(lease, false);
    if (stat.size !== 0n || stat.nlink !== 1n) return false;
    const handle = fs.openSync(lease, 'r+');
    fs.closeSync(handle);
    return true;
  } catch { return false; }
}

async function assertCurrentAnchor(installRoot, anchor, proof) {
  if (await control(installRoot, ACTIVE) !== anchor || readDevAnchorSlot(installRoot) !== anchor ||
      await control(installRoot, HEALTHY) !== anchor || await optional(path.join(installRoot, TRIAL), 1024) ||
      await optional(path.join(installRoot, READY_FILE), ENVELOPE_LIMIT))
    throw Error('锚点或更新状态已改变，暂时保留旧槽。');
  await sameFile(proof.file, proof.snapshot, fsPromises, ENVELOPE_LIMIT);
}

async function loadAnchorReclaim(slotRoot, manifest) {
  const signedMembers = new Map(manifest.layers.flatMap(layer => layer.files.map(file => [file.path, file])));
  // The storage owner service maps the identity DLL for several seconds.
  // Loading this closure from Dev would keep the very slot it must retire.
  for (const relative of anchorReclaimMembers) {
    if (process.platform !== 'win32' && relative.includes('windows-process-identity')) continue;
    const expected = signedMembers.get(relative);
    if (!expected) throw Error('正式锚点缺少已签名的存储租约支持。');
    const member = await readChecked(path.join(slotRoot, relative), 2 * 1024 * 1024, fsPromises);
    if (member.bytes.length !== expected.bytes || member.sha256 !== expected.sha256)
      throw Error('正式锚点的存储租约支持未通过校验，保留开发槽。');
  }
  return require(path.join(slotRoot, anchorReclaimMembers[0])).tryAcquireStorageReclaim;
}

async function quarantineDevSlot({ installRoot, slots, name, anchor, proof, entry, members, inventory, acquireReclaim, retryMs, finalize }) {
  const location = path.join(slots, name), retired = path.join(slots, '.wave-gc-' + name + '-' + randomUUID());
  let retryUntil, retries = 0;
  while (true) {
    const release = await acquireReclaim(installRoot);
    if (!release) throw Error('已开始准备其他更新，暂时保留旧槽。');
    try {
      await assertCurrentAnchor(installRoot, anchor, proof);
      await sameFile(path.join(location, MANIFEST_FILE), entry, fsPromises, ENVELOPE_LIMIT);
      const current = await capture(location, members);
      if (current.fingerprint !== inventory.fingerprint) throw Error('程序槽身份已改变。');
      await assertCurrentAnchor(installRoot, anchor, proof);
      let error;
      if (!leaseFree(location)) error = Object.assign(Error('旧程序槽仍被占用。'), { code: 'EBUSY' });
      else {
        try { await fsPromises.rename(location, retired); }
        catch (failure) { error = failure; }
      }
      if (!error) return await finalize(retired, current, retries);
      if (!sharingFailure(error)) throw error;
      retryUntil ??= Date.now() + retryMs;
      if (Date.now() >= retryUntil) {
        throw Error(`旧程序槽仍被 Windows 占用，已保留（${error.code}，重试 ${retries} 次）。`);
      }
    } finally { await release(); }
    retries++;
    await wait(Math.min(125 * 2 ** (retries - 1), 750, Math.max(1, retryUntil - Date.now())));
  }
}

async function retireDevSlots({ installRoot, slots, anchor, proof, rings, acquireReclaim, retryMs, result }) {
  const names = (await fsPromises.readdir(slots)).filter(name => isDev(name) && compareLayeredVersions(name.slice(1), anchor.slice(1)) > 0);
  const updatedLinks = new Map();
  for (const name of names) {
    const location = path.join(slots, name);
    try {
      if (!leaseFree(location)) throw Error('仍在运行或无法确认程序槽身份。');
      const entry = await optional(path.join(location, MANIFEST_FILE), ENVELOPE_LIMIT);
      if (!entry) throw Error('缺少已签名程序槽清单。');
      const manifest = verifyLayeredManifest(entry.bytes, rings.beta, 'beta');
      if (manifest.requiresInstaller || manifest.transport?.baseTag || slotName(manifest) !== name) throw Error('程序槽身份不匹配。');
      const members = [...manifest.layers.flatMap(layer => layer.files),
        { path: MANIFEST_FILE, bytes: entry.bytes.length, removeLast: true }, { path: LEASE, bytes: 0 }];
      const inventory = await capture(location, members);
      // Full member hashes can read GBs. Do them before taking an exclusive
      // lock, then compare the captured identities again under the lock.
      await validateHashes(location, inventory);
      await quarantineDevSlot({
        installRoot, slots, name, anchor, proof, entry, members, inventory, acquireReclaim, retryMs,
        async finalize(retired, current, retries) {
          if (retries) (result.retried ??= []).push({ name, attempts: retries });
          const removed = await removeInventory(retired, current, updatedLinks);
          if (removed.errors.length) result.retained.push({ name, reason: '已退出槽的部分文件待重新清理：' + removed.errors[0] });
          else result.removed.push(name);
          for (const leaf of [previousHealthy, ROLLBACK]) {
            const file = path.join(installRoot, leaf), record = await optional(file, 1024);
            if (!record || !result.removed.includes(record.bytes.toString('latin1').trim())) continue;
            await sameFile(file, record, fsPromises, 1024);
            await fsPromises.unlink(file);
          }
        },
      });
    } catch (error) { result.retained.push({ name, reason: error.message }); }
  }
}

async function cleanupDevAnchorSlots({ installRoot, anchor, waitMs = 60000, currentSlot = null, retryMs = 5000,
  acquireReclaim, authority = loadInstallationWaveTrust }) {
  if (!parseLayeredSlotName(anchor) || anchor.includes('-') || readDevAnchorSlot(installRoot) !== anchor)
    throw Error('此安装未选用可信正式锚点。');
  const slots = resolveInstalledSlotsRoot(installRoot, fs);
  const { rings } = await authority({ installRoot, channel: 'beta' });
  const proof = { file: path.join(slots, anchor, MANIFEST_FILE) };
  const stable = proof.snapshot = await optional(proof.file, ENVELOPE_LIMIT);
  const signed = stable && verifyLayeredManifest(stable.bytes, rings.stable, 'stable');
  if (!signed || signed.requiresInstaller || signed.transport?.baseTag || slotName(signed) !== anchor)
    throw Error('此安装未选用可信正式锚点。');
  const result = { removed: [], retained: [] };
  const deferred = reason => ({ ...result, retained: [{ name: currentSlot ?? anchor, reason }] });
  const deadline = Date.now() + waitMs;
  let waitingForLease = false;
  do {
    if (await control(installRoot, ACTIVE) !== anchor || readDevAnchorSlot(installRoot) !== anchor)
      return deferred('切回未生效或目标锚点已变化，保留开发槽。');
    if (!await optional(path.join(installRoot, TRIAL), 1024) && await control(installRoot, HEALTHY) === anchor) {
      waitingForLease = Boolean(currentSlot && !leaseFree(path.join(slots, currentSlot)));
      if (!waitingForLease) {
        acquireReclaim ??= await loadAnchorReclaim(path.join(slots, anchor), signed);
        if (typeof acquireReclaim !== 'function') throw Error('正式锚点的存储租约接口无效，保留开发槽。');
        await retireDevSlots({ installRoot, slots, anchor, proof, rings, acquireReclaim, retryMs, result });
        return result;
      }
    }
    if (Date.now() < deadline) await wait(160);
  } while (Date.now() < deadline);
  return deferred(waitingForLease ? '旧程序槽仍被占用或无法确认已释放，清理等待结束。'
    : '锚点启动尚未确认健康，清理等待结束。');
}

async function recordResult(installRoot, anchor, result) {
  const file = path.join(installRoot, REPORT);
  const token = await directoryIdentity(installRoot, fsPromises);
  const previous = await optional(file, 64 * 1024);
  if (previous && JSON.parse(previous.bytes).schema !== 1) return;
  await atomicWrite(file, Buffer.from(JSON.stringify({ schema: 1, anchor, ...result, at: new Date().toISOString() }) + '\n'),
    previous, token, fsPromises, 64 * 1024);
}

function scheduleAnchorCleanup({ previous, target, stageRoot }) {
  const launcher = path.join(stageRoot, 'runtime', 'Ester-Studio-host.exe');
  const child = spawn(launcher, [__filename, target, previous], {
    cwd: stageRoot, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, detached: true, stdio: 'ignore',
  });
  child.on('error', () => {});
  child.unref();
}

if (require.main === module) {
  const sourceSlot = path.resolve(__dirname, '../../../..');
  const installRoot = path.dirname(path.dirname(sourceSlot));
  const [anchor, currentSlot] = process.argv.slice(2);
  // Run from the signed old app payload, but use the anchor Electron process.
  // It must not keep the old slot's executable or lease open while removing it.
  if (process.argv.length !== 4 || currentSlot !== path.basename(sourceSlot) ||
      path.relative(process.execPath, path.join(path.dirname(sourceSlot), anchor ?? '', 'runtime', 'Ester-Studio-host.exe'))) {
    process.exitCode = 1;
  } else cleanupDevAnchorSlots({ installRoot, anchor, currentSlot })
    .then(result => recordResult(installRoot, anchor, result))
    .catch(async error => {
      process.exitCode = 1;
      try { await recordResult(installRoot, anchor, { removed: [], retained: [{ name: currentSlot, reason: error.message }] }); }
      catch { /* Unverifiable report path is left intact. */ }
    });
}

module.exports = { cleanupDevAnchorSlots, scheduleAnchorCleanup };
