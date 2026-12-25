'use strict';

const { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const { createReadStream, lstatSync } = require('node:fs');
const { link, readFile, rename, unlink, writeFile } = require('node:fs/promises');
const { hostname, userInfo } = require('node:os');
const path = require('node:path');
const { requireOrdinary } = require('./net-install-paths.cjs');

function stamp(stat) {
  if (!stat.birthtimeNs || !stat.ctimeNs || !stat.mtimeNs) return null;
  // Windows volumes may return ino=0. The per-path creation and change times
  // still cover replacement and in-place writes, including restored mtime.
  if (stat.ino === 0n && stat.ctimeNs % 1_000_000n === 0n) return null;
  return [stat.dev, stat.ino, stat.size, stat.birthtimeNs, stat.mtimeNs, stat.ctimeNs, stat.nlink].join(':');
}

function createLayerIntegrity(root, safeStorage) {
  const receipts = path.join(root, 'receipts');
  const authenticate = (key, payload) => createHmac('sha256', key).update(payload).digest();
  let keyPromise;
  const observed = new Map();

  async function getKey(create = true, decodeKey = value => safeStorage.decryptString(value)) {
    if (!safeStorage?.isEncryptionAvailable() || safeStorage.getSelectedStorageBackend?.() === 'basic_text') return null;
    requireOrdinary(receipts, true);
    const owner = createHash('sha256').update(hostname() + '\0' + userInfo().username).digest('hex').slice(0, 20);
    const keyFile = path.join(receipts, '.verified-v1-key-' + owner);
    async function readKey() {
      if (requireOrdinary(keyFile, false).size > 4096) return null;
      const value = decodeKey(await readFile(keyFile));
      return /^[a-f0-9]{64}$/.test(value) ? Buffer.from(value, 'hex') : null;
    }
    try { return await readKey(); }
    catch (error) { if (error.code !== 'ENOENT') return null; }
    if (!create) return null;
    const temporary = keyFile + '-' + randomUUID();
    const key = randomBytes(32);
    await writeFile(temporary, safeStorage.encryptString(key.toString('hex')), { flag: 'wx', mode: 0o600 });
    try {
      await link(temporary, keyFile);
      return key;
    } catch (error) {
      if (error.code === 'EEXIST') return await readKey();
      return null;
    } finally { await unlink(temporary); }
  }

  async function readReceipt(artifact, key) {
    if (!key) return;
    const receipt = path.join(receipts, '.verified-v1-' + artifact.key);
    try {
      if (requireOrdinary(receipt, false).size > 512 + artifact.members.length * 180) return;
      const raw = await readFile(receipt, 'utf8');
      const signature = Buffer.from(raw.slice(0, 64), 'hex');
      const payload = raw.slice(65);
      if (signature.length !== 32 || !timingSafeEqual(signature, authenticate(key, payload))) return;
      const record = JSON.parse(payload);
      if (record.artifact === artifact.key && record.root === root && Array.isArray(record.entries) &&
          record.entries.length === artifact.members.length) return record.entries;
    } catch { /* Missing or unusable evidence needs a full verification. */ }
  }

  // Migration donors are read-only. Never mint a key or receipt at their path.
  let readOnlyKey;
  async function readVerifiedMembers(artifact, decodeKey) {
    const key = await (readOnlyKey ??= getKey(false, decodeKey).catch(() => null));
    const entries = await readReceipt(artifact, key);
    return entries && new Map(artifact.members.map(({ target, sha256 }, index) => [
      path.join(root, target), { sha256, matches: stat => Boolean(entries[index] && stamp(stat) === entries[index]) },
    ]));
  }

  async function validate(artifact, signal) {
    signal.throwIfAborted();
    const key = await (keyPromise ??= getKey().catch(() => null));
    const receipt = path.join(receipts, '.verified-v1-' + artifact.key);
    const prior = observed.get(artifact.key) ?? await readReceipt(artifact, key);
    const parents = new Set();
    const entries = [];
    let count = 0;
    for (const [index, row] of artifact.members.entries()) {
      signal.throwIfAborted();
      const file = path.join(root, row.target);
      const parent = path.dirname(file);
      if (!parents.has(parent)) {
        requireOrdinary(parent, true);
        parents.add(parent);
      }
      const before = lstatSync(file, { bigint: true });
      if (!before.isFile() || before.size !== BigInt(row.bytes)) return false;
      const identity = stamp(before);
      if (!identity || prior?.[index] !== identity) {
        requireOrdinary(file, false);
        const digest = createHash('sha256');
        if (row.bytes <= 1024 * 1024) digest.update(await readFile(file, { signal }));
        else for await (const bytes of createReadStream(file, { signal, highWaterMark: 1024 * 1024 })) digest.update(bytes);
        const after = lstatSync(file, { bigint: true });
        if (digest.digest('hex') !== row.sha256 || stamp(after) !== identity
            || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) return false;
      }
      entries.push(identity);
      // Allow unrelated jobs and cancellation to proceed during a metadata-only scan.
      if (++count % 256 === 0) await new Promise(resolve => setImmediate(resolve));
    }
    signal.throwIfAborted();
    observed.set(artifact.key, entries);
    if (key && (!prior || entries.some((entry, index) => entry !== prior[index]))) {
      const payload = JSON.stringify({ root, artifact: artifact.key, entries });
      const temporary = receipt + '-' + randomUUID();
      try {
        await writeFile(temporary, authenticate(key, payload).toString('hex') + '\n' + payload, { flag: 'wx' });
        await rename(temporary, receipt);
      } catch { /* An unwritable receipt affects only the next verification cost. */ }
      finally { await unlink(temporary).catch(() => {}); }
    }
    return true;
  }

  return { validate, readVerifiedMembers, cacheEnabled: !!safeStorage };
}

module.exports = { createLayerIntegrity };
