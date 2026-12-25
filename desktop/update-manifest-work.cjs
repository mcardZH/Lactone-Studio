'use strict';

const path = require('node:path');
const { isMainThread, Worker, workerData, parentPort } = require('node:worker_threads');

const CHUNK = 128;

function verifyManifestInWorker({ bytes, file, lane, authority, signal }) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { operation: 'verify', bytes, file, lane, authority } });
    const members = new Map();
    let settled = false;
    const cancel = () => finish(signal.reason);
    function finish(error, manifest) {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', cancel);
      // This worker never writes. Termination releases its reader and stops
      // CPU work without compromising staged or installed updates.
      void worker.terminate().then(() => error ? reject(error) : resolve(manifest), reject);
    }
    signal?.addEventListener('abort', cancel, { once: true });
    worker.once('error', finish);
    worker.once('exit', () => finish(Error('分层更新后台验证提前退出。')));
    worker.on('message', message => {
      if (settled) return;
      try {
        if (message.kind === 'members') {
          if (!members.has(message.index)) members.set(message.index, []);
          members.get(message.index).push(...message.rows);
          worker.postMessage('next');
        } else if (message.kind === 'error') {
          const error = message.name === 'SyntaxError' ? new SyntaxError(message.message) : new Error(message.message);
          finish(Object.assign(error, { code: message.code }));
        } else if (message.kind === 'manifest') {
          const manifest = message.value;
          for (const [index, layer] of (manifest.layers ?? []).entries()) layer.files = members.get(index) ?? [];
          finish(null, manifest);
        }
      } catch (error) { finish(error); }
    });
  });
}

async function verify() {
  const { verifyLayeredManifest, verifyLayeredManifestForInstall, ENVELOPE_LIMIT } = require('./update-layered-package.cjs');
  const { readChecked } = require('./portable-storage.cjs');
  const { updateFileSystem } = require('./update-package.cjs');
  const { bytes, file, lane, authority } = workerData;
  const source = file ? (await readChecked(path.resolve(file), ENVELOPE_LIMIT, updateFileSystem)).bytes : bytes;
  const manifest = lane ? verifyLayeredManifest(source, authority.rings[lane], lane)
    : verifyLayeredManifestForInstall(source, authority);
  const summaries = [];
  for (const [index, { files, ...layer }] of (manifest.layers ?? []).entries()) {
    summaries.push(layer);
    for (let offset = 0; offset < files.length; offset += CHUNK) {
      await new Promise(resolve => {
        parentPort.once('message', resolve);
        parentPort.postMessage({ kind: 'members', index, rows: files.slice(offset, offset + CHUNK) });
      });
    }
  }
  return { ...manifest, ...(manifest.layers && { layers: summaries }) };
}

if (!isMainThread && workerData?.operation === 'verify') {
  void verify().then(value => parentPort.postMessage({ kind: 'manifest', value }),
    error => parentPort.postMessage({ kind: 'error', name: error.name, message: error.message, code: error.code }));
}

module.exports = { verifyManifestInWorker };
