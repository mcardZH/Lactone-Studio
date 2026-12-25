'use strict';

const path = require('node:path');
const { createHash } = require('node:crypto');
const { crc32 } = require('node:zlib');
const { checkDirectory, directoryIdentity, identity } = require('./portable-storage.cjs');
const { withIdleAbort } = require('./component-download.cjs');

const TRANSPORT_SCHEMA = 'es-update-zip/v1';
const ZIP32_MAX = 0xfffffffe;
const FULL_LIMIT = 64 * 1024 * 1024;
const LOCAL = 30, CENTRAL = 46, END = 22;
const INDEX = 'update.json';
const PREFIX = LOCAL + INDEX.length;
const STORE_FLAGS = new Set([0, 0x800]);
const STABLE_TAG = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const BASE_PREFIX = 'update-base-';
const UINT = /^(?:0|[1-9]\d*)$/;
const invalid = () => Object.assign(new Error('单文件更新包的结构或文件身份无效。'), { code: 'UPDATE_LAYER_INVALID' });
const restartRange = () => Object.assign(new Error('分段无法续接，正在重新下载本层。'), { code: 'UPDATE_RANGE_RESTART' });
const absent = () => Object.assign(new Error('此发行版没有单文件更新包。'), { code: 'UPDATE_SINGLE_ABSENT' });
const unavailable = message => Object.assign(new Error(message), { code: 'UPDATE_SINGLE_UNAVAILABLE' });

function seedVersion(tag) {
  if (typeof tag !== 'string' || !tag.startsWith(BASE_PREFIX)) return undefined;
  const versionTag = tag.slice(BASE_PREFIX.length);
  return versionTag.length <= 63 && STABLE_TAG.test(versionTag) ? versionTag.slice(1) : undefined;
}

const packageName = tag => 'Ester-Studio-' + tag + (seedVersion(tag) ? '.zip' : '-update.zip');
const bounded = value => Number.isInteger(value) && value > 0 && value <= ZIP32_MAX;

function exactKeys(object, keys) {
  return object && typeof object === 'object' && !Array.isArray(object)
    && Object.keys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key));
}

function validateSingleTransport(manifest, compareVersions) {
  const { transport } = manifest;
  if (transport === undefined) return;
  const ids = manifest.layers?.map(layer => layer.id);
  const hasSeed = transport && Object.hasOwn(transport, 'baseTag');
  const fields = ['schema', 'totalBytes', 'layers', ...(hasSeed ? ['baseTag'] : [])];
  if (!exactKeys(transport, fields) || transport.schema !== TRANSPORT_SCHEMA
    || !bounded(transport.totalBytes) || !ids?.length || ids.length >= 0xfffe || !exactKeys(transport.layers, ids)
    || !manifest.bootstrapSha256 || !manifest.bridgeSha256
    || hasSeed && (manifest.channel !== 'stable' || manifest.revision || manifest.requiresInstaller
      || seedVersion(transport.baseTag) !== manifest.version)) throw invalid();
  for (const layer of manifest.layers) {
    const source = transport.layers[layer.id];
    if (!source || layer.asset.length > 0xffff || !bounded(layer.bytes) || hasSeed && source.kind !== 'range') throw invalid();
    if (source.kind === 'installed') {
      if (manifest.channel !== 'beta' || !exactKeys(source, ['kind'])) throw invalid();
      continue;
    }
    if (!bounded(source.offset) || source.length !== layer.bytes || !bounded(source.offset + source.length)) throw invalid();
    if (source.kind === 'range') {
      if (!exactKeys(source, ['kind', 'offset', 'length']) || source.offset + source.length >= transport.totalBytes) throw invalid();
    } else {
      if (source.kind !== 'release' || !exactKeys(source, ['kind', 'tag', 'asset', 'offset', 'length'])
        || typeof source.tag !== 'string' || source.asset !== packageName(source.tag)) throw invalid();
      const seed = seedVersion(source.tag);
      if (seed ? compareVersions(seed, manifest.version) > 0
        : source.tag.length > 63 || !STABLE_TAG.test(source.tag) || compareVersions(source.tag.slice(1), manifest.version) >= 0) throw invalid();
    }
  }
}

function parseLocal(bytes, member) {
  if (bytes.length !== LOCAL + member.name.length || bytes.readUInt32LE(0) !== 0x04034b50
    || bytes.readUInt16LE(4) > 20 || !STORE_FLAGS.has(bytes.readUInt16LE(6))
    || bytes.readUInt16LE(8) || bytes.readUInt16LE(26) !== member.name.length || bytes.readUInt16LE(28)
    || !bytes.subarray(LOCAL).equals(Buffer.from(member.name, 'ascii'))) throw invalid();
  const length = bytes.readUInt32LE(18);
  const crc = bytes.readUInt32LE(14);
  if (!bounded(length) || bytes.readUInt32LE(22) !== length
    || (member.length !== undefined && (length !== member.length || crc !== member.crc
      || bytes.readUInt16LE(6) !== member.flags))) throw invalid();
  return { length, crc, flags: bytes.readUInt16LE(6) };
}

function getLayout(manifest, index) {
  const members = [index];
  let cursor = index.offset + index.length;
  for (const layer of manifest.layers) {
    const source = manifest.transport.layers[layer.id];
    if (source.kind !== 'range') continue;
    if (source.offset !== cursor + LOCAL + layer.asset.length) throw invalid();
    members.push({ id: layer.id, name: layer.asset, start: cursor, offset: source.offset, length: source.length });
    cursor = source.offset + source.length;
  }
  const centralBytes = members.reduce((sum, member) => sum + CENTRAL + member.name.length, 0);
  if (cursor + centralBytes + END !== manifest.transport.totalBytes) throw invalid();
  return { members, start: cursor, length: centralBytes };
}

function parseCentral(bytes, layout) {
  let cursor = 0;
  for (const member of layout.members) {
    const record = bytes.subarray(cursor, cursor + CENTRAL + member.name.length);
    const flags = record.readUInt16LE(8), crc = record.readUInt32LE(16);
    const attributes = record.readUInt32LE(38);
    const mode = (attributes >>> 16) & 0xf000;
    if (record.readUInt32LE(0) !== 0x02014b50 || record.readUInt16LE(6) > 20 || !STORE_FLAGS.has(flags)
      || record.readUInt16LE(10) || record.readUInt32LE(20) !== member.length || record.readUInt32LE(24) !== member.length
      || record.readUInt16LE(28) !== member.name.length || record.readUInt16LE(30) || record.readUInt16LE(32)
      || record.readUInt16LE(34) || (attributes & 0x410) || (mode !== 0 && mode !== 0x8000)
      || record.readUInt32LE(42) !== member.start || !record.subarray(CENTRAL).equals(Buffer.from(member.name, 'ascii'))
      || (member.crc !== undefined && (member.crc !== crc || member.flags !== flags))) throw invalid();
    Object.assign(member, { crc, flags });
    cursor += record.length;
  }
  const end = bytes.subarray(cursor);
  if (end.length !== END || end.readUInt32LE(0) !== 0x06054b50 || end.readUInt32LE(4)
    || end.readUInt16LE(8) !== layout.members.length || end.readUInt16LE(10) !== layout.members.length
    || end.readUInt32LE(12) !== layout.length || end.readUInt32LE(16) !== layout.start || end.readUInt16LE(20)) throw invalid();
}

async function collect(transfer, start, size, signal, observe = false) {
  const buffer = Buffer.allocUnsafe(size);
  let count = 0;
  await transfer(start, size, chunk => {
    if (chunk.length > size - count) throw invalid();
    Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).copy(buffer, count);
    count += chunk.length;
  }, signal, observe);
  if (count !== size) throw invalid();
  return buffer;
}

async function inspectSinglePackage(reader, verifyEnvelope, envelopeLimit, signal, allowLegacy = false) {
  if (allowLegacy && reader.total < PREFIX) return null;
  const first = await collect(reader.transfer, 0, PREFIX, signal, true);
  let index;
  try { index = { name: INDEX, start: 0, offset: PREFIX, ...parseLocal(first, { name: INDEX }) }; }
  catch (error) { if (allowLegacy) return null; throw error; }
  if (index.length > envelopeLimit || PREFIX + index.length > reader.total) throw invalid();
  const bytes = await collect(reader.transfer, PREFIX, index.length, signal, true);
  if (crc32(bytes) !== index.crc) throw invalid();
  const manifest = await verifyEnvelope(bytes);
  if (!manifest.transport) { if (allowLegacy) return null; throw invalid(); }
  if (manifest.transport.totalBytes !== reader.total) throw invalid();
  const layout = getLayout(manifest, index);
  parseCentral(await collect(reader.transfer, layout.start, layout.length + END, signal, true), layout);
  if (allowLegacy || reader.complete) {
    for (const member of layout.members.slice(1)) {
      parseLocal(await collect(reader.transfer, member.start, member.offset - member.start, signal), member);
    }
  }
  return { bytes, manifest, reader, members: new Map(layout.members.slice(1).map(member => [member.id, member])) };
}

async function openLocalPackage(file, fs) {
  const directory = path.dirname(file);
  const parent = await directoryIdentity(directory, fs);
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw invalid();
  const expected = identity(stat);
  return { total: stat.size, async transfer(start, size, consume, signal) {
    if (start < 0 || size < 1 || start + size > stat.size) throw invalid();
    await checkDirectory(directory, parent, fs);
    const handle = await fs.open(file, 'r');
    try {
      if (identity(await handle.stat()) !== expected) throw invalid();
      const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, size));
      let count = 0;
      while (count < size) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - count), start + count);
        if (!bytesRead) throw invalid();
        count += bytesRead;
        await consume(buffer.subarray(0, bytesRead));
      }
      if (identity(await fs.lstat(file)) !== expected || identity(await handle.stat()) !== expected) throw invalid();
      await checkDirectory(directory, parent, fs);
    } finally { await handle.close(); }
  } };
}

function validator(headers) {
  const etag = headers.get('etag');
  if (etag && /^"[\x21\x23-\x7e]+"$/.test(etag)) return etag;
  const modified = headers.get('last-modified');
  if (modified && Number.isFinite(Date.parse(modified))) return modified;
}

function openNetworkPackage(open) {
  const observed = [];
  let total, source, token, full, started = false;
  async function transfer(start, size, consume, signal, observe, resuming = false) {
    const end = start + size - 1;
    if (!bounded(end) || total !== undefined && end >= total) throw invalid();
    if (!full) await withIdleAbort(signal ?? new AbortController().signal, 60000, async (requestSignal, touch) => {
      const headers = { Accept: 'application/octet-stream', 'Accept-Encoding': 'identity', Range: `bytes=${start}-${end}` };
      if (token) headers['If-Range'] = token;
      let opened;
      try { opened = await open({ headers, signal: requestSignal }); }
      catch (error) {
        signal?.throwIfAborted();
        if (started || error.code === 'UPDATE_LAYER_INVALID' || error.code === 'UPDATE_DEV_SOURCE_INVALID') throw error;
        throw unavailable('单文件更新包地址暂不可用。');
      }
      const { response, url } = opened;
      const body = response.body?.getReader();
      try {
        if (response.status === 404 && !started) throw absent();
        if (response.status === 416 && resuming) throw restartRange();
        if (![200, 206].includes(response.status) || !body) {
          if (started) throw invalid();
          throw unavailable(`无法访问单文件更新包（HTTP ${response.status}）。`);
        }
        started = true;
        const encoding = response.headers.get('content-encoding');
        if (encoding && encoding.toLowerCase() !== 'identity') throw invalid();
        const declared = response.headers.get('content-length');
        if (declared !== null && (!UINT.test(declared) || !bounded(Number(declared)))) throw invalid();
        if (response.status === 200) {
          if (declared !== null && Number(declared) > FULL_LIMIT || total > FULL_LIMIT) {
            throw unavailable('下载源不支持分段，完整更新包超过 64 MiB。');
          }
          const parts = [];
          let count = 0;
          for (;;) {
            touch();
            const { done, value } = await body.read();
            requestSignal.throwIfAborted();
            if (done) break;
            count += value.byteLength;
            if (count > FULL_LIMIT) throw unavailable('下载源不支持分段，完整更新包超过 64 MiB。');
            parts.push(value);
          }
          if (count <= end || (declared !== null && count !== Number(declared)) || (total !== undefined && total !== count)) throw invalid();
          const received = Buffer.concat(parts, count);
          for (const prior of observed) if (!received.subarray(prior.start, prior.start + prior.bytes.length).equals(prior.bytes)) throw invalid();
          full = received;
          total = count;
          return;
        }
        const range = /^bytes (\d+)-(\d+)\/((?:0|[1-9]\d*))$/.exec(response.headers.get('content-range') ?? '');
        const sizeOnServer = Number(range?.[3]);
        const currentSource = url.origin + url.pathname;
        const currentToken = validator(response.headers);
        if (!range || range[1] !== String(start) || range[2] !== String(end) || !bounded(sizeOnServer) || sizeOnServer <= end
          || (declared !== null && Number(declared) !== size) || !currentToken
          || (total !== undefined && (total !== sizeOnServer || token !== currentToken || source !== currentSource))) throw invalid();
        total = sizeOnServer;
        source = currentSource;
        token = currentToken;
        let count = 0;
        const collected = [];
        for (;;) {
          touch();
          const { done, value } = await body.read();
          requestSignal.throwIfAborted();
          if (done) break;
          count += value.byteLength;
          if (count > size) throw invalid();
          if (observe) collected.push(value);
          await consume(value);
        }
        if (count !== size) throw invalid();
        if (observe) observed.push({ start, bytes: Buffer.concat(collected, size) });
      } finally { await body?.cancel().catch(() => {}); }
    });
    signal?.throwIfAborted();
    if (full && resuming) throw restartRange();
    if (full) await consume(full.subarray(start, end + 1));
  }
  return {
    get total() { return total; },
    get complete() { return Boolean(full); },
    rangeIdentity() { return !full && token ? [source, token, total] : undefined; },
    transfer,
  };
}

async function transferSingleLayer(pkg, layer, output, resumeOffset, signal, onProgress, onBytes) {
  const member = pkg.members.get(layer.id);
  if (!member) throw invalid();
  const header = Buffer.allocUnsafe(resumeOffset ? 0 : member.offset - member.start);
  let parsed = 0, count = resumeOffset;
  const start = resumeOffset ? member.offset + resumeOffset : member.start;
  await pkg.reader.transfer(start, header.length + layer.bytes - resumeOffset, async source => {
    let bytes = Buffer.from(source.buffer, source.byteOffset, source.byteLength);
    if (parsed < header.length) {
      const slice = Math.min(header.length - parsed, bytes.length);
      bytes.copy(header, parsed, 0, slice);
      parsed += slice;
      bytes = bytes.subarray(slice);
      if (parsed === header.length) parseLocal(header, member);
    }
    if (!bytes.length) return;
    if (count + bytes.length > layer.bytes) throw invalid();
    onBytes?.(bytes);
    for (let offset = 0; offset < bytes.length;) {
      signal?.throwIfAborted();
      const { bytesWritten } = await output.write(bytes, offset, bytes.length - offset, count);
      if (!bytesWritten) throw invalid();
      offset += bytesWritten;
      count += bytesWritten;
    }
    onProgress?.(count);
  }, signal, false, resumeOffset > 0);
  if (parsed !== header.length || count !== layer.bytes) throw invalid();
  await output.sync();
}

async function extractSingleLayer(pkg, layer, target, fs, signal, onProgress) {
  const output = await fs.open(target, 'wx');
  const hash = createHash('sha256');
  let crc = 0;
  try {
    await transferSingleLayer(pkg, layer, output, 0, signal, onProgress, bytes => {
      hash.update(bytes);
      crc = crc32(bytes, crc);
    });
    if (crc !== pkg.members.get(layer.id).crc || hash.digest('hex') !== layer.sha256) throw invalid();
  } finally { await output.close(); }
}

module.exports = { validateSingleTransport, inspectSinglePackage, openNetworkPackage,
  openLocalPackage, extractSingleLayer, transferSingleLayer, packageName, seedVersion };
