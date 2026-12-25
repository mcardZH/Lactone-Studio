'use strict';

// Only unsolicited prewarm waits for the pointer. Explicit scientific requests
// enter the host normally, including while this timer is pending.
function scheduleIdlePrewarm(window, run, { delayMs = 4000, releaseMs = 400, clock = globalThis } = {}) {
  const contents = window.webContents;
  let pressed = false, due = false, timer, releaseAt = -Infinity;
  function stop() {
    clock.clearTimeout(timer);
    contents.removeListener('before-mouse-event', onMouse);
    window.removeListener('blur', onRelease);
    window.removeListener('closed', stop);
  }
  function attempt() {
    due = true;
    if (pressed) return;
    const remaining = releaseMs - (clock.Date.now() - releaseAt);
    if (remaining > 0) {
      timer = clock.setTimeout(attempt, remaining);
      timer.unref?.();
      return;
    }
    stop();
    if (!window.isDestroyed() && !contents.isDestroyed()) run();
  }
  function onRelease() {
    if (!pressed) return;
    pressed = false;
    releaseAt = clock.Date.now();
    if (due) {
      clock.clearTimeout(timer);
      timer = clock.setTimeout(attempt, releaseMs);
      timer.unref?.();
    }
  }
  function onMouse(_event, mouse) {
    if (mouse.type === 'mouseDown') pressed = true;
    else if (mouse.type === 'mouseUp') onRelease();
  }
  contents.on('before-mouse-event', onMouse);
  window.on('blur', onRelease);
  window.once('closed', stop);
  timer = clock.setTimeout(attempt, delayMs);
  timer.unref?.();
  return stop;
}

module.exports = { scheduleIdlePrewarm };
