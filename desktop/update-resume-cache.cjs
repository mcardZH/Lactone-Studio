'use strict';

const path = require('node:path');
const { directoryIdentity, checkDirectory, identity, atomicWrite, currentFile, sameFile } = require('./portable-storage.cjs');

const UPDATE_PART_SCHEMA = 'es-wave-layer-part/v1';
const UPDATE_PART_RECEIPT_LIMIT = 4096;
const HASH = /^[a-f0-9]{64}$/;
const SLOT = /^(?=.{1,63}$)v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-r(?:[2-9]|[1-9]\d{1,7})|-dev[1-9]\d{0,7})?$/;
const METADATA_FIELDS = ['schema', 'sha256', 'bytes', 'slot', 'manifestSha256', 'objectSha256'];
const text = new TextDecoder('utf-8', { fatal: true });
const invalid = () => Object.assign(new Error('更新层续传记录与本机文件身份不符。'), { code: 'UPDATE_PART_INVALID' });

function parseUpdatePartReceipt(bytes, sha256) {
  let data;
  try { data = JSON.parse(text.decode(bytes)); } catch { throw invalid(); }
  if (!data || Object.keys(data).length !== METADATA_FIELDS.length || !METADATA_FIELDS.every(key => Object.hasOwn(data, key))
    || data.schema !== UPDATE_PART_SCHEMA || typeof data.sha256 !== 'string' || !HASH.test(data.sha256) || data.sha256 !== sha256
    || !Number.isSafeInteger(data.bytes) || data.bytes <= 0 || typeof data.slot !== 'string' || !SLOT.test(data.slot)
    || typeof data.manifestSha256 !== 'string' || !HASH.test(data.manifestSha256)
    || (data.objectSha256 !== null && (typeof data.objectSha256 !== 'string' || !HASH.test(data.objectSha256)))) throw invalid();
  return data;
}

async function ordinary(fs, file) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw invalid();
    return stat;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

// Caller holds the installation storage mutation lease for this pair's lifetime.
async function openUpdatePart(target, fields, fs) {
  const receiptPath = target + '.json', parent = path.dirname(target);
  const parentToken = await directoryIdentity(parent, fs);
  const expected = Buffer.from(JSON.stringify({ schema: UPDATE_PART_SCHEMA, ...fields }));
  parseUpdatePartReceipt(expected, path.basename(target, '.part'));
  let stat = await ordinary(fs, target), receipt;
  async function readReceipt() {
    const selected = await ordinary(fs, receiptPath);
    if (!selected) return null;
    const snapshot = await currentFile(receiptPath, fs, UPDATE_PART_RECEIPT_LIMIT);
    const current = await ordinary(fs, receiptPath);
    if (!snapshot || !current || snapshot.identity !== identity(selected) || identity(current) !== snapshot.identity) throw invalid();
    return snapshot;
  }
  async function updateReceipt() {
    if (!receipt?.bytes.equals(expected)) {
      await atomicWrite(receiptPath, expected, receipt, parentToken, fs, UPDATE_PART_RECEIPT_LIMIT);
      receipt = await readReceipt();
    }
  }
  async function removeData(known = stat) {
    if (!known) return;
    await checkDirectory(parent, parentToken, fs);
    const selected = await ordinary(fs, target);
    if (!selected || identity(selected) !== identity(known)) throw invalid();
    await fs.unlink(target);
    stat = undefined;
  }
  receipt = await readReceipt();
  let owner;
  if (receipt) {
    try { owner = parseUpdatePartReceipt(receipt.bytes, fields.sha256); }
    catch (error) {
      if (error.code !== 'UPDATE_PART_INVALID') throw error;
      // Its exact reserved path and exclusive inode were checked. No bytes from
      // this pair may be appended to a new response until the data is reset.
    }
  }
  const matching = Boolean(receipt && receipt.bytes.equals(expected));
  return {
    get size() { return stat?.size ?? 0; },
    get canResume() { return matching && fields.objectSha256 !== null; },
    get ownedByTarget() { return owner?.slot === fields.slot && owner.manifestSha256 === fields.manifestSha256 && owner.bytes === fields.bytes; },
    async start(offset) {
      if (offset === 0) await removeData();
      else if (offset !== stat?.size || offset >= fields.bytes) throw invalid();
      await updateReceipt();
      await checkDirectory(parent, parentToken, fs);
      const handle = await fs.open(target, offset ? 'r+' : 'wx');
      try {
        if (offset && identity(await handle.stat()) !== identity(stat)) throw invalid();
        return handle;
      } catch (error) { await handle.close(); throw error; }
    },
    async refresh(written) {
      const selected = await ordinary(fs, target);
      if (written && (!selected || identity(written) !== identity(selected))) throw invalid();
      stat = selected;
    },
    async retainVerified() { await updateReceipt(); },
    async discard() {
      await removeData();
      if (!receipt) return;
      await checkDirectory(parent, parentToken, fs);
      await sameFile(receiptPath, receipt, fs, UPDATE_PART_RECEIPT_LIMIT);
      await fs.unlink(receiptPath);
      receipt = null;
    },
  };
}

module.exports = { openUpdatePart, parseUpdatePartReceipt, UPDATE_PART_SCHEMA, UPDATE_PART_RECEIPT_LIMIT };
