'use strict';
const { randomUUID } = require('node:crypto');
const { assert, plain } = require('./security.cjs');
const PREPARATION_CHANNEL = 'sciyue:application-close-preparation';
const PREPARATION_CANCELLED_CHANNEL = PREPARATION_CHANNEL + '-cancelled';
const alive = window => window && !window.isDestroyed() && !window.webContents.isDestroyed();
function dirtyDocuments(documents) {
  return documents.filter(row => row.snapshot?.document?.draft?.dirty || row.snapshot?.metadata?.inputDirty?.gaussian || row.snapshot?.metadata?.inputDirty?.orca)
    .map(row => ({ documentId: row.documentId, documentEpoch: row.snapshot?.documentEpoch, label: row.snapshot?.metadata?.label || '未命名模型' }));
}
function createWindowClosePolicy({ windows, readDocuments, hasOwnedDocuments, isApplicationWindow = () => false, hasRunningTasks = () => false, hostRunningTasks = () => [], onExitIntent = () => {}, focusWaitingWindow = () => {}, activeHostOperations = () => [], readCloseRevision = () => undefined, sealPreparation = false, shouldPrepareOwner = hasOwnedDocuments, isRetainedOwner = () => false, canDestroyWindows = () => true, isQuitting, quit, confirmDiscard, retainOwner, settleWindowWrites = () => Promise.resolve(), prepareApplicationExit = async () => true, cancelApplicationExit = async () => {}, reportError = () => {}, onPreparationCancelled = () => {}, confirmForceExit = async () => false, forceQuit = async () => {}, reportStage = () => {}, preparationTimeoutMs = 10000, shutdownWarningMs = 6000 }) {
  assert(windows && ['entries', 'values', 'keys', 'get'].every(method => typeof windows[method] === 'function') && Number.isInteger(preparationTimeoutMs) && preparationTimeoutMs > 0 && preparationTimeoutMs <= 30000, 'Invalid owned window close policy');
  const pendingPreparations = new Map(), pendingCloses = new Map(), approvedCloses = new Set(), failedRenderers = new Map(); let queue = Promise.resolve(), quitApproved = false, quitPending = false, forceApproved = false, emergencyPending = null, shutdownTimer = null, shutdownPhase = 'cleanup';
  const phase = (name, details = {}) => { try { reportStage(name, details); } catch {} };
  let focusedPreparation, confirmingApplicationDiscard = false;
  const waitingPreparation = () => [...pendingPreparations.values()]
    .find(item => item.scope === 'application' && item.waiting && !failedRenderers.has(item.owner));
  const focusNextWaiting = (refocus = false) => {
    const pending = waitingPreparation();
    if (!refocus && pending?.owner === focusedPreparation) return;
    focusedPreparation = pending?.owner;
    const window = pending && windows.get(pending.owner);
    if (alive(window)) try { focusWaitingWindow(window); } catch {}
  };
  function requestExistingClose(window) {
    // "waiting" is an explicit acknowledgement that a live renderer owns
    // the user's save/discard choice. A repeat X must not cover that choice
    // with a global force-exit dialog.
    if (!isQuitting() && waitingPreparation()) focusNextWaiting(true);
    else void requestEmergencyExit(window, isQuitting() ? 'cleanup-waiting' : 'close-waiting');
  }
  const nativeWindow = preferred => preferred && !preferred.isDestroyed() ? preferred : [...windows.values()].find(value => !value.isDestroyed());
  async function requestEmergencyExit(window, reason = 'close-waiting') {
    if (forceApproved || confirmingApplicationDiscard || canDestroyWindows() && isQuitting()) return;
    if (emergencyPending) return emergencyPending;
    const target = nativeWindow(window);
    emergencyPending = (async () => {
      const details = { owner: target?.webContents.id, reason, phase: isQuitting() ? shutdownPhase : reason };
      phase('force-choice', details);
      if (!await confirmForceExit(target, details) || forceApproved || canDestroyWindows() && isQuitting()) {
        phase('force-choice-cancelled', details);
        if (isQuitting() && !canDestroyWindows() && !shutdownTimer && !forceApproved) armShutdownWarning();
        return;
      }
      forceApproved = true; quitApproved = true; clearTimeout(shutdownTimer);
      for (const [requestId, pending] of pendingPreparations) { clearTimeout(pending.timer); pendingPreparations.delete(requestId); pending.reject(new Error('强制退出已确认；旧关闭握手失效。')); }
      phase('force-approved', details);
      await forceQuit(details);
    })().catch(error => report(target, error)).finally(() => { emergencyPending = null; });
    return emergencyPending;
  }
  const stopped = () => forceApproved || isQuitting();
  function armShutdownWarning() {
    clearTimeout(shutdownTimer);
    shutdownTimer = null;
    if (!forceApproved) shutdownTimer = setTimeout(() => {
      shutdownTimer = null;
      void requestEmergencyExit(undefined, 'cleanup-timeout');
    }, shutdownWarningMs);
  }
  function beginShutdown() {
    shutdownPhase = 'cleanup';
    phase('cleanup-start');
    armShutdownWarning();
  }
  // A registered work view remains logically open before show, while minimized,
  // or when hidden by its host. Only an explicitly retained authority is excluded.
  const workingView = window => alive(window) && !isRetainedOwner(window.webContents.id);
  const otherAccessible = id => [...windows.entries()].filter(([other, window]) => other !== id && workingView(window));
  const ownedDocuments = ids => ids.flatMap(id => readDocuments(id).filter(row => row.isOwner));
  const currentOwners = () => [...windows.keys()].filter(owner => alive(windows.get(owner)) && shouldPrepareOwner(owner));
  const ownerIdentity = owner => JSON.stringify([readCloseRevision(owner), ownedDocuments([owner]).map(({ documentId, snapshot }) => [
    documentId, snapshot?.documentEpoch, snapshot?.publicationSerial, snapshot?.document?.revision,
    snapshot?.metadata?.sourceEpoch, snapshot?.document?.draft?.dirty, snapshot?.metadata?.inputDirty,
  ])]);
  const protectedDocuments = ids => {
    const rows = ownedDocuments(ids), dirty = dirtyDocuments(rows);
    for (const row of rows) if (['starting', 'running', 'pausing', 'paused', 'stopping'].includes(row.snapshot?.runtime?.phase)) {
      const prior = dirty.find(value => value.documentId === row.documentId && value.documentEpoch === row.snapshot.documentEpoch);
      if (prior) prior.running = true;
      else dirty.push({ documentId: row.documentId, documentEpoch: row.snapshot.documentEpoch, label: row.snapshot?.metadata?.label || '未命名模型', running: true });
    }
    return dirty;
  };
  const report = (window, error) => { if (alive(window)) { try { reportError(window, error); } catch { /* A diagnostic dialog cannot turn a cancelled close into a quit. */ } } };
  function prepare(owner, scope, requests, preparationRequestId) {
    const window = windows.get(owner); assert(alive(window), 'Workspace owner is unavailable for close preparation');
    if (!preparationRequestId && isRetainedOwner(owner)) window.show?.();
    const requestId = randomUUID();
    requests.set(requestId, { owner, scope });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingPreparations.delete(requestId);
        const error = new Error(scope === 'window' ? '当前工作窗未确认关闭，请重试。' : '关闭准备未完成；可取消退出或通过原生窗口强制退出本实例。');
        if (!preparationRequestId) error.closeReason = 'preparation-timeout';
        reject(error);
      }, preparationTimeoutMs);
      pendingPreparations.set(requestId, { owner, scope, resolve, reject, timer, preparationRequestId });
      phase('preparation-requested', { owner, requestId });
      try { window.webContents.send(PREPARATION_CHANNEL, { requestId, scope, ...(preparationRequestId && { phase: 'seal', preparationRequestId }) }); }
      catch (error) { clearTimeout(timer); pendingPreparations.delete(requestId); reject(error); }
    });
  }
  function completePreparation(owner, response) {
    assert(plain(response) && Object.keys(response).every(key => ['requestId', 'status', 'error', 'projectHandled', 'sealedPreparationRequestId'].includes(key)) && typeof response.requestId === 'string' && /^[a-f0-9-]{36}$/.test(response.requestId) && ['waiting', 'ready', 'cancelled', 'failed'].includes(response.status) && (response.error === undefined || typeof response.error === 'string' && response.error.length <= 2048) && (response.projectHandled === undefined || response.status === 'ready' && typeof response.projectHandled === 'boolean'), 'Invalid close preparation response');
    const pending = pendingPreparations.get(response.requestId);
    if (!pending) return { accepted: false };
    assert(pending.owner === owner, 'Close preparation response belongs to another window');
    if (response.status === 'ready' && pending.preparationRequestId !== response.sealedPreparationRequestId) {
      clearTimeout(pending.timer);
      pendingPreparations.delete(response.requestId);
      pending.resolve({ cancelled: true });
      focusNextWaiting();
      return { accepted: false };
    }
    // The short timeout protects the renderer handshake. Once the owner has
    // explicitly taken over a project choice/save, actual user/IO completion
    // owns the lifetime; neither silence nor elapsed time authorizes closing.
    phase('preparation-' + response.status, { owner, requestId: response.requestId, error: response.error });
    if (response.status === 'waiting') {
      if (pending.preparationRequestId) return { accepted: false };
      clearTimeout(pending.timer); pending.timer = null;
      pending.waiting = true;
      focusNextWaiting();
      return { accepted: true };
    }
    clearTimeout(pending.timer); pendingPreparations.delete(response.requestId);
    if (response.status === 'ready') focusNextWaiting();
    if (response.status === 'cancelled') pending.resolve({ cancelled: true });
    else if (response.status === 'ready') pending.resolve({ requestId: response.requestId, projectHandled: response.projectHandled === true, identity: ownerIdentity(owner) });
    else pending.reject(new Error(response.error || '关闭准备失败；未退出。'));
    return { accepted: true };
  }
  function cancelPreparations(requests) {
    for (const [requestId, { owner, scope }] of requests) {
      const pending = pendingPreparations.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        pendingPreparations.delete(requestId);
        pending.resolve({ cancelled: true });
      }
      const window = windows.get(owner);
      if (alive(window)) {
        try { window.webContents.send(PREPARATION_CANCELLED_CHANNEL, { requestId, scope }); } catch {}
        try { onPreparationCancelled(window); } catch {}
      }
    }
    requests.clear();
    focusedPreparation = undefined;
  }
  async function close(window, forceQuit = false, update, onBlocked) {
    const id = window.webContents.id;
    if (!alive(window) || stopped()) return;
    if (update && (hasRunningTasks() || hostRunningTasks().length || protectedDocuments([...windows.keys()]).some(row => row.running))) {
      onBlocked?.('仍有本机任务或文件操作，请等操作结束后重试。');
      return;
    }
    const others = otherAccessible(id);
    if (failedRenderers.has(id)) {
      if(forceQuit||others.length===0)await requestEmergencyExit(window, failedRenderers.get(id));
      else report(window, new Error('当前工作窗无响应，关闭已暂停。'));
      return;
    }
    // Retain a canonical owner only when an open shared view still uses it.
    const shared = others.some(([other]) => readDocuments(other).some(row => Number(row.ownerWindowId) === id && !row.isOwner));
    if (!forceQuit && shared && hasOwnedDocuments(id)) { retainOwner(window); return; }
    let exitingApp = forceQuit || others.length === 0;
    if (exitingApp) phase('application-close-attempt', { owner: id, updating: Boolean(update) });
    let owners = exitingApp ? currentOwners() : shouldPrepareOwner(id) ? [id] : [];
    const requests = new Map(), prepared = new Map();
    let externalPreparation = false, committed = false;
    const prepareOwners = async ids => {
      const responses = await Promise.all(ids.map(async owner => {
        const response = await prepare(owner, exitingApp ? 'application' : 'window', requests);
        if (response.cancelled) cancelPreparations(requests);
        else prepared.set(owner, response);
        return response;
      }));
      return !responses.some(response => response.cancelled);
    };
    const assertUnchanged = () => {
      assert(owners.every(owner => alive(windows.get(owner)) && ownerIdentity(owner) === prepared.get(owner)?.identity),
        '确认后工作区已变化，关闭已取消，请重新保存或确认。');
      if (exitingApp) assert(currentOwners().every(owner => owners.includes(owner)), '确认期间出现新的工作窗，退出已取消，请重新确认。');
    };
    const sealOwners = async () => {
      if (!sealPreparation) return true;
      const scope = exitingApp ? 'application' : 'window';
      const replies = await Promise.all(owners.map(async owner => {
        const reply = await prepare(owner, scope, requests, prepared.get(owner).requestId);
        if (reply.cancelled) cancelPreparations(requests);
        return reply;
      }));
      return !replies.some(reply => reply.cancelled);
    };
    try {
      if (!await prepareOwners(owners)) return;
      if (emergencyPending) await emergencyPending;
      if (!alive(window) || stopped()) return;
      if (!exitingApp && otherAccessible(id).length === 0) {
        exitingApp = true;
        onExitIntent();
        phase('application-close-attempt', { owner: id, updating: Boolean(update) });
        const allOwners = currentOwners();
        if (!await prepareOwners(allOwners.filter(owner => !owners.includes(owner)))) return;
        owners = allOwners;
      }
      assertUnchanged();
      const dirty = protectedDocuments(owners);
      const runningTasks = dirty.some(row => row.running) || exitingApp && hasRunningTasks();
      const hostTasks = exitingApp ? hostRunningTasks() : [];
      const hostOperations = new Set(exitingApp ? activeHostOperations() : []);
      const projectHandled = owners.length > 0 && owners.every(owner => prepared.get(owner)?.projectHandled);
      if (!exitingApp && runningTasks && projectHandled) throw new Error('本工作窗任务的停止尚未确认，已保留窗口。');
      if (update && (runningTasks || hostTasks.length)) {
        onBlocked?.('关闭准备期间出现了本机任务或文件操作，请稍后重试。');
        return;
      }
      if ((dirty.length || runningTasks) && !projectHandled || hostTasks.length) {
        // The renderer choice may become an OS-owned confirmation if its
        // renderer stops answering. Do not open a second force dialog over it.
        confirmingApplicationDiscard = exitingApp;
        try {
          if (!await confirmDiscard(window, projectHandled ? [] : dirty, exitingApp,
            { runningTasks: runningTasks || hostTasks.length > 0, hostTasks })) return;
        } finally { confirmingApplicationDiscard = false; }
      }
      if (emergencyPending) await emergencyPending;
      if (!alive(window) || stopped()) return;
      const currentDirty = protectedDocuments(owners);
      assert(currentDirty.every(row => dirty.some(prior => prior.documentId === row.documentId && prior.documentEpoch === row.documentEpoch)), '确认期间出现新的未保存文档；关闭已取消。');
      assertUnchanged();
      function assertTasksUnchanged() {
        assert(!hasRunningTasks() || runningTasks, '确认期间启动了新的运行任务；退出已取消，请重新确认。');
        assert(hostRunningTasks().every(task => hostTasks.includes(task)) && activeHostOperations().every(operation => hostOperations.has(operation)), '确认期间启动了新的后台操作；退出已取消，请重新确认。');
      }
      if (exitingApp && !forceQuit && otherAccessible(id).length > 0) return;
      if (exitingApp) {
        assertTasksUnchanged();
        externalPreparation = true;
        if (!await prepareApplicationExit(window, { updating: Boolean(update) })) return;
        let canCommitUpdate;
        if (update) {
          if (hasRunningTasks() || hostRunningTasks().length) {
            onBlocked?.('收尾期间仍有本机任务或文件操作，请稍后重试。');
            return;
          }
          canCommitUpdate = await update();
        }
        if (!alive(window) || stopped() || !await sealOwners()) return;
        if (!alive(window) || stopped()) return;
        assertUnchanged();
        assertTasksUnchanged();
        if (canCommitUpdate && !canCommitUpdate()) return;
        quitApproved = true;
        quit();
        committed = true;
      } else {
        await settleWindowWrites(id);
        if (!alive(window) || stopped() || !await sealOwners()) return;
        if (!alive(window) || stopped()) return;
        assertUnchanged();
        assert(!protectedDocuments(owners).some(row => row.running), '本工作窗仍有运行任务，已保留窗口。');
        const sharedNow = otherAccessible(id).some(([other]) => readDocuments(other).some(row => Number(row.ownerWindowId) === id && !row.isOwner));
        if (sharedNow && hasOwnedDocuments(id)) { retainOwner(window); return; }
        approvedCloses.add(id); window.close();
        committed = true;
      }
    } finally {
      if (!committed) {
        if (exitingApp) phase('application-close-cancelled', { owner: id });
        cancelPreparations(requests);
        if (externalPreparation && !forceApproved) await cancelApplicationExit();
      }
    }
  }
  function onClose(window, event) {
    const id = window.webContents.id;
    if (isQuitting()) { if (!canDestroyWindows()) { event.preventDefault(); void requestEmergencyExit(window, 'cleanup-waiting'); } return; }
    if (approvedCloses.has(id)) return;
    event.preventDefault();
    const application = isApplicationWindow(id) || otherAccessible(id).length === 0;
    if (application) onExitIntent();
    if (pendingCloses.has(id) || quitPending || failedRenderers.has(id)) {
      if (application && failedRenderers.has(id)) void requestEmergencyExit(window, failedRenderers.get(id));
      else if (application) requestExistingClose(window);
      else if (failedRenderers.has(id)) report(window, new Error('当前工作窗无响应，关闭已暂停。'));
      return;
    }
    if ([...pendingCloses.values()].some(close => close.application)) {
      if (application) requestExistingClose(window);
      else report(window, new Error('应用正在等待退出选择；当前工作窗仍保留。'));
      return;
    }
    const forceQuit = isApplicationWindow(id);
    const operation = queue.then(() => close(window, forceQuit)).catch(async error => {
      if (forceApproved) return;
      if ((forceQuit || otherAccessible(id).length === 0) && (error.closeReason || failedRenderers.has(id)))
        await requestEmergencyExit(window, error.closeReason || failedRenderers.get(id));
      else report(window, error);
    });
    pendingCloses.set(id, { application }); queue = operation;
    void operation.finally(() => pendingCloses.delete(id));
  }
  function disposeWindow(owner) {
    approvedCloses.delete(owner);
    failedRenderers.delete(owner);
    for (const [requestId, pending] of pendingPreparations) if (pending.owner === owner) {
      clearTimeout(pending.timer); pendingPreparations.delete(requestId); pending.reject(new Error('关闭准备窗口已关闭；本次退出已取消。'));
    }
  }
  function requestQuit() {
    onExitIntent();
    if (forceApproved) return;
    if (quitPending || isQuitting() || pendingCloses.size) { requestExistingClose(); return; }
    quitPending = true;
    const operation = queue.then(async () => {
      const window = [...windows.values()].find(workingView) || [...windows.values()].find(alive);
      if (window) await close(window, true);
      else {
        let committed = false;
        try {
          if (!await prepareApplicationExit(undefined)) return;
          quitApproved = true; quit(); committed = true;
        } finally { if (!committed && !forceApproved) await cancelApplicationExit(); }
      }
    }).catch(async error => { if (forceApproved) return; if (error.closeReason) await requestEmergencyExit(undefined, error.closeReason); else report([...windows.values()].find(alive), error); })
      .finally(() => { quitPending = false; });
    queue = operation;
  }
  function requestUpdateQuit(prepareSwitch, onBlocked) {
    onExitIntent();
    if (forceApproved || quitPending || isQuitting() || pendingCloses.size) {
      onBlocked?.('已有关闭操作正在进行，请完成或取消该操作后重试。');
      return Promise.resolve(false);
    }
    quitPending = true;
    const operation = queue.then(async () => {
      const window = [...windows.values()].find(workingView);
      if (window) await close(window, true, prepareSwitch, onBlocked);
      else onBlocked?.('当前没有可用于关闭确认的工作窗，请打开一个工作窗后重试。');
      return quitApproved && !forceApproved;
    }).finally(() => { quitPending = false; });
    queue = operation.catch(() => {});
    return operation;
  }
  function rendererUnavailable(owner, reason = 'renderer-unavailable') {
    failedRenderers.set(owner, reason); phase(reason, { owner });
    if (pendingCloses.get(owner)?.application || quitPending) void requestEmergencyExit(windows.get(owner), reason);
    else if(pendingCloses.has(owner))for(const [requestId,pending] of pendingPreparations){
      if(pending.owner!==owner)continue;
      clearTimeout(pending.timer);pendingPreparations.delete(requestId);
      pending.reject(new Error('当前工作窗无响应，关闭已暂停。'));
    }
  }
  return { onClose, completePreparation, disposeWindow, requestQuit, requestUpdateQuit, requestEmergencyExit, rendererUnavailable,
    rendererResponsive(owner) { failedRenderers.delete(owner); phase('renderer-responsive', { owner }); },
    beginShutdown, shutdownPhase(value) { shutdownPhase = value; phase(value); armShutdownWarning(); },
    finishShutdown() { clearTimeout(shutdownTimer); shutdownTimer = null; },
    isRendererUnavailable: owner => failedRenderers.has(owner),
    isForceApproved: () => forceApproved, isQuitApproved: () => quitApproved, settle: () => queue };
}
module.exports = { createWindowClosePolicy, dirtyDocuments, PREPARATION_CHANNEL, PREPARATION_CANCELLED_CHANNEL };
