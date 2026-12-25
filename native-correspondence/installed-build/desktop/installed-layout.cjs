'use strict';

const fsDefault = require('node:fs');
const path = require('node:path');
const { checkedDirectory } = require('./portable-profile.cjs');
const { resolvePortableLayout } = require('./portable-layout.cjs');

const CONFIG = 'installed-layout.ini';
const SLOT_DIRECTORIES = ['app', 'apps'];
const CHANNELS = new Set(['stable', 'beta']);
const TAG = /^(?=.{1,63}$)v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:r(?:[2-9]|[1-9]\d{1,7})|dev[1-9]\d{0,7}))?$/;
const error = () => Object.assign(new Error('Ester Studio 安装布局无效，请从原安装入口启动或修复安装。'), { code: 'INSTALLED_LAYOUT_INVALID' });

function exists(fs, file) {
  try { return fs.lstatSync(file); }
  catch (cause) { if (cause.code === 'ENOENT') return null; throw cause; }
}

function ordinary(fs, file, maxBytes, exclusive = true) {
  const selected = exists(fs, file);
  if (!selected) return false;
  if (!selected.isFile() || selected.isSymbolicLink() || exclusive && selected.nlink !== 1 || selected.size > maxBytes) throw error();
  return true;
}

function settings(fs, file) {
  const identity = stat => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
  const before = fs.lstatSync(file);
  const handle = fs.openSync(file, 'r');
  let bytes;
  try {
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > 64 * 1024 || identity(fs.fstatSync(handle)) !== identity(before)) throw error();
    bytes = fs.readFileSync(handle);
    if (bytes.length !== before.size || identity(fs.lstatSync(file)) !== identity(before)) throw error();
  } finally { fs.closeSync(handle); }
  const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe;
  const lines = new TextDecoder(utf16 ? 'utf-16le' : 'utf-8', { fatal: true }).decode(bytes)
    .split(/\r?\n/).filter(line => line.trim() && !line.trimStart().startsWith(';'));
  if (lines.shift() !== '[EsterStudio]') throw error();
  const values = new Map();
  for (const line of lines) {
    const separator = line.indexOf('=');
    const key = line.slice(0, separator);
    if (separator < 1 || !['Schema', 'Channel', 'SharedDataRoot', 'MigrationSource', 'ImportSelected'].includes(key) || values.has(key)) throw error();
    values.set(key, line.slice(separator + 1));
  }
  if (values.get('Schema') !== '1' || !CHANNELS.has(values.get('Channel')) ||
    (values.has('ImportSelected') && !['0', '1'].includes(values.get('ImportSelected')))) throw error();
  return values;
}

function absoluteRoot(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\u0000-\u001f]/.test(value) ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(value))) throw error();
  const resolved = path.resolve(value);
  if (resolved === path.parse(resolved).root) throw error();
  return resolved;
}

function contains(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

/** One installation owns one physical slot directory. Keep r7's directory during an in-place update. */
function resolveInstalledSlotsRoot(installRoot, fs = fsDefault) {
  if (typeof installRoot !== 'string' || !path.isAbsolute(installRoot)) throw error();
  let selected = null;
  for (const name of SLOT_DIRECTORIES) {
    const directory = path.join(installRoot, name), stat = exists(fs, directory);
    if (!stat) continue;
    if (selected || !stat.isDirectory() || stat.isSymbolicLink()) throw error();
    try { checkedDirectory(fs, directory); }
    catch (cause) { throw Object.assign(error(), { cause }); }
    selected = directory;
  }
  return selected;
}

function readInstalledSettings(installRoot, fs = fsDefault) {
  if (typeof installRoot !== 'string' || !path.isAbsolute(installRoot)) throw error();
  const file = path.join(installRoot, CONFIG);
  if (!ordinary(fs, file, 64 * 1024)) return null;
  const pinned = checkedDirectory(fs, installRoot);
  const config = settings(fs, file);
  if (checkedDirectory(fs, installRoot) !== pinned) throw error();
  const migrationSource = config.has('MigrationSource') ? absoluteRoot(config.get('MigrationSource')) : undefined;
  return { sharedDataRoot: absoluteRoot(config.get('SharedDataRoot')), channel: config.get('Channel'),
    ...(migrationSource ? { migrationSource } : {}), importSelected: config.get('ImportSelected') === '1' && !!migrationSource };
}

/** Bind layout to the actual host executable. Installer paths never come from renderer or command-line input. */
function resolveInstalledLayout({ executable, version, revision = '', fs = fsDefault }) {
  if (typeof executable !== 'string' || !path.isAbsolute(executable)) throw error();
  const runtimeRoot = path.dirname(executable);
  const slotRoot = path.dirname(runtimeRoot);
  const executableSlotsRoot = path.dirname(slotRoot);
  if (!SLOT_DIRECTORIES.includes(path.basename(executableSlotsRoot).toLowerCase()) || path.basename(runtimeRoot).toLowerCase() !== 'runtime') return null;
  const installRoot = path.dirname(executableSlotsRoot);
  const config = readInstalledSettings(installRoot, fs);
  if (!config) {
    if (exists(fs, path.join(installRoot, 'active-slot.txt'))) throw error();
    return null;
  }
  if (!TAG.test(path.basename(slotRoot)) || path.basename(slotRoot) !== `v${version}${revision ? '-' + revision : ''}`) throw error();
  const pinned = checkedDirectory(fs, installRoot);
  const slotsRoot = resolveInstalledSlotsRoot(installRoot, fs);
  if (!slotsRoot || path.relative(slotsRoot, executableSlotsRoot)) throw error();
  checkedDirectory(fs, runtimeRoot);
  if (!ordinary(fs, executable, Number.MAX_SAFE_INTEGER, false) || !ordinary(fs, path.join(installRoot, 'Ester-Studio.exe'), Number.MAX_SAFE_INTEGER) ||
      !ordinary(fs, path.join(installRoot, 'active-slot.txt'), 128)) throw error();
  if (!TAG.test(fs.readFileSync(path.join(installRoot, 'active-slot.txt'), 'ascii').trim())) throw error();
  const portableLayout = resolvePortableLayout({ executable, version, fs });
  if (portableLayout.layoutVersion !== 2) throw error();
  const portable = [installRoot, slotRoot].some(root => ordinary(fs, path.join(root, 'portable.flag'), 4096));
  const sharedDataRoot = portable ? path.join(installRoot, 'state') : config.sharedDataRoot;
  const defaultDataRoot = path.join(installRoot, 'data');
  if (!portable && path.relative(defaultDataRoot, sharedDataRoot) &&
      (contains(sharedDataRoot, installRoot) || contains(installRoot, sharedDataRoot))) throw error();
  if (checkedDirectory(fs, installRoot) !== pinned) throw error();
  const channel = config.channel;
  return { ...portableLayout, layoutVersion: 3, mode: portable ? 'portable' : 'installed',
    ...config, distributionRoot: installRoot, installRoot, slotsRoot, slotRoot, sharedDataRoot,
    stateRoot: path.join(sharedDataRoot, 'channels', channel) };
}

module.exports = { resolveInstalledLayout, resolveInstalledSlotsRoot, readInstalledSettings };
