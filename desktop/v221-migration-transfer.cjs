'use strict';

const io = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { directoryIdentity, checkDirectory } = require('./portable-storage.cjs');

const stamp = stat => [stat.dev, stat.ino, stat.size, stat.birthtimeNs, stat.mtimeNs, stat.ctimeNs].join(':');
const exact = (a, b) => a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
const ensure = condition => {
  if (!condition) throw Object.assign(new Error('Migration file identity changed'), { code: 'V221_FILE_CHANGED' });
};

async function regular(file) {
  const result = await io.lstat(file, { bigint: true });
  ensure(result.isFile() && !result.isSymbolicLink());
  return result;
}

async function hash(file, before, onBytes, signal) {
  signal?.throwIfAborted();
  const handle = await io.open(file, 'r');
  try {
    ensure(stamp(await handle.stat({ bigint: true })) === stamp(before));
    const sha = createHash('sha256');
    let processed = 0;
    for await (const bytes of handle.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024, signal })) {
      sha.update(bytes);
      processed += bytes.length;
      onBytes?.(processed);
    }
    ensure(stamp(await handle.stat({ bigint: true })) === stamp(before));
    ensure(stamp(await regular(file)) === stamp(before));
    return sha.digest('hex');
  } finally { await handle.close(); }
}

/** Exclusive publication from a verified source. The original is always a usable rollback copy. */
async function transferV221File(source, target, { allowImmutableLink = false, verifyOnly = false,
  expectedSha256, expectedBytes, sourceParent, targetParent, onBytes, signal, verifyManaged } = {}) {
  signal?.throwIfAborted();
  const from = path.dirname(source), to = path.dirname(target);
  sourceParent ??= await directoryIdentity(from);
  targetParent ??= await directoryIdentity(to);
  const verifyParents = () => Promise.all([checkDirectory(from, sourceParent), checkDirectory(to, targetParent)]);
  await verifyParents();
  const before = await regular(source);
  ensure(expectedBytes === undefined || before.size === BigInt(expectedBytes));
  let sourceHash;
  async function sourceDigest() {
    sourceHash ??= await hash(source, before, onBytes, signal);
    ensure(expectedSha256 === undefined || sourceHash === expectedSha256);
    return sourceHash;
  }
  async function existing() {
    const saved = await regular(target);
    if (saved.size !== before.size) return 'conflict';
    const shortCircuit = exact(saved, before) && stamp(saved) === stamp(before);
    const proof = shortCircuit ? undefined : await verifyManaged?.(source, before);
    let matches;
    if (shortCircuit) matches = expectedSha256 === undefined || await sourceDigest() === expectedSha256;
    else if (proof && (expectedSha256 === undefined || proof === expectedSha256) && proof === await verifyManaged(target, saved)) matches = true;
    else matches = await sourceDigest() === await hash(target, saved, undefined, signal);
    await verifyParents();
    ensure(stamp(await regular(source)) === stamp(before) && stamp(await regular(target)) === stamp(saved));
    signal?.throwIfAborted();
    return matches ? 'existing' : 'conflict';
  }
  try { return await existing(); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (verifyOnly) return 'conflict';
  }
  await verifyParents();
  ensure(stamp(await regular(source)) === stamp(before));
  if (allowImmutableLink && before.dev === (await io.lstat(to, { bigint: true })).dev) {
    if (expectedSha256 !== undefined && await verifyManaged?.(source, before) !== expectedSha256) await sourceDigest();
    await verifyParents();
    ensure(stamp(await regular(source)) === stamp(before));
    signal?.throwIfAborted();
    try { await io.link(source, target); }
    catch (error) {
      if (error.code === 'EEXIST') return existing();
      if (!['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'EACCES', 'EPERM', 'EMLINK'].includes(error.code)) throw error;
    }
    const linked = await io.lstat(target, { bigint: true }).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (linked) {
      if (!exact(linked, before)) return existing();
      ensure(linked.isFile() && !linked.isSymbolicLink() && linked.size === before.size && linked.mtimeNs === before.mtimeNs);
      await verifyParents();
      return 'linked';
    }
  }

  const temporary = path.join(to, `.v221-transfer-${randomUUID()}.tmp`);
  let prepared, failure;
  async function removeOwnedTemporary() {
    if (!prepared) return;
    await checkDirectory(to, targetParent);
    const stat = await regular(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    if (stat && (exact(stat, prepared) || stamp(stat) === stamp(prepared))) await io.unlink(temporary);
  }
  try {
    const output = await io.open(temporary, 'wx', 0o600);
    try {
      prepared = await output.stat({ bigint: true });
      const input = await io.open(source, 'r');
      try {
        ensure(stamp(await input.stat({ bigint: true })) === stamp(before));
        const digest = createHash('sha256');
        let processed = 0;
        for await (const chunk of input.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024, signal })) {
          await output.writeFile(chunk);
          digest.update(chunk);
          processed += chunk.length;
          onBytes?.(processed);
        }
        const measured = digest.digest('hex');
        ensure((sourceHash === undefined || sourceHash === measured) && (expectedSha256 === undefined || expectedSha256 === measured) && BigInt(processed) === before.size);
        sourceHash = measured;
        ensure(stamp(await input.stat({ bigint: true })) === stamp(before));
      } finally { await input.close(); }
      await output.sync();
      prepared = await output.stat({ bigint: true });
    } finally {
      // Capture the latest handle identity after a cancelled write so cleanup can
      // still find the private temporary on a filesystem without stable inode IDs.
      try { prepared = await output.stat({ bigint: true }); } finally { await output.close(); }
    }
    ensure(prepared.size === before.size && stamp(await regular(source)) === stamp(before));
    await verifyParents();
    ensure(stamp(await regular(temporary)) === stamp(prepared));
    signal?.throwIfAborted();
    try { await io.link(temporary, target); }
    catch (error) { if (error.code === 'EEXIST') return await existing(); throw error; }
    const published = await regular(target);
    ensure(exact(published, prepared) || published.ino === 0n && prepared.ino === 0n &&
      published.dev === prepared.dev && published.size === prepared.size && published.mtimeNs === prepared.mtimeNs);
    return 'copied';
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await removeOwnedTemporary().catch(error => {
      if (!failure) throw error;
      failure.temporaryCleanupPending = true;
    });
  }
}

module.exports = { transferV221File };
