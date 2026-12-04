'use strict';

const path = require('node:path');
const { lstat } = require('node:fs/promises');
const { directoryIdentity, atomicWrite } = require('./portable-storage.cjs');

async function hasNoticeReceipt(file) {
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) {
      throw Error('更新提醒记录不可用。');
    }
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function noticeStore(root, now = () => new Date()) {
  return {
    async claim(version) {
      const today = now();
      const date = [today.getFullYear(), today.getMonth() + 1, today.getDate()]
        .map((value, index) => String(value).padStart(index === 0 ? 4 : 2, '0')).join('-');
      const file = path.join(root, `update-notification-${date}.json`);
      const identity = await directoryIdentity(root);
      if (await hasNoticeReceipt(file)) return false;
      try {
        // First publication exclusively claims this date, including across hosts.
        await atomicWrite(file, Buffer.from(JSON.stringify({ date, version })), null, identity, undefined, 4096);
        return true;
      } catch (error) {
        if (!error.publicationPerformed && ['EEXIST', 'PORTABLE_PATH_CHANGED'].includes(error.code)
          && await directoryIdentity(root) === identity && await hasNoticeReceipt(file)) return false;
        throw error;
      }
    },
  };
}

/** The desktop host owns the ZIP path, verified stage and quit decision. Only
 * public status is published to workbenches. Operations are shared per install. */
function createPortableUpdateController({ version, packages, unavailable, notices, chooseZip,
  busy, requestQuit, startSwitch, publish, lastResult }) {
  let offer, stage, transaction, active, abort, closed = false, idleTimer;
  let state = { currentVersion: version, phase: packages ? 'idle' : 'unavailable' };
  if (unavailable) state.error = unavailable;
  const rollbackMessage = lastResult?.status === 'rolled-back' ? '上次更新已恢复到原版本。' : undefined;
  if (rollbackMessage && packages) state.phase = 'rolledBack';
  const snapshot = () => ({ ...state, rollbackMessage, busy: state.phase === 'ready' && busy() });
  function update(next) {
    state = { currentVersion: version, ...next };
    const result = snapshot();
    if (!closed) publish(result);
    return result;
  }
  function watchForIdle() {
    if (idleTimer) return;
    idleTimer = setInterval(() => {
      if (state.phase === 'ready' && busy()) return;
      clearInterval(idleTimer);
      idleTimer = undefined;
      if (!closed && state.phase === 'ready') update({ ...state, error: undefined });
    }, 1000);
    idleTimer.unref?.();
  }
  function publicRelease(value) {
    return { version: value.version, notes: value.notes || '', bytes: value.bytes };
  }
  async function run(request, owner) {
    const signal = abort.signal;
    if (request.action === 'check') {
      if (stage) return snapshot();
      update({ phase: 'checking' });
      offer = await packages.check({ signal });
      if (!offer) return update({ phase: 'current' });
      const notice = Boolean(request.automatic && await notices.claim(offer.version));
      return update({ phase: 'available', release: publicRelease(offer), notice });
    }
    if (request.action === 'apply') {
      if (!stage) throw Error('请先准备并校验新版。');
      if (busy()) {
        watchForIdle();
        return update({ phase: 'ready', release: state.release, error: '本机任务运行中，结束后请再点「重启并更新」。' });
      }
      const release = state.release;
      let approved;
      try {
        approved = await requestQuit(async () => {
          if (busy() || signal.aborted) throw Error('当前还有本机任务，请稍后重试。');
          const startedAt = Date.now();
          update({ phase: 'applying', release, startedAt });
          transaction = await startSwitch(stage, startedAt);
          return () => !busy() && !signal.aborted;
        });
      } catch (error) {
        if (transaction) await cancelSwitch();
        throw error;
      }
      if (!approved) {
        if (transaction) await cancelSwitch();
        if (stage && busy()) {
          watchForIdle();
          return update({ phase: 'ready', release, error: '本机任务运行中，结束后请再点「重启并更新」。' });
        }
        return update({ phase: 'ready', release });
      }
      return snapshot();
    }
    const online = request.action === 'download';
    if (online && !offer) throw Error('请先检查新版。');
    if (online && stage && stage.version === offer.version) return snapshot();
    const selected = online ? null : await chooseZip(owner);
    if (!online && !selected) return snapshot();
    let release = online ? publicRelease(offer) : undefined;
    const progress = value => {
      if (!signal.aborted) update({ phase: value.phase === 'verifying' ? 'verifying' : 'downloading', release,
        progress: { receivedBytes: value.receivedBytes, totalBytes: value.totalBytes } });
    };
    update({ phase: online ? 'downloading' : 'verifying', release });
    const options = { signal, onProgress: progress };
    const result = online ? await packages.prepareOnline(offer, options) : await packages.prepareOffline(selected, options);
    const previous = stage;
    stage = result;
    if (previous) await packages.discardPrepared(previous);
    release = release || publicRelease(result);
    if (busy()) watchForIdle();
    return update({ phase: 'ready', release, notice: false });
  }
  async function cancelSwitch() {
    await transaction.cancel({ retainStage: true });
    transaction = undefined;
  }
  function handle(request, owner) {
    if (!request || !['status','check','download','chooseZip','apply','dismiss'].includes(request.action) ||
        Object.keys(request).some(key => !['action','automatic','version'].includes(key)) ||
        (request.automatic !== undefined && typeof request.automatic !== 'boolean')) throw Error('无效的更新操作。');
    if (request.action === 'status' || !packages || closed) return snapshot();
    if (request.action === 'dismiss') {
      return request.version && request.version !== state.release?.version ? snapshot() : update({ ...state, notice: false });
    }
    if (active) return snapshot();
    abort = new AbortController();
    active = Promise.resolve().then(() => run(request, owner)).catch(error => update({
      phase: stage ? 'ready' : 'failed', release: stage ? publicRelease(stage) : offer && publicRelease(offer),
      error: error.message || '更新操作失败。',
    })).finally(() => { active = undefined; abort = undefined; });
    return active;
  }
  return { handle, snapshot,
    async close(cleanShutdown) {
      closed = true;
      clearInterval(idleTimer);
      abort?.abort();
      await active;
      if (transaction) {
        if (cleanShutdown) transaction.commitShutdown();
        else transaction.cancel();
      }
      if (stage) await packages.discardPrepared(stage);
      stage = undefined;
    },
  };
}
module.exports = { noticeStore, createPortableUpdateController };
