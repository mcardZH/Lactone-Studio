'use strict';

const { createHash, randomUUID } = require('node:crypto');
const path = require('node:path');
const { physicalFs: fs, ordinary, tryAcquireStorageMutation } = require('./storage-activity.cjs');
const { inside } = require('./storage-file-inventory.cjs');
const { readChecked } = require('./portable-storage.cjs');
const { installationPaths, portableMember, anysolvAssetId } = require('./net-install-paths.cjs');
const { bytecodePlan } = require('./net-install-layers.cjs');
const { listStorageTransactions } = require('./net-install-temp.cjs');
const { listPoolStorage } = require('./net-download-pool.cjs');

const digest = value => createHash('sha256').update(value).digest('hex');
const metadataDir = '.es-storage-data';
const retirementDir = 'retired-installs';
const recipeBase = 'runtime/resources/app/desktop/';
const metadataLimit = 16 * 1024 * 1024;
const sha256 = /^[a-f0-9]{64}$/;
const layerFolder = /^[a-z0-9][a-z0-9-]*\/r-[a-f0-9]{20}$/;
const assetsId = /^[a-z0-9][a-z0-9_.-]*$/;
const instance = /^(?:r-[a-f0-9]{16}|instance-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;
const warpTarget = /^(?:sm\d+|cpu)$/;
const kernelModule = /^wp_[a-z0-9_]+$/i;
const warpReceipt = '.es-warp-cache.json';

function directory(root, ...parts) {
  let current = root;
  ordinary(current, true);
  for (const part of parts) {
    current = path.join(current, part);
    try { fs.mkdirSync(current, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    ordinary(current, true);
  }
  return current;
}

function readJson(file) {
  const stat = ordinary(file, false);
  if (stat.nlink !== 1n || stat.size > BigInt(metadataLimit)) throw new Error('存储回收记录无效。');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function readRecords(root, type, skipUnreadable = false) {
  const parent = path.join(root, metadataDir, type);
  try { ordinary(parent, true); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return fs.readdirSync(parent).flatMap(name => {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) return [];
    try {
      const record = readJson(path.join(parent, name));
      if ((type === 'installs' || type === retirementDir) &&
          (!validInstallation(record) || name !== installationKey(record.installRoot) + '.json')) {
        throw new Error('程序安装登记身份不符。');
      }
      return [record];
    }
    catch (error) { if (skipUnreadable) return []; throw error; }
  });
}

function installationKey(root) { return digest(path.resolve(root).toLowerCase()); }

function writeRecord(root, type, key, value) {
  const parent = directory(root, metadataDir, type);
  const file = path.join(parent, key + '.json');
  const content = JSON.stringify(value);
  if (fs.existsSync(file)) { readJson(file); return; }
  const temporary = path.join(parent, randomUUID() + '.tmp');
  fs.writeFileSync(temporary, content, { flag: 'wx', mode: 0o600 });
  try { fs.linkSync(temporary, file); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    readJson(file); // A changed or foreign entry is never overwritten.
  } finally { fs.unlinkSync(temporary); }
}

async function recordInstalledStorageRoot(sharedDataRoot, installRoot, channel) {
  if (!path.isAbsolute(sharedDataRoot) || !path.isAbsolute(installRoot) || !['stable', 'beta'].includes(channel)) return false;
  const release = await tryAcquireStorageMutation(sharedDataRoot);
  if (!release) return false;
  try {
    ordinary(installRoot, true);
    writeRecord(sharedDataRoot, 'installs', installationKey(installRoot), { schema: 1, installRoot, channel });
    return true;
  } catch { return false; }
  finally { release(); }
}

function validInstallation(record) {
  return record?.schema === 1 && typeof record.installRoot === 'string' && path.isAbsolute(record.installRoot) &&
    path.resolve(record.installRoot) !== path.parse(record.installRoot).root && ['stable', 'beta'].includes(record.channel);
}

function registeredInstallationRoots(sharedDataRoot) {
  try { return readRecords(sharedDataRoot, 'installs', true).filter(validInstallation); }
  catch { return []; }
}

function recordMembers(root, kind, relative, members, retiredModelId) {
  const key = digest(JSON.stringify([kind, relative, members]));
  writeRecord(root, 'net-owners', key, { schema: 1, kind, relative, members, ...(retiredModelId ? { retiredModelId } : {}) });
}

/** NET installer calls this when files and the owner receipt have been published under its mutation lease. */
function recordNetStoragePlan(sharedDataRoot, plan, { weightRoot } = {}) {
  const root = path.join(sharedDataRoot, 'data', 'net-runtime');
  const groups = new Map();
  try {
    for (const artifact of plan.environmentArtifacts) {
      const bySource = new Map(bytecodePlan(artifact, 'cpython-' + plan.config.python.split('.').slice(0, 2).join('')).members
        .map(row => [row.target, row.cache]));
      for (const row of artifact.members) {
        const [group, id, ...leaf] = row.target.split('/');
        const folder = `${group}/${id}`;
        if (!layerFolder.test(folder) || !leaf.length) continue;
        const members = groups.get(folder) ?? new Map();
        if (!groups.has(folder)) groups.set(folder, members);
        members.set(leaf.join('/'), { path: leaf.join('/'), bytes: row.bytes, sha256: row.sha256, optional: true });
        const compiled = bySource.get(row.target);
        if (compiled) members.set(compiled.slice(folder.length + 1), { path: compiled.slice(folder.length + 1), optional: true });
      }
    }
    for (const [folder, members] of groups) {
      recordMembers(sharedDataRoot, 'old-torch-layers', `data/net-runtime/layers/${folder}`, [...members.values()]);
    }
    const artifact = plan.artifacts.find(row => row.kind === 'weight');
    if (!artifact || !weightRoot || !assetsId.test(plan.assetId) || !sha256.test(artifact.key) ||
        !instance.test(path.basename(weightRoot)) || !inside(root, weightRoot)) return;
    const name = path.basename(weightRoot);
    const relative = `data/net-runtime/models/${plan.assetId}/weights/${artifact.key}`;
    const container = path.join(sharedDataRoot, ...relative.split('/'));
    if (path.relative(path.join(container, name), weightRoot)) return;
    const provenance = path.join(weightRoot, '.weight-source.json');
    const receipt = readJson(provenance);
    if (receipt.schema !== 1 || receipt.origin !== 'download') return;
    const provenanceBytes = fs.readFileSync(provenance);
    recordMembers(sharedDataRoot, 'retired-net-models', relative, [
      { path: '.active', sha256: digest(name) },
      { path: `${name}/.component.json`, sha256: digest(artifact.key) },
      { path: `${name}/.weight-source.json`, sha256: digest(provenanceBytes) },
      ...artifact.members.map(row => ({ path: `${name}/${row.target}`, bytes: row.bytes, sha256: row.sha256 })),
    ], plan.assetId);
  } catch { /* Optional ownership records can never invalidate a scientific installation. */ }
}

function recipeRows(generation) {
  return new Map(generation.manifest.layers.flatMap(layer => layer.files).filter(row =>
    row.path === recipeBase + 'net-catalog.json' || row.path.startsWith(recipeBase + 'packaging/net-install-')).map(row => [row.path, row]));
}

async function loadSlotNetReferences(generation, rows, netRoot, sharedRoot) {
  async function readMember(name) {
    portableMember(name);
    const relative = recipeBase + name;
    const row = rows.get(relative);
    if (!row || !sha256.test(row.sha256)) throw new Error('此程序槽缺少签名的 NET 依赖清单。');
    const { bytes } = await readChecked(path.join(generation.root, ...relative.split('/')), metadataLimit, fs.promises);
    if (bytes.length !== row.bytes || digest(bytes) !== row.sha256) throw new Error('NET 依赖清单与程序槽签名不一致。');
    return JSON.parse(bytes.toString('utf8'));
  }
  const [recipe, registry] = await Promise.all([readMember('packaging/net-install-recipe.json'), readMember('net-catalog.json')]);
  const profile = recipe.profiles?.['win32-x64'];
  if (!profile || registry.schema !== 'es-net-catalog/v1' || !Array.isArray(profile.memberFiles)) throw new Error('NET 依赖清单无效。');
  const archives = new Map();
  for (const entry of profile.memberFiles) {
    if (typeof entry.file !== 'string' || !/^net-install-members-[a-z0-9-]+\.json$/.test(entry.file)) throw new Error('NET 依赖清单名称无效。');
    const parsed = await readMember(`packaging/${entry.file}`);
    for (const [name, contents] of Object.entries(parsed)) {
      if (!Object.hasOwn(profile.archive, name) || !Array.isArray(contents)) throw new Error('NET 依赖清单内容无效。');
      archives.set(name, (archives.get(name) ?? []).concat(contents));
    }
  }
  for (const [name, archive] of Object.entries(profile.archive)) archive.members = archives.get(name) ?? [];
  const assets = Object.fromEntries(Object.entries(registry.assets).map(([id, asset]) => [id, {
    ...asset, methods: Object.values(registry.methods).filter(method => method.assetId === id),
  }]));
  const paths = installationPaths(netRoot, recipe, 'win32-x64', assets);
  const protectedPaths = new Set();
  const includeArchive = hash => { if (sha256.test(hash)) protectedPaths.add(path.join(sharedRoot, 'cache', 'warp', hash)); };
  const includeLayer = mounts => Object.values(mounts).flat().forEach(relative =>
    protectedPaths.add(path.join(netRoot, 'layers', ...portableMember(relative).split('/'))));
  const liveAssets = Object.values(assets).filter(asset => asset.methods.some(method => !method.retired)).map(asset => asset.assetId);
  for (const id of [...liveAssets, anysolvAssetId]) {
    for (const device of ['cpu', 'gpu']) {
      const plan = paths.sharedPlan(id, device);
      if (!plan) continue;
      includeLayer(plan.mounts);
      const artifact = plan.artifacts.find(entry => entry.kind === 'weight');
      if (artifact) protectedPaths.add(paths.weightContainer(artifact));
      includeArchive(profile.archive[plan.config.warp?.archive]?.sha256);
      includeArchive(profile.archive[plan.config.warpCpu?.archive]?.sha256);
      if (plan.config.warpCpu) includeArchive(profile.archive[profile.warpCuda?.archive]?.sha256);
    }
    const legacy = profile.legacySharedViews?.[id];
    if (legacy?.mounts) includeLayer(legacy.mounts);
    includeArchive(legacy?.warpArchiveSha256);
  }
  return protectedPaths;
}

function recipeStamp(generation, rows) {
  return [...rows.values()].sort((a, b) => a.path.localeCompare(b.path)).map(row => {
    const stat = ordinary(path.join(generation.root, ...row.path.split('/')), false);
    if (stat.size !== BigInt(row.bytes)) throw new Error('NET 依赖清单文件大小已变更。');
    return [row.sha256, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  }).join('\0');
}

function createSharedStoragePolicy(readGenerations) {
  const observed = new Map();
  async function getReferences(generation, netRoot, sharedRoot) {
    const rows = recipeRows(generation);
    const stamp = recipeStamp(generation, rows);
    const previous = observed.get(generation.root);
    if (previous?.stamp === stamp) return previous.locations;
    const locations = await loadSlotNetReferences(generation, rows, netRoot, sharedRoot);
    if (recipeStamp(generation, rows) !== stamp) throw new Error('NET 依赖清单在读取时变更。');
    observed.set(generation.root, { stamp, locations });
    return locations;
  }
  return options => inspectSharedStorage(options, readGenerations, getReferences);
}

function ownerRecordCandidate(root, record) {
  if (record.schema !== 1 || !Array.isArray(record.members)) return null;
  const candidate = path.join(root, ...portableMember(record.relative).split('/'));
  if (!inside(root, candidate)) return null;
  if (record.kind === 'retired-net-models') {
    const parent = candidate;
    ordinary(path.join(parent, '.active'), false);
    const active = fs.readFileSync(path.join(parent, '.active'), 'utf8');
    if (!instance.test(active) || !record.members.some(row => row.path === `${active}/.weight-source.json`)) return null;
    const provenance = readJson(path.join(parent, active, '.weight-source.json'));
    if (provenance.schema !== 1 || provenance.origin !== 'download') return null;
    const recorded = record.members.find(row => row.path === `${active}/.weight-source.json`);
    if (digest(fs.readFileSync(path.join(parent, active, '.weight-source.json'))) !== recorded.sha256) return null;
  }
  return { ...record, path: candidate,
    detail: record.kind === 'old-torch-layers' ? '已登记的共享运行层，保留所有仍被程序槽引用的版本。' : '已登记的官方模型权重，保留用户导入内容。',
  };
}

function staleWarpCandidates(root) {
  const base = path.join(root, 'cache', 'warp');
  const entries = [];
  function names(location) {
    try { ordinary(location, true); return fs.readdirSync(location); }
    catch { return []; }
  }
  for (const archive of names(base).filter(name => sha256.test(name))) {
    const archiveRoot = path.join(base, archive);
    for (const target of names(archiveRoot).filter(name => warpTarget.test(name))) {
      const location = path.join(archiveRoot, target);
      try {
        const marker = path.join(location, warpReceipt);
        const claim = readJson(marker);
        if (claim.schema !== 1 || claim.archiveSha256 !== archive || claim.target !== target) continue;
        const members = [{ path: warpReceipt, sha256: digest(fs.readFileSync(marker)), removeLast: true }];
        for (const version of names(location).filter(name => /^\d+\.\d+\.\d+$/.test(name))) {
          const versionRoot = path.join(location, version);
          for (const module of names(versionRoot).filter(name => kernelModule.test(name))) {
            const valid = new Set(['.cu', '.cpp', '.meta', '.o', '.obj', '.so', '.dll', '.ptx', '.cubin', `.${target}.ptx`, `.${target}.cubin`]);
            for (const name of names(path.join(versionRoot, module))) {
              if (name.startsWith(module) && valid.has(name.slice(module.length))) {
                members.push({ path: [version, module, name].join('/') });
              }
            }
          }
        }
        // The capture rejects extra files and directories, so user-provided
        // contents in an otherwise managed cache are preserved.
        entries.push({ kind: 'stale-caches', path: location, members, detail: '已退役的 Warp 编译缓存，可由原运行库重新生成。' });
      } catch { /* Legacy and user-seeded caches do not have an owner receipt. */ }
    }
  }
  return entries;
}

async function inspectSharedStorage({ sharedDataRoot, installRoot, channel }, readGenerations, getReferences) {
  const netRoot = path.join(sharedDataRoot, 'data', 'net-runtime');
  const candidates = new Map();
  const protectedPaths = new Set();
  const caches = staleWarpCandidates(sharedDataRoot);
  const [transactions, pooled] = await Promise.all([
    listStorageTransactions(netRoot).catch(() => []),
    listPoolStorage(netRoot, { includeOffline: true }).catch(() => []),
  ]);
  let complete = true;
  try {
    for (const record of readRecords(sharedDataRoot, 'net-owners', true)) {
      try {
        const candidate = ownerRecordCandidate(sharedDataRoot, record);
        if (!candidate) continue;
        const previous = candidates.get(candidate.path);
        if (!previous) { candidates.set(candidate.path, candidate); continue; }
        const inventory = new Map(previous.members.map(row => [row.path, row]));
        for (const row of candidate.members) {
          const original = inventory.get(row.path);
          if (original && (original.sha256 !== row.sha256 || original.bytes !== row.bytes)) {
            previous.inUse = true;
          } else inventory.set(row.path, row);
        }
        previous.members = [...inventory.values()];
      } catch { /* Each missing or externally changed result remains independent. */ }
    }
    if (!candidates.size && !caches.length) return { complete: true, protectedPaths: [], candidates: [...transactions, ...pooled] };
    const roots = readRecords(sharedDataRoot, 'installs');
    if (!roots.some(entry => validInstallation(entry) && !path.relative(entry.installRoot, installRoot) && entry.channel === channel)) complete = false;
    const unregisteredProfiles = ['stable', 'beta'].filter(kind => !roots.some(entry => entry.channel === kind) &&
      fs.existsSync(path.join(sharedDataRoot, 'channels', kind)));
    if (unregisteredProfiles.length) {
      const retired = readRecords(sharedDataRoot, retirementDir);
      for (const kind of unregisteredProfiles) {
        const records = retired.filter(entry => entry.channel === kind);
        if (!records.length) complete = false;
        for (const record of records) {
          try {
            // A retained profile alone cannot distinguish an uninstalled
            // channel from a damaged or unregistered live installation.
            if ((await readGenerations(record.installRoot, kind, { retired: true })).length) complete = false;
          } catch { complete = false; }
        }
      }
    }
    for (const record of roots) {
      if (!validInstallation(record)) {
        complete = false;
        continue;
      }
      try {
        const generations = await readGenerations(record.installRoot, record.channel);
        for (const generation of generations) {
          for (const location of await getReferences(generation, netRoot, sharedDataRoot)) protectedPaths.add(location);
        }
      } catch { complete = false; }
    }
  } catch { complete = false; }
  return { complete, protectedPaths: [...protectedPaths], candidates: [...candidates.values(), ...transactions, ...pooled, ...caches] };
}

module.exports = { createSharedStoragePolicy, recordInstalledStorageRoot, recordNetStoragePlan, registeredInstallationRoots };
