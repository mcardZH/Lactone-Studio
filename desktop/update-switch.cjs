'use strict';

const { randomBytes, createHash } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { setTimeout: sleep } = require('node:timers/promises');
const { MANIFEST, SIGNATURE } = require('./update-package.cjs');

const ID = /^[0-9a-f]{32}$/;
const MARKER = '.es-update.pending';
const GUARD = '.es-update.guard';
const RESULT = '.es-update-result.json';
const LAUNCHER = 'Ester-Studio.exe';
const PYTHON_MEMBER = 'runtime/resources/pes/python/python.exe';
const RENAME_WITHOUT_REPLACEMENT = [
  'import os, sys',
  'try:',
  '    os.rename(sys.argv[1], sys.argv[2])',
  'except FileExistsError:',
  '    sys.exit(17)',
].join('\n');

function located(directory) {
  if (!path.isAbsolute(directory) || path.relative(fs.realpathSync.native(directory), directory) || !fs.lstatSync(directory).isDirectory()) {
    throw new Error('更新目录已移动或经过链接。');
  }
  return directory;
}

function transactionPath(root, id) {
  if (!ID.test(id)) throw new Error('更新事务身份无效。');
  return path.join(path.dirname(root), '.es-update-' + id);
}

function checkedFile(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1
    || path.relative(file, fs.realpathSync.native(file))) throw new Error('更新记录已移动或经过链接。');
}

function readFile(file) {
  checkedFile(file);
  return fs.readFileSync(file, 'utf8');
}

function publish(file, content, python) {
  if (process.platform !== 'win32') throw new Error('更新控制记录需要 Windows。');
  checkedFile(python);
  const draft = file + '.' + randomBytes(8).toString('hex') + '.tmp';
  const fd = fs.openSync(draft, 'wx');
  try {
    try {
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // Windows Python uses a no-replace move. Readers see a complete file
    // with one link, and another publisher cannot replace a live record.
    const result = spawnSync(python, ['-B', '-c', RENAME_WITHOUT_REPLACEMENT, draft, file], {
      cwd: path.dirname(python), windowsHide: true, stdio: 'ignore', env: installedPythonEnvironment(python),
    });
    if (result.error) throw result.error;
    if (result.status === 17) throw Object.assign(new Error('更新控制记录已存在。'), { code: 'EEXIST' });
    if (result.status !== 0) throw new Error('更新控制记录提交失败。');
  } catch (error) {
    try { fs.unlinkSync(draft); }
    catch (cleanupError) { if (cleanupError.code !== 'ENOENT') throw cleanupError; }
    throw error;
  }
}

function childEnvironment() {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(?:path|python.*|electron_run_as_node)$/i.test(name)) delete env[name];
  }
  const windows = process.env.SystemRoot ?? 'C:\\Windows';
  env.PATH = [path.join(windows, 'System32'), windows].join(path.delimiter);
  return env;
}

function installedPythonEnvironment(python) {
  const env = childEnvironment();
  env.PATH = [path.join(path.dirname(python), 'Library', 'bin'), env.PATH].join(path.delimiter);
  return env;
}

function memberPath(relative) {
  const parts = typeof relative === 'string' ? relative.split('/') : [];
  if (!parts.length || parts.some(part => !part || part === '.' || part === '..' || /[\\:*?"<>|\u0000-\u001f]|[. ]$/.test(part))
    || /^runtime\/(?:state|components|resources\/net)(?:\/|$)/i.test(relative)) throw new Error('更新清单包含无效程序路径。');
  return parts;
}

function filesOf(bundle) {
  const outputs = new Map();
  if (!Array.isArray(bundle?.files) || !bundle.files.length || !/^[a-f0-9]{64}$/.test(bundle.manifestSha256)
    || !/^\d+\.\d+\.\d+$/.test(bundle.version)
    || !/^(?:|r\d+)$/.test(bundle.revision ?? '')) throw new Error('更新发行身份无效。');
  for (const file of bundle.files) {
    memberPath(file.path);
    const key = file.path.toLowerCase();
    if (outputs.has(key) || !Number.isSafeInteger(file.bytes) || file.bytes < 0 || !/^[0-9a-f]{64}$/.test(file.sha256)) {
      throw new Error('更新文件身份无效。');
    }
    outputs.set(key, { path: file.path, bytes: file.bytes, sha256: file.sha256 });
  }
  if (!outputs.has(LAUNCHER.toLowerCase())) throw new Error('官方便携包缺少启动器。');
  return [...outputs.values()];
}

function pythonMember(relative) {
  if (/^(?:python(?:3|312)?\.(?:exe|dll)|python312\._pth|vcruntime140(?:_1)?\.dll)$/i.test(relative)) return true;
  if (relative === 'DLLs/_ctypes.pyd' || /^Library\/bin\/(?:ffi(?:-\d+)?|zlib)\.dll$/i.test(relative)) return true;
  return relative.startsWith('Lib/') && !/^Lib\/(?:site-packages|test|idlelib|tkinter|turtledemo)(?:\/|$)/.test(relative)
    && !/\/__pycache__\/|\.pyc$/i.test(relative);
}

async function copyVerified(root, destination, file) {
  const source = path.join(root, ...memberPath(file.path));
  const stat = fs.lstatSync(source);
  if (!stat.isFile() || stat.nlink !== 1 || path.relative(source, fs.realpathSync.native(source)) || stat.size !== file.bytes) {
    throw new Error('更新助手的运行库已变化。');
  }
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  const reader = fs.createReadStream(source);
  const hash = createHash('sha256');
  reader.on('data', data => hash.update(data));
  await pipeline(reader, fs.createWriteStream(destination, { flags: 'wx' }));
  if (hash.digest('hex') !== file.sha256) throw new Error('更新助手的运行库校验失败。');
}

async function beginPortableUpdate({ installRoot, python, oldPackage, newPackage,
  hostPid = process.pid, hostExecutable = process.execPath, showProgress = true, startedAt }) {
  if (process.platform !== 'win32') throw new Error('原目录更新仅适用于 Windows 便携版。');
  if (typeof showProgress !== 'boolean' || (startedAt !== undefined && (!Number.isSafeInteger(startedAt) || startedAt < 0))) {
    throw new Error('更新进度设置无效。');
  }
  const root = located(installRoot);
  const state = located(path.join(root, 'runtime', 'state'));
  const stage = located(newPackage.stageRoot);
  if (fs.lstatSync(state).dev !== fs.lstatSync(root).dev || fs.lstatSync(stage).dev !== fs.lstatSync(root).dev
    || fs.lstatSync(path.dirname(root)).dev !== fs.lstatSync(root).dev) throw new Error('更新准备须与程序位于同一卷。');
  if (!path.relative(root, stage).startsWith('runtime' + path.sep + 'state' + path.sep)
    || path.relative(path.join(root, ...PYTHON_MEMBER.split('/')), python)
    || path.relative(root, hostExecutable).toLowerCase() !== path.join('runtime', 'Ester-Studio-host.exe').toLowerCase()) {
    throw new Error('更新准备目录或旧程序身份不匹配。');
  }
  const marker = path.join(state, MARKER);
  if (fs.existsSync(marker)) throw new Error('上次更新仍在处理，请稍后重试。');
  const oldFiles = filesOf(oldPackage), newFiles = filesOf(newPackage);
  const id = randomBytes(16).toString('hex');
  const transaction = transactionPath(root, id);
  const runner = path.join(transaction, 'runner');
  const script = path.join(runner, 'update_switch.py');
  const pythonPrefix = path.relative(root, path.dirname(python)).split(path.sep).join('/') + '/';
  const runtime = oldFiles.filter(file => file.path.startsWith(pythonPrefix) && pythonMember(file.path.slice(pythonPrefix.length)));
  if (!['python.exe', 'python312.dll', 'python312._pth', 'DLLs/_ctypes.pyd', 'Library/bin/zlib.dll', 'Library/bin/ffi.dll']
    .every(name => runtime.some(file => file.path === pythonPrefix + name))) {
    throw new Error('便携包没有完整的更新助手运行库。');
  }
  fs.mkdirSync(transaction);
  fs.mkdirSync(runner);
  let movedStage = false;
  let activated = false;
  let retained = false;
  const runnerFiles = [];
  try {
    for (const file of runtime) {
      const relative = file.path.slice(pythonPrefix.length);
      // CPython's own immediate DLL imports resolve before it can set its
      // dependency directories. Make the locked zlib an adjacent member.
      const name = relative === 'Library/bin/zlib.dll' ? 'zlib.dll' : relative;
      runnerFiles.push('runner/' + name);
      await copyVerified(root, path.join(runner, ...name.split('/')), file);
    }
    const scriptSource = path.join(__dirname, 'chemistry', 'update_switch.py');
    const helperRelative = path.relative(root, scriptSource).split(path.sep).join('/');
    const helper = oldFiles.find(file => file.path === helperRelative);
    if (!helper) throw new Error('官方清单缺少更新助手。');
    runnerFiles.push('runner/update_switch.py');
    await copyVerified(root, script, helper);
    if (showProgress) {
      const progressName = 'update_progress_window.py';
      const progressPath = path.relative(root, path.join(path.dirname(scriptSource), progressName)).split(path.sep).join('/');
      const progressMember = oldFiles.find(file => file.path === progressPath);
      if (!progressMember) throw new Error('当前便携包缺少原生更新窗口。');
      runnerFiles.push('runner/' + progressName);
      await copyVerified(root, path.join(runner, progressName), progressMember);
    }
    const plan = {
      id, root, hostPid, hostExecutable, pythonRelative: path.relative(root, python).split(path.sep).join('/'),
      helperRelative,
      previousVersion: oldPackage.version, previousRevision: oldPackage.revision ?? '',
      targetVersion: newPackage.version, targetRevision: newPackage.revision ?? '',
      releaseIdentity: newPackage.manifestSha256, oldFiles, newFiles, runnerFiles, showProgress, startedAt,
    };
    fs.renameSync(stage, path.join(transaction, 'new'));
    movedStage = true;
    publish(path.join(transaction, 'plan.json'), JSON.stringify(plan), python);
    publish(marker, id, python);
    activated = true;
    // A different instance may have changed the installed release while this
    // one was preparing its private staging directory. The marker now owns
    // the switch, so check the same signed release before asking the host to quit.
    for (const name of [MANIFEST, SIGNATURE]) {
      const expected = oldFiles.find(file => file.path === name);
      const file = path.join(root, ...name.split('/'));
      checkedFile(file);
      if (!expected || fs.statSync(file).size !== expected.bytes ||
          createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== expected.sha256) {
        throw new Error('安装版本已变化，请从原入口重开后再检查更新。');
      }
    }
    const diagnostics = path.join(transaction, 'worker.log');
    const diagnosticHandle = fs.openSync(diagnostics, 'wx');
    let child;
    try {
      child = spawn(path.join(runner, 'python.exe'), ['-B', script, 'install'], {
        cwd: runner, windowsHide: true, detached: true, stdio: ['ignore', diagnosticHandle, diagnosticHandle], env: childEnvironment(),
      });
    } finally { fs.closeSync(diagnosticHandle); }
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    const started = Date.now();
    const matchesSignal = name => {
      try { return readFile(path.join(transaction, name)) === id; }
      catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    };
    for (;;) {
      if (matchesSignal('ready')) break;
      if (child.exitCode !== null && matchesSignal('ready-error')) {
        throw new Error('更新进度窗口未能打开。请在当前版本稍后重试。');
      }
      if (child.exitCode !== null || Date.now() - started >= 15000) {
        try { publish(path.join(transaction, 'cancel'), id, python); } catch {}
        child.unref();
        // The launcher can safely consume the retained transaction if the
        // updater could not initialize. Do not move its files while it lives.
        retained = true;
        throw new Error('更新助手未能确认旧程序进程，请稍后重试。');
      }
      await sleep(50);
    }
    child.unref();
    let requested = false, restoredStage = false;
    return {
      commitShutdown() {
        if (requested) return;
        if (restoredStage) throw new Error('本次更新已取消，请重新确认。');
        publish(path.join(transaction, 'go'), id, python);
        requested = true;
      },
      cancel({ retainStage = false } = {}) {
        if (retainStage && !restoredStage) {
          if (requested || readFile(marker) !== id || fs.existsSync(path.join(transaction, 'phase'))
              || fs.existsSync(stage)) throw new Error('已校验的更新包暂时无法恢复。');
          located(path.dirname(stage));
          // The helper is still waiting for the old host and has no commit
          // signal. Restore the exact staged directory before it can clean up.
          fs.renameSync(located(path.join(transaction, 'new')), stage);
          restoredStage = true;
        }
        try { publish(path.join(transaction, 'cancel'), id, python); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      },
    };
  } catch (error) {
    if (retained) throw error;
    if (activated && readFile(marker) === id) fs.unlinkSync(marker);
    if (movedStage) fs.renameSync(path.join(transaction, 'new'), stage);
    // Only files created by this invocation are named here. A replaced parent
    // is retained for inspection.
    const directories = new Set([runner, transaction]);
    for (const name of [...runnerFiles, 'plan.json', 'worker.log', 'ready-error', 'worker.lock']) {
      const file = path.join(transaction, name);
      for (let parent = path.dirname(file); parent !== transaction; parent = path.dirname(parent)) directories.add(parent);
      try { located(path.dirname(file)); fs.unlinkSync(file); } catch {}
    }
    for (const directory of [...directories].sort((a, b) => b.length - a.length)) {
      try { located(directory); fs.rmdirSync(directory); } catch {}
    }
    throw error;
  }
}

function inspectPortableUpdate(installRoot, version, revision = '', argv = process.argv) {
  const requested = argv.find(argument => argument.startsWith('--es-update='));
  if (!requested) return null;
  const id = requested.slice('--es-update='.length);
  const root = located(installRoot), transaction = located(transactionPath(root, id));
  if (readFile(path.join(root, 'runtime', 'state', MARKER)) !== id || readFile(path.join(transaction, 'phase')) !== 'trial') {
    throw new Error('更新启动记录与本次升级不匹配。');
  }
  const plan = JSON.parse(readFile(path.join(transaction, 'plan.json')));
  const { previousVersion, previousRevision, targetVersion, targetRevision, releaseIdentity } = plan;
  if (plan.id !== id || path.relative(root, plan.root) || version !== targetVersion || revision !== targetRevision
    || !/^[a-f\d]{64}$/.test(releaseIdentity)) {
    throw new Error('新版程序身份与更新记录不匹配。');
  }
  let reported = false;
  const report = (verdict) => {
    if (reported) return;
    const python = path.join(root, ...PYTHON_MEMBER.split('/'));
    publish(path.join(transaction, 'verdict'), verdict + ':' + id, python);
    reported = true;
  };
  return {
    previousVersion, previousRevision, targetVersion, targetRevision, releaseIdentity, transactionId: id,
    acknowledge: () => report('healthy'),
    reject: () => report('failed'),
  };
}

function readPortableUpdateResult(installRoot) {
  try { return JSON.parse(readFile(path.join(installRoot, 'runtime', 'state', RESULT))); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function retryPortableUpdateCleanup({ installRoot, python }) {
  if (process.platform !== 'win32') return false;
  const root = located(installRoot);
  if (fs.existsSync(path.join(root, 'runtime', 'state', MARKER))) return false;
  const receipt = readPortableUpdateResult(root);
  if (receipt?.cleanupPending !== true) return false;
  const transaction = located(transactionPath(root, receipt.id));
  const plan = JSON.parse(readFile(path.join(transaction, 'plan.json')));
  const terminal = JSON.parse(readFile(path.join(transaction, 'terminal.json')));
  const helper = path.join(__dirname, 'chemistry', 'update_switch.py');
  const resolved = relative => path.join(root, ...memberPath(relative));
  if (plan.id !== receipt.id || terminal.id !== receipt.id || path.relative(root, plan.root)
    || plan.releaseIdentity !== receipt.releaseIdentity || plan.releaseIdentity !== terminal.releaseIdentity
    || path.relative(python, resolved(plan.pythonRelative)) || path.relative(helper, resolved(plan.helperRelative))) {
    throw new Error('待清理目录与升级回执不匹配。');
  }
  checkedFile(python);
  checkedFile(helper);
  const child = spawn(python, ['-B', helper, 'cleanup-retry', transaction], {
    cwd: path.dirname(python), windowsHide: true, detached: true, stdio: 'ignore', env: installedPythonEnvironment(python),
  });
  child.on('error', error => console.warn('Unable to resume portable update cleanup', error.message));
  child.unref();
  return true;
}

function assertPortableLaunchAdmitted(installRoot, argv = process.argv) {
  let id;
  try { id = readFile(path.join(installRoot, 'runtime', 'state', MARKER)); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!ID.test(id) || !argv.includes('--es-update=' + id) || readFile(path.join(transactionPath(installRoot, id), 'phase')) !== 'trial') {
    throw new Error('Ester Studio 正在更新。请稍后从原启动入口打开。');
  }
}

module.exports = { beginPortableUpdate, inspectPortableUpdate, readPortableUpdateResult, retryPortableUpdateCleanup,
  assertPortableLaunchAdmitted, MARKER, GUARD };
