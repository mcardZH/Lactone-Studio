'use strict';
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const sea = require('node:sea');
const { failure } = require('./wire.cjs');

const member = 'es-mcp-dpapi.node';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
let loaded;
let bridgeRoot;

function ordinarySpelling(location) {
  const plain = location.replaceAll('/', '\\');
  const extended = '\\\\?\\';
  if (plain.slice(0, 8).toLowerCase() === extended + 'unc\\') return path.resolve('\\\\' + plain.slice(8));
  if (plain.startsWith(extended) && /^[A-Za-z]:\\/.test(plain.slice(4))) return path.resolve(plain.slice(4));
  return path.resolve(plain);
}

function checkDirectory(directory) {
  const info = fs.lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink()
      || path.relative(directory, ordinarySpelling(fs.realpathSync.native(directory)))) {
    throw Error('Linked addon directory');
  }
}

function configureBridgeProtection(installRoot) {
  if (!sea.isSea() || !path.isAbsolute(installRoot)) throw Error('Invalid bridge protection root');
  const selected = ordinarySpelling(installRoot);
  if (bridgeRoot && path.relative(bridgeRoot, selected)) throw Error('Invalid bridge protection root');
  bridgeRoot = selected;
}

function nativeFile() {
  const packaged = path.join(__dirname, '..', member);
  if (!sea.isSea()) {
    if (fs.existsSync(packaged) || process.versions.electron) return packaged;
    // Source-tree transport tests can point to their explicitly built addon.
    const fixture = process.env.ES_MCP_DPAPI_ADDON;
    return fixture && path.isAbsolute(fixture) ? fixture : packaged;
  }
  const payload = Buffer.from(sea.getRawAsset(member));
  const digest = hash(payload);
  if (!bridgeRoot) throw Error('No bridge installation directory');
  checkDirectory(bridgeRoot);
  let root = bridgeRoot;
  for (const member of ['mcp', 'native']) {
    root = path.join(root, member);
    try { fs.mkdirSync(root); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    checkDirectory(root);
  }
  const file = path.join(root, `es-mcp-dpapi-${digest}.node`);
  if (!fs.existsSync(file)) {
    const staged = path.join(root, `dpapi-${randomUUID()}.tmp`);
    fs.writeFileSync(staged, payload, { mode: 0o600, flag: 'wx' });
    try { fs.linkSync(staged, file); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    finally { fs.unlinkSync(staged); }
  }
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== payload.length || hash(fs.readFileSync(file)) !== digest) {
    throw Error('Invalid embedded addon member');
  }
  return file;
}

function protection() {
  if (process.platform !== 'win32') throw Error('Windows user protection required');
  if (!loaded) {
    const binding = { exports: {} };
    process.dlopen(binding, path.toNamespacedPath(nativeFile()));
    if (!['protect', 'unprotect'].every(method => typeof binding.exports[method] === 'function')) throw Error('Windows user protection unavailable');
    loaded = binding.exports;
  }
  return loaded;
}

async function protectData(action, bytes) {
  try { return protection()[action](Buffer.from(bytes)); }
  catch { throw failure('secure_storage_unavailable', '无法使用当前 Windows 用户凭据。'); }
}

module.exports = { protect: bytes => protectData('protect', bytes),
  unprotect: bytes => protectData('unprotect', bytes), protection, configureBridgeProtection };
