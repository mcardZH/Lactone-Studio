'use strict';

const fs = require('node:fs');
const io = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { checkedDirectory, createDirectory } = require('./portable-profile.cjs');
const { directoryIdentity } = require('./portable-storage.cjs');
const { resolveMigrationSource } = require('./es-migration-source.cjs');
const { stageV221Preferences, adoptV221Key, migrateLocalStorage, profilePreferenceNames, externalPreferences,
  assistantFile, instructionsFile, grantsFile, copyMember } = require('./update-profile.cjs');
const { transferV221File } = require('./v221-migration-transfer.cjs');
const { hasStorageMutation, tryAcquireStorageMutation: acquireInstallationMutation, tryAcquireStorageReclaim } = require('./storage-activity.cjs');
const { recordMigrationStage, privateCandidate, migrationCandidates, visibleMigrationCandidate, removeInventory } = require('./v221-migration-temporary.cjs');
const { synchronizeChromiumKey, validateChromiumKey, rewrapV221OwnedPreferences, currentOwnerId } = require('./shared-profile-key.cjs');
const { unprotect } = require('./mcp/identity.cjs');

const stateName = 'v221-migration-state.json';
const pendingName = '.v221-migration-pending.json';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const licenseReceiptName = /^first-run-license-(?:v1|v2-[a-f0-9]{64})\.json$/;
const mcpIdentityName = /^[a-f0-9]{64}\.bin$/;
const prefsFiles = ['update-preferences-v2.json'];
const sha256Text = /^[a-f0-9]{64}$/;
const weightName = /^[a-z0-9][a-z0-9._-]*-([a-f0-9]{64})\.model$/;
const maceWeightSelection = 'mace-mh-1.active.json';
const scienceDirectories = ['pes-path-records', 'conformer-results'];
const taskFiles = ['settings.json', 'settings.json.previous', 'credentials.json', 'credentials.json.previous'];
const titles = Object.freeze({ 'net-runtime': 'NET 运行环境与下载权重', 'user-weights': '自行导入的 NET 权重',
  preferences: '工作台、科学设置与个人库', 'ocr-molvec': '二维图片识别组件 MolVec',
  'assistant-instructions': '助手自定义指令', 'credentials-key': '同一 Windows 用户的加密凭据',
  'external-tools': '外部程序、远程环境与任务库配置', 'mcp-grants': 'MCP 长期客户端授权' });
const sharedItems = new Set(['net-runtime', 'user-weights']);
const immediateItems = new Set([...sharedItems, 'ocr-molvec']);
const sharedScopes = ['net', 'ocr'];
const ids = Object.keys(titles);
const decode = new TextDecoder('utf-8', { fatal: true });
const rowGroups = ['profile', 'cache', 'license', 'task', 'mcp'];
const progressIntervalMs = 200;
const preferencePage = 'app://studio/__es_v221_preferences.html';
const rendererPreference = /^(?:sciyue\.(?:interface-(?:theme(?:\.version)?|font-size|surface|paradigm)|viewport-backdrop|workspace-optimization\.v1|plot-presets\.[a-z0-9-]+\.v1)|es\.(?:viewport-image-export\.v1|plot-image-export\.v1|net-gpu-prewarm\.v1|workspace-columns:[a-z0-9-]+|opus-(?:visual-edition|motion-pack|motion-intensity|border-width|fiber-beam-v2|font-preset|compute-card-scope|disclosure-preset|tile-preset|tab-cap-preset))|ester-agent-dock-layout-v1)$/i;

function missing(file) {
  try { return !fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return true; throw error; }
}
function ordinary(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw Error('Migration requires a private regular metadata file');
  return stat;
}
function readSmall(file, limit) {
  const parent = checkedDirectory(fs, path.dirname(file)), before = ordinary(file);
  if (before.size > limit) throw Error('Invalid migration metadata size');
  const fd = fs.openSync(file, 'r');
  try {
    const identity = stat => [stat.dev, stat.ino, stat.ctimeMs, stat.mtimeMs, stat.size].join(':');
    if (identity(fs.fstatSync(fd)) !== identity(before)) throw Error('Migration metadata changed while opening');
    const bytes = fs.readFileSync(fd);
    if (bytes.length !== before.size || identity(ordinary(file)) !== identity(before) || checkedDirectory(fs, path.dirname(file)) !== parent)
      throw Error('Migration metadata changed while reading');
    return bytes;
  } finally { fs.closeSync(fd); }
}
function jsonAt(file) {
  if (missing(file)) return null;
  return JSON.parse(decode.decode(readSmall(file, 4 * 1024 * 1024)));
}
function saveJson(file, data) {
  const parent = path.dirname(file), source = path.join(parent, '.v221-data-' + randomUUID());
  const identity = checkedDirectory(fs, parent);
  fs.writeFileSync(source, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600, flush: true });
  try {
    if (checkedDirectory(fs, parent) !== identity) throw Error('Migration record directory changed');
    if (!missing(file)) ordinary(file);
    fs.renameSync(source, file);
  } finally { if (checkedDirectory(fs, parent) === identity && !missing(source)) fs.unlinkSync(source); }
}
function reject(sourceDir, rejectReason, message, detectedVersion) {
  return { sourceDir, valid: false, sameDrive: false, totalBytes: 0, items: [], rejectReason, message, ...(detectedVersion ? { detectedVersion } : {}) };
}

function warn(warnings, group, reason) {
  const value = `${titles[group] ?? group}：${reason}`;
  if (!warnings.includes(value)) warnings.push(value);
}
const privateStage = (profile, id) => path.join(profile.paths.license, '.v221-import-' + id);
const isId = value => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);
const pendingFile = profile => path.join(profile.paths.license, pendingName);
const stateFile = profile => path.join(profile.paths.license, stateName);

function receipt(profile, change) {
  const file = stateFile(profile), previous = jsonAt(file) || {};
  saveJson(file, { ...previous, ...change, schema: 1 });
}

function hasWarningFor(warnings, groups) {
  return warnings.some(warning => groups.some(group => warning.startsWith(titles[group] + '：')));
}

function pendingScopes(state) {
  if (Array.isArray(state?.pendingSharedScopes)) return sharedScopes.filter(scope => state.pendingSharedScopes.includes(scope));
  if (!state?.installerPendingShared) return [];
  const initial = state.installerProfileWarnings ?? [];
  const additional = (state.warnings ?? []).filter(warning => !initial.includes(warning));
  // The old aggregate flag also persisted warnings after both transfers
  // succeeded. Recover only the affected scope when it carries that evidence.
  if (!additional.length || additional.some(warning => typeof warning !== 'string' || warning.startsWith('共享运行库'))) return sharedScopes;
  return sharedScopes.filter(scope => hasWarningFor(additional, scope === 'net' ? [...sharedItems] : ['ocr-molvec']));
}

function pendingScienceDirectories(state) {
  if (Array.isArray(state?.pendingScienceDirectories))
    return scienceDirectories.filter(name => state.pendingScienceDirectories.includes(name));
  if (state?.pendingScience === false || !state?.pendingScience && !state?.installerPendingShared) return [];
  if (!state.pendingScience && (state.warnings ?? []).some(warning => !(state.installerProfileWarnings ?? []).includes(warning)))
    return [];
  // Old interrupted installer receipts didn't distinguish science data from
  // the synchronous profile import. Recover only scientific record folders.
  return scienceDirectories;
}

function parkStage(profile, state, field, warnings) {
  receipt(profile, { warnings, [field]: null, ...retirement(profile, state[field], { retainStage: true }) });
}

function readPending(profile, { quarantine = false, boot } = {}) {
  const file = pendingFile(profile);
  if (missing(file)) return null;
  const parent = checkedDirectory(fs, profile.paths.license), before = ordinary(file);
  let invalid = before.size > 4 * 1024 * 1024, data;
  if (!invalid) {
    const bytes = readSmall(file, 4 * 1024 * 1024);
    try { data = JSON.parse(decode.decode(bytes)); }
    catch { invalid = true; }
  }
  invalid ||= !isId(data?.id) || !Array.isArray(data.selected) || data.selected.some(id => !ids.includes(id)) ||
    !Array.isArray(data.warnings) || data.warnings.some(value => typeof value !== 'string') ||
    typeof data.sourceDir !== 'string' || !path.isAbsolute(data.sourceDir) || !sha256Text.test(data.manifestSha256 ?? '') || missing(privateStage(profile, data.id));
  if (!invalid) return data;
  if (!quarantine) throw Error('旧版导入的待处理记录无效。');
  const current = ordinary(file);
  if (checkedDirectory(fs, profile.paths.license) !== parent || ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].some(key => current[key] !== before[key]))
    throw Error('Pending migration changed before quarantine');
  fs.renameSync(file, path.join(profile.paths.license, '.v221-migration-invalid-' + randomUUID() + '.json'));
  if (isId(data?.id)) rememberRecoveryStage(profile, data.id);
  boot.warning = '无效的导入记录已隔离，原档案保留，可以重新导入。';
  return null;
}

function stageMember(relative, directory) {
  const [group, ...leaves] = relative.split('/');
  if ([...scienceDirectories, ...scienceDirectories.map(name => name + '-incoming')].includes(group)) return true;
  if (directory) return leaves.length === 0 && rowGroups.includes(group) ||
    group === 'cache' && ['Local Storage', 'Local Storage/leveldb'].includes(leaves.join('/'));
  if (group === 'cache') return leaves.join('/') === 'Local State' ||
    leaves.length === 3 && leaves[0] === 'Local Storage' && leaves[1] === 'leveldb' && /^(?:CURRENT|MANIFEST-\d+|\d+\.(?:ldb|sst|log))$/.test(leaves[2]);
  if (leaves.length !== 1) return false;
  const [name] = leaves;
  if (group === 'profile') return profilePreferenceNames.has(name) || externalPreferences.has(name) || [instructionsFile, grantsFile, 'net-mirrors.json'].includes(name);
  if (group === 'license') return licenseReceiptName.test(name) || prefsFiles.includes(name);
  return group === 'task' ? taskFiles.includes(name) : group === 'mcp' && mcpIdentityName.test(name);
}

function retirement(profile, id, applied) {
  const state = jsonAt(stateFile(profile));
  if (applied.retainStage) return { migrationRecoveryStageIds: [...new Set([...(state?.migrationRecoveryStageIds ?? []), id])] };
  return { cleanupStageIds: [...new Set([...(state?.cleanupStageIds ?? []), id])] };
}

function rememberRecoveryStage(profile, id) { receipt(profile, retirement(profile, id, { retainStage: true })); }

function migrationReferences(profile) {
  const state = jsonAt(stateFile(profile));
  const pending = readPending(profile);
  return new Set([pending?.id, state?.browserStageId, state?.mcpStageId, ...(state?.migrationRecoveryStageIds ?? [])].filter(isId));
}

async function cleanConsumedStages(profile) {
  try {
    const protectedIds = migrationReferences(profile), state = jsonAt(stateFile(profile));
    const deferred = [];
    for (const id of state?.cleanupStageIds ?? []) {
      if (!isId(id)) continue;
      if (protectedIds.has(id)) { deferred.push(id); continue; }
      try {
        const owned = await privateCandidate(profile.paths.license, id, profile.layout.channel, stageMember, true);
        if (!owned || (await removeInventory(owned.path, owned.inventory)).errors.length) deferred.push(id);
      } catch (error) { if (error.code !== 'ENOENT') deferred.push(id); }
    }
    if (state?.cleanupStageIds) receipt(profile, { cleanupStageIds: deferred });
  } catch { /* Recovery journals stay intact when storage is busy or changed. */ }
}

function listed(folder, accept) {
  if (!folder || missing(folder)) return [];
  checkedDirectory(fs, folder);
  return fs.readdirSync(folder).filter(accept);
}

function grantedClientFiles(profileRoot) {
  const grant = jsonAt(path.join(profileRoot, grantsFile));
  const clients = new Map();
  if (grant?.version !== 1 || !Array.isArray(grant.clients)) return clients;
  for (const row of grant.clients) {
    if (!sha256Text.test(row?.id ?? '') || typeof row.clientName !== 'string' || !row.clientName || row.clientName.length > 160) continue;
    const file = digest(Buffer.from(row.clientName)) + '.bin';
    const known = clients.get(file) ?? [];
    known.push(row);
    clients.set(file, known);
  }
  return clients;
}

function matchingLicenseReceipt(source, name) {
  if (!licenseReceiptName.test(name)) return false;
  const license = JSON.parse(decode.decode(readSmall(path.join(source.licenseRoot, name), 4096)));
  const validIdentity = name === 'first-run-license-v1.json' ? license?.schemaVersion === 1 && Object.keys(license).length === 3
    : license?.schemaVersion === 2 && typeof license.releaseIdentity === 'string' && license.releaseIdentity.length <= 256 &&
      name === 'first-run-license-v2-' + digest(Buffer.from(license.releaseIdentity)) + '.json' && Object.keys(license).length === 4;
  return validIdentity && license.licenseSha256 === source.licenseSha256 &&
    typeof license.readAt === 'string' && Number.isFinite(Date.parse(license.readAt));
}

function stagePrivate(profile, source, selected, warnings, onMember) {
  const id = randomUUID(), stage = privateStage(profile, id);
  for (const group of rowGroups) createDirectory(fs, profile.paths.license, path.join(stage, group));
  recordMigrationStage(stage, id, profile.layout.channel);
  const labels = { [instructionsFile]: 'assistant-instructions', [grantsFile]: 'mcp-grants' };
  const reasons = { 'unsupported-field': '旧版的部分字段在当前版本不可用。', 'credential-key-unavailable': '旧版加密密钥不可读。',
    'unreadable-local-storage': '旧版浏览器档案不可读。' };
  stageV221Preferences({ from: source.oldProfile, fromCache: source.oldCache, target: path.join(stage, 'profile'),
    targetCache: path.join(stage, 'cache'), selected, onMember, report: (group, reason) => warn(warnings,
      Object.hasOwn(titles, group) ? group : labels[group] ?? (externalPreferences.has(group) ? 'external-tools' : 'preferences'),
      reasons[reason] ?? '旧版文件不可读，原件已保留。') });
  try { validateChromiumKey(path.join(stage, 'cache')); }
  catch { warn(warnings, 'credentials-key', '旧版加密凭据不能由当前 Windows 用户接续，其他资料仍可导入。'); }
  if (selected.has('preferences')) {
    let names = [];
    try { names = listed(source.licenseRoot, name => licenseReceiptName.test(name)); }
    catch { warn(warnings, 'preferences', '许可回执目录暂不可读，原件已保留。'); }
    for (const name of names) {
      try {
        if (matchingLicenseReceipt(source, name)) {
          const from = path.join(source.licenseRoot, name);
          copyMember(from, path.join(stage, 'license', name), checkedDirectory(fs, source.licenseRoot), checkedDirectory(fs, path.join(stage, 'license')));
          onMember?.('preferences', ordinary(from).size);
        }
      } catch { warn(warnings, 'preferences', '许可阅读回执保留在旧版目录。'); }
    }
    if (source.sourceKind === 'installed-root') {
      for (const [folder, name, target, validate] of [
        [source.oldProfile, 'net-mirrors.json', 'profile', value => value?.schema === 1 && ['official', 'auto-cn'].includes(value.policy)],
        [source.licenseRoot, 'update-preferences-v2.json', 'license', value => value?.schemaVersion === 1 &&
          ['autoDownload', 'armOnExit'].every(key => value[key] === undefined || typeof value[key] === 'boolean')],
      ]) {
        const file = path.join(folder, name);
        try {
          const value = jsonAt(file);
          if (!value) continue;
          if (!validate(value)) throw Error('Invalid application preference');
          copyMember(file, path.join(stage, target, name), checkedDirectory(fs, folder), checkedDirectory(fs, path.join(stage, target)));
          onMember?.('preferences', ordinary(file).size);
        } catch { warn(warnings, 'preferences', '部分设置无法安全读取，原件已保留。'); }
      }
    }
  }
  if (source.taskRoot && !missing(source.taskRoot)) {
    for (const name of taskFiles) {
      if (!selected.has(name.startsWith('credentials.') ? 'credentials-key' : 'external-tools')) continue;
      const file = path.join(source.taskRoot, name);
      const group = name.startsWith('credentials.') ? 'credentials-key' : 'external-tools';
      try {
        const saved = jsonAt(file);
        if (!saved) continue;
        if (saved.schemaVersion !== 1 || !Number.isSafeInteger(saved.revision) || saved.revision < 1 ||
            !saved.value || saved.sha256 !== digest(Buffer.from(JSON.stringify(saved.value)))) throw Error('Invalid task settings');
        copyMember(file, path.join(stage, 'task', name), checkedDirectory(fs, source.taskRoot), checkedDirectory(fs, path.join(stage, 'task')));
        onMember?.(group, ordinary(file).size);
      } catch { warn(warnings, group, '现有任务配置无法安全读取，原件已保留。'); }
    }
  }
  if (selected.has('mcp-grants') && source.mcpClientsRoot) {
    const warnMcp = () => warn(warnings, 'mcp-grants', '部分客户端身份暂未导入，客户端可重新授权。');
    try {
      const matched = grantedClientFiles(path.join(stage, 'profile'));
      for (const name of listed(source.mcpClientsRoot, candidate => matched.has(candidate))) {
        try {
          const file = path.join(source.mcpClientsRoot, name);
          const before = ordinary(file);
          if (before.size > 4096) throw Error('Invalid MCP client identity file');
          copyMember(file, path.join(stage, 'mcp', name), checkedDirectory(fs, source.mcpClientsRoot), checkedDirectory(fs, path.join(stage, 'mcp')));
          onMember?.('mcp-grants', before.size);
        } catch { warnMcp(); }
      }
    } catch { warnMcp(); }
  }
  return { id, stage };
}

function applyPrivate(profile, pending) {
  if (!isId(pending.id) || !Array.isArray(pending.selected) || !Array.isArray(pending.warnings)) throw Error('Invalid migration pending record');
  const stage = privateStage(profile, pending.id), warnings = [...pending.warnings];
  const selected = new Set(pending.selected);
  const originalCache = path.join(stage, 'cache');
  checkedDirectory(fs, stage);
  let acceptableKey = false, rewrap;
  try {
    const keyState = synchronizeChromiumKey(profile, { deferGeneration: true, sourceCache: originalCache });
    if (!keyState.ready) validateChromiumKey(originalCache);
    acceptableKey = adoptV221Key(originalCache, profile.paths.cache);
    if (!acceptableKey) rewrap = rewrapV221OwnedPreferences(originalCache, profile.paths.cache);
  } catch { /* Independent data can still import when Windows declines access to an old key. */ }
  if (!acceptableKey && !rewrap && !missing(path.join(originalCache, 'Local State')))
    warn(warnings, 'credentials-key', '旧版加密密钥不能由当前 Windows 用户接续，保留当前及旧版凭据。');
  let copiedCount = 0, migratedBytes = 0, mergeBrowser = false;
  const groups = { profile: profile.paths.profile, license: profile.paths.license, task: profile.paths.taskGlobal };
  try { for (const [group, target] of Object.entries(groups)) {
    const donor = path.join(stage, group), sourceIdentity = checkedDirectory(fs, donor);
    const targetIdentity = checkedDirectory(fs, target);
    for (const name of fs.readdirSync(donor)) {
      const allowed = group === 'profile' ? profilePreferenceNames.has(name) || externalPreferences.has(name) || [instructionsFile, grantsFile, 'net-mirrors.json'].includes(name)
        : group === 'license' ? licenseReceiptName.test(name) || prefsFiles.includes(name) : taskFiles.includes(name);
      if (!allowed) continue;
      const from = path.join(donor, name), to = path.join(target, name);
      try {
        const credentialVault = !acceptableKey && group === 'task' && name.startsWith('credentials.');
        let transformed;
        if (credentialVault) {
          if (!rewrap) { warn(warnings, 'credentials-key', '旧版 SSH 凭据留在原档案。'); continue; }
          const vault = jsonAt(from);
          const entries = {};
          for (const [id, ciphertext] of Object.entries(vault.value?.entries ?? {})) {
            try { Object.assign(entries, rewrap.vault({ ...vault, value: { ...vault.value, entries: { [id]: ciphertext } } }).value.entries); }
            catch { warn(warnings, 'credentials-key', '部分旧版 SSH 凭据无法解锁，原件已保留。'); }
          }
          if (!Object.keys(entries).length) continue;
          const value = { ...vault.value, entries };
          transformed = { ...vault, value, sha256: digest(Buffer.from(JSON.stringify(value))) };
        }
        if (!acceptableKey && name === assistantFile) {
          const assistant = jsonAt(from);
          for (const [provider, row] of Object.entries(assistant?.profiles ?? {})) {
            if (!row?.ciphertext) continue;
            try {
              if (!rewrap) throw Error('Source key unavailable');
              rewrap.assistant({ profiles: { [provider]: row } });
            } catch {
              warn(warnings, 'credentials-key', '旧版助手的部分加密凭据留在原档案。');
              delete row.ciphertext;
            }
            transformed = assistant;
          }
        }
        if (!missing(to)) {
          if (digest(readSmall(from, 4 * 1024 * 1024)) !== digest(readSmall(to, 4 * 1024 * 1024)))
            warn(warnings, name === grantsFile ? 'mcp-grants' : 'preferences', '当前通道已有不同配置，原值已保留。');
          continue;
        }
        if (transformed) saveJson(to, transformed);
        else copyMember(from, to, sourceIdentity, targetIdentity);
        migratedBytes += ordinary(from).size;
        copiedCount++;
      } catch { warn(warnings, name.startsWith('credentials.') || name === assistantFile ? 'credentials-key' : 'preferences',
        '部分文件暂未导入，可保留旧版目录后重试。'); }
    }
  } } finally { rewrap?.dispose(); }
  if (selected.has('preferences') && !missing(path.join(originalCache, 'Local Storage', 'leveldb'))) {
    try {
      mergeBrowser = !migrateLocalStorage(originalCache, profile.paths.cache);
    } catch { warn(warnings, 'preferences', '旧版浏览器偏好暂未导入。'); }
  }
  for (const name of scienceDirectories) {
    const from = path.join(stage, name), to = path.join(profile.paths.profile, name);
    if (missing(from)) continue;
    try {
      checkedDirectory(fs, from);
      if (!missing(to)) {
        warn(warnings, 'preferences', '当前通道已有同类科学记录，旧版记录保留在迁移暂存目录。');
        continue;
      }
      if (checkedDirectory(fs, profile.paths.profile) !== profile.identities.profile) throw Error('Profile directory changed');
      fs.renameSync(from, to);
    } catch { warn(warnings, 'preferences', '科学记录暂未接续，已保留准备的数据。'); }
  }
  const retainStage = scienceDirectories.some(name => !missing(path.join(stage, name)) || !missing(path.join(stage, name + '-incoming')));
  return { warnings, copiedCount, migratedBytes, mergeBrowser, retainStage,
    mergeMcp: listed(path.join(stage, 'mcp'), name => mcpIdentityName.test(name)).length > 0 };
}

/** Invoke only from the elected host before Chromium opens the destination session. */
function applyPendingV221Migration({ profile, legacyTaskRoot, authority }) {
  if (profile?.layout?.layoutVersion !== 3) return {};
  const boot = {};
  let installImport = false;
  try {
    const pending = readPending(profile, { quarantine: true, boot });
    const state = readMigrationState(profile, boot);
    installImport = !pending && profile.layout.importSelected && !state;
    const initialKey = synchronizeChromiumKey(profile, { deferGeneration: Boolean(pending || installImport) });
    if (initialKey.divergent) boot.warning ??= '此通道已有独立的 Windows 加密密钥，原设置已保留。';
    if (pending) {
      const applied = applyPrivate(profile, pending);
      receipt(profile, { alreadyMigratedFrom: pending.sourceDir, manifestSha256: pending.manifestSha256,
        warnings: applied.warnings, profileApplied: true, profileFilesCopied: applied.copiedCount, profileBytesCopied: applied.migratedBytes,
        ...retirement(profile, pending.id, applied), ...(applied.mergeBrowser ? { browserStageId: pending.id } : {}),
        ...(applied.mergeMcp ? { mcpStageId: pending.id } : {}) });
      fs.unlinkSync(pendingFile(profile));
      return boot;
    }
    if (!installImport) return boot;
    const source = resolveMigrationSource(profile.layout.migrationSource, { profile, legacyTaskRoot, authority });
    if (!source.valid) {
      boot.installerFailure = boot.warning = source.message;
      receipt(profile, { installerSourceUnavailable: true, installerPendingShared: false, pendingSharedScopes: [], warnings: [source.message] });
      return boot;
    }
    const warnings = [];
    const selected = new Set(ids);
    const installerPrepared = { bytes: 0, files: 0 };
    const { id } = stagePrivate(profile, source, selected, warnings, (_group, bytes) => {
      installerPrepared.bytes += bytes;
      installerPrepared.files++;
    });
    const applied = applyPrivate(profile, { id, selected: ids, warnings });
    receipt(profile, { alreadyMigratedFrom: source.sourceDir, manifestSha256: source.manifestSha256,
      warnings: applied.warnings, installerPendingShared: true, pendingSharedScopes: sharedScopes, pendingScienceDirectories: scienceDirectories,
      profileFilesCopied: applied.copiedCount, profileBytesCopied: applied.migratedBytes,
      installerPrepared, installerProfileWarnings: applied.warnings, ...retirement(profile, id, applied),
      ...(applied.mergeBrowser ? { browserStageId: id } : {}),
      ...(applied.mergeMcp ? { mcpStageId: id } : {}),
      profileApplied: true });
    return boot;
  } catch {
    boot.warning ??= '暂未完成 Windows 凭据接续，原版和本次准备的数据均保留。';
    if (installImport) {
      boot.installerFailure = boot.warning;
      try { receipt(profile, { installerSourceUnavailable: true, installerPendingShared: false, pendingSharedScopes: [], warnings: [boot.warning] }); }
      catch { /* A changed or unavailable target directory must not be replaced. */ }
    }
    return boot;
  }
  finally {
    try { synchronizeChromiumKey(profile); }
    catch { boot.warning ??= '共享 Windows 凭据不可用，当前通道保留独立凭据。'; }
  }
}

function readMigrationState(profile, boot) {
  const file = stateFile(profile);
  try {
    const state = jsonAt(file);
    if (state === null ? !missing(file) : (state?.schema !== 1 ||
       ['warnings', 'installerProfileWarnings', 'pendingSharedScopes', 'pendingScienceDirectories',
         'migrationRecoveryStageIds', 'cleanupStageIds'].some(name => state[name] !== undefined &&
         (!Array.isArray(state[name]) || state[name].some(value => typeof value !== 'string'))))) throw Error('Invalid migration receipt');
    return state;
  }
  catch {
    const parent = checkedDirectory(fs, profile.paths.license), before = ordinary(file);
    const current = ordinary(file);
    if (checkedDirectory(fs, profile.paths.license) !== parent ||
        ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].some(key => before[key] !== current[key])) throw Error('Migration receipt changed');
    fs.renameSync(file, path.join(profile.paths.license, '.v221-migration-invalid-' + randomUUID() + '.json'));
    boot.warning = '无效的导入回执已隔离，旧版原件已保留，可以重新导入。';
    // Unknown receipt ownership is not permission to replay the installer.
    receipt(profile, { installerSourceUnavailable: true, pendingSharedScopes: [], warnings: [boot.warning] });
    return jsonAt(file);
  }
}

function isClientKey(bytes) {
  return bytes.length === 64 && bytes.every(byte => byte >= 48 && byte <= 57 || byte >= 97 && byte <= 102);
}

async function finishMcpClientIdentities(profile) {
  let state;
  try { state = jsonAt(stateFile(profile)); }
  catch { return; }
  if (!isId(state?.mcpStageId)) return;
  const source = path.join(privateStage(profile, state.mcpStageId), 'mcp');
  const target = path.join(profile.layout.installRoot, 'mcp', 'v1', 'clients');
  const warnings = [...(state.warnings ?? [])];
  const warnMcp = () => warn(warnings, 'mcp-grants', '部分客户端身份无法接续，现有授权已保留，可重新连接授权。');
  try {
    const grants = grantedClientFiles(profile.paths.profile);
    const sourceToken = checkedDirectory(fs, source);
    for (const name of listed(source, name => mcpIdentityName.test(name))) {
      const from = path.join(source, name), to = path.join(target, name);
      try {
        const sealed = readSmall(from, 4096);
        const candidates = grants.get(name) ?? [];
        if (!candidates.length) { warnMcp(); continue; }
        const clear = await unprotect(sealed);
        try {
          if (!isClientKey(clear) || !candidates.some(row => digest(Buffer.from(JSON.stringify([row.clientName, clear.toString('ascii')]))) === row.id))
            throw Error('MCP client identity does not match a remembered grant');
        } finally { clear.fill(0); }
        createDirectory(fs, profile.layout.installRoot, target);
        if (!missing(to)) {
          // Same key may have been sealed separately by DPAPI in this target.
          const prior = await unprotect(readSmall(to, 4096));
          try {
            if (!isClientKey(prior) || !candidates.some(row => digest(Buffer.from(JSON.stringify([row.clientName, prior.toString('ascii')]))) === row.id)) warnMcp();
          } finally { prior.fill(0); }
          continue;
        }
        copyMember(from, to, sourceToken, checkedDirectory(fs, target), digest(sealed));
      } catch { warnMcp(); }
    }
    receipt(profile, { mcpStageId: null, warnings, ...(state.installerPendingShared && { installerProfileWarnings: warnings }) });
  } catch {
    warnMcp();
    try { parkStage(profile, state, 'mcpStageId', warnings); } catch { /* Recovery data stays intact. */ }
  }
}

async function withPreferencePage(WebContentsView, browserSession, run) {
  browserSession.protocol.handle('app', request => new Response(request.url === preferencePage ? '<!doctype html><title></title>' : '', {
    status: request.url === preferencePage ? 200 : 404,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'" },
  }));
  let view;
  try {
    view = new WebContentsView({ webPreferences: { session: browserSession, nodeIntegration: false, contextIsolation: true, sandbox: true } });
    view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    await view.webContents.loadURL(preferencePage);
    return await run(view.webContents);
  } finally {
    try { if (view && !view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false }); }
    finally { browserSession.protocol.unhandle('app'); }
  }
}

/** Read the staged official ES origin through Chromium and set only absent supported preferences. */
async function finishBrowserPreferences(profile, { WebContentsView, session }) {
  let state;
  try { state = jsonAt(stateFile(profile)); }
  catch { return; }
  if (!isId(state?.browserStageId)) return;
  const warnings = [...(state.warnings ?? [])];
  try {
    const cache = path.join(privateStage(profile, state.browserStageId), 'cache');
    checkedDirectory(fs, cache);
    // Chromium may keep its disk-backed Session alive until process exit even
    // after closing the only WebContentsView. Do not open the durable stage.
    const temp = checkedDirectory(fs, profile.paths.temp);
    // The run directory is already unique. Keep enough path space for LevelDB's
    // nested staging names, including when the user chose a deep data root.
    const readerCache = fs.mkdtempSync(path.join(profile.paths.temp, 'b'));
    if (checkedDirectory(fs, profile.paths.temp) !== temp) throw Error('Browser reader directory changed');
    if (!migrateLocalStorage(cache, readerCache)) throw Error('Browser preference backup unavailable');
    const source = session.fromPath(readerCache, { cache: false });
    const values = await withPreferencePage(WebContentsView, source, web => web.executeJavaScript(`(() => {
      const supported = new RegExp(${JSON.stringify(rendererPreference.source)}, 'i');
      return Object.keys(localStorage).filter(key => supported.test(key)).map(key => [key, localStorage.getItem(key)]);
    })()`));
    const supported = values.filter(row => Array.isArray(row) && rendererPreference.test(row[0]) && typeof row[1] === 'string');
    const conflicts = await withPreferencePage(WebContentsView, session.defaultSession, web => web.executeJavaScript(`(() => {
      let conflicts = 0;
      for (const [key, value] of ${JSON.stringify(supported)}) {
        const current = localStorage.getItem(key);
        if (current === null) localStorage.setItem(key, value);
        else if (current !== value) conflicts++;
      }
      return conflicts;
    })()`));
    session.defaultSession.flushStorageData();
    try { await source.clearStorageData({ storages: ['localstorage'] }); } catch { /* Reader cache belongs to this disposable run. */ }
    if (conflicts) warn(warnings, 'preferences', '当前通道已设置的浏览器偏好按原值保留。');
    receipt(profile, { warnings, browserStageId: null, ...(state.installerPendingShared && { installerProfileWarnings: warnings }) });
  } catch {
    warn(warnings, 'preferences', '浏览器偏好暂未合并，已保留准备的数据，可从设置重新导入。');
    try { parkStage(profile, state, 'browserStageId', warnings); }
    catch { /* Recovery data stays intact. */ }
  }
}

async function walk(root, accept, onWarning, signal) {
  signal?.throwIfAborted();
  if (missing(root)) return [];
  const rows = [];
  async function visit(directory) {
    const pinned = await directoryIdentity(directory);
    for (const entry of await io.readdir(directory, { withFileTypes: true })) {
      signal?.throwIfAborted();
      const file = path.join(directory, entry.name), relative = path.relative(root, file);
      if (!accept(relative, entry)) continue;
      const stat = await io.lstat(file, { bigint: true });
      if (stat.isDirectory() && !stat.isSymbolicLink()) await visit(file);
      else if (stat.isFile() && !stat.isSymbolicLink()) rows.push({ file, relative, bytes: Number(stat.size), parent: pinned });
      else onWarning();
    }
    if (await directoryIdentity(directory) !== pinned) throw Error('Migration directory changed during reading');
  }
  try { await visit(root); }
  catch { signal?.throwIfAborted(); onWarning(); }
  return rows;
}

const filesNamed = names => (relative, entry) => !entry.isDirectory() && names.has(relative);
function runtimeFile(relative, entry) {
  const parts = relative.split(path.sep);
  return ['models', 'components', 'layers'].includes(parts[0]) &&
    !parts.some(part => part === '__pycache__' || part.startsWith('.pyc-v1-') || part.startsWith('.activate-') || part.startsWith('.probe-') || part.endsWith('.tmp')) &&
    (entry.isDirectory() || !/\.pyc$/i.test(relative));
}
const levelFile = (relative, entry) => !entry.isDirectory() && /^(?:CURRENT|MANIFEST-\d+|\d+\.(?:ldb|sst|log))$/.test(relative);

async function inventory(source, selected, warnings, includePrivateKey = false, ocrInstaller, signal, scienceOnly) {
  const result = new Map(ids.map(id => [id, []]));
  const gather = async (group, location, accept, route) => {
    if (!selected.has(group) && !(includePrivateKey && route === 'cache')) return;
    if (scienceOnly && group === 'preferences' && !scienceOnly.has(route)) return;
    const rows = await walk(location, accept, () => warn(warnings, group, '部分源数据不可读或经过链接，原件已保留。'), signal);
    for (const row of rows) result.get(group).push({ ...row, route });
  };
  const netKey = '.verified-v1-key-' + currentOwnerId();
  let clientNames = new Set();
  if (source.mcpClientsRoot && selected.has('mcp-grants')) {
    try { clientNames = new Set(grantedClientFiles(source.oldProfile).keys()); }
    catch { warn(warnings, 'mcp-grants', '部分客户端授权无法读取，原件已保留。'); }
  }
  let licenseNames = [];
  if (selected.has('preferences') && !scienceOnly) {
    try {
      for (const name of listed(source.licenseRoot, name => licenseReceiptName.test(name))) {
        try { if (matchingLicenseReceipt(source, name)) licenseNames.push(name); }
        catch { warn(warnings, 'preferences', '部分许可阅读回执无法读取，原件已保留。'); }
      }
    } catch { warn(warnings, 'preferences', '许可回执目录暂不可读，原件已保留。'); }
    if (source.sourceKind === 'installed-root') licenseNames = licenseNames.concat(prefsFiles);
  }
  await Promise.all([
    gather('net-runtime', source.netRoot, (relative, entry) => runtimeFile(relative, entry) &&
      (!entry.name.startsWith('.verified-v1-key-') || entry.name === netKey), 'runtime'),
    gather('user-weights', source.weightRoot, (relative, entry) => !entry.isDirectory() &&
      (weightName.test(relative) || relative === maceWeightSelection), 'weights'),
    gather('preferences', source.oldProfile, filesNamed(new Set([...profilePreferenceNames,
      ...(source.sourceKind === 'installed-root' ? ['net-mirrors.json'] : [])])), 'profile'),
    gather('preferences', path.join(source.oldCache, 'Local Storage', 'leveldb'), levelFile, 'browser'),
    gather('preferences', source.licenseRoot, filesNamed(new Set(licenseNames)), 'license'),
    ...scienceDirectories.map(name => gather('preferences', path.join(source.oldProfile, name), relative => !relative.split(path.sep).some(part => part.endsWith('.tmp')), name)),
    gather('assistant-instructions', source.oldProfile, filesNamed(new Set([instructionsFile])), 'profile'),
    gather('credentials-key', source.oldCache, filesNamed(new Set(['Local State'])), 'cache'),
    gather('external-tools', source.oldProfile, filesNamed(externalPreferences), 'profile'),
    gather('mcp-grants', source.oldProfile, filesNamed(new Set([grantsFile])), 'profile'),
    ...(source.mcpClientsRoot ? [gather('mcp-grants', source.mcpClientsRoot, filesNamed(clientNames), 'mcp')] : []),
    ...(source.taskRoot ? [gather('external-tools', source.taskRoot, filesNamed(new Set(taskFiles.filter(name => name.startsWith('settings.')))), 'task'),
      gather('credentials-key', source.taskRoot, filesNamed(new Set(taskFiles.filter(name => name.startsWith('credentials.')))), 'task')] : []),
    ...(selected.has('ocr-molvec') && ocrInstaller ? [(async () => {
      try {
        const component = await ocrInstaller.readMigrationSource(source, signal);
        if (component) {
          const rows = Object.entries(component.sizes).map(([relative, bytes]) => ({ directory: component.directory, relative, bytes }));
          result.set('ocr-molvec', rows);
        }
      } catch { signal?.throwIfAborted(); warn(warnings, 'ocr-molvec', '旧版识别组件未通过完整性检查，原件已保留。'); }
    })()] : []),
  ]);
  const weightRows = result.get('user-weights').filter(row => row.relative !== maceWeightSelection || row.bytes <= 256);
  result.set('user-weights', weightRows);
  return result;
}

function immutableRuntimeMember(relative) {
  const parts = relative.split(path.sep);
  return parts[0] === 'layers' && /^[a-z][a-z0-9-]*$/.test(parts[1] ?? '') && /^r-[a-f0-9]{20}$/.test(parts[2] ?? '') && parts.length > 3;
}
const runtimeOrder = relative => path.basename(relative).startsWith('.active') || path.basename(relative).startsWith('.environment') ? 2
  : /^(?:\.component\.json|\.installed\.json|\.probe-|runtime\.json)/.test(path.basename(relative)) || relative.split(path.sep)[1] === 'receipts' ? 1 : 0;

function managedMigrationProofs({ source, target, profile, safeStorage }) {
  if (!safeStorage?.isEncryptionAvailable() || safeStorage.getSelectedStorageBackend?.() === 'basic_text') return;
  const { installationPaths, anysolvAssetId, sharedTorchAssetId } = require('./net-install-paths.cjs');
  const { ASSETS } = require('./net-model-registry.cjs');
  const { createLayerIntegrity } = require('./net-layer-integrity.cjs');
  const paths = installationPaths(target);
  const members = new Map();
  const seen = new Set();
  for (const asset of [...Object.keys(ASSETS), anysolvAssetId, sharedTorchAssetId]) {
    for (const device of ['cpu', 'gpu']) {
      for (const previous of device === 'cpu' ? [false, true] : [false]) {
        const plan = paths.sharedPlan(asset, device, previous);
        for (const artifact of plan?.environmentArtifacts ?? []) {
          if (seen.has(artifact.key)) continue;
          seen.add(artifact.key);
          for (const row of artifact.members) members.set(path.normalize(row.target), artifact);
        }
      }
    }
  }
  const donor = path.join(source.netRoot, 'layers'), recipient = paths.layerRoot;
  const sides = [donor, recipient].map(root => ({
    root, integrity: createLayerIntegrity(root, safeStorage), receipts: new Map(),
  }));
  let rewrap;
  const decodeDonorKey = bytes => {
    rewrap ??= rewrapV221OwnedPreferences(source.oldCache, profile.paths.cache);
    return safeStorage.decryptString(Buffer.from(rewrap.integrity(bytes), 'base64'));
  };
  return {
    async verify(file, stat) {
      for (const side of sides) {
        const asset = members.get(path.relative(side.root, file));
        if (!asset) continue;
        if (!side.receipts.has(asset.key)) side.receipts.set(asset.key,
          side.integrity.readVerifiedMembers(asset, side.root === donor ? decodeDonorKey : undefined));
        const verified = (await side.receipts.get(asset.key))?.get(file);
        return verified?.matches(stat) ? verified.sha256 : undefined;
      }
    },
    dispose() { rewrap?.dispose(); },
  };
}

async function writeRows({ rows, destination, profile, mode, warnings, group, result, sourceCache, progress, signal, verifyManaged }) {
  createDirectory(fs, profile.layout.sharedDataRoot, destination);
  progress.item(group);
  let complete = true;
  const parents = new Map();
  const parentFor = async directory => {
    if (!parents.has(directory)) {
      createDirectory(fs, profile.layout.sharedDataRoot, directory);
      parents.set(directory, await directoryIdentity(directory));
    }
    return parents.get(directory);
  };
  const weightOrder = row => Number(row.relative === maceWeightSelection);
  const order = group === 'user-weights' ? weightOrder : row => runtimeOrder(row.relative);
  const verifiedWeights = new Set();
  for (const row of rows.sort((a, b) => order(a) - order(b))) {
    signal.throwIfAborted();
    const meter = progress.file(row.bytes);
    // Defer activating new managed views after an interrupted or conflicting copy.
    if (group === 'net-runtime' && runtimeOrder(row.relative) && result.runtimeConflicted) { meter.skip(); continue; }
    const target = path.join(destination, row.relative);
    try {
      if (group === 'net-runtime' && row.relative === path.join('layers', 'receipts', '.verified-v1-key-' + currentOwnerId())) {
        if (!missing(target)) { meter.finish(); continue; }
        await parentFor(path.dirname(target));
        const rewrap = rewrapV221OwnedPreferences(sourceCache, profile.paths.cache);
        try {
          const input = readSmall(row.file, 4096);
          if (input.length !== row.bytes) {
            throw Error('Migration integrity key changed during preparation');
          }
          const bytes = rewrap.integrity(input);
          meter.bytes(input.length);
          const temporary = path.join(path.dirname(target), '.v221-integrity-' + randomUUID());
          fs.writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600, flush: true });
          try { fs.linkSync(temporary, target); }
          catch (error) { if (error.code !== 'EEXIST') throw error; meter.finish(); continue; }
          finally { fs.unlinkSync(temporary); }
          result.copiedCount++; result.migratedBytes += row.bytes;
          meter.finish();
        } finally { rewrap.dispose(); }
        continue;
      }
      const selection = group === 'user-weights' && row.relative === maceWeightSelection;
      let expectedSha256 = group === 'user-weights' ? weightName.exec(row.relative)?.[1] : undefined;
      if (selection) {
        const { ASSETS, readWeightSelection } = require('./net-model-registry.cjs');
        const raw = readSmall(row.file, 256);
        const chosen = await readWeightSelection(path.dirname(row.file), ASSETS['mace-mh-1']);
        if (!chosen || !verifiedWeights.has('mace-mh-1-' + chosen.sha256 + '.model') ||
            JSON.parse(raw.toString('utf8')).sha256 !== chosen.sha256 || !missing(target)) {
          meter.finish();
          continue;
        }
        expectedSha256 = digest(raw);
      }
      const allowImmutableLink = !selection && mode === 'move-if-same-drive' &&
        (expectedSha256 !== undefined || group === 'net-runtime' && immutableRuntimeMember(row.relative));
      const operation = await transferV221File(row.file, target, { expectedSha256, allowImmutableLink, sourceParent: row.parent,
        targetParent: await parentFor(path.dirname(target)), expectedBytes: row.bytes, onBytes: meter.bytes, signal, verifyManaged });
      if (operation === 'copied') { result.copiedCount++; result.migratedBytes += row.bytes; }
      if (operation === 'linked') { result.linkedCount++; result.migratedBytes += row.bytes; }
      if (operation === 'conflict') throw Error('Migration destination conflict');
      if (group === 'user-weights' && !selection) verifiedWeights.add(row.relative);
      meter.finish();
    } catch (error) {
      signal.throwIfAborted();
      meter.skip();
      complete = false;
      if (group === 'net-runtime' && !path.basename(row.file).startsWith('.verified-v1-')) result.runtimeConflicted = true;
      warn(warnings, group, '部分文件未能安全接续，现有文件和原版目录已保留。');
    }
  }
  return complete;
}

async function sameScienceRows(rows, destination, progress, signal) {
  progress.item('preferences');
  let identical = true;
  for (const row of rows) {
    const meter = progress.file(row.bytes);
    try {
      const match = await transferV221File(row.file, path.join(destination, row.relative), { verifyOnly: true,
        sourceParent: row.parent, expectedBytes: row.bytes, onBytes: meter.bytes, signal });
      if (match === 'existing') meter.finish();
      else { meter.skip(); identical = false; }
    } catch { signal.throwIfAborted(); meter.skip(); identical = false; }
  }
  return identical;
}

function migrationProgress({ origin, request, publish }) {
  const runId = randomUUID(), start = performance.now();
  const state = { runId, origin, phase: 'inspecting', completedBytes: 0, totalBytes: 0, completedFiles: 0, totalFiles: 0,
    sourceDir: request?.sourceDir, mode: request?.mode };
  let last = -Infinity, timer, finished = false, publishedRevision = -1, revision = 0;
  function emit(force) {
    const now = performance.now();
    if (publishedRevision === revision) return;
    if (!force && now - last < progressIntervalMs) {
      timer ??= setTimeout(() => { timer = undefined; emit(true); }, progressIntervalMs - (now - last));
      timer.unref?.();
      return;
    }
    last = now;
    clearTimeout(timer);
    timer = undefined;
    publishedRevision = revision;
    publish({ ...state, elapsedMs: Math.round(now - start) });
  }
  const item = id => {
    if (state.currentItemId !== id) revision++;
    state.currentItemId = id; state.currentLabel = titles[id];
    if (!finished) emit(false);
  };
  function add(bytes, files) {
    state.completedBytes += bytes;
    state.completedFiles += files;
    state.totalBytes = Math.max(state.completedBytes, state.totalBytes);
    state.totalFiles = Math.max(state.completedFiles, state.totalFiles);
    revision++;
    emit(false);
  }
  return {
    phase(phase) {
      state.phase = phase; state.currentItemId = state.currentLabel = undefined;
      revision++; emit(true);
    },
    plan({ bytes, files, prepared }) {
      state.completedBytes = prepared.bytes;
      state.completedFiles = prepared.files;
      state.totalBytes = bytes;
      state.totalFiles = files;
    },
    item,
    file(size) {
      let counted = 0;
      return {
        bytes(value) {
          value = Math.min(value, size);
          if (value > counted) { add(value - counted, 0); counted = value; }
        },
        finish() { add(size - counted, 1); },
        skip() {
          state.totalBytes -= size - counted;
          state.totalFiles--;
          revision++; emit(false);
        },
      };
    },
    staged(id, bytes) { item(id); add(bytes, 1); },
    finish(result) {
      finished = true;
      state.phase = result.status;
      state.result = result;
      state.message = result.warnings[0];
      item(undefined);
      revision++;
      emit(true);
    },
  };
}

function createV221MigrationHost({ profile, legacyTaskRoot, authority, chooseDirectory, boot = {},
  tryAcquireStorageMutation = () => () => {}, onProgress, ocrInstaller, onNetMigrated, safeStorage }) {
  const enabled = profile?.layout?.layoutVersion === 3;
  const sourceInfo = sourceDir => resolveMigrationSource(sourceDir, { profile, legacyTaskRoot, authority });
  let active, activeCancel, activeOwner, finishing, closing = false, latest, sequence = 0, installerFailureReported = false;
  const targetSharedRoot = profile?.layout?.sharedDataRoot ?? '';
  const resultFor = (status, warnings) => ({ status, warnings, targetSharedRoot, migratedBytes: 0, copiedCount: 0, movedCount: 0, linkedCount: 0 });
  async function inspectV221Directory(sourceDir) {
    if (!enabled) return reject('', 'not-es-dir', '此运行方式没有独立的导入目标。');
    const source = sourceInfo(sourceDir);
    if (!source.valid) return source;
    const warnings = [], groups = await inventory(source, new Set(ids), warnings, false, ocrInstaller);
    const items = ids.map(id => {
      const files = groups.get(id);
      return { id, label: titles[id], bytes: files.reduce((total, row) => total + row.bytes, 0), count: files.length,
        present: files.length > 0, sameDriveFast: source.sameDrive && files.length > 0 && files.every(row => id === 'user-weights' || id === 'net-runtime' && immutableRuntimeMember(row.relative)) };
    });
    return { sourceDir: source.sourceDir, valid: true, detectedVersion: source.detectedVersion,
      detectedChannel: source.detectedChannel, sourceKind: source.sourceKind, sameDrive: source.sameDrive,
      totalBytes: items.reduce((sum, item) => sum + item.bytes, 0), items, ...(warnings.length ? { message: warnings.join('\n') } : {}) };
  }
  async function execute(request, installerState, progress, signal) {
    const installerResume = installerState !== undefined;
    if (installerResume && boot.installerFailure) return resultFor('failed', [boot.installerFailure]);
    if (!enabled || !request || !['move-if-same-drive', 'copy'].includes(request.mode) ||
        (request.itemIds !== undefined && (!Array.isArray(request.itemIds) || request.itemIds.length > ids.length || request.itemIds.some(id => !ids.includes(id)))))
      return resultFor('failed', ['迁移请求无效。']);
    const source = sourceInfo(request.sourceDir);
    const sourceFailure = !source.valid ? source.message : installerState?.manifestSha256 && installerState.manifestSha256 !== source.manifestSha256
      ? '导入来源的活动程序槽已改变。已保留档案，可从设置中重新导入。' : null;
    if (sourceFailure) {
      if (installerResume) receipt(profile, { installerSourceUnavailable: true, installerPendingShared: false,
        pendingSharedScopes: [], pendingScience: false, warnings: [sourceFailure] });
      return resultFor('failed', [sourceFailure]);
    }
    const selected = new Set(request.itemIds ?? ids);
    if (selected.size === 0) return resultFor('failed', ['请选择要导入的项目。']);
    const importPrivate = !installerResume && [...selected].some(id => !immediateItems.has(id));
    if (importPrivate && !missing(pendingFile(profile))) return resultFor('failed', ['已有待重启的档案导入。']);
    const warnings = [...(installerState?.installerProfileWarnings ?? installerState?.warnings ?? [])], result = resultFor('completed', warnings);
    const prepared = installerState?.installerPrepared ?? { bytes: 0, files: 0 };
    if (installerResume) {
      result.copiedCount = installerState.profileFilesCopied ?? 0;
      result.migratedBytes = installerState.profileBytesCopied ?? 0;
    }
    const pending = new Set(pendingScopes(installerState));
    const priorWarnings = installerState?.warnings ?? [];
    const pendingScience = new Set(pendingScienceDirectories(installerState));
    let unpublishedStage;
    const saveScopes = (change = {}) => receipt(profile, { alreadyMigratedFrom: source.sourceDir,
      manifestSha256: source.manifestSha256, installerPendingShared: pending.size > 0,
      pendingSharedScopes: [...pending], pendingScienceDirectories: [...pendingScience], warnings, ...change });
    // Preserve unresolved warnings from an earlier run if this scope isn't in the current attempt.
    for (const value of priorWarnings) {
      if (!warnings.includes(value) && (hasWarningFor([value], [...sharedItems]) && !selected.has('net-runtime') ||
          hasWarningFor([value], ['ocr-molvec']) && !selected.has('ocr-molvec'))) warnings.push(value);
    }
    try {
      const scanWarnings = [];
      const groups = await inventory(source, selected, scanWarnings, importPrivate, ocrInstaller, signal, installerResume ? pendingScience : undefined);
      signal.throwIfAborted();
      for (const warning of scanWarnings) if (!warnings.includes(warning)) warnings.push(warning);
      let bytes = prepared.bytes, files = prepared.files;
      const layoutAliases = groups.get('preferences').filter(row => row.route === 'profile' && /^workbench-layout-v[123]\.json$/.test(row.relative));
      const newestLayout = layoutAliases.sort((a, b) => b.relative.localeCompare(a.relative))[0];
      for (const rows of groups.values()) {
        for (const row of rows) {
          if (layoutAliases.includes(row) && row !== newestLayout) continue;
          bytes += row.bytes;
          files++;
        }
      }
      progress.plan({ bytes, files, prepared });
      progress.phase('transferring');
      if ([...sharedItems].some(id => selected.has(id))) {
        let netComplete = !hasWarningFor(scanWarnings, [...sharedItems]);
        const hasNetRows = [...sharedItems].some(id => groups.get(id).length);
        const release = hasNetRows ? await tryAcquireStorageMutation(targetSharedRoot) : () => {};
        if (release) {
          const runtimeTarget = path.join(profile.paths.data, 'net-runtime');
          let proofs;
          try {
            signal.throwIfAborted();
            if (groups.get('net-runtime').length) {
              try { proofs = managedMigrationProofs({ source, target: runtimeTarget, profile, safeStorage }); }
              catch { /* The checked hash fallback is valid for old recipes and unavailable receipts. */ }
            }
            for (const [group, target] of [['net-runtime', runtimeTarget], ['user-weights', profile.paths.netWeights]]) {
              if (groups.get(group).length)
                netComplete = await writeRows({ rows: groups.get(group), destination: target, profile, mode: request.mode, warnings,
                  group, result, sourceCache: source.oldCache, progress, signal, verifyManaged: group === 'net-runtime' ? proofs?.verify : undefined }) && netComplete;
            }
          } finally { proofs?.dispose(); await release(); }
        } else {
          warnings.push('共享运行库正在更新或整理，稍后可重试。');
          netComplete = false;
        }
        if (netComplete) pending.delete('net');
        if (installerResume) saveScopes();
        if (netComplete && groups.get('net-runtime').length) {
          try { onNetMigrated?.(); } catch { /* Optional derived cache is independent from committed migration. */ }
        }
      }
      const ocrRows = groups.get('ocr-molvec');
      let ocrComplete = !hasWarningFor(scanWarnings, ['ocr-molvec']);
      if (ocrRows.length) {
        const group = 'ocr-molvec';
        progress.item(group);
        try {
          const imported = await ocrInstaller.importOffline(ocrRows[0].directory, bytes => progress.staged(group, bytes), signal);
          if (imported) {
            result.copiedCount += imported.files;
            result.migratedBytes += imported.bytes;
          } else {
            // The destination already had the same fully verified component.
            for (const row of ocrRows) progress.staged(group, row.bytes);
          }
        } catch {
          signal.throwIfAborted();
          ocrComplete = false;
          warn(warnings, group, '识别组件暂未导入，旧版与当前可用组件均保留。');
        }
      }
      if (selected.has('ocr-molvec')) {
        if (ocrComplete) pending.delete('ocr');
        if (installerResume) saveScopes();
      }
      progress.phase('staging-profile');
      await new Promise(resolve => setImmediate(resolve));
      signal.throwIfAborted();
      if (importPrivate) {
        const { id, stage } = stagePrivate(profile, source, selected, warnings, progress.staged);
        unpublishedStage = id;
        for (const name of scienceDirectories) {
          const rows = groups.get('preferences').filter(row => row.route === name);
          // Scientific record directories may be large. Verify and stage while the workbench remains usable.
          if (!rows.length) continue;
          const candidate = path.join(stage, name + '-incoming');
          if (await writeRows({ rows, destination: candidate, profile, mode: 'copy', warnings, group: 'preferences', result, progress, signal }))
            fs.renameSync(candidate, path.join(stage, name));
        }
        progress.phase('finalizing');
        signal.throwIfAborted();
        saveJson(pendingFile(profile), { id, selected: [...selected], sourceDir: source.sourceDir,
          manifestSha256: source.manifestSha256, warnings });
        unpublishedStage = undefined;
        result.restartRequired = true;
      } else {
        if (installerResume && selected.has('preferences')) {
          for (const name of pendingScience) {
            const rows = groups.get('preferences').filter(row => row.route === name);
            if (!rows.length) { pendingScience.delete(name); continue; }
            const target = path.join(profile.paths.profile, name);
            if (!missing(target)) {
              if (!await sameScienceRows(rows, target, progress, signal)) warn(warnings, 'preferences', '当前通道已有同类科学记录，已保留原件。');
              pendingScience.delete(name);
              saveScopes();
              continue;
            }
            const id = randomUUID(), stage = privateStage(profile, id);
            createDirectory(fs, profile.paths.license, stage);
            recordMigrationStage(stage, id, profile.layout.channel);
            unpublishedStage = id;
            const candidate = path.join(stage, name + '-incoming');
            if (await writeRows({ rows, destination: candidate, profile, mode: 'copy', warnings, group: 'preferences', result, progress, signal })) {
              signal.throwIfAborted();
              if (!missing(target)) {
                warn(warnings, 'preferences', '当前通道已创建同类科学记录，旧版记录保留在暂存目录。');
                rememberRecoveryStage(profile, id);
                unpublishedStage = undefined;
                pendingScience.delete(name);
                saveScopes();
                continue;
              }
              if (checkedDirectory(fs, profile.paths.profile) !== profile.identities.profile) throw Error('Profile directory changed');
              fs.renameSync(candidate, target);
              receipt(profile, retirement(profile, id, {}));
            } else rememberRecoveryStage(profile, id);
            unpublishedStage = undefined;
            pendingScience.delete(name);
            saveScopes();
          }
        }
        progress.phase('finalizing');
        signal.throwIfAborted();
        if (installerResume) saveScopes({ installerStatus: pending.size ? 'partial' : 'completed' });
        else receipt(profile, { alreadyMigratedFrom: source.sourceDir, manifestSha256: source.manifestSha256, warnings });
      }
      if (warnings.length) result.status = 'partial';
    } catch {
      if (signal.aborted) {
        result.status = 'cancelled';
        warnings.unshift('已取消导入。已完成的项目和原目录已保留，可从设置重新导入其余项目。');
        if (unpublishedStage) {
          const owned = await privateCandidate(profile.paths.license, unpublishedStage, profile.layout.channel, stageMember, false).catch(() => null);
          if (!owned || (await removeInventory(owned.path, owned.inventory)).errors.length) rememberRecoveryStage(profile, unpublishedStage);
        }
        if (installerResume) saveScopes({ installerStatus: 'cancelled' });
        else receipt(profile, { manualMigrationStatus: 'cancelled', manualMigrationSource: source.sourceDir, warnings });
      } else {
        if (unpublishedStage) rememberRecoveryStage(profile, unpublishedStage);
        warn(warnings, '导入', '数据暂未全部接续，原版目录及现有配置已保留。');
        result.status = result.copiedCount || result.linkedCount ? 'partial' : 'failed';
        if (installerResume) saveScopes({ installerStatus: result.status });
      }
    }
    delete result.runtimeConflicted;
    return result;
  }
  function startRun(request, owner, installerState) {
    if (closing || active || finishing) return Promise.resolve(resultFor('failed', ['导入服务正在处理资料或关闭，请稍后重试。']));
    const origin = installerState === undefined ? 'dialog' : 'installer';
    const controller = new AbortController();
    const { signal } = controller;
    activeCancel = controller;
    activeOwner = owner;
    const progress = migrationProgress({ origin, request, publish(value) {
      const snapshot = { ...value, sequence: ++sequence };
      latest = { owner, snapshot };
      try { onProgress?.(snapshot, owner); } catch { /* Closing an observer does not interrupt transfer. */ }
    } });
    active = Promise.resolve().then(async () => {
      progress.phase('inspecting');
      // Resolve invalid requests without creating a storage lease for them.
      if (!enabled || !profile.paths?.license || boot.installerFailure && installerState !== undefined) return execute(request, installerState, progress, signal);
      const release = await acquireInstallationMutation(profile.layout.installRoot);
      if (!release) {
        signal.throwIfAborted();
        return resultFor('failed', ['安装目录正在维护，请稍后重试。']);
      }
      try { return await execute(request, installerState, progress, signal); }
      finally { await release(); }
    }).catch(() => signal.aborted ? resultFor('cancelled', ['已取消导入，原件已保留。']) :
      resultFor('failed', ['无法读取旧版档案或当前导入状态，原件已保留。'])).then(result => {
      activeCancel = undefined;
      progress.finish(result);
      return result;
    }).finally(() => { active = activeCancel = activeOwner = undefined; });
    return active;
  }
  async function temporaryStorage() {
    if (!enabled || closing) return [];
    try {
      const candidates = await migrationCandidates(profile, migrationReferences(profile), stageMember);
      const busy = await hasStorageMutation(targetSharedRoot);
      return candidates.map(item => visibleMigrationCandidate(item, Boolean(active || finishing || busy)));
    } catch { return []; }
  }
  async function reclaimTemporaryStorage(ids) {
    const result = { removedBytes: 0, skippedIds: [...ids], errors: [] };
    if (!enabled || closing || active || finishing) return result;
    const releases = [];
    try {
      const candidates = await migrationCandidates(profile, migrationReferences(profile), stageMember);
      const selected = new Set(ids), chosen = candidates.filter(item => selected.has(item.id));
      const roots = new Set(chosen.map(item => item.stageId ? profile.layout.installRoot : item.root));
      for (const root of [...roots].sort()) {
        const release = await tryAcquireStorageReclaim(root);
        if (!release) return result;
        releases.push(release);
      }
      const final = await migrationCandidates(profile, migrationReferences(profile), stageMember);
      const verified = new Map(chosen.map(item => [item.id, item.path]));
      for (const item of final) {
        if (verified.get(item.id) !== item.path) continue;
        const removed = await removeInventory(item.path, item.inventory);
        result.removedBytes += removed.removedBytes;
        if (removed.errors.length) result.errors.push(...removed.errors);
        else result.skippedIds = result.skippedIds.filter(id => id !== item.id);
      }
    } catch { result.errors.push('部分旧版导入暂存未能安全清理，已保留。'); }
    finally { for (const release of releases.reverse()) await release(); }
    return result;
  }
  return {
    async readOnboardingState() {
      const state = enabled ? jsonAt(stateFile(profile)) : null;
      const pending = enabled ? readPending(profile) : null;
      return { shouldPrompt: enabled && (Boolean(pending) || !state?.dismissed && !state?.alreadyMigratedFrom),
        installRoot: profile?.layout?.installRoot ?? '', sharedDataRoot: targetSharedRoot,
        ...(state?.alreadyMigratedFrom ? { alreadyMigratedFrom: state.alreadyMigratedFrom } : {}),
        ...(enabled && profile.layout.migrationSource ? { suggestedSourceDir: profile.layout.migrationSource } : {}),
        ...(pending ? { restartRequired: true } : {}), ...(boot.warning ? { warning: boot.warning } : {}),
        ...(Array.isArray(state?.warnings) && state.warnings.length ? { warnings: state.warnings } : {}) };
    },
    async chooseV221Directory(owner) { return enabled ? await chooseDirectory(owner, profile.layout.migrationSource) : null; },
    inspectV221Directory,
    executeV221Migration: (request, owner) => startRun(request, owner),
    isMutating: () => Boolean(active || finishing),
    cancel(owner) {
      if (!activeCancel || activeCancel.signal.aborted || owner !== undefined && activeOwner !== undefined && owner !== activeOwner) return false;
      activeCancel.abort();
      return true;
    },
    readV221MigrationProgress(owner) {
      return latest && (latest.snapshot.origin === 'installer' || latest.owner === owner) ? latest.snapshot : null;
    },
    finishBrowserPreferences(electron) {
      if (!enabled || closing || active) return;
      finishing ??= (async () => {
        const release = await acquireInstallationMutation(profile.layout.installRoot);
        if (!release) return;
        try {
          await finishBrowserPreferences(profile, electron);
          await finishMcpClientIdentities(profile);
          await cleanConsumedStages(profile);
        } finally { await release(); }
      })().finally(() => { finishing = undefined; });
      return finishing;
    },
    async close() { closing = true; await Promise.allSettled([active, finishing]); },
    temporaryStorage, reclaimTemporaryStorage,
    async dismissOnboarding() { if (enabled) receipt(profile, { dismissed: true }); },
    async startInstallerImport() {
      if (!enabled || !profile.layout.importSelected) return;
      if (active) return;
      if (boot.installerFailure && installerFailureReported) return;
      const state = boot.installerFailure ? {} : jsonAt(stateFile(profile));
      if (state?.installerStatus === 'cancelled' || state?.installerSourceUnavailable) return;
      const pending = pendingScopes(state);
      const items = [...(pending.includes('net') ? sharedItems : []), ...(pending.includes('ocr') ? ['ocr-molvec'] : [])];
      if (pendingScienceDirectories(state).length) items.push('preferences');
      if (!boot.installerFailure && !items.length) {
        if (state?.installerPendingShared) receipt(profile, { installerPendingShared: false, pendingSharedScopes: [], pendingScience: false });
        return;
      }
      installerFailureReported ||= Boolean(boot.installerFailure);
      return startRun({ sourceDir: profile.layout.migrationSource, mode: 'move-if-same-drive', itemIds: items }, undefined, state);
    },
  };
}

module.exports = { applyPendingV221Migration, createV221MigrationHost };
