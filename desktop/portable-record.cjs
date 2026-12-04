'use strict';

const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { assert } = require('./security.cjs');

const contentHash = bytes => createHash('sha256').update(bytes).digest('hex');
const samePath = (left, right) => process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
const fileIdentity = info => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.nlink].join(':');
const ordinaryFile = info => info.isFile() && !info.isSymbolicLink() && Number(info.nlink) === 1;

async function checkedDirectory(io, directory) {
  const info = await io.lstat(directory, { bigint: true });
  assert(info.isDirectory() && !info.isSymbolicLink() && samePath(await io.realpath(directory), path.resolve(directory)), 'Unsafe conformer recovery directory');
  return `${info.dev}:${info.ino}`;
}

async function readRecord(io, file) {
  const before = await io.lstat(file, { bigint: true });
  assert(ordinaryFile(before), 'Unsafe conformer recovery record');
  const identity = fileIdentity(before);
  const handle = await io.open(file, 'r');
  try {
    assert(fileIdentity(await handle.stat({ bigint: true })) === identity, 'Conformer recovery record changed');
    const bytes = await handle.readFile();
    const after = await io.lstat(file, { bigint: true });
    assert(ordinaryFile(after) && fileIdentity(after) === identity && fileIdentity(await handle.stat({ bigint: true })) === identity && BigInt(bytes.length) === before.size,
      'Conformer recovery record changed');
    return { value: JSON.parse(bytes.toString('utf8')), bytes: bytes.length, sha256: contentHash(bytes), identity };
  } finally { await handle.close(); }
}

async function writeRecord(io, directory, name, bytes, replaceIdentity) {
  const before = await checkedDirectory(io, directory);
  const target = path.join(directory, name);
  const temporary = path.join(directory, `${name}.next-${randomUUID()}`);
  const handle = await io.open(temporary, 'wx');
  let owned;
  try {
    try { const info = await handle.stat({ bigint: true }); owned = `${info.dev}:${info.ino}`; await handle.writeFile(bytes); await handle.sync(); }
    finally { await handle.close(); }
    assert(await checkedDirectory(io, directory) === before, 'Conformer recovery directory changed');
    if (replaceIdentity !== undefined) {
      const previous = await io.lstat(target, { bigint: true });
      assert(ordinaryFile(previous) && fileIdentity(previous) === replaceIdentity, 'Conformer recovery record changed before publication');
      await io.rename(temporary, target);
      owned = undefined;
    } else {
      await io.link(temporary, target);
    }
  } finally {
    if (owned) {
      const info = await io.lstat(temporary, { bigint: true });
      assert(`${info.dev}:${info.ino}` === owned && !info.isSymbolicLink(), 'Conformer staging file changed');
      await io.unlink(temporary);
    }
  }
  const published = await io.lstat(target, { bigint: true });
  assert(ordinaryFile(published) && await checkedDirectory(io,directory) === before, 'Conformer recovery publication changed');
  return fileIdentity(published);
}

module.exports = { checkedDirectory, contentHash, fileIdentity, ordinaryFile, readRecord, writeRecord };
