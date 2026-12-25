'use strict';
const os = require('node:os');
const { queryWindowsIdentity } = require('./task-system/platform/process-identity.cjs');

// Physical cores are counted from Windows processor topology. Logical CPUs
// are validated independently because hybrid processors need not use 2:1 SMT.
function logicalCount() { try { const count = os.cpus().length; return Number.isSafeInteger(count) && count > 0 ? count : null; } catch { return null; } }
function parsePhysicalCores(text, logicalCpuCount) {
  const rows = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (!Array.isArray(rows) || !rows.length || rows.some(row => !Number.isSafeInteger(row?.NumberOfCores) || row.NumberOfCores < 1 || !Number.isSafeInteger(row.NumberOfLogicalProcessors) || row.NumberOfLogicalProcessors < row.NumberOfCores)) throw Error('invalid-response');
  const physical = rows.reduce((sum, row) => sum + row.NumberOfCores, 0), logical = rows.reduce((sum, row) => sum + row.NumberOfLogicalProcessors, 0);
  if (!Number.isSafeInteger(physical) || !Number.isSafeInteger(logical) || logicalCpuCount !== null && (physical > logicalCpuCount || logical !== logicalCpuCount)) throw Error('invalid-response');
  return physical;
}
function createCpuResources({ platform = process.platform, architecture = process.arch, logicalCpuCount = logicalCount(),
  query = queryWindowsIdentity, timeoutMs = 1500 } = {}) {
  if (logicalCpuCount !== null && (!Number.isSafeInteger(logicalCpuCount) || logicalCpuCount < 1)) throw Error('Invalid logical CPU count');
  let value = { physicalCoreCount: null, logicalCpuCount, cpuIdentificationStatus: platform === 'win32' ? 'unavailable' : 'unsupported', cpuIdentificationError: platform === 'win32' ? 'not-queried' : 'unsupported-platform' };
  let pending;
  const peek = () => ({ ...value });
  function read() {
    if (pending) return pending;
    if (platform !== 'win32') return pending = Promise.resolve(peek());
    pending = Promise.resolve().then(() => query({ action:'cpu-resources' }, timeoutMs)).then(row => {
      const hostArchitecture = row?.NativeMachine === 0xaa64 ? 'arm64' : row?.NativeMachine === 0x8664 ? 'x64' : undefined;
      if (hostArchitecture) value = { ...value, hostArchitecture, emulatedX64OnArm64: hostArchitecture === 'arm64' && architecture === 'x64' };
      try { value = { ...value, physicalCoreCount:parsePhysicalCores(JSON.stringify([row]), logicalCpuCount),
        cpuIdentificationStatus:'identified', cpuIdentificationError:null }; }
      catch { value = { ...value, cpuIdentificationError:row?.reason || 'invalid-response' }; }
      return peek();
    }, () => { value = { ...value, cpuIdentificationError:'query-failed' }; return peek(); });
    return pending;
  }
  const close = async () => { await pending; };
  return { read, peek, close };
}
const current = createCpuResources();
async function defaultNetDevice(read = current.read) {
  return (await read()).emulatedX64OnArm64 ? 'cpu' : 'gpu';
}
module.exports = { parsePhysicalCores, createCpuResources, readCpuResources: current.read, cpuResourceSnapshot: current.peek, closeCpuResources: current.close, defaultNetDevice };
