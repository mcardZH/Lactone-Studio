'use strict';

const { isDeepStrictEqual } = require('node:util');
const fs = require('node:fs');
const path = require('node:path');
const { protection } = require('./mcp/dpapi.cjs');
const { createHash, createCipheriv, createDecipheriv, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const { hostname, userInfo } = require('node:os');
const { checkedDirectory } = require('./portable-profile.cjs');

const version = Buffer.from('v10');
const dpapi = Buffer.from('DPAPI');
const credentialsError = () => Error('Windows 凭据无法通过当前用户安全打开。');

function protect(action, data) {
  try { return protection()[action](data); }
  catch { throw credentialsError(); }
}
function read(file, publicationLink = false) {
  try {
    const parent = checkedDirectory(fs, path.dirname(file));
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || !(stat.nlink === 1 || publicationLink && stat.nlink === 2) || stat.size > 4 * 1024 * 1024) throw credentialsError();
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const after = fs.lstatSync(file);
    if (stat.dev !== after.dev || stat.ino !== after.ino || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs ||
        !publicationLink && stat.ctimeMs !== after.ctimeMs ||
        checkedDirectory(fs, path.dirname(file)) !== parent) throw credentialsError();
    return data;
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function createKey() {
  const raw = randomBytes(32);
  try { return { encrypted_key: Buffer.concat([dpapi, protect('protect', raw)]).toString('base64'), keyId: fingerprint(raw) }; }
  finally { raw.fill(0); }
}

function unwrap(value) {
  const payload = typeof value === 'string' && Buffer.from(value, 'base64');
  if (!payload || !payload.subarray(0, dpapi.length).equals(dpapi)) throw credentialsError();
  const raw = protect('unprotect', payload.subarray(dpapi.length));
  if (raw.length === 32) return raw;
  raw.fill(0);
  throw credentialsError();
}

function removeStagingFile(file) {
  try { fs.unlinkSync(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function publish(file, record, previous) {
  const directory = path.dirname(file), parent = checkedDirectory(fs, directory);
  const temporary = path.join(directory, '.v221-os-key-' + randomUUID());
  fs.writeFileSync(temporary, JSON.stringify(record) + '\n', { flag: 'wx', mode: 0o600, flush: true });
  try {
    if (checkedDirectory(fs, directory) !== parent) throw credentialsError();
    if (previous) {
      const current = read(file);
      if (!isDeepStrictEqual(current, previous)) throw credentialsError();
      fs.renameSync(temporary, file);
    } else fs.linkSync(temporary, file);
  } finally {
    if (checkedDirectory(fs, directory) === parent) {
      removeStagingFile(temporary);
    }
  }
}

function currentOwnerId() {
  return createHash('sha256').update(hostname() + '\0' + userInfo().username).digest('hex').slice(0, 20);
}

const fingerprint = raw => createHash('sha256').update(raw).digest('hex');
function keyIdentity(wrapped) {
  const raw = unwrap(wrapped);
  try { return fingerprint(raw); }
  finally { raw.fill(0); }
}

/** Bidirectional channel reuse, with exclusive first publication and no deployed-key replacement. */
function synchronizeChromiumKey(profile, { deferGeneration = false, sourceCache } = {}) {
  if (process.platform !== 'win32') return { ready: true };
  const sharedFile = path.join(profile.paths.data, '.os-crypt-v1-' + currentOwnerId() + '.json');
  const localFile = path.join(profile.paths.cache, 'Local State');
  const local = read(localFile), localKey = local?.os_crypt?.encrypted_key;
  let shared = read(sharedFile, true);
  if (!shared) {
    const imported = sourceCache && read(path.join(sourceCache, 'Local State'))?.os_crypt?.encrypted_key;
    if (!localKey && !imported && deferGeneration) return { ready: false };
    const existing = localKey || imported;
    const created = existing ? { encrypted_key: existing, keyId: keyIdentity(existing) } : createKey();
    try { publish(sharedFile, { schemaVersion: 1, ...created }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    shared = read(sharedFile, true);
  }
  if (shared?.schemaVersion !== 1 || typeof shared.encrypted_key !== 'string' || !/^[a-f0-9]{64}$/.test(shared.keyId)) throw credentialsError();
  // Chromium can change the DPAPI envelope when enabling OS key auditing. The underlying AES key is unchanged.
  if (localKey) return { ready: true, divergent: localKey !== shared.encrypted_key && keyIdentity(localKey) !== shared.keyId };
  // Verify that this same user can decrypt the shared key before the first adoption.
  if (keyIdentity(shared.encrypted_key) !== shared.keyId) throw credentialsError();
  publish(localFile, { ...local, os_crypt: { ...local?.os_crypt, encrypted_key: shared.encrypted_key } }, local);
  return { ready: true, divergent: false };
}

function validateChromiumKey(cache) {
  if (process.platform !== 'win32') return;
  const record = read(path.join(cache, 'Local State'));
  if (record?.os_crypt?.encrypted_key) unwrap(record.os_crypt.encrypted_key).fill(0);
}

/** Rewrap Electron Windows v10 safeStorage ciphertext entirely in memory. */
function credentialCipher(sourceCache, destinationCache) {
  const from = read(path.join(sourceCache, 'Local State'))?.os_crypt?.encrypted_key;
  const to = read(path.join(destinationCache, 'Local State'))?.os_crypt?.encrypted_key;
  if (from === to) return { transform: value => value, dispose() {} };
  if (process.platform !== 'win32') throw credentialsError();
  const old = unwrap(from);
  let next;
  try { next = unwrap(to); }
  catch (error) { old.fill(0); throw error; }
  if (timingSafeEqual(old, next)) {
    old.fill(0);
    next.fill(0);
    return { transform: value => value, dispose() {} };
  }
  return {
    transform(value) {
      const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, 'base64');
      if (bytes.length < 32 || !bytes.subarray(0, 3).equals(version)) throw credentialsError();
      const decrypt = createDecipheriv('aes-256-gcm', old, bytes.subarray(3, 15));
      decrypt.setAuthTag(bytes.subarray(-16));
      const iv = randomBytes(12), encrypt = createCipheriv('aes-256-gcm', next, iv);
      const head = decrypt.update(bytes.subarray(15, -16));
      let tail;
      try {
        tail = decrypt.final();
        const ciphertext = Buffer.concat([version, iv, encrypt.update(head), encrypt.update(tail), encrypt.final(), encrypt.getAuthTag()]);
        return Buffer.isBuffer(value) ? ciphertext : ciphertext.toString('base64');
      } finally { head.fill(0); tail?.fill(0); }
    },
    dispose() { old.fill(0); next.fill(0); },
  };
}

function rewrapV221OwnedPreferences(sourceCache, destinationCache) {
  const cipher = credentialCipher(sourceCache, destinationCache);
  return {
    assistant(settings) {
      for (const provider of Object.values(settings.profiles ?? {})) {
        if (typeof provider.ciphertext === 'string') provider.ciphertext = cipher.transform(provider.ciphertext);
      }
      return settings;
    },
    vault(record) {
      const entries = record.value?.entries;
      if (record.schemaVersion !== 1 || !entries || typeof entries !== 'object' || Array.isArray(entries)) throw credentialsError();
      for (const [id, value] of Object.entries(entries)) {
        if (!/^environment-credential:[a-f0-9]{64}$/.test(id) || typeof value !== 'string') throw credentialsError();
        entries[id] = cipher.transform(value);
      }
      record.sha256 = createHash('sha256').update(JSON.stringify(record.value)).digest('hex');
      return record;
    },
    integrity(ciphertext) { return cipher.transform(ciphertext); },
    dispose: cipher.dispose,
  };
}

module.exports = { synchronizeChromiumKey, validateChromiumKey, rewrapV221OwnedPreferences, currentOwnerId };
