'use strict';

const { isDeepStrictEqual } = require('node:util');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const { hostname, userInfo } = require('node:os');
const { assert } = require('./security.cjs');

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const hexDigest = /^[a-f0-9]{64}$/;
const samePath = (a, b) => process.platform === 'win32'
  ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
  : path.resolve(a) === path.resolve(b);

async function safeDirectory(root) {
  const stat = await fs.lstat(root);
  assert(stat.isDirectory() && !stat.isSymbolicLink() && samePath(await fs.realpath(root), root),
    '组件目录不能经过链接：' + root);
}

function safeMember(root, relative) {
  assert(typeof relative === 'string' && relative.length < 1024 && !path.isAbsolute(relative)
    && !/[:\\\0]/.test(relative) && relative.split('/').every(part => part && part !== '.' && part !== '..'),
  '无效的组件成员路径');
  return path.join(root, relative);
}

function fingerprint(stat) {
  return [stat.dev, stat.ino, stat.size, stat.birthtimeNs, stat.mtimeNs, stat.ctimeNs, stat.nlink].join(':');
}

function cacheable(stat) {
  // Weak identity (including Windows filesystems with coarse change time and
  // no file ID) always takes the checked full-read path.
  return Boolean(stat.birthtimeNs && stat.mtimeNs && stat.ctimeNs
    && (stat.ino || stat.ctimeNs % 1_000_000n !== 0n));
}

function independentFile(stat) {
  return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n;
}

async function readStable(file, before, use) {
  const expected = fingerprint(before);
  const handle = await fs.open(file, 'r');
  try {
    const opened = await handle.stat({ bigint: true });
    assert(independentFile(opened) && fingerprint(opened) === expected, '组件在读取前变化：' + file);
    const result = await use(handle);
    const after = await handle.stat({ bigint: true });
    const current = await fs.lstat(file, { bigint: true });
    assert(independentFile(after) && independentFile(current)
      && fingerprint(after) === expected && fingerprint(current) === expected, '组件在读取时变化：' + file);
    return result;
  } finally {
    await handle.close();
  }
}

async function readSmallFile(file, maximum) {
  const stat = await fs.lstat(file, { bigint: true });
  assert(independentFile(stat) && stat.size <= BigInt(maximum), '组件记录无效：' + file);
  return readStable(file, stat, handle => handle.readFile());
}

function createComponentIntegrity({ root: receiptRoot, safeStorage } = {}) {
  let keyPromise;
  async function getKey() {
    if (!receiptRoot || !safeStorage?.isEncryptionAvailable() || safeStorage.getSelectedStorageBackend?.() === 'basic_text') return null;
    await fs.mkdir(receiptRoot, { recursive: true });
    await safeDirectory(receiptRoot);
    const owner = sha256(hostname() + '\0' + userInfo().username).slice(0, 20);
    const location = path.join(receiptRoot, '.component-key-v1-' + owner);
    async function read() {
      const key = safeStorage.decryptString(await readSmallFile(location, 4096));
      return hexDigest.test(key) ? Buffer.from(key, 'hex') : null;
    }
    try { return await read(); }
    catch (error) { if (error.code !== 'ENOENT') return null; }
    const key = randomBytes(32);
    const temp = location + '.' + randomUUID();
    try {
      await fs.writeFile(temp, safeStorage.encryptString(key.toString('hex')), { flag: 'wx', mode: 0o600 });
      await fs.link(temp, location);
    } catch (error) {
      if (error.code !== 'EEXIST') return null;
    } finally {
      await fs.unlink(temp).catch(() => {});
    }
    // Read after clearing the temporary hardlink so this is an independent file.
    return read();
  }

  async function identify(namespace, root, rows, { force = false, signal } = {}) {
    signal?.throwIfAborted();
    root = path.resolve(root);
    await safeDirectory(root);
    const key = force ? null : await (keyPromise ??= getKey().catch(() => null));
    const scope = sha256(JSON.stringify([namespace, root, rows]));
    const authenticate = content => createHmac('sha256', key).update(content).digest();
    const receipt = key && path.join(receiptRoot, scope + '.json.hmac');
    let prior;
    if (receipt) {
      try {
        await safeDirectory(receiptRoot);
        const raw = (await readSmallFile(receipt, 128 + rows.length * 275)).toString('utf8');
        const tag = Buffer.from(raw.slice(0, 64), 'hex');
        const content = raw.slice(65);
        if (tag.length === 32 && timingSafeEqual(tag, authenticate(content))) {
          const record = JSON.parse(content);
          if (record.scope === scope && record.members?.length === rows.length) prior = record.members;
        }
      } catch { /* An unusable receipt triggers full verification. */ }
    }
    const checks = [];
    const parents = new Set([root]);
    const identities = [];
    for (const [index, row] of rows.entries()) {
      signal?.throwIfAborted();
      const target = safeMember(root, row.path);
      let parent = path.dirname(target);
      while (!parents.has(parent)) {
        await safeDirectory(parent);
        parents.add(parent);
        parent = path.dirname(parent);
      }
      const stat = await fs.lstat(target, { bigint: true });
      assert(independentFile(stat) && (row.bytes === undefined || stat.size === BigInt(row.bytes)),
        '组件文件身份不符：' + row.path);
      const stamp = cacheable(stat) ? fingerprint(stat) : null;
      const cached = prior?.[index];
      let digest = stamp && cached?.stamp === stamp && hexDigest.test(cached.sha256) ? cached.sha256 : undefined;
      if (!digest) {
        digest = await readStable(target, stat, async handle => {
          const hash = createHash('sha256');
          for await (const chunk of handle.createReadStream({ autoClose: false, signal })) hash.update(chunk);
          return hash.digest('hex');
        });
      }
      assert(!row.sha256 || row.sha256 === digest, '组件校验失败：' + row.path);
      checks.push({ stamp, sha256: digest });
      identities.push({ path: row.path, bytes: Number(stat.size), sha256: digest });
    }
    signal?.throwIfAborted();
    if (receipt && !isDeepStrictEqual(prior, checks)) {
      const content = JSON.stringify({ scope, members: checks });
      const temp = receipt + '.' + randomUUID();
      try {
        await safeDirectory(receiptRoot);
        await fs.writeFile(temp, authenticate(content).toString('hex') + '\n' + content, { flag: 'wx', mode: 0o600 });
        await fs.rename(temp, receipt);
      } catch { /* A receipt write is an optimization. */ }
      finally { await fs.unlink(temp).catch(() => {}); }
    }
    return identities;
  }
  return { identify };
}

module.exports = { createComponentIntegrity, readSmallFile, safeDirectory, safeMember, sha256 };
