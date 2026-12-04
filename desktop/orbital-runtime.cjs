'use strict';
const fsDefault = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { assert, plain, string } = require('./security.cjs');
const { configurationError, programPathError, writeConfiguration } = require('./backend-configuration.cjs');

const DARWIN_DEFAULT_CANDIDATES = Object.freeze([
  '/opt/homebrew/opt/multiwfn/bin/multiwfn',
  '/opt/homebrew/bin/multiwfn',
  '/usr/local/opt/multiwfn/bin/multiwfn',
  '/usr/local/bin/multiwfn',
]);

const LINUX_DEFAULT_CANDIDATES = Object.freeze([
  '/usr/local/bin/Multiwfn',
  '/usr/local/bin/multiwfn',
  '/opt/Multiwfn/Multiwfn',
  '/opt/multiwfn/multiwfn',
  '/usr/bin/Multiwfn',
  '/usr/bin/multiwfn',
]);

const POSIX_DIRECTORY_CANDIDATES = Object.freeze([
  'Multiwfn',
  'multiwfn',
  path.posix.join('bin', 'Multiwfn'),
  path.posix.join('bin', 'multiwfn'),
]);

function isValidPosixExecutable(candidatePath, stat) {
  return Boolean(
    stat?.isFile() &&
      !stat.isSymbolicLink() &&
      /^Multiwfn(?:\.exe)?$/i.test(path.basename(candidatePath)) &&
      (Number(stat.mode) & 0o111) !== 0,
  );
}

function diagnostic(error, type, target) {
  return [`阶段：${type}`, target && `路径长度：${target.length}`, error.code && `系统码：${error.code}`, error.message].filter(Boolean).join('\n');
}

function resolvePlatformPath(value, platform) {
  return platform === 'win32' ? path.win32.resolve(value) : path.resolve(value);
}

async function directoryIdentity(directory, io = fsDefault, platform = process.platform) {
  const pathImpl = platform === 'win32' ? path.win32 : path;
  assert(
    string(directory, 4096) && (pathImpl.isAbsolute(directory) || path.isAbsolute(directory)) && !/^[/\\]{2}/.test(directory),
    'Select an absolute local directory',
  );
  const stat = await io.lstat(directory, { bigint: true });
  const real = await io.realpath(directory);
  const normalize = value => platform === 'win32' ? resolvePlatformPath(value, platform).toLowerCase() : resolvePlatformPath(value, platform);
  assert(stat.isDirectory() && !stat.isSymbolicLink() && normalize(real) === normalize(directory), 'Select a regular directory without linked ancestors');
  return { path: real, device: String(stat.dev ?? 0), file: String(stat.ino ?? 0) };
}

function sameDirectory(a, b) {
  return a.path === b.path && a.device === b.device && a.file === b.file;
}

function programIdentity(stat) {
  const mtimeNs = stat.mtimeNs ?? BigInt(Math.trunc((stat.mtimeMs ?? 0) * 1e6));
  return [stat.dev ?? 0, stat.ino ?? 0, stat.size ?? 0, mtimeNs].map(String);
}

function externalVersion(bytes) {
  const marker = Buffer.from('Version ');
  let found = -1;
  while ((found = bytes.indexOf(marker, found + 1)) !== -1) {
    const row = bytes.toString('ascii', found, Math.min(bytes.length, found + 120));
    const current = /^Version ((\d{4})\.(\d{1,2})\.(\d{1,2})) \(release date is the same as version name\)/.exec(row);
    const legacy = /^Version (\d+\.\d+(?:\(dev\))?), update date: (\d{4})-([A-Z][a-z]{2})-(\d{1,2})/.exec(row);
    if (!current && !legacy) continue;
    const [, version, year, month, day] = current ?? legacy;
    const number = current ? Number(month) : ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].indexOf(month) + 1;
    const updateDate = [year, String(number).padStart(2, '0'), day.padStart(2, '0')].join('-');
    const date = new Date(updateDate + 'T00:00:00.000Z');
    if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === updateDate) return { version, updateDate };
  }
  return {};
}

function requireBackend(info, domain) {
  if (info.configured && string(info.path, 4096) && !info.workDirectoryError) return info;
  const suffix = info.workDirectoryError ? 'WORK_DIRECTORY_UNAVAILABLE' :
    info.status === 'configuration-invalid' ? 'BACKEND_CONFIGURATION_INVALID' :
    info.status === 'program-unavailable' ? 'BACKEND_PROGRAM_UNAVAILABLE' : 'BACKEND_MISSING';
  throw new Error(`${domain}_${suffix}: ${info.workDirectoryError ?? info.details ?? info.message ?? '请选择本机 Multiwfn'}`);
}

function backendKey(info) {
  return JSON.stringify([info.path, info.programIdentity, info.workDirectoryIdentity]);
}

function requireSameBackend(info, opened, domain) {
  requireBackend(info, domain);
  assert(backendKey(info) === backendKey(opened), `${domain}_BACKEND_CHANGED: Multiwfn 程序或临时目录已变化，请重新打开此分析来源；已有结果保留。`);
}

async function createRunDirectory(backend, jobRoot, prefix, io = fsDefault, platform = process.platform) {
  const expected = backend?.workDirectoryIdentity;
  try {
    if (!expected) {
      await io.mkdir(jobRoot, { recursive: true });
      return { root: jobRoot, directory: await io.mkdtemp(path.join(jobRoot, prefix)) };
    }
    assert(sameDirectory(await directoryIdentity(expected.path, io, platform), expected), 'Selected work directory identity changed');
    if (typeof io.statfs === 'function') {
      const space = await io.statfs(expected.path, { bigint: true });
      assert(BigInt(space.bavail ?? 0) > 0n && BigInt(space.bsize ?? 0) > 0n, 'The selected work directory has no available capacity');
    }
    const directory = await io.mkdtemp(path.join(expected.path, backend.workPrefix + prefix));
    const identity = await directoryIdentity(directory, io, platform);
    assert(sameDirectory(await directoryIdentity(expected.path, io, platform), expected), 'Selected work directory identity changed');
    return { root: expected.path, directory, identity };
  } catch (error) {
    const code = error.code === 'ENAMETOOLONG' ? 'MULTIWFN_WORK_PATH_LONG' : 'MULTIWFN_WORK_DIRECTORY_UNAVAILABLE';
    throw new Error(code + ': ' + diagnostic(error, '临时运行目录', expected?.path ?? jobRoot), { cause: error });
  }
}

async function verifyRunDirectory(run, io = fsDefault, platform = process.platform) {
  if (!run?.identity) return;
  try {
    assert(sameDirectory(await directoryIdentity(run.directory, io, platform), run.identity), 'Owned run directory identity changed');
  } catch (error) {
    throw new Error('MULTIWFN_WORK_DIRECTORY_UNAVAILABLE: ' + diagnostic(error, '核对临时运行目录', run.directory), { cause: error });
  }
}

function createOrbitalBackendStore(root, options = {}) {
  const {
    platform = process.platform,
    env = process.env,
    defaultCandidates,
    fs = fsDefault,
    bundledRoot,
  } = options;
  const pathImpl = platform === 'win32' ? path.win32 : path;
  const location = path.join(root, 'orbital-backend.json');
  const workPrefix = 'es-' + createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 8) + '-';
  let verifiedBundle;
  let reportedExternal;
  async function checked(executable) {
    assert(
      string(executable, 4096) && (pathImpl.isAbsolute(executable) || path.isAbsolute(executable)) && !/^[/\\]{2}/.test(executable),
      'Select a local Multiwfn executable',
    );
    try {
      if (platform === 'win32') {
        const selected = await fs.lstat(executable, { bigint: true }).catch(error => {
          if (!/^Multiwfn(?:\.exe)?$/i.test(pathImpl.basename(executable))) {
            throw new Error('Select a local Multiwfn executable or directory', { cause: error });
          }
          throw error;
        });
        if (selected.isDirectory() && !selected.isSymbolicLink()) {
          executable = pathImpl.join(executable, 'Multiwfn.exe');
        }
        assert(
          /^Multiwfn(?:\.exe)?$/i.test(pathImpl.basename(executable)),
          'Select a local Multiwfn executable',
        );
        const stat = await fs.lstat(executable, { bigint: true });
        assert(stat.isFile() && !stat.isSymbolicLink(), 'Multiwfn executable must be a regular file');
        return {
          path: await fs.realpath(executable),
          programIdentity: programIdentity(stat),
        };
      }
      let resolved = await fs.realpath(executable);
      let stat = await fs.lstat(resolved, { bigint: true });
      if (stat?.isDirectory() && !stat.isSymbolicLink()) {
        for (const relative of POSIX_DIRECTORY_CANDIDATES) {
          const candidate = await fs.realpath(path.join(resolved, relative)).catch(() => null);
          if (!candidate) continue;
          const candidateStat = await fs.lstat(candidate, { bigint: true }).catch(() => null);
          if (isValidPosixExecutable(candidate, candidateStat)) {
            resolved = candidate;
            stat = candidateStat;
            break;
          }
        }
      }
      assert(
        stat?.isFile() && !stat.isSymbolicLink() && /^Multiwfn(?:\.exe)?$/i.test(path.basename(resolved)),
        'Select a local Multiwfn executable',
      );
      assert((Number(stat.mode) & 0o111) !== 0, 'Multiwfn executable must be executable');
      return {
        path: resolved,
        programIdentity: programIdentity(stat),
      };
    } catch (error) { throw await programPathError('MULTIWFN', 'Multiwfn', executable, error); }
  }

  async function read() {
    let stat;
    try { stat = await fs.lstat(location); }
    catch (error) { if (error.code === 'ENOENT') return { schema: 1 }; throw error; }
    assert(stat.isFile() && !stat.isSymbolicLink() && stat.size <= 16384, 'Invalid orbital backend configuration');
    const value = JSON.parse(await fs.readFile(location, 'utf8'));
    assert(plain(value) && value.schema === 1 &&
      (value.path === undefined || string(value.path, 4096)) &&
      (value.workDirectory === undefined || plain(value.workDirectory) && string(value.workDirectory.path, 4096) &&
        typeof value.workDirectory.device === 'string' && typeof value.workDirectory.file === 'string'), 'Invalid orbital backend configuration');
    return value;
  }
  async function bundled() {
    if (platform !== 'win32' || !bundledRoot) return undefined;
    const rootIdentity = await directoryIdentity(bundledRoot, fs, platform);
    const manifestPath = path.join(bundledRoot, 'provenance.json');
    async function member(name, limit) {
      const file = path.join(bundledRoot, name);
      const stat = await fs.lstat(file, { bigint: true });
      assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n && stat.size <= BigInt(limit),
        'Invalid bundled Multiwfn member');
      return { file, stat, key: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':') };
    }
    const manifestFile = await member('provenance.json', 16384);
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    assert(plain(manifest) && manifest.schema === 'es-bundled-multiwfn/v1' &&
      /^\d{4}\.\d{1,2}\.\d{1,2}$/.test(manifest.version) &&
      /^\d{4}-\d{2}-\d{2}$/.test(manifest.updateDate) && plain(manifest.files),
    'Invalid bundled Multiwfn metadata');
    const selected = await checked(path.join(bundledRoot, 'Multiwfn.exe'));
    const members = await Promise.all([
      member('Multiwfn.exe', 128 * 1024 * 1024), member('libiomp5md.dll', 32 * 1024 * 1024),
      member('LICENSE.txt', 1024 * 1024),
    ]);
    const selectedIdentity = programIdentity(members[0].stat);
    assert(selected.programIdentity.every((key, index) => key === selectedIdentity[index]),
      'Bundled Multiwfn executable changed during selection');
    const verificationKey = [manifestFile.key, ...members.map(row => row.key)].join('/');
    if (verifiedBundle !== verificationKey) {
      for (const row of members) {
        const expected = manifest.files[path.basename(row.file)];
        assert(expected?.bytes === Number(row.stat.size) && /^[a-f0-9]{64}$/.test(expected.sha256) &&
          createHash('sha256').update(await fs.readFile(row.file)).digest('hex') === expected.sha256,
        'Bundled Multiwfn member does not match its provenance');
      }
      const current = await Promise.all(members.map(row => member(path.basename(row.file), Number(row.stat.size))));
      assert(manifestFile.key === (await member('provenance.json', 16384)).key &&
        current.every((item, index) => item.key === members[index].key), 'Bundle changed during verification');
      verifiedBundle = verificationKey;
    }
    assert(sameDirectory(rootIdentity, await directoryIdentity(bundledRoot, fs, platform)), 'Bundled Multiwfn directory changed');
    return { ...selected, source: 'bundled', version: manifest.version, updateDate: manifest.updateDate,
      licensePath: members[2].file };
  }
  async function externalMetadata(selected) {
    const key = backendKey(selected);
    if (reportedExternal?.key === key) return reportedExternal.data;
    try {
      const file = await fs.open(selected.path, 'r');
      try {
        const stat = await file.stat({ bigint: true });
        const pinned = programIdentity(stat);
        if (!stat.isFile() || stat.size > 128n * 1024n * 1024n ||
          !selected.programIdentity.every((value, index) => value === pinned[index])) return {};
        const bytes = Buffer.alloc(Number(stat.size));
        let length = 0;
        while (length < bytes.length) {
          const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
          if (bytesRead === 0) return {};
          length += bytesRead;
        }
        if ((await file.stat({ bigint: true })).ctimeNs !== stat.ctimeNs ||
          backendKey(await checked(selected.path)) !== key) return {};
        const data = externalVersion(bytes);
        reportedExternal = { key, data };
        return data;
      } finally {
        await file.close();
      }
    } catch {
      return {};
    }
  }
  async function info() {
    let value;
    let configError = null;
    try {
      value = await read();
    } catch (error) {
      configError = error;
      value = {};
    }

    const result = { configured: false, status: 'unconfigured', workPrefix };
    if (value.path) {
      try {
        const selected = await checked(value.path);
        Object.assign(result, selected, await externalMetadata(selected), { configured: true, status: 'ready', source: 'configured' });
      } catch (error) {
        Object.assign(result, {
          path: value.path,
          source: 'configured',
          status: 'program-unavailable',
          details: diagnostic(error, '定位程序', value.path),
          ...(platform === 'win32' && bundledRoot ? { message: '请修复所选 Multiwfn 路径，或切回随包版。' } : {}),
        });
      }
    } else if (platform === 'win32' && bundledRoot) {
      try {
        Object.assign(result, await bundled(), { configured: true, status: 'ready' });
      } catch (error) {
        Object.assign(result, {
          source: 'bundled',
          status: 'program-unavailable',
          details: diagnostic(error, '核验随包程序', bundledRoot),
          message: '请修复随包文件或选择本机 Multiwfn。',
        });
      }
    }

    if (!result.configured && platform !== 'win32') {
      const candidates = [
        env?.SCIYUE_MULTIWFN,
        env?.Multiwfnpath,
        ...(Array.isArray(defaultCandidates)
          ? defaultCandidates
          : platform === 'darwin'
            ? DARWIN_DEFAULT_CANDIDATES
            : platform === 'linux'
              ? LINUX_DEFAULT_CANDIDATES
              : []),
      ];
      for (const candidate of candidates) {
        if (!string(candidate, 4096)) continue;
        try {
          const selected = await checked(candidate);
          Object.assign(result, selected, await externalMetadata(selected), { configured: true, status: 'ready' });
          delete result.details;
          delete result.message;
          delete result.source;
          break;
        } catch {}
      }
    }

    if (!result.configured && configError) {
      return { configured: false, status: 'configuration-invalid', details: diagnostic(configError, '读取配置', location) };
    }

    if (value.workDirectory) {
      result.workDirectory = value.workDirectory.path;
      try {
        const identity = await directoryIdentity(result.workDirectory, fs, platform);
        assert(sameDirectory(identity, value.workDirectory), 'Selected work directory identity changed');
        result.workDirectoryIdentity = identity;
      } catch (error) {
        result.workDirectoryError = diagnostic(error, '定位临时运行目录', result.workDirectory);
        if (result.configured) {
          result.status = 'work-directory-unavailable';
          result.details = result.workDirectoryError;
        }
      }
    }
    if (!result.configured && !result.message) {
      result.message = '请选择本机 Multiwfn 程序或所在文件夹，用于轨道与数值分析。';
    }
    return result;
  }

  let writing = Promise.resolve();
  function update(fields) {
    const task = writing.then(async () => {
      const value = await read().catch(error => {
        throw configurationError('MULTIWFN_CONFIGURATION_READ_FAILED', '无法读取已有 Multiwfn 配置，已保留原文件。', location, error);
      });
      try {
        await fs.mkdir(root, { recursive: true });
        await writeConfiguration(location, { ...value, ...fields });
      } catch (error) {
        throw configurationError('MULTIWFN_CONFIGURATION_WRITE_FAILED', '无法保存 Multiwfn 配置，已保留原文件。', location, error);
      }
      return info();
    });
    writing = task.catch(() => {});
    return task;
  }

  async function select(executable) {
    const selected = await checked(executable);
    return update({ path: selected.path });
  }

  async function selectWorkDirectory(directory) {
    if (directory === null) return update({ workDirectory: undefined });
    let identity;
    try {
      identity = await directoryIdentity(directory, fs, platform);
      const probe = await createRunDirectory({ workDirectoryIdentity: identity, workPrefix }, root, 'probe-', fs, platform);
      await verifyRunDirectory(probe, fs, platform);
      await fs.rmdir(probe.directory);
    } catch (error) {
      throw configurationError('MULTIWFN_WORK_DIRECTORY_UNAVAILABLE', '无法使用所选 Multiwfn 临时运行目录。', directory, error);
    }
    return update({ workDirectory: identity });
  }
  return {
    info,
    select,
    selectWorkDirectory,
    reset() { return update({ path: undefined }); },
    async license() { return (await bundled())?.licensePath; },
  };
}

module.exports = {
  createOrbitalBackendStore,
  requireBackend,
  backendKey,
  requireSameBackend,
  createRunDirectory,
  verifyRunDirectory,
  DARWIN_DEFAULT_CANDIDATES,
  LINUX_DEFAULT_CANDIDATES,
};
