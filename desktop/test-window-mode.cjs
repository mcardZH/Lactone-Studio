'use strict';

const modes = new Set(['normal', 'offscreen', 'ghost', 'hidden']);

function resolveTestWindowMode({ isolatedIO, env = process.env }) {
  if (!isolatedIO) return 'normal';
  const mode = env.SCIYUE_DESKTOP_TEST_WINDOW?.toLowerCase();
  if (mode !== undefined) return modes.has(mode) ? mode : 'offscreen';
  return env.SCIYUE_DESKTOP_TEST_HEADLESS === '1' ? 'offscreen' : 'normal';
}

function applyTestWindowOptions(base, mode) {
  if (mode === 'normal') return base;
  const hidden = { ...base, show: false, skipTaskbar: true, focusable: false };
  if (mode === 'hidden') return hidden;
  return { ...hidden, frame: false,
    webPreferences: { ...base.webPreferences, backgroundThrottling: false,
      ...(mode === 'offscreen' ? { offscreen: true } : {}) },
  };
}

function attachTestWindowGuards(window, mode) {
  if (mode === 'normal') return;
  const showInactive = window.showInactive?.bind(window);
  for (const method of ['show', 'showInactive', 'focus', 'restore', 'maximize']) window[method] = () => {};
  if (mode === 'offscreen') window.webContents.setFrameRate(60);
  if (mode === 'ghost') {
    window.setOpacity(0);
    window.setIgnoreMouseEvents(true);
    window.setSkipTaskbar(true);
    window.setFocusable(false);
    showInactive();
  }
}

function testWindowDialogs(nativeDialog, mode) {
  if (mode === 'normal') return nativeDialog;
  return {
    showErrorBox() {},
    async showMessageBox(...args) {
      const options = args.at(-1);
      return { response: options?.cancelId ?? -1, checkboxChecked: false };
    },
    async showOpenDialog() { return { canceled: true, filePaths: [] }; },
    async showSaveDialog() { return { canceled: true, filePath: undefined }; },
  };
}

module.exports = { resolveTestWindowMode, applyTestWindowOptions, attachTestWindowGuards, testWindowDialogs };
