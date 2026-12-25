'use strict';

const path = require('node:path');
const { parentPort, workerData } = require('node:worker_threads');
const { physicalFs: fs } = require('./storage-activity.cjs');
const { capture, ordinaryFile, validateHashes } = require('./storage-file-inventory.cjs');
const { readChecked } = require('./portable-storage.cjs');
const { loadInstallationWaveTrust } = require('./update-channel-trust.cjs');
const { ENVELOPE_LIMIT, verifyLayeredManifestForInstall } = require('./update-layered-package.cjs');

const CHUNK = 128;
const buckets = new Map();
let acknowledge;

async function output(bucket, rows) {
  for (let offset = 0; offset < rows.length; offset += CHUNK) {
    await new Promise(resolve => {
      acknowledge = resolve;
      parentPort.postMessage({ kind: 'chunk', bucket, rows: rows.slice(offset, offset + CHUNK) });
    });
  }
}

async function readManifest(file, channel, installRoot) {
  if ((await ordinaryFile(file, false)).nlink !== 1n) throw Error('程序槽签名清单经过硬链接。');
  const { bytes, sha256 } = await readChecked(file, ENVELOPE_LIMIT, fs.promises);
  const authority = await loadInstallationWaveTrust({ installRoot, channel });
  const { layers, ...manifest } = verifyLayeredManifestForInstall(bytes, authority);
  const summaries = [];
  for (const [index, { files, ...summary }] of (layers ?? []).entries()) {
    summaries.push(summary);
    await output(index, files);
  }
  return { ...manifest, ...(layers && { layers: summaries }), envelopeBytes: bytes.length, envelopeSha256: sha256 };
}

async function run() {
  const { operation, root, options } = workerData;
  if (operation === 'manifest') return readManifest(root, options.channel, options.installRoot ?? path.dirname(root));
  if (operation === 'capture') {
    const { files, directories, ...inventory } = await capture(root, buckets.get('members') ?? [], options);
    await output('files', files);
    await output('directories', directories);
    return inventory;
  }
  if (operation !== 'hashes') throw Error('Unknown storage maintenance operation');
  let bytes = 0, files = 0, last = performance.now();
  const publish = () => {
    if (bytes || files) parentPort.postMessage({ kind: 'progress', bytes, files });
    files = bytes = 0;
    last = performance.now();
  };
  try {
    await validateHashes(root, { files: buckets.get('files') ?? [] }, {
      onProgress(update) {
        bytes += update.bytes;
        files += update.files;
        if (performance.now() - last >= 100) publish();
      },
    });
  } finally { publish(); }
}

parentPort.on('message', message => {
  if (message.kind === 'ack') { acknowledge?.(); acknowledge = undefined; return; }
  if (message.kind === 'input') {
    if (!buckets.has(message.bucket)) buckets.set(message.bucket, []);
    buckets.get(message.bucket).push(...message.rows);
    parentPort.postMessage({ kind: 'input-ack' });
    return;
  }
  if (message.kind === 'run') {
    void run().then(value => parentPort.postMessage({ kind: 'result', value }),
      error => parentPort.postMessage({ kind: 'error', message: error.message, code: error.code }));
  }
});
