'use strict';
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { PassThrough, Writable } = require('node:stream');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

const jobChildren = new WeakMap();
const isWindowsJobChild = child => jobChildren.has(child);
const nativeWorkerPid = child => isWindowsJobChild(child) ? jobChildren.get(child).workerPid : child?.pid;

function forceTerminateNativeChild(child) {
  if (child.exitCode != null || child.signalCode != null) return;
  const job = jobChildren.get(child);
  if (job) job.forceKill();
  else child.kill('SIGKILL');
}

function spawnWindowsJob(spawn, launcher, executable, args, options) {
  const stdio = Array.isArray(options.stdio) ? options.stdio : Array(3).fill(options.stdio ?? 'pipe');
  if (!path.isAbsolute(launcher) || !path.isAbsolute(executable) || options.shell ||
      options.detached || options.windowsVerbatimArguments || stdio.length > 3) {
    throw new Error('ES_WORKER_JOB: an owned native executable and standard streams are required');
  }
  const child = spawn(launcher, [executable, ...args], {
    ...options,
    shell: false,
    windowsHide: true,
    stdio: [stdio[0] ?? 'pipe', stdio[1] ?? 'pipe', stdio[2] ?? 'pipe', 'pipe'],
  });
  const lifeline = child.stdio[3];
  if (!lifeline) return child; // Node will report the original spawn error.
  lifeline.on('error', () => {}); // Windows closes the pipe when the supervisor exits.
  const identity = { workerPid: undefined };
  const pidBytes = Buffer.alloc(4);
  let received = 0;
  lifeline.on('data', chunk => {
    if (received >= pidBytes.length) return;
    received += chunk.copy(pidBytes, received);
    if (received === pidBytes.length) identity.workerPid = pidBytes.readUInt32LE();
  });
  const nativeKill = child.kill.bind(child);
  // The supervisor owns the kill-on-close Job handle. Terminating the
  // supervisor through its process handle also closes that Job, without
  // looking up a possibly reused PID or relying on the owner pipe reader.
  identity.forceKill = () => nativeKill('SIGKILL');
  child.kill = (signal = 'SIGTERM') => {
    if (signal === 0) return nativeKill(signal);
    if (lifeline.destroyed || child.exitCode !== null || child.signalCode !== null) return false;
    if (child.killed) return true;
    child.killed = true;
    // Request termination through the job owner. The native supervisor only
    // exits after the job is empty. If Electron itself dies, EOF does the same.
    lifeline.end(Buffer.from([1]));
    return true;
  };
  jobChildren.set(child, identity);
  return child;
}

// Installed empirical chemistry owns one resident process. Its Windows job
// supervisor, process creation and pipe operations run on this dedicated
// thread. Other native process routes preserve the usual ChildProcess API.
const EMPIRICAL_MODE = '--empirical-worker';

function reportableError(error) {
  return { message: String(error.message), code: error.code };
}

function serializedError(error) {
  const value = new Error(error.message);
  if (error.code !== undefined) value.code = error.code;
  return value;
}

function runEmpiricalThread({ launcher, executable, options }) {
  parentPort.postMessage({ kind: 'launching' });
  let child;
  try {
    const { spawn } = require('node:child_process');
    child = spawnWindowsJob(spawn, launcher, executable, [EMPIRICAL_MODE], options);
  } catch (error) {
    parentPort.postMessage({ kind: 'error', error: reportableError(error) });
    parentPort.postMessage({ kind: 'close', code: null, signal: null });
    parentPort.close();
    return;
  }
  child.once('spawn', () => parentPort.postMessage({ kind: 'spawn', pid: child.pid }));
  child.stdio[3]?.on('data', () => {
    const pid = nativeWorkerPid(child);
    if (Number.isSafeInteger(pid)) parentPort.postMessage({ kind: 'worker-pid', pid });
  });
  for (const stream of ['stdout', 'stderr']) {
    child[stream].on('data', buffer => {
      child[stream].pause();
      const bytes = new Uint8Array(buffer.length);
      bytes.set(buffer);
      parentPort.postMessage({ kind: stream, bytes }, [bytes.buffer]);
    });
  }
  child.stdin.on('error', error => parentPort.postMessage({ kind: 'stdin-error', error: reportableError(error) }));
  child.on('error', error => parentPort.postMessage({ kind: 'error', error: reportableError(error) }));
  child.once('close', (code, signal) => {
    parentPort.postMessage({ kind: 'close', code, signal });
    parentPort.close();
  });
  parentPort.on('message', event => {
    if (event.kind === 'resume') { child[event.stream].resume(); return; }
    if (event.kind === 'kill') { child.kill(event.signal); return; }
    if (event.kind === 'force-kill') { forceTerminateNativeChild(child); return; }
    const done = error => parentPort.postMessage({ kind: 'stdin-result', error: error && reportableError(error) });
    if (event.kind === 'end') child.stdin.end(done);
    if (event.kind === 'write') child.stdin.write(event.bytes, done);
  });
}

function spawnEmpiricalOffThread(launcher, executable, args, options) {
  if (process.platform !== 'win32' || !path.isAbsolute(launcher) || !path.isAbsolute(executable) ||
      path.basename(executable).toLowerCase() !== 'engine.exe' || args.length !== 1 || args[0] !== EMPIRICAL_MODE ||
      options.shell || options.detached || options.windowsVerbatimArguments ||
      options.stdio?.length !== 3 || options.stdio.some(stream => stream !== 'pipe')) {
    throw new Error('Empirical process requires the installed, owned Windows chemistry engine and its standard streams');
  }
  const thread = new Worker(__filename, { workerData: { esEmpiricalSpawn: true, launcher, executable, options } });
  const child = Object.assign(new EventEmitter(), { pid: undefined, exitCode: null, signalCode: null, killed: false });
  const identity = { workerPid: undefined, forceKill: () => { if (!closed) post({ kind: 'force-kill' }); } };
  jobChildren.set(child, identity);
  let pendingInput, launching = false, closed = false;
  const post = (event, transfers) => thread.postMessage(event, transfers);
  const endInput = error => {
    const done = pendingInput;
    pendingInput = undefined;
    done?.(error);
  };
  child.stdin = new Writable({
    write(buffer, _encoding, done) {
      if (closed) return done(new Error('Empirical standard input has closed'));
      const bytes = new Uint8Array(buffer.length);
      bytes.set(buffer);
      pendingInput = done;
      post({ kind: 'write', bytes }, [bytes.buffer]);
    },
    final(done) {
      if (closed) return done();
      pendingInput = done;
      post({ kind: 'end' });
    },
  });
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdio = [child.stdin, child.stdout, child.stderr];
  child.kill = (signal = 'SIGTERM') => {
    if (signal === 0) return Number.isSafeInteger(child.pid) && !closed;
    if (closed) return false;
    if (!child.killed) {
      child.killed = true;
      post({ kind: 'kill', signal });
    }
    return true;
  };
  function close(code, signal) {
    if (closed) return;
    closed = true;
    child.exitCode = code;
    child.signalCode = signal;
    endInput(new Error('Empirical standard input has closed'));
    child.stdout.end();
    child.stderr.end();
    child.emit('exit', code, signal);
    child.emit('close', code, signal);
  }
  thread.on('message', event => {
    switch (event.kind) {
      case 'launching': launching = true; break;
      case 'spawn': child.pid = event.pid; child.emit('spawn'); break;
      case 'worker-pid': identity.workerPid = event.pid; break;
      case 'stdout':
      case 'stderr': {
        const stream = child[event.kind];
        const resume = () => { if (!closed) post({ kind: 'resume', stream: event.kind }); };
        if (stream.write(Buffer.from(event.bytes.buffer, event.bytes.byteOffset, event.bytes.byteLength))) resume();
        else stream.once('drain', resume);
        break;
      }
      case 'stdin-result': endInput(event.error && serializedError(event.error)); break;
      case 'stdin-error': {
        const error = serializedError(event.error);
        if (pendingInput) endInput(error);
        else if (!closed && !child.stdin.destroyed) child.stdin.destroy(error);
        break;
      }
      case 'error': child.emit('error', serializedError(event.error)); break;
      case 'close': close(event.code, event.signal); break;
    }
  });
  let failed = false;
  thread.on('error', error => { failed = true; child.emit('error', error); });
  thread.on('exit', () => {
    if (closed) return;
    if (!failed) child.emit('error', new Error('Empirical process thread exited without delivering native close'));
    endInput(new Error('Empirical process thread exited'));
    // Windows closes the supervisor's owner pipe if its Worker dies.
    // Without the supervisor close receipt, leave the launch tracked so that
    // no normal shutdown/reclaim incorrectly assumes its resources are gone.
    if (!launching) close(null, null);
  });
  return child;
}

if (!isMainThread && workerData?.esEmpiricalSpawn === true) runEmpiricalThread(workerData);

/** Tracks only handles created by this host. An error/kill request is NOT close. */
function createNativeProcessTracker({ spawn, environment = () => ({}), windowsJobLauncher, trackOffThread = child => child }) {
  const children = new Set(), retainedAnalysis = new Set(), changes = new EventEmitter();
  let accepting = true;
  function ownedSpawn(executable, args, options, retained = false, job = false, empirical = false) {
    if (!accepting) throw new Error('APPLICATION_CLOSING: native process admission is closed');
    const configured = { ...options, env: { ...(options?.env ?? process.env), ...environment(executable, args, options) } };
    const jobLauncher = process.platform === 'win32' && windowsJobLauncher;
    const child = empirical && jobLauncher
      ? trackOffThread(spawnEmpiricalOffThread(jobLauncher, executable, args, configured))
      : job && jobLauncher ? spawnWindowsJob(spawn, jobLauncher, executable, args, configured)
        : spawn(executable, args, configured);
    children.add(child);
    if (retained) retainedAnalysis.add(child);
    child.once('close', () => { children.delete(child); retainedAnalysis.delete(child); changes.emit('closed'); });
    return child;
  }
  function waitClosed(timeoutMs = 6000) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw new Error('Bounded native close timeout required');
    if (!children.size) return Promise.resolve(true);
    return new Promise(resolve => {
      let timer;
      const finish = closed => { clearTimeout(timer); changes.removeListener('closed', check); resolve(closed); };
      const check = () => { if (!children.size) finish(true); };
      changes.on('closed', check); timer = setTimeout(() => finish(false), timeoutMs); check();
    });
  }
  function whenClosed() {
    if (!children.size) return Promise.resolve();
    return new Promise(resolve => { const check = () => { if (!children.size) { changes.removeListener('closed', check); resolve(); } }; changes.on('closed', check); check(); });
  }
  function forceTerminateRemaining(onError) {
    const owned = [...children];
    for (const child of owned) {
      if (!children.has(child)) continue;
      try { forceTerminateNativeChild(child); }
      catch (error) { onError(child.pid, error); }
    }
    return owned.map(child => child.pid).filter(Number.isSafeInteger);
  }
  return {
    spawn: (executable, args, options) => ownedSpawn(executable, args, options),
    spawnJob: (executable, args, options) => ownedSpawn(executable, args, options, false, true),
    // Trusted host composition marks only the persistent scientific reader
    // workers. Their active work is separately serialized by the shared lease.
    spawnRetainedAnalysis: (executable, args, options) => ownedSpawn(executable, args, options, true),
    spawnRetainedJob: (executable, args, options) => ownedSpawn(executable, args, options, true, true),
    spawnRetainedEmpiricalJob: (executable, args, options) => ownedSpawn(executable, args, options, true, false, true),
    count: () => children.size,
    unleasedCount: () => children.size - retainedAnalysis.size,
    closeAdmission() { accepting = false; },
    waitClosed, whenClosed, forceTerminateRemaining,
  };
}
module.exports = { createNativeProcessTracker, forceTerminateNativeChild, isWindowsJobChild, nativeWorkerPid };
