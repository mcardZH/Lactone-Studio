'use strict';

const { createHash, randomUUID } = require('node:crypto');
const path = require('node:path');
const { setImmediate: yieldTurn, setTimeout: sleep } = require('node:timers/promises');
const { physicalFs: fs, hasStorageMutation, heldStoragePaths, ordinary, tryAcquireStorageMutation, tryAcquireStorageReclaim } = require('./storage-activity.cjs');
const { allocatedBytes, inside, inventoryRootIdentity, ordinaryFile, removeInventory } = require('./storage-file-inventory.cjs');
const { capture, readTrustedManifest, validateHashes } = require('./storage-maintenance-work.cjs');
const { resolveInstalledSlotsRoot } = require('./installed-layout.cjs');
const { atomicWrite, currentFile, directoryIdentity, readChecked } = require('./portable-storage.cjs');
const { slotName: manifestSlot, parseLayeredSlotName, isNewerLayeredRelease, SLOT_NAME } = require('./update-layered-package.cjs');
const { createSharedStoragePolicy, recordInstalledStorageRoot, recordNetStoragePlan } = require('./storage-net-graph.cjs');
const { transactionName } = require('./net-install-temp.cjs');
const { parseUpdatePartReceipt, UPDATE_PART_RECEIPT_LIMIT } = require('./update-resume-cache.cjs');

const stageName = /^\.wave-stage-[a-z0-9]{6}$/i;
const retiredSlotName = /^\.wave-gc-(v[^/\\]+)-[a-f0-9-]{36}$/;
const updatePart = /^[a-f0-9]{64}\.part$/;
const itemId = /^[a-f0-9]{64}$/;
const manifestName = '.es-wave-manifest.json';
const leaseName = '.es-slot-lease';
const anchorName = '.es-wave-anchor-slot.txt';
const autoReceiptName = '.es-storage-last-auto-clean.json';
const abandonedAfterMs = 24 * 60 * 60 * 1000;
const groupLabels = {
  'old-torch-layers': '旧 NET 运行层',
  'retired-net-models': '已退役的 NET 权重',
  'stale-caches': '过期缓存',
};
function breathe(signal) {
  let start = performance.now();
  return () => {
    signal?.throwIfAborted();
    if (performance.now() - start < 4) return;
    return sleep(4, undefined, { signal }).then(() => { start = performance.now(); });
  };
}

async function byteTotals(items, signal) {
  const breath = breathe(signal);
  const groups = new Map();
  let total = 0, releasable = 0;
  const byItem = new Map();
  for (const item of items) {
    if (item.borrowed) {
      total += item.bytes;
      if (!item.inUse) releasable += item.bytes;
      byItem.set(item.id, item.bytes);
      continue;
    }
    const local = new Map();
    for (const { stat } of item.inventory.files) {
      const turn = breath();
      if (turn) await turn;
      if (stat.ino === 0n) { total += allocatedBytes(stat); continue; }
      const key = stat.dev + ':' + stat.ino;
      let group = groups.get(key);
      if (!group) {
        group = { bytes: allocatedBytes(stat), links: stat.nlink, count: 0 };
        total += group.bytes;
        groups.set(key, group);
      }
      if (!item.inUse) group.count++;
      local.set(key, (local.get(key) ?? 0) + 1);
    }
    let bytes = 0;
    for (const [key, count] of local) {
      const turn = breath();
      if (turn) await turn;
      const group = groups.get(key);
      if (BigInt(count) === group.links) bytes += group.bytes;
    }
    byItem.set(item.id, bytes);
  }
  for (const group of groups.values()) {
    const turn = breath();
    if (turn) await turn;
    if (BigInt(group.count) === group.links) releasable += group.bytes;
  }
  return { total, releasable, byItem };
}

function olderSlot(candidate, active) {
  const left = parseLayeredSlotName(candidate);
  const right = parseLayeredSlotName(active);
  return Boolean(left && right && isNewerLayeredRelease(right, left));
}

function directoryNames(directory) {
  try { ordinary(directory, true); return fs.readdirSync(directory); }
  catch { return []; }
}

function exists(location) {
  try { fs.lstatSync(location); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function readControl(root, name) {
  const file = path.join(root, name);
  let stat;
  try { stat = ordinary(file, false); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (stat.size > 4096n || stat.nlink !== 1n) throw new Error('槽位记录无效。');
  return fs.readFileSync(file, 'utf8');
}

function readPointer(root, name) {
  const content = readControl(root, name);
  const version = content?.replace(/\r?\n$/, '');
  if (content !== null && !SLOT_NAME.test(version)) throw new Error('槽位标记无效。');
  return version ?? null;
}

function slotState(root, names, channel) {
  const active = readPointer(root, 'active-slot.txt');
  const healthy = readPointer(root, '.es-wave-last-healthy.txt');
  const rollback = readPointer(root, '.es-wave-last-rollback.txt');
  const previous = readPointer(root, '.es-wave-previous-healthy.txt');
  const trial = readControl(root, 'update-trial.txt');
  const anchor = channel === 'beta' ? readPointer(root, anchorName) : null;
  if (anchor && !/^v\d+\.\d+\.\d+$/.test(anchor)) throw new Error('正式锚点槽位记录无效。');
  const pinned = new Set([active, previous, rollback, anchor].filter(Boolean));
  if (trial !== null) {
    const [id, from, to, ...rest] = trial.trim().split(/\r?\n/);
    if (!/^[a-f0-9]{32}$/.test(id) || !SLOT_NAME.test(from) || !SLOT_NAME.test(to) || rest.length) {
      throw new Error('待回退槽位记录无效。');
    }
    pinned.add(from);
    pinned.add(to);
  }
  // Initial installers have no previous receipt. Keep the newest installed
  // prior generation until the launcher records an explicit rollback target.
  const previousGeneration = active && names.filter(name => olderSlot(name, active))
    .sort((a, b) => olderSlot(a, b) ? 1 : -1)[0];
  if (!previous && previousGeneration) pinned.add(previousGeneration);
  let staged = false;
  try {
    fs.lstatSync(path.join(root, 'update-staged.json'));
    staged = true;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return {
    active, pinned, previousGeneration, stable: !!active && healthy === active && names.includes(active) && trial === null,
    staged,
  };
}

function slotLeaseFree(root) {
  const file = path.join(root, leaseName);
  try {
    if (ordinary(file, false).size !== 0n) return false;
    const descriptor = fs.openSync(file, 'r+');
    fs.closeSync(descriptor);
    return true;
  } catch { return false; }
}

async function stagedState(root, state, channel, readStagedManifest, signal) {
  if (!state.staged) return {};
  try {
    const manifest = await readStagedManifest(path.join(root, 'update-staged.json'), channel, root, signal);
    const name = manifestSlot(manifest);
    if (!SLOT_NAME.test(name) || manifest.requiresInstaller) return { unknown: true };
    return olderSlot(state.active, name) ? { name, manifest } : {};
  } catch { signal?.throwIfAborted(); return { unknown: true }; }
}

async function manifestMembers(manifest, requireLease, scratch, signal) {
  const files = [], breath = breathe(signal);
  for (const layer of manifest.layers) {
    for (const file of layer.files) {
      const turn = breath();
      if (turn) await turn;
      if (typeof file.path !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.bytes) || file.bytes < 0)
        throw new Error('受信槽位文件清单无效。');
      files.push(scratch ? { path: file.path, bytes: file.bytes, allowTruncated: true } : file);
    }
  }
  if (!files.length) throw new Error('受信槽位文件清单无效。');
  files.push(
    { path: manifestName, bytes: manifest.envelopeBytes, sha256: manifest.envelopeSha256, requiredOnPartial: true, removeLast: true },
    { path: leaseName, bytes: 0, optional: !requireLease },
    ...(scratch ? manifest.layers.map(layer => ({ path: `.es-wave-archive-${layer.id}.zip`, bytes: layer.bytes,
      optional: true, allowTruncated: true })) : []),
  );
  return files;
}

function safeSharedKind(root, { path: location, kind, retiredModelId }) {
  if (!inside(root, location)) return false;
  const relative = path.relative(root, location).split(path.sep).join('/');
  if (kind === 'old-torch-layers') return /^data\/net-runtime\/layers\/[a-z0-9][a-z0-9-]*\/r-[a-f0-9]{20}$/.test(relative);
  if (kind === 'retired-net-models') {
    const match = /^data\/net-runtime\/models\/([a-z0-9][a-z0-9_.-]*)\/weights\/[a-f0-9]{64}$/.exec(relative);
    return !!match && retiredModelId === match[1];
  }
  if (kind === 'temp-downloads') {
    if (path.posix.dirname(relative) === 'data/net-runtime/downloads') return transactionName.test(path.posix.basename(relative));
    return /^data\/net-runtime\/artifact-pool\/partials\/[a-f0-9]{64}\.(?:ready|[1-9]\d*)\.[a-f0-9-]{36}$/.test(relative);
  }
  if (kind === 'offline-net-pool') return /^data\/net-runtime\/artifact-pool\/sha256\/[a-f0-9]{64}$/.test(relative);
  return kind === 'stale-caches' && /^cache\/warp\/[a-f0-9]{64}\/(?:sm_?\d+|cpu)$/.test(relative);
}

async function candidate(spec) {
  try {
    if (!inside(spec.root, spec.path)) return null;
    const inventoryRoot = spec.containerRoot ?? spec.path;
    if (!inside(spec.root, inventoryRoot) || spec.containerRoot && path.relative(inventoryRoot, path.dirname(spec.path))) return null;
    const inventory = await capture(inventoryRoot, spec.members, { partial: spec.partial, signal: spec.signal,
      entriesOnly: !!spec.containerRoot, allowEmpty: spec.allowEmpty, allowPortableTemporary: spec.allowPortableTemporary });
    if (spec.olderThan !== undefined) {
      const breath = breathe(spec.signal);
      for (const rows of [inventory.files, inventory.directories]) {
        for (const { stat } of rows) {
          const turn = breath();
          if (turn) await turn;
          if (Number(stat.mtimeMs) > spec.olderThan) return null;
        }
      }
    }
    const id = createHash('sha256').update([spec.kind, spec.path, inventory.fingerprint].join('\0')).digest('hex');
    return { ...spec, inventoryRoot, inventory, id };
  } catch { spec.signal?.throwIfAborted(); return null; }
}

function visible(item, bytes) {
  return {
    id: item.id, kind: item.kind, label: item.label, detail: item.detail, path: item.path,
    bytes,
    fileCount: item.borrowed ? item.fileCount : item.inventory.files.length, policy: item.policy,
    ...(item.inUse ? { inUse: true } : {}),
    ...(item.retiredModelId ? { retiredModelId: item.retiredModelId } : {}),
  };
}

async function abandonedUpdatePart(installRoot, downloadRoot, name, staged, context) {
  const digest = name.slice(0, 64);
  if (staged.manifest?.layers.some(layer => layer.sha256 === digest)) return null;
  const body = path.join(downloadRoot, name);
  const receipt = body + '.json';
  const hasBody = exists(body);
  const hasReceipt = exists(receipt);
  const stat = hasBody ? ordinary(body, false) : null;
  if (stat && (stat.nlink !== 1n || Number(stat.mtimeMs) > context.olderThan)) return null;
  const spec = { root: installRoot, kind: 'temp-downloads', policy: 'auto-after-stable', ...context };
  if (!hasReceipt) {
    if (stat?.size !== 0n) return null;
    return candidate({ ...spec, path: body, members: [{ path: name, bytes: 0 }],
      label: '空的更新临时文件', detail: '未包含可用于断点续传的数据。' });
  }
  if (ordinary(receipt, false).nlink !== 1n) return null;
  const proof = await readChecked(receipt, UPDATE_PART_RECEIPT_LIMIT, fs.promises);
  const owner = parseUpdatePartReceipt(proof.bytes, digest);
  if (stat && stat.size > BigInt(owner.bytes)) return null;
  const members = [{ path: name + '.json', bytes: proof.bytes.length, sha256: proof.sha256, removeLast: true }];
  if (stat) members.unshift({ path: name, bytes: Number(stat.size) });
  return candidate({ ...spec, path: hasBody ? body : receipt, containerRoot: downloadRoot, members,
    label: '过期的更新续传文件', detail: '更新层的归属已核对，此缓存已超过保留期限。' });
}

function priorAutomaticReclaim(root) {
  if (!root) return undefined;
  try {
    const value = JSON.parse(readControl(root, autoReceiptName));
    if (value?.schema === 1 && Number.isSafeInteger(value.removedBytes) && value.removedBytes > 0) return value.removedBytes;
  } catch { /* A damaged optional summary does not affect cleanup. */ }
}

async function recordAutomaticReclaim(root, removedBytes) {
  const file = path.join(root, autoReceiptName);
  const parent = await directoryIdentity(root, fs.promises);
  const existing = await currentFile(file, fs.promises, 4096);
  if (existing && priorAutomaticReclaim(root) === undefined) return;
  const bytes = Buffer.from(JSON.stringify({ schema: 1, removedBytes, at: new Date().toISOString() }));
  await atomicWrite(file, bytes, existing, parent, fs.promises, 4096);
}

function createStorageMaintenance({ installRoot = '', sharedDataRoot = '', channel = 'stable', runningSlotRoot,
  mcpBridgePath, isMcpBridgeHealthy, readSlotManifest = (root, kind, options) => readTrustedManifest(path.join(root, manifestName), kind, options.installRoot, options.signal),
  readStagedManifest = readTrustedManifest, getSharedReclaimPolicies,
  inspectOcrTemporary, reclaimOcrTemporary, inspectMigrationTemporary, reclaimMigrationTemporary,
  now = Date.now, onProgress } = {}) {
  let autoCleanedBytes = priorAutomaticReclaim(installRoot);
  let manualTail, autoMaintenance, operation, lastProgress;
  let pendingManual = 0;
  const installed = Boolean(installRoot && path.isAbsolute(installRoot));
  const shared = Boolean(sharedDataRoot && path.isAbsolute(sharedDataRoot));
  let registration = installed && shared ? recordInstalledStorageRoot(sharedDataRoot, installRoot, channel) : Promise.resolve(false);
  const sharedPolicy = getSharedReclaimPolicies ?? createSharedStoragePolicy(readGenerations);
  const borrowedSources = [
    { id: 'ocr', inspect: inspectOcrTemporary, reclaim: reclaimOcrTemporary },
    { id: 'migration', inspect: inspectMigrationTemporary, reclaim: reclaimMigrationTemporary },
  ].filter(source => typeof source.inspect === 'function' && typeof source.reclaim === 'function');

  async function readGenerations(root, kind, { retired = false } = {}) {
    try { ordinary(root, true); }
    catch (error) {
      if (error.code !== 'ENOENT' || retired && exists(root)) throw error;
      if (retired) {
        let parent = path.dirname(root);
        while (!exists(parent) && parent !== path.dirname(parent)) parent = path.dirname(parent);
        ordinary(parent, true);
      }
      return [];
    }
    const slotsRoot = resolveInstalledSlotsRoot(root, fs);
    if (!exists(path.join(root, 'Ester-Studio.exe')) &&
      (!slotsRoot || !fs.readdirSync(slotsRoot).some(name => SLOT_NAME.test(name)))) {
      if (retired && ['installed-layout.ini', 'active-slot.txt', '.es-wave-bootstrap.json', 'update-trial.txt']
        .some(name => exists(path.join(root, name)))) throw new Error('退役安装根仍有程序状态记录。');
      if (await hasStorageMutation(root)) throw new Error('已登记安装根仍有写入活动。');
      return [];
    }
    if (!slotsRoot) throw new Error('当前通道的程序目录未就绪。');
    const names = directoryNames(slotsRoot);
    const state = slotState(root, names, kind);
    if (!state.active || !names.includes(state.active)) throw new Error('当前通道的程序槽未就绪。');
    const versions = new Set(state.pinned);
    const staged = await stagedState(root, state, kind, readStagedManifest);
    if (staged.unknown) throw new Error('待安装槽位签名无法确认。');
    if (staged.name) versions.add(staged.name);
    const result = [];
    for (const name of versions) {
      const location = path.join(slotsRoot, name);
      ordinary(location, true);
      const manifest = await readSlotManifest(location, kind, { installRoot: root });
      if (manifest.requiresInstaller || manifestSlot(manifest) !== name) throw new Error('程序槽签名身份不一致。');
      result.push({ root: location, manifest });
    }
    return result;
  }

  async function installCandidates({ selection: selectedPaths, autoOnly, signal } = {}) {
    signal?.throwIfAborted();
    if (!installed) return { stable: false, items: [] };
    let slotsRoot, names, state;
    try {
      ordinary(installRoot, true);
      slotsRoot = resolveInstalledSlotsRoot(installRoot, fs);
      if (!slotsRoot) return { stable: false, items: [] };
      names = directoryNames(slotsRoot);
      state = slotState(installRoot, names, channel);
    }
    catch { return { stable: false, items: [] }; }
    const items = [];
    if (autoOnly && !state.stable) return { stable: false, items };
    const busy = await hasStorageMutation(installRoot);
    signal?.throwIfAborted();
    if (autoOnly && busy) return { stable: state.stable, items };
    const staged = await stagedState(installRoot, state, channel, readStagedManifest, signal);
    signal?.throwIfAborted();
    if (autoOnly && staged.unknown) return { stable: state.stable, items };
    const olderThan = now() - abandonedAfterMs;
    for (const name of names) {
      signal?.throwIfAborted();
      const location = path.join(slotsRoot, name);
      if (selectedPaths && !selectedPaths.has(location)) continue;
      const old = olderSlot(name, state.active);
      const matched = retiredSlotName.exec(name);
      const retired = matched && SLOT_NAME.test(matched[1]) ? matched : null;
      const scratch = stageName.test(name);
      const canonical = retired?.[1] ?? name;
      const protectedSlot = canonical === staged.name || state.pinned.has(canonical)
        || runningSlotRoot && path.relative(location, runningSlotRoot) === '';
      if (!(old || retired || scratch) || !readSlotManifest) continue;
      // Automatic maintenance does not open the signed archives of either
      // retained generation, the Stable anchor, or unfinished update stages.
      if (autoOnly && (scratch || protectedSlot || canonical === state.previousGeneration ||
          retired && !olderSlot(canonical, state.active))) continue;
      try {
        const directory = await ordinaryFile(location, true);
        if (scratch && Number(directory.mtimeMs) > olderThan) continue;
        const inUse = busy || !!staged.unknown || !state.stable;
        if (scratch && !exists(path.join(location, manifestName))) {
          items.push(await candidate({ root: installRoot, path: location, members: [], allowEmpty: true, signal,
            olderThan, kind: 'orphan-update-txns', policy: 'user-confirm', inUse,
            label: '中断的更新暂存', detail: '此暂存目录未写入更新清单，且为空。' }));
          continue;
        }
        if (autoOnly && old && !slotLeaseFree(location)) continue;
        const manifest = await readSlotManifest(location, channel, { installRoot, allowAlternateRootName: !old, signal });
        if (!manifest || manifest.requiresInstaller || !(scratch || manifestSlot(manifest) === (retired?.[1] ?? name))) continue;
        const pinned = protectedSlot || old && !slotLeaseFree(location);
        const stillStaging = scratch && staged.name === manifestSlot(manifest);
        items.push(await candidate({ root: installRoot, path: location, members: await manifestMembers(manifest, old, scratch, signal), partial: !old, signal,
          ...(scratch ? { allowPortableTemporary: true, olderThan } : {}),
          kind: old ? 'old-app-slots' : 'orphan-update-txns', policy: scratch ? 'user-confirm' : 'auto-after-stable',
          inUse: inUse || pinned || stillStaging,
          label: old ? `旧程序槽 ${name}` : '未完成的更新事务',
          detail: old ? '已核对签名清单的旧版本程序文件。' : '已核对签名且未被更新器引用的事务文件。',
          quarantineSlot: old ? name : undefined,
        }));
      } catch { signal?.throwIfAborted(); /* Keep content when ownership is uncertain. */ }
    }
    const downloadRoot = path.join(slotsRoot, '.wave-downloads');
    const downloads = new Set(directoryNames(downloadRoot).map(name => name.replace(/\.part\.json$/, '.part')).filter(name => updatePart.test(name)));
    for (const name of downloads) {
      signal?.throwIfAborted();
      if (selectedPaths && !selectedPaths.has(path.join(downloadRoot, name)) &&
          !selectedPaths.has(path.join(downloadRoot, name + '.json'))) continue;
      try {
        items.push(await abandonedUpdatePart(installRoot, downloadRoot, name, staged,
          { olderThan, signal, inUse: busy || !!staged.unknown || !state.stable }));
      } catch { signal?.throwIfAborted(); /* Unknown downloads stay available. */ }
    }
    return { stable: state.stable, items: items.filter(Boolean) };
  }

  async function collectBorrowed(source) {
    try {
      const items = await source.inspect();
      return items.filter(item => item && typeof item.id === 'string' && item.id && path.isAbsolute(item.path ?? '') &&
        Number.isSafeInteger(item.bytes) && item.bytes >= 0 && Number.isSafeInteger(item.fileCount) && item.fileCount >= 0)
        .map(item => ({ ...item, id: createHash('sha256').update([source.id, item.path, item.id].join('\0')).digest('hex'),
          ownerId: item.id, borrowed: source, kind: 'temp-downloads', policy: item.policy === 'user-confirm' ? item.policy : 'auto-after-stable' }));
    } catch { return []; } // An unavailable subsystem contributes no reclaim authority.
  }

  async function collect({ includeBorrowed = true, selection, autoOnly = false, signal } = {}) {
    const stage = await installCandidates({ selection, autoOnly, signal });
    const items = stage.items.slice();
    if (autoOnly) return items;
    if (shared) {
      try {
        ordinary(sharedDataRoot, true);
        if (installed && !await registration) {
          registration = recordInstalledStorageRoot(sharedDataRoot, installRoot, channel);
          await registration;
        }
        const graph = await sharedPolicy({ installRoot, sharedDataRoot, channel });
        const protectedPaths = [...(graph?.protectedPaths ?? []), ...await heldStoragePaths(sharedDataRoot)];
        const busy = await hasStorageMutation(sharedDataRoot);
        for (const spec of graph?.candidates ?? []) {
          signal?.throwIfAborted();
          if (selection && !selection.has(spec.path)) continue;
          if (!safeSharedKind(sharedDataRoot, spec) || !Array.isArray(spec.members)) continue;
          const automatic = ['stale-caches', 'temp-downloads'].includes(spec.kind);
          const pinned = protectedPaths.some(reference => !path.relative(spec.path, reference) ||
            inside(spec.path, reference) || inside(reference, spec.path));
          items.push(await candidate({ ...spec, signal, root: sharedDataRoot, label: spec.label ?? groupLabels[spec.kind],
            kind: spec.kind === 'offline-net-pool' ? 'temp-downloads' : spec.kind,
            policy: automatic ? 'auto-after-stable' : 'user-confirm',
            inUse: busy || !spec.independent && graph.complete !== true || pinned || spec.inUse || automatic && !stage.stable,
          }));
        }
      } catch { signal?.throwIfAborted(); /* Incomplete references cannot authorize reclamation. */ }
    }
    signal?.throwIfAborted();
    if (includeBorrowed) items.push(...(await Promise.all(borrowedSources.map(collectBorrowed))).flat());
    signal?.throwIfAborted();
    const resolved = items.filter(Boolean).filter((item, index, all) => !all.some((other, otherIndex) =>
      index !== otherIndex && (!path.relative(item.path, other.path) || inside(item.path, other.path))));
    return resolved.sort((a, b) => a.kind.localeCompare(b.kind) || a.path.localeCompare(b.path));
  }

  async function snapshot(items, { basic = false, signal } = {}) {
    let mcpBridgeHealthy;
    if (mcpBridgePath && !basic) {
      try { mcpBridgeHealthy = !!await isMcpBridgeHealthy?.(mcpBridgePath); }
      catch { mcpBridgeHealthy = false; }
    }
    const { total, releasable, byItem } = await byteTotals(items, signal);
    return {
      installRoot, sharedDataRoot, ...(mcpBridgePath ? { mcpBridgePath, ...(basic ? {} : { mcpBridgeHealthy }) } : {}),
      inventoryScope: 'maintenance-buckets', totalBytes: total, reclaimableBytes: releasable,
      ...(autoCleanedBytes !== undefined ? { autoCleanedBytes } : {}), items: items.map(item => visible(item, byItem.get(item.id))),
    };
  }

  async function inspectStorage() { return snapshot(await collect()); }

  function publish(task, change, force = false) {
    task.progress = { ...task.progress, ...change };
    if (operation !== task) return;
    lastProgress = task.progress;
    const time = performance.now();
    if (!force && time - task.emittedAt < 120) return;
    task.emittedAt = time;
    try { onProgress?.({ ...lastProgress }); }
    catch { /* A closed renderer cannot interrupt maintenance. */ }
  }

  function sendPhase(task, phase, details = {}) {
    publish(task, { phase, currentLabel: undefined, totalFiles: undefined, completedFiles: undefined,
      totalBytes: undefined, completedBytes: undefined, ...details }, true);
  }

  async function beginPhase(task, phase, items) {
    const breath = breathe(task.signal);
    let totalFiles = 0, totalBytes = 0;
    for (const item of items) {
      if (item.borrowed) {
        if (phase === 'reclaiming') { totalFiles += item.fileCount; totalBytes += item.bytes; }
        continue;
      }
      for (const file of item.inventory.files) {
        const turn = breath();
        if (turn) await turn;
        if (phase === 'verifying' && !file.sha256) continue;
        totalFiles++;
        totalBytes += Number(file.stat.size);
      }
    }
    sendPhase(task, phase, { completedFiles: 0, completedBytes: 0, totalFiles, totalBytes });
  }

  function advance(task, label, files, bytes, removedBytes = task.progress.removedBytes) {
    publish(task, { currentLabel: label, removedBytes, completedFiles: task.progress.completedFiles + files,
      completedBytes: task.progress.completedBytes + bytes });
  }

  async function commit(ids, task) {
    const { signal } = task;
    const automatic = task.progress.origin === 'auto';
    let removedBytes = 0;
    const errors = [];
    const done = new Set();
    let initial = [];
    try {
      // Yield before touching the disk, including when invoked directly by a
      // maintenance caller instead of the delayed desktop launch scheduler.
      await yieldTurn(undefined, { signal });
      initial = await collect({ autoOnly: automatic, signal });
      ids ??= new Set(initial.filter(item => !item.inUse).map(item => item.id));
      const selected = initial.filter(item => ids.has(item.id) && !item.inUse);
      const direct = selected.filter(item => !item.borrowed);
      await beginPhase(task, 'verifying', direct);
      const verified = new Map();
      for (const entry of direct) {
        signal.throwIfAborted();
        try {
          // Do expensive checking before the storage gate. Before deletion we
          // check ownership and identities again in the gate.
          await validateHashes(entry.inventoryRoot, entry.inventory, {
            signal, onProgress: ({ files, bytes }) => advance(task, entry.label, files, bytes),
          });
          verified.set(entry.id, entry);
        } catch (error) {
          signal.throwIfAborted();
          errors.push(`${entry.label}：${error.message}`);
        }
      }
      const borrowed = selected.filter(item => item.borrowed);
      await beginPhase(task, 'reclaiming', [...verified.values(), ...borrowed]);
      for (const group of new Set([...verified.values()].map(item => item.root))) {
        signal.throwIfAborted();
        const names = [...verified.values()].filter(item => item.root === group).map(item => item.path);
        const release = await tryAcquireStorageReclaim(group, group === sharedDataRoot ? names : undefined);
        if (!release) continue;
        try {
          signal.throwIfAborted();
          const current = await collect({ includeBorrowed: false, selection: new Set(names), autoOnly: automatic, signal });
          const updatedLinks = new Map();
          for (const entry of current) {
            signal.throwIfAborted();
            if (entry.root !== group || entry.inUse || !verified.has(entry.id)) continue;
            if (automatic && await hasStorageMutation(group)) break;
            let target = entry.inventoryRoot;
            try {
              const unchanged = stat => inventoryRootIdentity(stat, entry.inventory.entriesOnly) ===
                inventoryRootIdentity(entry.inventory.rootStat, entry.inventory.entriesOnly);
              if (!unchanged(await ordinaryFile(target, entry.inventory.directory))) {
                throw new Error('存储项在执行前变更。');
              }
              signal.throwIfAborted();
              if (entry.quarantineSlot) {
                if (!slotLeaseFree(entry.path)) continue;
                target = path.join(path.dirname(entry.path), `.wave-gc-${entry.quarantineSlot}-${randomUUID()}`);
                await fs.promises.rename(entry.path, target);
              }
              if (!unchanged(await ordinaryFile(target, entry.inventory.directory))) {
                throw new Error('存储项在执行前变更。');
              }
              const outcome = await removeInventory(target, entry.inventory, updatedLinks, {
                signal, onProgress: progress => advance(task, entry.label, progress.files, progress.bytes, removedBytes + progress.removedBytes),
              });
              removedBytes += outcome.removedBytes;
              if (outcome.errors.length) errors.push(`${entry.label}：${[...new Set(outcome.errors)].join('、')}`);
              else if (!outcome.aborted) done.add(entry.id);
            } catch (error) {
              signal.throwIfAborted();
              errors.push(`${entry.label}：${error.code ?? error.message}`);
            }
          }
        } finally { release(); }
      }
      for (const source of borrowedSources) {
        signal.throwIfAborted();
        const allowed = new Set(borrowed.filter(item => item.borrowed === source).map(item => item.id));
        if (!allowed.size) continue;
        const eligible = (await collectBorrowed(source)).filter(item => allowed.has(item.id) && !item.inUse);
        signal.throwIfAborted();
        if (!eligible.length) continue;
        try {
          const outcome = await source.reclaim(eligible.map(item => item.ownerId));
          if (Number.isSafeInteger(outcome.removedBytes) && outcome.removedBytes >= 0) removedBytes += outcome.removedBytes;
          for (const message of outcome.errors ?? []) errors.push(message);
          const skipped = new Set(outcome.skippedIds ?? []);
          for (const item of eligible) {
            if (skipped.has(item.ownerId)) continue;
            done.add(item.id);
            advance(task, item.label, item.fileCount, item.bytes, removedBytes);
          }
        } catch (error) { errors.push(error.message); }
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    if (automatic && installed && removedBytes > 0) {
      autoCleanedBytes = removedBytes;
      if (!signal.aborted) {
        try { await recordAutomaticReclaim(installRoot, removedBytes); }
        catch { /* In-process results still describe the completed reclaim. */ }
      }
    }
    let resultSnapshot;
    if (!automatic && !signal.aborted) {
      try { resultSnapshot = await snapshot(await collect({ signal }), { signal }); }
      catch (error) { if (!signal.aborted) throw error; }
    }
    resultSnapshot ??= await snapshot(initial.filter(item => !done.has(item.id)), { basic: true });
    return { removedBytes, skippedIds: [...(ids ?? [])].filter(id => !done.has(id)), errors, snapshot: resultSnapshot };
  }

  async function run(origin, ids, parentSignal) {
    const controller = new AbortController();
    const signal = parentSignal ? AbortSignal.any([controller.signal, parentSignal]) : controller.signal;
    const task = { controller, signal, emittedAt: -Infinity, progress: { origin, startedAt: now(), removedBytes: 0 } };
    operation = task;
    sendPhase(task, 'scanning');
    try {
      const result = await commit(ids, task);
      const phase = signal.aborted ? 'aborted' : result.errors.length ? 'failed' : 'completed';
      publish(task, { phase, removedBytes: result.removedBytes,
        message: signal.aborted ? '已暂停空间整理，未处理文件将保留。' : result.errors[0] }, true);
      return result;
    } catch (error) {
      publish(task, { phase: 'failed', message: error.message }, true);
      throw error;
    } finally { if (operation === task) operation = undefined; }
  }

  function cancelStorageMaintenance() {
    if (!operation || operation.signal.aborted) return false;
    operation.controller.abort(new Error('已取消空间整理。'));
    return true;
  }

  function reclaimStorage(itemIds) {
    if (!Array.isArray(itemIds) || itemIds.some(value => typeof value !== 'string' || !itemId.test(value))) {
      throw new TypeError('存储回收请求的选项身份无效。');
    }
    const ids = new Set(itemIds);
    if (operation?.progress.origin === 'auto') cancelStorageMaintenance();
    pendingManual++;
    const result = Promise.allSettled([manualTail, autoMaintenance]).then(() => run('manual', ids))
      .finally(() => { pendingManual--; if (manualTail === result) manualTail = undefined; });
    manualTail = result;
    return result;
  }

  function runAutoMaintenance({ signal } = {}) {
    if (pendingManual) return snapshot([], { basic: true }).then(result =>
      ({ removedBytes: 0, skippedIds: [], errors: [], snapshot: result }));
    autoMaintenance ??= run('auto', undefined, signal).finally(() => { autoMaintenance = undefined; });
    return autoMaintenance;
  }

  return { inspectStorage, reclaimStorage, runAutoMaintenance,
    readStorageProgress: () => lastProgress ? { ...lastProgress } : null,
    cancelStorageMaintenance,
    isManualOperating: () => pendingManual > 0,
    isOperating: () => Boolean(pendingManual || autoMaintenance) };
}

module.exports = { createStorageMaintenance, recordNetStoragePlan, tryAcquireStorageMutation };
