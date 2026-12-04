import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { ensureDarwinRuntimeReady } from '../../scripts/native/stage-darwin-runtime.mjs';

const require = createRequire(import.meta.url);
const {
  createOrbitalBackendStore,
  requireBackend,
  requireSameBackend,
  LINUX_DEFAULT_CANDIDATES
} = require('../../desktop/orbital-runtime.cjs');
const { chemistryRuntime } = require('../../desktop/runtime.cjs');
const { currentRuntimeEnvironment } = require('../../desktop/current-runtime.cjs');

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ester-orbital-test-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/**
 * Wraps fs/promises so POSIX mode bits (0o755 vs 0o644) and symlinks are
 * faithfully represented even if the test suite runs on a Windows filesystem.
 */
function createPortablePosixFs() {
  const modes = new Map();
  const links = new Map();

  async function resolveVirtualRealpath(target) {
    let current = path.resolve(target);
    for (let depth = 0; depth < 16; depth++) {
      let replaced = false;
      for (const [linkPath, destPath] of links.entries()) {
        if (current === linkPath) {
          current = path.resolve(path.dirname(linkPath), destPath);
          replaced = true;
          break;
        }
        if (current.startsWith(linkPath + path.sep)) {
          const rest = current.slice(linkPath.length + 1);
          current = path.join(path.resolve(path.dirname(linkPath), destPath), rest);
          replaced = true;
          break;
        }
      }
      if (!replaced) break;
    }
    return fs.realpath(current);
  }

  return {
    ...fs,
    async writeExecutable(filePath, content = '#!/bin/sh\necho Multiwfn\n', mode = 0o755) {
      await fs.writeFile(filePath, content, { mode });
      const real = await fs.realpath(filePath);
      modes.set(path.resolve(filePath), mode);
      modes.set(real, mode);
    },
    async createSymlink(target, linkPath) {
      const resolvedLink = path.resolve(linkPath);
      links.set(resolvedLink, path.resolve(target));
      if (process.platform !== 'win32') {
        await fs.unlink(resolvedLink).catch(() => {});
        await fs.symlink(target, resolvedLink);
      }
    },
    async realpath(target) {
      return resolveVirtualRealpath(target);
    },
    async lstat(target, lstatOptions) {
      const resolved = path.resolve(target);
      if (process.platform === 'win32' && links.has(resolved)) {
        return {
          isDirectory: () => false,
          isFile: () => false,
          isSymbolicLink: () => true,
          mode: lstatOptions?.bigint ? 0o120777n : 0o120777,
          size: lstatOptions?.bigint ? 16n : 16,
          dev: lstatOptions?.bigint ? 0n : 0,
          ino: lstatOptions?.bigint ? 0n : 0,
        };
      }
      const stat = await fs.lstat(target, lstatOptions);
      const overrideMode = modes.get(resolved);
      if (overrideMode !== undefined) {
        const nextMode =
          typeof stat.mode === 'bigint'
            ? (stat.mode & ~0o777n) | BigInt(overrideMode)
            : (stat.mode & ~0o777) | overrideMode;
        return Object.create(stat, {
          mode: { value: nextMode, enumerable: true },
        });
      }
      return stat;
    },
  };
}

function resolveChemistryRuntimeForTest() {
  const appPath = process.cwd();
  if (process.platform === 'darwin' && process.arch === 'arm64' && !process.env.SCIYUE_PYTHON) {
    ensureDarwinRuntimeReady({ appPath, platformId: 'darwin-arm64' });
  }
  const runtime = chemistryRuntime({
    packaged: false,
    resourcesPath: appPath,
    appPath,
    environment: process.env,
  });
  const env = {
    ...process.env,
    ...currentRuntimeEnvironment({
      packaged: false,
      appPath,
      executable: runtime.executable,
      environment: process.env,
    }),
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete env[k];
  }
  return { ...runtime, env };
}

function runOrbitalWorkerCommands(runtime, requests) {
  const timeoutMs = requests.timeoutMs ?? 30000;
  return new Promise((resolve, reject) => {
    const child = spawn(runtime.executable, [...runtime.args, '--orbitals'], {
      cwd: runtime.cwd,
      env: runtime.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const messages = [];
    let buffer = '';
    let stderr = '';
    let settled = false;

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try {
          child.kill('SIGKILL');
        } catch {}
        reject(err);
      } else {
        resolve(result);
      }
    };

    const timer = setTimeout(() => {
      finish(new Error(`orbitals worker timed out after ${timeoutMs}ms; stderr=${stderr}`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let newlineIndex;
      while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (!line) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch (parseErr) {
          finish(parseErr);
          return;
        }
        messages.push(parsed);
        if (parsed.ok === false || parsed.event === 'error') {
          finish(
            new Error(
              `orbitals worker reported error: ${JSON.stringify(parsed.error || parsed)}`,
            ),
          );
          return;
        }
      }
      if (!settled && requests.onMessage) {
        try {
          requests.onMessage(messages, child);
        } catch (cbErr) {
          finish(cbErr);
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (code !== 0 && code !== null && !requests.allowNonZeroExit) {
        finish(new Error(`orbitals worker exited with ${code}: ${stderr}`));
      } else {
        finish(null, messages);
      }
    });
    for (const req of requests.initial || []) {
      child.stdin.write(JSON.stringify(req) + '\n');
    }
    if (requests.closeStdinImmediately) {
      child.stdin.end();
    }
  });
}

test('createOrbitalBackendStore resolves lowercase multiwfn, skips non-executable earlier directory candidates, and resolves POSIX symlinks', async () => {
  await withTempDir(async (root) => {
    const posixFs = createPortablePosixFs();
    const storeRoot = path.join(root, 'userData');
    await fs.mkdir(storeRoot, { recursive: true });

    const pkgRoot = path.join(root, 'Cellar', 'multiwfn', '2026.7.15');
    const cellarBinDir = path.join(pkgRoot, 'bin');
    await fs.mkdir(cellarBinDir, { recursive: true });

    // Place a non-executable Multiwfn file in pkgRoot to verify directory candidate loop continues to bin/multiwfn
    const nonExecRootCandidate = path.join(pkgRoot, 'Multiwfn');
    await posixFs.writeExecutable(nonExecRootCandidate, 'not executable document', 0o644);

    const realBinary = path.join(cellarBinDir, 'multiwfn');
    await posixFs.writeExecutable(realBinary, '#!/bin/sh\necho Multiwfn\n', 0o755);
    const canonicalBinary = await posixFs.realpath(realBinary);

    const store = createOrbitalBackendStore(storeRoot, {
      platform: 'darwin',
      env: {},
      defaultCandidates: [],
      fs: posixFs,
    });

    const unconfigured = await store.info();
    assert.equal(unconfigured.configured, false);

    // Verify Linux default candidate auto-discovery when defaultCandidates is omitted
    assert.ok(Array.isArray(LINUX_DEFAULT_CANDIDATES) && LINUX_DEFAULT_CANDIDATES.includes('/usr/local/bin/Multiwfn'));
    const linuxMockFs = {
      ...posixFs,
      async realpath(target) {
        if (target === '/opt/Multiwfn/Multiwfn') return canonicalBinary;
        if (LINUX_DEFAULT_CANDIDATES.includes(target)) return null;
        return posixFs.realpath(target);
      },
      async readFile(filePath, enc) {
        return posixFs.readFile(filePath, enc);
      },
      async lstat(target) {
        if (target === canonicalBinary) return posixFs.lstat(canonicalBinary);
        return posixFs.lstat(target);
      },
    };
    const linuxStore = createOrbitalBackendStore(path.join(root, 'linuxUserData'), {
      platform: 'linux',
      env: {},
      fs: linuxMockFs,
    });
    const linuxAutoInfo = await linuxStore.info();
    assert.equal(linuxAutoInfo.configured, true);
    assert.equal(linuxAutoInfo.path, canonicalBinary);

    // 1. Directory contains non-executable Multiwfn AND executable bin/multiwfn -> must resolve bin/multiwfn
    const fromDirWithNonExecFirst = await store.select(pkgRoot);
    assert.equal(fromDirWithNonExecFirst.configured, true);
    assert.equal(fromDirWithNonExecFirst.path, canonicalBinary);

    // 2. Selecting symlinked binary (/opt/homebrew/bin/multiwfn)
    const brewBinDir = path.join(root, 'bin');
    await fs.mkdir(brewBinDir, { recursive: true });
    const brewBinLink = path.join(brewBinDir, 'multiwfn');
    await posixFs.createSymlink(realBinary, brewBinLink);

    const fromSymlinkBinary = await store.select(brewBinLink);
    assert.equal(fromSymlinkBinary.configured, true);
    assert.equal(fromSymlinkBinary.path, canonicalBinary);

    // 3. Selecting symlinked prefix directory (/opt/homebrew/opt/multiwfn)
    const optDir = path.join(root, 'opt');
    await fs.mkdir(optDir, { recursive: true });
    const optPrefixLink = path.join(optDir, 'multiwfn');
    await posixFs.createSymlink(pkgRoot, optPrefixLink);

    const fromOptPrefix = await store.select(optPrefixLink);
    assert.equal(fromOptPrefix.configured, true);
    assert.equal(fromOptPrefix.path, canonicalBinary);

    const canonicalStat = await posixFs.lstat(canonicalBinary, { bigint: true });
    const expectedWorkPrefix =
      'es-' +
      createHash('sha256').update(path.resolve(storeRoot)).digest('hex').slice(0, 8) +
      '-';
    const expectedProgramIdentity = [
      canonicalStat.dev ?? 0,
      canonicalStat.ino ?? 0,
      canonicalStat.size ?? 0,
      canonicalStat.mtimeNs ?? BigInt(Math.trunc((canonicalStat.mtimeMs ?? 0) * 1e6)),
    ].map(String);

    const persisted = await store.info();
    assert.deepEqual(persisted, {
      configured: true,
      path: canonicalBinary,
      status: 'ready',
      source: 'configured',
      workPrefix: expectedWorkPrefix,
      programIdentity: expectedProgramIdentity,
    });
  });
});

test('createOrbitalBackendStore supports reset() and restricts bundled() and license() to win32', async () => {
  await withTempDir(async (rawRoot) => {
    const root = await fs.realpath(rawRoot);
    const posixFs = createPortablePosixFs();
    const storeRoot = path.join(root, 'userData');
    const bundledRoot = path.join(root, 'bundled-multiwfn');
    const binDir = path.join(root, 'local-bin');
    await fs.mkdir(storeRoot, { recursive: true });
    await fs.mkdir(bundledRoot, { recursive: true });
    await fs.mkdir(binDir, { recursive: true });

    const localBin = path.join(binDir, 'multiwfn');
    await posixFs.writeExecutable(localBin, '#!/bin/sh\necho Multiwfn\n', 0o755);

    const exeContent = Buffer.from('MZ-bundled-multiwfn');
    const dllContent = Buffer.from('MZ-bundled-iomp');
    const licContent = Buffer.from('Multiwfn bundled license\n');
    const sha = (buf) => createHash('sha256').update(buf).digest('hex');
    await fs.writeFile(path.join(bundledRoot, 'Multiwfn.exe'), exeContent, { mode: 0o755 });
    await fs.writeFile(path.join(bundledRoot, 'libiomp5md.dll'), dllContent);
    await fs.writeFile(path.join(bundledRoot, 'LICENSE.txt'), licContent);
    await fs.writeFile(
      path.join(bundledRoot, 'provenance.json'),
      JSON.stringify({
        schema: 'es-bundled-multiwfn/v1',
        version: '2026.1.1',
        updateDate: '2026-01-01',
        files: {
          'Multiwfn.exe': { bytes: exeContent.length, sha256: sha(exeContent) },
          'libiomp5md.dll': { bytes: dllContent.length, sha256: sha(dllContent) },
          'LICENSE.txt': { bytes: licContent.length, sha256: sha(licContent) },
        },
      }),
      'utf8',
    );

    // 1. On darwin / linux, bundled() and license() must stay disabled even when bundledRoot is provided,
    // and reset() clears the user-selected executable cleanly.
    for (const platform of ['darwin', 'linux']) {
      const platformStoreRoot = path.join(storeRoot, platform);
      await fs.mkdir(platformStoreRoot, { recursive: true });
      const store = createOrbitalBackendStore(platformStoreRoot, {
        platform,
        env: {},
        defaultCandidates: [],
        bundledRoot,
        fs: posixFs,
      });
      assert.equal(await store.license(), undefined);
      const initial = await store.info();
      assert.equal(initial.configured, false);
      assert.equal(initial.source, undefined);

      const selected = await store.select(localBin);
      assert.equal(selected.configured, true);
      assert.equal(selected.source, 'configured');

      const resetInfo = await store.reset();
      assert.equal(resetInfo.configured, false);
      assert.equal(resetInfo.status, 'unconfigured');
    }

    // 2. On win32, bundled() & license() remain functional and reset() falls back to bundled().
    const winStoreRoot = path.join(storeRoot, 'win32');
    await fs.mkdir(winStoreRoot, { recursive: true });
    const winCustomExe = path.join(root, 'custom-win', 'Multiwfn.exe');
    await fs.mkdir(path.dirname(winCustomExe), { recursive: true });
    await fs.writeFile(winCustomExe, 'MZ-custom');
    const winStore = createOrbitalBackendStore(winStoreRoot, {
      platform: 'win32',
      env: {},
      defaultCandidates: [],
      bundledRoot,
    });
    assert.equal(await winStore.license(), await fs.realpath(path.join(bundledRoot, 'LICENSE.txt')));
    const winSelected = await winStore.select(winCustomExe);
    assert.equal(winSelected.source, 'configured');
    const winReset = await winStore.reset();
    assert.equal(winReset.configured, true);
    assert.equal(winReset.source, 'bundled');
    assert.equal(winReset.path, await fs.realpath(path.join(bundledRoot, 'Multiwfn.exe')));
  });
});

test('createOrbitalBackendStore supports selectWorkDirectory, requireBackend, and requireSameBackend on POSIX', async () => {
  await withTempDir(async (rawRoot) => {
    const root = await fs.realpath(rawRoot);
    const posixFs = createPortablePosixFs();
    const storeRoot = path.join(root, 'userData');
    const binDir = path.join(root, 'multiwfn-bin');
    const workDir = path.join(root, 'work-dir');
    const altWorkDir = path.join(root, 'work-dir-alt');
    const altBinDir = path.join(root, 'multiwfn-bin-alt');
    await fs.mkdir(storeRoot, { recursive: true });
    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(workDir, { recursive: true });
    await fs.mkdir(altWorkDir, { recursive: true });
    await fs.mkdir(altBinDir, { recursive: true });

    const binaryPath = path.join(binDir, 'multiwfn');
    const altBinaryPath = path.join(altBinDir, 'multiwfn');
    await posixFs.writeExecutable(binaryPath, '#!/bin/sh\necho Multiwfn\n', 0o755);
    await posixFs.writeExecutable(altBinaryPath, '#!/bin/sh\necho Multiwfn alt\n', 0o755);

    const store = createOrbitalBackendStore(storeRoot, {
      platform: 'darwin',
      env: {},
      defaultCandidates: [],
      fs: posixFs,
    });

    const missingInfo = await store.info();
    assert.throws(() => requireBackend(missingInfo, 'ORBITAL'), /ORBITAL_BACKEND_MISSING/);

    await store.select(binaryPath);
    const configured = await store.selectWorkDirectory(workDir);
    assert.equal(configured.configured, true);
    assert.equal(configured.status, 'ready');
    assert.equal(configured.workDirectory, await posixFs.realpath(workDir));
    assert.equal(configured.workDirectoryIdentity.path, await posixFs.realpath(workDir));

    const readyInfo = requireBackend(configured, 'ORBITAL');
    assert.equal(readyInfo.path, await posixFs.realpath(binaryPath));
    const refreshedReadyInfo = await store.info();
    assert.doesNotThrow(() => requireSameBackend(refreshedReadyInfo, readyInfo, 'ORBITAL'));

    // Switching work directory invalidates requireSameBackend
    const switchedWork = await store.selectWorkDirectory(altWorkDir);
    assert.throws(() => requireSameBackend(switchedWork, readyInfo, 'ORBITAL'), /ORBITAL_BACKEND_CHANGED/);

    // Resetting work directory to null succeeds cleanly, and switching binary invalidates requireSameBackend
    const clearedWork = await store.selectWorkDirectory(null);
    assert.equal(clearedWork.workDirectory, undefined);
    assert.equal(clearedWork.workDirectoryIdentity, undefined);
    const baselineNoWork = requireBackend(clearedWork, 'ORBITAL');
    const switchedBin = await store.select(altBinaryPath);
    assert.throws(() => requireSameBackend(switchedBin, baselineNoWork, 'ORBITAL'), /ORBITAL_BACKEND_CHANGED/);

    // Missing work directory marks workDirectoryError and fails requireBackend
    await store.selectWorkDirectory(workDir);
    await fs.rm(workDir, { recursive: true, force: true });
    const brokenWorkInfo = await store.info();
    assert.equal(brokenWorkInfo.status, 'work-directory-unavailable');
    assert.ok(brokenWorkInfo.workDirectoryError);
    assert.throws(() => requireBackend(brokenWorkInfo, 'ORBITAL'), /ORBITAL_WORK_DIRECTORY_UNAVAILABLE/);
  });
});

test('createOrbitalBackendStore supports SCIYUE_MULTIWFN / Multiwfnpath env discovery, falls back on invalid orbital-backend.json, and respects user select()', async () => {
  await withTempDir(async (root) => {
    const posixFs = createPortablePosixFs();
    const storeRoot = path.join(root, 'userData');
    await fs.mkdir(storeRoot, { recursive: true });

    const sciyueEnvDir = path.join(root, 'sciyue-mw', 'bin');
    const envDir = path.join(root, 'env-mw', 'bin');
    const autoDir = path.join(root, 'auto', 'bin');
    const customDir = path.join(root, 'custom', 'bin');
    await fs.mkdir(sciyueEnvDir, { recursive: true });
    await fs.mkdir(envDir, { recursive: true });
    await fs.mkdir(autoDir, { recursive: true });
    await fs.mkdir(customDir, { recursive: true });

    const sciyueEnvBin = path.join(sciyueEnvDir, 'multiwfn');
    const envBin = path.join(envDir, 'multiwfn');
    const autoBin = path.join(autoDir, 'multiwfn');
    const customBin = path.join(customDir, 'Multiwfn');
    await posixFs.writeExecutable(sciyueEnvBin, '#!/bin/sh\n', 0o755);
    await posixFs.writeExecutable(envBin, '#!/bin/sh\n', 0o755);
    await posixFs.writeExecutable(autoBin, '#!/bin/sh\n', 0o755);
    await posixFs.writeExecutable(customBin, '#!/bin/sh\n', 0o755);

    // 1a. SCIYUE_MULTIWFN takes priority over Multiwfnpath and defaultCandidates
    const sciyueStore = createOrbitalBackendStore(storeRoot, {
      platform: 'darwin',
      env: { SCIYUE_MULTIWFN: sciyueEnvBin, Multiwfnpath: envDir },
      defaultCandidates: [autoBin],
      fs: posixFs,
    });
    const fromSciyueEnv = await sciyueStore.info();
    assert.equal(fromSciyueEnv.configured, true);
    assert.equal(fromSciyueEnv.path, await posixFs.realpath(sciyueEnvBin));

    // 1b. Invalid SCIYUE_MULTIWFN falls back to Multiwfnpath
    const envStore = createOrbitalBackendStore(storeRoot, {
      platform: 'darwin',
      env: { SCIYUE_MULTIWFN: path.join(root, 'nonexistent', 'multiwfn'), Multiwfnpath: envDir },
      defaultCandidates: [autoBin],
      fs: posixFs,
    });
    const fromEnv = await envStore.info();
    assert.equal(fromEnv.configured, true);
    assert.equal(fromEnv.path, await posixFs.realpath(envBin));

    // 2. Corrupted or stale orbital-backend.json falls back cleanly to defaultCandidates
    await fs.writeFile(
      path.join(storeRoot, 'orbital-backend.json'),
      JSON.stringify({ schema: 1, path: path.join(root, 'deleted', 'Multiwfn') }),
      'utf8',
    );
    const store = createOrbitalBackendStore(storeRoot, {
      platform: 'darwin',
      env: {},
      defaultCandidates: [path.join(root, 'missing', 'multiwfn'), autoBin],
      fs: posixFs,
    });

    const discovered = await store.info();
    assert.equal(discovered.configured, true);
    assert.equal(discovered.path, await posixFs.realpath(autoBin));

    // 3. Explicit user selection overrides auto-discovered candidate
    const selected = await store.select(customDir);
    assert.equal(selected.configured, true);
    assert.equal(selected.path, await posixFs.realpath(customBin));

    const afterSelect = await store.info();
    assert.equal(afterSelect.configured, true);
    assert.equal(afterSelect.path, await posixFs.realpath(customBin));
  });
});

test('createOrbitalBackendStore rejects empty/missing paths, non-Multiwfn binaries, non-executable POSIX files, and win32 symlinks', async () => {
  await withTempDir(async (root) => {
    const posixFs = createPortablePosixFs();
    const storeRoot = path.join(root, 'userData');
    await fs.mkdir(storeRoot, { recursive: true });

    const wrongName = path.join(root, 'other-tool');
    await posixFs.writeExecutable(wrongName, '#!/bin/sh\n', 0o755);

    const nonExecDir = path.join(root, 'noexec');
    await fs.mkdir(nonExecDir, { recursive: true });
    const nonExecBin = path.join(nonExecDir, 'multiwfn');
    await posixFs.writeExecutable(nonExecBin, 'not-executable', 0o644);

    const posixStore = createOrbitalBackendStore(storeRoot, {
      platform: 'darwin',
      env: {},
      defaultCandidates: [],
      fs: posixFs,
    });

    await assert.rejects(() => posixStore.select(''), /Select a local Multiwfn executable/);
    await assert.rejects(
      () => posixStore.select(path.join(root, 'does-not-exist', 'multiwfn')),
      { code: 'MULTIWFN_PROGRAM_NOT_FOUND' },
    );
    await assert.rejects(
      () => posixStore.select(wrongName),
      (err) => err?.code === 'MULTIWFN_PROGRAM_UNAVAILABLE' && /Select a local Multiwfn executable/.test(err.message),
    );
    await assert.rejects(
      () => posixStore.select(nonExecBin),
      (err) => err?.code === 'MULTIWFN_PROGRAM_UNAVAILABLE' && /Multiwfn executable must be executable/.test(err.message),
    );
    await assert.rejects(
      () => posixStore.selectWorkDirectory(path.join(root, 'missing-work-dir')),
      { code: 'MULTIWFN_WORK_DIRECTORY_UNAVAILABLE' },
    );

    const corruptStoreRoot = path.join(root, 'corruptUserData');
    await fs.mkdir(corruptStoreRoot, { recursive: true });
    await fs.writeFile(path.join(corruptStoreRoot, 'orbital-backend.json'), '{not-valid-json', 'utf8');
    const corruptStore = createOrbitalBackendStore(corruptStoreRoot, {
      platform: 'darwin',
      env: {},
      defaultCandidates: [],
      fs: posixFs,
    });
    const validBin = path.join(root, 'valid-mw', 'Multiwfn');
    await fs.mkdir(path.dirname(validBin), { recursive: true });
    await posixFs.writeExecutable(validBin, '#!/bin/sh\n', 0o755);
    await assert.rejects(() => corruptStore.select(validBin), { code: 'MULTIWFN_CONFIGURATION_READ_FAILED' });

    const winDir = path.join(root, 'win');
    await fs.mkdir(winDir, { recursive: true });
    const winExe = path.join(winDir, 'Multiwfn.exe');
    await fs.writeFile(winExe, 'MZ-fake', { mode: 0o755 });
    const fakeWinLink = path.join(root, 'Multiwfn.exe');

    const normalizeMockWinPath = target =>
      process.platform !== 'win32' && typeof target === 'string' && target.startsWith('\\')
        ? target.replace(/\\/g, '/')
        : target;

    const mockWinFs = {
      ...fs,
      async realpath(target) {
        return fs.realpath(normalizeMockWinPath(target));
      },
      async lstat(target, lstatOptions) {
        const normalized = normalizeMockWinPath(target);
        if (path.resolve(normalized) === path.resolve(fakeWinLink)) {
          return {
            isDirectory: () => false,
            isFile: () => false,
            isSymbolicLink: () => true,
            size: lstatOptions?.bigint ? 10n : 10,
            dev: lstatOptions?.bigint ? 0n : 0,
            ino: lstatOptions?.bigint ? 0n : 0,
          };
        }
        return fs.lstat(normalized, lstatOptions);
      },
    };

    const winStore = createOrbitalBackendStore(storeRoot, {
      platform: 'win32',
      env: {},
      defaultCandidates: [],
      fs: mockWinFs,
    });
    await assert.rejects(
      () => winStore.select(fakeWinLink),
      /Multiwfn executable must be a regular file/,
    );
    const winSelected = await winStore.select(winDir);
    assert.equal(winSelected.configured, true);
    assert.equal(winSelected.path, await fs.realpath(winExe));
  });
});

test('engine.py --orbitals resolves ../etc/multiwfn/settings.ini fallback and executes orbital generation with installed macOS Multiwfn CLI', async () => {
  const runtime = resolveChemistryRuntimeForTest();

  await withTempDir(async (root) => {
    const binDir = path.join(root, 'prefix', 'bin');
    const etcDir = path.join(root, 'prefix', 'etc', 'multiwfn');
    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(etcDir, { recursive: true });

    const fakeExe = path.join(binDir, 'multiwfn');
    const etcSettings = path.join(etcDir, 'settings.ini');
    await fs.writeFile(fakeExe, '#!/bin/sh\n', { mode: 0o755 });
    await fs.writeFile(etcSettings, '  nthreads= 6 // custom threads\n', 'utf8');

    const stdout = execFileSync(runtime.executable, [...runtime.args, '--orbitals'], {
      cwd: runtime.cwd,
      env: runtime.env,
      input: JSON.stringify({ id: 'res-1', operation: 'resources', executable: fakeExe }) + '\n',
      encoding: 'utf8',
      timeout: 30000,
    });
    const reply = JSON.parse(stdout.trim().split('\n')[0]);
    assert.equal(reply.ok, true);
    assert.equal(reply.resources.settingsPresent, true);
    assert.equal(reply.resources.threads, 6);
    assert.equal(reply.resources.threadSource, 'settings');
    assert.equal(reply.resources.settingsPath, await fs.realpath(etcSettings));

    const hostMultiwfn = '/opt/homebrew/opt/multiwfn/bin/multiwfn';
    if (process.platform === 'darwin' && fsSync.existsSync(hostMultiwfn)) {
      const store = createOrbitalBackendStore(path.join(root, 'liveUserData'), {
        platform: 'darwin',
        env: {},
      });
      const backendInfo = await store.info();
      assert.equal(backendInfo.configured, true);

      const fchkPath = path.join(root, 'h2.fchk');
      await fs.writeFile(
        fchkPath,
        `H2 test
SP RHF STO-3G
Number of atoms                            I               2
Charge                                     I               0
Multiplicity                               I               1
Number of electrons                        I               2
Number of alpha electrons                  I               1
Number of beta electrons                   I               1
Number of basis functions                  I               2
Number of independent functions            I               2
Atomic numbers                             I   N=           2
           1           1
Nuclear charges                            R   N=           2
  1.00000000E+00  1.00000000E+00
Current cartesian coordinates              R   N=           6
  0.00000000E+00  0.00000000E+00  0.00000000E+00  0.00000000E+00  0.00000000E+00
  1.40000000E+00
Shell types                                I   N=           2
           0           0
Number of primitives per shell             I   N=           2
           1           1
Shell to atom map                          I   N=           2
           1           2
Primitive exponents                        R   N=           2
  3.42525091E+00  3.42525091E+00
Contraction coefficients                   R   N=           2
  1.00000000E+00  1.00000000E+00
Alpha Orbital Energies                     R   N=           2
 -5.78202969E-01  6.70267765E-01
Alpha MO coefficients                      R   N=           4
  5.48934041E-01  5.48934041E-01  1.21146407E+00 -1.21146407E+00
`,
        'utf8',
      );

      const grid = {
        originBohr: [-2.0, -2.0, -2.0],
        axesBohr: [
          [1.0, 0.0, 0.0],
          [0.0, 1.0, 0.0],
          [0.0, 0.0, 1.0],
        ],
        dimensions: [4, 4, 4],
      };

      let closed = false;
      const messages = await runOrbitalWorkerCommands(runtime, {
        initial: [
          {
            id: 'open-1',
            operation: 'open',
            sessionId: 'sess-1',
            executable: backendInfo.path,
            sourcePath: fchkPath,
            workspacePath: root,
            grid,
            threads: 2,
            mode: 'selected',
          },
          {
            id: 'gen-1',
            operation: 'generate-one',
            sessionId: 'sess-1',
            orbitalId: 'restricted:1',
            generation: 1,
          },
        ],
        onMessage(msgs, child) {
          if (
            !closed &&
            msgs.some((m) => m.event === 'state' && m.state === 'complete' && m.completed === 1)
          ) {
            closed = true;
            child.stdin.write(
              JSON.stringify({ id: 'close-1', operation: 'close', sessionId: 'sess-1' }) + '\n',
            );
            child.stdin.end();
          }
        },
      });

      const progressMsg = messages.find(
        (m) => m.event === 'progress' && m.orbital?.id === 'restricted:1',
      );
      assert.ok(progressMsg, 'Expected orbital progress event from Multiwfn CLI');
      assert.equal(progressMsg.backend.name, 'Multiwfn');
      assert.equal(progressMsg.backend.threads, 2);
    }
  });
});
