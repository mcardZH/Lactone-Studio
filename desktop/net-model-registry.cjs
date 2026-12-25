'use strict';

const { execFile } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { lstat, mkdir, readFile, realpath, rename, stat, unlink, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { stageWeight, weightMismatch } = require('./net-weight-transfer.cjs');
const { defaultNetDevice } = require('./cpu-resources.cjs');

const execFileAsync = promisify(execFile);

const LOCAL_PROBE_TIMEOUT_MS = 5000;
const LOCAL_PROBE_CACHE_LIMIT = 16;
const localProbeCache = new Map();
const localProbePending = new Map();

const LOCAL_PROBE_SCRIPT = [
  'import importlib.metadata, importlib.util, json, sys',
  'from pathlib import Path',
  "info = {'torch': None, 'cuda': False, 'mps': False, 'packages': {}, 'solventRoot': None, 'sitePackages': []}",
  'try:',
  "    info['torch'] = importlib.metadata.version('torch')",
  '    import torch',
  "    info['cuda'] = bool(torch.cuda.is_available())",
  "    mps = getattr(getattr(torch, 'backends', None), 'mps', None)",
  "    info['mps'] = bool(mps is not None and mps.is_available())",
  'except Exception:',
  '    pass',
  "for pkg in ('aimnet', 'mace-torch', 'orb-models', 'upet', 'anysolv'):",
  '    try:',
  "        info['packages'][pkg] = importlib.metadata.version(pkg)",
  '    except Exception:',
  '        pass',
  'try:',
  '    import site',
  '    candidates = list(site.getsitepackages()) if hasattr(site, "getsitepackages") else []',
  '    for p in [*candidates, *sys.path]:',
  '        if p and Path(p).is_dir():',
  '            resolved = str(Path(p).resolve())',
  "            if resolved not in info['sitePackages'] and (Path(p).name in ('site-packages', 'dist-packages') or p in candidates):",
  "                info['sitePackages'].append(resolved)",
  'except Exception:',
  '    pass',
  "if 'anysolv' in info['packages']:",
  '    try:',
  "        spec = importlib.util.find_spec('anysolv')",
  '        if spec and spec.origin:',
  '            pkg_dir = Path(spec.origin).resolve().parent',
  "            if (pkg_dir / 'models' / 'model_compact.pt').is_file():",
  "                info['solventRoot'] = str(pkg_dir.parent)",
  '    except Exception:',
  '        pass',
  'print(json.dumps(info))',
].join('\n');

const catalog = require('./net-catalog.json');
const ASSETS = Object.freeze(Object.fromEntries(Object.entries(catalog.assets).map(([id, asset]) =>
  [id, Object.freeze({ ...asset, methods: Object.entries(catalog.methods)
    .filter(([, method]) => method.assetId === id)
    .map(([methodId, { assetId, ...metadata }]) => ({ id: methodId, ...metadata })) })])));
const METHODS = new Map(Object.values(ASSETS).flatMap(asset =>
  asset.methods.map(method => [method.id, { asset, ...method }])));
const PERIODIC_METHODS = new Map([...METHODS].filter(([, method]) => method.scope !== 'molecule'));
const SHA256 = /^[a-f0-9]{64}$/;
const DEVICES = ['cpu', 'gpu'];
const ANYSOLV_CHECKPOINT = 'anysolv/models/model_compact.pt';
const CUDA_D3_TABLE = 'aimnet/aimnet/dftd3_data.pt';

class NetError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.code = code;
  }
}

function getAsset(assetId) {
  if (typeof assetId !== 'string' || !Object.hasOwn(ASSETS, assetId)) throw new Error('未知的神经网络势权重。');
  return ASSETS[assetId];
}

function modelLink(input) {
  const asset = getAsset(input?.assetId);
  if (input.kind === 'source' && input.mirror === 'hf-mirror') {
    const source = mirroredWeightUrl(asset.weightVariants?.find(variant => variant.downloadUrl)?.source);
    if (source) return source;
  }
  if (input.kind === 'source') return asset.source;
  if (input.kind === 'license') return asset.licenseUrl;
  throw new Error('未知的模型链接类型。');
}

function ordinaryPathSpelling(location) {
  if (process.platform !== 'win32') return path.resolve(location);
  const value = location.replaceAll('/', '\\');
  const prefix = '\\\\?\\';
  if (value.slice(0, 8).toLowerCase() === prefix + 'unc\\') return path.resolve('\\\\' + value.slice(8));
  if (value.startsWith(prefix) && /^[A-Za-z]:\\/.test(value.slice(4))) return path.resolve(value.slice(4));
  return path.resolve(value);
}

async function ordinaryMember(folder, file, kind = 'file') {
  try {
    const requestedRoot = ordinaryPathSpelling(folder), requested = ordinaryPathSpelling(file);
    const stat = await lstat(requested);
    if (stat.isSymbolicLink() || !(kind === 'file' ? stat.isFile() : stat.isDirectory())) {
      throw new Error('权重位置必须是普通文件或目录。');
    }
    const [actualRoot, actual] = (await Promise.all([realpath(requestedRoot), realpath(requested)])).map(ordinaryPathSpelling);
    const expectedMember = path.relative(requestedRoot, requested);
    const actualMember = path.relative(actualRoot, actual);
    if (path.isAbsolute(expectedMember) || expectedMember.split(path.sep)[0] === '..'
        || path.isAbsolute(actualMember) || actualMember.split(path.sep)[0] === '..'
        || path.relative(path.join(requestedRoot, actualMember), requested)) {
      throw new Error('权重位置不在应用指定目录内。');
    }
    return stat;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const part of createReadStream(file)) hash.update(part);
  return hash.digest('hex');
}

async function defaultProbeLocalRuntime(pythonExe, platform = process.platform) {
  const pythonStat = await stat(pythonExe);
  const cacheKey = `${pythonExe}:${pythonStat.mtimeMs}:${pythonStat.size}`;
  if (localProbeCache.has(cacheKey)) return localProbeCache.get(cacheKey);
  if (localProbePending.has(cacheKey)) return localProbePending.get(cacheKey);
  const job = (async () => {
    try {
      const { pythonEnvironment } = require('./pes-runtime.cjs');
      const { stdout } = await execFileAsync(pythonExe, ['-I', '-B', '-X', 'utf8', '-c', LOCAL_PROBE_SCRIPT], {
        env: pythonEnvironment(pythonExe, platform),
        timeout: LOCAL_PROBE_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      });
      const parsed = JSON.parse((stdout || '').trim() || '{}');
      if (localProbeCache.size >= LOCAL_PROBE_CACHE_LIMIT) {
        const oldest = localProbeCache.keys().next().value;
        if (oldest !== undefined) localProbeCache.delete(oldest);
      }
      localProbeCache.set(cacheKey, parsed);
      return parsed;
    } catch {
      return null;
    } finally {
      localProbePending.delete(cacheKey);
    }
  })();
  localProbePending.set(cacheKey, job);
  return job;
}

function mirroredWeightUrl(address) {
  if (!address) return undefined;
  const url = new URL(address);
  if (url.protocol !== 'https:' || url.hostname !== 'huggingface.co' || url.username || url.password) return undefined;
  url.hostname = 'hf-mirror.com';
  return url.href;
}

function weightIdentities(asset) {
  return [asset, ...(asset.weightVariants ?? [])];
}

function weightBySize(asset, bytes) {
  return weightIdentities(asset).find(identity => identity.bytes === bytes);
}

function importedWeightPath(root, asset, identity) {
  return root && path.join(root, `${asset.assetId}-${identity.sha256}.model`);
}

function weightIdentityFromSelection(asset, record) {
  if (record?.schema !== 1) return undefined;
  return weightIdentities(asset).find(identity => identity.sha256 === record.sha256);
}

async function readWeightSelection(root, asset) {
  if (!root || !asset.weightVariants?.length) return undefined;
  const file = path.join(root, `${asset.assetId}.active.json`);
  try {
    const member = await ordinaryMember(root, file);
    if (!member || member.size > 256) return undefined;
    return weightIdentityFromSelection(asset, JSON.parse(await readFile(file, 'utf8')));
  } catch { /* Invalid or missing selection leaves the pinned files recoverable. */ }
  return undefined;
}

async function activateImportedWeight(root, asset, identity, signal) {
  if (!asset.weightVariants?.length) return;
  const file = path.join(root, `${asset.assetId}.active.json`);
  const temporary = path.join(root, `.weight-selection-${randomUUID()}.tmp`);
  try {
    await ordinaryMember(root, file);
    await writeFile(temporary, JSON.stringify({ schema: 1, sha256: identity.sha256 }), { flag: 'wx', mode: 0o600, flush: true });
    signal?.throwIfAborted();
    await rename(temporary, file);
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function weightState(asset, owner, file, verify, declared, identity = asset) {
  let status = 'missing';
  let stamp;
  try {
    const member = file && await ordinaryMember(owner, file);
    if (member) {
      stamp = [member.dev, member.ino, member.size, member.mtimeMs, member.ctimeMs];
      status = !declared || member.size !== identity.bytes || verify(file) && await hashFile(file) !== identity.sha256
        ? 'damaged' : asset.distribution === 'user' ? 'imported' : 'bundled';
    }
  } catch { status = 'damaged'; }
  return { file, status, stamp, identity };
}

async function readImportedWeight(root, asset, verify, expectedSha256) {
  const identities = weightIdentities(asset);
  const selected = expectedSha256 === undefined ? await readWeightSelection(root, asset)
    : identities.find(identity => identity.sha256 === expectedSha256);
  const candidates = expectedSha256 !== undefined ? (selected ? [selected] : [])
    : [...new Set([selected, ...identities].filter(Boolean))];
  let damaged;
  for (const identity of candidates) {
    const state = await weightState(asset, root, importedWeightPath(root, asset, identity), verify, true, identity);
    if (state.status === 'imported' || state.status === 'bundled' || identity === selected && state.status === 'damaged') return state;
    if (state.status === 'damaged') damaged ??= state;
  }
  return damaged ?? { file: importedWeightPath(root, asset, selected ?? asset), status: 'missing', identity: selected ?? asset };
}

function createNetModelRegistry({
  root,
  cacheRoot,
  python,
  pythonError,
  periodicWorker,
  managedRuntime,
  importManagedWeight,
  readOnlyRuntime,
  readOnlyWeightRoot,
  readOnlyLegacyWeightRoot,
  platform = process.platform,
  arch = process.arch,
  probeLocalRuntime,
  managedInstallSupported = (platform === 'win32'),
}) {
  // Immutable identities live side by side; rolling out a new pinned revision
  // does not retarget an already submitted run or delete its weight.
  const cachedPath = asset => importedWeightPath(cacheRoot, asset, asset);
  const importQueues=new Map();
  const revisions=new Map();
  const offeredAssets = Object.values(ASSETS).filter(asset => asset.methods.some(method => !method.retired));
  const importEpochs = new Map();
  let currentRows = new Map();
  let lastLegacyManifest = null;

  function normalizeLocalManifest(probe) {
    if (!probe || typeof probe !== 'object') return null;
    if (probe.schema === 'es-net-runtime/v1' && probe.mode === 'local-python') {
      return probe;
    }
    const packagesByFamily = {};
    for (const asset of offeredAssets) {
      const version = probe.packages?.[asset.package];
      if (version) {
        packagesByFamily[asset.family] ??= {};
        packagesByFamily[asset.family][asset.package] = version;
      }
    }
    if (probe.packages?.anysolv) {
      packagesByFamily.solvent = { anysolv: probe.packages.anysolv };
    }
    const hasTorch = Boolean(probe.torch);
    const cudaAvailable = Boolean(probe.cuda);
    const mpsAvailable = Boolean(probe.mps);
    return {
      schema: 'es-net-runtime/v1',
      mode: 'local-python',
      packages: packagesByFamily,
      torch: probe.torch ?? null,
      devices: { cpu: hasTorch, gpu: cudaAvailable || mpsAvailable },
      gpuBackend: cudaAvailable ? 'cuda' : mpsAvailable ? 'mps' : 'none',
      solventRoot: probe.solventRoot ?? null,
      sitePackages: Array.isArray(probe.sitePackages) ? probe.sitePackages : [],
      models: {},
    };
  }

  async function readManifest(runtimeRoot = root) {
    const file = path.join(runtimeRoot, 'runtime.json');
    if (!(await ordinaryMember(runtimeRoot, file))) throw new Error('缺少 NET 运行组件清单。');
    const manifest = JSON.parse(await readFile(file, 'utf8'));
    if (manifest.schema !== 'es-net-runtime/v1') throw new Error('离线组件清单无效。');
    return manifest;
  }

  async function availability(runtimeRoot) {
    try {
      const manifest = await readManifest(runtimeRoot);
      const runner = await Promise.all([stat(python), lstat(periodicWorker)])
        .then(members => members.every(member => member.isFile()), () => false);
      return { manifest, runner };
    } catch {
      if (!managedInstallSupported && python && periodicWorker) {
        const runner = await Promise.all([stat(python), lstat(periodicWorker)])
          .then(members => members.every(member => member.isFile()), () => false);
        if (runner) {
          const raw = probeLocalRuntime
            ? await probeLocalRuntime(python)
            : await defaultProbeLocalRuntime(python, platform);
          const manifest = normalizeLocalManifest(raw);
          return { manifest, runner: Boolean(manifest) };
        }
      }
      return { manifest: null, runner: false };
    }
  }

  async function auxiliaryMember(folder, member) {
    try { return Boolean(await ordinaryMember(folder, path.join(folder, member))); }
    catch { return false; }
  }

  async function inspect(asset, runtime, verify, imported) {
    const { manifest, runner } = runtime;
    const version = manifest?.packages?.[asset.family]?.[asset.package];
    const isLocalPython = manifest?.mode === 'local-python';
    const runtimeAvailable = isLocalPython
      ? Boolean(runner && version && (manifest?.devices ? manifest.devices[runtime.device] : true))
      : Boolean(runner && version === asset.runtimeVersion);
    const record = manifest?.models?.[asset.assetId];
    const stored = runtime.layout && runtime.runtime?.cachedWeight(asset.assetId, runtime.device);
    const file = asset.distribution === 'user' ? cachedPath(asset)
      : runtime.layout ? stored?.file : path.join(runtime.runtimeRoot, 'weights', asset.file);
    const owner = asset.distribution === 'user' ? cacheRoot : stored?.root ?? runtime.runtimeRoot;
    const state = (await imported) ?? await (weightState(asset, owner, file, verify, record?.family === asset.family &&
      record?.sha256 === asset.sha256 && record?.file === asset.file && record?.version === asset.version));
    if (stored && state.status==='bundled') {
      try { if(JSON.parse(await readFile(path.join(stored.root,'.weight-source.json'),'utf8')).origin==='local')state.status='imported'; }
      catch { /* Weights from earlier releases may have no acquisition receipt. */ }
    }
    return { ...state, runtimeAvailable, runtimeRoot: runtime.runtimeRoot, layout: runtime.layout,
      installedOnDemand: runtime.installedOnDemand, manifest };
  }

  async function installedSolvent(device) {
    const runtime = managedRuntime?.readySolvent(device) ? managedRuntime : readOnlyRuntime;
    const selected = runtime?.readySolvent(device);
    const layout = selected && runtime?.locations?.(selected, 'anysolv-compact', device);
    const solventRoot = selected && (layout?.solventRoot ?? path.join(selected, 'solvent'));
    return solventRoot && await auxiliaryMember(solventRoot, ANYSOLV_CHECKPOINT)
      ? { root: solventRoot, pythonPaths: layout?.pythonPaths } : null;
  }

  async function importedCandidate(asset, verify, expectedSha256) {
    const local = await readImportedWeight(cacheRoot, asset, verify, expectedSha256);
    if (local.status !== 'missing') return local;
    if (readOnlyWeightRoot && ['pet-mad-1.6-s','pet-omol-s'].includes(asset.assetId)
        && (!expectedSha256 || asset.sha256 === expectedSha256)) {
      const mapped = await weightState(asset, readOnlyWeightRoot, path.join(readOnlyWeightRoot, asset.fileName), verify, true);
      if (mapped.status !== 'missing') return mapped;
    }
    return readOnlyLegacyWeightRoot ? readImportedWeight(readOnlyLegacyWeightRoot, asset, verify, expectedSha256) : local;
  }

  function runtimeCandidates(asset, verify, legacy = availability(root), expectedSha256) {
    const availabilities = new Map();
    const roots = new Map();
    const imported = (asset.distribution === 'user' || !importManagedWeight || !managedInstallSupported)
      ? importedCandidate(asset, verify, expectedSha256)
        .then(state => asset.distribution === 'user' || state.status !== 'missing'
          ? { ...state, status: state.status === 'bundled' ? 'imported' : state.status } : undefined)
      : null;
    return async device => {
      const runtimeId = ['pet-mad-1.6-s','pet-omol-s'].includes(asset.assetId) ? 'pet-mad-1.6-xs' : asset.assetId;
      const ordered = new Map();
      for (const runtime of [managedRuntime, readOnlyRuntime].filter(Boolean)) {
        for (const id of [...new Set([asset.assetId, runtimeId])]) {
          const choices = [runtime.readyRoot(id, device), runtime.legacyCompatibleRoot?.(id, device), runtime.legacyGasRoot?.(id, device)];
          for (const [index, candidate] of choices.entries()) if (candidate && !ordered.has(candidate))
            ordered.set(candidate, { runtime, id, gasOnly: index === 2 });
        }
      }
      if (!ordered.has(root)) ordered.set(root, {});
      return Promise.all([...ordered].map(async ([runtimeRoot, candidateInfo]) => {
        const key = `${runtimeRoot}\0${device}`;
        if (!roots.has(key)) {
          const installedOnDemand = runtimeRoot !== root;
          if (!availabilities.has(runtimeRoot)) {
            availabilities.set(runtimeRoot, installedOnDemand ? availability(runtimeRoot) : legacy);
          }
          const candidate = availabilities.get(runtimeRoot);
          const runtime = candidateInfo.runtime;
          const layout = runtime?.locations?.(runtimeRoot, candidateInfo.id, device);
          const warpArchiveSha256 = runtime?.warpArchiveSha256?.(runtimeRoot, candidateInfo.id, device);
          roots.set(key, candidate.then(avail =>
            inspect(asset, { ...avail, runtimeRoot, installedOnDemand, layout, device, runtime }, verify, imported)
              .then(state => ({ ...state, warpArchiveSha256 }))));
        }
        const state = await roots.get(key);
        return candidateInfo.gasOnly
          ? { ...state, legacyGasOnly: true } : state;
      }));
    };
  }

  const hasWeight = state => state.status === 'bundled' || state.status === 'imported';

  async function storedWeight(asset, stored, verify) {
    const state=await weightState(asset,stored.root,stored.file,verify,true);
    if(state.status==='bundled'){
      try { if(JSON.parse(await readFile(path.join(stored.root,'.weight-source.json'),'utf8')).origin==='local')state.status='imported'; } catch { /* Legacy receipt. */ }
    }
    return { ...state, installedOnDemand: true };
  }

  async function readModel(asset, verify, legacy = availability(root), preferredFile) {
    const shouldHash = file => verify && file !== preferredFile;
    const candidates = runtimeCandidates(asset, shouldHash, legacy);
    const byDevice = await Promise.all(DEVICES.map(device => candidates(device)));
    const runtimeDevices = Object.fromEntries(DEVICES.map((device, index) => [device,
      byDevice[index].some(state => state.runtimeAvailable)]));
    const states = byDevice.flat();
    const seenFiles = new Set(states.map(state => state.file));
    const separateFiles = [managedRuntime,readOnlyRuntime].flatMap(runtime=>DEVICES.map(device => runtime?.cachedWeight(asset.assetId, device)))
      .filter(stored => stored && !seenFiles.has(stored.file));
    const uniqueFiles = new Map(separateFiles.map(stored => [stored.file, stored]));
    const cached = await Promise.all([...uniqueFiles.values()].map(stored => storedWeight(asset, stored, shouldHash)));
    const weights = [...states, ...cached];
    const ownership = weights.find(state => preferredFile && state.file === preferredFile && hasWeight(state)) ??
      weights.find(state => state.status === 'imported') ?? states.find(state => state.runtimeAvailable && hasWeight(state)) ?? weights.find(hasWeight) ??
      weights.find(state => state.status === 'damaged') ?? states.find(state => state.runtimeAvailable) ?? states[0];
    const { assetId, label, distribution, fileName, version, publisher, license, package: backend, runtimeVersion, methods } = asset;
    const { sha256, bytes } = ownership.identity;
    return { model: { assetId, label, distribution, fileName, version, publisher, license, sha256, bytes, backend, runtimeVersion, methods,
      status: ownership.status, runtimeAvailable: Object.values(runtimeDevices).some(Boolean), runtimeDevices,
      ...(ownership.installedOnDemand ? { installedOnDemand: true } : {}) },
    identity: [assetId, sha256, runtimeDevices, states.map(state => [state.runtimeRoot, state.runtimeAvailable, state.stamp]), ownership.stamp],
    file: ownership.file };
  }

  function snapshotMeta(manifest = lastLegacyManifest) {
    return {
      environmentMode: managedInstallSupported ? 'managed' : 'local-python',
      platform: `${platform}-${arch}`,
      pythonPath: python ?? null,
      ...(pythonError ? { pythonError } : {}),
      torchVersion: manifest?.torch ?? null,
      gpuBackend: manifest?.gpuBackend ?? (platform === 'win32' ? 'cuda' : 'none'),
    };
  }

  function publishModels(rows, manifest = lastLegacyManifest) {
    // Exclude digest-derived status: a full read detects an edited file even if
    // the quick conflict check observes only its stable filesystem identity.
    const identities = rows.map(({ identity }) => identity);
    const version = createHash('sha256').update(JSON.stringify(identities)).digest('hex');
    currentRows = new Map(rows.map(row => [row.model.assetId, row]));
    revisions.set(version, new Map(identities.map(identity => [identity[0], JSON.stringify(identity)])));
    if (revisions.size > 32) revisions.delete(revisions.keys().next().value);
    return { version, models: rows.map(row => row.model), ...snapshotMeta(manifest) };
  }

  async function readModels({ verify = true } = {}) {
    const legacy = availability(root);
    const epochs = new Map(importEpochs);
    const [legacyInfo, rows] = await Promise.all([
      legacy,
      Promise.all(offeredAssets.map(asset => readModel(asset, verify, legacy))),
    ]);
    lastLegacyManifest = legacyInfo?.manifest ?? null;
    // A concurrent import may have published its selected row during this read.
    return publishModels(rows.map(row => {
      const assetId = row.model.assetId;
      return epochs.get(assetId) === importEpochs.get(assetId) ? row : currentRows.get(assetId);
    }), lastLegacyManifest);
  }

  async function refreshImported(asset, file) {
    // A successful installer has already streamed and verified the promoted file.
    const row = await readModel(asset, !file, undefined, file);
    if (row.model.status !== 'imported' || file && file !== row.file) throw new Error('权重导入后的读取校验失败。');
    importEpochs.set(asset.assetId, (importEpochs.get(asset.assetId) ?? 0) + 1);
    return publishModels(offeredAssets.map(({ assetId }) => assetId === asset.assetId ? row : currentRows.get(assetId)));
  }

  function validateModelImport(input) {
    const asset = getAsset(input?.assetId);
    if (!asset.methods.some(method => !method.retired) || !cacheRoot) throw new Error('此版本未开放该权重的导入入口。');
    if (typeof input.baseVersion !== 'string' || !SHA256.test(input.baseVersion)) throw new Error('请先读取神经网络势设置。');
    return asset;
  }

  function importModel(input) {
    const job = async () => {
      const asset = validateModelImport(input);
      if (!revisions.has(input.baseVersion)) await readModels({ verify: false });
      const original = revisions.get(input.baseVersion)?.get(asset.assetId);
      const assertRevision = async () => {
        const current = await readModel(asset, false);
        if (original !== JSON.stringify(current.identity)) throw new Error('神经网络势设置已变化，请刷新后重新导入。');
      };
      await assertRevision();
      const source = input.sourcePath;
      if (typeof source !== 'string' || !path.isAbsolute(source)) throw new Error('请选择官方发布的权重文件。');
      const selected = await lstat(source);
      const mismatch = () => weightMismatch(asset);
      const identity = selected.isFile() && !selected.isSymbolicLink() && weightBySize(asset, selected.size);
      if (!identity) throw mismatch();
      if (importManagedWeight) {
        const result = await importManagedWeight(asset.assetId, input.device ?? await defaultNetDevice(), source, assertRevision);
        if (result.phase === 'ready') return refreshImported(asset, result.weight?.installedPath);
        if (result.phase !== 'unavailable' || (asset.distribution !== 'user' && managedInstallSupported)) {
          throw new Error(result.error ?? '权重导入未完成。');
        }
      }
      await mkdir(cacheRoot, { recursive: true });
      await ordinaryMember(cacheRoot, cacheRoot, 'directory');
      const target = importedWeightPath(cacheRoot, asset, identity);
      const temp = path.join(cacheRoot, `.import-${randomUUID()}.tmp`);
      try {
        await stageWeight(createReadStream(source), temp, identity, { mismatch });
        await assertRevision();
        await ordinaryMember(cacheRoot, target);
        await rename(temp, target);
        await activateImportedWeight(cacheRoot, asset, identity);
        return refreshImported(asset, target);
      } finally {
        await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
      }
    };
    const key=input?.assetId;
    const result=(importQueues.get(key)??Promise.resolve()).then(job);
    const tail=result.catch(()=>{}).finally(()=>{if(importQueues.get(key)===tail)importQueues.delete(key);});
    importQueues.set(key,tail);
    return result;
  }

  async function resolveLocalSolvent(manifest, localSolvent) {
    const candidates = [
      manifest?.solventRoot,
      cacheRoot && path.join(cacheRoot, 'solvent'),
      localSolvent,
    ].filter(Boolean);
    for (const candidate of candidates) {
      if (await auxiliaryMember(candidate, ANYSOLV_CHECKPOINT)) {
        const resolved = await realpath(candidate);
        return { root: resolved, pythonPaths: candidate === manifest?.solventRoot ? undefined : [resolved] };
      }
    }
    return null;
  }

  async function resolveLocalD3Table(manifest, runtimeRoot) {
    const candidates = [
      ...(Array.isArray(manifest?.sitePackages) ? manifest.sitePackages : []),
      runtimeRoot,
    ].filter(Boolean);
    for (const folder of candidates) {
      if (await auxiliaryMember(folder, CUDA_D3_TABLE)) {
        return path.join(folder, CUDA_D3_TABLE);
      }
    }
    return null;
  }

  async function resolveConfigured(method, assetId, { device = 'gpu', solvation, dispersion, expectedSha256 } = {}) {
    const entry = METHODS.get(method);
    if (!entry) return null;
    if (entry.retired) throw new NetError('PES_NET_RETIRED', '此模型已从新计算选项移除。可查看已保存结果，或从原结构选择其他计算级别。');
    if (!managedInstallSupported && !python) {
      throw new NetError('PES_NET_RUNTIME', pythonError
        ? `未找到可用于神经网络势的 Python 运行环境。${pythonError}`
        : '未找到可用于神经网络势的 Python 运行环境。请在环境中使用 SCIYUE_PYTHON 或 SCIYUE_NET_PYTHON 指定包含 PyTorch 与模型后端的 Python。');
    }
    const asset = assetId ? getAsset(assetId) : entry.asset;
    const { head } = entry;
    const skipHash = () => false;
    const pin = asset.weightVariants?.length && weightIdentities(asset).some(identity => identity.sha256 === expectedSha256);
    const candidates = await runtimeCandidates(asset, skipHash, undefined, pin ? expectedSha256 : undefined)(device);
    const anysolv = solvation?.model === 'anysolv';
    const separateSolvent = anysolv && await installedSolvent(device);
    let solventAvailable = false, gasOnlyEnvironment = false;
    for (const state of candidates) {
      if (!state.runtimeAvailable || !hasWeight(state)) continue;
      if (state.legacyGasOnly && dispersion) {
        gasOnlyEnvironment = true;
        continue;
      }
      const { runtimeRoot, layout, manifest } = state;
      const isLocalPython = manifest?.mode === 'local-python' || !managedInstallSupported;
      const gpuBackend = manifest?.gpuBackend ?? (managedInstallSupported ? 'cuda' : 'none');
      const needsCudaD3 = device === 'gpu' && gpuBackend === 'cuda' && Boolean(dispersion) && dispersion.method !== 'rpbe-d3-zero';
      const localSolvent = path.join(runtimeRoot, 'solvent');
      const solvent = !anysolv ? null
        : isLocalPython
          ? await resolveLocalSolvent(manifest, localSolvent)
          : separateSolvent || (await auxiliaryMember(localSolvent, ANYSOLV_CHECKPOINT)
            && { root: localSolvent, pythonPaths: [localSolvent] });
      solventAvailable ||= Boolean(solvent);
      const localD3Table = isLocalPython && needsCudaD3 ? await resolveLocalD3Table(manifest, runtimeRoot) : null;
      const hasD3 = !needsCudaD3 || (layout ? Boolean(layout.d3Table) : isLocalPython ? Boolean(localD3Table) : await auxiliaryMember(runtimeRoot, CUDA_D3_TABLE));
      if (anysolv && !solvent || !hasD3) continue;
      const resolvedBackendVersion = (isLocalPython ? manifest?.packages?.[asset.family]?.[asset.package] : null) ?? asset.runtimeVersion;
      const d3Table = layout?.d3Table ?? localD3Table ?? undefined;
      const { warpArchiveSha256 } = state;
      return { assetId: asset.assetId, model: method, family: asset.family, weightPath: state.file, sha256: state.identity.sha256,
        bytes: state.identity.bytes, version: asset.version, publisher: asset.publisher, source: state.identity.source,
        license: asset.license, backend: asset.package, backendVersion: resolvedBackendVersion, head,
        distribution: asset.distribution, runtimeRoot, warpArchiveSha256,
        ...(isLocalPython ? {
          localPython: true,
          ...(manifest?.sitePackages?.length ? { pythonSitePackages: manifest.sitePackages } : {}),
        } : {}),
        ...(layout ? { pythonPaths: layout.pythonPaths } : {}),
        ...(d3Table ? { d3Table } : {}),
        ...(solvent ? { solventRoot: solvent.root, solventPaths: solvent.pythonPaths } : {}) };
    }
    if (candidates.some(state => state.runtimeAvailable && hasWeight(state))) {
      throw new NetError('PES_NET_RUNTIME', gasOnlyEnvironment
        ? '已有 ORB-v3 运行环境可用于气相裸势。请在设置的「神经网络势」补齐该模型的 D3 组件，或关闭外加色散。'
        : anysolv && !solventAvailable
        ? (!managedInstallSupported
          ? '请在当前 Python 环境安装 anysolv 及 Compact 权重（anysolv/models/model_compact.pt）。'
          : '请在设置的「神经网络势」为所选设备安装 AnySolv Compact。')
        : '所选设备的 NET 环境缺少已请求的修正组件。请在设置中检查运行环境。');
    }
    const stored = managedRuntime?.cachedWeight(asset.assetId, device);
    const weights = stored ? [...candidates, await storedWeight(asset, stored, skipHash)] : candidates;
    if (weights.some(hasWeight)) {
      throw new NetError('PES_NET_RUNTIME', !managedInstallSupported
        ? `${asset.label} 的 NET 运行环境尚未为所选设备启用（需要 Python 依赖: ${asset.package}）。`
        : `${asset.label} 的 NET 运行环境尚未为所选设备启用。`);
    }
    const acquire = asset.downloadUrl ? '下载或导入' : '导入';
    if (!weights.some(state => state.status === 'damaged')) {
      if (!managedInstallSupported) {
        throw new NetError('PES_NET_ASSET', `请先在设置的「神经网络势」下载或导入 ${asset.label} 权重。`);
      }
      throw new NetError('PES_NET_ASSET', asset.distribution === 'user'
        ? `请先在设置的「神经网络势」${acquire} ${asset.label} 权重。`
        : managedRuntime ? `请在「神经网络势」下载并配置 ${asset.label}。` : `当前安装包缺少 ${asset.label} 权重。`);
    }
    throw new NetError('PES_NET_ASSET', `${asset.label} 权重校验失败，请重新${(!managedInstallSupported || asset.distribution === 'user') ? acquire : managedRuntime ? '下载' : '安装应用'}。`);
  }

  const resolvePeriodic = method => PERIODIC_METHODS.has(method) ? resolveConfigured(method) : Promise.resolve(null);
  return { readManifest, readModels, validateModelImport, importModel, modelLink, resolveConfigured, resolvePeriodic };
}

module.exports = { ASSETS, METHODS, PERIODIC_METHODS, activateImportedWeight, createNetModelRegistry,
  importedWeightPath, mirroredWeightUrl, ordinaryPathSpelling, readImportedWeight, readWeightSelection,
  weightBySize, weightIdentityFromSelection, NetError };
