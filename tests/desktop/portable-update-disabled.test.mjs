import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '../..');
const { createPortableUpdateHost } = require('../../desktop/portable-update-host.cjs');

test('createPortableUpdateHost defaults to disabled static unavailable controller without network or disk side effects', async () => {
  const controller = createPortableUpdateHost({
    version: '2.2.1',
    fetchRelease() {
      throw new Error('fetchRelease must never be called when disabled');
    },
    chooseZip() {
      throw new Error('chooseZip must never be called when disabled');
    },
  });

  const expected = {
    currentVersion: '2.2.1',
    phase: 'unavailable',
    error: '此非官方修改版已禁用自动更新。',
  };
  assert.deepEqual(controller.status(), expected);
  assert.deepEqual(controller.snapshot(), expected);
  assert.deepEqual(controller.dispatch({ action: 'check' }), expected);
  assert.deepEqual(controller.handle({ action: 'download' }), expected);

  const unsubscribe = controller.subscribe(() => {
    throw new Error('subscribe callback must not fire');
  });
  assert.equal(typeof unsubscribe, 'function');
  unsubscribe();
  await controller.close();
});

test('desktop/main.cjs disables startup update migration & remote release fetching and registers static unavailable portable-update IPC', () => {
  const mainSource = fs.readFileSync(path.join(ROOT, 'desktop', 'main.cjs'), 'utf8');

  // Syntax & startup regression guards for desktop/main.cjs
  assert.doesNotThrow(
    () => new vm.Script(`(function(exports, require, module, __filename, __dirname) {\n${mainSource}\n})`, { filename: 'desktop/main.cjs' }),
    'desktop/main.cjs must parse cleanly without duplicate declarations or syntax errors',
  );
  assert.equal(mainSource.includes('cleanRenderCaches('), false, 'desktop/main.cjs must not call unimported cleanRenderCaches');

  // Startup migration & updater launch flags must remain disabled
  assert.match(mainSource, /const updateLaunch = null;/);
  assert.equal(mainSource.includes('migrateUpdateProfile('), false);
  assert.equal(mainSource.includes('inspectPortableUpdate('), false);
  assert.equal(mainSource.includes('verifyMigratedAssistantCredentials('), false);
  assert.equal(mainSource.includes('finishUpdateProfileMigration('), false);
  assert.equal(mainSource.includes('assertPortableLaunchAdmitted('), false);
  assert.equal(mainSource.includes('createPortableUpdateHost('), false);
  assert.equal(mainSource.includes('--es-update-relaunch'), false);
  assert.equal(mainSource.includes('es-public-release'), false);
  assert.equal(mainSource.includes('portableUpdates.close'), false);

  // Extract and execute the portable-update IPC handler contract
  const handlerMatch = mainSource.match(
    /handle\('portable-update',\s*\(_window,\s*_request\)\s*=>\s*\((\{[\s\S]*?\})\)\s*\);/,
  );
  assert.ok(handlerMatch, 'Expected static portable-update IPC handler in desktop/main.cjs');
  const reply = JSON.parse(JSON.stringify(vm.runInNewContext(`(${handlerMatch[1]})`, { appVersion: '2.2.1' })));
  assert.deepEqual(reply, {
    currentVersion: '2.2.1',
    phase: 'unavailable',
    error: '此非官方修改版已禁用自动更新。',
  });
});

test('desktop/preload.cjs omits portableUpdate and subscribePortableUpdate across all platforms while keeping MLIP APIs', () => {
  const preloadSource = fs.readFileSync(path.join(ROOT, 'desktop', 'preload.cjs'), 'utf8');

  function runPreloadFor(platform) {
    let exposed = null;
    const sandbox = {
      require(modName) {
        assert.equal(modName, 'electron');
        return {
          contextBridge: {
            exposeInMainWorld(name, api) {
              if (name === 'sciyueDesktop') exposed = api;
            },
          },
          ipcRenderer: {
            invoke: async (channel, payload) => ({ channel, payload }),
            on: () => {},
            removeListener: () => {},
          },
          webUtils: { getPathForFile: () => '' },
        };
      },
      process: { platform, env: {} },
      Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array,
      Float32Array, Float64Array, BigInt64Array, BigUint64Array, DataView, ArrayBuffer,
      WeakSet, Set, Object, Array, Number, Error, TypeError,
    };
    vm.runInNewContext(preloadSource, sandbox, { filename: 'preload.cjs' });
    return exposed;
  }

  for (const platform of ['darwin', 'linux', 'win32']) {
    const bridge = runPreloadFor(platform);
    assert.ok(bridge, `Expected sciyueDesktop exposed on ${platform}`);
    assert.equal('portableUpdate' in bridge, false);
    assert.equal('subscribePortableUpdate' in bridge, false);
    assert.equal(typeof bridge.readNetModels, 'function');
    assert.equal(typeof bridge.importNetModel, 'function');
    assert.equal(typeof bridge.openNetModelLink, 'function');
    assert.equal(typeof bridge.netInstall, 'function');
    assert.equal(typeof bridge.subscribeNetInstall, 'function');
    assert.equal(typeof bridge.prewarmNet, 'function');
    assert.equal(typeof bridge.startNetSinglepoint, 'function');
  }
});
