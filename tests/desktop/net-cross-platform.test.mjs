import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '../..');

const { resolveNetPython, resolveNetDefaultRoot } = require('../../desktop/net-python-resolver.cjs');
const {
  createNetRuntime,
  netWorkerEnvironment,
  platformTorchLibFiles,
} = require('../../desktop/net-runtime.cjs');
const {
  ASSETS,
  NetError,
  createNetModelRegistry,
} = require('../../desktop/net-model-registry.cjs');
const { createNetInstaller } = require('../../desktop/net-install.cjs');
const { chemistryRuntime } = require('../../desktop/runtime.cjs');
const { currentRuntimeEnvironment } = require('../../desktop/current-runtime.cjs');

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function writeFile(root, relPath, content = '#!/bin/sh\n', mode) {
  const full = path.join(root, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  if (mode !== undefined && process.platform !== 'win32') {
    fs.chmodSync(full, mode);
  }
  return full;
}

function resolveWorkspacePython() {
  try {
    const runtime = chemistryRuntime({ packaged: false, appPath: ROOT, environment: {} });
    const posixSitePackages = path.join(runtime.runtimeRoot, 'python', 'lib', 'python3.12', 'site-packages');
    const winSitePackages = path.join(runtime.runtimeRoot, 'python', 'Lib', 'site-packages');
    const sitePackages = fs.existsSync(posixSitePackages)
      ? posixSitePackages
      : fs.existsSync(winSitePackages)
        ? winSitePackages
        : '';
    return {
      executable: runtime.executable,
      sitePackages,
      env: currentRuntimeEnvironment({
        packaged: false,
        appPath: ROOT,
        executable: runtime.executable,
        environment: {},
      }),
    };
  } catch {
    return {
      executable: process.env.PYTHON || 'python3',
      sitePackages: '',
      env: {
        ...process.env,
        PYTHONNOUSERSITE: '1',
        PYTHONDONTWRITEBYTECODE: '1',
      },
    };
  }
}

test('resolveNetPython resolves SCIYUE_NET_PYTHON, SCIYUE_PYTHON, packaged POSIX/win32 paths, and fails gracefully when missing', () => {
  const tmp = makeTempDir('es-net-py-resolver-');
  try {
    const netPy = writeFile(tmp, 'conda-net/bin/python3', '#!/bin/sh\n', 0o755);
    const chemPy = writeFile(tmp, 'conda-chem/bin/python3', '#!/bin/sh\n', 0o755);

    // 1. SCIYUE_NET_PYTHON takes priority over SCIYUE_PYTHON
    assert.deepEqual(
      resolveNetPython({
        packaged: false,
        appPath: tmp,
        platform: 'darwin',
        arch: 'arm64',
        environment: { SCIYUE_NET_PYTHON: netPy, SCIYUE_PYTHON: chemPy },
      }),
      { python: netPy, source: 'env-net' },
    );

    // 2. Invalid/missing or relative SCIYUE_NET_PYTHON / SCIYUE_PYTHON returns missing without throwing
    const badNet = resolveNetPython({
      packaged: false,
      appPath: tmp,
      platform: 'darwin',
      arch: 'arm64',
      environment: { SCIYUE_NET_PYTHON: 'relative/python3', SCIYUE_PYTHON: chemPy },
    });
    assert.equal(badNet.python, null);
    assert.equal(badNet.source, 'missing');
    assert.match(badNet.error, /SCIYUE_NET_PYTHON/);

    assert.deepEqual(
      resolveNetPython({
        packaged: false,
        appPath: tmp,
        platform: 'linux',
        arch: 'x64',
        environment: { SCIYUE_PYTHON: chemPy },
      }),
      { python: chemPy, source: 'env-python' },
    );

    const missingPy = resolveNetPython({
      packaged: false,
      appPath: tmp,
      platform: 'linux',
      arch: 'x64',
      environment: { SCIYUE_PYTHON: path.join(tmp, 'absent', 'python3') },
    });
    assert.equal(missingPy.python, null);
    assert.equal(missingPy.source, 'missing');
    assert.match(missingPy.error, /SCIYUE_PYTHON/);

    // 3. Packaged darwin/linux resolves chemistry/python/bin/python3
    const pkgPosix = path.join(tmp, 'pkg-posix');
    const pkgPosixPy = writeFile(pkgPosix, 'chemistry/python/bin/python3', '#!/bin/sh\n', 0o755);
    assert.deepEqual(
      resolveNetPython({ packaged: true, resourcesPath: pkgPosix, appPath: tmp, platform: 'darwin', arch: 'arm64', environment: {} }),
      { python: pkgPosixPy, source: 'packaged' },
    );
    assert.deepEqual(
      resolveNetPython({ packaged: true, resourcesPath: pkgPosix, appPath: tmp, platform: 'linux', arch: 'x64', environment: {} }),
      { python: pkgPosixPy, source: 'packaged' },
    );

    // 4. Packaged win32 checks pes/python/python.exe then falls back to chemistry/python/python.exe
    const pkgWinFallback = path.join(tmp, 'pkg-win-chem');
    const pkgWinChemPy = writeFile(pkgWinFallback, 'chemistry/python/python.exe', 'MZ');
    assert.deepEqual(
      resolveNetPython({ packaged: true, resourcesPath: pkgWinFallback, appPath: tmp, platform: 'win32', arch: 'x64', environment: {} }),
      { python: pkgWinChemPy, source: 'packaged' },
    );
    const pkgWinPesPy = writeFile(pkgWinFallback, 'pes/python/python.exe', 'MZ');
    assert.deepEqual(
      resolveNetPython({ packaged: true, resourcesPath: pkgWinFallback, appPath: tmp, platform: 'win32', arch: 'x64', environment: {} }),
      { python: pkgWinPesPy, source: 'packaged' },
    );

    // 5. Missing dev/packaged python returns { python: null, source: 'missing' } gracefully
    const emptyPkg = resolveNetPython({
      packaged: true,
      resourcesPath: path.join(tmp, 'empty-pkg'),
      appPath: tmp,
      platform: 'darwin',
      arch: 'arm64',
      environment: {},
    });
    assert.equal(emptyPkg.python, null);
    assert.equal(emptyPkg.source, 'missing');
    assert.match(emptyPkg.error, /SCIYUE_PYTHON/);

    const emptyDev = resolveNetPython({
      packaged: false,
      appPath: path.join(tmp, 'empty-dev'),
      platform: 'darwin',
      arch: 'x64',
      environment: {},
    });
    assert.equal(emptyDev.python, null);
    assert.equal(emptyDev.source, 'missing');
    assert.ok(typeof emptyDev.error === 'string' && emptyDev.error.length > 0);

    // 6. resolveNetDefaultRoot differentiates packaged vs dev platforms
    assert.equal(
      resolveNetDefaultRoot({ packaged: true, resourcesPath: '/opt/App/Resources', appPath: '/app', platform: 'darwin', arch: 'arm64' }),
      path.join('/opt/App/Resources', 'net'),
    );
    assert.equal(
      resolveNetDefaultRoot({ packaged: false, appPath: '/repo', platform: 'win32', arch: 'x64' }),
      path.join('/repo', '.local', 'dependencies', 'win-x64', 'net'),
    );
    assert.equal(
      resolveNetDefaultRoot({ packaged: false, appPath: '/repo', platform: 'darwin', arch: 'arm64' }),
      path.join('/repo', '.local', 'dependencies', 'darwin-arm64', 'net'),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('net-runtime.cjs differentiates Torch prewarm libs, sets platform loader env, and handles localPython worker startup cleanly', async () => {
  assert.deepEqual(platformTorchLibFiles('darwin'), [
    'torch/lib/libc10.dylib',
    'torch/lib/libtorch_python.dylib',
    'torch/lib/libtorch_cpu.dylib',
  ]);
  assert.deepEqual(platformTorchLibFiles('linux'), [
    'torch/lib/libc10.so',
    'torch/lib/libtorch_python.so',
    'torch/lib/libtorch_cpu.so',
  ]);
  assert.deepEqual(platformTorchLibFiles('win32'), [
    'torch/lib/c10.dll',
    'torch/lib/torch_python.dll',
    'torch/lib/torch_cpu.dll',
  ]);

  const darwinEnv = netWorkerEnvironment('/opt/conda/envs/net/bin/python3', 'darwin');
  assert.equal(darwinEnv.DYLD_FALLBACK_LIBRARY_PATH, ['/opt/conda/envs/net/lib', '/opt/conda/envs/net/bin', '/usr/lib'].join(path.delimiter));
  assert.equal(darwinEnv.LD_LIBRARY_PATH, undefined);

  const linuxEnv = netWorkerEnvironment('/opt/conda/envs/net/bin/python3', 'linux');
  assert.equal(linuxEnv.LD_LIBRARY_PATH, ['/opt/conda/envs/net/lib', '/opt/conda/envs/net/bin'].join(path.delimiter));

  const winEnv = netWorkerEnvironment('/opt/win/python/python.exe', 'win32');
  assert.ok(winEnv.PATH.startsWith(path.join('/opt/win/python', 'Library', 'bin') + path.delimiter));

  const tmp = makeTempDir('es-net-runtime-');
  try {
    const fakePy = writeFile(tmp, 'py/bin/python3', '#!/bin/sh\n', 0o755);
    const cacheRoot = path.join(tmp, 'net-models');
    const missingRuntimeRoot = path.join(tmp, 'nonexistent-net-root');
    const chemistryRoot = path.join(ROOT, 'desktop', 'chemistry');
    const aimnetAsset = ASSETS.aimnet2;
    const weightFile = path.join(cacheRoot, `${aimnetAsset.assetId}-${aimnetAsset.sha256}.model`);
    fs.mkdirSync(cacheRoot, { recursive: true });
    const fd = fs.openSync(weightFile, 'w');
    fs.ftruncateSync(fd, aimnetAsset.bytes);
    fs.closeSync(fd);

    // 1. Missing python rejects with structured PES_NET_RUNTIME error
    const noPyRuntime = createNetRuntime({
      root: missingRuntimeRoot,
      cacheRoot,
      chemistryRoot,
      python: null,
      platform: 'darwin',
      arch: 'arm64',
      managedInstallSupported: false,
      spawn() {
        throw new Error('spawn must not be called when python is null');
      },
    });
    await assert.rejects(
      () => noPyRuntime.resolve({ method: 'aimnet2-auto', parameters: { device: 'gpu' }, structure: { cell: { pbc: [false, false, false] } } }),
      err => err instanceof NetError && err.code === 'PES_NET_RUNTIME' && /SCIYUE_PYTHON/.test(err.message),
    );

    // 2. localPython spawn uses safe existing chemistryRoot cwd and passes ES_NET_LOCAL_PYTHON=1, ES_NET_WEIGHT_PATH, and ES_NET_MODELS
    const spawnCalls = [];
    const runtime = createNetRuntime({
      root: missingRuntimeRoot,
      cacheRoot,
      chemistryRoot,
      python: fakePy,
      platform: 'darwin',
      arch: 'arm64',
      managedInstallSupported: false,
      probeLocalRuntime: async () => ({
        torch: '2.6.0',
        cuda: false,
        mps: true,
        packages: { aimnet: '0.2.6' },
        sitePackages: [path.join(tmp, 'py', 'lib', 'python3.12', 'site-packages')],
      }),
      spawn(executable, args, options) {
        spawnCalls.push({ executable, args, options });
        const child = new EventEmitter();
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.killed = false;
        child.kill = () => {
          child.killed = true;
          setImmediate(() => child.emit('close', 0));
        };
        setImmediate(() => {
          child.stderr.write('mock-early-stop');
          child.emit('close', 1);
        });
        return child;
      },
    });

    await assert.rejects(
      () => runtime.resolve({ method: 'aimnet2-auto', parameters: { device: 'gpu' }, structure: { cell: { pbc: [false, false, false] } } }),
      err => err instanceof NetError && /mock-early-stop|NET 工作进程启动失败/.test(err.message),
    );
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].options.cwd, chemistryRoot);
    assert.equal(spawnCalls[0].options.env.ES_NET_LOCAL_PYTHON, '1');
    assert.equal(spawnCalls[0].options.env.ES_NET_WEIGHT_PATH, weightFile);
    assert.equal(spawnCalls[0].options.env.ES_NET_CHEMISTRY_ROOT, chemistryRoot);
    const passedModels = JSON.parse(spawnCalls[0].options.env.ES_NET_MODELS);
    assert.equal(passedModels['aimnet2-auto'].assetId, 'aimnet2');
    assert.equal(passedModels['aimnet2'].sha256, aimnetAsset.sha256);
    await runtime.close();

    // 3. Successful resolve() returns descriptor with localPython: true (contrast with managed mode)
    const readyRuntime = createNetRuntime({
      root: missingRuntimeRoot,
      cacheRoot,
      chemistryRoot,
      python: fakePy,
      platform: 'darwin',
      arch: 'arm64',
      managedInstallSupported: false,
      probeLocalRuntime: async () => ({
        torch: '2.6.0',
        cuda: false,
        mps: true,
        packages: { aimnet: '0.2.6' },
        sitePackages: [],
      }),
      spawn() {
        const child = new EventEmitter();
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.killed = false;
        child.kill = () => {
          child.killed = true;
          setImmediate(() => child.emit('close', 0));
        };
        child.stdin.on('finish', () => {
          setImmediate(() => child.emit('close', 0));
        });
        setImmediate(() => {
          child.stdout.write(JSON.stringify({ ready: true, port: 41234 }) + '\n');
        });
        return child;
      },
    });
    const descriptor = await readyRuntime.resolve({
      method: 'aimnet2-auto',
      parameters: { device: 'gpu' },
      structure: { cell: { pbc: [false, false, false] } },
    });
    assert.equal(descriptor.localPython, true);
    assert.equal(descriptor.port, 41234);
    await readyRuntime.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('net-model-registry supports local-python mode, imports both user and bundled weights on POSIX, and gates CUDA D3 / AnySolv accurately', async () => {
  const tmp = makeTempDir('es-net-registry-');
  try {
    const fakePy = writeFile(tmp, 'py/bin/python3', '#!/bin/sh\n', 0o755);
    const periodicWorker = writeFile(tmp, 'chemistry/pes_net_periodic.py', '# worker\n');
    const cacheRoot = path.join(tmp, 'net-models');
    const missingRoot = path.join(tmp, 'missing-net-root');
    const sitePackages = path.join(tmp, 'py', 'lib', 'python3.12', 'site-packages');
    fs.mkdirSync(sitePackages, { recursive: true });

    let probeState = {
      torch: '2.6.0',
      cuda: false,
      mps: true,
      packages: { aimnet: '0.2.6', 'orb-models': '0.7.0', 'mace-torch': '0.3.17', upet: '0.3.1', anysolv: '0.1.0' },
      solventRoot: null,
      sitePackages: [sitePackages],
    };

    const importManagedCalls = [];
    const registry = createNetModelRegistry({
      root: missingRoot,
      cacheRoot,
      python: fakePy,
      periodicWorker,
      platform: 'darwin',
      arch: 'arm64',
      managedInstallSupported: false,
      probeLocalRuntime: async () => probeState,
      importManagedWeight: async (assetId) => {
        importManagedCalls.push(assetId);
        return { phase: 'unavailable', error: 'POSIX unavailable' };
      },
    });

    // 1. readModels reports local-python metadata + MPS availability
    const snap = await registry.readModels({ verify: false });
    assert.equal(snap.environmentMode, 'local-python');
    assert.equal(snap.platform, 'darwin-arm64');
    assert.equal(snap.pythonPath, fakePy);
    assert.equal(snap.torchVersion, '2.6.0');
    assert.equal(snap.gpuBackend, 'mps');
    const orbEntry = snap.models.find(m => m.assetId === 'orb-v3-omat');
    assert.equal(orbEntry.runtimeAvailable, true);
    assert.deepEqual(orbEntry.runtimeDevices, { cpu: true, gpu: true });

    // 2. importModel falls through importManagedWeight('unavailable') to cacheRoot for BOTH bundled (aimnet2) and user (mace-polar-1-m) assets on POSIX,
    // whereas managedInstallSupported: true rejects bundled imports when importManagedWeight returns 'unavailable'.
    for (const assetId of ['aimnet2', 'mace-polar-1-m']) {
      const asset = ASSETS[assetId];
      const src = path.join(tmp, `bad-${asset.fileName}`);
      const fd = fs.openSync(src, 'w');
      fs.ftruncateSync(fd, asset.bytes);
      fs.closeSync(fd);
      await assert.rejects(
        () => registry.importModel({ assetId, baseVersion: snap.version, sourcePath: src }),
        /SHA-256|文件校验|不符/,
      );
    }
    assert.deepEqual(importManagedCalls, ['aimnet2', 'mace-polar-1-m']);

    const winRegistry = createNetModelRegistry({
      root: missingRoot,
      cacheRoot,
      python: fakePy,
      periodicWorker,
      platform: 'win32',
      arch: 'x64',
      managedInstallSupported: true,
      importManagedWeight: async () => ({ phase: 'unavailable', error: 'managed-win-blocked' }),
    });
    const winSnap = await winRegistry.readModels({ verify: false });
    const aimnetSrc = path.join(tmp, `bad-${ASSETS.aimnet2.fileName}`);
    await assert.rejects(
      () => winRegistry.importModel({ assetId: 'aimnet2', baseVersion: winSnap.version, sourcePath: aimnetSrc }),
      /managed-win-blocked/,
    );

    // 3. Staged bundled weights (orb-v3-omat & aimnet2) resolve on non-CUDA macOS WITHOUT dftd3_data.pt
    fs.mkdirSync(cacheRoot, { recursive: true });
    for (const assetId of ['orb-v3-omat', 'aimnet2']) {
      const asset = ASSETS[assetId];
      const modelFile = path.join(cacheRoot, `${asset.assetId}-${asset.sha256}.model`);
      const fd = fs.openSync(modelFile, 'w');
      fs.ftruncateSync(fd, asset.bytes);
      fs.closeSync(fd);
    }

    const orbWeight = await registry.resolveConfigured('orb-v3-omat', undefined, {
      device: 'gpu',
      dispersion: { method: 'pbe-d3-bj', pairCutoffAngstrom: 20, coordinationCutoffAngstrom: 20 },
    });
    assert.equal(orbWeight.localPython, true);
    assert.equal(orbWeight.d3Table, undefined);
    assert.equal(orbWeight.weightPath, path.join(cacheRoot, `orb-v3-omat-${ASSETS['orb-v3-omat'].sha256}.model`));

    // 4. AnySolv requires anysolv/models/model_compact.pt when absent, and resolves when present in solventRoot
    await assert.rejects(
      () => registry.resolveConfigured('aimnet2-auto', 'aimnet2', { device: 'gpu', solvation: { model: 'anysolv', solvent: 'water' } }),
      err => err instanceof NetError && err.code === 'PES_NET_RUNTIME' && /model_compact\.pt/.test(err.message),
    );
    writeFile(sitePackages, 'anysolv/models/model_compact.pt', 'compact-checkpoint');
    probeState = { ...probeState, solventRoot: sitePackages };
    const solvWeight = await registry.resolveConfigured('aimnet2-auto', 'aimnet2', { device: 'gpu', solvation: { model: 'anysolv', solvent: 'water' } });
    assert.equal(solvWeight.solventRoot, sitePackages);

    // 5. Missing bundled weight on POSIX gives actionable download/import message
    const missingAssetWeight = path.join(cacheRoot, `aimnet2-${ASSETS.aimnet2.sha256}.model`);
    fs.rmSync(missingAssetWeight);
    await assert.rejects(
      () => registry.resolveConfigured('aimnet2-auto', 'aimnet2', { device: 'gpu' }),
      err => err instanceof NetError && err.code === 'PES_NET_ASSET' && /下载或导入/.test(err.message),
    );

    // 6. CPU-only local-python runtime sets runtimeDevices: { cpu: true, gpu: false } and invokes probeLocalRuntime only once per runtimeRoot
    let cpuProbeCalls = 0;
    const cpuOnlyRegistry = createNetModelRegistry({
      root: missingRoot,
      cacheRoot,
      python: fakePy,
      periodicWorker,
      platform: 'linux',
      arch: 'x64',
      managedInstallSupported: false,
      probeLocalRuntime: async () => {
        cpuProbeCalls += 1;
        return {
          torch: '2.6.0',
          cuda: false,
          mps: false,
          packages: { aimnet: '0.2.6', 'orb-models': '0.7.0' },
          solventRoot: null,
          sitePackages: [],
        };
      },
    });
    const cpuSnap = await cpuOnlyRegistry.readModels({ verify: false });
    assert.equal(cpuProbeCalls, 1);
    assert.equal(cpuSnap.gpuBackend, 'none');
    const cpuAimnet = cpuSnap.models.find(m => m.assetId === 'aimnet2');
    const cpuOrb = cpuSnap.models.find(m => m.assetId === 'orb-v3-omat');
    assert.equal(cpuAimnet.runtimeAvailable, true);
    assert.deepEqual(cpuAimnet.runtimeDevices, { cpu: true, gpu: false });
    assert.equal(cpuOrb.runtimeAvailable, true);
    assert.deepEqual(cpuOrb.runtimeDevices, { cpu: true, gpu: false });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('net-install.cjs keeps win32-x64 recipe active while POSIX returns structured unavailable with weight metadata', async () => {
  const tmp = makeTempDir('es-net-install-');
  try {
    const fakePy = writeFile(tmp, 'py/bin/python3', '#!/bin/sh\n', 0o755);
    const cacheRoot = path.join(tmp, 'net-models');

    // 1. POSIX (darwin-arm64 & linux-x64) returns unavailable with unsupportedManagedInstall + direct weight metadata
    for (const platform of ['darwin-arm64', 'linux-x64']) {
      const installer = createNetInstaller({
        root: path.join(tmp, `root-${platform}`),
        cacheRoot,
        python: fakePy,
        platform,
        spawn() {
          throw new Error('spawn unused');
        },
      });
      const planBundled = await installer.handle({ action: 'plan', assetId: 'aimnet2', device: 'gpu' });
      assert.equal(planBundled.phase, 'unavailable');
      assert.equal(planBundled.environment.ready, false);
      assert.equal(planBundled.environment.unsupportedManagedInstall, true);
      assert.equal(planBundled.requiresImport, true);
      assert.equal(planBundled.weight.fileName, ASSETS.aimnet2.fileName);
      assert.equal(planBundled.weight.bytes, ASSETS.aimnet2.bytes);
      assert.match(planBundled.weight.downloadUrl, /^https:\/\//);
      assert.equal(planBundled.weight.mirrorAvailable, false);
      assert.match(planBundled.error, /SCIYUE_PYTHON/);

      const planPet = await installer.handle({ action: 'plan', assetId: 'pet-mad-1.6-xs', device: 'cpu', mirror: 'hf-mirror' });
      assert.equal(planPet.phase, 'unavailable');
      assert.equal(planPet.weight.mirrorAvailable, true);
      assert.match(planPet.weight.downloadUrl, /^https:\/\/hf-mirror\.com\//);

      const installUser = await installer.handle({ action: 'install', assetId: 'mace-polar-1-m', device: 'cpu', part: 'environment' });
      assert.equal(installUser.phase, 'unavailable');
      assert.equal(installUser.environment.unsupportedManagedInstall, true);
      assert.equal(installUser.weight.fileName, ASSETS['mace-polar-1-m'].fileName);
      assert.match(installUser.weight.downloadUrl, /github\.com\/ACEsuit\/mace-foundations/);

      await installer.close();
    }

    // 2. win32-x64 retains managed recipe planning
    const winInstaller = createNetInstaller({
      root: path.join(tmp, 'root-win32'),
      cacheRoot,
      python: fakePy,
      platform: 'win32-x64',
      spawn() {
        throw new Error('spawn unused');
      },
    });
    const winPlan = await winInstaller.handle({ action: 'plan', assetId: 'aimnet2', device: 'gpu' });
    assert.equal(winPlan.phase, 'idle');
    assert.equal(winPlan.environment.unsupportedManagedInstall, undefined);
    assert.ok(winPlan.environment.downloadBytes > 0);
    assert.equal(winPlan.weight.fileName, ASSETS.aimnet2.fileName);
    await winInstaller.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Python MLIP and Category C cross-platform guards (D3 dylib/so discovery, CUDA failure on darwin, MPS budget/batch, delta-alpb POSIX command, bootstrap)', () => {
  const py = resolveWorkspacePython();
  const tmp = makeTempDir('es-net-py-guards-');
  try {
    const chemistryDir = path.join(ROOT, 'desktop', 'chemistry');
    const bootstrapPath = path.join(ROOT, 'desktop', 'packaging', 'pes-runtime-bootstrap.py');
    const script = `
import ast
import ctypes.util
import os
from pathlib import Path
import sys
import types

sys.path.insert(0, sys.argv[1])
if sys.argv[2]:
    sys.path.insert(0, sys.argv[2])

tmp = Path(sys.argv[3])
bootstrap_file = Path(sys.argv[4])

# 1. pes_net_dispersion: _find_dftd3_library_candidates across darwin & linux, plus ImportError hint
import pes_net_dispersion as disp

darwin_chem = tmp / 'darwin_chem'
(darwin_chem / 'deps' / 'lib').mkdir(parents=True)
dylib = darwin_chem / 'deps' / 'lib' / 'libs-dftd3.1.dylib'
dylib.write_bytes(b'fake-dylib')
cands_darwin, names_darwin = disp._find_dftd3_library_candidates(
    darwin_chem, platform='darwin', executable='/opt/x/python/bin/python3', prefix='/opt/x/python'
)
assert str(dylib) in cands_darwin, cands_darwin
assert 'libs-dftd3.dylib' in names_darwin

linux_chem = tmp / 'linux_chem'
(linux_chem / 'lib').mkdir(parents=True)
so_file = linux_chem / 'lib' / 'libs-dftd3.so.1'
so_file.write_bytes(b'fake-so')
cands_linux, names_linux = disp._find_dftd3_library_candidates(
    linux_chem, platform='linux', executable='/opt/x/python/bin/python3', prefix='/opt/x/python'
)
assert str(so_file) in cands_linux, cands_linux
assert 'libs-dftd3.so' in names_linux

if os.name != 'nt':
    orig_find = ctypes.util.find_library
    ctypes.util.find_library = lambda _name: None
    try:
        empty_chem = tmp / 'empty_chem'
        empty_chem.mkdir()
        try:
            disp.SimpleDftd3(str(tmp / 'net'), chemistry_root=str(empty_chem))
            raise AssertionError('Expected ImportError when dftd3 is missing')
        except ImportError as exc:
            assert 'simple-dftd3' in str(exc), exc
    finally:
        ctypes.util.find_library = orig_find

# 2. pes_net_cuda_failure: _driver_api_version() returns None on darwin
import pes_net_cuda_failure as cuda_fail
orig_plat = cuda_fail.sys.platform
try:
    cuda_fail.sys.platform = 'darwin'
    assert cuda_fail._driver_api_version() is None
finally:
    cuda_fail.sys.platform = orig_plat

# 3. pes_net_device_budget: MPS DeviceIdentity, cache_target, prepare_net_device, NetDeviceBudget.sample
import pes_net_device_budget as budget
mps_id = budget.DeviceIdentity('mps')
assert mps_id.cache_target == 'mps'
mock_torch = types.SimpleNamespace(device=lambda req: types.SimpleNamespace(type=str(req), index=None))
mps_budget = budget.prepare_net_device(mock_torch, 'mps')
sample = mps_budget.sample()
assert sample.source == 'mps'
assert sample.headroom() is None

# 4. pes_net_batch & pes_net_worker: MPS safety in SAME_REQUEST_MODELS & net_failure
import pes_net_batch as batch
assert 'mps' not in batch.SAME_REQUEST_MODELS
assert batch.SAME_REQUEST_MODELS.get('mps', set()) == set()

import pes_net_worker as worker
mps_err = worker.net_failure(RuntimeError('MPS backend does not support float64'), 'mps', mock_torch)
assert mps_err['code'] == 'PES_NET_DEVICE'
assert 'CPU' in mps_err['error']

# 5. pes_delta_alpb_process: _command accepts POSIX python/bin/python3 and bootstrap.py at parent.parent / parent.parent.parent
import pes_delta_alpb_process as alpb_proc
posix_rt = tmp / 'pes_rt'
(posix_rt / 'python' / 'bin').mkdir(parents=True)
py_bin = posix_rt / 'python' / 'bin' / 'python3'
py_bin.write_text('#!/bin/sh\\n', encoding='utf-8')
boot_top = posix_rt / 'bootstrap.py'
boot_top.write_text('# boot\\n', encoding='utf-8')
cmd = alpb_proc._command({'executable': str(py_bin), 'bootstrap': str(boot_top)})
assert cmd == [str(py_bin), '-I', '-B', '-X', 'utf8', '-u', str(boot_top), '--pes-delta-alpb-lane'], cmd

# 6. pes-runtime-bootstrap.py AST/source contracts for POSIX python/bin/python3 & nt add_dll_directory guard
boot_src = bootstrap_file.read_text(encoding='utf-8')
ast.parse(boot_src)
assert 'hasattr(os, "add_dll_directory") and os.name == "nt"' in boot_src
assert 'python / "bin" / "python3"' in boot_src

# 7. pes_net_worker.Broker.model_prediction with device='mps' and family='aimnet' converts float64 xyz to float32 without NameError
import numpy as np

class _MockTensor:
    def __init__(self, arr):
        self._arr = np.asarray(arr)
        self.device = 'mps'
    def item(self):
        return float(self._arr.reshape(-1)[0])
    def detach(self):
        return self
    def cpu(self):
        return self
    def numpy(self):
        return self._arr

def _mock_as_tensor(val, dtype=None, device=None):
    if dtype == 'float32':
        assert isinstance(val, np.ndarray) and val.dtype == np.float32, (type(val), getattr(val, 'dtype', None))
    return _MockTensor(val)

mps_torch = types.SimpleNamespace(
    float32='float32',
    as_tensor=_mock_as_tensor,
    tensor=lambda val, device=None: _MockTensor(val),
)
mps_broker = object.__new__(worker.Broker)
mps_broker.device = 'mps'
mps_broker.family = 'aimnet'
mps_broker.periodic_assets = {}
mps_broker.retained_aimnet_graph = None
mps_broker.torch = mps_torch
mps_broker.accelerated_eg = lambda *a, **kw: None

mps_session = types.SimpleNamespace(
    packet={'model': 'aimnet2'},
    positions=np.array([[0.0, 0.0, 0.0], [0.0, 0.0, 0.74]], dtype=np.float64),
    atoms=types.SimpleNamespace(numbers=np.array([1, 1], dtype=np.int64), info={'charge': 0, 'spin': 1}),
    static_tensors=None,
    gpu_memory_limited=False,
    eg_eager_complete=False,
)
def _mock_aimnet_calc(inputs, forces=False, hessian=False):
    assert inputs['coord']._arr.dtype == np.float32
    return {
        'energy': _MockTensor([-1.5]),
        'forces': _MockTensor([[0.0, 0.0, 0.1], [0.0, 0.0, -0.1]]),
    }

energy_out, grad_out, hess_out, details_out = mps_broker.model_prediction(
    mps_session, _mock_aimnet_calc, 1, lambda: None, lambda: None
)
assert abs(energy_out - (-1.5)) < 1e-6
assert grad_out.shape == (2, 3)
assert hess_out is None

# 8. pes_net.NetEvaluator._receive accepts any simple-dftd3 version in localPython mode while rejecting non-1.4.0 in managed mode
import json as _json
import socket as _socket
import pes_net
import pes_net_protocol as proto

def _run_receive(local_python, lib_ver):
    srv, cli = _socket.socketpair()
    try:
        ev = pes_net.NetEvaluator(
            {
                'charge': 0,
                'structure': {'atoms': [{'element': 'H'}]},
                'dispersion': {'method': 'pbe-d3-bj', 'pairCutoffAngstrom': 20.0, 'coordinationCutoffAngstrom': 20.0},
            },
            {'model': 'orb-v3-omat', 'device': 'gpu', **({'localPython': True} if local_python else {})},
        )
        ev._socket = cli
        meta = proto.encode_json({
            'device': 'mps' if local_python else 'cuda',
            'netDispersion': {
                'method': 'pbe-d3-bj',
                'device': 'cpu',
                'library': 'simple-dftd3',
                'libraryVersion': lib_ver,
                'pairCutoffAngstrom': 20.0,
                'coordinationCutoffAngstrom': 20.0,
                'modelEnergyHartree': -1.0,
                'dispersionEnergyHartree': -0.01,
            },
        })
        srv.sendall(proto.RESPONSE.pack(proto.RESULT, len(meta), -1.01, 0.02) + meta)
        return ev._receive(0, (1, 3), None)
    finally:
        srv.close()
        cli.close()

for accepted_ver in ('1.2.1', '1.5.0'):
    recv_res, _ = _run_receive(True, accepted_ver)
    assert recv_res['netDispersion']['libraryVersion'] == accepted_ver

try:
    _run_receive(False, '1.2.1')
    raise AssertionError('Expected managed mode to reject non-1.4.0 simple-dftd3')
except ValueError as exc:
    assert 'D3' in str(exc), exc

managed_ok, _ = _run_receive(False, '1.4.0')
assert managed_ok['netDispersion']['libraryVersion'] == '1.4.0'

print('NET_PY_GUARDS_OK')
`;
    const result = spawnSync(
      py.executable,
      ['-B', '-c', script, chemistryDir, py.sitePackages, tmp, bootstrapPath],
      { env: py.env, encoding: 'utf8' },
    );
    assert.equal(result.status, 0, `Python MLIP/Category C checks failed:\nSTDOUT: ${result.stdout}\nSTDERR: ${result.stderr}`);
    assert.ok(result.stdout.includes('NET_PY_GUARDS_OK'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
