'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { promisify } = require('node:util');
const { failure } = require('./wire.cjs');
const { legacyDiscoveryDirectory, sameExecutable } = require('./identity.cjs');
const { readInstalledSettings, resolveInstalledSlotsRoot } = require('../installed-layout.cjs');

function canonicalRoot(root) {
  try { return fs.realpathSync.native(root); }
  catch { return path.resolve(root); }
}

function installedConnection(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) {
    throw failure('invalid_option', '--install-root 需要 Ester Studio 安装目录的绝对路径。');
  }
  const installRoot = canonicalRoot(root);
  return { installRoot, launcher: path.join(installRoot, 'Ester-Studio.exe') };
}

function stableBridgePath(installRoot) {
  return installRoot && path.join(installRoot, 'mcp', 'es-mcp-bridge.exe');
}

function installedDiscoveryDirectory(installRoot) {
  return path.join(installRoot, 'mcp', 'v1');
}

function resolveBridgeInstallation(explicit, executable = process.execPath) {
  const root = path.dirname(path.dirname(executable));
  const inferred = sameExecutable(executable, stableBridgePath(root)) ? installedConnection(root) : undefined;
  if (inferred && explicit && !sameExecutable(inferred.installRoot, explicit.installRoot)) {
    throw failure('invalid_option', '安装内的 MCP 桥只能连接所属的 Ester Studio。');
  }
  if (!inferred && !explicit) throw failure('invalid_option', '请从 Ester Studio 安装目录使用 MCP 桥。');
  return inferred ?? explicit;
}

function usesLegacySlots(installRoot) {
  try {
    const slots = resolveInstalledSlotsRoot(installRoot);
    return !!slots && path.basename(slots).toLowerCase() === 'apps';
  } catch { return false; }
}

function presentBridge(file) {
  let handle;
  try {
    if (typeof file !== 'string' || !path.isAbsolute(file) || path.basename(file).toLowerCase() !== 'es-mcp-bridge.exe') return false;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || !sameExecutable(fs.realpathSync.native(file), file)) return false;
    handle = fs.openSync(file, 'r');
    const header = Buffer.alloc(64);
    const pe = Buffer.alloc(6);
    return fs.readSync(handle, header, 0, header.length, 0) === header.length && header.readUInt16LE(0) === 0x5a4d &&
      fs.readSync(handle, pe, 0, pe.length, header.readUInt32LE(60)) === pe.length &&
      pe.readUInt32LE(0) === 0x4550 && pe.readUInt16LE(4) === 0x8664;
  } catch { return false; }
  finally { if (handle !== undefined) fs.closeSync(handle); }
}

function legacyBridgeConnection(installRoot, env) {
  const discoveryDir = legacyDiscoveryDirectory(env);
  if (!discoveryDir || !path.isAbsolute(discoveryDir) || !usesLegacySlots(installRoot)) return undefined;
  const executable = path.join(path.dirname(path.dirname(discoveryDir)), 'bin', 'es-mcp-bridge.exe');
  return presentBridge(executable) ? { executable, discoveryDir } : undefined;
}

function checkInstalledLauncher(launcher, installRoot) {
  try {
    if (!sameExecutable(launcher, path.join(installRoot, 'Ester-Studio.exe')) || !readInstalledSettings(installRoot)) {
      throw Error('invalid layout');
    }
  } catch {
    throw failure('launch_unavailable', '找不到所选 Ester Studio 的有效安装配置。');
  }
}

const bridgeHealthSchema = 'ester-studio-mcp-bridge/v1';
const execute = promisify(execFile);

async function isMcpBridgeHealthy(executable, { expectedSha256 } = {}) {
  try {
    if (!presentBridge(executable)) return false;
    if (expectedSha256 !== undefined) {
      const digest = createHash('sha256');
      for await (const chunk of fs.createReadStream(executable)) digest.update(chunk);
      if (digest.digest('hex') !== expectedSha256) return false;
    }
    const { stdout, stderr } = await execute(executable, ['--health-check'], {
      cwd: path.dirname(executable), windowsHide: true, timeout: 5000, maxBuffer: 16384,
      env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
    });
    const result = JSON.parse(stdout);
    return !stderr && result?.schema === bridgeHealthSchema && result?.dpapi === true;
  } catch { return false; }
}

module.exports = { installedConnection, installedDiscoveryDirectory, stableBridgePath, resolveBridgeInstallation,
  usesLegacySlots, presentBridge, legacyBridgeConnection, checkInstalledLauncher, bridgeHealthSchema, isMcpBridgeHealthy };
