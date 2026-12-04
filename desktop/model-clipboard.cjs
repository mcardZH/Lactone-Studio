'use strict';
const { Blob } = require('node:buffer');
const { assert, boundedJSON, validateClipboard, MAX_BYTES } = require('./security.cjs');

// Electron exposes custom formats through their web-prefixed ClipboardItem key.
const MODEL_CLIPBOARD_MIME = 'application/x-sciyue-model-fragment+json';
const MODEL_CLIPBOARD_FORMAT = 'web ' + MODEL_CLIPBOARD_MIME;

/** Electron 44 transport only. Importing this module never accesses the OS.
 * The caller supplies the current clipboard/ClipboardItem exports; tests may
 * supply an instance-private transport implementing that same async API.
 */
function createModelClipboard({ clipboard, ClipboardItem }) {
  assert(clipboard && ['has', 'read', 'write'].every(key => typeof clipboard[key] === 'function') && typeof ClipboardItem === 'function', 'Current asynchronous clipboard API is unavailable');
  let lastModel = null;
  let queue = Promise.resolve();
  let sessionOnly = false;
  return {
    async write(payload) {
      validateClipboard(payload);
      // Serialize before the first await, detaching the transport from its caller.
      const text = boundedJSON(payload);
      assert(Buffer.byteLength(text, 'utf8') <= MAX_BYTES,
        'The model exceeds the clipboard transport limit of 16 MiB. Save it as an .es project to transfer it.');
      lastModel = text;
      queue = queue.then(async () => {
        const item = new ClipboardItem({ [MODEL_CLIPBOARD_FORMAT]: new Blob([text], { type: MODEL_CLIPBOARD_MIME }) });
        await clipboard.write([item]);
        sessionOnly = false;
      }).catch(() => { sessionOnly = true; });
      await queue;
    },
    async read() {
      const cached = () => lastModel === null ? null : JSON.parse(lastModel);
      await queue;
      if (sessionOnly) return cached();
      let items;
      try {
        if (!await clipboard.has(MODEL_CLIPBOARD_FORMAT)) return cached();
        items = await clipboard.read();
      } catch (error) { if (lastModel !== null) return cached(); throw error; }
      // API failures are observable IPC failures; malformed model data is null.
      // Invalid custom-format contents remain distinct from unavailable clipboard access.
      if (!Array.isArray(items) || items.length > 32) return null;
      for (const item of items) {
        if (!item || !Array.isArray(item.types) || !item.types.includes(MODEL_CLIPBOARD_FORMAT)) continue;
        if (typeof item.getType !== 'function') return null;
        let blob;
        try { blob = await item.getType(MODEL_CLIPBOARD_FORMAT); } catch (error) { if (lastModel !== null) return cached(); throw error; }
        if (!(blob instanceof Blob) || blob.size > MAX_BYTES) return null;
        let bytes;
        try { bytes = new Uint8Array(await blob.arrayBuffer()); }
        catch (error) { if (lastModel !== null) return cached(); throw error; }
        if (bytes.byteLength > MAX_BYTES) return null;
        try {
          return validateClipboard(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
        } catch { return null; }
      }
      return cached();
    },
  };
}

module.exports = { createModelClipboard, MODEL_CLIPBOARD_MIME };
