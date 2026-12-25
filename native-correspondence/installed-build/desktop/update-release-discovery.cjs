'use strict';

const path = require('node:path');
const { currentFile, directoryIdentity, atomicWrite } = require('./portable-storage.cjs');

const latestPage = 'https://github.com/Ahey1/Ester-Studio/releases/latest';
const latestApi = 'https://api.github.com/repos/Ahey1/Ester-Studio/releases/latest';
const tagName = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const metadataLimit = 4 * 1024 * 1024;
const cacheLimit = metadataLimit + 64 * 1024;
const freshForMs = 60_000;
const decode = new TextDecoder('utf-8', { fatal: true });
const validRelease = value => tagName.test(value?.tag_name ?? '') && !value.draft && !value.prerelease;
const error = (code, message) => Object.assign(new Error(message), { code });
const unavailable = status => error('UPDATE_DISCOVERY_UNAVAILABLE', '暂时无法读取 GitHub 最新发行信息' + (status ? `（HTTP ${status}）` : '。'));
const unsafeMetadata = () => error('UPDATE_DISCOVERY_INVALID', 'GitHub 最新发行信息不可读。');
const rateLimited = retryAt => Object.assign(error('UPDATE_DISCOVERY_RATE_LIMITED', 'GitHub API 暂时限流，将在服务允许后重新检查。'), { retryAt });

function withTimeout(signal, delay) {
  const timeout = AbortSignal.timeout(delay);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function redirectTag(location) {
  try {
    if (!location) return null;
    const url = new URL(location, latestPage);
    const prefix = '/Ahey1/Ester-Studio/releases/tag/';
    if (url.origin !== 'https://github.com' || url.username || url.password || url.search || url.hash || !url.pathname.startsWith(prefix)) return null;
    const tag = url.pathname.slice(prefix.length);
    return tagName.test(tag) ? tag : null;
  } catch { return null; }
}

function retryDeadline(headers, now) {
  const after = headers.get('retry-after')?.trim();
  const seconds = headers.get('x-ratelimit-reset')?.trim();
  const retryAfter = after && /^\d+$/.test(after) ? now + Number(after) * 1000 : Date.parse(after ?? '');
  const reset = seconds && /^\d+$/.test(seconds) ? Number(seconds) * 1000 : 0;
  const deadline = Math.max(Number.isSafeInteger(retryAfter) ? retryAfter : 0, Number.isSafeInteger(reset) ? reset : 0);
  return deadline > now ? deadline : 0;
}

async function readMetadata(response) {
  if (!response.body || Number(response.headers.get('content-length')) > metadataLimit) throw unsafeMetadata();
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0, finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) { finished = true; break; }
      size += value.byteLength;
      if (size > metadataLimit) throw unsafeMetadata();
      chunks.push(Buffer.from(value));
    }
    const release = JSON.parse(decode.decode(Buffer.concat(chunks, size)));
    if (!validRelease(release)) throw unsafeMetadata();
    return release;
  } catch (cause) {
    if (cause.name === 'AbortError' || cause.name === 'TimeoutError') throw cause;
    throw unsafeMetadata();
  } finally {
    if (!finished) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** A website redirect is only a version hint. REST metadata is a fallback;
 * the package layer independently verifies the signed release before use. */
function createReleaseDiscovery(fetchRelease, { root, now = Date.now } = {}) {
  const cacheFile = root && path.join(root, 'update-release-discovery-v1.json');
  let observed, retryAt = 0, loaded, pending;

  function load() {
    return loaded ??= (async () => {
      if (!cacheFile) return;
      try {
        const record = await currentFile(cacheFile, undefined, cacheLimit);
        if (!record) return;
        const cache = JSON.parse(decode.decode(record.bytes));
        if (cache?.schema !== 1) return;
        if (Number.isSafeInteger(cache.retryAt)) retryAt = cache.retryAt;
        if (validRelease(cache.observed?.release) && Number.isSafeInteger(cache.observed.at)) {
          const etag = cache.observed.etag;
          observed = { ...cache.observed, etag: typeof etag === 'string' && etag.length <= 512 && !/[\r\n]/.test(etag) ? etag : undefined };
        }
      } catch { /* An unreadable local cache does not block live discovery. */ }
    })();
  }

  async function persist() {
    if (!cacheFile) return;
    try {
      const parent = await directoryIdentity(root);
      const prior = await currentFile(cacheFile, undefined, cacheLimit);
      await atomicWrite(cacheFile, Buffer.from(JSON.stringify({ schema: 1, retryAt, observed })), prior, parent, undefined, cacheLimit);
    } catch { /* Discovery and backoff remain available in memory. */ }
  }

  async function latestTag({ signal } = {}) {
    signal?.throwIfAborted();
    try {
      const response = await fetchRelease(latestPage, { method: 'HEAD', redirect: 'manual', cache: 'no-store', signal: withTimeout(signal, 6000) });
      await response.body?.cancel().catch(() => {});
      return [301, 302, 303, 307, 308].includes(response.status) ? redirectTag(response.headers.get('location')) : null;
    } catch {
      signal?.throwIfAborted();
      return null;
    }
  }

  async function queryRest(signal) {
    await load();
    signal?.throwIfAborted();
    const started = now();
    if (retryAt > started) throw rateLimited(retryAt);
    if (observed && started >= observed.at && started - observed.at < freshForMs) return observed.release;
    const headers = { Accept: 'application/vnd.github+json', ...(observed?.etag && { 'If-None-Match': observed.etag }) };
    let response;
    try { response = await fetchRelease(latestApi, { signal: withTimeout(signal, 15000), redirect: 'error', cache: 'no-store', headers }); }
    catch { signal?.throwIfAborted(); throw unavailable(); }
    const at = now(), retry = retryDeadline(response.headers, at);
    if (response.status === 403 || response.status === 429 || !response.ok && retry && response.status !== 304) {
      await response.body?.cancel().catch(() => {});
      retryAt = retry || at + freshForMs;
      await persist();
      throw rateLimited(retryAt);
    }
    if (response.status === 304 && observed && observed.etag) observed = { ...observed, at };
    else if (response.status === 200) {
      const release = await readMetadata(response), etag = response.headers.get('etag');
      observed = { at, release, etag: etag && etag.length <= 512 ? etag : undefined };
    } else {
      await response.body?.cancel().catch(() => {});
      throw unavailable(response.status);
    }
    retryAt = response.headers.get('x-ratelimit-remaining') === '0' ? retry : 0;
    await persist();
    return observed.release;
  }

  async function latestRelease({ signal } = {}) {
    signal?.throwIfAborted();
    if (!pending) pending = queryRest(signal).finally(() => { pending = undefined; });
    const release = await pending;
    signal?.throwIfAborted();
    return release;
  }

  return { latestTag, latestRelease };
}

module.exports = { createReleaseDiscovery };
