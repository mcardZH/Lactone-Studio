'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');

const CHUNK = 128;

function run(operation, root, { signal, onProgress, input = [], inputBucket, options } = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'storage-maintenance-worker.cjs'), { workerData: { operation, root, options } });
    const buckets = new Map();
    let offset = 0, done = false;
    const cancel = () => finish(signal.reason);
    function finish(error, result) {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', cancel);
      // All worker operations are read-only. Cancellation can stop them
      // immediately, without waiting for disk I/O or abandoning any write.
      void worker.terminate().then(() => error ? reject(error) : resolve(result), reject);
    }
    function nextInput() {
      if (done) return;
      if (offset === input.length) { worker.postMessage({ kind: 'run' }); return; }
      const rows = input.slice(offset, offset + CHUNK);
      offset += rows.length;
      worker.postMessage({ kind: 'input', bucket: inputBucket, rows });
    }
    signal?.addEventListener('abort', cancel, { once: true });
    worker.on('error', finish);
    worker.once('exit', () => finish(Error('空间整理后台校验进程提前退出。')));
    worker.on('message', message => {
      if (done) return;
      try {
        if (message.kind === 'input-ack') nextInput();
        else if (message.kind === 'chunk') {
          if (!buckets.has(message.bucket)) buckets.set(message.bucket, []);
          buckets.get(message.bucket).push(...message.rows);
          worker.postMessage({ kind: 'ack' });
        } else if (message.kind === 'progress') onProgress?.({ bytes: message.bytes, files: message.files });
        else if (message.kind === 'error') finish(Object.assign(Error(message.message), { code: message.code }));
        else if (message.kind === 'result') finish(null, { value: message.value, buckets });
      } catch (error) { finish(error); }
    });
    worker.once('online', nextInput);
  });
}

async function readTrustedManifest(file, channel, installRoot, signal) {
  const { value, buckets } = await run('manifest', file, { options: { channel, installRoot }, signal });
  return { ...value, ...(value.layers && { layers: value.layers.map((layer, index) => ({ ...layer, files: buckets.get(index) ?? [] })) }) };
}

async function capture(root, members, { signal, ...options }) {
  const { value, buckets } = await run('capture', root, { input: members, inputBucket: 'members', options, signal });
  return { ...value, files: buckets.get('files') ?? [], directories: buckets.get('directories') ?? [] };
}

async function validateHashes(root, inventory, options) {
  await run('hashes', root, { ...options, input: inventory.files, inputBucket: 'files' });
}

module.exports = { readTrustedManifest, capture, validateHashes };
