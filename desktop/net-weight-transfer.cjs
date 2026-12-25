'use strict';

const { createHash } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

function weightMismatch(asset) {
  const sizes = [asset.bytes, ...(asset.weightVariants ?? []).map(variant => variant.bytes)].join(' 或 ');
  return new Error(`文件不匹配。期望 ${asset.fileName}，${sizes} 字节，且 SHA-256 须与官方清单一致。`);
}

async function stageWeight(source, destination, identity, { signal, onBytes, mismatch }) {
  let size = 0;
  const digest = createHash('sha256');
  const verify = new Transform({ transform(chunk, _encoding, done) {
    size += chunk.length;
    if (size > identity.bytes) return done(mismatch());
    digest.update(chunk);
    onBytes?.(size);
    done(null, chunk);
  } });
  try {
    await pipeline(source, verify, createWriteStream(destination, { flags: 'wx', mode: 0o600 }), { signal });
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
  if (size !== identity.bytes || digest.digest('hex') !== identity.sha256) throw mismatch();
  signal?.throwIfAborted();
}

module.exports = { stageWeight, weightMismatch };
