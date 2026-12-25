'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createPortableUpdateController, noticeStore, updatePreferences } = require('./portable-update-controller.cjs');
const { createUpdatePackages, readInstalledManifest } = require('./update-package.cjs');
const { beginPortableUpdate, readPortableUpdateResult } = require('./update-switch.cjs');
const { createLayeredUpdatePackages, readConfiguredDevUpdateSource, isUpdateInstallerPage, parseLayeredSlotName,
  isNewerLayeredRelease, verifyInstalledLayeredSlot } = require('./update-layered-package.cjs');
const { beginLayeredUpdate, beginDevAnchorReset, readDevAnchorSlot, readWaveUpdateResult } = require('./update-layered-switch.cjs');
const { scheduleAnchorCleanup } = require('./update-anchor-cleanup.cjs');
const { oppositeInstallation } = require('./update-channel-launch.cjs');
const { loadWaveTrust, loadInstallationWaveTrust, readRetainedBetaTrust } = require('./update-channel-trust.cjs');
const { createReleaseDiscovery } = require('./update-release-discovery.cjs');

const BETA_FEED = 'G:/sciyue/channels/beta';
async function acquireUpdateMutation(roots) {
  const { tryAcquireStorageMutation } = require('./storage-activity.cjs');
  const releases = [];
  for (const root of [...new Map(roots.map(value => [path.resolve(value).toLowerCase(), value])).values()].sort()) {
    const release = await tryAcquireStorageMutation(root);
    if (!release) {
      for (const unlock of releases.reverse()) await unlock();
      return null;
    }
    releases.push(release);
  }
  return async () => { for (const unlock of releases.reverse()) await unlock(); };
}
function createPortableUpdateHost({ enabled = false, profile, version, python, fetchRelease, fetchDownload, busy, requestQuit, chooseZip, choosePatch,
  publish, relaunch, betaFeed, acquireMutation, loadInstallationTrust = loadInstallationWaveTrust,
  verifyBetaContinuity = readRetainedBetaTrust } = {}) {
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
      hasActiveWork: () => false,
      startBackgroundChecks: () => {},
      refreshAfterInactivity: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
  }
  const layout = profile?.layout;
  if (layout?.layoutVersion === 3) {
    const { installRoot, runtimeRoot, slotsRoot, sharedDataRoot, channel, mode } = layout;
    const slotRoot = layout.slotRoot ?? path.dirname(runtimeRoot);
    const channelData = profile.paths.license ?? profile.paths.profile;
    const lock = acquireMutation ?? (() => acquireUpdateMutation([installRoot, sharedDataRoot]));
    let packages, unavailable, lastResult, devAnchor;
    try {
      const { rings } = loadInstallationTrust({ installRoot, channel });
      packages = createLayeredUpdatePackages({ installRoot, slotsRoot, slotRoot, version, revision: profile.revision ?? '',
        channel, trust: rings[channel], stableTrust: channel === 'beta' ? rings.stable : undefined, python,
        betaFeed: betaFeed ?? (channel === 'beta' && fs.existsSync(BETA_FEED) ? BETA_FEED : undefined),
        devSource: channel === 'beta' ? () => readConfiguredDevUpdateSource(sharedDataRoot) : undefined,
        fetchRelease, fetchDownload: fetchDownload ?? fetchRelease, acquireMutation: lock,
        discovery: createReleaseDiscovery(fetchRelease, { root: channelData }) });
      lastResult = readWaveUpdateResult(installRoot);
      if (channel === 'beta') {
        let anchor;
        try { anchor = parseLayeredSlotName(readDevAnchorSlot(installRoot)); }
        catch { /* A damaged anchor has no effect on normal updates. */ }
        devAnchor = {
          anchorVersion: anchor?.version, sourceLabel: () => packages.hasDevSource() ? '本机发版前预演源' : undefined,
          canResetToAnchor: Boolean(rings.stable && anchor && isNewerLayeredRelease({ version, revision: profile.revision }, anchor)),
          async prepare(signal, onProgress) {
            return beginDevAnchorReset({ installRoot, slotRoot, stableTrust: rings.stable, acquireMutation: lock, signal,
              async verifyAnchor(root, manifest, signal) {
                await packages.validateRootsForSwitch(manifest, signal);
                await verifyInstalledLayeredSlot(root, rings.stable, 'stable', signal, onProgress);
              },
              scheduleCleanup: scheduleAnchorCleanup });
          },
        };
      }
    } catch (error) { unavailable = error.code === 'ENOENT' ? '当前通道没有配置更新签名。' : error.message; }
    return createPortableUpdateController({
      version, packages, unavailable, lastResult, busy, requestQuit, chooseZip, choosePatch: choosePatch ?? chooseZip, publish,
      relaunch, devAnchor, notices: noticeStore(channelData), preferences: updatePreferences(channelData),
      layered: { channel, installRoot, sharedDataRoot, installMode: mode },
      findChannel: mode === 'installed' ? (channel, signal) => oppositeInstallation({
        installRoot, sharedDataRoot, channel, loadInstallationTrust, signal,
        registeredRoots: root => require('./storage-net-graph.cjs').registeredInstallationRoots(root),
      }) : undefined,
      async startSwitch(stage) {
        const manifest = packages.getPreparedManifest(stage);
        if (!manifest) throw Error('新版准备状态已变化，请重新检查。');
        await packages.validateRootsForSwitch(manifest);
        if (channel === 'beta' && manifest.channel === 'stable') verifyBetaContinuity(installRoot);
        return beginLayeredUpdate({ installRoot, slotRoot, stage, manifest, acquireMutation: lock });
      },
    });
  }
  const root = profile?.layout?.distributionRoot;
  let packages, trust, lastResult, unavailable;
  if (profile?.layout?.layoutVersion === 2) {
    try {
      trust = JSON.parse(fs.readFileSync(path.join(__dirname, 'update-package-trust.json'), 'utf8'));
      packages = createUpdatePackages({ version, trust, python, scratchRoot: profile.paths.temp,
        fetchRelease, fetchImpl: fetchDownload ?? fetchRelease });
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
module.exports = { createPortableUpdateHost, loadWaveTrust, loadInstallationWaveTrust, isUpdateInstallerPage };
