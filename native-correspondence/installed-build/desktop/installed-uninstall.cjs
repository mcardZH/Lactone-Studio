'use strict';

const { createHash, randomUUID } = require('node:crypto');
const path = require('node:path');
const { readInstalledSettings, resolveInstalledSlotsRoot } = require('./installed-layout.cjs');
const { readChecked, sameFile, directoryIdentity, atomicWrite } = require('./portable-storage.cjs');
const { physicalFs: fs, ordinary, tryAcquireStorageReclaim, tryAcquireStorageMutation } = require('./storage-activity.cjs');
const { allocatedBytes, capture, identity, removeInventory, validateHashes } = require('./storage-file-inventory.cjs');
const { parseUpdatePartReceipt, UPDATE_PART_RECEIPT_LIMIT } = require('./update-resume-cache.cjs');
const { updatePublicKeys } = require('./update-package.cjs');
const { ENVELOPE_LIMIT, MANIFEST_FILE, READY_FILE, SLOT_NAME, slotName, validateLayeredManifest, verifyLayeredManifest,
  isNewerLayeredRelease, verifyLayeredManifestForInstall } = require('./update-layered-package.cjs');

const bootstrapFile = '.es-wave-bootstrap.json';
const trustFile = '.es-wave-uninstall-trust.json';
const stableTrustFile = '.es-wave-stable-trust.json';
const leaseFile = '.es-slot-lease';
const sha256 = /^[a-f0-9]{64}$/;
const updateStageName = /^\.wave-stage-[a-z0-9]{6}$/i;
const retiredUpdateStageName = /^\.(?:wave-gc|es-uninstall)-(v[^/\\]+)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const updatePartName = /^[a-f0-9]{64}\.part(?:\.json)?$/;
const registrationLimit = 4096;

async function checkedControl(root, leaf, limit) {
  const location = path.join(root, leaf);
  if (ordinary(location, false).nlink !== 1n) throw Error('卸载记录经过硬链接。');
  return readChecked(location, limit, fs.promises);
}

async function readPinnedTrust(root, leaf, channel, bootstrap) {
  const shippedName = channel === 'stable' ? 'update-package-trust.json' : 'update-beta-trust.json';
  const shippedPath = `runtime/resources/app/desktop/${shippedName}`;
  const expected = bootstrap.layers?.flatMap(layer => layer.files).find(file => file.path === shippedPath);
  const pinned = await checkedControl(root, leaf, 64 * 1024);
  if (!expected || pinned.sha256 !== expected.sha256 || pinned.bytes.length !== expected.bytes) {
    throw Error('此次安装的卸载验签公钥与签名清单不一致。');
  }
  const trust = JSON.parse(pinned.bytes.toString('utf8'));
  if (trust?.channel !== (channel === 'stable' ? 'official' : 'beta')) throw Error('卸载验签公钥与通道不符。');
  updatePublicKeys(trust);
  return trust;
}

async function readUninstallAuthority(root, executable, bootstrapTag, bootstrapSha256) {
  const settings = readInstalledSettings(root, fs);
  if (!settings) throw Error('找不到已登记的安装配置。');
  const envelope = await checkedControl(root, bootstrapFile, ENVELOPE_LIMIT);
  if (envelope.sha256 !== bootstrapSha256) throw Error('卸载记录与安装时的签名清单不一致。');
  const parsed = JSON.parse(envelope.bytes.toString('utf8'));
  const signedBytes = Buffer.from(parsed.manifest, 'base64');
  const bootstrap = validateLayeredManifest(JSON.parse(signedBytes.toString('utf8')));
  const trust = await readPinnedTrust(root, trustFile, settings.channel, bootstrap);
  const manifest = verifyLayeredManifest(envelope.bytes, trust, settings.channel);
  if (slotName(manifest) !== bootstrapTag || !sha256.test(manifest.bridgeSha256)) {
    throw Error('卸载程序与初次安装的组件身份不一致。');
  }
  const stat = ordinary(executable, false);
  await validateHashes(executable, { files: [{ relative: '', stat, sha256: manifest.bridgeSha256 }] });
  const rings = { [settings.channel]: trust };
  if (settings.channel === 'beta') {
    try {
      const stable = await readPinnedTrust(root, stableTrustFile, 'stable', manifest);
      const betaKeys = updatePublicKeys(trust);
      if ([...updatePublicKeys(stable).keys()].some(key => betaKeys.has(key))) throw Error('Stable 和 Beta 公钥必须独立。');
      rings.stable = stable;
    } catch { /* A missing or changed Stable authority only prevents removal of Stable slots. */ }
  }
  return { channel: settings.channel, settings, rings, manifest, bootstrapSha256: envelope.sha256 };
}

function probeLease(folder) {
  const file = path.join(folder, leaseFile);
  try {
    const stat = ordinary(file, false);
    if (stat.size !== 0n || stat.nlink !== 1n) return 'unknown';
  } catch { return 'unknown'; }
  try {
    const handle = fs.openSync(file, 'r+');
    fs.closeSync(handle);
    return 'idle';
  } catch { return 'busy'; }
}

const busy = error => ['EBUSY', 'EPERM', 'EACCES'].includes(error.code);
const decode = bytes => bytes.toString('latin1');
const tagRecord = bytes => {
  const match = /^([^\r\n]+)\r?\n$/.exec(decode(bytes));
  return match && SLOT_NAME.test(match[1]) ? match[1] : null;
};

function ownedRoot(executable, bootstrapTag, bootstrapSha256) {
  if (!path.isAbsolute(executable) || !SLOT_NAME.test(bootstrapTag ?? '') || !sha256.test(bootstrapSha256 ?? ''))
    throw Error('卸载请求缺少原安装身份。');
  const root = path.dirname(path.dirname(executable));
  if (path.relative(executable, path.join(root, 'mcp', 'es-mcp-bridge.exe'))) throw Error('此卸载入口必须从所属安装目录运行。');
  return root;
}

function removePinned(file, stat, readonly = false) {
  const current = ordinary(file, false);
  if (current.nlink !== 1n || identity(current) !== identity(stat)) throw Error('原安装文件在移除前改变。');
  try {
    if (readonly && !(current.mode & 128n)) fs.chmodSync(file, 0o644);
    fs.unlinkSync(file);
  } catch (error) {
    if (readonly && !(current.mode & 128n)) {
      try { if (identity(ordinary(file, false)) === identity(stat)) fs.chmodSync(file, 0o444); } catch { /* Changed owner retained. */ }
    }
    throw error;
  }
  return allocatedBytes(current);
}

async function installationRegistration(file, root, channel) {
  const stat = optionalFile(file);
  if (!stat) return null;
  const snapshot = await checkedControl(path.dirname(file), path.basename(file), registrationLimit);
  const data = JSON.parse(snapshot.bytes.toString('utf8'));
  if (data?.schema !== 1 || Object.keys(data).length !== 3 || !path.isAbsolute(data.installRoot ?? '') ||
      path.relative(root, data.installRoot) || data.channel !== channel || identity(ordinary(file, false)) !== identity(stat)) {
    throw Error('此共享根记录归属不明，已保留。');
  }
  return { stat, snapshot };
}

async function registeredRootRetirement(root, authority, sharedDataRoot) {
  const metadata = path.join(sharedDataRoot, '.es-storage-data');
  const name = createHash('sha256').update(path.resolve(root).toLowerCase()).digest('hex') + '.json';
  const file = path.join(metadata, 'installs', name);
  if (!optionalFile(file)) return;
  const release = await tryAcquireStorageMutation(sharedDataRoot);
  if (!release) throw Object.assign(Error('共享数据登记正在维护，已保留。'), { code: 'EBUSY' });
  try {
    const active = await installationRegistration(file, root, authority.channel);
    if (!active) { await release(); return; }
    const retiredFolder = path.join(metadata, 'retired-installs');
    const retired = path.join(retiredFolder, name);
    const previous = (await installationRegistration(retired, root, authority.channel))?.snapshot ?? null;
    return { release, async finalize() {
      await sameFile(file, active.snapshot, fs.promises, registrationLimit);
      ordinary(metadata, true);
      try { fs.mkdirSync(retiredFolder, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      ordinary(retiredFolder, true);
      const parent = await directoryIdentity(retiredFolder, fs.promises);
      // Publish the exact active bytes before unlinking their active name. A
      // retry after publication can verify and reuse the existing proof.
      const published = previous?.bytes.equals(active.snapshot.bytes) ? previous :
        await atomicWrite(retired, active.snapshot.bytes, previous, parent, fs.promises, registrationLimit);
      await sameFile(retired, published, fs.promises, registrationLimit);
      if (ordinary(retired, false).nlink !== 1n) throw Error('此共享根退休记录经过硬链接。');
      await sameFile(file, active.snapshot, fs.promises, registrationLimit);
      removePinned(file, active.stat);
    } };
  } catch (error) { await release(); throw error; }
}

function removeEmpty(folder) {
  try {
    ordinary(folder, true);
    if (!fs.readdirSync(folder).length) fs.rmdirSync(folder);
  } catch { /* A directory with another owner remains. */ }
}

function optionalFile(file) {
  try { return ordinary(file, false); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

async function updateStageInventory(folder, authority, retired) {
  ordinary(folder, true);
  const envelopeFile = path.join(folder, MANIFEST_FILE);
  if (!optionalFile(envelopeFile)) {
    if (retired) throw Error('退出更新阶段缺少签名清单。');
    return capture(folder, [], { allowEmpty: true });
  }
  const envelope = await checkedControl(folder, MANIFEST_FILE, ENVELOPE_LIMIT);
  const manifest = verifyLayeredManifestForInstall(envelope.bytes, authority);
  if (manifest.requiresInstaller || !manifest.layers?.length || (retired && slotName(manifest) !== retired))
    throw Error('退出更新阶段与签名清单身份不符。');
  if (optionalFile(path.join(folder, leaseFile)) && probeLease(folder) !== 'idle') throw Error('更新暂存仍在使用。');
  const members = manifest.layers.flatMap(layer => layer.files);
  // A cancelled extraction can leave incomplete bytes at signed paths. The
  // signed envelope covers their names and bounds, and inventory pins their inodes.
  return capture(folder, [
    ...(retired ? members : members.map(file => ({ path: file.path, bytes: file.bytes, allowTruncated: true }))),
    { path: MANIFEST_FILE, bytes: envelope.bytes.length, sha256: envelope.sha256, requiredOnPartial: true, removeLast: true },
    { path: leaseFile, bytes: 0, optional: true },
    ...(retired ? [] : manifest.layers.map(layer => ({ path: `.es-wave-archive-${layer.id}.zip`, bytes: layer.bytes,
      optional: true, allowTruncated: true }))),
  ], { partial: true, allowPortableTemporary: !retired });
}

async function updatePartInventory(folder, name) {
  const part = optionalFile(path.join(folder, name));
  const receiptName = name + '.json';
  const receipt = optionalFile(path.join(folder, receiptName));
  if ((!receipt && part?.size !== 0n) || (part && part.nlink !== 1n)) throw Error('缓存缺少更新凭证。');
  const members = part ? [{ path: name, bytes: Number(part.size) }] : [];
  if (receipt) {
    const checked = await checkedControl(folder, receiptName, UPDATE_PART_RECEIPT_LIMIT);
    const owner = parseUpdatePartReceipt(checked.bytes, name.slice(0, 64));
    if (part && part.size > BigInt(owner.bytes)) throw Error('缓存长度与更新记录不符。');
    members.push({ path: receiptName, bytes: checked.bytes.length, sha256: checked.sha256, removeLast: true });
  }
  for (const item of members) {
    const handle = fs.openSync(path.join(folder, item.path), 'r+');
    fs.closeSync(handle);
  }
  return capture(folder, members, { entriesOnly: true });
}

async function removeOwnedUpdateCache(root, slotsRoot, authority, result) {
  const preserve = target => result.preservedUpdateCache.push(path.relative(root, target));
  async function remove(target, getInventory, report = target) {
    try {
      const inventory = await getInventory();
      await validateHashes(target, inventory);
      const current = await getInventory();
      if (current.fingerprint !== inventory.fingerprint) throw Error('更新缓存身份变更。');
      const outcome = await removeInventory(target, inventory);
      result.allocatedBytes += outcome.removedBytes;
      if (outcome.errors.length) preserve(report);
    } catch { preserve(report); }
  }
  for (const name of fs.readdirSync(root).filter(name => /^\.wave-/i.test(name)).sort()) preserve(path.join(root, name));
  if (!slotsRoot) return;
  for (const name of fs.readdirSync(slotsRoot).filter(name => /^(?:\.wave-|\.es-uninstall-)/i.test(name)).sort()) {
    const folder = path.join(slotsRoot, name);
    if (name === '.wave-downloads') {
      let entries;
      try { ordinary(folder, true); entries = fs.readdirSync(folder).sort(); }
      catch { preserve(folder); continue; }
      const parts = new Set();
      for (const entry of entries) {
        if (updatePartName.test(entry)) parts.add(entry.replace(/\.json$/, ''));
        else preserve(path.join(folder, entry));
      }
      for (const part of parts) await remove(folder, () => updatePartInventory(folder, part), path.join(folder, part));
      removeEmpty(folder);
    } else {
      const retired = retiredUpdateStageName.exec(name)?.[1];
      if (updateStageName.test(name) || SLOT_NAME.test(retired ?? '')) await remove(folder, () => updateStageInventory(folder, authority, retired));
      else preserve(folder);
    }
  }
}

async function removeOwnedControls(root, authority, manifests, result) {
  const files = manifests.flatMap(manifest => manifest.layers.flatMap(layer => layer.files));
  const licenseHashes = new Set(files.filter(row => row.path === 'LICENSE.txt').map(row => row.sha256));
  const candidates = new Map();
  const tryPin = async (relative, limit, matches, readonly = false) => {
    const file = path.join(root, relative);
    try {
      const stat = ordinary(file, false), record = await checkedControl(path.dirname(file), path.basename(file), limit);
      if (matches(record)) candidates.set(relative, { file, stat, readonly });
      else result.preservedControls.push(relative);
    } catch (error) { if (error.code !== 'ENOENT') result.preservedControls.push(relative); }
  };
  await tryPin('Ester-Studio.exe', 16 * 1024 * 1024, row => row.sha256 === authority.manifest.bootstrapSha256);
  await tryPin('LICENSE.txt', 256 * 1024, row => licenseHashes.has(row.sha256), true);
  await tryPin('installed-layout.ini', 64 * 1024, () => JSON.stringify(readInstalledSettings(root, fs)) === JSON.stringify(authority.settings));
  for (const name of ['active-slot.txt', '.es-wave-last-healthy.txt', '.es-wave-previous-healthy.txt', '.es-wave-last-rollback.txt']) {
    await tryPin(name, 128, row => tagRecord(row.bytes));
  }
  let trial;
  await tryPin('update-trial.txt', 1024, row => {
    const match = /^([a-f0-9]{32})\r?\n([^\r\n]+)\r?\n([^\r\n]+)\r?\n$/.exec(decode(row.bytes));
    if (!match || !SLOT_NAME.test(match[2]) || !SLOT_NAME.test(match[3]) || match[2] === match[3]) return false;
    trial = match[1];
    return true;
  });
  if (trial) await tryPin(`.es-wave-${trial}.verdict`, 32, row => /^(?:healthy|failed)(?:\r?\n)?$/.test(decode(row.bytes)));
  await tryPin(READY_FILE, ENVELOPE_LIMIT, row => !verifyLayeredManifestForInstall(row.bytes, authority).requiresInstaller);
  for (const [name, channel] of [[trustFile, authority.channel], [stableTrustFile, 'stable']]) {
    if (name === stableTrustFile && authority.channel !== 'beta') continue;
    const expected = authority.manifest.layers.flatMap(layer => layer.files).find(row => row.path ===
      `runtime/resources/app/desktop/${channel === 'stable' ? 'update-package-trust.json' : 'update-beta-trust.json'}`);
    await tryPin(name, 64 * 1024, row => expected?.sha256 === row.sha256);
  }
  await tryPin(bootstrapFile, ENVELOPE_LIMIT, row => row.sha256 === authority.bootstrapSha256);
  const addons = new Set(files.filter(row => row.path === 'runtime/resources/app/desktop/es-mcp-dpapi.node').map(row => row.sha256));
  for (const sha of addons) await tryPin(`mcp/native/es-mcp-dpapi-${sha}.node`, 16 * 1024 * 1024, row => row.sha256 === sha);
  for (const [relative, { file, stat, readonly }] of candidates) {
    try {
      result.allocatedBytes += removePinned(file, stat, readonly);
      result.removedControls.push(relative);
    } catch { result.preservedControls.push(relative); }
  }
  removeEmpty(path.join(root, 'mcp', 'native'));
}

async function retireObsoleteStaged(executable, bootstrapTag, bootstrapSha256) {
  const root = ownedRoot(executable, bootstrapTag, bootstrapSha256);
  const authority = await readUninstallAuthority(root, executable, bootstrapTag, bootstrapSha256);
  const release = await tryAcquireStorageReclaim(root);
  if (!release) return { status: 'busy' };
  try {
    const activePointer = await checkedControl(root, 'active-slot.txt', 128);
    const active = tagRecord(activePointer.bytes);
    const slots = resolveInstalledSlotsRoot(root, fs);
    if (!slots || active !== bootstrapTag) throw Error('新安装槽身份尚未确认。');
    const current = await checkedControl(path.join(slots, active), MANIFEST_FILE, ENVELOPE_LIMIT);
    const activeManifest = verifyLayeredManifestForInstall(current.bytes, authority);
    if (slotName(activeManifest) !== active || current.sha256 !== authority.bootstrapSha256) throw Error('新安装槽签名不一致。');
    try {
      const file = path.join(root, READY_FILE), old = ordinary(file, false);
      const prepared = await checkedControl(root, READY_FILE, ENVELOPE_LIMIT);
      const staged = verifyLayeredManifestForInstall(prepared.bytes, authority);
      if (staged.requiresInstaller || staged.channel !== activeManifest.channel || isNewerLayeredRelease(staged, activeManifest) ||
        (slotName(staged) === active && prepared.sha256 !== current.sha256)) return { status: 'retained' };
      if ((await checkedControl(root, 'active-slot.txt', 128)).identity !== activePointer.identity) return { status: 'retained' };
      removePinned(file, old);
      return { status: 'retired', slot: slotName(staged) };
    } catch (error) { return { status: error.code === 'ENOENT' ? 'absent' : 'retained' }; }
  } finally { await release(); }
}

/** Only the installed bridge's own root can be passed to Win32 uninstall. */
async function uninstallOwnedSlots(executable, bootstrapTag, bootstrapSha256) {
  const root = ownedRoot(executable, bootstrapTag, bootstrapSha256);
  const rootStat = ordinary(root, true);
  const authority = await readUninstallAuthority(root, executable, bootstrapTag, bootstrapSha256);
  const release = await tryAcquireStorageReclaim(root);
  const result = { status: 'complete', removed: [], preserved: [], removedControls: [], preservedControls: [], preservedUpdateCache: [], allocatedBytes: 0 };
  if (!release) return { ...result, status: 'busy' };
  const registry = [];
  let rootCleaned = false;
  async function prepareRegistry() {
    for (const dataRoot of new Set([authority.settings.sharedDataRoot, path.join(root, 'state')])) {
      const candidate = await registeredRootRetirement(root, authority, dataRoot);
      if (candidate) registry.push(candidate);
    }
  }
  async function finishRoot(manifests, slotsRoot) {
    await removeOwnedUpdateCache(root, slotsRoot, authority, result);
    for (const entry of registry) await entry.finalize();
    await removeOwnedControls(root, authority, manifests, result);
    rootCleaned = true;
  }
  try {
    const slotsRoot = resolveInstalledSlotsRoot(root, fs);
    if (!slotsRoot) {
      try { await prepareRegistry(); }
      catch (error) { if (busy(error)) return { ...result, status: 'busy' }; throw error; }
      await finishRoot([authority.manifest]);
      return result;
    }
    const selected = [];
    const tags = fs.readdirSync(slotsRoot).filter(name => SLOT_NAME.test(name)).sort();
    for (const tag of tags) {
      const slot = path.join(slotsRoot, tag);
      try { ordinary(slot, true); }
      catch { result.preserved.push(tag); continue; }
      const lease = probeLease(slot);
      if (lease === 'busy') return { ...result, status: 'busy', busySlot: tag };
      if (lease !== 'idle') { result.preserved.push(tag); continue; }
      try {
        const envelope = await checkedControl(slot, MANIFEST_FILE, ENVELOPE_LIMIT);
        const manifest = verifyLayeredManifestForInstall(envelope.bytes, authority);
        if (slotName(manifest) !== tag || manifest.requiresInstaller || !manifest.layers?.length ||
            tag === bootstrapTag && envelope.sha256 !== authority.bootstrapSha256) throw Error('程序槽身份与安装不符。');
        const members = [...manifest.layers.flatMap(layer => layer.files), { path: leaseFile, bytes: 0 },
          { path: MANIFEST_FILE, bytes: envelope.bytes.length, sha256: envelope.sha256, removeLast: true }];
        selected.push({ tag, slot, members, manifest });
      } catch { result.preserved.push(tag); }
    }

    const verified = [];
    for (const entry of selected) {
      const { tag, slot, members } = entry;
      let inventory;
      try {
        inventory = await capture(slot, members);
        await validateHashes(slot, inventory);
        if ((await capture(slot, members)).fingerprint !== inventory.fingerprint) throw Error('程序槽在核验期间更改。');
      } catch (error) {
        if (busy(error)) return { ...result, status: 'busy', busySlot: tag };
        result.preserved.push(tag);
        continue;
      }
      verified.push({ ...entry, inventory });
    }

    const stillRoot = ordinary(root, true);
    const stillSlots = resolveInstalledSlotsRoot(root, fs);
    if (rootStat.dev !== stillRoot.dev || rootStat.ino !== stillRoot.ino || !stillSlots || path.relative(slotsRoot, stillSlots)) {
      throw Error('卸载时安装目录身份变更。');
    }
    for (const tag of tags) {
      if (probeLease(path.join(slotsRoot, tag)) === 'busy') return { ...result, status: 'busy', busySlot: tag };
    }
    if (!result.preserved.length) {
      try { await prepareRegistry(); }
      catch (error) { if (busy(error)) return { ...result, status: 'busy' }; throw error; }
    }

    // Moving all verified slots out of the launcher's namespace before the
    // first unlink keeps this phase reversible if an app starts racing us.
    const fenced = [];
    let runningTag;
    try {
      for (const entry of verified) {
        const { tag, slot, inventory } = entry;
        runningTag = tag;
        if (probeLease(slot) !== 'idle' || identity(ordinary(slot, true)) !== identity(inventory.rootStat)) {
          throw Object.assign(Error('程序槽在卸载前变更。'), { code: 'EBUSY' });
        }
        const quarantine = path.join(slotsRoot, `.es-uninstall-${tag}-${randomUUID()}`);
        fs.renameSync(slot, quarantine);
        fenced.push({ ...entry, quarantine });
        if (identity(ordinary(quarantine, true)) !== identity(inventory.rootStat)) throw Error('卸载时程序槽身份变更。');
      }
    } catch (error) {
      for (const { slot, quarantine, inventory } of fenced.reverse()) {
        if (fs.existsSync(slot) || identity(ordinary(quarantine, true)) !== identity(inventory.rootStat)) throw error;
        fs.renameSync(quarantine, slot);
      }
      if (busy(error)) return { ...result, status: 'busy', busySlot: runningTag };
      throw error;
    }

    for (const { tag, inventory, quarantine } of fenced) {
      const outcome = await removeInventory(quarantine, inventory);
      result.allocatedBytes += outcome.removedBytes;
      if (outcome.errors.length) throw Error(`程序槽 ${tag} 仍有文件保留。${outcome.errors.join('、')}`);
      result.removed.push(tag);
    }
    if (result.preserved.length) return { ...result, status: 'partial' };
    // The bridge itself is still running and will be removed by Setup after this process exits.
    await finishRoot([authority.manifest, ...verified.map(entry => entry.manifest)], slotsRoot);
    removeEmpty(slotsRoot);
    return result;
  } finally {
    for (const item of registry.reverse()) await item.release();
    await release();
    if (rootCleaned) removeEmpty(path.join(root, '.es-storage-activity'));
  }
}

module.exports = { uninstallOwnedSlots, retireObsoleteStaged };
