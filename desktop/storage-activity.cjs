'use strict';

const { randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
// Electron's fs exposes .asar files as directories. Storage locks and
// destructive inventories always address ordinary on-disk filesystem entries.
const fs = process.versions.electron ? require('original-fs') : require('node:fs');
const path = require('node:path');
const { storageOwnerIdentity, ownerState } = require('./storage-owner-identity.cjs');

const activityName = '.es-storage-activity';
const marker = /^(mutate|reclaim)-(\d+)-[a-f0-9-]{36}$/;
const ownedMarkers = new Map();
const rootContains = (root, location) => {
  const relative = path.relative(root, location);
  return !relative || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..');
};
const overlap = (left, right) => rootContains(left, right) || rootContains(right, left);
const comparable = location => process.platform === 'win32'
  ? location.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
  : location;

function ordinary(location, directory) {
  const local = comparable(location);
  const stat = fs.lstatSync(local, { bigint: true });
  if (!(directory ? stat.isDirectory() : stat.isFile())
      || path.relative(path.resolve(local), comparable(fs.realpathSync.native(local)))) {
    throw new Error('存储路径经过链接或已变更。');
  }
  return stat;
}

function activityDirectory(root) {
  ordinary(root, true);
  const directory = path.join(root, activityName);
  try { fs.mkdirSync(directory, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  ordinary(directory, true);
  return directory;
}

const stamp = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');

function readMarker(file, pid) {
  const stat = ordinary(file, false);
  if (stat.nlink !== 1n || stat.size > 65536n) return {};
  if (stat.size === 0n) {
    // Legacy markers had no origin host. Do not infer their age on UNC roots.
    return path.parse(comparable(file)).root.startsWith('\\\\') ? {} : {
      legacyFileTimeMs: Math.max(Number(stat.birthtimeMs), Number(stat.mtimeMs)), stat };
  }
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (record?.schema !== 1 || record.pid !== pid || stamp(ordinary(file, false)) !== stamp(stat)) return {};
  const root = path.dirname(path.dirname(file));
  const scopes = Array.isArray(record.scopes) && record.scopes.length && record.scopes.every(location =>
    typeof location === 'string' && path.isAbsolute(location) && rootContains(root, location))
    ? record.scopes : undefined;
  const legacyFileTimeMs = !record.ownerIdentity && !path.parse(comparable(file)).root.startsWith('\\\\')
    ? Math.max(Number(stat.birthtimeMs), Number(stat.mtimeMs)) : undefined;
  return { ownerIdentity: record.ownerIdentity, stat, scopes, legacyFileTimeMs };
}

async function activeMarkers(directory, roles, except, reclaimDead = false) {
  const entries = (await fs.promises.readdir(directory)).flatMap(name => {
    const match = marker.exec(name);
    if (!match || name === except || !roles.includes(match[1])) return [];
    const [, role, raw] = match, pid = Number(raw), file = path.join(directory, name);
    let record;
    try { record = readMarker(file, pid); }
    catch (error) {
      if (error.code === 'ENOENT') return [];
    }
    return [{ ...record, pid, file, role }];
  });
  if (!entries.length) return [];
  const foreign = entries.filter(entry => ownedMarkers.get(entry.file) !== (entry.stat && stamp(entry.stat)));
  const snapshot = foreign.length ? await storageOwnerIdentity.snapshot(foreign.map(entry => entry.pid)) : null;
  return entries.flatMap(entry => {
    try {
      const current = ordinary(entry.file, false);
      if (!entry.stat || stamp(entry.stat) !== stamp(current)) return [{ role: entry.role }];
      if (ownedMarkers.get(entry.file) === stamp(current) || ownerState(entry, snapshot) !== 'dead') return [entry];
      if (reclaimDead) fs.unlinkSync(entry.file);
      return [];
    } catch (error) { return error.code === 'ENOENT' ? [] : [{ role: entry.role }]; }
  });
}

async function hasStorageMutation(root) {
  try {
    ordinary(root, true);
    const directory = path.join(root, activityName);
    try { ordinary(directory, true); }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    return (await activeMarkers(directory, ['mutate'])).some(entry => !entry.scopes);
  } catch { return true; }
}

async function acquire(root, role, { scopes, signal, resolvingPaths = false } = {}) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) return null;
  let release;
  try {
    const ownerIdentity = await storageOwnerIdentity.current();
    signal?.throwIfAborted();
    const directory = activityDirectory(root);
    const name = role + '-' + process.pid + '-' + randomUUID();
    const file = path.join(directory, name);
    const contents = ownerIdentity || scopes ? JSON.stringify({ schema: 1, pid: process.pid, ownerIdentity, scopes }) : '';
    fs.writeFileSync(file, contents, { flag: 'wx', mode: 0o600 });
    const identity = ordinary(file, false);
    ownedMarkers.set(file, stamp(identity));
    release = () => {
      ownedMarkers.delete(file);
      try {
        const found = ordinary(file, false);
        if (found.dev === identity.dev && found.ino === identity.ino) fs.unlinkSync(file);
      } catch { /* Missing and stale activity markers do not authorize deletion. */ }
    };
    // Announce before observing conflicts. A later admission must observe our
    // marker, even if we have already observed an otherwise idle directory.
    const roles = role === 'reclaim' ? ['reclaim', 'mutate'] : ['reclaim'];
    const conflicts = async () => (await activeMarkers(directory, roles, name, true)).some(entry =>
      !entry.scopes || !resolvingPaths && (!scopes || scopes.some(target => entry.scopes.some(pinned => overlap(target, pinned)))));
    const deadline = performance.now() + 2500;
    while (await conflicts()) {
      if (!signal || performance.now() >= deadline) {
        release();
        return null;
      }
      await sleep(50, null, { signal });
    }
    signal?.throwIfAborted();
    return release;
  } catch {
    release?.();
    signal?.throwIfAborted();
    return null;
  }
}

function tryAcquireStorageMutation(root, options) { return acquire(root, 'mutate', options); }
function tryAcquireStorageReclaim(root, scopes, signal) { return acquire(root, 'reclaim', { scopes, signal }); }

async function holdStoragePaths(root, locations, signal) {
  const scopes = [...new Set(locations.filter(location => typeof location === 'string' && path.isAbsolute(location))
    .map(location => path.resolve(comparable(location))).filter(location => rootContains(root, location)))].sort();
  // The resolving marker lets an existing scoped reclaim yield at a safe
  // boundary. Do not use the selected NET files until their own pin is granted.
  return scopes.length ? acquire(root, 'mutate', { scopes, signal }) : () => {};
}

async function heldStoragePaths(root) {
  try {
    ordinary(root, true);
    const directory = path.join(root, activityName);
    try { ordinary(directory, true); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    return (await activeMarkers(directory, ['mutate'])).flatMap(entry => entry.scopes ?? []);
  } catch { return [root]; }
}

module.exports = { physicalFs: fs, hasStorageMutation, ordinary, holdStoragePaths, heldStoragePaths, tryAcquireStorageMutation, tryAcquireStorageReclaim };
