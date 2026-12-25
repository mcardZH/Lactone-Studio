'use strict';

const { randomUUID } = require('node:crypto');
const { lstat, mkdir, readFile, readdir, realpath, rmdir, unlink, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { ordinaryPathSpelling, portableMember } = require('./net-install-paths.cjs');
const { storageOwnerIdentity, ownerState } = require('./storage-owner-identity.cjs');

const journal = '.owner.json';
const finished = '.finished';
const transactionName = /^(?:t-[a-f0-9]{12}|tx-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;
const helperName = /^\.helper-([1-9][0-9]*)$/;

async function ordinary(location, directory) {
  const pathname = ordinaryPathSpelling(location);
  const stat = await lstat(pathname);
  if ((directory ? !stat.isDirectory() : !stat.isFile())
      || path.relative(pathname, ordinaryPathSpelling(await realpath(pathname)))) {
    throw new Error('NET 临时目录包含非普通路径。');
  }
  return stat;
}

const componentStageName = key => 'c-' + key.slice(0, 16);
const bytecodeStageName = key => 'b-' + key.slice(0, 16);

async function ownerIsDead(record, stat, location) {
  const knownLocal = process.platform !== 'win32' || !ordinaryPathSpelling(location).startsWith('\\\\');
  if (!record.ownerIdentity && !knownLocal) return false;
  if (storageOwnerIdentity.classify) {
    return await storageOwnerIdentity.classify({ ...record,
      legacyFileTimeMs: Math.max(stat.birthtimeMs, stat.mtimeMs) }) === 'dead';
  }
  return ownerState(record, await storageOwnerIdentity.snapshot([record.pid])) === 'dead';
}

function leafNames(artifacts, viewKey, viewNames) {
  const result = artifacts.flatMap(artifact => {
    const staging = componentStageName(artifact.key);
    return [artifact.key + '.download', ...(artifact.sha256 ? [artifact.sha256 + '.src'] : []), staging + '/.component.json',
      ...artifact.members.map(member => staging + '/' + member.target)];
  });
  if (viewKey) result.push(...viewNames.map(name => 'model-' + viewKey.slice(0, 20) + '/' + name));
  return [...new Set(result)].sort();
}

async function createNetTransaction(root, names) {
  const downloads = path.join(root, 'downloads');
  await mkdir(path.toNamespacedPath(downloads)).catch(error => { if (error.code !== 'EEXIST') throw error; });
  await ordinary(downloads, true);
  const id = 't-' + randomUUID().replaceAll('-', '').slice(0, 12);
  const dir = path.join(downloads, id);
  const native = path.toNamespacedPath(dir);
  await mkdir(native);
  await writeFile(path.join(native, journal), JSON.stringify({ schema: 1, id, pid: process.pid,
    ownerIdentity: await storageOwnerIdentity.current(), names }), { flag: 'wx' });
  return dir;
}

async function pinNetHelper(transaction, pid) {
  if (!transaction || !Number.isSafeInteger(pid) || pid <= 0) return null;
  const file = path.join(path.toNamespacedPath(transaction), '.helper-' + pid);
  const snapshot = await storageOwnerIdentity.snapshot([pid]);
  const child = snapshot?.processes?.find(row => row.pid === pid && row.status === 'alive');
  const ownerIdentity = child?.creationFileTime && { hostId: snapshot.hostId, bootId: snapshot.bootId,
    creationFileTime: child.creationFileTime };
  await writeFile(file, JSON.stringify({ id: path.basename(transaction), pid, ownerIdentity }), { flag: 'wx' });
  return file;
}

async function inspected(dir, id) {
  await ordinary(dir, true);
  const owner = path.join(dir, journal);
  const ownerStat = await ordinary(owner, false);
  if (ownerStat.size > 16 * 1024 * 1024) throw new Error('NET 临时清单过大。');
  const data = JSON.parse(await readFile(owner, 'utf8'));
  if (data.schema !== 1 || data.id !== id || !Number.isSafeInteger(data.pid) || data.pid <= 0
      || !Array.isArray(data.names)) throw new Error('NET 临时清单身份无效。');
  const closed = await ordinary(path.join(dir, finished), false)
    .then(() => readFile(path.join(dir, finished), 'utf8'), () => '') === id;
  if (!closed && !await ownerIsDead(data, ownerStat, owner)) return { active: true };
  const allowed = new Set(data.names.map(portableMember));
  const parents = new Set();
  for (const name of allowed) {
    const parts = name.split('/');
    while (parts.length > 1) { parts.pop(); parents.add(parts.join('/')); }
  }
  const files = new Map();
  const helperPins = [];
  const directories = [];
  const unfamiliar = [];
  async function walk(relative) {
    const location = relative ? path.join(dir, relative) : dir;
    await ordinary(location, true);
    for (const entry of await readdir(location, { withFileTypes: true })) {
      const name = relative ? relative + '/' + entry.name : entry.name;
      const file = path.join(dir, name);
      const helper = relative ? null : helperName.exec(entry.name);
      if (!relative && [journal, finished].includes(entry.name) && entry.isFile()) continue;
      if (helper && entry.isFile()) {
        const stat = await ordinary(file, false);
        if (stat.size > 8192) { unfamiliar.push(file); continue; }
        const data = await readFile(file, 'utf8');
        const pid = Number(helper[1]);
        let owner = data === id ? { pid, id } : undefined;
        if (!owner) {
          try { owner = JSON.parse(data); } catch { /* Unrecognized markers remain on disk. */ }
        }
        if (owner?.id !== id || owner.pid !== pid) { unfamiliar.push(file); continue; }
        if (!await ownerIsDead(owner, stat, file)) return false;
        helperPins.push(file);
      } else if (entry.isDirectory() && parents.has(name)) {
        if (!(await walk(name))) return false;
        directories.push(file);
      } else if (entry.isFile() && allowed.has(name)) files.set(file, await ordinary(file, false));
      else unfamiliar.push(file);
    }
    return true;
  }
  if (!await walk('')) return { active: true };
  return { owner, files, helperPins, directories, unfamiliar, closed };
}

async function listNetArchiveLeases(root, digest) {
  if (!root || !/^[a-f0-9]{64}$/.test(digest)) return [];
  const downloads = path.join(root, 'downloads');
  try { await ordinary(downloads, true); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const name = digest + '.src';
  const results = [];
  for (const id of await readdir(downloads)) {
    if (!transactionName.test(id)) continue;
    const directory = path.join(downloads, id);
    const owner = path.join(directory, journal);
    const source = path.join(directory, name);
    try {
      await ordinary(directory, true);
      await ordinary(source, false);
      if ((await ordinary(owner, false)).size > 16 * 1024 * 1024) continue;
      const record = JSON.parse(await readFile(owner, 'utf8'));
      if (record.schema === 1 && record.id === id && Array.isArray(record.names) && record.names.includes(name)) results.push(source);
    } catch { /* Incomplete or unfamiliar ownership cannot publish a candidate. */ }
  }
  return results;
}

function byteCount(stat) {
  // Removing an extra hardlink leaves its shared component bytes on disk.
  return stat.nlink === 1 ? stat.size : 0;
}

async function netTemporaryStorage(root, clear = false, only = null, activeDirectories) {
  let tempBytes = 0, removedBytes = 0, skippedActive = false;
  const downloads = path.join(path.toNamespacedPath(root), 'downloads');
  let entries;
  try {
    await ordinary(downloads, true);
    entries = await readdir(downloads, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { tempBytes, removedBytes, skippedActive };
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !transactionName.test(entry.name) || only && entry.name !== only) continue;
    if (activeDirectories?.has(entry.name)) { skippedActive=true; continue; }
    const dir = path.join(downloads, entry.name);
    // Unidentified older or manually modified directories remain available.
    const state = await inspected(dir, entry.name).catch(() => null);
    if (!state) continue;
    if (state.active) { skippedActive = true; continue; }
    for (const [file, original] of state.files) {
      if (!clear) { tempBytes += byteCount(original); continue; }
      try {
        const observed = await ordinary(file, false);
        if (observed.ino !== original.ino || observed.dev !== original.dev || observed.size !== original.size
            || observed.mtimeMs !== original.mtimeMs || observed.ctimeMs !== original.ctimeMs) {
          tempBytes += byteCount(observed);
          continue;
        }
        await unlink(file);
        removedBytes += byteCount(observed);
      } catch (error) {
        if (error.code !== 'ENOENT') tempBytes += byteCount(original);
      }
    }
    if (clear && !state.unfamiliar.length) {
      for (const subdirectory of state.directories) {
        await ordinary(subdirectory, true).then(() => rmdir(subdirectory)).catch(() => {});
      }
      const remaining = await readdir(dir).catch(() => []);
      const allowedMarkers = new Set([journal, finished, ...state.helperPins.map(pin => path.basename(pin))]);
      if (remaining.every(name => allowedMarkers.has(name))) {
        for (const marker of remaining) {
          const file = path.join(dir, marker);
          await ordinary(file, false).then(() => unlink(file)).catch(() => {});
        }
        await rmdir(dir).catch(() => {});
      }
    }
  }
  return { tempBytes, removedBytes, skippedActive };
}

async function finishNetTransaction(dir) {
  // Called after the last helper has exited and no new work will target this transaction.
  await writeFile(path.join(path.toNamespacedPath(dir), finished), path.basename(dir), { flag: 'wx' });
}

async function listStorageTransactions(root) {
  const downloads = path.join(root, 'downloads');
  try { await ordinary(downloads, true); }
  catch { return []; }
  const results = [];
  for (const name of await readdir(path.toNamespacedPath(downloads))) {
    if (!transactionName.test(name)) continue;
    const dir = path.join(downloads, name);
    const state = await inspected(path.toNamespacedPath(dir), name).catch(() => null);
    if (!state || state.active || state.unfamiliar.length) continue;
    // Keep the owner's expected entries so a directory containing only
    // already-removed members is still recoverable after interruption.
    const owner = JSON.parse(await readFile(state.owner, 'utf8'));
    const members = [...new Set(owner.names)].map(member => ({ path: member, optional: true }));
    members.push({ path: journal, removeLast: true }, { path: finished, optional: true });
    members.push(...state.helperPins.map(file => ({ path: path.basename(file), optional: true })));
    results.push({ kind: 'temp-downloads', path: dir, members, independent: true,
      label: '已停止的 NET 安装事务', detail: '仅包含安装器登记的临时文件，可续传的数据另行保留。' });
  }
  return results;
}

module.exports = { createNetTransaction, finishNetTransaction, leafNames, listStorageTransactions, listNetArchiveLeases, netTemporaryStorage,
  pinNetHelper, transactionName, componentStageName, bytecodeStageName };
