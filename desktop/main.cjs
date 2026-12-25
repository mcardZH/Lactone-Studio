'use strict';
const { isDeepStrictEqual } = require('node:util');
const { app, net, BrowserWindow, WebContentsView, Menu, MenuItem, ipcMain, protocol, dialog: nativeDialog, clipboard, ClipboardItem, nativeImage, session, shell, screen, safeStorage, powerMonitor } = require('electron');
const { Blob } = require('node:buffer');
const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID, createHash } = require('node:crypto');
const security = require('./security.cjs');
const { chemistryRuntime, surfaceRuntime } = require('./runtime.cjs');
const { createChemistryJob } = require('./chemistry-job.cjs');
const { packagedBackendInfo, currentRuntimeEnvironment, resolveMdTblite } = require('./current-runtime.cjs');
const { createFileReader } = require('./file-read.cjs');
const { createLaunchSources } = require('./launch-sources.cjs');
const { createTaskSystemComposition } = require('./task-system-composition.cjs');
const { launchPaths, createLaunchImportQueue } = require('./launch-import.cjs');
const { applyPendingV221Migration, createV221MigrationHost } = require('./v221-migration-host.cjs');
const { createInstalledMcpBridgeHealth } = require('./mcp/bridge-health.cjs');
const { stableBridgePath, installedDiscoveryDirectory } = require('./mcp/installed-connection.cjs');
const { resolveInstalledLayout } = require('./installed-layout.cjs');
const { resolvePortableLayout } = require('./portable-layout.cjs');
const { pickReferenceFile } = require('./reference-files.cjs');
const { createDynamicsHost } = require('./dynamics-host.cjs');
const { createXtbHost } = require('./xtb-host.cjs');
const { createAdvancedPathHost } = require('./advanced-path-host.cjs');
const { createPesHost } = require('./pes-host.cjs');
const { createFingertipHost } = require('./fingertip-host.cjs');
const { createNetRuntime, isNetMethod, netCandidateResources, netResourceCapability } = require('./net-runtime.cjs');
const { resolveNetPython, resolveNetDefaultRoot } = require('./net-python-resolver.cjs');
const { createNetInstaller } = require('./net-install.cjs');
const { resolveSharedNetDevEnvironment } = require('./shared-net-dev-env.cjs');
const { createDesktopComponentFetch } = require('./component-download.cjs');
const { createStorageMaintenance, recordNetStoragePlan, tryAcquireStorageMutation } = require('./storage-maintenance.cjs');
const { tryAcquireStorageReclaim } = require('./storage-activity.cjs');
const { attachTwoDPointerActivation, readTwoDPointerSettings } = require('./two-d-pointer-platform.cjs');
const { resolvePesRuntimeAsync, resolvePesXtbRuntimeAsync, resolveMdResidentLibrary, closePesRuntimeResolver } = require('./pes-runtime.cjs');
const { createConformerSamplingHost } = require('./conformer-sampling-host.cjs');
const { createConformerOptimizationBatch } = require('./conformer-optimization-batch.cjs');
const { createConformerBatchAdapter } = require('./conformer-batch-adapter.cjs');
const { createOcrRuntime } = require('./ocr-runtime.cjs');
const { createOcrInstaller } = require('./ocr-install.cjs');
const { createOcrHost } = require('./ocr-host.cjs');
const { createAissHost } = require('./aiss-host.cjs');
const { createAdvancedOutputStore } = require('./advanced-output.cjs');
const { createBinaryExportStore } = require('./binary-export-store.cjs');
const { createBinaryAssetStore } = require('./binary-asset-store.cjs');
const { describeFile, fileChunks, currentStreamFile, atomicWriteStream } = require('./stream-file-publication.cjs');
const { createManagedResultTransfers } = require('./managed-result-transfer.cjs');
const { createFrontendWorkAdmission } = require('./frontend-work-admission.cjs');
const { createSyProjectStore, isProjectIndexPath } = require('./sy-project-store.cjs');
const { createSyProjectIPC } = require('./sy-project-ipc.cjs');
const { createProjectCompanionSources } = require('./project-companion-sources.cjs');
const { createXtbElectronicArtifacts, createGxtbElectronicArtifactPreparation } = require('./xtb-electronic-artifacts.cjs');
const { readCpuResources, cpuResourceSnapshot, closeCpuResources } = require('./cpu-resources.cjs');
const { createOrbitalHost } = require('./orbital-host.cjs');
const { identity: orbitalSessionIdentity } = require('./orbital-security.cjs');
const { createOrbitalBackendStore } = require('./orbital-runtime.cjs');
const { xtbRuntime } = require('./xtb-runtime.cjs');
const { createGxtbBackendStore, DOWNLOAD_URL: GXTB_DOWNLOAD_URL } = require('./gxtb-backend.cjs');
const { createWorkbenchPreferencesStore } = require('./preferences.cjs');
const { createModelDisplayPreferencesStore } = require('./model-display-preferences.cjs');
const { createSurfaceDisplayPreferencesStore } = require('./surface-display-preferences.cjs');
const { createRuntimeModelDisplayStore } = require('./runtime-model-display.cjs');
const { createModelHoldKeyPreferencesStore } = require('./model-hold-key-preferences.cjs');
const { createComputeResources, attachComputeResourceGrant } = require('./compute-resources.cjs');
const { createFirstRunLicense } = require('./first-run-license.cjs');
const { createTaskCache } = require('./task-cache.cjs');
const { createWindowClosePolicy } = require('./window-close-policy.cjs');
const { createApplicationCloseProgress } = require('./application-close-progress.cjs');
const { scheduleIdlePrewarm } = require('./workbench-startup-idle.cjs');
const { createModelClipboard } = require('./model-clipboard.cjs');
const { createImageClipboard } = require('./image-clipboard.cjs');
const { installWorkbenchMenu, refreshWorkbenchMenu, workbenchFileActionRoute, FILE_ACTION_CHANNEL } = require('./workbench-menu.cjs');
const { createForcedShutdown } = require('./forced-shutdown.cjs');
const { createCloseDiagnostics } = require('./close-diagnostics.cjs');
const { prepareVersionProfile } = require('./version-profile.cjs');
const { createPortableProfile } = require('./portable-profile.cjs');
const { createPortableServices, finishPortableRun } = require('./portable-services.cjs');
const { createPortableLog } = require('./portable-log.cjs');
const { classifyStorageError, directoryIdentity, readChecked, currentFile, atomicWrite } = require('./portable-storage.cjs');
const { createPersonalFragmentStore } = require('./personal-fragments.cjs');
const {createCitationExport}=require('./citation-export.cjs');
const { assertExportDestination, assertUnmanagedDestination } = require('./portable-export.cjs');
const { createNativeProcessTracker, forceTerminateNativeChild, isWindowsJobChild } = require('./native-process.cjs');
const { createEmpiricalChemistryHost, FRAME_REPLY_MODE } = require('./empirical-chemistry-host.cjs');
const { createCrystalModelingHost } = require('./crystal-modeling.cjs');
const { createSurfaceSourceFiles } = require('./surface-source-files.cjs');
const { createMultiwfnScheduler } = require('./multiwfn-scheduler.cjs');
const { checkNativeRuntime } = require('./native-runtime-diagnostics.cjs');
const { createWorkspaceDocuments } = require('./workspace-documents.cjs');
const { createAnalysisWindowHost } = require('./analysis-window-host.cjs');
const { createMcpLiveHost, createMcpLiveClient } = require('./mcp/live-bridge.cjs');
const { buildMcpLaunchSpec, buildMcpClientConfigs, buildMcpHttpClientConfigs, createMcpPreferencesStore } = require('./mcp/connection-config.cjs');
const { resolveTestWindowMode, applyTestWindowOptions, attachTestWindowGuards, testWindowDialogs } = require('./test-window-mode.cjs');
const { createMcpHost } = require('./mcp/host.cjs');
const { errorRecord: mcpErrorRecord } = require('./mcp/wire.cjs');
const { discoveryDirectory: mcpDiscoveryDirectory, MCP_CONNECT_LAUNCH } = require('./mcp/identity.cjs');
const { createMcpFiles } = require('./mcp-files.cjs');
const { registerMcpAgentPanel } = require('./mcp-agent-panel.cjs');
const { assistantSkillRoot, buildSkillZipBuffer } = require('./mcp-assistant-skill.cjs');
const { assert, plain, string, boundedJSON, within, validateClipboard, validateChemistry, validateSaveRequest, formatForPath, allowedURL, createNavigationGuard } = security;

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true } }]);
const appPath = path.resolve(__dirname, '..');
const appMetadata = require('../package.json'), appVersion = appMetadata.version, appDisplayVersion=appMetadata.displayVersion??appVersion, appVersionLabel=`${appDisplayVersion}${appMetadata.releaseChannel==='development'?' · 开发版 · 仅内测':''}`;
const appBuildRevision = appMetadata.sciyueBuildRevision ?? '';
assert(appBuildRevision === '' || /^r(?:[2-9]|[1-9]\d+)$/.test(appBuildRevision), 'Invalid portable package revision');
const development = !app.isPackaged && process.env.SCIYUE_DESKTOP_DEV === '1';
const isolatedIO = !app.isPackaged && process.env.SCIYUE_TEST_ISOLATED_IO === '1';
const testWindowMode = resolveTestWindowMode({ isolatedIO, env: process.env });
const headless = testWindowMode !== 'normal';
const dialog = testWindowDialogs(nativeDialog, testWindowMode);
let isolatedRoot = null;
let portableProfile = null;
if (isolatedIO) {
  assert(string(process.env.SCIYUE_TEST_DATA_DIR, 4096), 'Isolated I/O requires an explicit project test directory');
  isolatedRoot = path.resolve(process.env.SCIYUE_TEST_DATA_DIR);
  assert(within(appPath, isolatedRoot) && isolatedRoot !== appPath, 'Isolated I/O directory must be inside this candidate');
  fsSync.mkdirSync(isolatedRoot, { recursive: true });
  assert(within(fsSync.realpathSync(appPath), fsSync.realpathSync(isolatedRoot)), 'Isolated I/O directory cannot escape via a link');
  portableProfile = createPortableProfile({ app, executable: process.execPath, root: isolatedRoot, version: appVersion, revision: appBuildRevision });
} else if (app.isPackaged && process.platform === 'win32') {
  try {
    const settings = { executable: process.execPath, version: appVersion, revision: appBuildRevision };
    const layout = resolveInstalledLayout(settings) ?? resolvePortableLayout(settings);
    portableProfile = createPortableProfile({ app, ...settings, root: layout.stateRoot, layout });
  }
  catch (error) { dialog.showErrorBox?.('Ester Studio 便携目录不可用', classifyStorageError(error).message + '\n请将完整程序解压到支持安全保存的可写目录。'); throw error; }
} else {
  const profile = prepareVersionProfile(fsSync, app.getPath('appData'), appVersion + (appBuildRevision ? '-' + appBuildRevision : ''));
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
}
// Electron's single-instance lock is scoped to the version's userData root.
// Another launch uses this version's host, never a second canonical writer.
// A retained hidden workbench is restored before creating a fresh window.
const installedLayout = portableProfile?.layout?.layoutVersion === 3 ? portableProfile.layout : null;
const programRoot = installedLayout?.slotRoot ?? portableProfile?.layout?.distributionRoot ?? appPath;
const ownsProfile = app.requestSingleInstanceLock();
const portableRoot = portableProfile?.layout?.distributionRoot;
let updateQaRoot;
const legacyTaskRoot = !isolatedIO ? path.join(app.getPath('appData'), 'EsterStudio', 'task-system') : null;
let migrationBoot;
if (ownsProfile && installedLayout) migrationBoot = applyPendingV221Migration({profile:portableProfile, legacyTaskRoot});
async function reclaimAfterLaunch(signal) {
  await delay(8000, undefined, { signal });
  const trial = path.join(installedLayout.installRoot, 'update-trial.txt');
  const deadline = Date.now() + 5000;
  while (!quitting && !signal.aborted) {
    try { await fs.lstat(trial); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!signal.aborted) return storageMaintenance.runAutoMaintenance({ signal, autoOnly: true });
    }
    if (Date.now() >= deadline) return;
    await delay(100, undefined, { signal });
  }
}
let autoMaintenanceStarted = false, autoMaintenanceAbort;
function interruptAutoMaintenance() {
  autoMaintenanceAbort?.abort();
}
const workbenchLoads = new WeakMap();
let nextWorkbenchLoad = 0;
const updateLaunch = null;
function finishWorkbenchStartup(window, load) {
  if (quitting || window.isDestroyed() || window.webContents.isDestroyed() || window.webContents.id !== primaryWorkbenchWindowId ||
      workbenchLoads.get(window) !== load || !load?.loaded || !load.rendererReady || !load.licenseAcknowledged) return false;
  if (installedLayout && !autoMaintenanceStarted) {
    autoMaintenanceStarted = true;
    const controller = new AbortController();
    autoMaintenanceAbort = controller;
    void reclaimAfterLaunch(controller.signal).catch(error => {
      if (!controller.signal.aborted) logEvent('warning', 'STORAGE_MAINTENANCE_PENDING', { message: error.message });
    }).finally(() => { if (autoMaintenanceAbort === controller) autoMaintenanceAbort = undefined; });
  }
  launchPendingAnchorReset();
  return true;
}
function observeWorkbenchLicense(window, load, license) {
  if (load && workbenchLoads.get(window) === load) {
    load.licenseAcknowledged = license.acknowledged;
    finishWorkbenchStartup(window, load);
  }
  return license;
}
// Let this launch register its owned cleanup before the duplicate host quits.
if (!ownsProfile) queueMicrotask(() => app.quit());
let pendingModelWindows = 0;
let hostWindowsReady = false;
const pendingFileLaunches = [];
let pendingNetInstall;
let pendingAnchorReset = installedLayout?.channel === 'beta' && process.argv.includes('--es-reset-to-anchor');
function launchPendingAnchorReset() {
  pendingAnchorReset = false;
}
function netInstallArgument(argv) {
  const flag = argv.find(arg => arg === '--install-net' || arg.startsWith('--install-net='));
  if (!flag) return null;
  const device = argv.find(arg => arg.startsWith('--net-device='))?.slice('--net-device='.length) || undefined;
  return { action:'install', assetId:flag === '--install-net' ? 'aimnet2' : flag.slice('--install-net='.length), device };
}
async function launchNetInstallIfReady() {
  if (!pendingNetInstall || !primaryWorkbenchWindowId || !hostWindowsReady || quitting) return;
  if (!(await firstRunLicense.read(primaryWorkbenchWindowId)).acknowledged) return;
  const request = pendingNetInstall;
  if (!request) return;
  pendingNetInstall = null;
  const result = await netInstaller.handle(request);
  if (result.phase === 'failed' || result.phase === 'unavailable') throw Error(result.error);
}
function runNetInstallArgument() {
  void launchNetInstallIfReady().catch(error => publishDesktopStatus('net-install-status',{phase:'failed',error:error.message}));
}
function readLaunchRequest(argv, cwd) {
  try { return { paths: launchPaths(argv, cwd || process.cwd?.() || appPath, app.isPackaged) }; }
  catch (error) { return { paths: [], error: error.message }; }
}
app.on('second-instance', (_event, argv, cwd) => {
  if (!ownsProfile || quitting) return;
  if (installedLayout?.channel === 'beta' && argv.includes('--es-reset-to-anchor')) {
    pendingAnchorReset = true;
    launchPendingAnchorReset();
    return;
  }
  const requested = netInstallArgument(argv);
  if (requested) {
    pendingNetInstall = requested;
    runNetInstallArgument();
    return;
  }
  const request = readLaunchRequest(argv, cwd);
  if (argv.includes(MCP_CONNECT_LAUNCH) && !request.paths.length && !request.error) return;
  if (app.isReady() && hostWindowsReady) {
    const window = restoreHiddenWorkspaceOwner() || createModelWindow();
    if (request.paths.length || request.error) enqueueLaunch(window, request);
  } else if (request.paths.length || request.error) {
    if (pendingFileLaunches.length < 32) pendingFileLaunches.push(request);
    else dialog.showErrorBox?.('启动文件导入失败', '启动导入队列已满，请完成启动后重试。');
  }
  else pendingModelWindows++;
});
const workbenchPreferences = createWorkbenchPreferencesStore(app.getPath('userData'));
const modelDisplayPreferences = createModelDisplayPreferencesStore(app.getPath('userData'));
const surfaceDisplayPreferences = createSurfaceDisplayPreferencesStore(app.getPath('userData'));
const modelHoldKeyPreferences = createModelHoldKeyPreferencesStore(app.getPath('userData'));
const computeResources = createComputeResources({profileRoot:app.getPath('userData'),retainedMemoryEstimate:owner=>preparedMemoryEstimates.get(owner) ?? 0});
const firstRunLicense = createFirstRunLicense({
  profileRoot: portableProfile?.paths.license ?? portableProfile?.paths.data ?? app.getPath('userData'),
  licensePath: path.join(programRoot, 'LICENSE.txt'),
  releaseIdentity: appVersion + (appBuildRevision ? '-' + appBuildRevision : ''),
  reuseIdentical: Boolean(installedLayout),
});
const taskCache = createTaskCache({root:path.join(portableProfile?.paths.cache ?? app.getPath('userData'), 'tasks'),report:entry=>console.info('TASK_CACHE',JSON.stringify(entry))});
function nativeRuntimeLocation() {
  return { packaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath, isolatedIO, scratchPath: isolatedRoot };
}
function resolveNativeRuntime() {
  return chemistryRuntime(nativeRuntimeLocation());
}
const windows = new Map();
const retiredRendererOwners = new Set();
const mcpDiscoveryRoot = installedLayout ? installedDiscoveryDirectory(installedLayout.installRoot)
  : updateQaRoot || isolatedIO ? path.join(updateQaRoot || isolatedRoot, 'mcp-discovery')
    : mcpDiscoveryDirectory(process.env);
const mcpHost = createMcpHost({
  installRoot: installedLayout?.installRoot,
  profileRoot: app.getPath('userData'),
  discoveryDir: mcpDiscoveryRoot,
  executable: process.execPath,
  entry: path.join(__dirname, 'mcp', 'stdio.cjs'),
  send(owner, channel, payload) {
    const window = ownerWindow(owner);
    assert(allowedURL(window.webContents.mainFrame.url, development), 'Untrusted ES MCP recipient');
    window.webContents.send(`sciyue:${channel}`, payload);
    return true;
  },
  async confirm(owner, clientName, signal) {
    const window = ownerWindow(owner);
    if (headless) return (await readTestDialogConfig()).mcpConnectionChoice ?? 'deny';
    const answer = await dialog.showMessageBox(window, {
      type: 'question', title: '连接 Lactone Studio', message: '允许本机 Agent 连接这个窗口？',
      detail: `客户端：${clientName}\n连接后可调用本窗口开放的 LS/ES 操作。可在 Agent 面板查看和断开连接。`,
      buttons: ['拒绝', '仅本次', '记住此客户端'], defaultId: 0, cancelId: 0, noLink: true, signal,
    });
    return ['deny', 'once', 'remember'][answer.response];
  },
  show(owner, request) {
    ownerWindow(owner);
    assert(plain(request) && Object.keys(request).every(key => ['foreground', 'documentId'].includes(key)) &&
      (request.foreground === undefined || typeof request.foreground === 'boolean'), 'Invalid ES window display request');
    const presentation = request.documentId === undefined ? undefined : workspaceDocuments.presentationTarget(owner, request.documentId);
    const viewOwner = presentation?.target ?? owner;
    const window = ownerWindow(viewOwner);
    const view = (presentation?.detached ?? detachedWorkspaceWindows.has(viewOwner)) ? 'detached' : 'workbench';
    const { instanceId, windowId } = mcpHost.state(viewOwner);
    const document = presentation && {
      documentId: presentation.documentId,
      ownerWindowId: mcpHost.state(presentation.owner).windowId,
    };
    if (request.foreground && !headless) {
      if (window.isMinimized()) window.restore();
      window.show();
      if (hiddenWorkspaceOwners.delete(viewOwner)) window.webContents.send('sciyue:workspace-document-event', {
        kind: 'owner-view-restored', schema: 'sciyue-workspace-document', version: 1, ownerWindowId: String(viewOwner),
      });
      window.focus();
    }
    return { instanceId, windowId, view, ...document,
      visible: window.isVisible(), focused: window.isFocused(), minimized: window.isMinimized() };
  },
  log: code => logEvent('warning', `MCP_${code}`),
});
const binaryAssets = createBinaryAssetStore({ root: path.join(taskCache.root, 'binary-assets'), ownerAlive: ownerWindow, ready: () => taskCache.prepareOwner?.() ?? taskCache.ready() });
const workbenchFileStates = new Map(); let workbenchMenu = null;
const refreshNativeMenu = () => { if (workbenchMenu) refreshWorkbenchMenu(workbenchMenu, BrowserWindow.getFocusedWindow?.()); };
const runtimeModelDisplay = createRuntimeModelDisplayStore({ scopeFor(owner) {
  const member=workspaceDocuments.read(owner).find(row=>!row.isOwner);
  return member?Number(member.ownerWindowId):owner;
}, send(owner, snapshot) {
  const window = ownerWindow(owner);
  assert(allowedURL(window.webContents.mainFrame.url, development), 'Untrusted runtime display recipient');
  window.webContents.send('sciyue:runtime-model-display', snapshot);
} });
// The first full workbench created by this process owns application-X semantics.
// Detached model shells and later independent workbenches are secondary windows.
let primaryWorkbenchWindowId = null;
const independentWorkbenches = new WeakSet();
const detachedWorkspaceWindows = new Map(), approvedShellCloses = new Set(), pendingShellCloses = new Set(), closeConfirmations = new Map();
const hiddenWorkspaceOwners = new Set();
function restoreHiddenWorkspaceOwner() {
  for (const id of hiddenWorkspaceOwners) {
    const owner = windows.get(id);
    if (!owner || owner.isDestroyed() || owner.webContents.isDestroyed()) { hiddenWorkspaceOwners.delete(id); continue; }
    hiddenWorkspaceOwners.delete(id);
    if (!headless) { if (owner.isMinimized()) owner.restore(); owner.show(); owner.focus(); }
    owner.webContents.send('sciyue:workspace-document-event',{kind:'owner-view-restored',schema:'sciyue-workspace-document',version:1,ownerWindowId:String(id)});
    return owner;
  }
  return false;
}
let quitting = false, forcingExit = false;
const workspaceDocuments = createWorkspaceDocuments({
  send(owner, event) {
    const window = windows.get(owner);
    assert(window && !window.isDestroyed() && !window.webContents.isDestroyed(), 'Workspace member window is unavailable');
    window.webContents.send('sciyue:workspace-document-event', event);
  },
  onOwnerIdle(owner) {
    windows.get(owner)?.webContents.setBackgroundThrottling(true);
    if (hiddenWorkspaceOwners.has(owner)) {
      // Keep the owner discoverable until the delayed close actually succeeds.
      setTimeout(() => {
        if (hiddenWorkspaceOwners.has(owner) && !workspaceDocuments.hasOwnedDocuments(owner)) windows.get(owner)?.close();
      }, 0);
    }
  },
});
const tokens = new Map();
const jobs = new Map();
function terminateOwnedChild(child) {
  if (isWindowsJobChild(child)) {
    if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL');
    return Promise.resolve();
  }
  if (!Number.isSafeInteger(child.pid) || child.pid <= 0 || child.exitCode != null || child.signalCode != null) return Promise.resolve();
  if (process.platform !== 'win32') { child.kill('SIGKILL'); return Promise.resolve(); }
  // The PID comes from a still-owned ChildProcess handle, never renderer input,
  // a process-name search, or another version's host. /T includes its descendants.
  return new Promise(resolve => {
    const killer = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, shell: false, stdio: 'ignore' });
    const timer = setTimeout(() => { killer.kill(); resolve(); }, 4000);
    killer.once('error', () => { clearTimeout(timer); try { child.kill('SIGKILL'); } catch {} resolve(); });
    killer.once('close', () => { clearTimeout(timer); resolve(); });
  });
}
let forcedServicesClosing;
const forcedShutdown = createForcedShutdown({ terminate: forceTerminateNativeChild, exit: code => app.exit(code),
  beforeExit: async () => { await Promise.allSettled([forcedServicesClosing, closeDiagnostics.flush()]); },
  report: (phase, details) => { void closeDiagnostics.record(phase, details); } });
const trackNativeChild = child => forcedShutdown.track(taskCache.track(child));
const nativeProcesses = createNativeProcessTracker({ windowsJobLauncher: installedLayout ? path.join(__dirname,'es-worker-job.exe') : undefined, trackOffThread: trackNativeChild, spawn:(...args)=>trackNativeChild(spawn(...args)), environment: (executable, _args, options) => ({
  ...currentRuntimeEnvironment({ packaged: app.isPackaged, appPath, executable, environment: options?.env ?? process.env }),
  ...(portableProfile?.workerEnv ?? {}),
}) });
const multiwfnScheduler = createMultiwfnScheduler({ concurrent: true });
// Orbital grids may share a native memory reservation. Independent calculations
// use their own per-run budget even when another project is viewing a grid.
const calculationScheduler = createMultiwfnScheduler({ concurrent: true });
const preparedMemoryEstimates=new Map();
const { createCandidatePoolAdmission, candidatePoolCapacity } = require('./candidate-pool-admission.cjs');
async function admitAdvancedScience(owner, request, { signal, resolveResources, resourceHints } = {}) {
  const key = request.runIdentity?`advanced:${request.runIdentity.taskId}:${request.runIdentity.runId}`:`internal:${owner}:${randomUUID()}`;
  const lease = await calculationScheduler.acquire({ owner, key, signal });
  try {
    assert(!signal?.aborted && !maintenanceBusy && !quitting, 'NATIVE_CANCELLED: 等待中的高级计算已取消');
    ownerWindow(owner);
    workspaceDocuments.assertRuntimeOwner(owner, request.stamp.documentId);
    // A queued run has no grant yet. Read the policy only after admission, then
    // recheck ownership/cancellation before publishing its immutable grant.
    const resourceRequest=resourceHints?{...request,...resourceHints}:request;
    const snapshot=await (resolveResources?resolveResources(owner,resourceRequest):computeResources.resolveForRun(owner,resourceRequest));
    assert(!signal?.aborted && !maintenanceBusy && !quitting, 'NATIVE_CANCELLED: 等待中的高级计算已取消');
    ownerWindow(owner);workspaceDocuments.assertRuntimeOwner(owner, request.stamp.documentId);
    return attachComputeResourceGrant(() => lease.release(),lease,snapshot,resourceRequest);
  } catch (error) { lease.release(); throw error; }
}
function localResources(domain,owner,request={}) {
  const cpu=cpuResourceSnapshot(),cores=cpu.physicalCoreCount??cpu.logicalCpuCount;
  if(domain==='structure-generation')return computeResources.resolveForRun(owner,request,{maxThreads:1,reason:'三维结构生成使用单线程'});
  if (['xtb', 'path', 'sampling'].includes(domain)) {
    if (!isNetMethod(request.method)) return computeResources.resolveForRun(owner,request,undefined,request.optimizationPool?'xtb-batch':'xtb-single');
    return computeResources.resolveForRun(owner, request, netResourceCapability(request), 'net-cpu');
  }
  const maxThreads=domain==='aiss'?Math.min(2,cores):cpu.logicalCpuCount;
  return computeResources.resolveForRun(owner,request,{maxThreads,reason:domain==='aiss'?'既有aISS接口上限2线程':'本机可用逻辑处理器'});
}
function assertCandidatePoolCurrent(owner, request) {
  assert(!maintenanceBusy && !quitting, 'NATIVE_CANCELLED: 候选优化已取消');
  ownerWindow(owner); workspaceDocuments.assertRuntimeOwner(owner, request.stamp.documentId);
}
const candidatePoolAdmission = createCandidatePoolAdmission({ scheduler: calculationScheduler,
  maxConcurrent: (_request, resources) => resources.netBatchParallelism ?? cpuResourceSnapshot().logicalCpuCount,
  resolveResources: (owner, request) => computeResources.resolveForRun(owner, request, undefined, 'xtb-batch'),
  assertCurrent: assertCandidatePoolCurrent,
});
const localAdmission=domain=>(owner,request,options={})=>request.optimizationPool
  ? candidatePoolAdmission.admit(owner,request,options)
  : admitAdvancedScience(owner,request,{...options,resolveResources:(owner,value)=>localResources(domain,owner,value)});
const componentFetch = createDesktopComponentFetch(net, () => session.fromPartition('es-verified-net-components', { cache: false }));
const componentIntegrityRoot = path.join(app.getPath('userData'),'component-integrity');
const managedOcr = path.join(app.getPath('userData'),'ocr-components');
const { python: netPython, error: netPythonError } = resolveNetPython({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath });
const ocrRuntime = createOcrRuntime({ distributionRoot: programRoot, managedRoot: managedOcr, integrityRoot: componentIntegrityRoot, safeStorage });
const ocrInstaller = createOcrInstaller({ runtime: ocrRuntime, root: managedOcr, licenseRoot: path.join(programRoot,'licenses','ocr','molvec'),
  fetchImpl: componentFetch, python: netPython, spawn: nativeProcesses.spawnJob,
  isBusy: () => ocr.activeCount() > 0, onChange: status => publishDesktopStatus('ocr-install-change',status) });
const ocr = createOcrHost({runtime:ocrRuntime, canRecognize: () => !ocrInstaller.isMutating(),
  acquireComponent: () => ocrInstaller.acquireRecognition(), spawn:nativeProcesses.spawnJob,terminate:terminateOwnedChild,jobRoot:path.join(taskCache.root,'ocr'),
  async admit(owner,request,{signal}={}) {
    const lease=await calculationScheduler.acquire({owner,key:`ocr:${owner}:${request.requestId}`,signal});
    try {
      ownerWindow(owner);assert(!signal?.aborted&&!maintenanceBusy&&!quitting,'OCR_CANCELLED: 图片识别已取消。');
      const resources=await computeResources.resolveForRun(owner,{}, {maxThreads:4,reason:'本地图片识别最多4线程'});
      ownerWindow(owner);assert(!signal?.aborted&&!maintenanceBusy&&!quitting,'OCR_CANCELLED: 图片识别已取消。');
      return attachComputeResourceGrant(()=>lease.release(),lease,resources,{});
    } catch(error) {lease.release();throw error;}
  },
});
const frontendWorkAdmission=createFrontendWorkAdmission({
  assertCurrent(owner,request){ownerWindow(owner);assert(!quitting&&!maintenanceBusy,'NATIVE_CANCELLED: 后台工作已取消');const stamp=request.stamp;assert(plain(stamp)&&string(stamp.documentId)&&Number.isSafeInteger(stamp.revision)&&stamp.revision>=0&&['graphFingerprint','coordinatesFingerprint','constraintsFingerprint'].every(key=>typeof stamp[key]==='string'),'Invalid worker document stamp');workspaceDocuments.assertRuntimeOwner(owner,stamp.documentId);},
  admit:(owner,request,options)=>admitAdvancedScience(owner,request,options),
});
const empiricalChemistry = createEmpiricalChemistryHost({
  spawn: nativeProcesses.spawnRetainedEmpiricalJob,
  canSpawn: () => !maintenanceBusy && !quitting,
  resolveRuntime: resolveNativeRuntime,
});
const crystalModeling = createCrystalModelingHost({
  spawn: nativeProcesses.spawnRetainedAnalysis,
  canSpawn: () => !maintenanceBusy && !quitting,
  resolveRuntime: resolveNativeRuntime,
});
let maintenanceBusy = false, fileOperations = 0;
const pendingFileOperations = new Set(), pendingFileWrites = new Set(), runtimeChecks = new Map();
function trackFileWrite(work) {
  pendingFileWrites.add(work);
  const settled = () => pendingFileWrites.delete(work);
  void work.then(settled, settled);
  return work;
}
function portableExportPath(name = '') {
  const root = installedLayout?.stateRoot ?? portableProfile?.layout?.distributionRoot ?? portableProfile?.root;
  return root ? path.join(root, 'harness', 'exports', path.basename(name)) : name || undefined;
}
function exportRoots() {
  const applicationRoots = [path.join(appPath, 'desktop'), path.join(appPath, 'dist')];
  if (!app.isPackaged) applicationRoots.push(path.join(appPath, 'skills', 'ester-studio'));
  return { root: portableProfile?.layout?.distributionRoot ?? portableProfile?.root ?? appPath, layout: portableProfile?.layout,
    managedRoots: [app.getPath('userData'), mcpDiscoveryRoot,
      ...(installedLayout ? [portableProfile.paths.data, portableProfile.paths.cache, portableProfile.paths.taskGlobal] : [])]
      .filter(Boolean), applicationRoots };
}
const gxtbBackend = createGxtbBackendStore(app.getPath('userData'),{spawn:nativeProcesses.spawnJob,safeStorage,integrityRoot:componentIntegrityRoot});
async function resolveAseMdContext(request, resources, workspacePath, signal) {
  signal?.throwIfAborted();
  const location = { packaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath };
  const grant = { workspacePath, threads: resources.threads, memoryBudgetBytes: resources.memoryBudgetBytes };
  if (isNetMethod(request.method)) {
    const libxtb = request.solvation?.model === 'delta-alpb' ? resolveMdResidentLibrary(location, request) : undefined;
    const net = await netRuntime.resolve({ ...request, ...grant,
      multiplicity: request.multiplicity ?? request.structure.multiplicity,
      charge: request.charge ?? request.structure.charge,
      parameters: { ...request.parameters, device: request.device } }, signal);
    return { ...grant, backend: 'net', net, ...(libxtb ? { libxtb } : {}) };
  }
  if (request.structure.cell?.pbc.some(Boolean) && ['gfn1', 'gfn2'].includes(request.method)) {
    return { ...grant, backend: 'tblite', tblite: resolveMdTblite(location) };
  }
  return { ...grant, backend: 'libxtb', libxtb: resolveMdResidentLibrary(location) };
}
const dynamics = createDynamicsHost({
  spawn: nativeProcesses.spawnJob,
  resolveAseContext: resolveAseMdContext,
  admit:(owner,request,options)=>localAdmission('xtb')(owner,request,options),
  resolveResources:(owner,request)=>localResources('xtb',owner,request),
  resolveXtbRuntime:request=>xtbRuntime({externalGxtb:gxtbBackend,signal:request.signal,packaged:app.isPackaged,resourcesPath:process.resourcesPath,appPath,method:request.method,operation:request.operation,periodic:request.structure?.cell?.pbc.some(Boolean)===true}),
  jobRoot:path.join(taskCache.root,'dynamics'),
  sendToWindow(owner, event) {
    const window = windows.get(owner);
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('sciyue:dynamics-event', event);
  },
  resolveRuntime() {
    const runtime = resolveNativeRuntime();
    return { ...runtime, args: [...runtime.args, '--dynamics'] };
  },
});
const fileReader = createFileReader();
const launchSources = createLaunchSources();
const launchImports = createLaunchImportQueue({ sources: launchSources, notify(owner) {
  const window = windows.get(owner);
  if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('sciyue:launch-import-available');
} });
function enqueueLaunch(window, request) {
  try {
    const ordinary = [];
    let retiredProject = false;
    for (const selected of request.paths) {
      if (isProjectIndexPath(selected)) {
        projectIPC.enqueue(window, selected);
      } else if (path.extname(selected).toLowerCase() === '.sy') {
        retiredProject = true;
      } else {
        ordinary.push(selected);
      }
    }
    const owner = window.webContents.id;
    if (ordinary.length) launchImports.enqueue(owner, ordinary);
    if (request.error) launchImports.enqueue(owner, [], request.error);
    if (retiredProject) launchImports.enqueue(owner, [], '请选择 .es 项目入口。');
  }
  catch (error) { if (!headless) dialog.showErrorBox?.('启动文件导入失败', error.message); }
}
const syProjectStore=createSyProjectStore({appVersion:appDisplayVersion});
const projectIPC=createSyProjectIPC({store:syProjectStore,dialog,ownerWindow:window=>window,createWindow:()=>createModelWindow(),appVersion:appDisplayVersion,executablePath:process.platform==='win32'&&portableProfile?.layout?.distributionRoot?path.join(portableProfile.layout.distributionRoot,path.basename(process.execPath).toLowerCase()==='ester-studio-host.exe'?'Ester-Studio.exe':'SY-Studio.exe'):process.execPath});
const mcpFiles = createMcpFiles({
  assertRequest: mcpHost.assertRequest, launchSources, projectIPC,
  // Keep the managed public database requests outside the workbench's local-resource session.
  fetchStructureSource: (url, options) => session.fromPartition('mcp-public-structure-sources', { cache: false }).fetch(url, options),
  bundleRoot: () => installedLayout?.stateRoot ?? portableProfile?.layout?.distributionRoot ?? portableProfile?.root,
  copyTaskFile: (owner, payload, options) => taskSystem.request(owner, { requestId: randomUUID(), command: 'file.save-copy', input: payload }, options),
  takeBinaryAsset: (owner, id) => binaryAssets.takeOwned(owner, id),
  saveAnalysisCube: saveOwnedSurfaceCube,
  readCubeImportDomain: async (owner, file, token, signal) => surfaceSources.readFileDomain(owner, file, (await launchSources.describe(owner, token, { signal })).revision),
  createWindow: () => createModelWindow(undefined, undefined, { inactive: true }),
  publicTarget(owner) {
    const { instanceId, windowId } = mcpHost.state(owner);
    return { instanceId, windowId };
  },
  requestClose(window, requestId) {
    const owner = window.webContents.id, projectId = projectIPC.projectIdOf(owner);
    mcpHost.afterReply(owner, requestId, () => {
      if (window.isDestroyed() || retiredRendererOwners.has(owner) || projectIPC.projectIdOf(owner) !== projectId ||
          pendingShellCloses.has(owner) || requestedMcpCloses.has(owner)) return;
      requestedMcpCloses.add(owner);
      try { window.close(); }
      finally { void windowClosePolicy.settle().finally(() => requestedMcpCloses.delete(owner)); }
    });
  },
  assertDestination: destination => assertUnmanagedDestination(destination, exportRoots()),
});
const requestedMcpCloses = new Set();
const projectCompanionSources=createProjectCompanionSources({root:path.join(portableProfile?.paths.temp??app.getPath('temp'),'project-companions'),openLaunchSources:(owner,paths,options)=>launchSources.open(owner,paths,options),closeLaunchSource:(owner,token)=>launchSources.close(owner,token)});
const xtbElectronicSources = createXtbElectronicArtifacts({ root: path.join(app.getPath('userData'), 'xtb-electronic-sources') });
const xtb = createXtbHost({
  spawn: nativeProcesses.spawnJob,
  admit: localAdmission('xtb'),
  resolveResources:(owner,request)=>localResources('xtb',owner,request),
  jobRoot: path.join(taskCache.root, 'xtb'),
  retainElectronicArtifacts: (owner, value) => xtbElectronicSources.retain(owner, value),
  prepareElectronicArtifacts: createGxtbElectronicArtifactPreparation({spawn:nativeProcesses.spawnJob,
    resolveRuntime(){const runtime=resolveNativeRuntime();return {...runtime,args:[...runtime.args,'--orbitals']};}}),
  resolveRuntime: request => xtbRuntime({externalGxtb:gxtbBackend, signal:request.signal, packaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath, method:request.method, operation:request.calculation, periodic:request.structure?.cell?.pbc.some(Boolean)===true }),
  resolvePeriodicRuntime() { const runtime = resolveNativeRuntime(); return { ...runtime, args: [...runtime.args, '--xtb-periodic'] }; },
  sendToWindow(owner, event) {
    if(event.event==='error')logEvent('error',/^[A-Z0-9_-]{1,80}$/.test(event.error?.code??'')?event.error.code:'XTB_TASK_FAILED');
    const window = windows.get(owner);
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('sciyue:xtb-event', event);
  },
});
const advancedPath = createAdvancedPathHost({
  spawn: nativeProcesses.spawnJob, admit: localAdmission('path'), fs,
  resolveResources:(owner,request)=>localResources('path',owner,request),
  jobRoot: path.join(taskCache.root, 'advanced-path'),
  resolveXtbRuntime: () => xtbRuntime({externalGxtb:gxtbBackend, packaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath }),
  resolveRuntime() { const runtime = resolveNativeRuntime(); return { ...runtime, args: [...runtime.args, '--advanced-path'] }; },
  sendToWindow(owner, event) { const window = windows.get(owner); if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('sciyue:advanced-path-event', event); },
});
const netDefaultRoot = resolveNetDefaultRoot({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath });
const { managedNet, netWeightRoot, installerStorage, runtimeStorage } = resolveSharedNetDevEnvironment({
  isPackaged: app.isPackaged,
  env: process.env,
  managedNet: path.join(portableProfile?.paths.data ?? app.getPath('userData'), 'net-runtime'),
  netWeightRoot: portableProfile?.paths.netWeights ?? path.join(app.getPath('userData'), 'net-models'),
});
function publishDesktopStatus(channel, snapshot) {
  for (const window of windows.values()) {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('sciyue:' + channel, snapshot);
  }
}

const netInstaller = createNetInstaller({
  ...installerStorage,
  ...(installedLayout && {
    acquireStorageMutation: () => tryAcquireStorageMutation(installedLayout.sharedDataRoot),
    acquireStorageReclaim: () => tryAcquireStorageReclaim(installedLayout.sharedDataRoot),
    recordInstalledStorage: (plan, info) => recordNetStoragePlan(installedLayout.sharedDataRoot, plan, info),
  }),
  fetch: componentFetch, mirrorPolicyPath: path.join(app.getPath('userData'), 'net-mirrors.json'),
  root: managedNet, cacheRoot: netWeightRoot, python: netPython, spawn: nativeProcesses.spawn, safeStorage,
  onChange: snapshot => publishDesktopStatus('net-install-status', snapshot),
});
const netRuntime = createNetRuntime({
  ...runtimeStorage,
  ...(installedLayout && {
    sharedDataRoot: installedLayout.sharedDataRoot,
    acquireStorageMutation: () => tryAcquireStorageMutation(installedLayout.sharedDataRoot),
  }),
  managedRoot: managedNet, importManagedWeight:netInstaller.importWeight,
  root: netDefaultRoot,
  chemistryRoot: app.isPackaged ? path.join(process.resourcesPath, 'chemistry') : path.join(appPath, 'desktop', 'chemistry'),
  python: netPython,
  pythonError: netPythonError,
  cacheRoot: netWeightRoot,
  spawn: nativeProcesses.spawnRetainedJob,
  report: (code, detail) => logEvent('warning', code, detail),
});
const pesLocation = { packaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath };
const pesXtbRuntime = (request, signal) => {
  const input = { ...pesLocation, signal, method: request.method,
    operation: request.operation === 'opt' ? 'gradient' : 'singlepoint',
    periodic: request.structure?.cell?.pbc.some(Boolean) ?? false };
  return input.packaged && input.method !== 'gxtb'
    ? resolvePesXtbRuntimeAsync(input) : xtbRuntime({ ...input, externalGxtb: gxtbBackend });
};
const pes = createPesHost({
  pagedTerminalFrames: true,
  registerBinaryAsset: (owner,file,options) => binaryAssets.registerOwned(owner,file,options),
  adoptBinaryAsset: (owner,file) => binaryAssets.adoptVerifiedFile(owner,file),
  releaseBinaryAsset: (owner,id) => binaryAssets.release(owner,id),
  spawn:nativeProcesses.spawnJob,spawnResident:nativeProcesses.spawnRetainedJob,fs,jobRoot:path.join(taskCache.root,'pes'),
  resultRoot:path.join(app.getPath('userData'),'pes-path-records'),
  admit:(owner,request,options)=>localAdmission('path')(owner,{...request,stamp:{documentId:request.sourceDocumentId}},options),
  admitCandidate:(owner,request,options)=>candidatePoolAdmission.admit(owner,request,options),
  resolveResources:async(owner,request)=>{await readCpuResources();return localResources('path',owner,request);},
  resolveRuntime:request=>resolvePesRuntimeAsync({...pesLocation,request}),
  resolveNetRuntime:(request,signal)=>netRuntime.resolve(request,signal),
  prepareNetRuntime:(request,signal)=>netRuntime.prepare(request,signal),
  isNetMethod,
  report: (code, detail) => logEvent('warning', code, detail),
  // The ES driver owns geometry steps. The native xTB route supplies physical
  // derivatives, so fixed-cell OPT uses the official tblite-capable evaluator.
  resolveXtbRuntime:pesXtbRuntime,
  sendToWindow(owner,event){const window=windows.get(owner);if(window&&!window.isDestroyed()&&!window.webContents.isDestroyed())window.webContents.send('sciyue:pes-event',event);},
});
const fingertip = createFingertipHost({
  spawn: nativeProcesses.spawnJob, spawnPrepared: nativeProcesses.spawnRetainedJob, terminate: terminateOwnedChild, fs,
  jobRoot: path.join(taskCache.root, 'fingertip'),
  async admit(owner, request, options) {
    await readCpuResources();
    return localAdmission('path')(owner, { ...request, stamp: { documentId: request.sourceDocumentId } }, options);
  },
  resolveRuntime: request => resolvePesRuntimeAsync({ ...pesLocation, request, fingertip: true }),
  resolveXtbRuntime: pesXtbRuntime,
  resolveNetRuntime: (request, signal) => netRuntime.resolve(request, signal),
  prepareNetRuntime: (request, signal) => netRuntime.prepare(request, signal),
  sendToWindow(owner, value) { ownerWindow(owner).webContents.send('sciyue:fingertip-event', value); },
  report: (code, detail) => logEvent('warning', code, detail),
});
const conformerSampling = createConformerSamplingHost({
  spawn: nativeProcesses.spawnJob, admit: localAdmission('sampling'), fs,
  resolveAseContext: resolveAseMdContext,
  resolveResources:(owner,request)=>localResources('sampling',owner,request),
  jobRoot: path.join(taskCache.root, 'sampling'),
  resultRoot: path.join(app.getPath('userData'), 'conformer-results', 'sampling'),
  resolveXtbRuntime: request => xtbRuntime({externalGxtb:gxtbBackend, signal:request.signal, packaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath, method:request.method, operation:request.operation, periodic:false }),
  resolveRuntime() { const runtime = resolveNativeRuntime(); return { ...runtime, args: [...runtime.args, '--conformer-sampling'] }; },
  sendToWindow(owner, event) { const window = windows.get(owner); if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('sciyue:conformer-sampling-event', event); },
});
const conformerBatch = createConformerOptimizationBatch({
  root: path.join(app.getPath('userData'), 'conformer-results', 'optimization'),
  assertCurrent(owner) { ownerWindow(owner); assert(!maintenanceBusy && !quitting, 'NATIVE_CANCELLED: 构象后台任务已取消'); },
  async resolveResources(owner, request, firstStructure) {
    const options = request.method.options ?? {};
    if (request.method.backend !== 'net') return computeResources.resolveForRun(owner, options, undefined, 'xtb-batch');
    const resources = await computeResources.resolveForRun(owner, options, netResourceCapability(options), 'net-cpu');
    return netCandidateResources(resources, options, firstStructure, request.total);
  },
  resolveCapacity(_owner, { resources }) {
    return candidatePoolCapacity(resources, { workerLimit: resources.netBatchParallelism ?? cpuResourceSnapshot().logicalCpuCount, availableBytes: resources.memoryBudgetBytes });
  },
  onRunStart(owner, { identity, resources, method }) {
    const releaseAdmission = candidatePoolAdmission.hold(owner, identity, resources);
    if (method.backend === 'xtb' && method.optimizer?.algorithm === 'native-rf') return releaseAdmission;
    try {
      const releaseWorkers = pes.holdCandidateWorkers(owner, identity);
      return async () => { try { await releaseWorkers(); } finally { releaseAdmission(); } };
    } catch (error) { releaseAdmission(); throw error; }
  },
  sendToOwner(owner,event) { const window=windows.get(owner); if(window&&!window.isDestroyed()&&!window.webContents.isDestroyed())window.webContents.send('sciyue:conformer-batch-progress',event); },
  captureRuntime:(_owner,request,options)=>request.method?.backend==='xtb'&&request.method.options.method==='gxtb'?xtbRuntime({externalGxtb:gxtbBackend,signal:options.signal,packaged:app.isPackaged,resourcesPath:process.resourcesPath,appPath,method:'gxtb',periodic:false}):undefined,
  launchCandidate: createConformerBatchAdapter({pes,xtb,
    assertCurrent(owner,source) { ownerWindow(owner); assert(!maintenanceBusy&&!quitting,'NATIVE_CANCELLED: 构象后台任务已取消'); workspaceDocuments.assertRuntimeOwner(owner,source.stamp.documentId); },
  }),
});
let conformerBatchDisposal;
const aiss = createAissHost({
  spawn: nativeProcesses.spawnJob, admit: localAdmission('aiss'),
  resolveResources:(owner,request)=>{const cpu=cpuResourceSnapshot();return computeResources.resolveForRun(owner,request,{maxThreads:Math.min(2,cpu.physicalCoreCount??cpu.logicalCpuCount),reason:'既有aISS接口上限2线程'});},
  jobRoot: path.join(taskCache.root, 'aiss'),
  resolveRuntime: () => xtbRuntime({externalGxtb:gxtbBackend, packaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath }),
  sendToWindow(owner, event) { const window = windows.get(owner); if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('sciyue:aiss-event', event); },
});
const advancedOutputs = createAdvancedOutputStore({
  takeBinaryAsset: (owner,id) => binaryAssets.takeOwned(owner,id),
  ownerAlive: owner => { ownerWindow(owner); return true; },
  assertDestination: destination => assertUnmanagedDestination(destination, exportRoots()),
  async chooseDestination(owner, request) {
    const window = ownerWindow(owner);
    if (isolatedIO) { const config = await readTestDialogConfig(); return config.savePath ? testPath(config.savePath, false) : null; }
    if (request.mode === 'existing-directory') {
      const choice = await dialog.showOpenDialog(window, { title: `选择输出目录 · ${request.files.length} 个文件`, properties: ['openDirectory'], buttonLabel: '输出到此目录' });
      ownerWindow(owner); return choice.canceled ? null : choice.filePaths?.[0] ?? null;
    }
    const choice = await dialog.showSaveDialog(window, { title: `新建输出目录 · ${request.files.length} 个文件`, defaultPath: request.directoryName, buttonLabel: '选择新目录名称' });
    ownerWindow(owner); return choice.canceled ? null : choice.filePath ?? null;
  },
});
const managedResults = createManagedResultTransfers();
const binaryExports = createBinaryExportStore({
  ownerAlive: owner => ownerWindow(owner),
  assertDestination: destination => assertUnmanagedDestination(destination, exportRoots()),
  async chooseDestination(owner,request) {
    const window=ownerWindow(owner);
    if(isolatedIO){const config=await readTestDialogConfig();return config.savePath?{path:await testPath(config.savePath,false),overwriteConfirmed:config.confirmOverwrite===true}:null;}
    const choice=await dialog.showSaveDialog(window,{title:'导出文件',defaultPath:portableExportPath(request.name),filters:[{name:request.extension.toUpperCase(),extensions:[request.extension]}],properties:['showOverwriteConfirmation']});
    return choice.canceled||!choice.filePath?null:{path:choice.filePath,overwriteConfirmed:true};
  },
});
const personalFragments = createPersonalFragmentStore({ root: app.getPath('userData') });
const orbitalBackend = createOrbitalBackendStore(app.getPath('userData'), {bundledRoot:app.isPackaged ? path.join(process.resourcesPath,'multiwfn') : undefined});
const orbitals = createOrbitalHost({
  adoptResultFile: adoptAnalysisBinaryFile,
  releaseResultFile: (owner,id)=>binaryAssets.release(owner,id),
  snapshotSource: (owner,token,options) => launchSources.snapshotSource(owner,token,options),
  scheduler: multiwfnScheduler,
  resolveResources:(owner,request)=>computeResources.resolveForRun(owner,request,undefined,'multiwfn'),
  spawn: nativeProcesses.spawnRetainedAnalysis,
  jobRoot: path.join(taskCache.root, 'o'),
  resolveBackend: () => orbitalBackend.info(),
  resolveRuntime() {
    const runtime = resolveNativeRuntime();
    return { ...runtime, args: [...runtime.args, '--orbitals'] };
  },
  sendToWindow(owner, event) { ownerWindow(owner).webContents.send('sciyue:orbital-event', event); },
  sendProgress(owner, snapshot) { ownerWindow(owner).webContents.send('sciyue:multiwfn-progress', snapshot); },
});
const surfaceSources = createSurfaceSourceFiles({ snapshotSource:(owner,token,options)=>launchSources.snapshotSource(owner,token,options), root: path.join(app.getPath('userData'), 'surface-sources') });
// Reuse the trusted snapshot implementation with a separate session namespace.
// A renderer-supplied interaction id cannot release another surface's source.
const interactionSources = createSurfaceSourceFiles({ snapshotSource:(owner,token,options)=>launchSources.snapshotSource(owner,token,options), root: path.join(app.getPath('userData'), 'interaction-sources') });
const excitationSources = createSurfaceSourceFiles({ snapshotSource:(owner,token,options)=>launchSources.snapshotSource(owner,token,options), root: path.join(app.getPath('userData'), 'excitation-sources') });
const reactivitySources = createSurfaceSourceFiles({ snapshotSource:(owner,token,options)=>launchSources.snapshotSource(owner,token,options), root: path.join(app.getPath('userData'), 'reactivity-sources') });
const surfaceCloseTasks = new Set();
const multiwfnOpenings = new Map();
const xtbSourceCloseTasks = new Set();
function sendAnalysisEvent(owner, channel, value) {
  const window = windows.get(owner);
  if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(channel, value);
}
async function adoptAnalysisBinaryFile(owner, file, options) {
  return { binaryAsset:await binaryAssets.adoptVerifiedFile(owner,file),encoding:options.kind };
}
function lazyMultiwfnAnalysis({ label, reservation, directory, flag, create, ports }) {
  let service;
  return {
    label,
    reservation,
    current: () => service,
    get() {
      service ??= create({
        scheduler: multiwfnScheduler,
        spawn(...args) { return nativeProcesses.spawnRetainedAnalysis(...args); },
        jobRoot: path.join(taskCache.root, directory),
        resolveBackend: () => orbitalBackend.info(),
        captureResources: owner => computeResources.resolveForRun(owner,{},undefined,'multiwfn'),
        resolveResources: (owner, _overrides, captured, backend) => orbitals.resources(owner, undefined, captured, backend),
        adoptResultFile: adoptAnalysisBinaryFile,
        releaseResultFile: (owner, id) => binaryAssets.release(owner, id),
        resolveRuntime() {
          const runtime = resolveNativeRuntime();
          return { ...runtime, args: [...runtime.args, flag] };
        },
        sendProgress: (owner, snapshot) => sendAnalysisEvent(owner, 'sciyue:multiwfn-progress', snapshot),
        ...ports,
      });
      return service;
    },
  };
}
const surfaceHost = lazyMultiwfnAnalysis({
  label: 'SURFACE', reservation: 'surface', directory: 's', flag: '--surface',
  create: ports => require('./surface-analysis.cjs').createSurfaceAnalysisHost(ports),
  ports: {
    resolveRuntime: () => surfaceRuntime(
      nativeRuntimeLocation(),
      appMetadata.sciyueBundledSurfaceSource === true,
    ),
    resolveResources: (owner, overrides, captured, backend) => orbitals.resources(owner, overrides, captured, backend),
    sendToWindow: (owner, event) => sendAnalysisEvent(owner, 'sciyue:surface-event', event),
    snapshotGridAttachment: (owner, token, options) => launchSources.snapshotSource(owner, token, options),
    async adoptGridCube(owner, { name, file }, signal) {
      let asset;
      try {
        try {
          asset = await binaryAssets.adoptVerifiedFile(owner, file);
        } catch (error) {
          if (error.code !== 'EXDEV') throw error;
          asset = await binaryAssets.begin(owner, file.bytesLength);
          for await (const chunk of fileChunks(file)) {
            signal.throwIfAborted();
            await binaryAssets.append(owner, asset.id, chunk);
          }
          const saved = await binaryAssets.seal(owner, asset.id);
          assert(saved.size === file.bytesLength && saved.sha256 === file.sha256, 'Native Cube changed during cross-volume transfer');
          await file.cleanup();
        }
        signal.throwIfAborted();
        const lease = await binaryAssets.takeOwned(owner, asset.id);
        return await surfaceSources.registerAsset(owner, { name, sourceRevision: file.sha256 }, lease);
      } catch (error) {
        if (asset) await binaryAssets.release(owner, asset.id).catch(() => {});
        throw error;
      }
    },
    releaseGridCube: (owner, token) => surfaceSources.release(owner, token),
  },
});
const interactionHost = lazyMultiwfnAnalysis({
  label: 'INTERACTION', reservation: 'interactions', directory: 'i', flag: '--interactions',
  create: ports => require('./interaction-analysis.cjs').createInteractionAnalysisHost(ports),
});
const electronicHost = lazyMultiwfnAnalysis({
  label: 'ELECTRONIC', reservation: 'electronic', directory: 'e', flag: '--electronic-analysis',
  create: ports => require('./electronic-analysis.cjs').createElectronicAnalysisHost(ports),
  ports: {
    snapshotSource: (owner, token, options) => launchSources.snapshotSource(owner, token, options),
    resolveCompanions: (owner, token, request) => launchSources.snapshotCompanions(owner, token, request),
    verifyCompanionSource: (owner, token, request) => launchSources.verifyCompanionSource(owner, token, request),
  },
});
const surfaces = surfaceHost.get, interactions = interactionHost.get, electronicAnalyses = electronicHost.get;
const multiwfnAnalysisHosts = [surfaceHost, interactionHost, electronicHost];
multiwfnScheduler.addReservationProvider('orbital', context => orbitals.reservedMemoryBytes?.(context) ?? 0);
for (const host of multiwfnAnalysisHosts) multiwfnScheduler.addReservationProvider(host.reservation, context => host.current()?.reservedMemoryBytes?.(context) ?? 0);
const hasUnretainedNativeProcesses = () => nativeProcesses.count() > orbitals.workerCount() + empiricalChemistry.workerCount() + netRuntime.workerCount() + pes.workerCount() + fingertip.workerCount() +
  multiwfnAnalysisHosts.reduce((count, host) => count + (host.current()?.workerCount() ?? 0), 0) + crystalModeling.workerCount();
const hasActiveAnalysis = () => orbitals.activeCount() > 0 || multiwfnAnalysisHosts.some(host => (host.current()?.activeCount() ?? 0) > 0);
const portableLog = portableProfile && ownsProfile ? createPortableLog({ profile: portableProfile }) : null;
const closeDiagnostics = createCloseDiagnostics({ directory: portableProfile?.paths.logs ?? app.getPath('userData'), identity: portableProfile?.identities.logs });
const logEvent = (level, code) => { void portableLog?.append({ level, code }).catch(() => {}); };
const hostBusy = () => hasUnretainedNativeProcesses() || crystalModeling.activeCount() > 0 || orbitals.sessionCount() > 0 || hasActiveAnalysis() || surfaceCloseTasks.size > 0 || xtbSourceCloseTasks.size > 0 || jobs.size > 0 || dynamics.workerCount() > 0 || xtb.activeCount() > 0 || conformerBatch.activeCount() > 0 || advancedPath.activeCount() > 0 || pes.activeCount() > 0 || fingertip.activeCount() > 0 || conformerSampling.activeCount() > 0 || ocr.activeCount() > 0 || aiss.activeCount() > 0 || fileOperations > 0 || fileReader.activeCount() > 0;
function ownerWindow(owner) { const window = windows.get(owner); assert(window && !retiredRendererOwners.has(owner) && !window.isDestroyed() && !window.webContents.isDestroyed(), 'Owned window closed'); return window; }
function resolveMcpTargetWindow(requestedWindowId) {
  if (Number.isInteger(requestedWindowId)) {
    const requested = windows.get(requestedWindowId);
    if (requested && !retiredRendererOwners.has(requestedWindowId) && !requested.isDestroyed() && !requested.webContents.isDestroyed()) return requested;
  }
  if (primaryWorkbenchWindowId !== null) {
    const primary = windows.get(primaryWorkbenchWindowId);
    if (primary && !retiredRendererOwners.has(primaryWorkbenchWindowId) && !primary.isDestroyed() && !primary.webContents.isDestroyed()) return primary;
  }
  for (const [id, win] of windows.entries()) {
    if (!retiredRendererOwners.has(id) && !detachedWorkspaceWindows.has(id) && !win.isDestroyed() && !win.webContents.isDestroyed()) return win;
  }
  for (const [id, win] of windows.entries()) {
    if (!retiredRendererOwners.has(id) && !win.isDestroyed() && !win.webContents.isDestroyed()) return win;
  }
  return null;
}
const mcpSessionFilePath = process.env.ESTER_MCP_SESSION_FILE
  ? path.resolve(process.env.ESTER_MCP_SESSION_FILE)
  : path.join(app.getPath('userData'), 'mcp-session.json');
const mcpPreferences = createMcpPreferencesStore(path.dirname(mcpSessionFilePath));
const initialMcpPreferences = mcpPreferences.read();
const mcpLiveHost = createMcpLiveHost({
  sessionFilePath: mcpSessionFilePath,
  serverVersion: appVersion,
  initialToken: initialMcpPreferences.token,
  preferredPort: initialMcpPreferences.port,
  getTargetWindow: resolveMcpTargetWindow,
  focusTargetWindow: targetWindow => {
    if (!targetWindow || targetWindow.isDestroyed()) return;
    hiddenWorkspaceOwners.delete(targetWindow.webContents.id);
    if (!headless) {
      if (targetWindow.isMinimized()) targetWindow.restore();
      targetWindow.show();
      targetWindow.focus();
    }
  },
  openLaunchSource: async (ownerId, filePath) => {
    const descriptors = await launchSources.open(ownerId, [filePath]);
    return descriptors?.[0] ?? null;
  },
  closeLaunchSource: (ownerId, token) => launchSources.close(ownerId, token),
  getHostStatus: () => ({
    windowCount: windows.size,
    primaryWorkbenchWindowId,
    detachedWindowCount: detachedWorkspaceWindows.size,
  }),
  dynamicTools: {
    listTools: () => {
      const target = resolveMcpTargetWindow();
      if (!target || target.isDestroyed()) return [];
      return mcpHost.listTools(target.webContents.id);
    },
    callTool: (name, args, { signal } = {}) => {
      const target = resolveMcpTargetWindow();
      if (!target || target.isDestroyed()) {
        throw Object.assign(new Error('No active Lactone Studio workbench window is available'), { code: 'MCP_NO_TARGET_WINDOW' });
      }
      return mcpHost.callExternal(target.webContents.id, { clientName: 'Lactone Studio MCP Server' }, name, args, { signal });
    },
    subscribe: listener => mcpHost.onCatalogChanged(listener),
  },
});
let mcpToggleQueue = Promise.resolve();
function mcpConnectionInfo() {
  const session = mcpLiveHost.getSessionInfo();
  const pref = mcpPreferences.read();
  const port = session?.port ?? mcpLiveHost.getPort() ?? pref.port ?? null;
  const host = session?.host ?? (port ? '127.0.0.1' : null);
  const token = mcpLiveHost.getToken();
  const launch = buildMcpLaunchSpec({ packaged: app.isPackaged, execPath: process.execPath, appPath, sessionFilePath: mcpLiveHost.sessionFilePath, platform: process.platform });
  const configs = buildMcpClientConfigs(launch, { platform: process.platform });
  const httpConfigs = port && token
    ? buildMcpHttpClientConfigs({ host: host || '127.0.0.1', port, token, platform: process.platform })
    : null;
  return {
    enabled: pref.enabled,
    running: mcpLiveHost.isRunning(),
    host,
    port,
    pid: process.pid,
    startedAt: session?.startedAt ?? null,
    version: appVersion,
    sessionFilePath: mcpLiveHost.sessionFilePath,
    packaged: app.isPackaged,
    platform: process.platform,
    token,
    httpUrl: httpConfigs?.httpUrl ?? null,
    sseUrl: httpConfigs?.sseUrl ?? null,
    httpUrlWithToken: httpConfigs?.httpUrlWithToken ?? null,
    sseUrlWithToken: httpConfigs?.sseUrlWithToken ?? null,
    launch,
    configs: { serverName: configs.serverName, mcpServersJson: configs.mcpServersJson, claudeCodeCommand: configs.claudeCodeCommand, codexToml: configs.codexToml },
    httpConfigs: httpConfigs ? { serverName: httpConfigs.serverName, mcpServersJson: httpConfigs.mcpServersJson, claudeCodeCommand: httpConfigs.claudeCodeCommand, codexToml: httpConfigs.codexToml } : null,
  };
}
function setMcpConnectionEnabled(enabled) {
  assert(typeof enabled === 'boolean', 'MCP enabled flag must be a boolean');
  const run = async () => {
    if (enabled) {
      const session = await mcpLiveHost.start();
      await mcpPreferences.write({ enabled: true, port: session.port, token: session.token });
    } else {
      await mcpLiveHost.stop({ rotateToken: false });
      await mcpPreferences.write({ enabled: false, port: mcpLiveHost.getPort(), token: mcpLiveHost.getToken() });
    }
    return mcpConnectionInfo();
  };
  const next = mcpToggleQueue.then(run, run);
  mcpToggleQueue = next.catch(() => {});
  return next;
}
function rotateMcpConnectionToken() {
  const run = async () => {
    const newToken = await mcpLiveHost.rotateToken();
    await mcpPreferences.write({ token: newToken, port: mcpLiveHost.getPort() });
    return mcpConnectionInfo();
  };
  const next = mcpToggleQueue.then(run, run);
  mcpToggleQueue = next.catch(() => {});
  return next;
}
async function testMcpConnection() {
  if (!mcpLiveHost.isRunning()) return { ok: false, reason: 'MCP 服务未启用', info: mcpConnectionInfo() };
  try {
    const result = await createMcpLiveClient({ sessionFilePath: mcpLiveHost.sessionFilePath, timeoutMs: 8000 }).dispatch('ping', {});
    return { ok: result?.desktopConnected === true, workbenchOnline: result?.frontend?.workbenchOnline === true, ...(result?.desktopConnected === true ? {} : { reason: result?.reason ?? '无法连接 MCP 服务' }), info: mcpConnectionInfo() };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error), info: mcpConnectionInfo() };
  }
}
const analysisWindows = createAnalysisWindowHost({
  testWindowMode, icon: path.join(appPath, 'dist', 'brand-icon.png'),
  sendToOwner(owner, event) { ownerWindow(owner).webContents.send('sciyue:analysis-window-event', event); },
});
async function portableSaveSelection(owner, kind) {
  const window = ownerWindow(owner);
  if (isolatedIO) { const config = await readTestDialogConfig(); if (!config.savePath) return null; return { path: await testPath(config.savePath, false), overwriteConfirmed: config.confirmOverwrite === true }; }
  const title = kind === 'diagnostics' ? '导出脱敏诊断' : '导出偏好';
  const result = await dialog.showSaveDialog(window, { title, defaultPath: path.join(portableProfile.root, kind === 'diagnostics' ? 'Ester-Studio-diagnostics.json' : 'Ester-Studio-preferences.json'), filters: [{ name: 'JSON', extensions: ['json'] }], properties: ['showOverwriteConfirmation'] });
  ownerWindow(owner); return result.canceled || !result.filePath ? null : { path: result.filePath, overwriteConfirmed: true };
}
async function portableImportSelection(owner) {
  const window = ownerWindow(owner);
  if (isolatedIO) { const config = await readTestDialogConfig(); const value = config.openFiles?.[0]; return value ? { path: await testPath(value, true) } : null; }
  const choice = await dialog.showMessageBox(window, { type: 'question', title: '导入偏好', message: '选择偏好来源', detail: '只读取你明确选择的偏好文件或旧版本配置目录；原文件不会移动或删除。', buttons: ['偏好 JSON 文件', '旧版本配置目录', '取消'], cancelId: 2, defaultId: 0 });
  ownerWindow(owner); if (choice.response === 2) return null;
  const result = await dialog.showOpenDialog(window, { title: '选择偏好来源', properties: [choice.response === 1 ? 'openDirectory' : 'openFile'], ...(choice.response === 1 ? {} : { filters: [{ name: 'Ester Studio 偏好', extensions: ['json'] }] }) });
  ownerWindow(owner); return result.canceled || result.filePaths.length !== 1 ? null : { path: result.filePaths[0] };
}
async function bundleBackendInfo() {
  return packagedBackendInfo({ packaged: app.isPackaged, resourcesPath: process.resourcesPath,
    provenanceRoot: portableProfile && (portableProfile.layout?.provenanceRoot ?? path.join(portableProfile.root, 'provenance')) });
}
const portableServices = portableProfile ? createPortableServices({
  profile: portableProfile, workbenchStore: workbenchPreferences, displayStore: modelDisplayPreferences,
  dialog: { selectImport: portableImportSelection, selectExport: owner => portableSaveSelection(owner, 'preferences'), selectDiagnosticsExport: owner => portableSaveSelection(owner, 'diagnostics') },
  openPath: location => { assert(typeof shell?.openPath === 'function', 'Directory opening unavailable'); return shell.openPath(location); },
  clearCache: () => session.defaultSession.clearCache(), isBusy: hostBusy, backendInfo: bundleBackendInfo,
  runtimeCheck: async owner => {
    ownerWindow(owner); assert(!quitting, 'Application closing');
    const runtime = resolveNativeRuntime(), controller = new AbortController();
    runtimeChecks.set(owner, controller);
    try { return await checkNativeRuntime({ runtime, spawn: nativeProcesses.spawn, signal: controller.signal }); }
    finally { if (runtimeChecks.get(owner) === controller) runtimeChecks.delete(owner); }
  },
}) : null;
const expireFileStreams = setInterval(() => void fileReader.expire().catch(() => {}), 30_000);
expireFileStreams.unref();
let isolatedClipboard = null, isolatedClipboardText = '';
let modelClipboardVersion = 0;
const modelClipboard = createModelClipboard({ clipboard, ClipboardItem });
async function writePlainClipboardText(text) {
  if (isolatedIO) {
    isolatedClipboardText = text;
  } else {
    await clipboard.writeText(text);
  }
}
const imageClipboard = createImageClipboard({
  async writePng(bytes, expected) {
    const image = nativeImage.createFromBuffer(bytes);
    assert(!image.isEmpty(), 'CLIPBOARD_IMAGE: PNG 无法解码。');
    const size = image.getSize();
    assert(size.width === expected.width && size.height === expected.height, 'CLIPBOARD_IMAGE: PNG 解码尺寸不符。');
    if (!isolatedIO) {
      const item = new ClipboardItem({ 'image/png': new Blob([bytes], { type: 'image/png' }) });
      await clipboard.write([item]);
    }
  },
  onSuperseded(owner, token) {
    try { sendAnalysisEvent(owner, 'sciyue:image-clipboard-copy-superseded', token); }
    catch { /* A closing previous owner cannot invalidate the new copy. */ }
  },
});
function taskGlobalDirectory(){
  if (installedLayout) return portableProfile.paths.taskGlobal;
  if(!isolatedIO)return path.join(app.getPath('appData'),'EsterStudio','task-system');
  const selected=path.resolve(process.env.SCIYUE_TEST_TASK_GLOBAL_DIR||path.join(isolatedRoot,'task-system-global'));
  assert(within(appPath,selected)&&selected!==appPath,'Isolated task global directory must stay in this project');
  let parent=selected;while(!fsSync.existsSync(parent))parent=path.dirname(parent);
  assert(within(fsSync.realpathSync(appPath),fsSync.realpathSync(parent)),'Isolated task global directory cannot escape via a link');
  return selected;
}
const taskSystem=createTaskSystemComposition({
  globalDirectory:taskGlobalDirectory(),
  openPath: location => { assert(typeof shell?.openPath === 'function', 'Directory opening unavailable'); return shell.openPath(location); },
  snapshotRoot:path.join(portableProfile?.paths.temp??app.getPath('userData'),'external-task-snapshots'),safeStorage,launchSources,assertOwner:ownerWindow,
  async chooseDirectory({purpose,ownerId,path:initialPath}){
    if(isolatedIO){const config=await readTestDialogConfig(),selected=config.taskDirectories?.[purpose]??config.taskDirectory;return selected?testPath(selected,true):null;}
    const titles={associate:'选择固定任务库',migrate:'选择迁入目录','source-save':'选择本次来源归档父目录','task-marker':'选择结果任务目录','working-root':'选择默认工作根','scratch-root':'选择Scratch目录'};
    const result=await dialog.showOpenDialog(ownerWindow(Number(ownerId)),{title:titles[purpose]??'选择任务库恢复目录',...(typeof initialPath==='string'&&initialPath?{defaultPath:initialPath}:{}),properties:['openDirectory','createDirectory']});return result.canceled?null:result.filePaths[0]??null;
  },
  async chooseOpenFile({purpose,ownerId,path:initialPath}){
    assert(purpose==='executable'||purpose==='private-key','Unsupported environment file chooser purpose');
    if(isolatedIO){const config=await readTestDialogConfig(),selected=config.taskFiles?.[purpose]??config.openFiles?.[0];return selected?testPath(selected,true):null;}
    const result=await dialog.showOpenDialog(ownerWindow(Number(ownerId)),{title:purpose==='private-key'?'选择本机私钥文件':'选择本机软件可执行文件',...(typeof initialPath==='string'&&initialPath?{defaultPath:initialPath}:{}),properties:['openFile']});return result.canceled?null:result.filePaths[0]??null;
  },
  async chooseDependencyFiles({ownerId}){
    if(isolatedIO){const config=await readTestDialogConfig();return Promise.all((config.taskDependencies??config.openFiles??[]).map(value=>testPath(value,true)));}
    const result=await dialog.showOpenDialog(ownerWindow(Number(ownerId)),{title:'选择本次输入依赖',properties:['openFile','multiSelections']});return result.canceled?[]:result.filePaths;
  },
  async chooseSaveFile({purpose,ownerId}){
    if(isolatedIO){const config=await readTestDialogConfig();return config.savePath?testPath(config.savePath,false):null;}
    const result=await dialog.showSaveDialog(ownerWindow(Number(ownerId)),{title:purpose==='environment'?'导出无秘密环境配置':'另存文件副本',...(purpose==='environment'?{defaultPath:'environment.json',filters:[{name:'环境配置',extensions:['json']}]}:{})});
    if(result.canceled||!result.filePath)return null;
    assert(purpose==='environment'||purpose==='artifact-copy','Unsupported task export purpose');
    if(purpose==='environment')assertExportDestination(result.filePath,exportRoots());
    else assertUnmanagedDestination(result.filePath,exportRoots());
    return result.filePath;
  },
  async chooseImportFile({ownerId}){
    if(isolatedIO){const config=await readTestDialogConfig();return config.openFiles?.[0]?testPath(config.openFiles[0],true):null;}
    const result=await dialog.showOpenDialog(ownerWindow(Number(ownerId)),{title:'导入环境配置',properties:['openFile'],filters:[{name:'环境配置',extensions:['json']}]});return result.canceled?null:result.filePaths[0]??null;
  },
  writeClipboard:writePlainClipboardText,
  async confirmImpact(scope){
    if(isolatedIO)return(await readTestDialogConfig()).confirmTaskImpact===true;
    const labels={'empty-recycle':'永久清空任务回收区',migrate:'迁移任务库','recover-library':'恢复任务库'},label=labels[scope.purpose]??'执行任务库操作';
    const detail=scope.source?`来源：${typeof scope.source==='string'?scope.source:scope.source.root}\n目标：${scope.target}\n原任务库保留。`:`将永久删除回收区内 ${scope.impact?.count??0} 个文件，共 ${((scope.impact?.logicalBytes??0)/1024**2).toFixed(2)} MiB。\n独立项目快照与原计算目录保留。`;
    const result=await dialog.showMessageBox(ownerWindow(Number(scope.ownerId)),{type:'question',title:label,message:label+'？',detail,buttons:['取消','继续'],defaultId:0,cancelId:0,noLink:true});return result.response===1;
  },
  onError:value=>logEvent('warning','EXTERNAL_TASK_'+(value.code??'ERROR')),
});
async function prepareExternalTaskExit(window, {updating=false}={}){
  const summary=taskSystem.exitSummary();if(!summary.requiresChoice)return true;
  let choice;
  if(updating)choice='continue';
  else if(isolatedIO)choice=(await readTestDialogConfig()).externalTaskExitChoice??'cancel';
  else{
    const options={type:'question',title:'外部计算任务',message:'退出后如何处理外部任务？',detail:`运行或待核实任务：${summary.runs.length}\n已登记操作：${summary.operations.length}\n继续计算将保留外部进程与持久记录；文件操作先安全收尾。`,buttons:['取消退出','继续计算并退出','停止任务后退出'],defaultId:0,cancelId:0,noLink:true};
    const answer=window&&!window.isDestroyed()?await dialog.showMessageBox(window,options):await dialog.showMessageBox(options);choice=['cancel','continue','stop'][answer.response]??'cancel';
  }
  if(choice==='cancel')return false;
  const current=taskSystem.exitSummary();if(current.runs.some(row=>!summary.runs.some(prior=>prior.runId===row.runId)))throw Error('确认期间出现新的外部任务，请重新确认退出。');
  const result=await taskSystem.prepareExit(choice);if(!result.ready)throw Error(result.reason??'外部任务尚未确认安全结束，已保留窗口。');return true;
}
const entryURL = development ? 'http://127.0.0.1:4181/' : 'app://studio/index.html';

function senderWindow(event) {
  const window = windows.get(event.sender.id);
  assert(window && !retiredRendererOwners.has(event.sender.id) && !window.isDestroyed() && event.senderFrame === event.sender.mainFrame && allowedURL(event.senderFrame.url, development), 'Untrusted desktop IPC sender');
  return window;
}
const shutdownQueryChannels = new Set(['net-install', 'ocr-install-read', 'cancel-ocr-install', 'v221-migration',
  'cancel-v221-migration', 'portable-update', 'storage-maintenance', 'task-system-cancel', 'application-close-progress', 'application-close-respond']);
function availableDuringShutdown(channel, request) {
  if (!shutdownQueryChannels.has(channel)) return false;
  if (channel === 'net-install') return request?.action === 'status' || request?.action === 'cancel';
  if (channel === 'v221-migration') return request === 'state' || request === 'progress';
  if (channel === 'portable-update') return request?.action === 'status' || request?.action === 'cancel';
  if (channel === 'storage-maintenance') return request === 'progress' || request === 'cancel';
  return true;
}
const activeHostOperations = new Set();
function hostOperation(channel, request) {
  if (channel === 'net-install')
    return ['install', 'repair', 'import', 'import-offline-bundle', 'clear-temp'].includes(request?.action);
  if (channel === 'v221-migration') return request === 'execute';
  if (channel === 'storage-maintenance') return request === 'reclaim';
  if (channel === 'portable-update') return ['download', 'chooseZip', 'choosePatch'].includes(request?.action);
  return channel.startsWith('export-') || ['write-chosen-file', 'commit-binary-export', 'ocr-install', 'ocr-install-remove', 'ocr-choose-component'].includes(channel);
}
const fileChannels = new Set(['export-citations', 'sy-project', 'describe-excitation-project-companions', 'read-excitation-project-companion', 'release-excitation-project-companions', 'begin-project-companion-bundle', 'append-project-companion-bundle', 'commit-project-companion-bundle', 'abort-project-companion-bundle', 'close-project-companion-bundle', 'open-files', 'claim-launch-import', 'read-launch-source', 'register-selected-output-source', 'pick-reference-file', 'read-file-chunk', 'choose-save-path', 'write-chosen-file', 'choose-gxtb-backend', 'set-gxtb-backend-path', 'detect-gxtb-backend', 'choose-orbital-backend', 'choose-multiwfn-work-directory', 'reset-multiwfn-work-directory', 'import-personal-fragments', 'export-personal-fragments', 'open-surface-session', 'import-surface-cube', 'register-surface-cube', 'read-registered-surface-cube', 'release-surface-cube', 'export-surface-cube', 'export-registered-surface-cube', 'open-interaction-session', 'export-interaction-cube', 'open-excitation-session', 'open-reactivity-session', 'export-excitation-cube', 'choose-advanced-output', 'write-advanced-output', 'abandon-advanced-output', 'open-hirshfeld-session', 'export-hirshfeld-cube', 'open-xtb-orbital-session']);
// Native-backed actions join this write fence at publication, after their
// producer has handed off the data. Ordinary shutdown also joins file reads
// and producer work through pendingFileOperations.
const fileWriteChannels = new Set([
  'export-citations', 'write-chosen-file', 'write-advanced-output', 'mcp-save-public-skill',
  'import-personal-fragments', 'export-personal-fragments',
  'begin-project-companion-bundle', 'append-project-companion-bundle', 'commit-project-companion-bundle',
  'begin-binary-export', 'append-binary-export', 'commit-binary-export',
  'append-binary-asset', 'seal-binary-asset',
  'choose-gxtb-backend', 'set-gxtb-backend-path', 'choose-orbital-backend',
  'choose-multiwfn-work-directory', 'reset-multiwfn-work-directory',
]);
const projectWriteActions = new Set(['create', 'begin', 'chunk', 'assets', 'commit', 'abort', 'gc', 'close']);
const portableWriteActions = new Set(['preferences-export', 'import-apply', 'diagnostics-export']);
const mcpWriteActions = new Set(['write-text', 'write', 'write-export', 'write-analysis', 'task-file-copy', 'structure-source']);
function handle(channel, listener) {
  ipcMain.handle(`sciyue:${channel}`, (event, ...args) => {
    const window = senderWindow(event);
    assert(!quitting || availableDuringShutdown(channel, args[0]), 'APPLICATION_CLOSING: 正在安全退出，等待任务和文件收尾。');
    const invoke = () => Promise.resolve(listener(window, ...args))
      .then(value => managedResultChannels.has(channel) ? (ownerWindow(window.webContents.id), managedResults.pack(window.webContents.id, value)) : value);
    const run = () => {
      if (!hostOperation(channel, args[0])) return invoke();
      const token = {};
      activeHostOperations.add(token);
      return Promise.resolve().then(invoke).finally(() => activeHostOperations.delete(token));
    };
    if (!fileChannels.has(channel) || availableDuringShutdown(channel, args[0])) return run();
    if (channel === 'claim-launch-import') launchImports.markReady(window.webContents.id);
    assert(!maintenanceBusy, 'PORTABLE_BUSY: 维护操作尚未结束，请稍后重试'); fileOperations++;
    const pending = Promise.resolve().then(run).catch(error => {
      if (['ENOSPC', 'EDQUOT', 'EACCES', 'EPERM', 'EROFS', 'ENOENT', 'ENODEV', 'EIO', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV'].includes(error?.code)) {
        const storage = classifyStorageError(error); logEvent('warning', storage.code); throw new Error(storage.code + ': ' + storage.message);
      }
      throw error;
    }).finally(() => {
      fileOperations--;
      pendingFileOperations.delete(pending);
      refreshNativeCloseItems();
    });
    pendingFileOperations.add(pending);
    if (fileWriteChannels.has(channel) ||
        channel === 'sy-project' && projectWriteActions.has(args[0]?.action) ||
        channel === 'mcp-file' && mcpWriteActions.has(args[0]?.action)) trackFileWrite(pending);
    return pending;
  });
}
const managedResultChannels = new Set(['read-xtb-electronic-artifacts','analyze-wavefunction','read-orbital-field','analyze-surface','generate-surface','surface-restore-fields','surface-distribution','generate-interaction','interaction-contributions','restore-interaction-fields','run-excitation','restore-excitation-fields','analyze-reactivity','analyze-hirshfeld','restore-hirshfeld-fields','read-registered-surface-cube','import-surface-cube','open-orbital-session','open-xtb-orbital-session']);
managedResultChannels.add('task-system-request');
fileChannels.add('mcp-file');
handle('mcp-file', async (window, spec) => {
  try { return await mcpFiles.invoke(window, spec); }
  catch (error) { return { mcpFileError: mcpErrorRecord(error) }; }
});
fileChannels.add('mcp-save-public-skill');
handle('mcp-save-public-skill', async window => {
  const owner = window.webContents.id;
  const archiveName = 'ester-studio-skill.zip';
  let selected, overwriteConfirmed;
  if (isolatedIO) {
    const config = await readTestDialogConfig();
    selected = config.savePath ? await testPath(config.savePath, false) : undefined;
    overwriteConfirmed = config.confirmOverwrite === true;
  } else {
    const choice = await dialog.showSaveDialog(window, { title: '另存 Ester Studio Skill', defaultPath: archiveName,
      filters: [{ name: 'ZIP', extensions: ['zip'] }], properties: ['showOverwriteConfirmation'] });
    if (!choice.canceled) selected = choice.filePath;
    overwriteConfirmed = true;
  }
  ownerWindow(owner);
  if (!selected) return { cancelled: true };
  assert(path.extname(selected).toLowerCase() === '.zip', '请选择 ZIP 文件作为保存位置。');
  const destination = assertUnmanagedDestination(selected, exportRoots());
  const parent = await directoryIdentity(path.dirname(destination), fs);
  const previous = await currentFile(destination, fs, Number.MAX_SAFE_INTEGER);
  assert(!previous || overwriteConfirmed, '覆盖同名 ZIP 需要确认。');
  let bytes;
  if (app.isPackaged && programRoot) {
    try {
      const bundled = await readChecked(path.join(programRoot, 'harness', 'skills', archiveName), Number.MAX_SAFE_INTEGER, fs);
      bytes = bundled.bytes;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  if (!bytes) {
    bytes = await buildSkillZipBuffer(assistantSkillRoot({ packaged: app.isPackaged, appPath, resourcesPath: process.resourcesPath }));
  }
  ownerWindow(owner);
  assertUnmanagedDestination(destination, exportRoots());
  await atomicWrite(destination, bytes, previous, parent, fs, Number.MAX_SAFE_INTEGER);
  return { cancelled: false, path: destination };
});
handle('mcp-publish', (window, catalog) => mcpHost.publish(window.webContents.id, catalog));
handle('mcp-reply', (window, reply) => mcpHost.reply(window.webContents.id, reply));
handle('mcp-state', window => mcpHost.state(window.webContents.id));
handle('mcp-disconnect', (window, sessionId) => mcpHost.disconnect(window.webContents.id, sessionId));
handle('mcp-forget', (window, clientId) => mcpHost.forget(window.webContents.id, clientId));
handle('mcp-show', (window, request) => mcpHost.show(window.webContents.id, request));
handle('mcp-connection-config', window => mcpHost.connectionConfig(window.webContents.id));
const mcpAgentPanel = registerMcpAgentPanel({
  handle, safeStorage, userDataPath: app.getPath('userData'),
  skillLocation: { packaged: app.isPackaged, appPath, resourcesPath: process.resourcesPath },
  trackTerminalWorker: child => forcedShutdown.track(child),
  getWindowContext(window) {
    const owner = window.webContents.id;
    return {
      get connectionConfig() { return mcpHost.connectionConfig(owner); },
      get projectIndexPath() { return projectIPC.indexPathOf(owner); },
      getState: () => mcpHost.state(owner),
      listTools: () => mcpHost.listTools(owner),
      callTool: (name, args, options) => mcpHost.callLocal(owner, name, args, options),
    };
  },
});
handle('task-system-request', (window, request) => {
  const work = taskSystem.request(window.webContents.id, request);
  return request?.command === 'file.save-copy' ? trackFileWrite(work) : work;
});
handle('task-system-cancel',(window,requestId)=>taskSystem.cancel(window.webContents.id,requestId));
handle('mcp-frontend-reply',(window,response)=>mcpLiveHost.handleFrontendReply(window.webContents.id,response));
handle('mcp-connection-info',()=>mcpConnectionInfo());
handle('mcp-connection-set-enabled',(_window,enabled)=>setMcpConnectionEnabled(enabled));
handle('mcp-connection-rotate-token',()=>rotateMcpConnectionToken());
handle('mcp-connection-test',()=>testMcpConnection());
handle('two-d-pointer-settings',()=>readTwoDPointerSettings());
for(const channel of ['begin-binary-export','append-binary-export','commit-binary-export','abort-binary-export','describe-launch-source'])fileChannels.add(channel);
for (const channel of ['begin-binary-asset','append-binary-asset','seal-binary-asset','read-binary-asset','release-binary-asset']) fileChannels.add(channel);
handle('begin-binary-asset', (window, bytes) => binaryAssets.begin(window.webContents.id, bytes));
handle('append-binary-asset', (window, id, bytes) => binaryAssets.append(window.webContents.id, id, bytes));
handle('seal-binary-asset', (window, id) => binaryAssets.seal(window.webContents.id, id));
handle('read-binary-asset', (window, id, offset, length) => binaryAssets.read(window.webContents.id, id, offset, length));
handle('release-binary-asset', (window, id) => binaryAssets.release(window.webContents.id, id));
handle('managed-result-transfer',(window,request)=>{assert(plain(request)&&['read','release'].includes(request.action),'Invalid managed result action');return request.action==='read'?managedResults.read(window.webContents.id,request.token,request.start):managedResults.release(window.webContents.id,request.token);});
handle('acquire-worker-resources',(window,request)=>frontendWorkAdmission.acquire(window.webContents.id,request));
handle('cancel-worker-resources',async(window,id)=>{await frontendWorkAdmission.cancel(window.webContents.id,id);});
handle('release-worker-resources',async(window,id)=>{await frontendWorkAdmission.release(window.webContents.id,id);});
handle('report-prepared-trajectory-memory',(window,bytes)=>{assert(Number.isSafeInteger(bytes)&&bytes>=0,'Invalid retained trajectory estimate');preparedMemoryEstimates.set(window.webContents.id,bytes);});
handle('begin-binary-export',(window,request)=>binaryExports.begin(window.webContents.id,request));
handle('append-binary-export',(window,token,bytes)=>binaryExports.append(window.webContents.id,token,bytes));
handle('commit-binary-export',(window,token)=>binaryExports.commit(window.webContents.id,token));
handle('abort-binary-export',(window,token)=>binaryExports.abort(window.webContents.id,token));
handle('sy-project',(window,request)=>projectIPC.invoke(window,request));
function workbenchActionTarget(window) {
  const member = workspaceDocuments.read(window.webContents.id).find(row => !row.isOwner);
  const target = member ? ownerWindow(Number(member.ownerWindowId)) : window;
  if (hiddenWorkspaceOwners.delete(target.webContents.id)) { target.show(); target.webContents.send('sciyue:workspace-document-event', { kind: 'owner-view-restored', schema: 'sciyue-workspace-document', version: 1, ownerWindowId: String(target.webContents.id) }); }
  return { target, member };
}
function requestProjectAction(window, action) {
  assert(['save', 'save-as', 'open'].includes(action), 'Invalid project action');
  workbenchActionTarget(window).target.webContents.send('sciyue:project-action', action); return { accepted: true };
}
function canWorkbenchFileAction(window, action) {
  const state = workbenchFileStates.get(window?.webContents.id);
  return !quitting && state?.[{ import: 'canImport', 'export-structure': 'canExportStructure', 'export-image': 'canExportImage' }[action]] === true;
}
function requestWorkbenchFileAction(window, action) {
  if (!canWorkbenchFileAction(window, action)) return false;
  const member = workspaceDocuments.read(window.webContents.id).find(row => !row.isOwner);
  const { target, request } = workbenchFileActionRoute(window, action, member, ownerWindow);
  if (target !== window && hiddenWorkspaceOwners.delete(target.webContents.id)) { target.show(); target.webContents.send('sciyue:workspace-document-event', { kind: 'owner-view-restored', schema: 'sciyue-workspace-document', version: 1, ownerWindowId: String(target.webContents.id) }); }
  target.webContents.send(FILE_ACTION_CHANNEL, request); return true;
}
function requestCitations(window){
  const {target,member}=workbenchActionTarget(window);ownerWindow(target.webContents.id);
  if(target!==window){
    target.show();target.focus();
  }
  target.webContents.send('sciyue:citations-open',member?{documentId:member.documentId}:{});return true;
}
const exportCitations=createCitationExport({fs,assertOwner:ownerWindow,roots:exportRoots,select:async(window,format)=>{
  if(isolatedIO){const config=await readTestDialogConfig();return {cancelled:!config.savePath,path:config.savePath?await testPath(config.savePath,false):undefined,overwriteConfirmed:config.confirmOverwrite===true};}
  const result=await dialog.showSaveDialog(window,{title:'导出文献',defaultPath:portableExportPath(`Ester-Studio-citations.${format}`),filters:[{name:format==='bib'?'BibTeX':format.toUpperCase(),extensions:[format]}],properties:['showOverwriteConfirmation']});
  return {cancelled:result.canceled,path:result.filePath,overwriteConfirmed:true};
}});
handle('export-citations',exportCitations);
handle('request-project-action', requestProjectAction);
handle('update-workbench-file-state', (window, state) => {
  assert(plain(state) && Object.keys(state).every(key => ['canImport', 'canExportStructure', 'canExportImage', 'closeRevision'].includes(key)) &&
    (state.closeRevision === undefined || Number.isSafeInteger(state.closeRevision) && state.closeRevision >= 0) && ['canImport', 'canExportStructure', 'canExportImage'].every(key => typeof state[key] === 'boolean'), 'Invalid workbench file capabilities');
  const previous = workbenchFileStates.get(window.webContents.id);
  if (state.closeRevision !== undefined && previous?.closeRevision !== undefined && state.closeRevision < previous.closeRevision)
    return { accepted: false };
  workbenchFileStates.set(window.webContents.id, { ...state, closeRevision: state.closeRevision ?? previous?.closeRevision });
  if (!previous || ['canImport', 'canExportStructure', 'canExportImage'].some(key => previous[key] !== state[key])) refreshNativeMenu();
  return { accepted: true };
});
handle('read-project-window-placements',window=>{const owner=String(window.webContents.id),detached={};for(const [id,child]of windows)if(id!==window.webContents.id&&!child.isDestroyed())for(const row of workspaceDocuments.read(id))if(!row.isOwner&&row.ownerWindowId===owner)detached[row.documentId]=child.getBounds();return{main:{...window.getBounds(),maximized:window.isMaximized()},detached};});
handle('restore-project-window-placement',(window,bounds)=>{assert(plain(bounds)&&['x','y','width','height'].every(key=>Number.isFinite(bounds[key])),'Invalid project window placement');const area=screen.getDisplayMatching(bounds).workArea,width=Math.min(Math.max(640,Math.round(bounds.width)),area.width),height=Math.min(Math.max(480,Math.round(bounds.height)),area.height);window.setBounds({x:Math.max(area.x,Math.min(Math.round(bounds.x),area.x+area.width-width)),y:Math.max(area.y,Math.min(Math.round(bounds.y),area.y+area.height-height)),width,height});if(bounds.maximized)window.maximize();return{restored:true};});
handle('describe-excitation-project-companions',(window,id)=>electronicAnalyses().describeProjectCompanions(window.webContents.id,id));
handle('read-excitation-project-companion',(window,id,role,start,end)=>electronicAnalyses().readProjectCompanion(window.webContents.id,id,role,start,end));
handle('release-excitation-project-companions',(window,id)=>electronicAnalyses().releaseProjectCompanions(window.webContents.id,id));
handle('begin-project-companion-bundle',(window,request)=>projectCompanionSources.begin(window.webContents.id,request));
handle('append-project-companion-bundle',(window,id,role,start,bytes)=>projectCompanionSources.append(window.webContents.id,id,role,start,bytes));
handle('commit-project-companion-bundle',(window,id)=>projectCompanionSources.commit(window.webContents.id,id));
handle('abort-project-companion-bundle',(window,id)=>projectCompanionSources.abort(window.webContents.id,id));
handle('close-project-companion-bundle',(window,id)=>projectCompanionSources.close(window.webContents.id,id));
function cancelWindowJobs(webContentsId) {
  mcpHost.disposeOwner(webContentsId);
  void Promise.resolve(mcpAgentPanel.closeOwner(webContentsId)).catch(() => logEvent('warning', 'MCP_AGENT_OWNER_CLOSE_FAILED'));
  imageClipboard.cancel(webContentsId);
  // Forced exit preserves incomplete transactions and source directories.
  if (forcingExit) return;
  mcpLiveHost.disposeOwner(webContentsId);
  void taskSystem.releaseOwner(webContentsId).catch(error=>logEvent('warning','EXTERNAL_TASK_OWNER_CLOSE_FAILED',error.message));
  managedResults.disposeOwner(webContentsId);
  preparedMemoryEstimates.delete(webContentsId);
  void frontendWorkAdmission.disposeOwner(webContentsId).catch(error=>logEvent('warning','WORKER_RESOURCE_CLOSE_FAILED',error.message));
  const track = (promise, code) => {
    pendingFileOperations.add(promise);
    void promise.then(() => {}, error => logEvent('warning', code, error.message)).finally(() => pendingFileOperations.delete(promise));
    return promise;
  };
  track(binaryExports.disposeOwner(webContentsId), 'EXPORT_CLOSE_FAILED');
  track(binaryAssets.closeOwner(webContentsId), 'BINARY_ASSET_CLOSE_FAILED');
  const projectClosing = track(projectIPC.disposeOwner(webContentsId).then(receipt => {
    for (const failure of receipt?.failures ?? []) logEvent('warning','PROJECT_CLOSE_FAILED',failure.code);
    return receipt;
  }), 'PROJECT_CLOSE_FAILED');
  runtimeModelDisplay.disposeOwner(webContentsId);
  const openings = [...multiwfnOpenings.values()].filter(value => value.owner === webContentsId);
  for (const opening of openings) opening.controller.abort(new Error('MULTIWFN_OPEN_CANCELLED: 模型窗口已关闭'));
  multiwfnScheduler.cancelOwner(webContentsId);
  calculationScheduler.cancelOwner(webContentsId);
  runtimeChecks.get(webContentsId)?.abort();
  // During application shutdown, already accepted publications must finish
  // even if their renderer disappears. Global disposal follows actual settle.
  if (!quitting || quitFinalized) {
    portableServices?.disposeOwner(webContentsId);
    personalFragments.disposeOwner(webContentsId);
    workbenchPreferences.disposeOwner(webContentsId);
    modelDisplayPreferences.disposeOwner(webContentsId);
    surfaceDisplayPreferences.disposeOwner(webContentsId);
    modelHoldKeyPreferences.disposeOwner(webContentsId);
    computeResources.disposeOwner(webContentsId);
    firstRunLicense.disposeOwner(webContentsId);
  }
  windowClosePolicy.disposeWindow(webContentsId);
  track(fileReader.disposeOwner(webContentsId), 'FILE_READER_CLOSE_FAILED');
  track(projectCompanionSources.closeOwner(webContentsId).then(()=>launchImports.disposeOwner(webContentsId)), 'PROJECT_COMPANION_CLOSE_FAILED');
  dynamics.closeOwner(webContentsId);
  empiricalChemistry.closeOwner(webContentsId);
  crystalModeling.cancelOwner(webContentsId);
  const batchOwnerClosing=conformerBatch.closeOwner(webContentsId);
  xtb.closeOwner(webContentsId);
  advancedPath.closeOwner(webContentsId);
  pes.closeOwner(webContentsId);
  track(netRuntime.closePrewarmOwner(webContentsId), 'NET_PREWARM_CLOSE_FAILED');
  track(fingertip.closeOwner(webContentsId), 'FINGERTIP_OWNER_CLOSE_FAILED');
  conformerSampling.closeOwner(webContentsId);
  ocr.closeOwner(webContentsId);
  aiss.closeOwner(webContentsId); advancedOutputs.closeOwner(webContentsId);
  const xtbSourcesClosing = Promise.all([batchOwnerClosing,xtb.settle(webContentsId)]).then(() => xtbElectronicSources.closeOwner(webContentsId));
  xtbSourceCloseTasks.add(xtbSourcesClosing);
  xtbSourcesClosing.catch(() => logEvent('warning', 'XTB_SOURCE_CLOSE_FAILED')).finally(() => xtbSourceCloseTasks.delete(xtbSourcesClosing));
  orbitals.closeOwner(webContentsId);
  const surfaceClosing = Promise.resolve()
    .then(() => Promise.all(multiwfnAnalysisHosts.map(host => host.current()?.closeOwner(webContentsId))))
    .then(() => Promise.allSettled(openings.map(opening => opening.task)))
    .then(() => Promise.all([surfaceSources.closeOwner(webContentsId), interactionSources.closeOwner(webContentsId), excitationSources.closeOwner(webContentsId), reactivitySources.closeOwner(webContentsId)]));
  surfaceCloseTasks.add(surfaceClosing); surfaceClosing.catch(() => logEvent('warning', 'SURFACE_SOURCE_CLOSE_FAILED')).finally(() => surfaceCloseTasks.delete(surfaceClosing));
  for (const job of jobs.values()) if (job.owner === webContentsId) job.abort('CHEMISTRY_CANCELLED: 模型窗口已关闭');
  for (const [token, value] of tokens) if (value.owner === webContentsId) tokens.delete(token);
  return { projectClosing, batchOwnerClosing };
}
function runningForExit() {
  return hasUnretainedNativeProcesses() || crystalModeling.activeCount() > 0 || hasActiveAnalysis() ||
    jobs.size > 0 || dynamics.activeCount() > 0 || xtb.activeCount() > 0 || conformerBatch.activeCount() > 0 ||
    advancedPath.activeCount() > 0 || pes.activeCount() > 0 || fingertip.activeCount() > 0 || conformerSampling.activeCount() > 0 ||
    ocr.activeCount() > 0 || aiss.activeCount() > 0;
}
function hostRunningTasks() {
  return [
    [v221Migration.isMutating?.(), '导入数据和计算环境'],
    [netInstaller.installing(), '安装 NET 组件'],
    [ocrInstaller.isOperating?.() || ocrInstaller.isMutating(), '安装或整理结构识别组件'],
    [maintenanceBusy || storageMaintenance.isManualOperating?.(), '手动空间整理'],
    [fileOperations > 0, '保存或导出文件'],
    [fileReader.busyCount() > 0, '正在读取文件'],
  ].filter(([busy]) => busy).map(([, label]) => label);
}
const storageMaintenance = createStorageMaintenance({
  onProgress: progress => publishDesktopStatus('storage-maintenance-progress', progress),
  inspectOcrTemporary: () => ocrInstaller.temporaryStorage(),
  reclaimOcrTemporary: ids => ocrInstaller.reclaimTemporaryStorage(ids),
  inspectMigrationTemporary: () => v221Migration.temporaryStorage(),
  reclaimMigrationTemporary: ids => v221Migration.reclaimTemporaryStorage(ids),
  installRoot: installedLayout?.installRoot, runningSlotRoot: installedLayout?.slotRoot,
  sharedDataRoot: installedLayout?.sharedDataRoot, channel: installedLayout?.channel,
  mcpBridgePath: installedLayout ? stableBridgePath(installedLayout.installRoot) : undefined,
  isMcpBridgeHealthy: installedLayout && createInstalledMcpBridgeHealth({installRoot:installedLayout.installRoot,channel:installedLayout.channel}),
});
const v221Migration = createV221MigrationHost({
  profile: portableProfile, legacyTaskRoot, boot: migrationBoot, tryAcquireStorageMutation, ocrInstaller, safeStorage,
  onNetMigrated: () => netInstaller.prepareMigratedBytecode?.({ invalidate: true }),
  onProgress(progress, owner) {
    if (progress.origin === 'installer') publishDesktopStatus('v221-migration-progress', progress);
    else if (windows.has(owner) && !retiredRendererOwners.has(owner))
      sendAnalysisEvent(owner, 'sciyue:v221-migration-progress', progress);
  },
  async chooseDirectory(owner, defaultPath) {
    const w = ownerWindow(owner);
    const result = await dialog.showOpenDialog(w, {title:'选择已有 Ester Studio 目录', properties:['openDirectory'], defaultPath});
    ownerWindow(owner);
    return result.canceled ? null : result.filePaths?.[0] ?? null;
  },
});
const chosenMigrationRoots = new WeakMap();
const closeItems = {
  cleanup: ['等待已经启动的保存和文件操作'],
  'renderer-workers': ['释放工作窗及渲染资源'],
  'source-cleanup': ['释放结果与轨迹来源'],
  'task-cache-cleanup': ['整理本次临时计算文件'],
  'final-log': ['写入日志并完成退出'],
};
function nativeCloseItems() {
  return [...hostRunningTasks(), ...(nativeProcesses.count() > 0 ? ['等待受管计算进程退出'] : []),
    ...(pendingFileOperations.size > 0 ? ['等待在途文件操作完成'] : [])];
}
function refreshNativeCloseItems() {
  if (!quitting || forcingExit || applicationClose.phase !== 'native-and-storage') return;
  try { applicationClose.publish('native-and-storage', nativeCloseItems()); }
  catch { /* An observation error cannot turn safe shutdown into a failed commit. */ }
}
const applicationClose = createApplicationCloseProgress({
  available(owner) {
    const window = windows.get(owner);
    return Boolean(window && !window.isDestroyed() && !window.webContents.isDestroyed() &&
      !retiredRendererOwners.has(owner) && workbenchLoads.get(window)?.rendererReady &&
      !windowClosePolicy.isRendererUnavailable?.(owner));
  },
  deliver(owner, channel, snapshot) { windows.get(owner)?.webContents.send(channel, snapshot); },
});
const windowClosePolicy = createWindowClosePolicy({
  prepareApplicationExit:prepareExternalTaskExit,
  onExitIntent: interruptAutoMaintenance,
  focusWaitingWindow(window) {
    if (headless || window.isDestroyed()) return;
    if (window.isMinimized?.()) window.restore?.();
    window.show();
    window.focus();
  },
  cancelApplicationExit:()=>taskSystem.resumeAfterCancelledExit(),
  windows, readDocuments: owner => workspaceDocuments.readCloseState(owner), hasOwnedDocuments: owner => workspaceDocuments.hasOwnedDocuments(owner),
  shouldPrepareOwner: owner => !retiredRendererOwners.has(owner) && (independentWorkbenches.has(windows.get(owner)) || workspaceDocuments.hasOwnedDocuments(owner)),
  // A separate full workspace/project is independent even when the first
  // window closes. Shared views of the same owner keep application-X semantics.
  isApplicationWindow: owner => owner === primaryWorkbenchWindowId && ![...windows].some(([other, window]) =>
    other !== owner && !window.isDestroyed() && (independentWorkbenches.has(window) || workspaceDocuments.hasOwnedDocuments(other))),
  hasRunningTasks: runningForExit, hostRunningTasks,
  activeHostOperations: () => [...activeHostOperations],
  readCloseRevision: owner => [workbenchLoads.get(windows.get(owner))?.id, workbenchFileStates.get(owner)?.closeRevision],
  sealPreparation: true,
  isRetainedOwner: owner => hiddenWorkspaceOwners.has(owner),
  canDestroyWindows: () => quitFinalized,
  isQuitting: () => quitting, quit: () => app.quit(),
  retainOwner(window) {
    const id = window.webContents.id;
    hiddenWorkspaceOwners.add(id); window.hide();
    window.webContents.send('sciyue:workspace-document-event', { kind: 'owner-view-hidden', schema: 'sciyue-workspace-document', version: 1, ownerWindowId: String(id) });
  },
  async confirmDiscard(window, dirty, exitingApp, { runningTasks = false, hostTasks = [] } = {}) {
    if (isolatedIO) return (await readTestDialogConfig()).confirmDiscardOnClose === true;
    const backgroundOnly = hostTasks.length > 0 && dirty.length === 0;
    if (exitingApp) {
      const activeItems = [
        ...dirty.map(row => row.running ? '收尾当前任务：' + row.label : '放弃未保存的修改：' + row.label),
        ...hostTasks,
      ];
      if (dirty.some(row => row.running))
        activeItems.push('继续退出将放弃上述工作窗中尚未保存的修改');
      const confirmKind = backgroundOnly ? 'background' : runningTasks ? 'running' : 'discard';
      const confirmed = await applicationClose.ask(window?.webContents.id, {
        kind: 'background', phase: 'confirm-background', confirmKind, activeItems,
      });
      if (confirmed !== undefined) return confirmed;
    }
    const choice = await dialog.showMessageBox(window, { type: 'warning', title: exitingApp ? '退出 Ester Studio' : '关闭工作窗',
      message: backgroundOnly ? '仍有后台操作。现在退出将停止可取消的操作，并等待正在写入的文件收尾。' : exitingApp ? runningTasks ? '本实例仍有运行任务，是否停止任务、放弃未保存修改并退出？' : '有未保存的模型或输入，是否放弃修改并退出？' : runningTasks ? '本工作窗仍有运行任务。关闭将停止这些任务并放弃未保存修改。' : '有未保存的模型或输入，是否放弃修改并关闭？',
      detail: [...dirty.map(row => row.label + (row.running ? '（任务运行中）' : '')), ...hostTasks].join('\n') + (exitingApp ? '\n本实例的运行任务将结束；正在保存的文件会完成写入。' : ''),
      buttons: ['取消退出', backgroundOnly ? '继续退出' : exitingApp ? '放弃修改并退出' : runningTasks ? '停止并关闭' : '放弃修改并关闭'], defaultId: 0, cancelId: 0, noLink: true });
    return choice.response === 1;
  },
  onPreparationCancelled(window) {
    const id = window.webContents.id;
    if (!hiddenWorkspaceOwners.delete(id)) return;
    if (!headless) window.showInactive();
    window.webContents.send('sciyue:workspace-document-event', { kind: 'owner-view-restored', schema: 'sciyue-workspace-document', version: 1, ownerWindowId: String(id) });
  },
  settleWindowWrites: () => Promise.allSettled([personalFragments.settle(), workbenchPreferences.settle(), modelDisplayPreferences.settle(), surfaceDisplayPreferences.settle(), modelHoldKeyPreferences.settle(), computeResources.settle(), ...pendingFileOperations]),
  reportError(window, error) {
    const detail = String(error.message ?? '').replace(/^(?:Error:\s*)?(?:[A-Z][A-Z0-9_]+:\s*)?/, '');
    const message = /[\u3400-\u9fff]/.test(detail) ? detail : '关闭准备失败，窗口和文件仍保留。请重试。';
    logEvent('warning', 'APPLICATION_CLOSE_CANCELLED');
    void closeDiagnostics.record('close-cancelled', { owner: window.webContents.id, error: error.message, stack: error.stack });
    if (!headless) void dialog.showMessageBox(window, { type: 'error', title: '关闭已取消', message, buttons: ['确定'] }).catch(() => {});
  },
  reportStage(phase, details) {
    void closeDiagnostics.record(phase, details);
    if (phase === 'application-close-attempt') applicationClose.begin(details.owner, details);
    else if (phase === 'application-close-cancelled') applicationClose.reset();
    else if (phase === 'cleanup-start') applicationClose.publish('cleanup', closeItems.cleanup);
    else if (phase === 'native-and-storage') applicationClose.publish(phase, nativeCloseItems());
    else if (closeItems[phase]) applicationClose.publish(phase,
      phase === 'final-log' && applicationClose.updating ? ['完成退出并重新启动 Ester Studio'] : closeItems[phase]);
  },
  async confirmForceExit(window, details) {
    if (isolatedIO) return (await readTestDialogConfig()).forceExit === true;
    const phase = details.phase === 'cleanup-waiting' || details.phase.startsWith('renderer-') && !closeItems[details.phase]
      ? 'close-waiting' : details.phase;
    const confirmed = await applicationClose.ask(window?.webContents.id, {
      kind: 'force', phase, activeItems: phase === 'native-and-storage' ? nativeCloseItems()
        : closeItems[phase] ?? ['等待当前工作窗回应关闭请求'],
    });
    if (confirmed !== undefined) return confirmed;
    const options = { type: 'warning', title: '退出 Ester Studio', message: '关闭尚未完成。是否强制退出本实例？',
      detail: '未保存的修改将丢失；正在保存的操作可能未完成。原成功保存点及未完成材料将保留，不执行完成后的清理。\n只结束当前实例及其受管任务。\n阶段：' + ({
        cleanup: '准备退出', 'native-and-storage': '等待计算与文件操作收尾', 'renderer-workers': '释放工作窗和渲染资源',
        'source-cleanup': '释放结果源', 'task-cache-cleanup': '整理临时任务目录', 'final-log': '保存退出记录',
        'preparation-timeout': '等待工作窗回应', 'renderer-unresponsive': '工作窗无响应', 'renderer-gone': '工作窗已断开',
        'renderer-load-failed': '工作窗加载失败', 'close-waiting': '等待关闭确认',
      }[details.phase] ?? '正在关闭本实例'),
      buttons: ['继续等待', '强制退出本实例'], defaultId: 0, cancelId: 0, noLink: true };
    const result = window && !window.isDestroyed() ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
    return result.response === 1;
  },
  async forceQuit() {
    forcingExit = true; quitting = true; interruptAutoMaintenance(); nativeProcesses.closeAdmission(); frontendWorkAdmission.closeAdmission(); refreshNativeMenu();
    forcedServicesClosing = Promise.allSettled([() => mcpLiveHost.dispose(), () => mcpHost.close(), () => mcpAgentPanel.close(), closeCpuResources, closePesRuntimeResolver]
      .map(close => Promise.resolve().then(close)));
    logEvent('warning', 'APPLICATION_FORCE_EXIT');
    await forcedShutdown.shutdown();
  },
});
async function recoverWorkspaceRenderer(window, owner, detached, restartAttempt, closed) {
  const [project] = await Promise.allSettled([closed.projectClosing, closed.batchOwnerClosing, conformerSampling.settle(owner)]);
  if (quitting || forcingExit || window.isDestroyed()) return;
  if (detached) { closeDetachedShell(owner); return; }
  if (restartAttempt && !headless) {
    const choice = await dialog.showMessageBox(window, {
      type: 'warning', title: '重新打开工作台', message: '工作台再次意外关闭。',
      detail: '已写入磁盘的计算结果可在新窗口的「恢复计算结果」中打开。',
      buttons: ['重新打开', '保留此窗口'], defaultId: 0, cancelId: 1, noLink: true,
    });
    if (choice.response !== 0 || quitting || window.isDestroyed()) return;
  } else if (restartAttempt) return;
  const bounds = window.getNormalBounds(), visible = window.isVisible(), maximized = window.isMaximized();
  const paths = project.status === 'fulfilled' ? project.value?.closedProjects ?? [] : [];
  const next = createModelWindow(undefined, { bounds, visible, maximized, restartAttempt: restartAttempt + 1, projectPath: paths.length === 1 ? paths[0] : undefined });
  if (primaryWorkbenchWindowId === owner) primaryWorkbenchWindowId = next.webContents.id;
  approvedShellCloses.add(owner);
  window.destroy();
}
function createModelWindow(workspaceOpen, recovery, { inactive = false } = {}) {
  const detached = workspaceOpen?.detached === true;
  const window = new BrowserWindow(applyTestWindowOptions({ icon:path.join(appPath,'dist','brand-icon.png'), width: detached ? 1000 : 1500, height: detached ? 760 : 940, minWidth: detached ? 640 : 800, minHeight: detached ? 480 : 600, ...workspaceOpen?.placement, ...recovery?.bounds, show: !inactive && !recovery && workspaceOpen?.restorePlacement!==true, title: `${appMetadata.productName || 'Lactone Studio'} v${appVersionLabel}${appBuildRevision ? ' (' + appBuildRevision + ')' : ''}（非官方修改版） · 分子建模`,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, allowRunningInsecureContent: false, spellcheck: false, devTools: !app.isPackaged },
  }, testWindowMode));
  attachTestWindowGuards(window, testWindowMode);
  const id = window.webContents.id;
  if (!workspaceOpen) independentWorkbenches.add(window);
  windows.set(id, window);
  mcpHost.attach(id);
  attachTwoDPointerActivation(window);
  if (!workspaceOpen && primaryWorkbenchWindowId === null) primaryWorkbenchWindowId = id;
  workbenchLoads.set(window, { id: ++nextWorkbenchLoad, loaded: false, rendererReady: false, licenseAcknowledged: false });
  workspaceDocuments.attachWindow(id);
  if (workspaceOpen) workspaceDocuments.join(workspaceOpen.requester, id, workspaceOpen.request);
  if (detached) detachedWorkspaceWindows.set(id, workspaceOpen.request.documentId);
  analysisWindows.attachOwner(window);
  const navigationGuard = createNavigationGuard(development);
  window.webContents.on('did-start-navigation', (details, url, isSameDocument, isMainFrame) => {
    if (quitting || !(details.isMainFrame ?? isMainFrame) || (details.isSameDocument ?? isSameDocument) || !allowedURL(details.url ?? url, development)) return;
    applicationClose.ownerUnavailable(id);
    workbenchFileStates.delete(id);
    workbenchLoads.set(window, { id: ++nextWorkbenchLoad, loaded: false, rendererReady: false, licenseAcknowledged: false });
    mcpHost.resetOwner(id);
    void Promise.resolve(mcpAgentPanel.closeOwner(id)).catch(() => logEvent('warning', 'MCP_AGENT_OWNER_CLOSE_FAILED'));
  });
  window.webContents.on('did-finish-load', () => {
    const load = workbenchLoads.get(window);
    if (!load) return;
    load.loaded = true;
    finishWorkbenchStartup(window, load);
  });
  window.webContents.on('will-navigate', navigationGuard);
  window.webContents.on('will-frame-navigate', navigationGuard);
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.on('close', event => {
    if (forcingExit) return;
    if (approvedShellCloses.has(id)) return;
    if (detachedWorkspaceWindows.has(id) && !quitting) {
      event.preventDefault();
      if (pendingShellCloses.has(id)) return;
      if (windowClosePolicy.isRendererUnavailable(id)) { reportDetachedClose(window, '当前分离窗无响应，模型仍保留在主工作台。'); return; }
      const membership = workspaceDocuments.read(id).find(row => row.documentId === detachedWorkspaceWindows.get(id));
      if (!membership) { closeDetachedShell(id); return; }
      pendingShellCloses.add(id);
      const closeWarning = setTimeout(() => {
        logEvent('warning', 'DETACHED_CLOSE_WAITING');
        if (windowClosePolicy.isRendererUnavailable(id) || windowClosePolicy.isRendererUnavailable(Number(membership.ownerWindowId)))
          reportDetachedClose(window, '关闭确认暂未完成，模型仍保留在主工作台。');
      }, 10000);
      void requestWorkspaceClose(id, { documentId: membership.documentId, membershipNonce: membership.membershipNonce })
        .catch(error => { logEvent('warning', 'DOCUMENT_CLOSE_CANCELLED'); if (!headless && !window.isDestroyed()) void dialog.showMessageBox(window, { type: 'error', title: '关闭已取消', message: error.message, buttons: ['确定'] }).catch(() => {}); })
        .finally(() => { clearTimeout(closeWarning); pendingShellCloses.delete(id); });
      return;
    }
    windowClosePolicy.onClose(window, event);
  });
  window.on('focus', () => {
    refreshNativeMenu();
    if (detachedWorkspaceWindows.has(id)) {
      try { workspaceDocuments.activateDetachedWindow(id); } catch { /* A closing/crashed owner cannot acquire a new authority. */ }
    }
  });
  window.on('unresponsive', () => { applicationClose.ownerUnavailable(id); workbenchFileStates.delete(id); refreshNativeMenu(); windowClosePolicy.rendererUnavailable(id, 'renderer-unresponsive'); });
  window.on('responsive', () => {
    windowClosePolicy.rendererResponsive(id);
    applicationClose.syncOwner(id);
    refreshNativeMenu();
  });
  window.webContents.on('console-message', (_event, details, oldMessage) => { const message = typeof details === 'object' ? details.message : oldMessage; const level = typeof details === 'object' ? details.level : details; if (level === 'error' || level === 3) void closeDiagnostics.record('renderer-error', { owner: id, error: String(message ?? '') }); });
  window.webContents.on('did-fail-load', (_event, code, description, _url, mainFrame) => { if (mainFrame !== false && code !== -3) { applicationClose.ownerUnavailable(id); workbenchLoads.delete(window); workbenchFileStates.delete(id); refreshNativeMenu(); windowClosePolicy.rendererUnavailable(id, 'renderer-load-failed'); void closeDiagnostics.record('renderer-load-failed', { owner: id, error: description, exitCode: code }); } });
  window.webContents.on('render-process-gone', (_event, details) => {
    applicationClose.ownerUnavailable(id); workbenchLoads.delete(window); workbenchFileStates.delete(id); refreshNativeMenu(); windowClosePolicy.rendererUnavailable(id, 'renderer-gone');
    void closeDiagnostics.record('renderer-gone', { owner: id, reason: details?.reason, exitCode: details?.exitCode });
    if (forcingExit || retiredRendererOwners.has(id)) return;
    retiredRendererOwners.add(id);
    workspaceDocuments.detachWindow(id);
    const closed = cancelWindowJobs(id);
    if (details?.reason !== 'clean-exit') void recoverWorkspaceRenderer(window, id, detached, recovery?.restartAttempt ?? 0, closed)
      .catch(error => { logEvent('warning','WORKSPACE_RECOVERY_FAILED',error.message); void closeDiagnostics.record('workspace-recovery-failed',{owner:id,error:error.message}); });
  });
  window.on('closed', () => { applicationClose.ownerUnavailable(id); workbenchFileStates.delete(id); if (!retiredRendererOwners.delete(id)) { if (!forcingExit) workspaceDocuments.detachWindow(id); cancelWindowJobs(id); } detachedWorkspaceWindows.delete(id); approvedShellCloses.delete(id); hiddenWorkspaceOwners.delete(id); windows.delete(id); refreshNativeMenu(); });
  if(!headless&&(inactive||workspaceOpen?.restorePlacement===true))window.once('ready-to-show',()=>{if(!window.isDestroyed())window.showInactive();});
  if (recovery?.projectPath) projectIPC.enqueue(window, recovery.projectPath);
  if (!headless && recovery?.visible) window.once('ready-to-show', () => {
    if (window.isDestroyed()) return;
    if (recovery.maximized) window.maximize();
    else window.showInactive();
  });
  void window.loadURL(entryURL);
  return window;
}
function reportDetachedClose(window, message) {
  if (!headless && !window.isDestroyed()) void dialog.showMessageBox(window, {
    type: 'info', title: '关闭分离窗', message, buttons: ['确定'],
  }).catch(() => {});
}
function closeDetachedShell(id) {
  const window = windows.get(Number(id)); if (!window || window.isDestroyed()) return;
  detachedWorkspaceWindows.delete(Number(id)); approvedShellCloses.add(Number(id)); window.close();
}
async function requestWorkspaceClose(owner, request) {
  const result = await workspaceDocuments.requestClose(owner, request);
  if (forcingExit) return { status: 'cancelled' };
  if (result.status === 'closed' && result.windowId !== null) closeDetachedShell(result.windowId);
  return { status: result.status };
}
async function readTestDialogConfig() {
  assert(isolatedIO, 'Test dialog adapter unavailable');
  const configPath = path.join(isolatedRoot, 'dialog-requests.json');
  try { const config = JSON.parse(await fs.readFile(configPath, 'utf8')); assert(plain(config), 'Invalid isolated dialog config'); return config; }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
}
async function testPath(value, existing) {
  assert(string(value, 4096), 'Invalid isolated dialog target');
  const target = path.resolve(isolatedRoot, value);
  assert(within(isolatedRoot, target) && target !== isolatedRoot, 'Test dialog target is outside its isolated directory');
  const resolved = await fs.realpath(existing ? target : path.dirname(target));
  assert(within(await fs.realpath(isolatedRoot), resolved), 'Test dialog target escapes through a link');
  return target;
}
handle('citation-runtime-info', () => ({ electronVersion: process.versions.electron, nodeVersion: process.versions.node, chromiumVersion: process.versions.chrome }));
handle('native-chemistry-available', () => {
  try {
    resolveNativeRuntime();
    return true;
  } catch { return false; }
});
handle('info', async () => {
  const cpuResources = await readCpuResources();
  let nativeChemistry = false;
  try { resolveNativeRuntime(); nativeChemistry = true; } catch { /* Capability is unavailable, never silently substitute a runtime. */ }
  return { version: appDisplayVersion, machineVersion:appVersion, releaseChannel:appMetadata.releaseChannel, platform: process.platform, nativeChemistry,
    periodicGfn2BondOrders:false, periodicBondPerception:'empirical', ...cpuResources };
});
handle('workspace-window-geometry', window => {
  const { x, y, width, height } = window.getContentBounds();
  return { x, y, width, height };
});
handle('portable-tools', async (window, request) => {
  if (!portableServices) return { ok: false, action: request?.action ?? 'invalid', error: { code: 'PORTABLE_UNAVAILABLE', message: '当前平台或运行模式未启用 Windows 便携目录服务。', retryable: false, preserved: true } };
  const exclusive = ['import-apply', 'cache-apply', 'runtime-check'].includes(request?.action);
  if (maintenanceBusy || quitting || exclusive && hostBusy()) return { ok: false, action: request?.action ?? 'invalid', error: { code: 'PORTABLE_BUSY', message: '运行任务或文件操作尚未结束，请稍后重试。', retryable: true, preserved: true } };
  if (exclusive) maintenanceBusy = true;
  try {
    const work = portableServices.handle(request, { ownerId: window.webContents.id });
    const result = await (portableWriteActions.has(request?.action) ? trackFileWrite(work) : work);
    if (!result.ok) logEvent('warning', /^[A-Z0-9_-]{1,80}$/.test(result.error.code) ? result.error.code : 'PORTABLE_OPERATION_FAILED');
    return result;
  }
  finally { if (exclusive) { maintenanceBusy = false; launchImports.wake(); } }
});
handle('read-personal-fragments', window => personalFragments.read(window.webContents.id));
handle('update-personal-fragments', (window, request) => { assert(!maintenanceBusy && !quitting, 'PORTABLE_BUSY: 请等待维护操作结束'); return personalFragments.update(window.webContents.id, request); });
handle('import-personal-fragments', async window => {
  assert(!maintenanceBusy && !quitting, 'PORTABLE_BUSY: 请等待维护操作结束'); fileOperations++;
  try {
    let selected;
    if (isolatedIO) { const config = await readTestDialogConfig(); selected = config.openFiles?.[0] ? await testPath(config.openFiles[0], true) : null; }
    else { const result = await dialog.showOpenDialog(window, { title: '导入个人片段库', properties: ['openFile'], filters: [{ name: 'Ester Studio 个人片段 JSON', extensions: ['json'] }] }); selected = result.canceled ? null : result.filePaths[0]; }
    ownerWindow(window.webContents.id); if (!selected) return { cancelled: true };
    const schema = await import('./personal-fragments-schema.mjs');
    const record = await readChecked(selected, schema.PERSONAL_FRAGMENT_LIMITS.bytes);
    const library = schema.validatePersonalFragmentLibrary(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(record.bytes)));
    ownerWindow(window.webContents.id); return { cancelled: false, library };
  } finally { fileOperations--; }
});
handle('export-personal-fragments', async (window, library) => {
  assert(!maintenanceBusy && !quitting, 'PORTABLE_BUSY: 请等待维护操作结束'); fileOperations++;
  try {
    const schema = await import('./personal-fragments-schema.mjs'); const bytes = Buffer.from(schema.serializePersonalFragmentLibrary(schema.validatePersonalFragmentLibrary(library)));
    let selected, overwriteConfirmed = false;
    if (isolatedIO) { const config = await readTestDialogConfig(); selected = config.savePath ? await testPath(config.savePath, false) : null; overwriteConfirmed = config.confirmOverwrite === true; }
    else { const result = await dialog.showSaveDialog(window, { title: '导出个人片段库', defaultPath: path.join(portableProfile?.root ?? app.getPath('documents'), 'Ester-Studio-personal-fragments.json'), filters: [{ name: 'JSON', extensions: ['json'] }], properties: ['showOverwriteConfirmation'] }); selected = result.canceled ? null : result.filePath; overwriteConfirmed = true; }
    ownerWindow(window.webContents.id); if (!selected) return { cancelled: true };
    assertExportDestination(selected, exportRoots());
    const prior = await currentFile(selected, fs, schema.PERSONAL_FRAGMENT_LIMITS.bytes), parent = await directoryIdentity(path.dirname(selected)); assert(!prior || overwriteConfirmed, 'Existing target requires overwrite confirmation');
    ownerWindow(window.webContents.id); await atomicWrite(selected, bytes, prior, parent, fs, schema.PERSONAL_FRAGMENT_LIMITS.bytes); return { cancelled: false, path: selected };
  } finally { fileOperations--; }
});
handle('open-model-window', (window, request) => {
  if (request === undefined) return String(createModelWindow().webContents.id);
  const authorized = workspaceDocuments.authorizeOpen(window.webContents.id, request);
  return String(createModelWindow({ requester: window.webContents.id, request: authorized }).webContents.id);
});
handle('prepare-analysis-window', (window, request) => analysisWindows.prepare(window.webContents.id, request));
handle('release-analysis-window', (window, request) => analysisWindows.release(window.webContents.id, request));
handle('move-workbench-float', (window, request) => analysisWindows.moveWorkbenchFloat(window.webContents.id, request));
handle('detach-workspace-document', (window, raw) => {
  assert(plain(raw) && Object.keys(raw).every(key => ['documentId', 'membershipNonce', 'placement','restorePlacement'].includes(key)) && (raw.restorePlacement===undefined||raw.restorePlacement===true), 'Invalid workspace detach fields');
  let placement;
  if (raw.placement !== undefined) {
    const value = raw.placement;
    assert(plain(value) && Object.keys(value).every(key => ['x', 'y', 'width', 'height'].includes(key)) && Object.values(value).every(Number.isSafeInteger), 'Invalid detached window placement');
    assert(['x', 'y'].every(key => value[key] === undefined || Math.abs(value[key]) <= 100000) && (value.width === undefined || value.width >= 640 && value.width <= 4000) && (value.height === undefined || value.height >= 480 && value.height <= 4000), 'Detached window placement exceeds bounds');
    placement = { ...value };
  }
  const request = workspaceDocuments.authorizeDetach(window.webContents.id, { documentId: raw.documentId, membershipNonce: raw.membershipNonce });
  const floating = createModelWindow({ requester: window.webContents.id, request, detached: true, placement,restorePlacement:raw.restorePlacement===true });
  try { return workspaceDocuments.markDetached(window.webContents.id, floating.webContents.id, request,{activate:raw.restorePlacement!==true}); }
  catch (error) { closeDetachedShell(floating.webContents.id); throw error; }
});
handle('dock-workspace-document', (window, request) => {
  const result = workspaceDocuments.dock(window.webContents.id, request); closeDetachedShell(result.windowId); return { status: 'docked' };
});
handle('activate-workspace-document', (window, request) => workspaceDocuments.activate(window.webContents.id, request));
handle('request-workspace-document-close', (window, request) => requestWorkspaceClose(window.webContents.id, request));
handle('confirm-workspace-document-close', (window, request) => {
  const owner = window.webContents.id, authorized = workspaceDocuments.authorizeCloseConfirmation(owner, request);
  const key = JSON.stringify([owner, request.documentId, request.requestId]);
  const labels = authorized.impactLabels?.length > 1 ? authorized.impactLabels : [authorized.label];
  const pending = closeConfirmations.get(key);
  if (pending) return isDeepStrictEqual(labels, pending.labels) ? pending.operation : { decision: 'cancel' };
  const operation = (async () => {
    const requester = windows.get(Number(authorized.requesterWindowId));
    const live = () => requester && !requester.isDestroyed() && !requester.webContents.isDestroyed();
    if (!live()) return { decision: 'cancel' };
    let discard = false;
    try {
      if (isolatedIO) discard = (await readTestDialogConfig()).confirmDiscardOnClose === true;
      else {
        const choice = await dialog.showMessageBox(requester, { type: 'warning', title: '关闭工作窗', message: '有未保存的模型或输入，是否放弃修改并关闭？',
          detail: ['即将关闭的标签', ...labels].join('\n'), buttons: ['取消', '放弃修改并关闭'], defaultId: 0, cancelId: 0, noLink: true });
        discard = choice.response === 1;
      }
      const current = workspaceDocuments.authorizeCloseConfirmation(owner, request);
      if (window.isDestroyed() || window.webContents.isDestroyed() || !live() || current.requesterWindowId !== authorized.requesterWindowId) return { decision: 'cancel' };
    } catch { return { decision: 'cancel' }; }
    return { decision: discard ? 'discard' : 'cancel' };
  })();
  closeConfirmations.set(key, { labels, operation });
  void operation.finally(() => { if (closeConfirmations.get(key)?.operation === operation) closeConfirmations.delete(key); });
  return operation;
});
handle('reply-workspace-document-close', (window, request) => {
  const owner = window.webContents.id, receipt = workspaceDocuments.replyClose(owner, request);
  if (receipt.status === 'closed') closeFingertipDocument(owner, request.documentId);
  return receipt;
});
handle('confirm-workspace-scientific-edit', async (window, request) => {
  const owner = window.webContents.id, authorized = workspaceDocuments.authorizeScientificEditConfirmation(owner, request);
  const requester = windows.get(Number(authorized.requesterWindowId));
  if (!requester || requester.isDestroyed() || requester.webContents.isDestroyed()) return { decision: 'cancel' };
  let decision = 'cancel';
  if (isolatedIO) {
    const value = (await readTestDialogConfig()).scientificEditDecision;
    if (value === 'copy' || value === 'current' && request.copyOnly !== true) decision = value;
  } else {
    const copyOnly=request.copyOnly===true,fileImport=request.purpose==='file-import';
    const answer = await dialog.showMessageBox(requester, { type: 'question', title: copyOnly?'在新标签页继续':'修改来源结构', message: fileImport?'在新标签页载入文件，原构象帧保留。':copyOnly?'当前帧属于构象搜索，原始帧将保留。':'此修改会使当前结构的后处理结果暂不可用。',
        detail: authorized.label + (fileImport?'':copyOnly?'\n将复制当前帧，在新标签页继续本次操作。':'\n撤销相关修改后可恢复。') + (request.problem?'\n上次操作未完成：'+request.problem+'\n可重试或取消返回，原数据仍保留。':''), buttons: copyOnly?[fileImport?'在新标签页载入文件':'在新标签页继续','取消']:['在新标签页建模', '在当前标签页建模', '取消'], defaultId: 0, cancelId: copyOnly?1:2, noLink: true });
    decision = (copyOnly?['copy','cancel']:['copy', 'current', 'cancel'])[answer.response] || 'cancel';
  }
  try {
    const current = workspaceDocuments.authorizeScientificEditConfirmation(owner, request);
    if (window.isDestroyed() || requester.isDestroyed() || current.requesterWindowId !== authorized.requesterWindowId) return { decision: 'cancel' };
  } catch { return { decision: 'cancel' }; }
  return { decision };
});
handle('register-workspace-document', (window, request) => {
  const membership = workspaceDocuments.register(window.webContents.id, request);
  // Only authoritative owners need to service document/native callbacks while
  // hidden; ordinary floating replicas retain Electron's default throttling.
  window.webContents.setBackgroundThrottling(false);
  return membership;
});
handle('read-workspace-documents', window => workspaceDocuments.read(window.webContents.id));
handle('publish-workspace-document', (window, request) => workspaceDocuments.publish(window.webContents.id, request));
handle('command-workspace-document', (window, request) => workspaceDocuments.command(window.webContents.id, request));
handle('reply-workspace-document-command', (window, request) => workspaceDocuments.reply(window.webContents.id, request));
handle('leave-workspace-document', (window, request) => workspaceDocuments.leave(window.webContents.id, request));
handle('close-workspace-document', (window, request) => {
  const owner = window.webContents.id, receipt = workspaceDocuments.closeDocument(owner, request);
  if (receipt.status === 'closed') closeFingertipDocument(owner, request.documentId);
  return receipt;
});
function closeFingertipDocument(owner, documentId) {
  void fingertip.closeDocument(owner, documentId).catch(() => logEvent('warning', 'FINGERTIP_DOCUMENT_CLOSE_FAILED'));
}
handle('restore-workspace-owner',(window,request)=>{
  const authorized=workspaceDocuments.authorizeOpen(window.webContents.id,request);
  const membership=workspaceDocuments.read(window.webContents.id).find(value=>value.documentId===authorized.documentId);
  assert(membership,'Workspace member is unavailable');
  const owner=windows.get(Number(membership.ownerWindowId));assert(owner&&!owner.isDestroyed(),'Workspace owner is unavailable');
  hiddenWorkspaceOwners.delete(owner.webContents.id);
  if(!headless){if(owner.isMinimized())owner.restore();owner.show();owner.focus();}
  owner.webContents.send('sciyue:workspace-document-event',{kind:'activate-owner',schema:'sciyue-workspace-document',version:1,documentId:membership.documentId,ownerWindowId:membership.ownerWindowId});
  return {status:headless?'restored-headless':'shown',windowId:membership.ownerWindowId};
});
handle('read-workbench-preferences', window => workbenchPreferences.read(window.webContents.id));
handle('write-workbench-preferences', (window, preferences) => workbenchPreferences.write(window.webContents.id, preferences));
handle('read-workbench-preference-snapshot', window => workbenchPreferences.readSnapshot(window.webContents.id));
handle('write-workbench-preference-snapshot', (window, request) => workbenchPreferences.writeSnapshot(window.webContents.id, request));
handle('read-model-display-preferences', window => modelDisplayPreferences.read(window.webContents.id));
handle('read-runtime-model-display', window => runtimeModelDisplay.read(window.webContents.id));
handle('update-runtime-model-display', (window, request) => runtimeModelDisplay.update(window.webContents.id, request));
handle('write-model-display-preferences', (window, request) => modelDisplayPreferences.write(window.webContents.id, request));
handle('restore-model-display-preferences', (window, baseVersion) => modelDisplayPreferences.restoreFactory(window.webContents.id, baseVersion));
handle('read-surface-display-preferences', window => surfaceDisplayPreferences.read(window.webContents.id));
handle('read-compute-resources', window => computeResources.read(window.webContents.id));
handle('ocr-install-read', window => { ownerWindow(window.webContents.id); return ocrInstaller.readOcrInstall(); });
handle('ocr-install', (window,options) => { assertMultiwfnSettingsOwner(window.webContents.id); return ocrInstaller.installOcr(options); });
handle('cancel-ocr-install', window => { ownerWindow(window.webContents.id); return ocrInstaller.cancel(); });
handle('ocr-install-remove', window => { assertMultiwfnSettingsOwner(window.webContents.id); return ocrInstaller.removeOcr(); });
handle('ocr-capabilities', async window => { const result=await ocrRuntime.capabilities();ownerWindow(window.webContents.id);return result; });
handle('ocr-choose-component', async window => {
  const choice=await dialog.showOpenDialog(window,{title:'选择已准备的离线识别组件目录',properties:['openDirectory']});
  ownerWindow(window.webContents.id);
  if(choice.canceled||!choice.filePaths?.[0])return ocrRuntime.capabilities();
  await ocrInstaller.importOffline(choice.filePaths[0]);ownerWindow(window.webContents.id);return ocrRuntime.capabilities();
});
handle('ocr-recognize', (window,request) => ocr.recognize(window.webContents.id,request));
handle('ocr-cancel', (window,requestId) => ocr.cancel(window.webContents.id,requestId));
handle('read-first-run-license', async window => {
  if (window.webContents.id !== primaryWorkbenchWindowId) return {text:'',sha256:'',acknowledged:false,prompt:false};
  const load = workbenchLoads.get(window);
  const license = await firstRunLicense.read(window.webContents.id);
  return observeWorkbenchLicense(window, load, license);
});
handle('confirm-workbench-ready', window => {
  const load = workbenchLoads.get(window);
  if (!load) return false;
  load.rendererReady = true;
  finishWorkbenchStartup(window, load);
  return true;
});
for (const name of ['v221-migration','storage-maintenance','ocr-install','ocr-install-remove']) fileChannels.add(name);
handle('cancel-v221-migration', window => v221Migration.cancel(window.webContents.id));
handle('v221-migration', async (window, action, value) => {
  const owner = window.webContents.id;
  if (action === 'state') return v221Migration.readOnboardingState();
  if (action === 'progress') return v221Migration.readV221MigrationProgress(owner);
  assertMultiwfnSettingsOwner(owner);
  if (action === 'dismiss') return v221Migration.dismissOnboarding();
  if (action === 'choose') {
    const folder = await v221Migration.chooseV221Directory(owner);
    ownerWindow(owner);
    if (folder) chosenMigrationRoots.set(window, path.resolve(folder));
    return folder;
  }
  assert(action === 'inspect' || action === 'execute', '未知旧版迁移操作。');
  const folder = action === 'inspect' ? value : value?.sourceDir;
  assert(typeof folder === 'string' && path.isAbsolute(folder) &&
    (path.resolve(folder) === chosenMigrationRoots.get(window) ||
     (installedLayout?.migrationSource && path.resolve(folder) === path.resolve(installedLayout.migrationSource))), '请先在本窗口选择原版目录。');
  return action === 'inspect' ? v221Migration.inspectV221Directory(folder) : v221Migration.executeV221Migration(value, owner);
});
handle('storage-maintenance', (window, action, itemIds) => {
  if (action === 'progress') return storageMaintenance.readStorageProgress();
  if (action === 'cancel') {
    const pending = autoMaintenanceAbort && !autoMaintenanceAbort.signal.aborted;
    interruptAutoMaintenance();
    return storageMaintenance.cancelStorageMaintenance() || Boolean(pending);
  }
  if (action === 'inspect') return storageMaintenance.inspectStorage();
  assertMultiwfnSettingsOwner(window.webContents.id);
  assert(action === 'reclaim' && Array.isArray(itemIds) && itemIds.every(id => typeof id === 'string'), '请指定已检查的存储项目。');
  return storageMaintenance.reclaimStorage(itemIds);
});
handle('portable-update', (_window, _request) => ({
  currentVersion: appVersion,
  phase: 'unavailable',
  error: '此非官方修改版已禁用自动更新。',
}));
handle('net-install', async (window, request) => {
  const owner = window.webContents.id;
  if (!availableDuringShutdown('net-install', request)) assertMultiwfnSettingsOwner(owner);
  if (request?.action === 'import-offline-bundle') {
    const choice = await dialog.showOpenDialog(window, {title:'导入已校验的 NET 离线环境包',
      properties:['openFile'], filters:[{name:'NET 环境 ZIP', extensions:['zip']}],
      ...(typeof request.archivePath === 'string' && path.isAbsolute(request.archivePath) ? {defaultPath:request.archivePath} : {})});
    assertMultiwfnSettingsOwner(owner);
    if (choice.canceled || !choice.filePaths?.length) {
      return { ...await netInstaller.handle({action:'status'}), offlineBundleOutcome: 'cancelled' };
    }
    const result = await netInstaller.importOfflineBundle(choice.filePaths[0], request.device);
    const imported = result.phase === 'ready' && result.offlineBundleArtifactCount > 0;
    return { ...result, offlineBundleOutcome: imported ? 'imported' : 'failed' };
  }
  const result = await netInstaller.handle(request);
  if (request?.action !== 'storage' && request?.action !== 'clear-temp') return result;
  try {
    let entries = await ocrInstaller.temporaryStorage();
    let removedBytes = 0;
    let errors = [];
    let skipped = entries.some(entry => entry.inUse);
    if (request.action === 'clear-temp') {
      const candidates = entries.filter(entry => !entry.inUse);
      if (candidates.length) {
        const cleanup = await ocrInstaller.reclaimTemporaryStorage(candidates.map(entry => entry.id));
        removedBytes = cleanup.removedBytes;
        errors = cleanup.errors;
        skipped ||= cleanup.skippedIds.length > 0;
        entries = await ocrInstaller.temporaryStorage();
      }
    }
    const extraBytes = entries.reduce((sum, entry) => sum + (entry.inUse ? 0 : entry.bytes), 0);
    return { ...result, tempBytes: (result.tempBytes ?? 0) + extraBytes,
      removedBytes: (result.removedBytes ?? 0) + removedBytes,
      skippedActive: !!result.skippedActive || skipped || entries.some(entry => entry.inUse),
      error: [result.error, ...errors].filter(Boolean).join('；') || undefined };
  } catch (cause) {
    return { ...result, error: [result.error, '结构识别临时文件：' + cause.message].filter(Boolean).join('；') };
  }
});
handle('acknowledge-first-run-license', async (window,request) => {
  assert(window.webContents.id === primaryWorkbenchWindowId,'LICENSE_OWNER: 首启阅读由主工作区确认。');
  const load = workbenchLoads.get(window);
  const license = await firstRunLicense.acknowledge(window.webContents.id,request);
  observeWorkbenchLicense(window, load, license);
  runNetInstallArgument();
  return license;
});
handle('write-compute-resources', async (window,request) => {
  const snapshot=await computeResources.write(window.webContents.id,request);
  void fingertip.invalidatePreparation();
  for(const target of windows.values())try{if(!target.isDestroyed()&&!target.webContents.isDestroyed())target.webContents.send('sciyue:compute-resources-changed',snapshot);}catch{/* A closing subscriber cannot turn a published preference into a failed save. */}
  return snapshot;
});
handle('write-surface-display-preferences', (window, request) => surfaceDisplayPreferences.write(window.webContents.id, request));
handle('restore-surface-display-preferences', (window, request) => surfaceDisplayPreferences.restoreFactory(window.webContents.id, request));
handle('read-model-hold-key-preferences', window => modelHoldKeyPreferences.read(window.webContents.id));
handle('write-model-hold-key-preferences', (window, request) => modelHoldKeyPreferences.write(window.webContents.id, request));
handle('restore-model-hold-key-preferences', (window, baseVersion) => modelHoldKeyPreferences.restoreFactory(window.webContents.id, baseVersion));
handle('application-close-progress', window => applicationClose.read(window.webContents.id));
handle('application-close-respond', (window, decision) => applicationClose.respond(window.webContents.id, decision));
handle('complete-application-close-preparation', (window, response) => windowClosePolicy.completePreparation(window.webContents.id, response));
handle('native-edit-action', (window, action) => {
  assert(action === 'copy' || action === 'paste', 'Invalid native edit action');
  window.webContents[action]();
});
handle('read-clipboard', async () => {
  if (isolatedIO) return isolatedClipboard === null ? null : structuredClone(isolatedClipboard);
  return modelClipboard.read();
});
handle('write-clipboard', async (_window, payload) => {
  validateClipboard(payload);
  if (isolatedIO) isolatedClipboard = structuredClone(payload);
  else await modelClipboard.write(payload);
  const notification = { version: ++modelClipboardVersion };
  for (const window of windows.values()) {
    try { if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('sciyue:model-clipboard-changed', notification); }
    catch { /* A closed view cannot turn a successful write into a failed copy. */ }
  }
});
handle('write-clipboard-text', async (_window,text) => {
  assert(typeof text==='string','CLIPBOARD_TEXT: 复制内容必须为文本。');
  await writePlainClipboardText(text);
  if (!isolatedIO) assert(await clipboard.readText() === text, 'CLIPBOARD_TEXT: 剪贴板写入未能确认，请重试或下载文件。');
});
handle('begin-image-clipboard-copy', window => imageClipboard.begin(window.webContents.id));
handle('write-image-clipboard', (window, token, png) => {
  assert(Number.isSafeInteger(token) && token > 0, 'Invalid image clipboard token');
  return imageClipboard.write(window.webContents.id, token, png);
});
handle('cancel-image-clipboard-copy', (window, token) => {
  assert(Number.isSafeInteger(token) && token > 0, 'Invalid image clipboard token');
  imageClipboard.cancel(window.webContents.id, token);
});
handle('open-files', async window => {
  let paths;
  if (isolatedIO) {
    const config = await readTestDialogConfig();
    assert(config.openFiles === undefined || Array.isArray(config.openFiles) && config.openFiles.every(value=>typeof value==='string'), 'Invalid test open files');
    paths = await Promise.all((config.openFiles || []).map(value => testPath(value, true)));
  } else {
    const selection = await dialog.showOpenDialog(window, { title: '打开模型文件', properties: ['openFile', 'multiSelections'], filters: [{ name: '全部文件（含 POSCAR / CONTCAR）', extensions: ['*'] }, { name: '结构与计算文件', extensions: ['sciyue', 'gjf', 'com', 'inp', 'log', 'out', 'fch', 'fchk', 'xyz', 'extxyz', 'mol', 'sdf', 'pdb', 'cif', 'vasp', 'poscar'] }] });
    if (selection.canceled) return []; paths = selection.filePaths;
  }
  return fileReader.openFiles(window.webContents.id, paths);
});
handle('claim-launch-import', window => launchImports.claim(window.webContents.id));
handle('finish-launch-import', (window, id) => launchImports.finish(window.webContents.id, id));
handle('describe-launch-source', (window, token) => launchSources.describe(window.webContents.id, token));
handle('read-launch-source', (window, token, start, end) => launchSources.read(window.webContents.id, token, start, end));
handle('close-launch-source', (window, token) => launchSources.close(window.webContents.id, token));
handle('register-selected-output-source', async (window, selected) => {
  const owner = window.webContents.id; assert(string(selected, 32768) && path.isAbsolute(selected), 'A selected output File is required'); ownerWindow(owner);
  const [source] = await launchSources.open(owner, [selected]);
  try { ownerWindow(owner); return source; }
  catch (error) { await launchSources.close(owner, source.token); throw error; }
});
handle('read-file-chunk', (window, token, offset) => fileReader.readChunk(window.webContents.id, token, offset));
handle('pick-reference-file', (window, request) => pickReferenceFile({ window, request, dialog,
  assertOwner: () => ownerWindow(window.webContents.id),
  testSelection: isolatedIO ? async () => { const config = await readTestDialogConfig(); return config.openFiles?.[0] ? testPath(config.openFiles[0], true) : null; } : undefined,
}));
handle('close-file-stream', (window, token) => fileReader.closeStream(window.webContents.id, token));
handle('choose-save-path', async (window, request) => {
  assert(plain(request) && Array.isArray(request.formats) && request.formats.length > 0, 'Invalid save request');
  const defaultFormat = request.defaultFormat ?? request.formats[0]?.id;
  request = structuredClone(request); request.name = security.suggestedSaveName(request.name, defaultFormat);
  validateSaveRequest(request);
  let selectedPath;
  let overwriteConfirmed = false;
  if (isolatedIO) {
    const config = await readTestDialogConfig();
    if (!config.savePath) return { status: 'cancelled' };
    selectedPath = await testPath(config.savePath, false);
    overwriteConfirmed = config.confirmOverwrite === true;
  } else {
    const selection = await dialog.showSaveDialog(window, { title: '保存模型', defaultPath: portableExportPath(request.name), filters: [...(request.formats.some(format => format.id === 'poscar') ? [{ name: '按文件名保存（含 POSCAR / CONTCAR）', extensions: ['*'] }] : []), ...request.formats.map(format => ({ name: format.label, extensions: format.extensions }))], properties: ['showOverwriteConfirmation'] });
    if (selection.canceled || !selection.filePath) return { status: 'cancelled' };
    selectedPath = selection.filePath;
    // Electron's native dialog owns confirmation for a selected existing filename.
    overwriteConfirmed = true;
  }
  // The selected suffix is authoritative. Add only a missing suffix; an
  // explicit unknown suffix is rejected below rather than silently rewritten.
  const dialogPath = selectedPath;
  selectedPath = security.completeSavePath(dialogPath, defaultFormat, request.formats);
  ownerWindow(window.webContents.id); assertUnmanagedDestination(selectedPath, exportRoots());
  const format = formatForPath(selectedPath, request.formats);
  const identity = await currentFile(selectedPath, fs, Number.MAX_SAFE_INTEGER);
  if (identity && !isolatedIO && selectedPath !== dialogPath) {
    const choice = await dialog.showMessageBox(window, { type: 'question', message: '目标文件已存在，是否覆盖？', detail: selectedPath, buttons: ['取消', '覆盖'], defaultId: 0, cancelId: 0 });
    if (choice.response !== 1) return { status: 'cancelled' };
  }
  assert(!identity || overwriteConfirmed, 'Existing test target requires explicit simulated overwrite confirmation');
  const token = randomUUID();
  const parent = await directoryIdentity(path.dirname(selectedPath));
  ownerWindow(window.webContents.id); assert(!quitting, 'Application closing');
  tokens.set(token, { owner: window.webContents.id, path: selectedPath, parent, identity, expires: Date.now() + 120_000 });
  return { status: 'selected', token, format, name: path.basename(selectedPath), path: selectedPath };
});
handle('write-chosen-file', async (window, request) => {
  assert(plain(request) && string(request.token, 100) && typeof request.text === 'string', 'Invalid save payload');
  const selection = tokens.get(request.token);
  assert(selection && selection.owner === window.webContents.id && selection.expires >= Date.now(), 'Save selection expired or belongs to another model window');
  tokens.delete(request.token);
  assertUnmanagedDestination(selection.path, exportRoots());
  await atomicWrite(selection.path, Buffer.from(request.text, 'utf8'), selection.identity, selection.parent, fs, Number.MAX_SAFE_INTEGER);
  return { status: 'saved', path: selection.path };
});
handle('choose-advanced-output', (window, request) => advancedOutputs.choose(window.webContents.id, request));
handle('abandon-advanced-output', (window, token) => advancedOutputs.abandon(window.webContents.id, token));
handle('write-advanced-output', async (window, token) => {
  try { return await advancedOutputs.write(window.webContents.id, token); }
  catch (error) { return { status: 'failed', error: { code: error.code ?? 'ADVANCED_OUTPUT_FAILED', message: String(error.message ?? error), ...(error.advancedOutput ? { advancedOutput: error.advancedOutput } : {}) } }; }
});
async function runChemistry(window, request, jobId, replyMode) {
  assert(!maintenanceBusy && !quitting, 'PORTABLE_BUSY: 维护操作尚未结束，请稍后启动计算');
  assert(replyMode === undefined || replyMode === FRAME_REPLY_MODE, 'Invalid chemistry reply mode');
  const frameReply = replyMode === FRAME_REPLY_MODE;
  // The resident host validates the detached frame once before queueing.
  // This shape check only makes the shared admission reads below safe.
  if (frameReply) {
    assert(plain(request) && request.operation === 'perceive-bonds' && plain(request.stamp) &&
      string(request.stamp.documentId) && plain(request.structure) && Array.isArray(request.structure.atoms),
      'Invalid empirical frame request');
  } else validateChemistry(request);
  const resourceManaged=request.operation==='generate3d';
  const displayAuthorization=pes.activeCount()?pes.authorizeEmpiricalDisplay(window.webContents.id,request):undefined;
  workspaceDocuments.assertRuntimeOwner(window.webContents.id, request.stamp.documentId);
  assert(string(jobId, 100) && /^[a-zA-Z0-9_-]+$/.test(jobId), 'Invalid chemistry job identity');
  const owner = window.webContents.id;
  const key = `${owner}:${jobId}`;
  assert(!jobs.has(key), 'Duplicate chemistry job identity');
  if (request.operation === 'perceive-bonds') {
    const beforeEmpirical=()=>{
      assert(!maintenanceBusy&&!quitting,'PORTABLE_BUSY: 维护或退出操作尚未结束');
      ownerWindow(owner);workspaceDocuments.assertRuntimeOwner(owner,request.stamp.documentId);
      const current=displayAuthorization&&pes.authorizeEmpiricalDisplay(owner,request);
      if(displayAuthorization&&current&&isDeepStrictEqual(current.runIdentity, displayAuthorization.runIdentity)){
        workspaceDocuments.assertRuntimeOwner(owner,current.sourceDocumentId);
      }
    };
    beforeEmpirical();
    const promise = empiricalChemistry.start(owner, request, jobId,beforeEmpirical,frameReply);
    jobs.set(key, { owner, advanced:Boolean(displayAuthorization), abort: reason => empiricalChemistry.cancel(owner, jobId, reason) });
    return promise.finally(() => jobs.delete(key));
  }
  const pending = new AbortController();
  let release;
  jobs.set(key, { owner, advanced: false,resourceManaged, abort: () => pending.abort() });
  try {
  if (resourceManaged)release = await localAdmission('structure-generation')(owner, request, { signal: pending.signal });
  assert(!pending.signal.aborted && !maintenanceBusy && !quitting, 'CHEMISTRY_CANCELLED: 等待中的原生化学任务已取消');
  ownerWindow(owner); workspaceDocuments.assertRuntimeOwner(owner, request.stamp.documentId);
  if (resourceManaged) {
    const guard = () => {
      assert(!pending.signal.aborted && !maintenanceBusy && !quitting, 'CHEMISTRY_CANCELLED: 等待中的原生化学任务已取消');
      ownerWindow(owner);
      workspaceDocuments.assertRuntimeOwner(owner, request.stamp.documentId);
    };
    const promise = empiricalChemistry.start(owner, request, jobId, guard);
    jobs.set(key, { owner, advanced: false, resourceManaged, abort: reason => empiricalChemistry.cancel(owner, jobId, reason) });
    const result = await promise;
    return release?.resources ? { ...result, resourceGrant: release.resources } : result;
  }
  const runtime = resolveNativeRuntime();
  const child = nativeProcesses.spawn(runtime.executable, runtime.args, { cwd: runtime.cwd, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1', OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1' } });
  const job = createChemistryJob(child, {
    timeoutMs: request.maxWallTimeSeconds === undefined ? undefined : request.maxWallTimeSeconds * 1000,
    parse(stdout, stderr, code, signal) {
        assert(signal === null, `CHEMISTRY_INTERRUPTED: 原生引擎被信号 ${signal} 中断`);
        assert(stdout.trim().length > 0, `CHEMISTRY_STARTUP_FAILED: 原生引擎未返回数据（exit ${code}）。请保留完整便携目录；过长安装路径也可能阻止Windows加载原生库。`);
        const result = JSON.parse(stdout.trim());
        if (code !== 0 || result.error) throw new Error(`${result.error?.code || 'CHEMISTRY_FAILED'}: ${result.error?.message || stderr || `exit ${code}`}`);
        assert(plain(result) && result.operation === request.operation && security.isEqualAfterJsonTransfer(result.stamp, request.stamp) && Array.isArray(result.warnings) && string(result.engine) && typeof result.engineVersion === 'string', 'Invalid chemistry engine response');
        security.validateStructure(result.structure);
        assert(isDeepStrictEqual(result.movableAtomIds, request.movableAtomIds), 'Chemistry response movable identities changed');
        return release?.resources?{...result,resourceGrant:release.resources}:result;
    },
  });
  jobs.set(key, { owner, child, advanced: false,resourceManaged, abort: job.abort });
  child.stdin.end(`${boundedJSON(request)}\n`);
  return await job.promise;
  } finally { await release?.(); jobs.delete(key); }
}
handle('run-chemistry', (window,request,jobId,replyMode) => runChemistry(window,request,jobId,replyMode));
handle('cancel-chemistry', (window, jobId) => {
  assert(string(jobId, 100), 'Invalid chemistry job identity');
  jobs.get(`${window.webContents.id}:${jobId}`)?.abort('CHEMISTRY_CANCELLED: 用户取消任务');
});
handle('run-crystal-modeling', (window, request) => {
  assert(!maintenanceBusy && !quitting, 'PORTABLE_BUSY: 维护或退出操作尚未结束');
  assert(plain(request) && string(request.documentId) && Number.isSafeInteger(request.expectedRevision) && request.expectedRevision >= 0, 'Invalid crystal modeling document identity');
  workspaceDocuments.assertRuntimeOwner(window.webContents.id, request.documentId);
  return crystalModeling.run(window.webContents.id, request);
});
handle('start-dynamics', async (window, request, sessionId) => {
  assert(!maintenanceBusy && !quitting, 'PORTABLE_BUSY: 维护操作尚未结束，请稍后启动计算');
  assert(plain(request) && plain(request.stamp), 'Invalid dynamics document identity');
  workspaceDocuments.assertRuntimeOwner(window.webContents.id, request.stamp.documentId);
  await dynamics.startWhenPreviousClosed(window.webContents.id, request, sessionId, () => {
    assert(!maintenanceBusy && !quitting, 'PORTABLE_BUSY: 维护操作尚未结束，请稍后启动计算');
    workspaceDocuments.assertRuntimeOwner(window.webContents.id, request.stamp.documentId);
  });
});
handle('command-dynamics', (window, sessionId, command) => {
  dynamics.command(window.webContents.id, sessionId, command);
});
handle('wait-dynamics-close', (window, documentId, sessionId) => {
  workspaceDocuments.assertRuntimeOwner(window.webContents.id, documentId);
  return dynamics.waitForClosed(window.webContents.id, documentId, sessionId);
});
handle('start-xtb', async (window, request, sessionId) => {
  const beforeStart = () => {
    assert(!maintenanceBusy && !quitting, 'PORTABLE_BUSY: 维护或退出操作尚未结束');
    assert(plain(request) && plain(request.stamp), 'Invalid xTB document identity');
    workspaceDocuments.assertRuntimeOwner(window.webContents.id, request.stamp.documentId);
  };
  beforeStart();
  return xtb.start(window.webContents.id, request, sessionId, beforeStart);
});
handle('command-xtb', (window, sessionId, command) => xtb.command(window.webContents.id, sessionId, command));
handle('release-xtb-optimization-caches', (window, sessionIds) => xtb.releaseOptimizationCaches(window.webContents.id, sessionIds));
handle('conformer-batch-command',async(window,command,payload)=>{
  const owner=window.webContents.id;
  assert(['begin','upload','seal','start','stop','status','read','restore','destroy'].includes(command)&&plain(payload),'Invalid conformer batch command');
  if(command==='begin'){
    assert(!maintenanceBusy&&!quitting,'PORTABLE_BUSY: 请等待维护结束');await readCpuResources();ownerWindow(owner);
    const projectId=projectIPC.projectIdOf(owner);
    return conformerBatch.begin(owner,payload,projectId?{projectId}:undefined);
  }
  assert(string(payload.batchId,100),'Invalid conformer batch handle');
  if(command==='upload')return conformerBatch.upload(owner,payload.batchId,{offset:payload.offset,inputs:payload.inputs});
  if(command==='read')return conformerBatch.read(owner,payload.batchId,{offset:payload.offset,limit:payload.limit});
  return conformerBatch[command](owner,payload.batchId);
});
handle('read-conformer-sampling-result',(window,id,offset,limit)=>conformerSampling.readResult(window.webContents.id,id,offset,limit));
handle('release-conformer-sampling-result',(window,id)=>conformerSampling.releaseResult(window.webContents.id,id));
for (const channel of ['read-pes-terminal-frames','release-pes-terminal-frames']) fileChannels.add(channel);
handle('read-pes-terminal-frames',(window,request)=>pes.readTerminalFrames(window.webContents.id,request));
handle('release-pes-terminal-frames',(window,identity)=>pes.releaseTerminalFrames(window.webContents.id,identity));
function assertPesOwner(owner, request) {
  assert(!maintenanceBusy && !quitting, 'PORTABLE_BUSY: 维护或退出操作尚未结束');
  assert(plain(request) && typeof request.sourceDocumentId === 'string', 'Invalid PES source identity');
  workspaceDocuments.assertRuntimeOwner(owner, request.sourceDocumentId);
}
handle('prepare-pes', (window, request) => {
  const owner = window.webContents.id;
  return pes.prepare(owner, request, () => assertPesOwner(owner, request));
});
handle('start-pes', (window, request) => {
  const owner = window.webContents.id;
  const beforeStart = () => assertPesOwner(owner, request);
  beforeStart();
  return pes.start(owner, request, beforeStart);
});
handle('stop-pes',(window,identity)=>pes.stop(window.webContents.id,identity));
handle('prepare-fingertip', (window, request) => {
  const owner = window.webContents.id;
  const assertCurrent = () => {
    assert(!maintenanceBusy && !quitting, 'PORTABLE_BUSY: 维护或退出操作尚未结束');
    assert(plain(request) && string(request.documentId), 'Invalid fingertip source identity');
    workspaceDocuments.assertRuntimeOwner(owner, request.documentId);
  };
  return fingertip.prepare(owner, request, assertCurrent);
});
handle('start-fingertip', (window, request) => {
  const owner = window.webContents.id;
  const assertCurrent = () => {
    assert(!maintenanceBusy && !quitting, 'PORTABLE_BUSY: 维护或退出操作尚未结束');
    assert(plain(request) && string(request.documentId), 'Invalid fingertip source identity');
    workspaceDocuments.assertRuntimeOwner(owner, request.documentId);
  };
  assertCurrent();
  return fingertip.start(owner, request, assertCurrent);
});
handle('step-fingertip', (window, identity, step) => fingertip.step(window.webContents.id, identity, step));
handle('finish-fingertip', (window, identity) => fingertip.stop(window.webContents.id, identity, true));
handle('stop-fingertip', (window, identity) => fingertip.stop(window.webContents.id, identity));
handle('retire-fingertip', (window, request) => {
  assert(plain(request) && Object.keys(request).length === 1 && string(request.documentId), 'Invalid fingertip source identity');
  const owner = window.webContents.id;
  workspaceDocuments.assertRuntimeOwner(owner, request.documentId);
  return fingertip.retire(owner, request.documentId).then(() => undefined);
});
handle('read-pes-path-record',(window,request)=>pes.readPathRecord(window.webContents.id,request));
handle('release-pes-path-records',(window,identity)=>pes.releasePathRecords(window.webContents.id,identity));
for (const [channel, host] of [['advanced-path', advancedPath], ['conformer-sampling', conformerSampling], ['aiss', aiss]]) {
  handle(`start-${channel}`, async (window, request, sessionId) => {
    const beforeStart = () => {
      assert(!maintenanceBusy && !quitting, 'PORTABLE_BUSY: 维护或退出操作尚未结束');
      assert(plain(request) && plain(request.stamp), 'Invalid advanced task source identity');
      workspaceDocuments.assertRuntimeOwner(window.webContents.id, request.stamp.documentId);
      if (channel === 'aiss' && Array.isArray(request.sources)) for (const source of request.sources) workspaceDocuments.assertRuntimeOwner(window.webContents.id, source?.stamp?.documentId);
      };
    beforeStart(); await readCpuResources(); beforeStart();
    const owner=window.webContents.id,projectId=channel==='conformer-sampling'?projectIPC.projectIdOf(owner):undefined;
    if(channel==='conformer-sampling')return host.start(owner, request, sessionId, beforeStart,{documentId:request.stamp.documentId,...(projectId?{projectId}:{})});
    return host.start(owner, request, sessionId, beforeStart);
  });
  handle(`command-${channel}`, (window, sessionId, command) => host.command(window.webContents.id, sessionId, command));
}
handle('read-xtb-electronic-artifacts', (window, artifactId) => xtbElectronicSources.read(window.webContents.id, artifactId));
handle('release-xtb-electronic-artifacts', (window, artifactId) => xtbElectronicSources.release(window.webContents.id, artifactId));
function publicMultiwfnBackend({configured,path,workDirectory,status,message,details,source,version,updateDate,licensePath}) {
  return {configured,path,workDirectory,status,message,details,source,version,updateDate,licensePath};
}
function broadcastMultiwfnBackend(snapshot) {
  const info=publicMultiwfnBackend(snapshot);
  for(const owner of windows.keys())try{sendAnalysisEvent(owner,'sciyue:multiwfn-configuration-changed',info);}catch{/* A closing subscriber cannot invalidate a saved setting. */}
  return info;
}
function assertMultiwfnSettingsOwner(owner) {
  ownerWindow(owner);
  assert(!maintenanceBusy && !quitting,'PORTABLE_BUSY: 应用正在维护或关闭');
}
async function mcpAuthorizedSettingsPath(owner, request, pathField, toolName, argumentName) {
  const value = request?.[pathField];
  const verify = () => {
    const operation = mcpHost.assertRequest(owner, request?.mcpRequestId);
    assert(operation.name === toolName && operation.arguments[argumentName] === value &&
      typeof value === 'string' && path.isAbsolute(value), 'ES_MCP_SCOPE: 配置路径须来自本次已授权的 ES 操作。');
  };
  verify();
  if (!isolatedIO) return value;
  const target = await testPath(value, true);
  verify();
  return target;
}
function broadcastGxtbBackend(info) {
  for(const owner of windows.keys())try{sendAnalysisEvent(owner,'sciyue:gxtb-configuration-changed',info);}catch{}
  return info;
}
handle('gxtb-backend-info',()=>gxtbBackend.info());
handle('grid-xtb-provider-info', async (window, method) => {
  const owner = window.webContents.id;
  assert(method === 'gfn2' || method === 'gxtb', 'Unsupported CUBE wavefunction provider');
  const runtime = await xtbRuntime({externalGxtb:gxtbBackend,packaged:app.isPackaged,resourcesPath:process.resourcesPath,
    appPath,method,operation:'singlepoint',periodic:false});
  ownerWindow(owner);
  const fingerprint = runtime.engineIdentity?.sha256;
  assert(typeof fingerprint === 'string' && /^[a-f0-9]{64}$/.test(fingerprint), 'Missing verified xTB runtime identity');
  return {fingerprint,version:runtime.version};
});
handle('set-gxtb-backend-path',async(window,value)=>{assertMultiwfnSettingsOwner(window.webContents.id);return broadcastGxtbBackend(await gxtbBackend.select(value));});
handle('choose-gxtb-backend',async window=>{
  assertMultiwfnSettingsOwner(window.webContents.id);
  const choice=await dialog.showOpenDialog(window,{title:'选择用户自备的 g-xTB 程序',properties:['openFile'],...(process.platform==='win32'?{filters:[{name:'g-xTB 程序',extensions:['exe']}]}:{})});
  assertMultiwfnSettingsOwner(window.webContents.id);
  if(choice.canceled||choice.filePaths.length!==1)return gxtbBackend.info();
  return broadcastGxtbBackend(await gxtbBackend.select(choice.filePaths[0]));
});
handle('detect-gxtb-backend',async window=>{assertMultiwfnSettingsOwner(window.webContents.id);return broadcastGxtbBackend(await gxtbBackend.detect());});
handle('open-gxtb-download',async window=>{assertMultiwfnSettingsOwner(window.webContents.id);await shell.openExternal(GXTB_DOWNLOAD_URL);return {opened:true};});
handle('read-net-models', (_event, options) => netRuntime.readModels({ verify: options?.verify !== false }));
handle('prewarm-net', (window, input) => netRuntime.prewarm(window.webContents.id, input));
fileChannels.add('import-net-model');
handle('import-net-model', async (window, input) => {
  const owner = window.webContents.id;
  assertMultiwfnSettingsOwner(owner);
  const asset = netRuntime.validateModelImport(input);
  if (input?.sourcePath !== undefined) {
    const sourcePath = await mcpAuthorizedSettingsPath(owner, input, 'sourcePath', 'net_model_import', 'sourcePath');
    const request = mcpHost.assertRequest(owner, input.mcpRequestId);
    assert(request.arguments.assetId === asset.assetId, 'ES_MCP_SCOPE: 权重须匹配本次已授权的 ES 操作。');
    return netRuntime.importModel({ assetId: asset.assetId, baseVersion: input.baseVersion, device:input.device, sourcePath });
  }
  const choice = await dialog.showOpenDialog(window, {
    title: `选择官方下载的 ${asset.label} 权重`, properties: ['openFile'],
    filters: [{name:'模型权重', extensions:['pt','pth','model','ckpt']},{name:'所有文件',extensions:['*']}],
  });
  assertMultiwfnSettingsOwner(owner);
  if (choice.canceled || choice.filePaths.length !== 1) return null;
  return netRuntime.importModel({ assetId: asset.assetId, baseVersion: input.baseVersion, device:input.device, sourcePath: choice.filePaths[0] });
});
handle('open-net-model-link', async (window, input) => {
  assertMultiwfnSettingsOwner(window.webContents.id);
  if (input?.kind==='download' || input?.kind==='folder') {
    const plan=await netInstaller.handle({action:'plan',assetId:input.assetId,device:input.device,mirror:input.mirror});
    if(input.kind==='download'){
      assert(plan.weight?.downloadUrl,'没有可用权重直链。');
      await shell.openExternal(plan.weight.downloadUrl);
    }else{
      assert(plan.weight?.installedPath,'此权重尚未安装。');
      shell.showItemInFolder(plan.weight.installedPath);
    }
  } else await shell.openExternal(netRuntime.modelLink(input));
});
handle('orbital-backend-info', async () => publicMultiwfnBackend(await orbitalBackend.info()));
handle('reset-orbital-backend', async window => {
  assertMultiwfnSettingsOwner(window.webContents.id);
  return broadcastMultiwfnBackend(await orbitalBackend.reset());
});
handle('open-bundled-multiwfn-license', async window => {
  ownerWindow(window.webContents.id);
  const file = await orbitalBackend.license();
  assert(file,'随包 Multiwfn 许可不可用。');
  const error = await shell.openPath(file);
  assert(!error,error);
});
handle('choose-orbital-backend', async (window, request) => {
  const owner=window.webContents.id;
  assertMultiwfnSettingsOwner(owner);
  if (request?.directory !== undefined) {
    const directory = await mcpAuthorizedSettingsPath(owner, request, 'directory', 'multiwfn_configure', 'programDirectory');
    return broadcastMultiwfnBackend(await orbitalBackend.select(directory));
  }
  const choice=await dialog.showOpenDialog(window,{title:'选择 Multiwfn 所在文件夹',properties:['openDirectory']});
  assertMultiwfnSettingsOwner(owner);
  if(choice.canceled||choice.filePaths.length!==1)return publicMultiwfnBackend(await orbitalBackend.info());
  return broadcastMultiwfnBackend(await orbitalBackend.select(choice.filePaths[0]));
});
handle('choose-multiwfn-work-directory', async (window, request) => {
  const owner=window.webContents.id;
  assertMultiwfnSettingsOwner(owner);
  let selected;
  if (request?.directory !== undefined) {
    selected = await mcpAuthorizedSettingsPath(owner, request, 'directory', 'multiwfn_configure', 'workDirectory');
  } else if(isolatedIO){
    const configured=(await readTestDialogConfig()).multiwfnWorkDirectory;
    if(configured)selected=await testPath(configured,true);
  }else{
    const choice=await dialog.showOpenDialog(window,{title:'选择 Multiwfn 临时运行目录',properties:['openDirectory']});
    if(!choice.canceled&&choice.filePaths.length===1)selected=choice.filePaths[0];
  }
  assertMultiwfnSettingsOwner(owner);
  if(!selected)return publicMultiwfnBackend(await orbitalBackend.info());
  return broadcastMultiwfnBackend(await orbitalBackend.selectWorkDirectory(selected));
});
handle('reset-multiwfn-work-directory', async window => {
  assertMultiwfnSettingsOwner(window.webContents.id);
  return broadcastMultiwfnBackend(await orbitalBackend.selectWorkDirectory(null));
});
handle('open-orbital-session', (window, request) => {
  assert(!maintenanceBusy, 'PORTABLE_BUSY: 请等待本机任务结束');
  return orbitals.open(window.webContents.id, request);
});
handle('open-xtb-orbital-session', async (window, artifactId, sessionId) => {
  const owner = window.webContents.id;
  orbitalSessionIdentity(sessionId);
  const current = () => { ownerWindow(owner); assert(!maintenanceBusy && !quitting, 'PORTABLE_BUSY: 请等待本机任务结束'); };
  current();
  // Only the host-owned retained artifact supplies bytes and electronic state.
  // The renderer cannot replace its text, expected charge, or source digest.
  const bundle = await xtbElectronicSources.read(owner, artifactId); current();
  const info = bundle.metadata, gxtb=info.method==='gxtb',source = bundle.files.find(file => file.role === (gxtb?'analysis-molden':'molden'));
  assert(source && info.engine === 'xtb' && ['gfn2','gxtb'].includes(info.method) && info.calculation === 'singlepoint' && info.converged === true && info.periodic === undefined, 'Invalid managed XTB orbital source');
  assert(Number.isSafeInteger(info.charge) && Number.isSafeInteger(info.uhf) && info.uhf >= 0 && Array.isArray(info.orderedAtoms) && info.orderedAtoms.length > 0, 'Invalid managed XTB electronic state');
  if(gxtb)assert(info.moldenConversion?.derivedSha256===source.sha256&&Array.isArray(info.moldenConversion.effectiveNuclearCharges),'Managed g-xTB conversion identity is missing');
  let opened = false;
  try {
    const metadata = await orbitals.open(owner, { sessionId, sourceId: `xtb-${bundle.artifactId}:molden`, name: source.name, text: source.text }); opened = true; current();
    const binding = await orbitals.bindTrustedSourceExpectation(owner, sessionId, { kind: gxtb?'generated-gxtb-sp':'generated-gfn2-sp', artifactId: bundle.artifactId, sourceSha256: source.sha256, charge: info.charge, uhf: info.uhf, atomElements: info.orderedAtoms.map(atom => atom.element),...(gxtb?{effectiveNuclearCharges:info.moldenConversion.effectiveNuclearCharges}:{}) });
    assert(binding.metadata.sourceId === metadata.sourceId && binding.metadata.sourceRevision === metadata.sourceRevision, 'Managed analysis binding changed the source identity');
    current(); return binding.metadata;
  } catch (error) {
    if (opened) await orbitals.command(owner, sessionId, { operation: 'close' }).catch(() => {});
    throw error;
  }
});
handle('plan-orbital-session', (window, sessionId, request) => { assert(!maintenanceBusy, 'PORTABLE_BUSY: 维护操作尚未结束'); return orbitals.plan(window.webContents.id, sessionId, request); });
handle('fork-orbital-session', (window, parentSessionId, instanceId) => { assert(!maintenanceBusy, 'PORTABLE_BUSY: 维护操作尚未结束'); return orbitals.forkSession(window.webContents.id, parentSessionId, instanceId); });
handle('close-orbital-session', (window, sessionId) => orbitals.command(window.webContents.id, sessionId, {operation:'close'}));
handle('orbital-resource-info', window => orbitals.resources(window.webContents.id));
handle('reserve-orbital-views', (window, sessionId, viewCount) => { assert(!maintenanceBusy, 'PORTABLE_BUSY: 维护操作尚未结束'); return orbitals.reserveViews(window.webContents.id, sessionId, viewCount); });
handle('command-orbitals', (window, sessionId, request, progressIdentity) => { assert(!maintenanceBusy, 'PORTABLE_BUSY: 维护操作尚未结束'); return orbitals.command(window.webContents.id, sessionId, request, progressIdentity); });
handle('read-orbital-field', (window, sessionId, key) => orbitals.field(window.webContents.id, sessionId, key));
handle('export-orbital-cube', (window, sessionId, key) => orbitals.cube(window.webContents.id, sessionId, key));
fileChannels.add('save-orbital-cube');
handle('save-orbital-cube',(window,sessionId,key)=>orbitals.cube(window.webContents.id,sessionId,key,{stream:true}).then(payload=>saveSurfaceCube(window,payload)));
handle('analyze-wavefunction', (window, sessionId, request, progressIdentity) => { assert(!maintenanceBusy, 'PORTABLE_BUSY: 维护操作尚未结束'); return orbitals.analyze(window.webContents.id, sessionId, request, progressIdentity); });
handle('cancel-wavefunction-analysis', (window, sessionId) => orbitals.cancelAnalysis(window.webContents.id, sessionId));

function assertSurfaceOperation(owner, request) {
  assert(!maintenanceBusy && !quitting, 'PORTABLE_BUSY: 维护或退出操作尚未结束'); ownerWindow(owner);
  assert(plain(request) && plain(request.stamp), 'Invalid surface request stamp');
  if (request.stamp.documentId !== undefined) workspaceDocuments.assertRuntimeOwner(owner, request.stamp.documentId);
}
const multiwfnOpenKey=(owner,family,id)=>JSON.stringify([owner,family,id]);
function openMultiwfnSession(owner,family,id,{sources,sourceRequest,host,openHost}) {
  assert(string(id,200),'Invalid Multiwfn opening session identity');
  const key=multiwfnOpenKey(owner,family,id);
  assert(!multiwfnOpenings.has(key),'Multiwfn session already opening');
  const controller=new AbortController(),opening={owner,family,controller};
  multiwfnOpenings.set(key,opening);
  return opening.task=(async()=>{
    let sourceReady=false, opened=false;
    try{
      const trusted=sources?await sources.open(owner,sourceRequest,{signal:controller.signal}):sourceRequest;
      sourceReady=Boolean(sources);
      controller.signal.throwIfAborted();
      ownerWindow(owner);
      assert(!maintenanceBusy&&!quitting,'MULTIWFN_OPEN_CANCELLED: 应用正在维护或关闭');
      opening.host=host();
      const result=await openHost(opening.host,trusted);
      opened=true;
      controller.signal.throwIfAborted();
      ownerWindow(owner);
      return result;
    }catch(error){
      if(error?.cleanupError)opening.cleanupError=error.cleanupError;
      try{
        if(opened)await opening.host.closeSession(owner,id);
        if(sourceReady)await sources.closeSession(owner,id);
      }catch(cleanupError){
        opening.cleanupError=cleanupError;
        if(error instanceof Error)error.message+='\n清理：'+cleanupError.message;
      }
      throw error;
    }finally{multiwfnOpenings.delete(key);}
  })();
}
async function cancelMultiwfnOpening(opening,id) {
  opening.controller.abort(new Error('MULTIWFN_OPEN_CANCELLED: 已取消准备分析来源'));
  try{
    if(opening.host){
      if(opening.family==='excitation'||opening.family==='reactivity')opening.host.assertFamily(opening.owner,id,opening.family,true);
      await opening.host.cancel(opening.owner,id);
    }
  }
  finally{await opening.task.catch(()=>{});}
  if(opening.cleanupError)throw opening.cleanupError;
  return {cancelled:true,nativeSettled:true,activeOperationPending:false,settlement:'cancelled-before-start'};
}
handle('surface-capabilities', (window, sessionId) => surfaces().capabilities(window.webContents.id, sessionId));
handle('open-surface-session', async (window, request) => {
  const owner = window.webContents.id; assert(!maintenanceBusy && !quitting, 'PORTABLE_BUSY: 请等待本机任务结束');
  if (request?.source?.context?.documentId !== undefined) workspaceDocuments.assertRuntimeOwner(owner, request.source.context.documentId);
  return openMultiwfnSession(owner,'surface',request?.sessionId,{
    sources:surfaceSources,sourceRequest:request,host:surfaces,openHost:(service,trusted)=>service.open(owner,trusted),
  });
});
fileChannels.add('open-grid-generation');
managedResultChannels.add('generate-grid-cubes');
managedResultChannels.add('analyze-grid-basins');
managedResultChannels.add('analyze-grid-topology');
handle('open-grid-generation', async (window, request) => {
  const owner = window.webContents.id;
  assert(!maintenanceBusy && !quitting, 'PORTABLE_BUSY: 请等待本机任务结束');
  assert(plain(request) && plain(request.source) && ['wavefunction','structure','density-cube'].includes(request.source.kind), 'Invalid Cube generation source');
  if (request.source.context?.documentId !== undefined) workspaceDocuments.assertRuntimeOwner(owner, request.source.context.documentId);
  if (request.source.kind === 'structure') {
    const { atoms, cell, context } = request.source;
    return openMultiwfnSession(owner,'surface',request.sessionId,{
      sourceRequest:{ sessionId:request.sessionId, kind:'grid-structure', atoms, cell, context },
      host:surfaces, openHost:(service, trusted)=>service.open(owner,trusted),
    });
  }
  if(request.source.kind==='density-cube'){
    const {sourceToken,sourceRevision,name,context,partitionFunction,coordinateUnit}=request.source;
    assert(Object.keys(request.source).every(key=>['kind','sourceToken','sourceRevision','name','context','partitionFunction','coordinateUnit'].includes(key))&&
      string(sourceToken,256)&&typeof sourceRevision==='string'&&/^[a-f0-9]{64}$/.test(sourceRevision)&&
      string(name,256)&&/\.cube?$/i.test(name)&&['electron-density','elf'].includes(partitionFunction)&&
      ['bohr','angstrom'].includes(coordinateUnit), 'Invalid owned basin Cube source');
    return openMultiwfnSession(owner,'surface',request.sessionId,{
      sources:surfaceSources,sourceRequest:{ sessionId:request.sessionId,
        source:{kind:'basin-cube',sourceToken,sourceRevision,context} },
      host:surfaces,openHost:(service,trusted)=>service.open(owner,{...trusted,kind:'grid-basin-cube',partitionFunction,coordinateUnit}),
    });
  }
  return openMultiwfnSession(owner,'surface',request.sessionId,{
    sources:surfaceSources, sourceRequest:request, host:surfaces,
    openHost:(service,trusted)=>service.open(owner,{...trusted,kind:'grid-wavefunction',sourceName:request.source.name}),
  });
});
handle('generate-grid-cubes', (window, sessionId, request) => {
  assertSurfaceOperation(window.webContents.id, request);
  return surfaces().generateGrid(window.webContents.id, sessionId, request);
});
for (const [channel, operation] of [['analyze-grid-basins','analyzeGridBasins'], ['analyze-grid-topology','analyzeGridTopology']])
  handle(channel,(window,sessionId,request)=>{
    assertSurfaceOperation(window.webContents.id,request);
    return surfaces()[operation](window.webContents.id,sessionId,request);
  });
handle('open-hirshfeld-session', async (window, request) => {
  const owner = window.webContents.id;
  assert(!maintenanceBusy && !quitting, 'PORTABLE_BUSY: 请等待本机任务结束');
  assert(plain(request) && Object.keys(request).every(key => ['sessionId', 'source', 'resources'].includes(key)) && plain(request.source) && request.source.kind === 'hirshfeld-cluster', 'Invalid Hirshfeld cluster source');
  if (request.source.context?.documentId !== undefined) workspaceDocuments.assertRuntimeOwner(owner, request.source.context.documentId);
  return openMultiwfnSession(owner,'surface',request.sessionId,{
    sourceRequest:{...request.source,sessionId:request.sessionId},host:surfaces,
    openHost:(service,trusted)=>service.open(owner,trusted,request.resources),
  });
});
for (const [channel, operation] of [['analyze-hirshfeld', 'hirshfeldAnalyze'], ['restore-hirshfeld-fields', 'hirshfeldRestore']]) handle(channel, (window, sessionId, request) => { assertSurfaceOperation(window.webContents.id, request); return surfaces()[operation](window.webContents.id, sessionId, request); });
for (const [channel, operation] of [['analyze-surface', 'analyze'], ['surface-region', 'region'], ['generate-surface', 'generate'], ['surface-distribution', 'distribution']]) handle(channel, (window, sessionId, request) => { assertSurfaceOperation(window.webContents.id, request); return surfaces()[operation](window.webContents.id, sessionId, request); });
handle('surface-restore-fields', (window, sessionId, request) => { assertSurfaceOperation(window.webContents.id, request); assert(string(request.generationId, 256), 'Invalid generated surface artifact identity'); return surfaces().restoreFields(window.webContents.id, sessionId, request); });
handle('cancel-surface', async (window,sessionId) => {
  const owner=window.webContents.id,opening=multiwfnOpenings.get(multiwfnOpenKey(owner,'surface',sessionId));
  if(opening)return cancelMultiwfnOpening(opening,sessionId);
  await surfaceHost.current()?.cancel(owner,sessionId);
  return {cancelled:true};
});
handle('close-surface-session', async (window,sessionId) => {
  const owner=window.webContents.id,opening=multiwfnOpenings.get(multiwfnOpenKey(owner,'surface',sessionId));
  if(opening)await cancelMultiwfnOpening(opening,sessionId);
  await surfaceHost.current()?.closeSession(owner,sessionId);
  await surfaceSources.closeSession(owner,sessionId);
  return {closed:true};
});
handle('open-interaction-session', async (window, request) => {
  const owner = window.webContents.id;
  assert(!maintenanceBusy && !quitting, 'PORTABLE_BUSY: 请等待本机任务结束');
  assert(plain(request) && plain(request.source) && ['wavefunction', 'structure'].includes(request.source.kind), 'Invalid interaction source');
  if (request.source.context?.documentId !== undefined) workspaceDocuments.assertRuntimeOwner(owner, request.source.context.documentId);
  const wavefunction=request.source.kind==='wavefunction';
  return openMultiwfnSession(owner,'interaction',request.sessionId,{
    sources:wavefunction?interactionSources:undefined,
    sourceRequest:wavefunction?request:{sessionId:request.sessionId,kind:'structure',structure:request.source.structure,context:request.source.context},
    host:interactions,openHost:(service,trusted)=>service.open(owner,trusted),
  });
});
for (const [channel, operation] of [['generate-interaction', 'generate'], ['interaction-contributions', 'contributions'], ['restore-interaction-fields', 'restoreFields']]) handle(channel, (window, sessionId, request) => { assertSurfaceOperation(window.webContents.id, request); return interactions()[operation](window.webContents.id, sessionId, request); });
handle('cancel-interaction', (window,sessionId) => {
  const owner=window.webContents.id,opening=multiwfnOpenings.get(multiwfnOpenKey(owner,'interaction',sessionId));
  return opening?cancelMultiwfnOpening(opening,sessionId):
    interactionHost.current()?.cancel(owner,sessionId)??{cancelled:true,nativeSettled:true,activeOperationPending:false};
});
handle('close-interaction-session', async (window,sessionId) => {
  const owner=window.webContents.id,opening=multiwfnOpenings.get(multiwfnOpenKey(owner,'interaction',sessionId));
  if(opening)await cancelMultiwfnOpening(opening,sessionId);
  const result=await interactionHost.current()?.closeSession(owner,sessionId);
  await interactionSources.closeSession(owner,sessionId);
  return result??{sessionId,status:'closed'};
});
for (const family of ['excitation', 'reactivity']) {
  const sources = family === 'excitation' ? excitationSources : reactivitySources;
  handle('open-' + family + '-session', async (window, request) => {
    const owner = window.webContents.id;
    assert(!maintenanceBusy && !quitting, 'PORTABLE_BUSY: 请等待本机任务结束');
    assert(plain(request) && Object.keys(request).every(key => ['sessionId', 'source', ...(family === 'excitation' ? ['output'] : [])].includes(key)) && plain(request.source) && request.source.kind === 'wavefunction', 'Invalid electronic source request');
    const { orbitalRepresentation, orbitalRepresentationEvidence, ...source } = request.source;
    assert(family === 'reactivity' || orbitalRepresentation === undefined && orbitalRepresentationEvidence === undefined, 'Invalid excitation source metadata');
    if (orbitalRepresentation !== undefined) assert(['canonical', 'natural', 'localized', 'nto', 'unknown'].includes(orbitalRepresentation) && (orbitalRepresentationEvidence === undefined || string(orbitalRepresentationEvidence, 4096)), 'Invalid orbital representation evidence');
    if (source.context?.documentId !== undefined) workspaceDocuments.assertRuntimeOwner(owner, source.context.documentId);
    return openMultiwfnSession(owner,family,request.sessionId,{
      sources,sourceRequest:{sessionId:request.sessionId,source},host:electronicAnalyses,
      openHost:(service,trusted)=>service.open(owner,{...trusted,family,name:source.name,output:request.output,orbitalRepresentation,orbitalRepresentationEvidence}),
    });
  });
  const checked = (window, sessionId, request) => { assertSurfaceOperation(window.webContents.id, request); electronicAnalyses().assertFamily(window.webContents.id, sessionId, family); };
  handle(family === 'excitation' ? 'run-excitation' : 'analyze-reactivity', (window, sessionId, request) => { checked(window, sessionId, request); return electronicAnalyses().run(window.webContents.id, sessionId, request); });
  handle('cancel-' + family, (window,sessionId) => {
    const owner=window.webContents.id,opening=multiwfnOpenings.get(multiwfnOpenKey(owner,family,sessionId));
    if(opening)return cancelMultiwfnOpening(opening,sessionId);
    const service=electronicHost.current();
    service?.assertFamily(owner,sessionId,family,true);
    return service?.cancel(owner,sessionId)??{cancelled:true,nativeSettled:true,activeOperationPending:false,settlement:'not-started'};
  });
  handle('close-' + family + '-session', async (window,sessionId) => {
    const owner=window.webContents.id,opening=multiwfnOpenings.get(multiwfnOpenKey(owner,family,sessionId));
    if(opening)await cancelMultiwfnOpening(opening,sessionId);
    const service=electronicHost.current();
    service?.assertFamily(owner,sessionId,family,true);
    const result=await service?.closeSession(owner,sessionId);
    await sources.closeSession(owner,sessionId);
    return result??{sessionId,status:'closed'};
  });
}
handle('restore-excitation-fields', (window, sessionId, request) => { assertSurfaceOperation(window.webContents.id, request); electronicAnalyses().assertFamily(window.webContents.id, sessionId, 'excitation'); return electronicAnalyses().restoreFields(window.webContents.id, sessionId, request); });
handle('export-excitation-cube', async (window, sessionId, request) => { assertSurfaceOperation(window.webContents.id, request); electronicAnalyses().assertFamily(window.webContents.id, sessionId, 'excitation'); const result = await saveSurfaceCube(window, await electronicAnalyses().exportCube(window.webContents.id, sessionId, request)); return { saved: !result.cancelled, ...result }; });
handle('release-surface-cube', (window, token) => surfaceSources.release(window.webContents.id, token));
handle('register-surface-cube', (window, request) => surfaceSources.register(window.webContents.id, request));
handle('read-registered-surface-cube', (window, token) => surfaceSources.read(window.webContents.id, token));
for (const channel of ['register-surface-cube-asset','describe-registered-surface-cube','read-registered-surface-cube-page','save-owned-surface-cube']) fileChannels.add(channel);
for (const channel of ['register-surface-cube-asset','describe-registered-surface-cube']) managedResultChannels.add(channel);
handle('register-surface-cube-asset', async (window, request) => {
  assert(plain(request) && Object.keys(request).every(key=>['name','assetId','sourceRevision'].includes(key)), 'Invalid Cube binary source');
  const owner = window.webContents.id, lease = await binaryAssets.takeOwned(owner, request.assetId);
  try { return await surfaceSources.registerAsset(owner, request, lease); }
  catch (error) { await lease.close(); throw error; }
});
handle('describe-registered-surface-cube',(window,token)=>surfaceSources.describe(window.webContents.id,token));
handle('read-registered-surface-cube-page',(window,token,offset,length)=>surfaceSources.readPage(window.webContents.id,token,offset,length));
handle('import-surface-cube', async (window, selected) => {
  const owner = window.webContents.id;
  if (selected === undefined) {
    if (isolatedIO) { const config = await readTestDialogConfig(); selected = config.openFiles?.[0] ? await testPath(config.openFiles[0], true) : null; }
    else { const choice = await dialog.showOpenDialog(window, { title: '导入 Cube', properties: ['openFile'], filters: [{ name: 'Cube', extensions: ['cube', 'cub'] }] }); selected = choice.canceled ? null : choice.filePaths[0]; }
  }
  ownerWindow(owner); if (!selected) return null;
  assert(string(selected, 4096) && path.isAbsolute(selected) && /\.(cube|cub)$/i.test(selected), 'Invalid selected Cube path');
  const [source] = await launchSources.open(owner, [selected]);
  try {
    ownerWindow(owner);
    return await surfaceSources.registerFile(owner, selected, source.token);
  } finally {
    await launchSources.close(owner, source.token);
  }
});
function cubePublicationSource(value) {
  if (value.file) return { ...value.file, chunks: fileChunks(value.file) };
  assert(typeof value.text === 'string', 'Invalid completed Cube export');
  const bytes = Buffer.from(value.text, 'utf8');
  return { bytesLength:bytes.byteLength, chunks:[bytes] };
}
const cubePublications = new Map();
function serializeCubePublication(selected, publish) {
  const resolved = path.resolve(selected);
  const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const publication = (cubePublications.get(key) ?? Promise.resolve()).catch(() => {}).then(publish);
  cubePublications.set(key, publication);
  return publication.finally(() => { if (cubePublications.get(key) === publication) cubePublications.delete(key); });
}
async function saveSurfaceCube(window, payload, destination) {
  try { return await publishSurfaceCube(window,payload,destination); }
  finally {
    const files = [payload?.file,payload?.domain?.file].filter(file=>typeof file?.cleanup==='function');
    for (const file of files) try { await file.cleanup(); } catch (error) { logEvent('warning','CUBE_EXPORT_SOURCE_CLOSE_FAILED',error.message); }
  }
}
async function publishSurfaceCube(window, payload, destination) {
  const owner = window.webContents.id;
  const active = () => { ownerWindow(owner); destination?.active(); };
  assert(plain(payload) && string(payload.name, 256) && !/[\\/]/.test(payload.name) && (typeof payload.text === 'string' || plain(payload.file)), 'Invalid completed Cube export');
  if (payload.domain) {
    assert(plain(payload.domain) && (typeof payload.domain.text === 'string' || plain(payload.domain.file)), 'Invalid Cube domain export');
    if (typeof payload.text === 'string' && typeof payload.domain.text === 'string') await surfaceSources.rememberDomain(payload.text, payload.domain.text);
  }
  let selected, confirmed;
  if (destination) { active(); selected = destination.destination; confirmed = destination.overwrite; }
  else if (isolatedIO) { const config = await readTestDialogConfig(); if (!config.savePath) return { cancelled: true }; selected = await testPath(config.savePath, false); confirmed = config.confirmOverwrite === true; }
  else { const choice = await dialog.showSaveDialog(window, { title: '导出 Cube', defaultPath: portableExportPath(payload.name), filters: [{ name: 'Cube', extensions: ['cube'] }], properties: ['showOverwriteConfirmation'] }); if (choice.canceled || !choice.filePath) return { cancelled: true }; selected = choice.filePath; confirmed = true; }
  if (!destination && !path.extname(selected)) selected += '.cube';
  assert(/\.(cube|cub)$/i.test(selected), 'Cube export requires a .cube or .cub filename');
  const publication = serializeCubePublication(selected, async () => {
  const outputs = [{ path: selected, value: payload }, ...(payload.domain ? [{ path: selected + '.sciyue-domain.json', value: payload.domain }] : [])];
  for (const output of outputs) { active(); assertUnmanagedDestination(output.path, exportRoots()); surfaceSources.assertExport(owner, output.path); output.parent = await directoryIdentity(path.dirname(output.path)); output.previous = await currentStreamFile(output.path); assert(!output.previous || confirmed, 'Existing export requires overwrite confirmation'); }
  if (outputs[1]?.previous && !destination && !isolatedIO) { const answer = await dialog.showMessageBox(window, { type: 'question', title: '替换 Cube 域记录', message: '同名的 Cube 域记录已存在，是否替换？', buttons: ['替换', '取消'], defaultId: 1, cancelId: 1 }); ownerWindow(owner); if (answer.response !== 0) return { cancelled: true }; }
  active(); assert(!quitting, 'Application closing');
  // After accepting the complete publication, renderer loss/quit must not
  // interrupt the second file. The global file-operation settle owns its life.
  try {
    for (const output of [...outputs].reverse()) {
      assertUnmanagedDestination(output.path, exportRoots());
      surfaceSources.assertExport(owner, output.path);
      try { output.saved = await atomicWriteStream(output.path,cubePublicationSource(output.value),output.previous,output.parent); }
      catch (error) { if (error.publicationPerformed) output.published = true; throw error; }
    }
  } catch (error) {
    const publishedFiles = outputs.filter(output => output.saved || output.published).map(output => ({
      path: output.path, verified: Boolean(output.saved),
      ...(output.saved ? { bytes: output.saved.bytesLength, sha256: output.saved.sha256 } : {}),
    }));
    if (publishedFiles.length) {
      error.publicationPerformed = true;
      error.publishedFiles = publishedFiles;
      error.message = 'Cube/域记录保存未全部确认，请核对已发布成员。' + error.message;
    }
    throw error;
  }
  return { cancelled: false, path: selected, ...(payload.domain ? { domainPath: outputs[1].path } : {}),
    ...(destination ? { written: true, bytes: outputs[0].saved.bytesLength, sha256: outputs[0].saved.sha256,
      ...(payload.domain ? { domainBytes: outputs[1].saved.bytesLength, domainSha256: outputs[1].saved.sha256 } : {}) } : {}) };
  });
  return trackFileWrite(publication);
}
async function verifyMcpCubeDomain(cube, domain) {
  const expected = Buffer.from(`{"schema":"sciyue-surface-domain/v1","sourceRevision":"${cube.sha256}",`);
  const header = Buffer.alloc(expected.length);
  let read = 0;
  for await (const bytes of fileChunks(domain)) {
    const copied = bytes.copy(header, read, 0, Math.min(bytes.length, header.length - read));
    read += copied;
    if (read === header.length) break;
  }
  assert(read === header.length && header.equals(expected), 'Cube domain does not bind the actual exported Cube SHA-256');
}
async function saveOwnedSurfaceCube(window, request, destination) {
  assert(plain(request) && Object.keys(request).every(key=>['name','assetId','domainAssetId'].includes(key)), 'Invalid Cube export request');
  const owner = window.webContents.id, leases = [];
  async function take(id) {
    destination?.active();
    const lease = await binaryAssets.takeOwned(owner,id); leases.push(lease);
    const file = await describeFile(lease.path);
    assert(file.parent === lease.parent && file.bytesLength === lease.bytesLength, 'Cube export asset changed');
    return { ...file, sha256:lease.sha256 };
  }
  try {
    const file = await take(request.assetId);
    const domain = request.domainAssetId ? { file:await take(request.domainAssetId) } : undefined;
    if (destination && domain) await verifyMcpCubeDomain(file, domain.file);
    return await saveSurfaceCube(window,{name:request.name,file,domain},destination);
  } finally {
    const closed = await Promise.allSettled(leases.map(lease=>lease.close()));
    for (const result of closed) if (result.status === 'rejected') logEvent('warning','CUBE_EXPORT_SOURCE_CLOSE_FAILED',result.reason.message);
  }
}
handle('save-owned-surface-cube', (window, request) => saveOwnedSurfaceCube(window, request));
handle('export-surface-cube', async (window, sessionId, request) => saveSurfaceCube(window, await surfaces().exportCube(window.webContents.id, sessionId, request)));
handle('export-hirshfeld-cube', async (window, sessionId, request) => {
  assertSurfaceOperation(window.webContents.id, request);
  const result = await saveSurfaceCube(window, await surfaces().hirshfeldExport(window.webContents.id, sessionId, request));
  return { saved: !result.cancelled, cancelled: result.cancelled };
});
handle('export-interaction-cube', async (window, sessionId, request) => {
  assertSurfaceOperation(window.webContents.id, request);
  const result = await saveSurfaceCube(window, await interactions().exportCube(window.webContents.id, sessionId, request));
  return { saved: !result.cancelled, cancelled: result.cancelled };
});
handle('export-registered-surface-cube', async (window, request) => saveSurfaceCube(window, await surfaceSources.exportRegistered(window.webContents.id, request,{stream:true})));

if (ownsProfile) app.whenReady().then(async () => {
  if (quitting) return;
  void ocrInstaller.cleanIdle().catch(() => logEvent('warning','OCR_CLEANUP_PENDING'));

  if (installedLayout) {
    await v221Migration.finishBrowserPreferences({WebContentsView, session});
    const pendingMigration = v221Migration.startInstallerImport().catch(error => logEvent('warning','V221_MIGRATION_PENDING',{message:error.message}));
    pendingFileOperations.add(pendingMigration);
    void pendingMigration.finally(() => pendingFileOperations.delete(pendingMigration));
  }
  if (!development) {
    const distRoot = await fs.realpath(path.join(appPath, 'dist'));
    protocol.handle('app', async request => {
      try {
        const url = new URL(request.url); assert(allowedURL(request.url, false));
        const decoded = decodeURIComponent(url.pathname);
        assert(!decoded.includes('\0') && !decoded.includes('\\'));
        const asset = path.resolve(distRoot, `.${decoded === '/' ? '/index.html' : decoded}`);
        assert(within(distRoot, asset));
        const actual = await fs.realpath(asset); assert(within(distRoot, actual));
        const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.wasm': 'application/wasm', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.woff': 'font/woff' };
        const headers = new Headers({ 'Content-Type': types[path.extname(actual)] || 'application/octet-stream' });
        headers.set('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; frame-src 'self'; object-src 'none'; base-uri 'self'; form-action 'none'");
        headers.set('X-Content-Type-Options', 'nosniff');
        return new Response(await fs.readFile(actual), { status: 200, headers });
      } catch { return new Response('Asset unavailable', { status: 404 }); }
    });
  }
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.on('will-download', (_event, item, contents) => {
    if (!portableProfile || !contents || contents.isDestroyed() || !allowedURL(contents.getURL(), development)) return;
    if (!item.getURL().startsWith('blob:') || typeof item.setSaveDialogOptions !== 'function') return;
    item.setSaveDialogOptions({ title: '导出文件', defaultPath: portableExportPath(item.getFilename()),
      properties: ['showOverwriteConfirmation'] });
  });
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    let allowed = allowedURL(details.url, development) || details.url.startsWith('blob:') || details.url.startsWith('data:');
    if (development && details.url.startsWith('ws://127.0.0.1:4181/')) allowed = true;
    callback({ cancel: !allowed });
  });
  if (quitting) return;
  await taskCache.prepareOwner?.();
  if (quitting) return;
  const initialWindow = createModelWindow(undefined, undefined, { inactive: process.argv.includes(MCP_CONNECT_LAUNCH) });
  void mcpHost.start();
  const initializeTaskCache = taskCache.ready().catch(error => logEvent('warning', 'TASK_CACHE_INIT_PENDING', {message:error.message}));
  pendingFileOperations.add(initializeTaskCache);
  void initializeTaskCache.finally(() => pendingFileOperations.delete(initializeTaskCache));
  initialWindow.webContents.once('did-finish-load', () => {
    if (quitting || initialWindow.isDestroyed()) return;
    netInstaller.prepareMigratedBytecode?.();
    scheduleIdlePrewarm(initialWindow, () => {
      if (quitting || initialWindow.isDestroyed()) return;
      void Promise.resolve().then(() => pes.prewarm()).catch(error => logEvent('warning', 'PES_PREWARM_PENDING', {message:error.message}));
    });
  });
  hostWindowsReady = true;
  if (mcpPreferences.read().enabled) {
    await mcpLiveHost.start()
      .then(session => mcpPreferences.write({ enabled: true, port: session.port, token: session.token }))
      .catch(error => console.warn('MCP_LIVE_HOST_START_FAILED', error.message));
  } else if (!mcpPreferences.read().token) {
    await mcpPreferences.write({ token: mcpLiveHost.getToken() }).catch(() => {});
  }
  pendingNetInstall ??= netInstallArgument(process.argv);
  runNetInstallArgument();
  const initialLaunch = readLaunchRequest(process.argv, process.cwd?.() || appPath);
  if (initialLaunch.paths.length || initialLaunch.error) enqueueLaunch(initialWindow, initialLaunch);
  logEvent('info', 'PORTABLE_HOST_READY');
  // Electron always exposes Menu; older instance-private unit fixtures may omit it.
  if (Menu) workbenchMenu = installWorkbenchMenu({ Menu, MenuItem, BrowserWindow, windows, development, requestProjectAction, requestFileAction: requestWorkbenchFileAction, requestCitations, canFileAction: canWorkbenchFileAction, requestQuit: () => windowClosePolicy.requestQuit(), isClosing: () => quitting });
  while (pendingModelWindows > 0) { pendingModelWindows--; createModelWindow(); }
  for (const request of pendingFileLaunches.splice(0)) enqueueLaunch(createModelWindow(), request);
}).catch(error => { console.error(error); app.exit(1); });
app.on('window-all-closed', () => app.quit());
let quitFinalized = false, closingTask = null;
app.on('before-quit', event => {
  if (forcingExit) { event?.preventDefault?.(); return; }
  if (quitFinalized) return;
  if (!windowClosePolicy.isQuitApproved()) { event?.preventDefault?.(); windowClosePolicy.requestQuit(); return; }
  event?.preventDefault?.(); if (closingTask) return;
  quitting = true;
  void mcpLiveHost.dispose();
  interruptAutoMaintenance();
  v221Migration.cancel?.();
  ocrInstaller.cancel?.();
  nativeProcesses.closeAdmission?.(); frontendWorkAdmission.closeAdmission(); analysisWindows.dispose(); workspaceDocuments.dispose(); clearInterval(expireFileStreams);
  const mcpClosing = mcpHost.close();
  const mcpPanelClosing = Promise.resolve().then(() => mcpAgentPanel.close());
  refreshNativeMenu(); windowClosePolicy.beginShutdown();
  for (const controller of runtimeChecks.values()) controller.abort();
  conformerBatchDisposal=conformerBatch.dispose();void conformerBatchDisposal.catch(()=>{});
  multiwfnScheduler.dispose(); calculationScheduler.dispose(); dynamics.dispose(); xtb.dispose(); advancedPath.dispose(); pes.dispose(); conformerSampling.dispose(); ocr.dispose(); aiss.dispose(); orbitals.dispose(); empiricalChemistry.dispose(); crystalModeling.dispose();
  fingertip.dispose();
  const netClosing = netRuntime.close();
  for (const host of multiwfnAnalysisHosts) host.current()?.dispose();
  for (const job of jobs.values()) job.abort('CHEMISTRY_CANCELLED: 应用退出');
  let nativeCloseUnconfirmed = false;
  closingTask = (async () => {
    const graceful = () => { assert(!forcingExit, 'APPLICATION_FORCE_EXIT: unfinished source and storage material retained'); };
    // Independent drains start together. A failed component still joins every
    // other component; source reclamation below retains its producer gate.
    const settleGroup = entries => Promise.allSettled(entries.map(([, settle]) => Promise.resolve().then(() => { graceful(); return settle(); }))).then(results => {
      for (let index = 0; index < results.length; index++) if (results[index].status === 'rejected') {
        const code = `PORTABLE_${entries[index][0]}_CLOSE_FAILED`; logEvent('warning', code); console.warn(code);
      }
      return results;
    });
    const settleOwnerCloses = async tasks => {
      const results = await Promise.allSettled([...tasks]);
      assert(results.every(result => result.status === 'fulfilled'), 'OWNER_SOURCE_CLOSE_UNCONFIRMED');
    };
    const hostEntries = [
      ['ORBITAL', () => orbitals.settle()], ['XTB', () => xtb.settle()], ['ADVANCED_PATH', () => advancedPath.settle()], ['PES', () => pes.settle()],
      ['FINGERTIP', () => fingertip.settle()],
      ['CONFORMER_BATCH', () => conformerBatchDisposal??conformerBatch.settle()],
      ['SAMPLING', () => conformerSampling.settle()], ['OCR', () => ocr.settle()], ['AISS', () => aiss.settle()], ['EMPIRICAL', () => empiricalChemistry.settle()],
      ['CRYSTAL', () => crystalModeling.settle()],
      ['DYNAMICS', () => dynamics.settle()], ['NET', () => netClosing],
      ...multiwfnAnalysisHosts.map(host => [host.label, () => host.current()?.settle()]),
    ];
    windowClosePolicy.shutdownPhase('native-and-storage');
    const childrenSettled = (async () => {
      if (await nativeProcesses.waitClosed(6000)) return true;
      if (forcingExit) return false;
      logEvent('warning', 'PORTABLE_NATIVE_FORCE_CLOSE');
      const owned = nativeProcesses.forceTerminateRemaining((pid, error) => {
        void closeDiagnostics.record('native-force-stop-error', { owned: [pid], error: String(error?.message ?? error) });
      });
      const closed = await nativeProcesses.waitClosed(2000);
      nativeCloseUnconfirmed = !closed;
      void closeDiagnostics.record(closed ? 'native-force-closed' : 'native-force-close-unconfirmed', {
        owned, remaining: closed ? [] : nativeProcesses.count(),
      });
      return closed;
    })();
    // Some hosts enqueue final source/job cleanup from their child's close
    // callback. Begin their drains after that callback, while writes can still
    // settle independently, so an initially empty cleanup set is not mistaken
    // for completion.
    const hostsSettled = childrenSettled.then(closed => closed ? settleGroup(hostEntries) : []).finally(refreshNativeCloseItems);
    const finishShutdownFiles = async () => {
      windowClosePolicy.shutdownPhase('final-log');
      await closeDiagnostics.flush(); await portableLog?.flush(); await portableLog?.close();
    };
    const settleStorage = steps => Promise.allSettled(steps.map(settle => Promise.resolve().then(settle).finally(refreshNativeCloseItems)));
    let writesPending = true;
    const writesSettled = settleStorage([
      () => mcpClosing, () => personalFragments.settle(), () => workbenchPreferences.settle(),
      () => modelDisplayPreferences.settle(), () => surfaceDisplayPreferences.settle(),
      () => modelHoldKeyPreferences.settle(), () => computeResources.settle(), () => firstRunLicense.settle(),
      () => Promise.allSettled([...pendingFileWrites]),
    ]).finally(() => { writesPending = false; });
    // Close notifications stop admission and cancel component transactions.
    // Their drains can depend on the same missing native close receipt.
    const producerDrains = settleStorage([
      () => mcpPanelClosing, () => netInstaller.close(),
      async () => { try { await v221Migration.close(); } finally { await ocrInstaller.close(); } },
      closePesRuntimeResolver, closeCpuResources, () => portableServices?.settle(),
      () => Promise.allSettled([...pendingFileOperations]),
    ]);
    const storageSettled = childrenSettled.then(async closed => {
      if (!closed) return writesSettled;
      const sourceDrains = settleStorage([
        () => fileReader.dispose(), () => binaryAssets.dispose(),
        async () => { await taskSystem.dispose(); await launchImports.dispose(); },
      ]);
      return (await Promise.all([writesSettled, producerDrains, sourceDrains])).flat();
    });
    let timeout;
    let storageResults = await Promise.race([
      storageSettled,
      new Promise(resolve => { timeout = setTimeout(() => resolve(null), 6000); }),
    ]); clearTimeout(timeout);
    // A warning deadline must never terminate an in-flight user file write.
    // No new IPC can enter while quitting. Finish on actual settled handles.
    if (!storageResults) {
      if (writesPending) logEvent('warning', 'PORTABLE_SAVE_CLOSE_PENDING');
      storageResults = await storageSettled;
    }
    const childrenClosed = await childrenSettled;
    graceful();
    if (!childrenClosed) {
      // Producer close is unknown. Keep its sources and run material for
      // recovery, and leave the update switch uncommitted.
      logEvent('warning', 'PORTABLE_RUN_CLOSE_UNCONFIRMED');
      await finishShutdownFiles(false);
      return;
    }
    portableServices?.dispose(); advancedOutputs.dispose(); personalFragments.dispose(); workbenchPreferences.dispose(); modelDisplayPreferences.dispose(); surfaceDisplayPreferences.dispose(); runtimeModelDisplay.dispose(); modelHoldKeyPreferences.dispose(); computeResources.dispose(); firstRunLicense.dispose();
    const storageClosed = storageResults.every(result => result.status === 'fulfilled');
    const hostResults = await hostsSettled;
    graceful(); windowClosePolicy.shutdownPhase('renderer-workers');
    // Chromium owns the frontend workers and render contexts. Destroy the
    // approved windows after publications and native hosts settle, then join
    // their grant releases and other closed-owner work before reclaiming files.
    for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed()) window.destroy();
    const ownerResults = await settleGroup([
      ['FRONTEND_WORK', () => frontendWorkAdmission.dispose()],
      ['XTB_OWNER', () => settleOwnerCloses(xtbSourceCloseTasks)],
      ['SURFACE_OWNER', () => settleOwnerCloses(surfaceCloseTasks)],
      ['WINDOW_STORAGE', () => settleOwnerCloses(pendingFileOperations)],
    ]);
    const [schedulerResult] = await settleGroup([
      ['MULTIWFN', () => {
        assert(ownerResults[0].status === 'fulfilled', 'FRONTEND_WORK_GRANT_RELEASE_UNCONFIRMED');
        return Promise.all([multiwfnScheduler.whenIdle(), calculationScheduler.whenIdle()]);
      }],
    ]);
    graceful(); windowClosePolicy.shutdownPhase('source-cleanup');
    const hostClosed = name => hostResults[hostEntries.findIndex(([key]) => key === name)].status === 'fulfilled';
    const disposeSource = (producer, ownerResult, dispose) => () => {
      assert(childrenClosed && hostClosed(producer) && ownerResult.status === 'fulfilled', 'SOURCE_CLOSE_PRODUCER_UNCONFIRMED'); return dispose();
    };
    const sourceResults = await settleGroup([
      ['XTB_SOURCE', disposeSource('XTB', ownerResults[1], () => xtbElectronicSources.dispose())],
      ['SURFACE_SOURCE', disposeSource('SURFACE', ownerResults[2], () => surfaceSources.dispose())],
      ['INTERACTION_SOURCE', disposeSource('INTERACTION', ownerResults[2], () => interactionSources.dispose())],
      ['EXCITATION_SOURCE', disposeSource('ELECTRONIC', ownerResults[2], () => excitationSources.dispose())],
      ['REACTIVITY_SOURCE', disposeSource('ELECTRONIC', ownerResults[2], () => reactivitySources.dispose())],
    ]);
    graceful();
    const resourcesClosed = [...hostResults, ...ownerResults, schedulerResult, ...sourceResults].every(result => result.status === 'fulfilled');
    let taskCacheClosed = false;
    if(storageClosed && childrenClosed && fileOperations === 0) {
      windowClosePolicy.shutdownPhase('task-cache-cleanup');
      // A retained source/failed producer must not be erased by root cleanup.
      // Render caches still drain if task cleanup fails.
      const taskCacheResults = await settleGroup([
        ['TASK_CACHE', () => { assert(resourcesClosed, 'TASK_CACHE_RESOURCES_UNCONFIRMED'); return taskCache.finish(); }],
      ]);
      taskCacheClosed = taskCacheResults.every(result => result.status === 'fulfilled');

    }
    graceful();
    // Never label an interrupted/unknown writer as a reclaimable closed run.
    if (portableProfile && storageClosed && childrenClosed && resourcesClosed && taskCacheClosed && fileOperations === 0) {
      await finishPortableRun(portableProfile);
    }
    else logEvent('warning', storageClosed && childrenClosed && resourcesClosed && fileOperations === 0
      ? 'PORTABLE_TASK_CACHE_RECOVERY_PENDING' : 'PORTABLE_RUN_CLOSE_UNCONFIRMED');
    await finishShutdownFiles(storageClosed && childrenClosed && resourcesClosed && fileOperations === 0);
  })().catch(error => { console.error('PORTABLE_RUN_CLOSE_UNCONFIRMED'); if (!forcingExit) void closeDiagnostics.record('cleanup-failed', { error: error.message, stack: error.stack }); }).finally(() => {
    if (forcingExit) return;
    windowClosePolicy.finishShutdown();
    quitFinalized = true;
    if (nativeCloseUnconfirmed) { forcingExit = true; app.exit(0); }
    else app.quit();
  });
});
