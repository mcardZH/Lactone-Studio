'use strict';

const { randomUUID } = require('node:crypto');
const { lstat, mkdir, readFile, readdir, realpath, rmdir, unlink, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { portableMember } = require('./net-install-paths.cjs');

const journal = '.owner.json';
const finished = '.finished';
const transactionName = /^tx-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const helperName = /^\.helper-([1-9][0-9]*)$/;

async function ordinary(location, directory) {
  const stat = await lstat(location);
  if ((directory ? !stat.isDirectory() : !stat.isFile())
      || path.relative(path.resolve(location), await realpath(location))) {
    throw new Error('NET 临时目录包含非普通路径。');
  }
  return stat;
}

function exists(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

function leafNames(artifacts, viewKey, viewNames) {
  const result = artifacts.flatMap(artifact => {
    const staging = 'component-' + artifact.key;
    return [artifact.key + '.download', staging + '/.component.json',
      ...artifact.members.map(member => staging + '/' + member.target)];
  });
  if (viewKey) result.push(...viewNames.map(name => 'model-' + viewKey.slice(0, 20) + '/' + name));
  return [...new Set(result)].sort();
}

async function createNetTransaction(root, names) {
  const downloads = path.join(root, 'downloads');
  await mkdir(downloads).catch(error => { if (error.code !== 'EEXIST') throw error; });
  await ordinary(downloads, true);
  const id = 'tx-' + randomUUID();
  const dir = path.join(downloads, id);
  await mkdir(dir);
  await writeFile(path.join(dir, journal), JSON.stringify({ schema: 1, id, pid: process.pid, names }), { flag: 'wx' });
  return dir;
}

async function pinNetHelper(transaction, pid) {
  if (!transaction || !Number.isSafeInteger(pid) || pid <= 0) return null;
  const file = path.join(transaction, '.helper-' + pid);
  await writeFile(file, path.basename(transaction), { flag: 'wx' });
  return file;
}

async function inspected(dir, id) {
  await ordinary(dir, true);
  const owner = path.join(dir, journal);
  if ((await ordinary(owner, false)).size > 16 * 1024 * 1024) throw new Error('NET 临时清单过大。');
  const data = JSON.parse(await readFile(owner, 'utf8'));
  if (data.schema !== 1 || data.id !== id || !Number.isSafeInteger(data.pid) || data.pid <= 0
      || !Array.isArray(data.names)) throw new Error('NET 临时清单身份无效。');
  const closed = await ordinary(path.join(dir, finished), false)
    .then(() => readFile(path.join(dir, finished), 'utf8'), () => '') === id;
  if (!closed && exists(data.pid)) return { active: true };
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
      if (helper && entry.isFile() && (await ordinary(file, false)).size === id.length
          && await readFile(file, 'utf8') === id) {
        if (exists(Number(helper[1]))) return false;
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

function byteCount(stat) {
  // Removing an extra hardlink leaves its shared component bytes on disk.
  return stat.nlink === 1 ? stat.size : 0;
}

async function netTemporaryStorage(root, clear = false, only = null, activeDirectories) {
  let tempBytes = 0, removedBytes = 0, skippedActive = false;
  const downloads = path.join(root, 'downloads');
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
  await writeFile(path.join(dir, finished), path.basename(dir), { flag: 'wx' });
}

module.exports = { createNetTransaction, finishNetTransaction, leafNames, netTemporaryStorage, pinNetHelper };
