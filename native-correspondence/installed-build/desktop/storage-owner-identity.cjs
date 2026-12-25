'use strict';
const { inspectWriterOwners } = require('./task-system/platform/process-identity.cjs');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { getAsset, isSea } = require('node:sea');
const fileTimeEpoch = 116444736000000000n;
const validFileTime = value => typeof value === 'string' && /^[0-9]{1,20}$/.test(value);
const validPid = pid => Number.isInteger(pid) && pid > 0 && pid <= 0xffffffff;

// The standalone installed bridge has no application __dirname. Compile
// the same pinned Windows owner probe from the SEA asset without executing
// code from an application slot or materializing a script in a user's data.
const embeddedWriterRequest = `
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$request=[Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -TypeDefinition ([string]$request.source)
$machine=(Get-ItemProperty -LiteralPath 'HKLM:\\SOFTWARE\\Microsoft\\Cryptography' -Name MachineGuid).MachineGuid
$processes=@([ESProcessOwner]::InspectWriters([uint32[]]@($request.pids)))
@{hostId=$machine;computerName=[Environment]::MachineName;bootId=[ESProcessOwner]::BootId();processes=$processes} | ConvertTo-Json -Depth 5 -Compress
`;
const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

async function embeddedWriterOwners(pids) {
  const source = getAsset('es-storage-windows-process-identity.cs', 'utf8');
  const command = Buffer.from(embeddedWriterRequest, 'utf16le').toString('base64');
  return new Promise(resolve => {
    const child = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', command],
      { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    const timer = setTimeout(() => { child.kill(); finish(null); }, 6500);
    function finish(value) {
      clearTimeout(timer);
      resolve(value);
    }
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', value => {
      stdout += value;
      if (stdout.length > 2 * 1024 * 1024) child.kill();
    });
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.once('error', () => finish(null));
    child.once('close', code => {
      try {
        const { hostId, computerName, ...state } = JSON.parse(stdout);
        finish(code === 0 && hostId && computerName
          ? { ...state, hostId: createHash('sha256').update(`${hostId}:${computerName.toLowerCase()}`).digest('hex') }
          : null);
      } catch { finish(null); }
    });
    child.stdin.end(JSON.stringify({ source, pids }));
  });
}

function inspectStorageOwners(pids) {
  return isSea() && process.platform === 'win32' ? embeddedWriterOwners(pids) : inspectWriterOwners(pids);
}

function createStorageOwnerIdentity(inspect = inspectStorageOwners) {
  let batch;
  async function snapshot(pids) {
    if (!batch) {
      const pending = new Set();
      batch = { pending, result: Promise.resolve().then(() => {
        batch = undefined;
        return inspect([...pending]);
      }).catch(() => null) };
    }
    for (const pid of pids) if (validPid(pid)) batch.pending.add(pid);
    return batch.result;
  }
  let self, currentIdentity;
  return {
    snapshot,
    current() {
      return self ??= snapshot([process.pid]).then(state => {
        const record = state?.processes?.find(row => row.pid === process.pid && row.status === 'alive');
        const identity = record && state.hostId && state.bootId && validFileTime(record.creationFileTime)
          ? { hostId: state.hostId, bootId: state.bootId, creationFileTime: record.creationFileTime }
          : undefined;
        if (!identity) self = undefined;
        else currentIdentity = identity;
        return identity;
      });
    },
    async classify(record) {
      if (record?.pid === process.pid && currentIdentity) {
        return ownerState(record, { ...currentIdentity, processes: [
          { pid: process.pid, status: 'alive', creationFileTime: currentIdentity.creationFileTime },
        ] });
      }
      return ownerState(record, await snapshot([record?.pid]));
    },
  };
}

function ownerState(record, state) {
  if (!validPid(record?.pid) || !state?.hostId || !state?.bootId || !Array.isArray(state.processes)) return 'unknown';
  const identity = record.ownerIdentity, live = state.processes.find(row => row.pid === record.pid);
  if (!identity) {
    // An old marker's absolute timestamps can prove it preceded the current
    // PID instance. Allow filesystem timestamp rounding before declaring it
    // dead. With no verified local marker time, keep the legacy record.
    if (!Number.isFinite(record.legacyFileTimeMs) || record.legacyFileTimeMs <= 0) return 'unknown';
    if (live?.status === 'dead') return 'dead';
    if (live?.status !== 'alive' || !validFileTime(live.creationFileTime)) return 'unknown';
    const markerLatest = fileTimeEpoch + BigInt(Math.ceil(record.legacyFileTimeMs) + 2000) * 10000n;
    return BigInt(live.creationFileTime) > markerLatest ? 'dead' : 'alive';
  }
  if (typeof identity.hostId !== 'string' || !identity.hostId || typeof identity.bootId !== 'string' || !identity.bootId
      || !validFileTime(identity.creationFileTime)) return 'unknown';
  if (identity.hostId !== state.hostId) return 'foreign';
  if (identity.bootId !== state.bootId) return 'dead';
  if (live?.status === 'alive' && validFileTime(live.creationFileTime))
    return live.creationFileTime === identity.creationFileTime ? 'alive' : 'dead';
  return live?.status === 'dead' ? 'dead' : 'unknown';
}

module.exports = { createStorageOwnerIdentity, storageOwnerIdentity: createStorageOwnerIdentity(), ownerState };
