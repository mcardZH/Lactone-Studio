'use strict';

const { createHash } = require('node:crypto');
const path = require('node:path');
const { setImmediate: yieldTurn } = require('node:timers/promises');
const { physicalFs: fs } = require('./storage-activity.cjs');

const safePart = name => typeof name === 'string' && name && name !== '.' && name !== '..' &&
  !/[<>:"/\\|?*\x00-\x1f]|[. ]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name);
const identity = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.birthtimeNs].join(':');
const contentProof = stat => [identity(stat), stat.ctimeNs, stat.nlink].join(':');
const keyOf = value => process.platform === 'win32' ? value.toLowerCase() : value;
const portableTemporary = /^\.portable-(?:write-probe-)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp$/;
const inventoryRootIdentity = (stat, entriesOnly = false) => entriesOnly
  ? [stat.dev, stat.ino, stat.birthtimeNs].join(':') : identity(stat);

function comparablePath(value) {
  return process.platform === 'win32'
    ? value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '') : value;
}

async function ordinaryFile(location, directory) {
  const local = comparablePath(location);
  const stat = await fs.promises.lstat(local, { bigint: true });
  if (!(directory ? stat.isDirectory() : stat.isFile())
      || path.relative(path.resolve(local), comparablePath(await fs.promises.realpath(local)))) {
    throw new Error('存储路径经过链接或已变更。');
  }
  return stat;
}

function inside(root, location) {
  if (typeof location !== 'string' || !path.isAbsolute(location)) return false;
  const relative = path.relative(comparablePath(root), comparablePath(location));
  return !!relative && relative.split(path.sep).every(safePart);
}

function expectedInventory(members) {
  const files = new Map();
  const directories = new Set(['']);
  for (const row of members) {
    const parts = typeof row.path === 'string' && row.path.split('/');
    if (!parts || !parts.every(safePart)) throw new Error('回收文件清单路径无效。');
    const member = keyOf(row.path);
    if (files.has(member)) throw new Error('回收文件清单包含重复路径。');
    files.set(member, row);
    for (let index = 1; index < parts.length; index++) directories.add(keyOf(parts.slice(0, index).join('/')));
  }
  return { files, directories };
}

async function capture(root, members, { partial = false, entriesOnly = false, allowEmpty = false,
  allowPortableTemporary = false, signal } = {}) {
  signal?.throwIfAborted();
  const itemStat = await fs.promises.lstat(root, { bigint: true });
  const directory = itemStat.isDirectory();
  const rootStat = await ordinaryFile(root, directory);
  const expected = expectedInventory(members);
  if (entriesOnly && (!directory || members.some(row => row.path.includes('/')))) {
    throw new Error('回收项必须是同一目录中的明确文件。');
  }
  const files = [];
  const directories = [];
  const seen = new Set();
  let visited = 0;
  async function visit(relative, stat) {
    signal?.throwIfAborted();
    if (++visited % 64 === 0) await yieldTurn();
    const file = relative ? path.join(root, ...relative.split('/')) : root;
    if (stat.isDirectory()) {
      if (!expected.directories.has(keyOf(relative))) throw new Error('存储项包含未登记目录。');
      directories.push({ relative, stat: await ordinaryFile(file, true) });
      for (const name of (await fs.promises.readdir(file)).sort()) {
        if (!safePart(name)) throw new Error('存储项包含不支持的文件名。');
        const child = relative ? relative + '/' + name : name;
        signal?.throwIfAborted();
        await visit(child, await fs.promises.lstat(path.join(file, name), { bigint: true }));
      }
      return;
    }
    const member = directory ? relative : path.basename(root);
    const parent = member.includes('/') ? member.slice(0, member.lastIndexOf('/')) : '';
    const generated = allowPortableTemporary && expected.directories.has(keyOf(parent)) && portableTemporary.test(path.posix.basename(member));
    const row = expected.files.get(keyOf(member)) ?? (generated ? {} : undefined);
    const interrupted = row?.allowTruncated && stat.size < BigInt(row.bytes);
    if (!stat.isFile() || !row || row.bytes !== undefined && stat.size !== BigInt(row.bytes) && !interrupted) {
      throw new Error('存储项内容与登记清单不符。');
    }
    const current = await ordinaryFile(file, false);
    if (contentProof(current) !== contentProof(stat) || generated && current.nlink !== 1n) throw new Error('存储项在读取时变更。');
    files.push({ relative, stat: current, sha256: interrupted ? undefined : row.sha256, removeLast: row.removeLast });
    seen.add(keyOf(member));
  }
  if (entriesOnly) {
    for (const row of members) {
      let stat;
      try { stat = await ordinaryFile(path.join(root, row.path), false); }
      catch (error) { if (row.optional && error.code === 'ENOENT') continue; throw error; }
      await visit(row.path, stat);
    }
  } else await visit('', rootStat);
  signal?.throwIfAborted();
  if (members.some(row => !row.optional && (!partial || row.requiredOnPartial) && !seen.has(keyOf(row.path)))) {
    throw new Error('存储项缺少登记文件。');
  }
  if (!files.length && !(allowEmpty && directory && directories.length === 1)) throw new Error('存储项没有登记文件。');
  const fingerprint = createHash('sha256');
  fingerprint.update(String(directory)).update(inventoryRootIdentity(rootStat, entriesOnly));
  for (const { relative, stat, sha256 } of files) {
    fingerprint.update(relative + '\0' + contentProof(stat) + ':' + (sha256 ?? '') + '\0');
  }
  return { directory, rootStat, files, directories, entriesOnly, fingerprint: fingerprint.digest('hex') };
}

function fileKey(stat) {
  return stat.ino === 0n ? null : stat.dev + ':' + stat.ino;
}

function allocatedBytes(stat) {
  return stat.blocks >= 0n ? Number(stat.blocks * 512n) : Number(stat.size);
}

function calculateBytes(entries, onlyReleasable) {
  const groups = new Map();
  for (const { inventory } of entries) {
    for (const { stat } of inventory.files) {
      const key = fileKey(stat);
      if (!key && onlyReleasable) continue;
      const groupKey = key ?? Symbol();
      const group = groups.get(groupKey) ?? { count: 0, bytes: allocatedBytes(stat), links: stat.nlink };
      group.count++;
      groups.set(groupKey, group);
    }
  }
  return [...groups.values()].reduce((sum, group) =>
    sum + (!onlyReleasable || BigInt(group.count) === group.links ? group.bytes : 0), 0);
}

async function validateHashes(root, inventory, { signal, onProgress } = {}) {
  for (const file of inventory.files) {
    signal?.throwIfAborted();
    if (!file.sha256) continue;
    const location = file.relative ? path.join(root, ...file.relative.split('/')) : root;
    if (contentProof(await ordinaryFile(location, false)) !== contentProof(file.stat)) throw new Error('存储项在验证前变更。');
    const source = await fs.promises.open(location, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const initial = await source.stat({ bigint: true });
      if (contentProof(initial) !== contentProof(file.stat) || !initial.isFile() ||
          contentProof(await ordinaryFile(location, false)) !== contentProof(initial)) throw new Error('存储项在验证期间变更。');
      const digest = createHash('sha256');
      for await (const part of source.createReadStream({ autoClose: false, signal })) {
        digest.update(part);
        onProgress?.({ bytes: part.length, files: 0 });
      }
      if (digest.digest('hex') !== file.sha256 || contentProof(await source.stat({ bigint: true })) !== contentProof(initial)) {
        throw new Error('存储项文件与受信清单不符。');
      }
      onProgress?.({ bytes: 0, files: 1 });
    } finally { await source.close(); }
  }
}

async function removeInventory(root, inventory, updatedLinks = new Map(), { signal, onProgress } = {}) {
  let removedBytes = 0;
  const errors = [];
  const files = inventory.files.toSorted((left, right) => Number(!!left.removeLast) - Number(!!right.removeLast));
  let visited = 0;
  for (const file of files) {
    if (++visited % 32 === 0) await yieldTurn();
    if (signal?.aborted) break;
    if (file.removeLast && errors.length) break;
    const location = file.relative ? path.join(root, ...file.relative.split('/')) : root;
    try {
      const current = await ordinaryFile(location, false);
      const key = fileKey(current);
      const expected = updatedLinks.get(key) ?? file.stat;
      if (identity(expected) !== identity(file.stat) || contentProof(current) !== contentProof(expected)) {
        throw new Error('存储项在回收期间变更。');
      }
      if (signal?.aborted) break;
      if (key && current.nlink > 1n) {
        // Read the post-unlink identity through the same native handle so the
        // next owned alias accepts only our exact link count/ctime change.
        const handle = await fs.promises.open(location, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
        try {
          if (contentProof(await handle.stat({ bigint: true })) !== contentProof(current) ||
              contentProof(await ordinaryFile(location, false)) !== contentProof(current)) {
            throw new Error('存储项在回收期间变更。');
          }
          if (signal?.aborted) break;
          await fs.promises.unlink(location);
          const after = await handle.stat({ bigint: true });
          if (after.nlink !== current.nlink - 1n || identity(after) !== identity(current)) {
            throw new Error('存储项链接在回收期间变更。');
          }
          updatedLinks.set(key, after);
        } finally { await handle.close(); }
      } else {
        await fs.promises.unlink(location);
        if (key && current.nlink === 1n) removedBytes += allocatedBytes(current);
      }
      onProgress?.({ files: 1, bytes: Number(current.size), removedBytes });
    } catch (error) { errors.push(error.code ?? error.message); }
  }
  for (const { relative, stat } of inventory.directories.toReversed()) {
    if (++visited % 32 === 0) await yieldTurn();
    if (signal?.aborted) break;
    const location = relative ? path.join(root, ...relative.split('/')) : root;
    try {
      const current = await ordinaryFile(location, true);
      if (current.dev !== stat.dev || current.ino !== stat.ino) throw new Error('存储项目录在回收期间变更。');
      if (signal?.aborted) break;
      await fs.promises.rmdir(location);
    } catch (error) { errors.push(error.code ?? error.message); }
  }
  return { removedBytes, errors, ...(signal?.aborted ? { aborted: true } : {}) };
}

module.exports = { allocatedBytes, calculateBytes, capture, identity, inside, inventoryRootIdentity, ordinaryFile, removeInventory, validateHashes };
