'use strict';

const { isDeepStrictEqual } = require('node:util');
const { assert } = require('./security.cjs');
const PROGRESS_CHANNEL = 'sciyue:application-close-progress';
const decisions = new Set(['continue-wait', 'confirm-exit', 'cancel-exit', 'force-exit']);
const confirmKinds = new Set(['discard', 'running', 'background']);

function createApplicationCloseProgress({ deliver, available }) {
  let owner, value, choice, startedAt, updating = false;
  const idle = Object.freeze({ open: false, phase: 'idle' });
  function push(id, snapshot) {
    if (!available(id)) return false;
    try { deliver(id, PROGRESS_CHANNEL, snapshot); return true; } catch { return false; }
  }
  function clearChoice(result) {
    const pending = choice;
    choice = undefined;
    pending?.resolve(result);
  }
  function reset() {
    if (owner !== undefined) push(owner, idle);
    owner = value = startedAt = undefined;
    updating = false;
    clearChoice(false);
  }
  function begin(id, details = {}) {
    if (owner !== undefined && owner !== id) push(owner, idle);
    if (owner !== id) {
      clearChoice(undefined);
      value = undefined;
    }
    owner = id;
    startedAt ??= Date.now();
    updating = details.updating === true;
  }
  function publish(phase, activeItems = []) {
    if (owner === undefined) return;
    const next = { open: true, phase, startedAt, updating, activeItems: [...new Set(activeItems)],
      canCancelClose: choice?.kind === 'background', canForceExit: choice?.kind === 'force' };
    if (choice?.kind === 'background' && choice.confirmKind !== undefined) next.confirmKind = choice.confirmKind;
    if (isDeepStrictEqual(next, value)) return true;
    value = next;
    return push(owner, value);
  }
  function ask(id, { kind, phase, activeItems, confirmKind, updating: isUpdating } = {}) {
    if (!available(id)) return Promise.resolve(undefined);
    if (choice) return choice.kind === kind && owner === id ? choice.result : Promise.resolve(false);
    const restore = kind === 'force' && value?.open;
    begin(id, { updating: isUpdating ?? updating });
    let resolve;
    const result = new Promise(done => { resolve = done; });
    choice = { kind, restore, result, resolve, confirmKind: confirmKinds.has(confirmKind) ? confirmKind : undefined };
    if (!publish(phase, activeItems)) ownerUnavailable(id);
    return result;
  }
  function respond(id, decision) {
    assert(decisions.has(decision), '关闭操作无效。');
    if (owner !== id || !choice || !available(id)) return;
    const kind = choice.kind;
    if (kind === 'background' && !['confirm-exit', 'cancel-exit'].includes(decision) ||
        kind === 'force' && !['continue-wait', 'force-exit'].includes(decision)) return;
    const previous = value, restore = choice.restore;
    clearChoice(decision === 'confirm-exit' || decision === 'force-exit');
    if (kind === 'force' && restore) publish(previous.phase, previous.activeItems);
    else if (kind === 'force' || decision === 'cancel-exit') reset();
    else {
      startedAt = Date.now();
      publish('cleanup', previous.activeItems);
    }
  }
  function ownerUnavailable(id) {
    if (owner !== id) return;
    owner = value = startedAt = undefined;
    clearChoice(undefined);
  }
  return {
    begin, publish, ask, respond, reset, ownerUnavailable,
    syncOwner(id) { push(id, id === owner && value ? value : idle); },
    owns: id => owner === id,
    get updating() { return updating; },
    get phase() { return value?.phase; },
    read: id => id === owner && value ? { ...value, activeItems: [...value.activeItems] } : null,
  };
}
module.exports = { createApplicationCloseProgress, PROGRESS_CHANNEL };
