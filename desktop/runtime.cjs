'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { developmentNative } = require('./current-runtime.cjs');
const { pythonEnvironment, resolvePesRuntime } = require('./pes-runtime.cjs');
const { isolatedPythonArgs } = require('./python-spawn.cjs');

const ALLOWED_PTH_STDLIB_BY_PLATFORM = Object.freeze({
  'win32-x64': new Set(['.', 'Lib', 'DLLs', 'python312.zip']),
  'darwin-arm64': new Set([
    'lib/python312.zip',
    'lib/python3.12',
    'lib/python3.12/lib-dynload'
  ]),
  'darwin-x64': new Set([
    'lib/python312.zip',
    'lib/python3.12',
    'lib/python3.12/lib-dynload'
  ]),
  'linux-x64': new Set([
    'lib/python312.zip',
    'lib/python3.12',
    'lib/python3.12/lib-dynload'
  ])
});

function validateToolchainStartupPaths(selected) {
  const exeAbs = path.resolve(selected.executable);
  const exeDir = path.dirname(exeAbs);
  const pythonRoot =
    path.basename(exeDir).toLowerCase() === 'bin' ? path.dirname(exeDir) : exeDir;
  const allowedRelSet = ALLOWED_PTH_STDLIB_BY_PLATFORM[selected.platform];
  if (!allowedRelSet) {
    throw new Error(`Unsupported runtime platform for ._pth validation: ${selected.platform}`);
  }

  const tcRoot = path.dirname(pythonRoot);
  const stack = [tcRoot];
  while (stack.length > 0) {
    const currentDir = stack.pop();
    if (!fs.existsSync(currentDir) || !fs.statSync(currentDir).isDirectory()) continue;
    for (const dirent of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const fullPath = path.join(currentDir, dirent.name);
      if (dirent.name.toLowerCase() === 'pyvenv.cfg') {
        throw new Error(`Disallowed pyvenv.cfg in locked toolchain: ${fullPath}`);
      }
      if (dirent.isDirectory() && !dirent.isSymbolicLink()) {
        stack.push(fullPath);
      }
    }
  }

  const candidateDirs = exeDir === pythonRoot ? [pythonRoot] : [pythonRoot, exeDir];
  for (const dir of candidateDirs) {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.toLowerCase().endsWith('._pth')) continue;
      const pthPath = path.join(dir, entry);
      const st = fs.lstatSync(pthPath);
      if (!st.isFile() || st.isSymbolicLink()) {
        throw new Error(`Invalid toolchain ._pth file: ${pthPath}`);
      }
      const raw = fs.readFileSync(pthPath, 'utf8');
      if (raw.includes('\0')) {
        throw new Error(`Invalid null byte in toolchain ._pth file: ${pthPath}`);
      }
      const lines = raw
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line.length > 0 && !line.startsWith('#'));
      if (lines.length === 0) {
        throw new Error(`Empty toolchain ._pth file: ${pthPath}`);
      }
      for (const line of lines) {
        if (
          /^import(?:\s|$)/i.test(line) ||
          line.startsWith('/') ||
          line.startsWith('\\') ||
          /^[A-Za-z]:/.test(line) ||
          line.includes(';') ||
          line.includes(':')
        ) {
          throw new Error(`Disallowed directive or path in toolchain ._pth: ${line}`);
        }
        const resolved = path.resolve(dir, line.replace(/\\/g, '/'));
        if (resolved !== pythonRoot && !resolved.startsWith(pythonRoot + path.sep)) {
          throw new Error(`Toolchain ._pth path escaped python root: ${line}`);
        }
        const rel = path.relative(pythonRoot, resolved).split(path.sep).join('/') || '.';
        if (!allowedRelSet.has(rel)) {
          throw new Error(`Toolchain ._pth path outside allowed stdlib set: ${rel}`);
        }
      }
    }
  }
}

function chemistryRuntime({
  packaged,
  resourcesPath,
  appPath,
  isolatedIO = false,
  scratchPath,
  environment = process.env,
  platform = process.platform,
  arch = process.arch,
  platformId
}) {
  const sharedResources = !packaged && isolatedIO ? environment.ES_L2_SHARED_RESOURCES : undefined;
  if (sharedResources !== undefined) {
    if (!path.isAbsolute(sharedResources) || !path.isAbsolute(scratchPath ?? '')) {
      throw Error('DEV_RUNTIME_MISSING: 共享化学引擎需要绝对运行库路径和隔离工作目录。');
    }
    const executable = path.join(sharedResources, 'chemistry', platform === 'win32' ? 'engine.exe' : 'engine');
    if (!fs.lstatSync(executable).isFile() || path.relative(executable, fs.realpathSync.native(executable))) {
      throw Error('DEV_RUNTIME_MISSING: 共享化学引擎文件不存在或路径经过链接。');
    }
    return { executable, args: [], cwd: scratchPath, bundled: true };
  }
  if (packaged) {
    const executable = path.join(
      resourcesPath,
      'chemistry',
      platform === 'win32' ? 'engine.exe' : 'engine'
    );
    if (!fs.existsSync(executable)) {
      throw new Error(
        'BUNDLED_RUNTIME_MISSING: 此安装包未包含原生化学引擎，不能运行。请使用完整 portable 包。'
      );
    }
    return { executable, args: [], cwd: path.dirname(executable), bundled: true };
  }
  const engine = path.join(appPath, 'desktop', 'chemistry', 'engine.py');
  if (!fs.existsSync(engine)) {
    throw new Error('DEV_ENGINE_MISSING: desktop/chemistry/engine.py 不存在。');
  }
  if (environment.SCIYUE_PYTHON) {
    const executable = environment.SCIYUE_PYTHON;
    if (
      !path.isAbsolute(executable) ||
      !fs.existsSync(executable) ||
      !fs.statSync(executable).isFile()
    ) {
      throw new Error('DEV_RUNTIME_MISSING: 显式选择的 SCIYUE_PYTHON 不存在。');
    }
    // Explicit development overrides may rely on PYTHONPATH for the supplied bootstrap.
    return {
      executable,
      args: ['-B', '-X', 'utf8', engine],
      cwd: path.dirname(engine),
      bundled: false,
      provenance: { source: 'explicit-user-override', locked: false }
    };
  }
  try {
    const selected = developmentNative(appPath, { platform, arch, platformId });
    validateToolchainStartupPaths(selected);
    const bootstrap = path.join(appPath, 'scripts/native/dev-runtime.py');
    if (!fs.statSync(bootstrap).isFile()) {
      throw new Error('Fixed development bootstrap missing');
    }
    return {
      ...selected,
      args: isolatedPythonArgs(bootstrap),
      cwd: path.dirname(engine),
      bundled: false
    };
  } catch (error) {
    throw new Error(
      'DEV_RUNTIME_MISSING: 当前项目锁定的 Python/科学依赖未准备或身份已变化；不回退系统环境。' +
        error.message
    );
  }
}
function surfaceRuntime(location, bundledSource) {
  if (!location.packaged || !bundledSource) {
    const runtime = chemistryRuntime(location);
    return { ...runtime, args: [...runtime.args, '--surface'] };
  }
  const { executable, bootstrap, cwd } = resolvePesRuntime(location);
  const entry = path.join(location.appPath, 'desktop', 'chemistry', 'portable_surface.py');
  if (!fs.lstatSync(entry).isFile() || path.relative(entry, fs.realpathSync.native(entry)) !== '') {
    throw new Error('BUNDLED_RUNTIME_MISSING: 便携包的格点分析入口不可用。');
  }
  return { executable, args: isolatedPythonArgs(entry, bootstrap), cwd, env: pythonEnvironment(executable, location.platform) };
}
module.exports = { chemistryRuntime, surfaceRuntime, validateToolchainStartupPaths };
