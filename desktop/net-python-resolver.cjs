'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { chemistryRuntime } = require('./runtime.cjs');

function isAbsoluteForPlatform(target, platform) {
  if (typeof target !== 'string' || target.length === 0) return false;
  return platform === 'win32'
    ? path.win32.isAbsolute(target) || path.isAbsolute(target)
    : path.isAbsolute(target);
}

function isRegularFile(target, platform, existsSync, statSync) {
  if (!isAbsoluteForPlatform(target, platform)) return false;
  try {
    return Boolean(existsSync(target) && statSync(target).isFile());
  } catch {
    return false;
  }
}

function resolveNetPython({
  packaged = false,
  resourcesPath,
  appPath,
  environment = process.env,
  platform = process.platform,
  arch = process.arch,
  existsSync = fs.existsSync,
  statSync = fs.statSync
} = {}) {
  const envNet = environment?.SCIYUE_NET_PYTHON;
  if (typeof envNet === 'string' && envNet.trim().length > 0) {
    const candidate = envNet.trim();
    if (isRegularFile(candidate, platform, existsSync, statSync)) {
      return { python: candidate, source: 'env-net' };
    }
    return { python: null, source: 'missing', error: `SCIYUE_NET_PYTHON 无效或不存在: ${candidate}` };
  }

  const envPython = environment?.SCIYUE_PYTHON;
  if (typeof envPython === 'string' && envPython.trim().length > 0) {
    const candidate = envPython.trim();
    if (isRegularFile(candidate, platform, existsSync, statSync)) {
      return { python: candidate, source: 'env-python' };
    }
    return { python: null, source: 'missing', error: `SCIYUE_PYTHON 无效或不存在: ${candidate}` };
  }

  if (platform === 'win32') {
    if (packaged) {
      if (typeof resourcesPath === 'string' && resourcesPath.length > 0) {
        const pesPython = path.join(resourcesPath, 'pes', 'python', 'python.exe');
        if (isRegularFile(pesPython, platform, existsSync, statSync)) {
          return { python: pesPython, source: 'packaged' };
        }
        const chemPython = path.join(resourcesPath, 'chemistry', 'python', 'python.exe');
        if (isRegularFile(chemPython, platform, existsSync, statSync)) {
          return { python: chemPython, source: 'packaged' };
        }
      }
      return {
        python: null,
        source: 'missing',
        error: '未找到内置 NET Python 运行环境（pes/python/python.exe）。'
      };
    }

    if (typeof appPath === 'string' && appPath.length > 0) {
      const devPes = path.join(appPath, '.local', 'dependencies', 'win-x64', 'pes-v209', 'python', 'python.exe');
      if (isRegularFile(devPes, platform, existsSync, statSync)) {
        return { python: devPes, source: 'dev-pes' };
      }
    }
    try {
      const runtime = chemistryRuntime({
        packaged: false,
        resourcesPath,
        appPath,
        environment,
        platform,
        arch
      });
      if (isRegularFile(runtime?.executable, platform, existsSync, statSync)) {
        return { python: runtime.executable, source: 'dev-chemistry' };
      }
    } catch (error) {
      return { python: null, source: 'missing', error: error.message };
    }
    return {
      python: null,
      source: 'missing',
      error: '未找到开发态 NET Python 运行环境。'
    };
  }

  if (packaged) {
    if (typeof resourcesPath === 'string' && resourcesPath.length > 0) {
      const chemPython = path.join(resourcesPath, 'chemistry', 'python', 'bin', 'python3');
      if (isRegularFile(chemPython, platform, existsSync, statSync)) {
        return { python: chemPython, source: 'packaged' };
      }
    }
    return {
      python: null,
      source: 'missing',
      error: '未找到可用的神经网络势 Python 运行环境，请在环境变量中设置 SCIYUE_PYTHON 或 SCIYUE_NET_PYTHON 指向包含 PyTorch 与模型后端的 Python。'
    };
  }

  try {
    const runtime = chemistryRuntime({
      packaged: false,
      resourcesPath,
      appPath,
      environment,
      platform,
      arch
    });
    if (isRegularFile(runtime?.executable, platform, existsSync, statSync)) {
      return { python: runtime.executable, source: 'dev-chemistry' };
    }
    return {
      python: null,
      source: 'missing',
      error: '未找到可用的化学 Python 运行环境。'
    };
  } catch (error) {
    return { python: null, source: 'missing', error: error.message };
  }
}

function resolveNetDefaultRoot({
  packaged = false,
  resourcesPath,
  appPath,
  platform = process.platform,
  arch = process.arch
} = {}) {
  if (packaged) {
    return path.join(resourcesPath, 'net');
  }
  if (platform === 'win32') {
    return path.join(appPath, '.local', 'dependencies', 'win-x64', 'net');
  }
  return path.join(appPath, '.local', 'dependencies', `${platform}-${arch}`, 'net');
}

module.exports = { resolveNetPython, resolveNetDefaultRoot };
