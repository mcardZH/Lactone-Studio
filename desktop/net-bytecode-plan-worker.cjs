'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { planInstalledBytecode } = require('./net-install.cjs');

const BATCH = 128;
async function sendMembers({ key, members }) {
  for (let offset = 0; offset < members.length; offset += BATCH) {
    const end = offset + BATCH;
    await new Promise(resolve => {
      parentPort.once('message', resolve);
      parentPort.postMessage({ kind: 'members', key, rows: members.slice(offset, end), final: end >= members.length });
    });
  }
}

planInstalledBytecode(workerData, sendMembers).then(
  safeToSeal => parentPort.postMessage({ kind: 'done', safeToSeal }),
  error => { setImmediate(() => { throw error; }); },
);
