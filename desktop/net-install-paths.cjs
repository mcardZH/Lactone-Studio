'use strict';

const { createHash } = require('node:crypto');
const { lstatSync, readFileSync, readdirSync, realpathSync } = require('node:fs');
const path = require('node:path');
const { lstat, readdir, realpath } = require('node:fs/promises');
const { ASSETS, ordinaryPathSpelling } = require('./net-model-registry.cjs');
const { compileLayers } = require('./net-install-layers.cjs');

const families = new Set(['common', 'aimnet', 'orb', 'deepmd', 'sevennet', 'pet', 'solvent']);
const devices = ['gpu', 'cpu'];
const anysolvAssetId = 'anysolv-compact';
const sharedTorchAssetId = 'shared-torch';
const anysolvAsset = {
  assetId: anysolvAssetId, family: 'solvent', package: 'anysolv', runtimeVersion: '0.1.0',
  distribution: 'component', methods: [],
};
const sha256 = /^[a-f0-9]{64}$/;
const id = /^[a-zA-Z0-9][a-zA-Z0-9_.+-]*$/;
const receiptName = '.installed.json';
const activeName = '.active';
const sharedLayout = 'shared-layers-v1';
// Signed 2.2.1/2.2.2 r06 recorded this exact ORB environment before CUDA D3.
const legacyOrbAssetId = 'orb-v3-omat';
const legacyOrbKey = '9701e6f69da936ac932b3601217edd4ed62688c5ae02393febef80d063d7da57';
let bundledRecipe;
const bundledPlans = new Map();
const injectedPlans = new WeakMap();
const absentRecipe = {};

function recipeFromApplication() {
  if (bundledRecipe === undefined) {
    try { bundledRecipe = require('./packaging/net-install-recipe-loader.cjs').loadNetRecipe(); }
    catch { bundledRecipe = null; }
  }
  return bundledRecipe;
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function portableMember(value) {
  if (typeof value !== 'string' || !value || value.split('/').some(part =>
    !part || part === '.' || part === '..' || /[<>:"\\|?*\x00-\x1f]|[. ]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw new Error('NET 安装清单包含无效文件路径。');
  }
  return value;
}

function requireOrdinary(location, directory) {
  const ordinary = ordinaryPathSpelling(location);
  const stat = lstatSync(ordinary);
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())
      || path.relative(ordinary, ordinaryPathSpelling(realpathSync.native(ordinary)))) {
    throw new Error('NET 安装位置经过链接或不属于预定目录。');
  }
  return stat;
}

// Metadata-only snapshot for an individual plan or background job. Check
// exact spelling via parent listings, and never descend through a link.
function createProjectionInventory() {
  const directories = new Map();
  const scopes = new Map();
  function directory(location) {
    if (!directories.has(location)) {
      const local = path.toNamespacedPath(location);
      directories.set(location, (async () => {
        const stat = await lstat(local);
        if (!stat.isDirectory() || stat.isSymbolicLink()
            || path.relative(location, ordinaryPathSpelling(await realpath(local)))) return null;
        const children = await readdir(local, { withFileTypes: true });
        return new Map(children.map(entry => [entry.name, entry]));
      })().catch(() => null));
    }
    return directories.get(location);
  }
  function within(root, location, admissions) {
    if (!admissions.has(location)) {
      admissions.set(location, location === root ? directory(root) : (async () => {
        const siblings = await within(root, path.dirname(location), admissions);
        const entry = siblings?.get(path.basename(location));
        return entry?.isDirectory() && !entry.isSymbolicLink() ? directory(location) : null;
      })());
    }
    return admissions.get(location);
  }
  async function member(root, file, size) {
    const relative = path.relative(root, file);
    if (!relative || path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') return false;
    if (!scopes.has(root)) scopes.set(root, new Map());
    const siblings = await within(root, path.dirname(file), scopes.get(root));
    const entry = siblings?.get(path.basename(file));
    if (!entry?.isFile() || entry.isSymbolicLink()) return false;
    if (size === undefined) return true;
    try {
      const stat = await lstat(path.toNamespacedPath(file));
      return stat.isFile() && !stat.isSymbolicLink() && stat.size === size;
    } catch { return false; }
  }
  return { member };
}

function activeLocation(container, name = activeName) {
  try {
    requireOrdinary(container, true);
    const pointer = path.join(container, name);
    requireOrdinary(pointer, false);
    const instance = readFileSync(pointer, 'utf8');
    if (!/^(?:instance-[a-f0-9-]{36}|r-[a-f0-9]{16})$/.test(instance)) return null;
    const location = path.join(container, instance);
    requireOrdinary(location, true);
    return location;
  } catch { return null; }
}

function checkedDownload(row) {
  const url = new URL(row?.url);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || !sha256.test(row.sha256)
      || !Number.isSafeInteger(row.bytes) || row.bytes <= 0) {
    throw new Error('NET 安装清单的下载身份无效。');
  }
}

function profileForDevice(recipe, platform, device, previousCpuWarp = false) {
  const profile = recipe?.profiles?.[platform];
  const override = profile?.deviceOverrides?.[device];
  if (!override) return profile;
  const { warpCpu, ...settings } = override;
  if (!warpCpu || previousCpuWarp) return { ...profile, ...settings };
  const cudaArchive = profile.warpCuda?.archive;
  const families = Object.fromEntries(Object.entries(profile.families).map(([group, names]) =>
    [group, names.map(name => name === cudaArchive ? warpCpu.archive : name)]));
  const packages = Object.fromEntries(Object.entries(profile.packages).map(([group, versions]) =>
    [group, Object.hasOwn(versions, warpCpu.package) ? { ...versions, [warpCpu.package]: warpCpu.version } : versions]));
  return { ...profile, ...settings, warpCpu, families, packages };
}

function installationPlan(recipe, platform, asset, device, includeDispersion = true, previousCpuWarp = false) {
  const profile = profileForDevice(recipe, platform, device, previousCpuWarp);
  if (recipe?.schema !== 'es-net-install/v1' || !/^\d+\.\d+\.\d+$/.test(recipe.python ?? '')
      || !profile || !['cpu', 'gpu'].includes(device)
      || profile.devices && !profile.devices.includes(device) || !Object.hasOwn(profile.families ?? {}, asset.family)) {
    return null;
  }
  const backends = new Set([asset.family]);
  if (['sevennet', 'deepmd', 'pet'].includes(asset.family) ||
      includeDispersion && asset.methods.some(method => !method.retired && method.externalDispersion)) backends.add('aimnet');
  const groups = ['common', ...backends];
  const sharedOps = asset.family !== 'solvent' ? profile.sharedOps : null;
  const common = profile.common.filter(name => name !== profile.sharedOps?.archive || sharedOps);
  const selected = groups.flatMap(group => group === 'common' ? common : profile.families[group] ?? []);
  const modelPackages = Object.fromEntries([...backends].map(family => {
    const packages = profile.packages?.[family] ?? {};
    return [family, Object.hasOwn(packages, 'torch') ? { ...packages, torch: profile.torch } : packages];
  }));
  if (sharedOps) modelPackages.common = { [sharedOps.package]: sharedOps.version };
  if (modelPackages[asset.family][asset.package] !== asset.runtimeVersion
      || typeof profile.torch !== 'string' || !profile.torch) {
    throw new Error('NET 安装清单运行库版本与模型不匹配。');
  }
  const seen = new Map();
  function recordTarget(member) {
    portableMember(member.target);
    if (!sha256.test(member.sha256) || !Number.isSafeInteger(member.bytes) || member.bytes < 0) {
      throw new Error('NET 安装清单的文件身份无效。');
    }
    const key = member.target.toLowerCase();
    const previous = seen.get(key);
    if (previous && (previous.target !== member.target || previous.bytes !== member.bytes || previous.sha256 !== member.sha256)) {
      throw new Error('NET 安装清单包含冲突文件。');
    }
    seen.set(key, member);
  }
  const artifacts = [...new Set(selected)].map(name => {
    if (typeof name !== 'string' || !id.test(name) || !Object.hasOwn(profile.archive ?? {}, name)) {
      throw new Error('NET 安装清单缺少运行库来源。');
    }
    const entry = profile.archive[name];
    checkedDownload(entry);
    if (!Array.isArray(entry.members) || !entry.members.length) throw new Error('NET 安装清单缺少运行库文件。');
    const members = entry.members.filter(member => groups.includes(member.target?.split('/')[0]));
    for (const member of members) {
      portableMember(member.path);
      if (!families.has(member.target.split('/')[0])) throw new Error('NET 安装目录无效。');
      recordTarget(member);
    }
    return { ...entry, name, kind: 'archive', members, sharedOps: name === sharedOps?.archive };
  }).filter(entry => entry.members.length > 0);
  if (!artifacts.some(entry => entry.members.some(member => member.target.startsWith('common/torch/')))) {
    throw new Error('NET 安装清单缺少共享 Torch。');
  }
  const models = {};
  const userWeightDownload = asset.distribution === 'user' && Object.hasOwn(profile.imports ?? {}, asset.assetId)
    ? profile.imports[asset.assetId] : undefined;
  if (userWeightDownload?.url) {
    checkedDownload(userWeightDownload);
    if (userWeightDownload.mirrorUrl) checkedDownload({ ...userWeightDownload, url: userWeightDownload.mirrorUrl });
    if (userWeightDownload.sha256 !== asset.sha256 || userWeightDownload.bytes !== asset.bytes
        || userWeightDownload.fileName !== asset.fileName || userWeightDownload.url !== asset.downloadUrl
        || userWeightDownload.mirrorUrl !== asset.mirrorUrl) {
      throw new Error('NET 安装清单权重与模型不匹配。');
    }
  }
  if (asset.distribution === 'bundled') {
    if (!Object.hasOwn(profile.weights ?? {}, asset.assetId)) return null;
    const weight = profile.weights[asset.assetId];
    checkedDownload(weight);
    if (weight.sha256 !== asset.sha256 || weight.bytes !== asset.bytes) throw new Error('NET 安装清单权重与模型不匹配。');
    const member = { target: 'weights/' + asset.file, sha256: weight.sha256, bytes: weight.bytes };
    recordTarget(member);
    artifacts.push({ ...weight, kind: 'weight', members: [member] });
    models[asset.assetId] = {
      family: asset.family, version: asset.version, file: asset.file, sha256: asset.sha256,
      bytes: asset.bytes, backend: asset.package, backendVersion: asset.runtimeVersion,
    };
  }
  for (const entry of artifacts) {
    const members = entry.members.map(({ bytes, path: from, sha256, target }) => ({ bytes, path: from, sha256, target }));
    entry.key = digest([entry.sha256, members]);
    if (entry.sharedOps) {
      // The 0.5.0 wheel already existed under aimnet in A26. Its bytes can be verified and moved independently.
      const previous = members.map(member => ({ ...member, target: member.target.replace(/^common\//, 'aimnet/') }));
      entry.previous = { key: digest([entry.sha256, previous]), members: previous };
    }
  }
  if (sharedOps && !artifacts.some(entry => entry.sharedOps)) throw new Error('NET 安装清单缺少共享求值库。');
  const runtime = { schema: 'es-net-runtime/v1', platform, python: recipe.python, packages: modelPackages, models };
  const config = { python: recipe.python, torch: profile.torch, cuda: profile.cuda ?? null, family: asset.family,
    backend: asset.package, version: asset.runtimeVersion,
    ...(sharedOps ? { sharedOps: { package: sharedOps.package, version: sharedOps.version } } : {}),
    ...(profile.warpCuda && selected.includes(profile.warpCuda.archive) ? { warp: profile.warpCuda } : {}),
    ...(profile.warpCpu && selected.includes(profile.warpCpu.archive) ? { warpCpu: profile.warpCpu } : {}) };
  const key = digest([runtime, config, artifacts.map(entry => entry.key)]);
  const environmentArtifacts = artifacts.filter(entry => entry.kind === 'archive');
  const environmentRuntime = { ...runtime, models: {} };
  const environmentKey = digest([environmentRuntime, config, environmentArtifacts.map(entry => entry.key)]);
  return { key, assetId: asset.assetId, artifacts, config, runtime, environmentArtifacts, environmentRuntime, environmentKey,
    requiresImport: asset.distribution === 'user', userWeightDownload: userWeightDownload?.url ? userWeightDownload : undefined };
}

function installationPaths(root, recipe, platform = process.platform + '-' + process.arch, assets = ASSETS) {
  // Recipe/asset identity is part of the plan cache. Separate roots mount their
  // own physical directories without rebuilding the same wheel projection.
  let cache = bundledPlans;
  if (recipe !== undefined || assets !== ASSETS) {
    const identity = recipe && typeof recipe === 'object' ? recipe : recipe === undefined ? bundledPlans : absentRecipe;
    let byAssets = injectedPlans.get(identity);
    if (!byAssets) injectedPlans.set(identity, byAssets = new WeakMap());
    cache = byAssets.get(assets);
    if (!cache) byAssets.set(assets, cache = new Map());
  }
  let compiled = cache.get(platform);
  if (!compiled) {
    compiled = { plans: new Map(), sharedPlans: new Map(), torchPlans: new Map(), layers: new Map() };
    cache.set(platform, compiled);
  }
  const { plans, sharedPlans, torchPlans } = compiled;
  const directories = new Map();
  const legacyOrbPlans = new Map();
  const release = () => recipe === undefined ? recipeFromApplication() : recipe;
  function assetFor(assetId) {
    if (assetId === anysolvAssetId) return anysolvAsset;
    if (!Object.hasOwn(assets, assetId)) return null;
    const asset = assets[assetId];
    return asset.methods.some(method => !method.retired) ? asset : null;
  }
  function hasDirectory(...parts) {
    if (!root) return false;
    const location = path.join(root, ...parts);
    const now = performance.now();
    if ((directories.get(location) ?? 0) > now) return true;
    if (directories.size >= 256) directories.clear();
    try {
      requireOrdinary(location, true);
      directories.set(location, now + 200);
      return true;
    } catch { directories.delete(location); return false; }
  }
  function plan(assetId, device = 'gpu', previousCpuWarp = false) {
    const key = assetId + ':' + device + (previousCpuWarp ? ':legacy-warp' : '');
    if (!plans.has(key)) {
      const asset = assetFor(assetId);
      plans.set(key, asset && installationPlan(release(), platform, asset, device, true, previousCpuWarp));
    }
    return plans.get(key);
  }
  function layersFor(device, previousCpuWarp = false) {
    const recipe = release();
    const key = recipe.profiles[platform].deviceOverrides?.[device]
      ? device + (previousCpuWarp ? ':legacy-warp' : '') : 'default';
    if (!compiled.layers.has(key)) {
      compiled.layers.set(key, compileLayers(profileForDevice(recipe, platform, device, previousCpuWarp), portableMember));
    }
    return compiled.layers.get(key);
  }
  function torchPlan(device) {
    if (torchPlans.has(device)) return torchPlans.get(device);
    const recipe = release();
    const profile = profileForDevice(recipe, platform, device);
    if (recipe?.schema !== 'es-net-install/v1' || !/^\d+\.\d+\.\d+$/.test(recipe.python ?? '')
        || !devices.includes(device) || !profile || profile.devices && !profile.devices.includes(device)
        || typeof profile.torch !== 'string' || !profile.torch) return null;
    const layers = layersFor(device);
    const archive = name => {
      const entry = profile.archive[name];
      checkedDownload(entry);
      return layers.artifact({ ...entry, kind: 'archive', name });
    };
    const common = profile.common.map(archive);
    if (!common.some(artifact => artifact.members.some(member =>
      member.legacyTargets.includes('common/torch/__init__.py')))) return null;
    if (common.some(artifact => artifact.members.some(member =>
      member.legacyTargets.some(target => !target.startsWith('common/'))))) {
      throw new Error('Torch 公共清单包含模型专用组件。');
    }
    // Importing the official Torch wheel requires typing_extensions, already
    // projected as an identical shared package by the model recipes.
    const support = (profile.torchProbeDependencies ?? []).map(archive);
    if (support.some(artifact => artifact.members.some(member => !member.target.startsWith('shared-')))) {
      throw new Error('Torch 启动依赖必须由多模型共用。');
    }
    const artifacts = [...common, ...support];
    const supportPaths = Object.values(layers.paths(support, Object.keys(profile.families))).flat();
    const mounts = { common: [...new Set([...layers.paths(common, ['common']).common, ...supportPaths])] };
    const config = { family: 'common', python: recipe.python, torch: profile.torch, cuda: profile.cuda ?? null };
    const runtime = { layout: sharedLayout, models: {}, packages: {}, torch: config.torch, cuda: config.cuda };
    const key = digest([sharedTorchAssetId, device, runtime, artifacts.map(entry => entry.key)]);
    const plan = { assetId: sharedTorchAssetId, torchOnly: true, key, runtime, config, mounts,
      artifacts, environmentArtifacts: artifacts, environmentKey: key, environmentRuntime: runtime, requiresImport: false };
    torchPlans.set(device, plan);
    return plan;
  }
  function sharedPlan(assetId, device = 'gpu', previousCpuWarp = false) {
    if (assetId === sharedTorchAssetId) return torchPlan(device);
    const legacy = plan(assetId, device, previousCpuWarp);
    if (!legacy) return null;
    const selection = assetId + ':' + legacy.key;
    if (!sharedPlans.has(selection)) {
      const layers = layersFor(device, previousCpuWarp);
      const runtime = { ...legacy.runtime, layout: sharedLayout };
      const artifacts = legacy.artifacts.map(entry => entry.kind === 'archive' ? layers.artifact(entry) : {
        ...entry, assetId, legacyTargets: entry.members.map(row => row.target),
        key: digest(['model-weight', assetId, entry.key]),
      });
      const environmentArtifacts = artifacts.filter(entry => entry.kind === 'archive');
      const key = digest([runtime, artifacts.map(entry => entry.key), legacy.config]);
      const environmentRuntime = { ...runtime, models: {} };
      const environmentKey = digest([environmentRuntime, environmentArtifacts.map(entry => entry.key), legacy.config]);
      const mounts = layers.paths(environmentArtifacts, ['common', ...Object.keys(legacy.runtime.packages)]);
      sharedPlans.set(selection, { ...legacy, legacy, key, runtime, artifacts, environmentArtifacts, environmentRuntime,
        environmentKey, mounts,
        d3Table: layers.member('aimnet/aimnet/dftd3_data.pt'),
        checkpoint: layers.member('solvent/anysolv/models/model_compact.pt') });
    }
    return sharedPlans.get(selection);
  }
  const setPath = selection => path.join(root, 'models', selection.assetId, selection.key.slice(0, 20));
  const layerRoot = path.join(root ?? '.', 'layers');
  const layerReceipt = artifact => path.join(layerRoot, 'receipts', artifact.key);
  const weightContainer = artifact => path.join(root, 'models', artifact.assetId, 'weights', artifact.key);
  const modelPointer = device => '.active-' + device;
  const environmentPointer = device => '.environment-' + device;
  const modelPointers = device => [modelPointer(device), activeName, ...devices.filter(value => value !== device).map(modelPointer)];
  function checkedView(selection, pointer, key, runtimeSha256) {
    const location = activeLocation(setPath(selection), pointer);
    if (!location) return null;
    const receipt = path.join(location, receiptName);
    requireOrdinary(receipt, false);
    const manifest = path.join(location, 'runtime.json');
    requireOrdinary(manifest, false);
    return readFileSync(receipt, 'utf8') === key
      && digest(JSON.parse(readFileSync(manifest, 'utf8'))) === runtimeSha256 ? location : null;
  }
  function verifiedView(selection, pointer, key, runtime) {
    return checkedView(selection, pointer, key, digest(runtime));
  }
  function deviceProbeFile(device, torchOnly = false) {
    if (torchOnly) return '.probe-torch-' + device;
    const profile = release()?.profiles?.[platform];
    const wheel = profile?.warpCuda && profile.archive[profile.warpCuda.archive];
    return device === 'gpu' && wheel ? '.probe-gpu-warp-' + wheel.sha256.slice(0, 12) : '.probe-' + device;
  }
  function deviceProbed(view, device, torchOnly = false) {
    try { return requireOrdinary(path.join(view, deviceProbeFile(device, torchOnly)), false).size === 0; }
    catch { return false; }
  }
  function installedLayer(artifact) {
    try {
      const receipt = layerReceipt(artifact);
      requireOrdinary(receipt, false);
      return readFileSync(receipt, 'utf8') === artifact.key ? layerRoot : null;
    } catch { return null; }
  }
  function sharedLocations(selection, { verifyReceipts = false } = {}) {
    if (verifyReceipts && !selection.environmentArtifacts.every(installedLayer)) return null;
    const roots = Object.fromEntries(Object.entries(selection.mounts).map(([group, folders]) =>
      [group, folders.map(folder => {
        const location = path.join(layerRoot, folder);
        requireOrdinary(location, true);
        return location;
      })]));
    const available = (group, member) => {
      if (!member || !roots[group]?.some(folder =>
        path.relative(folder, path.join(layerRoot, member)).split(path.sep)[0] !== '..')) return null;
      const file = path.join(layerRoot, member);
      try { requireOrdinary(file, false); return file; }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    };
    const d3Table = available('aimnet', selection.d3Table);
    const checkpoint = selection.config.family === 'solvent' ? available('solvent', selection.checkpoint) : null;
    const solventRoot = checkpoint && path.dirname(path.dirname(path.dirname(checkpoint)));
    const pythonPaths = [...new Set([...(roots[selection.config.family] ?? []),
      ...(selection.config.family === 'pet' ? roots.aimnet ?? [] : []), ...(roots.common ?? [])])];
    return { roots, pythonPaths, d3Table, solventRoot };
  }
  function modelViews(assetId, device, shared = false, selection) {
    if ((assetId !== sharedTorchAssetId && !assetFor(assetId)) || !hasDirectory('models', assetId)) return null;
    try {
      selection ??= shared ? sharedPlan(assetId, device) : plan(assetId, device);
      if (!selection) return null;
      return modelPointers(device).flatMap(pointer => {
        try {
          const view = verifiedView(selection, pointer, selection.key, selection.runtime);
          return view && (!shared || sharedLocations(selection)) ? [view] : [];
        } catch { return []; }
      });
    } catch { return null; }
  }
  function previousCpuPlan(current) {
    if (!current?.config.warpCpu) return null;
    return sharedPlan(current.assetId, 'cpu', true);
  }
  function sharedModelViews(assetId, device) {
    if (!hasDirectory('models', assetId)) return [];
    try {
      const current = sharedPlan(assetId, device);
      const currentViews = modelViews(assetId, device, true, current) ?? [];
      const previous = device === 'cpu' && previousCpuPlan(current);
      return previous ? [...currentViews, ...(modelViews(assetId, device, true, previous) ?? [])] : currentViews;
    } catch { return []; }
  }
  function compatibleCpuPlan(assetId, current) {
    const previous = previousCpuPlan(current);
    if (!previous || modelViews(assetId, 'cpu', true, current)?.length || installedEnvironment(current, 'cpu')) return null;
    if (!modelViews(assetId, 'cpu', true, previous)?.length && !installedEnvironment(previous, 'cpu')) return null;
    try { return sharedLocations(previous, { verifyReceipts: true }) ? previous : null; }
    catch { return null; }
  }
  function installedRoot(assetId, device) {
    return sharedModelViews(assetId, device)[0] ?? modelViews(assetId, device)?.[0] ?? null;
  }
  function readyRoot(assetId, device) {
    if (device === undefined) return devices.map(value => readyRoot(assetId, value)).find(Boolean) ?? null;
    return sharedModelViews(assetId, device).find(view => deviceProbed(view, device, assetId === sharedTorchAssetId))
      ?? modelViews(assetId, device)?.find(view => deviceProbed(view, device))
      ?? legacySharedView(assetId, device)?.view ?? null;
  }
  function legacySharedView(assetId, device, environment = false, requireProbe = true) {
    const asset = assetFor(assetId);
    const spec = release()?.profiles?.[platform]?.legacySharedViews?.[assetId];
    if (!asset || !spec || !hasDirectory('models', assetId)) return null;
    const key = environment ? spec.environmentKey : spec.key;
    const runtimeSha256 = environment ? spec.environmentSha256 : spec.runtimeSha256;
    if (!sha256.test(spec.key) || !sha256.test(key) || !sha256.test(runtimeSha256)) return null;
    const pointers = environment ? devices.map(environmentPointer) : modelPointers(device);
    for (const pointer of pointers) {
      try {
        const view = checkedView({ assetId, key: spec.key }, pointer, key, runtimeSha256);
        if (!view || requireProbe && !deviceProbed(view, device)) continue;
        const layout = sharedLocations({ ...spec, config: { family: asset.family } });
        if (layout) return { view, layout, mounts: spec.mounts, warpArchiveSha256: spec.warpArchiveSha256,
          torch: spec.torch, cuda: spec.cuda };
      } catch { /* Another independently probed view may be available. */ }
    }
    return null;
  }
  function legacyView(assetId, device, { gasOnly = false, environment = false, requireProbe = true } = {}) {
    if (!assetFor(assetId) || !hasDirectory('models', assetId)) return null;
    if (device === undefined) return devices.map(value => legacyView(assetId, value, { gasOnly, environment, requireProbe })).find(Boolean) ?? null;
    const records = release()?.profiles?.[platform]?.legacyViews?.[assetId] ?? [];
    for (const spec of records) {
      if (Boolean(spec.gasOnly) !== gasOnly || !sha256.test(spec.key)) continue;
      const pointerNames = environment ? [device, ...devices.filter(value => value !== device)].map(environmentPointer) : modelPointers(device);
      const key = environment ? spec.environmentKey : spec.key;
      const runtimeSha256 = environment ? spec.environmentSha256 : spec.runtimeSha256;
      if (!sha256.test(key) || !sha256.test(runtimeSha256)) continue;
      for (const pointer of pointerNames) {
        try {
          const view = checkedView({ assetId, key: spec.key }, pointer, key, runtimeSha256);
          if (view && (!requireProbe || deviceProbed(view, device))) return view;
        } catch { /* A bad saved pointer cannot invalidate another verified view. */ }
      }
    }
    return null;
  }
  function legacyGasRoot(assetId, device) {
    if (assetId !== legacyOrbAssetId || !hasDirectory('models', assetId)) return null;
    if (release()?.profiles?.[platform]?.legacyViews) return legacyView(assetId, device, { gasOnly: true });
    if (device === undefined) return devices.map(value => legacyGasRoot(assetId, value)).find(Boolean) ?? null;
    try {
      if (!legacyOrbPlans.has(device)) {
        const asset = assetFor(assetId);
        const selection = asset && installationPlan(release(), platform, asset, device, false);
        legacyOrbPlans.set(device, selection?.key === legacyOrbKey ? selection : null);
      }
      const selection = legacyOrbPlans.get(device);
      if (!selection) return null;
      const view = verifiedView(selection, activeName, selection.key, selection.runtime);
      return view && deviceProbed(view, device) ? view : null;
    } catch { return null; }
  }
  function environmentViews(selection, device) {
    return [device, ...devices.filter(value => value !== device)].flatMap(value => {
      try {
        const view = verifiedView(selection, environmentPointer(value), selection.environmentKey, selection.environmentRuntime);
        return view ? [view] : [];
      } catch { return []; }
    });
  }
  function installedEnvironment(selection, device) {
    return environmentViews(selection, device)[0] ?? null;
  }
  function readyEnvironment(selection, device) {
    return environmentViews(selection, device).find(view => deviceProbed(view, device)) ?? null;
  }
  function cachedWeight(assetId, device) {
    if (!assetFor(assetId) || !(hasDirectory('models', assetId, 'weights') || hasDirectory('components'))) return null;
    try {
      const candidates = [sharedPlan(assetId, device), plan(assetId, device)];
      for (const selection of candidates) {
        const artifact = selection?.artifacts.find(entry => entry.kind === 'weight');
        if (!artifact) continue;
        const location = activeLocation(artifact.assetId ? weightContainer(artifact) : path.join(root, 'components', artifact.key));
        if (!location) continue;
        try {
          const receipt = path.join(location, '.component.json');
          requireOrdinary(receipt, false);
          if (readFileSync(receipt, 'utf8') === artifact.key) {
            return { root: location, file: path.join(location, artifact.members[0].target) };
          }
        } catch { /* Keep a byte-compatible legacy weight reachable. */ }
      }
      return null;
    } catch { return null; }
  }
  function mountedSharedPlan(view, assetId, device) {
    try {
      const current = sharedPlan(assetId, device);
      if (modelViews(assetId, device, true, current)?.includes(view)) return current;
      const previous = device === 'cpu' && previousCpuPlan(current);
      return previous && modelViews(assetId, device, true, previous)?.includes(view) ? previous : null;
    } catch { return null; }
  }
  function locations(view, assetId, device) {
    const current = mountedSharedPlan(view, assetId, device);
    if (current) return sharedLocations(current);
    const old = legacySharedView(assetId, device);
    return old && old.view === view ? old.layout : null;
  }
  function warpArchiveSha256(view, assetId, device) {
    const selection = mountedSharedPlan(view, assetId, device)
      ?? (modelViews(assetId, device)?.includes(view) ? plan(assetId, device) : null);
    if (selection) {
      return selection.environmentArtifacts.find(artifact =>
        artifact.members.some(member => /(?:^|\/)warp\/__init__\.py$/.test(member.target)))?.sha256;
    }
    const previous = legacySharedView(assetId, device);
    return previous?.view === view ? previous.warpArchiveSha256 : undefined;
  }
  function legacyRoots() {
    const found = new Map();
    if (!root) return [];
    function childDirectories(name) {
      const directory = path.join(root, name);
      try {
        requireOrdinary(directory, true);
        return new Set(readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name));
      } catch { return new Set(); }
    }
    const componentNames = childDirectories('components');
    const modelNames = childDirectories('models');
    const checkedComponents = new Set();
    const sharedMounts = {};
    let hasLegacySharedView = false;
    for (const assetId of [...Object.keys(assets), anysolvAssetId]) {
      if (!componentNames.size && !modelNames.has(assetId)) continue;
      for (const device of devices) {
        let selection;
        try { selection = plan(assetId, device); } catch { continue; }
        for (const artifact of selection?.artifacts ?? []) {
          for (const spec of [artifact, artifact.previous]) {
            if (!spec || checkedComponents.has(spec.key) || !componentNames.has(spec.key)) continue;
            checkedComponents.add(spec.key);
            const location = activeLocation(path.join(root, 'components', spec.key));
            if (!location) continue;
            try {
              const receipt = path.join(location, '.component.json');
              requireOrdinary(receipt, false);
              if (readFileSync(receipt, 'utf8') === spec.key) {
                found.set(location, { location, sha256: artifact.sha256, artifact: spec, relocated: spec !== artifact });
              }
            } catch { /* Try an independently verified donor. */ }
          }
        }
        if (!modelNames.has(assetId)) continue;
        // Migrated device markers are deliberately omitted. Historical views donate
        // files only; the new recipe verifies their bytes before a fresh local probe.
        const shared = legacySharedView(assetId, device, false, false) ?? legacySharedView(assetId, device, true, false);
        if (shared) hasLegacySharedView = true;
        for (const view of [modelViews(assetId, device)?.[0], legacyView(assetId, device, { requireProbe: false }),
          legacyView(assetId, device, { gasOnly: true, requireProbe: false }) ?? legacyGasRoot(assetId, device),
          selection && installedEnvironment(selection, device), legacyView(assetId, device, { environment: true, requireProbe: false })]) {
          if (view) found.set(view, { location: view });
        }
      }
    }
    if (hasLegacySharedView) {
      // One installed provider may have projected members of its wheels into
      // other provider folders even though its own view does not mount them.
      for (const { mounts } of Object.values(release()?.profiles?.[platform]?.legacySharedViews ?? {})) {
        for (const [group, folders] of Object.entries(mounts ?? {})) {
          const present = folders.filter(folder => hasDirectory('layers', ...portableMember(folder).split('/')));
          if (present.length) sharedMounts[group] = [...new Set([...(sharedMounts[group] ?? []), ...present])];
        }
      }
      found.set(layerRoot, { location: layerRoot, layerMounts: sharedMounts });
    }
    return [...found.values()];
  }
  function hasProfile() {
    return Boolean(release()?.profiles?.[platform]);
  }
  function weightFallback(assetId) {
    const profiles = release()?.profiles ?? {};
    const direct = profiles[platform]?.weights?.[assetId];
    if (direct) return direct;
    for (const profile of Object.values(profiles)) {
      if (profile?.weights?.[assetId]) return profile.weights[assetId];
    }
    return undefined;
  }
  return { assetFor, plan, sharedPlan, compatibleCpuPlan, setPath, installedRoot, readyRoot, legacyGasRoot, installedEnvironment, readyEnvironment, cachedWeight,
    installedSharedRoot: (assetId, device) => sharedModelViews(assetId, device)[0] ?? null,
    installedStandaloneRoot: (assetId, device) => modelViews(assetId, device)?.[0] ?? null,
    installedLayer, layerRoot, layerReceipt, weightContainer, sharedLocations, locations, warpArchiveSha256, legacyRoots,
    legacyCompatibleRoot: (assetId, device) => legacyView(assetId, device),
    legacyEnvironment: (assetId, device) => legacyView(assetId, device, { environment: true }),
    legacyShared: legacySharedView,
    deviceProbed, deviceProbeFile, environmentPointer, modelPointer, readySolvent: device => readyRoot(anysolvAssetId, device),
    hasProfile, weightFallback };
}

module.exports = { activeLocation, activeName, installationPaths, ordinaryPathSpelling, portableMember,
  requireOrdinary, createProjectionInventory, anysolvAssetId, sharedTorchAssetId };
