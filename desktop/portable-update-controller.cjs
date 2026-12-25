'use strict';

const path = require('node:path');
const { directoryIdentity, atomicWrite, currentFile } = require('./portable-storage.cjs');
const { isNewerLayeredRelease } = require('./update-layered-package.cjs');

const backgroundIntervalMs = 4 * 60 * 60 * 1000;
const backgroundJitterMs = 30 * 60 * 1000;
const retryAfterBusyMs = 30_000;
const noticeQueues = new Map();

function updatePreferences(root) {
  const file = path.join(root, 'update-preferences-v2.json');
  const defaults = { autoDownload: false, armOnExit: false };
  async function read() {
    const record = await currentFile(file, undefined, 4096);
    if (!record) return { record, value: defaults };
    const value = JSON.parse(record.bytes.toString('utf8'));
    if (value?.schemaVersion !== 1 || (value.autoDownload !== undefined && typeof value.autoDownload !== 'boolean')
      || (value.armOnExit !== undefined && typeof value.armOnExit !== 'boolean')) {
      throw Error('更新偏好记录不可读，已保留原文件。');
    }
    return { record, value: { ...defaults, ...value } };
  }
  return {
    defaults,
    async load() { return (await read()).value; },
    async save(changes) {
      const parent = await directoryIdentity(root);
      const { record, value } = await read();
      const next = { ...value, ...changes, schemaVersion: 1 };
      await atomicWrite(file, Buffer.from(JSON.stringify(next)), record, parent, undefined, 4096);
      return next;
    },
  };
}

function noticeStore(root, now = () => new Date()) {
  return {
    claim(release) {
      const { version, revision } = typeof release === 'string' ? { version: release } : release;
      const today = now();
      const date = [today.getFullYear(), today.getMonth() + 1, today.getDate()]
        .map((value, index) => String(value).padStart(index === 0 ? 4 : 2, '0')).join('-');
      const file = path.join(root, `update-notification-${date}.json`);
      const key = path.resolve(file).toLowerCase();
      const claim = (noticeQueues.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
        const identity = await directoryIdentity(root);
        const candidate = { date, version, ...(revision && { revision }) };
        for (let attempt = 0; attempt < 2; attempt++) {
          const record = await currentFile(file, undefined, 4096);
          if (record) {
            const prior = JSON.parse(record.bytes.toString('utf8'));
            if (prior.date !== date || typeof prior.version !== 'string' ||
              (prior.revision !== undefined && !/^r(?:[2-9]|[1-9]\d{1,7})$/.test(prior.revision))) throw Error('更新提醒记录不可用。');
            if (!isNewerLayeredRelease(candidate, prior)) return false;
          }
          try {
            await atomicWrite(file, Buffer.from(JSON.stringify(candidate)), record, identity, undefined, 4096);
            return true;
          } catch (error) {
            if (attempt || error.publicationPerformed || !['EEXIST', 'PORTABLE_PATH_CHANGED'].includes(error.code)) throw error;
          }
        }
      }).finally(() => { if (noticeQueues.get(key) === claim) noticeQueues.delete(key); });
      noticeQueues.set(key, claim);
      return claim;
    },
  };
}

/** The desktop host owns the ZIP path, verified stage and quit decision. Only
 * public status is published to workbenches. Operations are shared per install. */
function createPortableUpdateController({ version, packages, unavailable, notices, chooseZip,
  busy, requestQuit, startSwitch, publish, lastResult, layered, choosePatch, preferences, findChannel, relaunch, devAnchor,
  backgroundClock = { now: Date.now, random: Math.random, setTimeout, clearTimeout } }) {
  let offer, stage, transaction, active, activeAction, abort, closed = false, idleTimer;
  let activeAutoTransfer = false, settingQueue = Promise.resolve(), settingsPending = 0;
  let flags = preferences?.defaults, preferencesLoaded = false, restored = false, explicitRestart = false, retryOnExit = false;
  let nextBackgroundAt = 0, backgroundEnabled = false, checked = false, backgroundTimer;
  let activeMirrorHost, resumedBytes, channelTarget, sourceIssues = [];
  let resettingToAnchor = false, checkingAnchor = false;
  let restoreFailures = 0, automaticRestoreAfter = 0;
  let stagedInvalid = false;
  let state = { currentVersion: version, phase: packages ? 'idle' : 'unavailable' };
  if (unavailable) state.error = unavailable;
  const rollbackMessage = lastResult?.status === 'rolled-back' ? '上次更新已恢复到原版本。' : undefined;
  if (rollbackMessage && packages) state.phase = 'rolledBack';
  const sourceMessage = () => sourceIssues.map(issue => {
    const name = issue.channel === 'beta' ? '内测更新源' : '正式更新源';
    return name + (issue.kind === 'invalid' ? '未通过校验。' : '暂不可用。');
  }).join('');
  const snapshot = () => ({ ...state, rollbackMessage, busy: state.phase === 'ready' && busy(), ...(layered && {
    ...layered, pendingChannel: channelTarget?.channel, autoDownload: flags?.autoDownload,
    ...(sourceIssues.length && { sourceIssues, error: state.error ?? sourceMessage() }),
    applyOnExitEnabled: flags?.armOnExit,
    applyOnExitArmed: mayApplyOnExit(),
    activeMirrorHost, resumedBytes,
    ...(devAnchor && { anchorVersion: devAnchor.anchorVersion, canResetToAnchor: devAnchor.canResetToAnchor,
      preReleaseSourceLabel: devAnchor.sourceLabel?.() ?? devAnchor.preReleaseSourceLabel, resettingToAnchor }),
  }) });
  function isRolledBack(release) {
    return layered && lastResult?.slot === 'v' + release.version + (release.revision ? '-' + release.revision : '');
  }
  function newerOfferThanStage() {
    return Boolean(layered && offer && stage && isNewerLayeredRelease(offer, stage));
  }
  function mayApplyOnExit() {
    return Boolean(stage && !offer?.requiresInstaller && !newerOfferThanStage() && flags?.armOnExit &&
      (!isRolledBack(stage) || explicitRestart || retryOnExit));
  }
  function armBackground(delay = Math.max(1, nextBackgroundAt - backgroundClock.now())) {
    if (!backgroundEnabled || closed) return;
    if (backgroundTimer !== undefined) backgroundClock.clearTimeout(backgroundTimer);
    backgroundTimer = backgroundClock.setTimeout(() => {
      backgroundTimer = undefined;
      void refreshAfterInactivity();
    }, delay);
    backgroundTimer?.unref?.();
  }
  function planNextCheck() {
    nextBackgroundAt = backgroundClock.now() + backgroundIntervalMs + Math.round((backgroundClock.random() * 2 - 1) * backgroundJitterMs);
    armBackground();
  }
  function startBackgroundChecks() {
    if (closed || backgroundEnabled || !layered || !packages) return;
    backgroundEnabled = true;
    if (!nextBackgroundAt) planNextCheck(); else armBackground();
  }
  function refreshAfterInactivity() {
    if (!backgroundEnabled || closed || backgroundClock.now() < nextBackgroundAt) return snapshot();
    if (active) {
      armBackground(retryAfterBusyMs);
      return snapshot();
    }
    return handle({ action: 'check', automatic: true });
  }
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
    const { version, notes = '', bytes, fullBytes, deliveryKind, changedLayers, channel, publishedAt,
      requiresInstaller, downloadPageUrl } = value;
    return { version, notes, bytes, ...(layered && { fullBytes, deliveryKind, changedLayers, channel, publishedAt }),
      ...(requiresInstaller && { requiresInstaller, downloadPageUrl }) };
  }
  async function readPreferences() {
    if (preferencesLoaded || !preferences) return;
    const loaded = await preferences.load();
    if (!preferencesLoaded) flags = loaded;
    preferencesLoaded = true;
  }
  async function restore(signal, manualRetry) {
    if (!layered || restored || (!manualRetry && (stagedInvalid || backgroundClock.now() < automaticRestoreAfter))) return;
    await settingQueue;
    try { await readPreferences(); }
    catch (error) { update({ ...state, error: error.message }); }
    if (packages) {
      try { stage = await packages.restore({ signal }); }
      catch (error) {
        signal.throwIfAborted();
        stagedInvalid = error instanceof SyntaxError || [
          'UPDATE_LAYER_INVALID', 'UPDATE_SIGNATURE_INVALID', 'UPDATE_CHANNEL_MISMATCH', 'UPDATE_INSTALLER_REQUIRED', 'PORTABLE_INVALID_FILE',
        ].includes(error.code);
        if (++restoreFailures > 1) automaticRestoreAfter = backgroundClock.now() + retryAfterBusyMs;
        if (error.code !== 'UPDATE_STAGED_PRUNE_BUSY') update({ phase: 'failed', error: error.message });
        return;
      }
      if (stage) update({ phase: isRolledBack(stage) ? 'rolledBack' : 'ready', release: publicRelease(stage) });
    }
    restored = true;
  }
  async function prepare(request, owner, signal) {
    const online = request.action === 'download';
    if (online && !offer) throw Error('请先检查新版。');
    if (online && offer.requiresInstaller) return snapshot();
    if (online && stage && stage.version === offer.version && (!layered || stage.revision === offer.revision)) return snapshot();
    const openPackage = request.action === 'choose-patch' ? choosePatch : (layered && choosePatch || chooseZip);
    const selected = online ? null : await openPackage(owner);
    signal.throwIfAborted();
    if (!online && !selected) return snapshot();
    let release = online ? publicRelease(offer) : undefined;
    activeMirrorHost = undefined;
    resumedBytes = undefined;
    const progress = value => {
      if (signal.aborted) return;
      activeMirrorHost = value.activeMirrorHost ?? activeMirrorHost;
      resumedBytes = value.resumedBytes ?? resumedBytes;
      const progress = Number.isFinite(value.totalBytes) ? { receivedBytes: value.receivedBytes, totalBytes: value.totalBytes } : undefined;
      update({ phase: value.phase === 'verifying' ? 'verifying' : 'downloading', release, progress });
    };
    update({ phase: online ? 'downloading' : 'verifying', release });
    const options = { signal, onProgress: progress };
    const result = online ? await packages.prepareOnline(offer, options) : await packages.prepareOffline(selected, options);
    if (result.requiresInstaller) {
      offer = result;
      return update({ phase: 'available', release: publicRelease(result), notice: false });
    }
    const previous = stage;
    stage = result;
    restored = true;
    if (!online) offer = undefined;
    retryOnExit = false;
    if (previous) await packages.discardPrepared?.(previous);
    release = publicRelease(result);
    if (busy()) watchForIdle();
    return update({ phase: 'ready', release, notice: false });
  }
  async function run(request, owner) {
    const signal = abort.signal;
    if (request.action === 'reset-to-anchor') return resetToAnchor(signal);
    await restore(signal, request.action === 'check' && !request.automatic);
    signal.throwIfAborted();
    if (request.action === 'status') return snapshot();
    if (request.action === 'set-channel') {
      if (request.channel === layered.channel) return update({ ...state, error: undefined });
      if (busy()) return update({ ...state, error: '请等本机任务结束后再切换通道。' });
      const target = await findChannel?.(request.channel, signal);
      if (!target || !relaunch) {
        const name = request.channel === 'beta' ? 'ES-Beta' : 'ES-Stable';
        return update({ ...state, error: '请在独立目录安装或直接打开已安装的 ' + name + '。' });
      }
      let approved;
      const previousState = state;
      try {
        approved = await requestQuit(async () => {
          await target.verifyCurrent();
          signal.throwIfAborted();
          if (busy()) throw Error('请等本机任务结束后再切换通道。');
          channelTarget = { ...target, channel: request.channel };
          update({ ...previousState, phase: 'applying', startedAt: Date.now(), error: undefined });
          return () => !busy() && !signal.aborted;
        });
      } catch (error) {
        channelTarget = undefined;
        return update({ ...previousState, error: error.message });
      }
      if (!approved) {
        channelTarget = undefined;
        return update(previousState);
      }
      return snapshot();
    }
    if (request.action === 'check') {
      const rolledBack = stage && isRolledBack(stage) ? stage : undefined;
      if (stage && !rolledBack && !layered) return snapshot();
      if (layered && request.automatic && checked && backgroundClock.now() < nextBackgroundAt) return snapshot();
      checked = true;
      if (layered) planNextCheck();
      sourceIssues = [];
      update({ phase: 'checking' });
      try { offer = await packages.check({ signal }); }
      finally { sourceIssues = packages.getSourceIssues?.() ?? []; }
      signal.throwIfAborted();
      if (stage && !rolledBack && (!offer || !isNewerLayeredRelease(offer, stage))) {
        offer = undefined;
        return update({ phase: 'ready', release: publicRelease(stage) });
      }
      if (rolledBack && (!offer || !isNewerLayeredRelease(offer, rolledBack))) {
        offer = undefined;
        return update({ phase: 'rolledBack', release: publicRelease(rolledBack) });
      }
      if (!offer) return update({ phase: 'current' });
      if (request.automatic && isRolledBack(offer)) return update({ phase: 'rolledBack' });
      let notice = false, notificationError;
      if (request.automatic && notices) {
        try { notice = await notices.claim(layered ? offer : offer.version); }
        catch { notificationError = '无法保存本次更新提醒，仍可手动更新。'; }
      }
      signal.throwIfAborted();
      const available = update({ phase: 'available', release: publicRelease(offer), notice, error: notificationError });
      if (layered && flags?.autoDownload && !offer.requiresInstaller) {
        activeAutoTransfer = true;
        return prepare({ action: 'download' }, owner, signal);
      }
      return available;
    }
    if (request.action === 'apply') {
      if (offer?.requiresInstaller || state.phase === 'available' && newerOfferThanStage()) return snapshot();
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
          explicitRestart = true;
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
    return prepare(request, owner, signal);
  }
  async function cancelSwitch() {
    await transaction.cancel({ retainStage: true });
    transaction = undefined;
    explicitRestart = false;
  }

  async function resetToAnchor(signal) {
    const previous = state;
    if (!devAnchor?.canResetToAnchor || !devAnchor.prepare)
      return update({ ...previous, error: '当前版本没有可切回的正式锚点。' });
    if (busy()) return update({ ...previous, error: '请等本机任务结束后再切回正式锚点。' });
    try {
      checkingAnchor = true;
      resettingToAnchor = true;
      const startedAt = Date.now();
      update({ phase: 'verifying', startedAt });
      const verified = await devAnchor.prepare(signal, (completed, total) => {
        update({ phase: 'verifying', startedAt, progress: { receivedBytes: completed, totalBytes: total } });
      });
      checkingAnchor = false;
      signal.throwIfAborted();
      let blocked;
      const approved = await requestQuit(async () => {
        if (busy() || signal.aborted) throw Error('当前还有本机任务，请稍后重试。');
        update({ phase: 'applying', startedAt: Date.now() });
        transaction = verified;
        explicitRestart = false;
        return () => {
          if (signal.aborted) return false;
          if (!busy()) return true;
          blocked = '有本机任务正在运行，无法切回正式锚点，请稍后重试。';
          return false;
        };
      }, message => { blocked = message; });
      if (approved) return snapshot();
      if (blocked) throw Error(blocked);
    } catch (error) {
      if (transaction) await cancelSwitch();
      resettingToAnchor = false;
      if (signal.aborted) return update(previous);
      return update({ ...previous, error: error.message });
    } finally { checkingAnchor = false; }
    if (transaction) await cancelSwitch();
    resettingToAnchor = false;
    return update(previous);
  }
  function updateSettings(request, owner) {
    settingsPending++;
    const existingDownload = activeAction === 'download' || activeAutoTransfer ? active : undefined;
    const combined = request.action === 'set-auto-update';
    const changes = combined ? { autoDownload: request.enabled, armOnExit: request.armOnExit }
      : request.action === 'set-auto-download' ? { autoDownload: request.enabled } : { armOnExit: request.enabled };
    let persisted = false;
    const saved = settingQueue.then(async () => {
      if (closed) return snapshot();
      flags = await preferences.save(changes);
      persisted = true;
      preferencesLoaded = true;
      if (Object.hasOwn(changes, 'armOnExit')) retryOnExit = changes.armOnExit;
      if (changes.autoDownload === false && activeAutoTransfer) abort?.abort();
      return update({ ...state, error: undefined });
    }).catch(error => update({ ...state, error: error.message })).finally(() => { settingsPending--; });
    settingQueue = saved;
    function startTransfer(status) {
      if (closed || !persisted || !changes.autoDownload || !flags?.autoDownload || !offer
        || offer.requiresInstaller || (stage && !newerOfferThanStage()) || isRolledBack(offer)) return status;
      if (existingDownload) return existingDownload;
      if (activeAction === 'download' || activeAutoTransfer) return active;
      return active ? active.then(() => startTransfer(snapshot())) : start({ action: 'download' }, owner, true);
    }
    // The paired preference is a UI command. It acknowledges persistence before
    // network or archive work. The old individual opt-in still returns readiness.
    if (!combined) return saved.then(startTransfer);
    void saved.then(status => { void startTransfer(status); });
    return saved;
  }
  function start(request, owner, automaticTransfer = false) {
    const operation = new AbortController();
    abort = operation;
    activeAction = request.action;
    activeAutoTransfer = automaticTransfer;
    const previous = state;
    active = Promise.resolve().then(() => run(request, owner)).catch(error => {
      if (operation.signal.aborted) {
        activeMirrorHost = undefined;
        resumedBytes = undefined;
        if (newerOfferThanStage()) return update({ phase: 'available', release: publicRelease(offer), notice: false });
        if (stage) return update({ phase: isRolledBack(stage) ? 'rolledBack' : 'ready', release: publicRelease(stage) });
        if (offer) return update({ phase: 'available', release: publicRelease(offer), notice: false });
        return update(previous);
      }
      if (request.action === 'apply' && stage && error.code === 'UPDATE_INSTALLER_REQUIRED') {
        offer = { ...stage, requiresInstaller: true };
        return update({ phase: 'available', release: publicRelease(offer), notice: false, error: error.message });
      }
      return update({
        phase: stage ? isRolledBack(stage) ? 'rolledBack' : 'ready'
          : error.code === 'UPDATE_DEV_SOURCE_UNAVAILABLE' ? 'unavailable' : 'failed',
        release: stage ? publicRelease(stage) : offer && publicRelease(offer),
        error: request.action === 'check' && sourceIssues.length ? undefined : error.message || '更新操作失败。',
      });
    }).finally(() => { active = undefined; activeAction = undefined; abort = undefined; activeAutoTransfer = false; });
    return active;
  }
  function handle(request, owner) {
    const actions = { status: [], check: ['automatic'], download: [], cancel: [], chooseZip: [], apply: [], dismiss: ['version'],
      'choose-patch': [], 'set-channel': ['channel'], 'reset-to-anchor': [], 'set-auto-download': ['enabled'],
      'arm-apply-on-exit': ['enabled'], 'set-auto-update': ['enabled', 'armOnExit'] };
    if (!request || !Object.hasOwn(actions, request.action) ||
        Object.keys(request).some(key => key !== 'action' && !actions[request.action].includes(key)) ||
        (request.automatic !== undefined && typeof request.automatic !== 'boolean') ||
        (request.version !== undefined && typeof request.version !== 'string') ||
        (request.action === 'set-channel' && !['stable', 'beta'].includes(request.channel)) ||
        (actions[request.action].includes('enabled') && typeof request.enabled !== 'boolean') ||
        (request.action === 'set-auto-update' && typeof request.armOnExit !== 'boolean')) throw Error('无效的更新操作。');
    if (closed || (!layered && (!['status','check','download','cancel','chooseZip','apply','dismiss'].includes(request.action) || !packages))) return snapshot();
    if (request.action === 'cancel') {
      if (!active || !(activeAction === 'download' || activeAutoTransfer || checkingAnchor) || state.phase === 'ready') return snapshot();
      abort.abort();
      return active;
    }
    if (request.action === 'status' && (!layered || restored || active)) return snapshot();
    const settings = actions[request.action].includes('enabled');
    if (settings) return preferences ? updateSettings(request, owner) : snapshot();
    if (!packages && request.action !== 'set-channel' && request.action !== 'status') return snapshot();
    if (request.action === 'dismiss') {
      return request.version && request.version !== state.release?.version ? snapshot() : update({ ...state, notice: false });
    }
    if (active) {
      const manualPackage = ['choose-patch', 'chooseZip', 'reset-to-anchor'].includes(request.action);
      if (manualPackage && (['check', 'status'].includes(activeAction) || activeAutoTransfer)) {
        abort.abort();
        return active.then(() => handle(request, owner));
      }
      if (activeAction === 'status' || request.action === 'set-channel') return active.then(() => handle(request, owner));
      if (request.action === 'reset-to-anchor' && activeAction !== 'reset-to-anchor')
        return { ...snapshot(), error: '另一项更新操作尚未结束，请稍后再切回正式锚点。' };
      return snapshot();
    }
    return start(request, owner);
  }
  return { handle, snapshot, startBackgroundChecks, refreshAfterInactivity,
    hasActiveWork: () => settingsPending > 0 || Boolean(active && !['status', 'check', 'apply', 'set-channel', 'reset-to-anchor'].includes(activeAction))
      || activeAutoTransfer || checkingAnchor,
    async close(cleanShutdown) {
      closed = true;
      clearInterval(idleTimer);
      if (backgroundTimer !== undefined) backgroundClock.clearTimeout(backgroundTimer);
      abort?.abort();
      await active;
      await settingQueue;
      if (layered) {
        if (!cleanShutdown) return;
        if (channelTarget) {
          await channelTarget.verifyCurrent();
          relaunch(channelTarget.installRoot);
          return;
        }
        if (!transaction && mayApplyOnExit()) {
          transaction = await startSwitch(stage, Date.now());
        }
        if (transaction) {
          await transaction.commitShutdown();
          if (explicitRestart) relaunch?.();
        }
        return;
      }
      if (transaction) {
        if (cleanShutdown) transaction.commitShutdown();
        else transaction.cancel();
      }
      if (stage) await packages.discardPrepared(stage);
      stage = undefined;
    },
  };
}
module.exports = { noticeStore, updatePreferences, createPortableUpdateController };
