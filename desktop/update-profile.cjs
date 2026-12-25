'use strict';

const { isDeepStrictEqual } = require('node:util');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { constants: { COPYFILE_EXCL } } = fs;
const { checkedDirectory } = require('./portable-profile.cjs');
const { validateWorkbenchPreferences } = require('./preferences.cjs');
const { validateModelDisplay, validateNamedStructurePresets, createDefaultModelDisplay } = require('./model-display-preferences.cjs');
const { validateModelHoldKeys } = require('./model-hold-key-preferences.cjs');
const { validateSurfaceAppearance, validateNamedOrbitalPresets } = require('./surface-display-preferences.cjs');
const { validateComputeResources } = require('./compute-resources.cjs');
const { providers, normalizeProfile } = require('./mcp-model-providers.cjs');
const { validatePersonalFragmentLibrary, serializePersonalFragmentLibrary } = require('./personal-fragments-schema.mjs');
const { isSecret } = require('./mcp/wire.cjs');
const { ASSETS, importedWeightPath, weightIdentityFromSelection } = require('./net-model-registry.cjs');

const grantsFile = 'mcp-clients-v1.json';
const assistantFile = 'mcp-assistant-settings.json';
const instructionsFile = 'mcp-assistant-instructions.txt';
const migrationFile = 'update-profile-migration-v1.json';
const decode = new TextDecoder('utf-8', { fatal: true });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const identity = stat => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
const fileId = stat => `${stat.dev}:${stat.ino}`;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');

function check(condition, message) {
  if (!condition) throw Error(message);
}

function profileTag(version, revision = '') {
  check(typeof version === 'string' && /^\d+\.\d+\.\d+(?:-dev(?:\.[1-9]\d*|[1-9]\d{0,7}))?$/.test(version)
    && typeof revision === 'string' && (!revision || /^r(?:[2-9]|[1-9]\d+)$/.test(revision)), 'Invalid migration profile identity');
  return 'v' + version + (revision ? '-' + revision : '');
}

function statMaybe(file) {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function ordinaryFile(file) {
  const stat = statMaybe(file);
  check(!stat || stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1, 'Path must name an ordinary private file');
  return stat;
}

function ordinaryDirectory(directory) {
  return statMaybe(directory) ? checkedDirectory(fs, directory) : null;
}

function readJson(file) {
  const parent = checkedDirectory(fs, path.dirname(file));
  const selected = ordinaryFile(file);
  if (!selected) return null;
  const descriptor = fs.openSync(file, 'r');
  try {
    check(identity(fs.fstatSync(descriptor)) === identity(selected), 'Preference changed while opening');
    const data = fs.readFileSync(descriptor);
    check(data.length === selected.size && identity(ordinaryFile(file)) === identity(selected)
      && checkedDirectory(fs, path.dirname(file)) === parent, 'Preference changed while reading');
    return { value: JSON.parse(decode.decode(data)), selected };
  } finally { fs.closeSync(descriptor); }
}

// Use an exclusive file and link on first publication. Only replace the exact
// existing file when a security record has to be narrowed after a retry.
function publish(file, parent, fill, { replace, record, verify } = {}) {
  const directory = path.dirname(file);
  const temporary = path.join(directory, '.update-profile-' + randomUUID() + '.tmp');
  check(checkedDirectory(fs, directory) === parent, 'Migration destination changed');
  let prepared;
  try {
    fill(temporary);
    prepared = ordinaryFile(temporary);
    check(prepared && checkedDirectory(fs, directory) === parent, 'Migration staging changed');
    verify?.(temporary);
    record?.(prepared);
    check(identity(ordinaryFile(temporary)) === identity(prepared)
      && checkedDirectory(fs, directory) === parent, 'Migration staging changed before publication');
    if (replace) {
      check(identity(ordinaryFile(file)) === identity(replace), 'Migration destination file changed');
      fs.renameSync(temporary, file);
    } else {
      fs.linkSync(temporary, file);
    }
  } finally {
    if (prepared && checkedDirectory(fs, directory) === parent) {
      const stat = statMaybe(temporary);
      if (stat?.isFile() && !stat.isSymbolicLink() && stat.dev === prepared.dev && stat.ino === prepared.ino) {
        fs.unlinkSync(temporary);
      }
    }
  }
}

function writeBuffer(file, parent, data, replace, record) {
  publish(file, parent, temporary => {
    const descriptor = fs.openSync(temporary, 'wx', 0o600);
    try { fs.writeFileSync(descriptor, data); fs.fsyncSync(descriptor); }
    finally { fs.closeSync(descriptor); }
  }, { replace, record });
}

function fileSha256(file) {
  const descriptor = fs.openSync(file, 'r');
  try {
    const digest = createHash('sha256');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let size;
    while ((size = fs.readSync(descriptor, buffer)) > 0) digest.update(buffer.subarray(0, size));
    return digest.digest('hex');
  } finally { fs.closeSync(descriptor); }
}

function copyMember(from, to, fromParent, toParent, expectedSha256) {
  const before = ordinaryFile(from);
  check(before && checkedDirectory(fs, path.dirname(from)) === fromParent, 'Migration source changed');
  publish(to, toParent, temporary => fs.copyFileSync(from, temporary, COPYFILE_EXCL), {
    verify(temporary) {
      check(identity(ordinaryFile(from)) === identity(before)
        && checkedDirectory(fs, path.dirname(from)) === fromParent, 'Migration source changed during copy');
      check(fileSha256(temporary) === (expectedSha256 ?? fileSha256(from)), 'Migration digest does not match');
      check(identity(ordinaryFile(from)) === identity(before), 'Migration source changed during verification');
    },
  });
}

function schema(value, versions, key = 'schemaVersion') {
  check(object(value) && versions.includes(value[key]), 'Unsupported preference format');
  return value;
}

function validRows(rows, validate, report) {
  if (!Array.isArray(rows)) { report(); return []; }
  const result = [];
  for (const row of rows) {
    try { validate([...result, row]); result.push(row); }
    catch { report(); }
  }
  return result;
}

function modelAppearance(value, report) {
  schema(value, [1]);
  check(object(value.display), 'Invalid model appearance');
  let display;
  try { display = validateModelDisplay(value.display); }
  catch {
    display = createDefaultModelDisplay();
    for (const [key, field] of Object.entries(value.display)) {
      try { display = validateModelDisplay({ ...display, [key]: field }); }
      catch { report(); }
    }
  }
  return { schemaVersion: 1, display, ...(Object.hasOwn(value, 'namedPresets')
    ? { namedPresets: validRows(value.namedPresets, validateNamedStructurePresets, report) } : {}) };
}

function surfaceAppearance(value, report) {
  schema(value, [1, 2]);
  check(object(value.value), 'Invalid surface appearance');
  const families = [];
  for (const [family, appearance] of Object.entries(value.value)) {
    try { families.push([family, validateSurfaceAppearance(family, appearance)]); }
    catch { report(); }
  }
  const namedOrbitalPresets = value.schemaVersion === 2
    ? validRows(value.namedOrbitalPresets, validateNamedOrbitalPresets, report) : [];
  return { schemaVersion: namedOrbitalPresets.length ? 2 : 1, value: Object.fromEntries(families),
    ...(namedOrbitalPresets.length ? { namedOrbitalPresets } : {}) };
}

function assistantSettings(value, report) {
  check(object(value?.profiles), 'Invalid assistant settings');
  const profiles = [];
  for (const [provider, fields] of Object.entries(value.profiles)) {
    if (!Object.hasOwn(providers, provider) || !object(fields)) { report(); continue; }
    try {
      const { model, baseUrl, protocol } = normalizeProfile(provider, {
        model: fields.model, baseUrl: fields.baseUrl, protocol: fields.protocol,
      });
      const result = { model, baseUrl, protocol };
      if (typeof fields.ciphertext === 'string' && fields.ciphertext) result.ciphertext = fields.ciphertext;
      if (object(fields.reasoningPreferences)) result.reasoningPreferences = fields.reasoningPreferences;
      profiles.push([provider, result]);
    } catch { report(); }
  }
  return { provider: Object.hasOwn(providers, value.provider) ? value.provider : 'openai', profiles: Object.fromEntries(profiles) };
}

const fields = [
    ['workbench-layout-v3.json', validateWorkbenchPreferences, ['workbench-layout-v2.json', 'workbench-layout-v1.json']],
    ['model-display-preferences-v1.json', modelAppearance],
    ['surface-display-preferences-v1.json', surfaceAppearance],
    ['model-hold-key-preferences-v1.json', data => ({ schemaVersion: 1, bindings: validateModelHoldKeys(schema(data, [1]).bindings) })],
    ['compute-resource-preferences-v1.json', data => {
      schema(data, [1, 2]);
      const { threads, memoryBudgetBytes, outputBudgetBytes } = data.value;
      validateComputeResources({ threads, memoryBudgetBytes, ...(outputBudgetBytes === undefined ? {} : { outputBudgetBytes }) });
      return data;
    }],
    ['personal-fragments-v1.json', data => Buffer.from(serializePersonalFragmentLibrary(validatePersonalFragmentLibrary(data)))],
    ['orbital-backend.json', data => schema(data, [1], 'schema')],
    ['gxtb-backend.json', data => schema(data, [1], 'schema')],
    [assistantFile, assistantSettings],
];

function migratePreferences(from, target, targetIdentity, report, copied, journal, prepareCredentials, include = () => true, onMember) {
  for (const [name, transform, olderNames = []] of fields) {
    if (!include(name)) continue;
    const destination = path.join(target, name);
    if ([name, ...olderNames].some(candidate => ordinaryFile(path.join(target, candidate)))) continue;
    for (const candidate of [name, ...olderNames]) {
      let output, inputBytes;
      try {
        const source = readJson(path.join(from, candidate));
        if (!source) continue;
        const converted = transform(source.value, () => report(name, 'unsupported-field'));
        if (name === assistantFile && Object.values(converted.profiles).some(item => item.ciphertext)) {
          prepareCredentials();
        }
        output = Buffer.isBuffer(converted) ? converted : json(converted);
        inputBytes = source.selected.size;
      } catch { report(name, 'unreadable-preference'); continue; }
      writeBuffer(destination, targetIdentity, output, undefined, journal?.file(name, output));
      copied.push(name);
      onMember?.(externalPreferences.has(name) ? 'external-tools' : 'preferences', inputBytes);
      break;
    }
  }
}

function clients(record) {
  return record?.value?.version === 1 && Array.isArray(record.value.clients)
    ? record.value.clients.filter(client => isSecret(client?.id) && typeof client.clientName === 'string')
      .map(({ id, clientName }) => ({ id, clientName }))
    : [];
}

function migrateGrants(from, target, targetIdentity, report, journal, onMember) {
  let previous, existing;
  try { previous = readJson(path.join(from, grantsFile)); }
  catch { report(grantsFile, 'unreadable-preference'); }
  const destination = path.join(target, grantsFile);
  try { existing = readJson(destination); }
  catch (error) {
    if (error instanceof SyntaxError) { report(grantsFile, 'unreadable-preference'); return; }
    throw error;
  }
  if (!previous && !existing) return;
  const authorized = clients(previous);
  // A retry may encounter a previously prepared target. Intersect grants so
  // neither profile can silently restore a grant the other has forgotten.
  const ids = new Set(clients(existing).map(({ id }) => id));
  const next = existing ? authorized.filter(({ id }) => ids.has(id)) : authorized;
  const value = { version: 1, clients: next };
  if (existing && isDeepStrictEqual(existing.value, value)) return;
  const output = json(value);
  writeBuffer(destination, targetIdentity, output, existing?.selected,
    journal?.file(grantsFile, output, existing?.selected));
  if (previous) onMember?.('mcp-grants', previous.selected.size);
}

function migrateWeights(from, target, report) {
  const source = path.join(from, 'net-models');
  const destination = path.join(target, 'net-models');
  let sourceIdentity, destinationIdentity, importedNames;
  try {
    sourceIdentity = ordinaryDirectory(source);
    if (!sourceIdentity) return 0;
    importedNames = fs.readdirSync(source);
    if (!ordinaryDirectory(destination)) fs.mkdirSync(destination);
    destinationIdentity = checkedDirectory(fs, destination);
  } catch {
    report('net-models', 'weight-directory-unavailable');
    return 0;
  }
  let count = 0;
  for (const name of importedNames) {
    const match = /^[a-z0-9][a-z0-9._-]*-([a-f0-9]{64})\.model$/.exec(name);
    if (!match) continue;
    try {
      const targetWeight = path.join(destination, name);
      if (ordinaryFile(targetWeight)) continue;
      copyMember(path.join(source, name), targetWeight, sourceIdentity, destinationIdentity, match[1]);
      count++;
    } catch {
      report('net-models', 'weight-not-copied');
    }
  }
  const asset = ASSETS['mace-mh-1'];
  const selection = `${asset.assetId}.active.json`;
  if (importedNames.includes(selection)) {
    try {
      const fromSelection = path.join(source, selection);
      const toSelection = path.join(destination, selection);
      if (!ordinaryFile(toSelection) && ordinaryFile(fromSelection)?.size <= 256) {
        const selected = weightIdentityFromSelection(asset, JSON.parse(fs.readFileSync(fromSelection, 'utf8')));
        if (selected) {
          const file = importedWeightPath(destination, asset, selected);
          if (ordinaryFile(file)?.size === selected.bytes && fileSha256(file) === selected.sha256) {
            writeBuffer(toSelection, destinationIdentity, json({ schema: 1, sha256: selected.sha256 }));
          }
        }
      }
    } catch { report('net-models', 'weight-selection-not-copied'); }
  }
  return count;
}

function localStoragePath(cache) {
  return path.join(cache, 'Local Storage', 'leveldb');
}

function migrateEncryptionKey(fromCache, targetCache, onMember) {
  if (!ordinaryDirectory(fromCache)) return;
  const source = readJson(path.join(fromCache, 'Local State'));
  const previous = source?.value?.os_crypt;
  if (typeof previous?.encrypted_key !== 'string' || !previous.encrypted_key) return;
  const destination = path.join(targetCache, 'Local State');
  if (ordinaryFile(destination)) return;
  const osCrypt = { encrypted_key: previous.encrypted_key };
  if (typeof previous.audit_enabled === 'boolean') osCrypt.audit_enabled = previous.audit_enabled;
  writeBuffer(destination, checkedDirectory(fs, targetCache), json({ os_crypt: osCrypt }));
  onMember?.('credentials-key', source.selected.size);
}

function migrateInstructions(from, target, report, journal, onMember) {
  try {
    const source = path.join(from, instructionsFile), destination = path.join(target, instructionsFile);
    if (ordinaryFile(source) && !ordinaryFile(destination)) {
      const parent = checkedDirectory(fs, from), expected = ordinaryFile(source);
      const bytes = fs.readFileSync(source);
      check(identity(ordinaryFile(source)) === identity(expected) && checkedDirectory(fs, from) === parent, 'Instructions changed during migration');
      writeBuffer(destination, checkedDirectory(fs, target), bytes, undefined, journal?.file(instructionsFile, bytes));
      onMember?.('assistant-instructions', bytes.length);
      return true;
    }
  } catch { report(instructionsFile, 'instructions-unavailable'); }
  return false;
}

function migrateLocalStorage(fromCache, targetCache, journal, onMember) {
  const source = path.join(fromCache, 'Local Storage', 'leveldb');
  const sourceIdentity = ordinaryDirectory(source);
  if (!sourceIdentity) return false;
  const targetDirectory = path.join(targetCache, 'Local Storage');
  if (!ordinaryDirectory(targetDirectory)) fs.mkdirSync(targetDirectory);
  const identityBefore = checkedDirectory(fs, targetDirectory);
  const destination = path.join(targetDirectory, 'leveldb');
  if (ordinaryDirectory(destination)) return false;
  const current = path.join(source, 'CURRENT');
  check(ordinaryFile(current)?.size <= 128, 'Invalid Local Storage manifest pointer');
  const manifest = fs.readFileSync(current, 'utf8').trim();
  check(/^MANIFEST-\d+$/.test(manifest) && ordinaryFile(path.join(source, manifest)), 'Missing Local Storage manifest');

  // Chromium owns the on-disk encoding. Copy its closed preference database
  // as a single unit, without locks, diagnostics or unrelated browser caches.
  const staging = fs.mkdtempSync(path.join(targetDirectory, '.update-leveldb-'));
  const stagingIdentity = checkedDirectory(fs, staging);
  const copied = [];
  const members = () => fs.readdirSync(source).filter(name => name === 'CURRENT' || /^MANIFEST-\d+$/.test(name) || /^\d+\.(?:ldb|sst|log)$/.test(name)).sort();
  try {
    const baseline = members().map(name => [name, identity(ordinaryFile(path.join(source, name)))]);
    for (const [name] of baseline) {
      copyMember(path.join(source, name), path.join(staging, name), sourceIdentity, stagingIdentity);
      const staged = ordinaryFile(path.join(staging, name));
      copied.push([name, identity(staged), staged.size]);
    }
    if (!isDeepStrictEqual(baseline, members().map(name => [name, identity(ordinaryFile(path.join(source, name)))])))
      throw Object.assign(Error('Local Storage changed during migration'), { code: 'V221_LOCAL_STORAGE_CHANGED' });
    check(checkedDirectory(fs, staging) === stagingIdentity && checkedDirectory(fs, targetDirectory) === identityBefore
      && !statMaybe(destination), 'Local Storage destination changed');
    journal?.storage(fs.lstatSync(staging));
    check(checkedDirectory(fs, staging) === stagingIdentity && checkedDirectory(fs, targetDirectory) === identityBefore
      && !statMaybe(destination), 'Local Storage destination changed before publication');
    fs.renameSync(staging, destination);
    if (onMember) for (const [, , size] of copied) onMember('preferences', size);
    return true;
  } finally {
    if (ordinaryDirectory(staging) === stagingIdentity) {
      for (const [name, copiedIdentity] of copied) {
        const file = path.join(staging, name);
        const stat = ordinaryFile(file);
        if (stat && identity(stat) === copiedIdentity) fs.unlinkSync(file);
      }
      if (fs.readdirSync(staging).length === 0) fs.rmdirSync(staging);
    }
  }
}

function readJournal(target) {
  const record = readJson(path.join(target, migrationFile));
  if (!record) return null;
  const { schemaVersion, transactionId, files, storage } = record.value;
  check(schemaVersion === 1 && typeof transactionId === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(transactionId)
    && object(files) && (storage === undefined || typeof storage === 'string'), 'Invalid profile migration journal');
  return record;
}

function releaseAbandonedMigration(previous, target, cache) {
  const { files, storage } = previous.value;
  const parent = checkedDirectory(fs, target);
  for (const name of [...fields.map(row => row[0]), grantsFile, instructionsFile]) {
    if (!Object.hasOwn(files, name)) continue;
    const file = path.join(target, name);
    const stat = ordinaryFile(file);
    const entry = files[name];
    if (!stat || fileId(stat) !== entry?.identity) continue;
    if (sha256(fs.readFileSync(file)) !== entry.sha256) continue;
    check(checkedDirectory(fs, target) === parent && identity(ordinaryFile(file)) === identity(stat),
      'Abandoned migration member changed before cleanup');
    fs.unlinkSync(file);
  }
  if (typeof storage === 'string') {
    const directory = localStoragePath(cache);
    const token = ordinaryDirectory(directory);
    if (token && fileId(fs.lstatSync(directory)) === storage) {
      // Chromium may have committed edits before startup failed. Preserve
      // that attempt's database independently, then start from current old preferences.
      const parent = path.dirname(directory);
      const recovery = fs.mkdtempSync(path.join(parent, '.update-profile-recovery-'));
      check(checkedDirectory(fs, directory) === token, 'Abandoned Local Storage directory changed');
      fs.renameSync(directory, path.join(recovery, 'leveldb'));
    }
  }
}

function beginJournal(profile, transactionId) {
  check(typeof transactionId === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(transactionId), 'Invalid profile migration transaction');
  const target = profile.paths.profile;
  const file = path.join(target, migrationFile);
  let previous = readJournal(target);
  const resume = previous?.value.transactionId === transactionId;
  if (previous && !resume) releaseAbandonedMigration(previous, target, profile.paths.cache);
  const value = resume ? previous.value : { schemaVersion: 1, transactionId, files: {} };
  function save() {
    writeBuffer(file, profile.identities.profile, json(value), previous?.selected);
    previous = readJournal(target);
  }
  if (!resume) save();
  return {
    file(name, bytes, replaced) {
      if (replaced && value.files[name]?.identity !== fileId(replaced)) return undefined;
      return staged => {
        value.files[name] = { identity: fileId(staged), sha256: sha256(bytes) };
        save();
      };
    },
    storage(staged) {
      value.storage = fileId(staged);
      save();
    },
  };
}

function finishUpdateProfileMigration(profile, transactionId) {
  const target = profile.paths.profile;
  const receipt = readJournal(target);
  if (!receipt || receipt.value.transactionId !== transactionId) return;
  const file = path.join(target, migrationFile);
  check(checkedDirectory(fs, target) === profile.identities.profile && identity(ordinaryFile(file)) === identity(receipt.selected),
    'Profile migration journal changed before completion');
  fs.unlinkSync(file);
}

/** Called by the elected host following the old process's exit, before any
 * settings stores or Chromium sessions access the target profile. */
function migrateUpdateProfile({ profile, fromVersion, fromRevision = '', transactionId }) {
  const fromTag = profileTag(fromVersion, fromRevision);
  const toTag = profileTag(profile.version, profile.revision);
  const from = path.join(profile.root, 'data', 'profiles', fromTag);
  const target = profile.paths.profile;
  const cache = profile.paths.cache;
  check(profile.mode === 'portable' && path.resolve(target) === path.join(profile.root, 'data', 'profiles', toTag)
    && path.resolve(cache) === path.join(profile.root, 'cache', toTag), 'Invalid portable migration root');
  const issues = [], copied = [];
  if (fromTag === toTag) return { copied, issues, weights: 0, localStorage: false };
  const targetIdentity = checkedDirectory(fs, target);
  check(targetIdentity === profile.identities.profile
    && checkedDirectory(fs, cache) === profile.identities.cache, 'Migration destination changed');
  const report = (area, reason) => {
    if (!issues.some(issue => issue.area === area && issue.reason === reason)) issues.push({ area, reason });
  };
  const journal = transactionId === undefined ? undefined : beginJournal(profile, transactionId);
  let weights = 0;
  const fromCache = path.join(profile.root, 'cache', fromTag);
  try { migrateEncryptionKey(fromCache, cache); }
  catch { report('Local State', 'credential-key-unavailable'); }
  if (ordinaryDirectory(from)) {
    migratePreferences(from, target, targetIdentity, report, copied, journal, () => {});
    migrateGrants(from, target, targetIdentity, report, journal);
    if (migrateInstructions(from, target, report, journal)) copied.push(instructionsFile);
    weights = migrateWeights(from, target, report);
  }
  let localStorage = false;
  try { localStorage = migrateLocalStorage(fromCache, cache, journal); }
  catch { report('localStorage', 'unreadable-preference'); }
  return { copied, issues, weights, localStorage };
}

/** The host calls this after Electron's ready event. The installed profile
 * remains encrypted even if an account change requires entering a key again. */
function verifyMigratedAssistantCredentials(profile, safeStorage) {
  const issues = [];
  let current;
  try {
    if (checkedDirectory(fs, profile.paths.profile) !== profile.identities.profile) throw Error('Profile replaced');
    current = readJson(path.join(profile.paths.profile, assistantFile));
  } catch { return [{ area: assistantFile, reason: 'unreadable-preference' }]; }
  for (const [provider, value] of Object.entries(current?.value?.profiles ?? {})) {
    if (!Object.hasOwn(providers, provider) || !value?.ciphertext) continue;
    try {
      check(safeStorage?.isEncryptionAvailable(), 'Encryption unavailable');
      check(Boolean(safeStorage.decryptString(Buffer.from(value.ciphertext, 'base64'))), 'Invalid remembered credential');
    } catch { issues.push({ area: assistantFile, provider, reason: 'credential-unavailable' }); }
  }
  return issues;
}

const externalPreferences = new Set(['orbital-backend.json', 'gxtb-backend.json']);
const profilePreferenceNames = new Set(fields.filter(([name]) => !externalPreferences.has(name)).flatMap(([name, , aliases = []]) => [name, ...aliases]));

/** Read and transform the existing preference formats into a private, unopened import staging profile. */
function stageV221Preferences({ from, fromCache, target, targetCache, selected, report, onMember }) {
  const copied = [];
  if (ordinaryDirectory(fromCache)) {
    try { migrateEncryptionKey(fromCache, targetCache, onMember); }
    catch { report('credentials-key', 'credential-key-unavailable'); }
    if (selected.has('preferences')) {
      try {
        try { migrateLocalStorage(fromCache, targetCache, undefined, onMember); }
        catch (error) {
          if (!['EPERM', 'EBUSY', 'EACCES', 'V221_LOCAL_STORAGE_CHANGED'].includes(error.code)) throw error;
          migrateLocalStorage(fromCache, targetCache, undefined, onMember);
        }
      }
      catch { report('preferences', 'unreadable-local-storage'); }
    }
  }
  if (ordinaryDirectory(from)) {
    migratePreferences(from, target, checkedDirectory(fs, target), report, copied, undefined, () => {},
      name => selected.has(externalPreferences.has(name) ? 'external-tools' : 'preferences'), onMember);
    if (selected.has('mcp-grants')) migrateGrants(from, target, checkedDirectory(fs, target), report, undefined, onMember);
    if (selected.has('assistant-instructions')) migrateInstructions(from, target, report, undefined, onMember);
  }
}

function keyIn(file) {
  const osCrypt = readJson(file)?.value?.os_crypt;
  return typeof osCrypt?.encrypted_key === 'string' && osCrypt.encrypted_key ? osCrypt : null;
}

/** Called before app.ready and while the channel has the Electron single-instance lock. */
function adoptV221Key(fromCache, targetCache) {
  const source = path.join(fromCache, 'Local State');
  const destination = path.join(targetCache, 'Local State');
  const sourceKey = keyIn(source);
  const targetRecord = readJson(destination);
  const targetKey = targetRecord?.value?.os_crypt?.encrypted_key;
  if (!sourceKey) return !targetKey;
  if (targetKey === sourceKey.encrypted_key) return true;
  if (targetKey) return false;
  const parent = checkedDirectory(fs, targetCache);
  writeBuffer(destination, parent, json({ ...targetRecord?.value, os_crypt: sourceKey }), targetRecord?.selected);
  return true;
}

module.exports = { migrateUpdateProfile, finishUpdateProfileMigration, verifyMigratedAssistantCredentials,
  stageV221Preferences, adoptV221Key, migrateLocalStorage, profilePreferenceNames, externalPreferences, assistantFile,
  instructionsFile, grantsFile, copyMember };
