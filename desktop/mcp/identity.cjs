'use strict';
const fs = require('node:fs/promises');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { isId, isSecret, isToolDescriptor, newSecret, failure } = require('./wire.cjs');
const { protect: dpapiProtect, unprotect: dpapiUnprotect } = require('./dpapi.cjs');
const MCP_CONNECT_LAUNCH = '--mcp-connect-launch';

function sameExecutable(first, second) {
  if (typeof first !== 'string' || typeof second !== 'string' || !path.isAbsolute(first) || !path.isAbsolute(second)) return false;
  const normalized = value => process.platform === 'win32' ? path.normalize(value).toLowerCase() : path.normalize(value);
  return normalized(first) === normalized(second);
}

function legacyDiscoveryDirectory(env = process.env, { platform = process.platform, homedir = os.homedir() } = {}) {
  if (platform === 'win32') return env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Ester Studio', 'MCP', 'v1');
  if (platform === 'darwin') return path.join(homedir, 'Library', 'Application Support', 'Ester Studio', 'MCP', 'v1');
  const dataHome = env.XDG_DATA_HOME || path.join(homedir, '.local', 'share');
  return path.join(dataHome, 'Ester Studio', 'MCP', 'v1');
}

function discoveryDirectory(env = process.env, { platform = process.platform, homedir = os.homedir() } = {}) {
  if (env.ES_MCP_DISCOVERY_DIR) return env.ES_MCP_DISCOVERY_DIR;
  if (platform === 'win32') return env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Lactone Studio', 'MCP', 'v1');
  if (platform === 'darwin') return path.join(homedir, 'Library', 'Application Support', 'Lactone Studio', 'MCP', 'v1');
  const dataHome = env.XDG_DATA_HOME || path.join(homedir, '.local', 'share');
  return path.join(dataHome, 'Lactone Studio', 'MCP', 'v1');
}

function hash(value) { return createHash('sha256').update(value).digest('hex'); }

function pipeName(id, { platform = process.platform, tmpdir = os.tmpdir(), socketDir } = {}) {
  if (!isId(id)) throw failure('invalid_instance', '无效的 ES 实例标识。');
  if (platform === 'win32') return `\\\\.\\pipe\\ester-studio-mcp-${id}`;
  // POSIX AF_UNIX sun_path limit is 104 bytes on macOS and 108 bytes on Linux.
  const leaf = `ls-mcp-${hash(id).slice(0, 16)}.sock`;
  const preferredBase = socketDir || tmpdir;
  const candidate = path.join(preferredBase, leaf);
  if (Buffer.byteLength(candidate, 'utf8') <= 96) return candidate;
  return path.join('/tmp', leaf);
}

// On Windows, OS-level DPAPI binds secrets to the current user. On POSIX
// (macOS/Linux), secrets rely on strict 0o700/0o600 user-owned file permissions.
function protect(bytes, { platform = process.platform } = {}) {
  if (platform !== 'win32') return Promise.resolve(Buffer.from(bytes));
  return dpapiProtect(bytes);
}
function unprotect(bytes, { platform = process.platform } = {}) {
  if (platform !== 'win32') return Promise.resolve(Buffer.from(bytes));
  return dpapiUnprotect(bytes);
}
async function writePrivateJSON(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  try { await fs.rename(temp, file); }
  finally { await fs.unlink(temp).catch(() => {}); }
}

function livePid(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

function livePipe(instanceId) {
  return new Promise(resolve => {
    const socket = net.createConnection(pipeName(instanceId));
    let available = false;
    const timeout = setTimeout(() => socket.destroy(), 350);
    socket.once('connect', () => { available = true; socket.destroy(); });
    socket.once('error', () => {});
    socket.once('close', () => { clearTimeout(timeout); resolve(available); });
  });
}

async function discover(dir, { installRoot } = {}) {
  if (!dir) throw failure('discovery_unavailable', '找不到当前用户的 ES 连接目录。');
  let names;
  try { names = await fs.readdir(path.join(dir, 'instances')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const instances = await Promise.all(names.filter(name => isId(name.slice(0, -5)) && name.endsWith('.json')).map(async name => {
    try {
      const value = JSON.parse(await fs.readFile(path.join(dir, 'instances', name), 'utf8'));
      if (installRoot && !sameExecutable(value.installRoot, installRoot)) return null;
      if (value.version !== 1 || value.instanceId !== name.slice(0, -5) || !livePid(value.pid) || typeof value.protectedSecret !== 'string') return null;
      // PID reuse may leave a descriptor that appears live after abrupt exit.
      // Discovery checks the exact instance endpoint; binding still authenticates it.
      if (process.platform === 'win32' && !await livePipe(value.instanceId)) return null;
      const windows = Array.isArray(value.windows) ? value.windows.filter(row => isId(row?.windowId)) : [];
      const tools = Array.isArray(value.tools) ? value.tools.filter(isToolDescriptor) : [];
      return { instanceId: value.instanceId, pid: value.pid, protectedSecret: value.protectedSecret, windows, tools,
        ...(typeof value.installRoot === 'string' && path.isAbsolute(value.installRoot) ? { installRoot: value.installRoot } : {}),
        ...(typeof value.executable === 'string' && path.isAbsolute(value.executable) ? { executable: value.executable } : {}) };
    } catch { return null; }
  }));
  return instances.filter(Boolean);
}

async function clientIdentity(dir, label, protection = { protect, unprotect }, { legacyDirectory } = {}) {
  const member = path.join('clients', `${hash(label)}.bin`);
  const file = path.join(dir, member);
  const read = async () => (await protection.unprotect(await fs.readFile(file))).toString('ascii');
  let key;
  try { key = await read(); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    let inherited;
    if (legacyDirectory && !sameExecutable(dir, legacyDirectory)) {
      try { inherited = await fs.readFile(path.join(legacyDirectory, member)); }
      catch (cause) { if (cause.code !== 'ENOENT') throw cause; }
    }
    const prepared = inherited ? (await protection.unprotect(inherited)).toString('ascii') : newSecret();
    if (!isSecret(prepared)) throw failure('invalid_client_identity', 'ES 客户端凭据无效。');
    const protectedKey = inherited ?? await protection.protect(Buffer.from(prepared, 'ascii'));
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    // A second adapter with the same configured identity may start concurrently.
    // Publish the complete encrypted value atomically without replacing the winner.
    const temp = `${file}.${randomUUID()}.tmp`;
    await fs.writeFile(temp, protectedKey, { mode: 0o600, flag: 'wx' });
    try {
      await fs.link(temp, file);
      key = prepared;
    } catch (publishError) {
      if (publishError.code !== 'EEXIST') throw publishError;
      key = await read();
    } finally { await fs.unlink(temp).catch(() => {}); }
  }
  if (!isSecret(key)) throw failure('invalid_client_identity', 'ES 客户端凭据无效。');
  return key;
}

module.exports = { discoveryDirectory, legacyDiscoveryDirectory, pipeName, hash, protect, unprotect, writePrivateJSON,
  discover, clientIdentity, sameExecutable, MCP_CONNECT_LAUNCH };
