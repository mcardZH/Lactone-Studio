'use strict';
const fs = require('node:fs');
const path = require('node:path');

function createPortableUpdateHost({ enabled = false, profile, version, python, fetchRelease, busy, requestQuit, chooseZip, publish } = {}) {
  if (enabled !== true) {
    const unavailableSnapshot = Object.freeze({
      currentVersion: version,
      phase: 'unavailable',
      error: '此非官方修改版已禁用自动更新。',
    });
    return {
      status: () => unavailableSnapshot,
      snapshot: () => unavailableSnapshot,
      dispatch: () => unavailableSnapshot,
      handle: () => unavailableSnapshot,
      subscribe: () => () => {},
      close: () => Promise.resolve(),
    };
  }
  const { createPortableUpdateController, noticeStore } = require('./portable-update-controller.cjs');
  const { createUpdatePackages, readInstalledManifest } = require('./update-package.cjs');
  const { beginPortableUpdate, readPortableUpdateResult } = require('./update-switch.cjs');
  const root = profile?.layout?.distributionRoot;
  let packages, trust, lastResult, unavailable;
  if (profile?.layout?.layoutVersion === 2) {
    try {
      trust = JSON.parse(fs.readFileSync(path.join(__dirname, 'update-package-trust.json'), 'utf8'));
      packages = createUpdatePackages({ version, trust, python, scratchRoot: profile.paths.temp, fetchRelease });
      lastResult = readPortableUpdateResult(root);
    } catch (error) { unavailable = error.code === 'ENOENT' ? '当前程序包没有配置更新签名。' : error.message; }
  } else unavailable = '自动更新适用于 Windows 便携版。';
  return createPortableUpdateController({
    version, packages, unavailable, lastResult, busy, requestQuit, chooseZip, publish,
    notices: root && noticeStore(profile.paths.data),
    async startSwitch(newPackage, startedAt) {
      const oldPackage = await readInstalledManifest({ installRoot: root, trust });
      if (oldPackage.version !== version || oldPackage.revision !== (profile.revision ?? '')) {
        throw Error('运行程序与已安装发行清单不一致。');
      }
      return beginPortableUpdate({ installRoot: root, python, oldPackage, newPackage, startedAt });
    },
  });
}
module.exports = { createPortableUpdateHost };
