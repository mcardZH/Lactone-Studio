'use strict';

const { mkdir } = require('node:fs/promises');
const path = require('node:path');
const { ordinaryPathSpelling, requireOrdinary } = require('./net-install-paths.cjs');
const { tryAcquireStorageMutation, tryAcquireStorageReclaim } = require('./storage-activity.cjs');

function sharedDirectory(env, name) {
  const value = env[name];
  if (value === undefined) return undefined;
  if (!path.isAbsolute(value) || (process.platform === 'win32' && /^[\\/]$/.test(path.parse(value).root))) {
    throw new Error(name + ' 必须为完整的绝对路径。');
  }
  const directory = ordinaryPathSpelling(value);
  try {
    requireOrdinary(directory, true);
  } catch (cause) {
    throw new Error(name + ' 必须指向已有的普通目录，且路径不能经过链接或重解析点。', { cause });
  }
  return directory;
}

function sharedInstallerStorage(root) {
  // The pool's mutation lease excludes reclamation and still admits reads.
  // The separate writer gate serializes installers without blocking readers.
  const writerRoot = path.join(root, '.es-net-install-writer');
  return {
    async acquireStorageMutation() {
      requireOrdinary(root, true);
      await mkdir(writerRoot).catch(error => { if (error.code !== 'EEXIST') throw error; });
      requireOrdinary(writerRoot, true);
      const releaseWriter = await tryAcquireStorageReclaim(writerRoot);
      if (!releaseWriter) throw new Error('共享 NET 池正在安装或导入，请稍后重试。');
      let releaseMutation;
      try {
        releaseMutation = await tryAcquireStorageMutation(root);
        if (!releaseMutation) return null;
        return () => {
          releaseMutation();
          releaseWriter();
        };
      } finally {
        if (!releaseMutation) releaseWriter();
      }
    },
    acquireStorageReclaim: () => tryAcquireStorageReclaim(root),
  };
}

function resolveSharedNetDevEnvironment({ isPackaged, env, managedNet, netWeightRoot }) {
  if (isPackaged || env.SCIYUE_ISOLATE_NET === '1') return { managedNet, netWeightRoot };
  const runtime = sharedDirectory(env, 'SCIYUE_SHARED_NET_RUNTIME_ROOT');
  const weights = sharedDirectory(env, 'SCIYUE_SHARED_NET_WEIGHTS_ROOT');
  if (!runtime && !weights) return { managedNet, netWeightRoot };
  const sharedDataRoot = path.dirname(runtime ?? weights);
  return {
    managedNet: runtime ?? managedNet,
    netWeightRoot: weights ?? netWeightRoot,
    installerStorage: sharedInstallerStorage(sharedDataRoot),
    runtimeStorage: { sharedDataRoot },
  };
}

module.exports = { resolveSharedNetDevEnvironment };
