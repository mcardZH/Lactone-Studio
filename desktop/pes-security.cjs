'use strict';

const { validateNetDispersion } = require('./net-dispersion.cjs');
const { validateCellOpt, validateCellOptFrame } = require('./pes-cell-opt-contract.cjs');

const { isDeepStrictEqual } = require('node:util');
const { assert, plain, string, validateStructure } = require('./security.cjs');
const { sessionIdentity, SOLVATION_SOLVENTS } = require('./xtb-security.cjs');
const anySolvData = require('./anysolv-solvents.json');

const SCHEMA = 'es-pes/v1';
const isScientificErrorCode = code => typeof code === 'string' && code.length <= 124
  && /^PES_[A-Z0-9_]+(?![\s\S])/.test(code);
const PERIODIC_CAPABILITIES = require('./pes-periodic-capabilities.json');
const ALGORITHMS = new Map([
  ['singlepoint', new Set(['energy'])],
  ['scan', new Set(['slsqp', 'lbfgs-scan', 'fire2-scan', 'tric-scan', 'tric-rfo-scan','sqnm-scan','bfgs-scan','precon-exp-scan'])],
  ['ts', new Set(['prfo', 'rfo', 'qn', 'dimer', 'climb', 'tric-prfo', 'exp-prfo', 'lanczos-minmode', 'auto-ts'])],
  ['hessian', new Set(['numeric'])],
  ['irc', new Set(['sella-irc'])],
  ['opt', new Set(['lbfgs', 'precon-exp', 'tric', 'fire2', 'tric-rfo', 'bfgs', 'sqnm'])],
  ['path', new Set(['ci-neb', 'de-gsm', 'fsm'])],
]);
const ELEMENTS = 'H He Li Be B C N O F Ne Na Mg Al Si P S Cl Ar K Ca Sc Ti V Cr Mn Fe Co Ni Cu Zn Ga Ge As Se Br Kr Rb Sr Y Zr Nb Mo Tc Ru Rh Pd Ag Cd In Sn Sb Te I Xe Cs Ba La Ce Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb Lu Hf Ta W Re Os Ir Pt Au Hg Tl Pb Bi Po At Rn Fr Ra Ac Th Pa U Np Pu Am Cm Bk Cf Es Fm Md No'.split(' ');
const COUNTS = new Map([['B', 2], ['A', 3], ['D', 4]]);
const FRAME_STATUSES = new Set(['accepted', 'available', 'candidate', 'completed', 'converged', 'evaluated', 'failed', 'geometry', 'not-converged', 'partial', 'stopped', 'unconverged']);
const RESULT_STATUSES = new Set(['completed', 'partial', 'not-converged', 'stopped', 'failed']);
const { METHODS: NET_ENTRIES, PERIODIC_METHODS } = require('./net-model-registry.cjs');
const NET_METHODS = [...NET_ENTRIES.keys()];
const PERIODIC_ONLY = new Set([...PERIODIC_METHODS].filter(([, method]) => method.scope === 'periodic').map(([id]) => id));
const PET_MAD = new Set(['pet-mad-1.6-xs', 'pet-mad-1.6-s']);
const ANYSOLV_NAMES = new Map(Object.keys(anySolvData.templates).map(name => [name.toLowerCase(), name]));
const ANYSOLV_ALIASES = new Map(Object.entries(anySolvData.aliases));

function usesFixedCellTblite(request) {
  return ['gfn1', 'gfn2'].includes(request?.method) && Boolean(request?.structure?.cell?.pbc?.some(Boolean));
}

function requiresResidentLibrary(request) {
  if (usesFixedCellTblite(request)) return false;
  if (request?.solvation?.model === 'delta-alpb' && NET_ENTRIES.has(request.method) && !PERIODIC_ONLY.has(request.method)) return true;
  if (request?.operation === 'opt' || request?.operation === 'irc') return ['gfn0', 'gfn1', 'gfn2', 'gfnff'].includes(request.method);
  return request?.operation === 'hessian' && (['gfn0', 'gfnff'].includes(request.method) ||
      request.parameters?.policyVersion === 'v212' && ['gfn1', 'gfn2'].includes(request.method)) ||
    ['ts', 'scan', 'path'].includes(request?.operation) && (request.method === 'gfnff' ||
      request.parameters?.executionProfile === 'pes-v222' && ['gfn0', 'gfn1', 'gfn2'].includes(request.method));
}

function keys(value, allowed, label) {
  assert(plain(value) && Object.keys(value).every(key => allowed.includes(key)), label);
}

function integer(value, minimum = 0) {
  return Number.isSafeInteger(value) && value >= minimum;
}

function finiteVector(value, length) {
  return Array.isArray(value) && value.length === length && value.every(Number.isFinite);
}

// Validate the complete JSON tree without a byte, node or collection limit.
// Iterative traversal also avoids treating data nesting as JS call depth.
function validateData(root, label, { request = false } = {}) {
  const pending = [root], seen = new Set();
  while (pending.length) {
    const value = pending.pop();
    if (value === null || ['string', 'boolean'].includes(typeof value)) continue;
    if (typeof value === 'number') {
      assert(Number.isFinite(value), label);
      continue;
    }
    assert(plain(value) || Array.isArray(value), label);
    // Structured clones can share values. The ancestor-only check in the
    // final JSON.stringify rejects cycles while repeated values remain valid.
    if (seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) pending.push(value[i]);
    } else {
      for (const key of Object.keys(value)) {
        assert(!['__proto__', 'constructor', 'prototype'].includes(key), label);
        if (request) assert(!/^(?:workspace|runtime|executable|cwd|filePath|command|argv|env|jobRoot)$/i.test(key), label);
        if (!request || value[key] !== undefined) pending.push(value[key]);
      }
    }
  }
  return root;
}

function validateIdentity(value) {
  keys(value, ['groupId', 'taskId', 'runId'], 'Invalid PES run identity');
  for (const field of ['groupId', 'taskId', 'runId']) sessionIdentity(value[field]);
  return value;
}

function validateStructureScope(value, periodic = false, maxAtomicNumber = 86) {
  const ids = validateStructure(value);
  assert(ids.size > 0 && value.dimension !== 2 && value.periodicSource?.completeness !== 'partial'
    && (periodic || !value.periodicSource && !value.cell?.pbc.some(Boolean)), 'PES requires a complete 3D structure');
  assert(value.atoms.every(atom => {
    const number = ELEMENTS.indexOf(atom.element) + 1;
    return number > 0 && number <= maxAtomicNumber;
  }), 'Unsupported PES element');
  return ids;
}

function atomList(value, ids, length) {
  assert(Array.isArray(value) && (length === undefined || value.length === length)
    && value.every(id => ids.has(id)) && new Set(value).size === value.length, 'Invalid PES atom list');
}

function latticeImages(images, count, cell) {
  assert(Array.isArray(images) && images.length === count && images.every(image =>
    Array.isArray(image) && image.length === 3 && image.every((value, axis) =>
      Number.isSafeInteger(value) && (value === 0 || cell?.pbc[axis]))), 'Invalid PES lattice images');
}

function coordinate(row, ids, field, cell) {
  keys(row, ['id', 'type', 'atomIds', field, 'images'], 'Invalid PES coordinate');
  if (field === 'value') assert(string(row.id), 'Invalid PES constraint identity');
  else sessionIdentity(row.id);
  assert(COUNTS.has(row.type), 'Invalid PES coordinate type');
  if (row.images === undefined) atomList(row.atomIds, ids, COUNTS.get(row.type));
  else {
    assert(Array.isArray(row.atomIds) && row.atomIds.length === COUNTS.get(row.type)
      && row.atomIds.every(id => ids.has(id)), 'Invalid PES atom list');
    latticeImages(row.images, row.atomIds.length, cell);
    const endpoints = new Set(row.atomIds.map((id, index) => JSON.stringify([id, row.images[index]])));
    assert(endpoints.size === row.atomIds.length, 'Duplicate PES coordinate image endpoint');
  }
  if (field === 'name') assert(string(row.name), 'Invalid PES coordinate name');
  else assert(Number.isFinite(row.value) && (row.type !== 'B' || row.value > 0)
    && (row.type !== 'A' || row.value > 0 && row.value < 180), 'Invalid PES coordinate target');
}

function distinctIds(rows, label) {
  assert(new Set(rows.map(row => row.id)).size === rows.length, label);
}

function validateNetSolvation(method, value, structure) {
  if (value === undefined) return;
  keys(value, ['model', 'solvent', 'descriptors'], '无效的 NET 溶剂配方。');
  const { model, solvent, descriptors } = value;
  assert(NET_ENTRIES.has(method) && !PERIODIC_ONLY.has(method) && !structure.cell?.pbc.some(Boolean),
    '所选方法或固定晶胞体系无法使用 NET 隐式溶剂。');
  if (model === 'anysolv') {
    const name = typeof solvent === 'string' ? solvent.trim().toLowerCase().replace(/\s+/g, ' ') : '';
    const canonical = ANYSOLV_NAMES.get(name) ?? ANYSOLV_ALIASES.get(name);
    assert(canonical, '请选择 AnySolv 支持的溶剂模板。');
    const template = anySolvData.templates[canonical];
    assert(descriptors === undefined || finiteVector(descriptors, template.length) &&
      template.every((original, index) => index === 4 ? descriptors[index] > 0 : descriptors[index] === original),
      'AnySolv 需保留模板的七项 SMD 描述符，仅相对介电常数可自定义且须为有限正数。');
  } else {
    assert(model === 'delta-alpb' && descriptors === undefined && SOLVATION_SOLVENTS.alpb.gfn2.includes(solvent),
      '请选择 GFN2-xTB 支持的 Δ-ALPB 溶剂。');
  }
  const limit = model === 'anysolv' ? 83 : 86;
  assert(structure.atoms.every(atom => ELEMENTS.indexOf(atom.element) >= 0 && ELEMENTS.indexOf(atom.element) < limit),
    '所选隐式溶剂的参数范围不覆盖当前元素。');
  return value;
}

function validateStart(raw, { allowSolverOnly = false } = {}) {
  keys(raw, ['schema', 'id', 'runIdentity', 'sourceDocumentId', 'operation', 'algorithm', 'method', 'structure', 'charge', 'uhf',
    'solvation', 'constraints', 'coordinates', 'parameters', 'threads', 'memoryBudgetBytes', 'ffModel', 'resourceOverrides', 'dispersion', 'expectedNetModel', 'cellOpt'], 'Invalid PES request fields');
  assert(raw.schema === SCHEMA && ALGORITHMS.get(raw.operation)?.has(raw.algorithm), 'PES method is unavailable in this version');
  validateNetDispersion(raw.method, raw.dispersion);
  sessionIdentity(raw.id);
  validateIdentity(raw.runIdentity);
  assert(string(raw.sourceDocumentId), 'Missing PES source document');
  const net = NET_METHODS.includes(raw.method);
  if (raw.expectedNetModel !== undefined) {
    const source = raw.expectedNetModel;
    keys(source, ['engine', 'weightSha256', 'head'], 'Invalid historical NET source identity');
    assert(net && string(source.engine) && /^[a-f0-9]{64}$/.test(source.weightSha256 ?? '')
      && (source.head === null || string(source.head)), 'Invalid historical NET source identity');
  }
  assert(net || ['gfn0', 'gfn1', 'gfn2', 'gfnff'].includes(raw.method) || raw.operation === 'opt' && raw.method === 'gxtb', 'Invalid PES electronic method');
  assert(raw.operation !== 'irc' || raw.method !== 'gfnff', 'This fixed-topology method is unavailable for IRC');
  if (raw.operation === 'singlepoint') assert(net, 'PES energy operation requires NET');
  const maxAtomicNumber = PET_MAD.has(raw.method) ? 102 : raw.method === 'pet-omol-s' ? 83 : 86;
  const ids = validateStructureScope(raw.structure, true, maxAtomicNumber);
  const cell = raw.structure.cell;
  const periodic = cell?.pbc.some(Boolean) === true;
  if (periodic) {
    assert(cell.pbcProvenance?.kind !== 'unconfirmed', 'PES requires confirmed periodic directions');
    // Keep the confirmed source axes for geometry and constraints. Only the
    // private NET evaluator enables XYZ. Slab optimization locks the normal.
    assert(raw.operation === 'singlepoint' ? PERIODIC_METHODS.has(raw.method) : PERIODIC_CAPABILITIES[raw.method]?.[raw.operation]?.includes(raw.algorithm),
      'PES operation is unavailable for this fixed-cell method');
  } else {
    assert(!PERIODIC_ONLY.has(raw.method) && raw.algorithm !== 'precon-exp', 'PES method requires a periodic cell');
  }
  const electrons = raw.structure.atoms.reduce((sum, atom) => sum + ELEMENTS.indexOf(atom.element) + 1, 0) - raw.charge;
  const electronicState = NET_ENTRIES.get(raw.method)?.electronicState;
  const molecularPet = !periodic && PET_MAD.has(raw.method);
  const trainedState = electronicState === 'trained' && !molecularPet;
  if (molecularPet) assert(raw.charge === 0 && raw.uhf === 0, 'PET 孤立分子使用中性闭壳层训练态。');
  assert(Number.isSafeInteger(raw.charge) && integer(electrons) && integer(raw.uhf)
    && (trainedState || raw.uhf <= electrons && (electrons - raw.uhf) % 2 === 0),
    'PES charge and spin do not match the source atoms');
  if (electronicState === 'closed-shell' || electronicState === 'neutral-closed-shell') {
    assert(raw.uhf === 0, 'The selected NET requires a closed-shell structure');
  }
  if (electronicState === 'neutral-closed-shell') assert(raw.charge === 0, 'The selected NET requires a neutral structure');
  if (raw.method === 'gfnff') validateFfModel(raw.ffModel, raw);
  else assert(raw.ffModel === undefined, 'Unexpected PES force-field model');
  assert((raw.threads === undefined || integer(raw.threads, 1))
    && (raw.memoryBudgetBytes === undefined || integer(raw.memoryBudgetBytes, 1)), 'Invalid requested PES resources');
  if (raw.resourceOverrides !== undefined) {
    keys(raw.resourceOverrides, ['xtbSingleTaskThreads', 'xtbBatchParallelism'], 'Invalid PES resource overrides');
    assert(Object.values(raw.resourceOverrides).every(value => value === undefined || integer(value, 1)),
      'Invalid PES resource override thread count');
  }
  if (net) validateNetSolvation(raw.method, raw.solvation, raw.structure);
  else if (raw.solvation !== undefined) {
    keys(raw.solvation, ['model', 'solvent'], 'Invalid PES solvation');
    const { model, solvent } = raw.solvation;
    assert(!periodic && model === 'alpb' && SOLVATION_SOLVENTS.alpb[raw.method]?.includes(solvent), 'Unsupported PES method/solvent');
  }
  keys(raw.constraints, ['frozenAtomIds', 'coordinates', 'centroids'], 'Invalid PES constraints');
  atomList(raw.constraints.frozenAtomIds, ids);
  if (raw.algorithm === 'bfgs' || raw.algorithm === 'bfgs-scan')
    assert(3 * (ids.size - raw.constraints.frozenAtomIds.length) <= 1500, 'Full BFGS supports at most 1500 movable Cartesian components');
  assert(Array.isArray(raw.constraints.coordinates) && Array.isArray(raw.coordinates), 'Invalid PES coordinate collections');
  for (const row of raw.constraints.coordinates) coordinate(row, ids, 'value', cell);
  for (const row of raw.coordinates) coordinate(row, ids, 'name', cell);
  const centroids = raw.constraints.centroids ?? [];
  assert(Array.isArray(centroids), 'Invalid PES centroid constraints');
  for (const row of centroids) {
    keys(row, ['id', 'atomIds', 'value'], 'Invalid PES centroid');
    sessionIdentity(row.id);
    atomList(row.atomIds, ids);
    assert(row.atomIds.length > 0 && (row.value === undefined || finiteVector(row.value, 3)), 'Invalid PES centroid target');
  }
  if (raw.operation === 'singlepoint') assert(!raw.constraints.frozenAtomIds.length && !raw.constraints.coordinates.length && !centroids.length && !raw.coordinates.length, 'NET energy does not apply geometry constraints');
  distinctIds([...raw.constraints.coordinates, ...centroids], 'Duplicate PES constraint identity');
  const coordinateIds = new Set(raw.constraints.coordinates.map(row => row.id));
  assert(centroids.every(row => [0, 1, 2].every(axis => !coordinateIds.has(`${row.id}:${axis}`))),
    'Duplicate PES constraint identity');
  distinctIds(raw.coordinates, 'Duplicate PES coordinate identity');
  validateCellOpt(raw);
  assert(plain(raw.parameters), 'Invalid PES parameters');
  const relay = raw.parameters.adaptiveRelay;
  assert(relay === undefined || relay === false || relay === true
    && (raw.operation === 'ts' && raw.algorithm === 'auto-ts'
      || raw.operation === 'opt' && ['tric-rfo', 'bfgs'].includes(raw.algorithm)
      && raw.parameters.batchFinalOnly !== true), 'Invalid PES relay route');
  assert(raw.parameters.solverOnly === undefined || allowSolverOnly && typeof raw.parameters.solverOnly === 'boolean',
    'PES solver-only mode is reserved for preparation');
  if (net) assert(['gpu', 'cpu'].includes(raw.parameters.device), 'Invalid NET device');
  if(raw.parameters.netGpuBatchLimit!==undefined)
    assert(net&&raw.parameters.device==='gpu'&&['auto',1,2,4,8].includes(raw.parameters.netGpuBatchLimit),'Invalid NET GPU batch limit');
  assert(raw.parameters.executionProfile === undefined || raw.parameters.executionProfile === 'pes-v222', 'Unsupported PES execution profile');
  // Optional fields are omitted from the JSON request. All user values in
  // parameters are finite JSON and remain independent of runtime paths.
  validateData(raw.parameters, 'Invalid PES parameter data', { request: true });
  if (net && raw.operation === 'irc') {
    const axes = raw.parameters.initialHessian?.source?.periodicBoundaryFlags;
    if (axes !== undefined) assert(Array.isArray(axes) && axes.length === 3 && axes.every(flag => typeof flag === 'boolean'),
      'Invalid NET Hessian evaluation axes');
  }
  if (raw.operation === 'path') {
    assert(raw.parameters.keyframes === undefined || Array.isArray(raw.parameters.keyframes), 'Invalid PES path keyframes');
    const endpoints = [raw.parameters.reactant ?? raw.structure, ...(raw.parameters.keyframes ?? []).map(row => row?.structure), raw.parameters.product];
    for (const snapshot of endpoints) {
      const target = validateStructureScope(snapshot, periodic, maxAtomicNumber);
      if (periodic) assert((!net || snapshot.cell?.pbcProvenance?.kind !== 'unconfirmed')
        && isDeepStrictEqual(snapshot.cell?.pbc, cell.pbc) && snapshot.cell?.vectors.every((row, i) =>
        row.every((value, j) => Math.abs(value - cell.vectors[i][j]) <= 1e-8)), 'PES path cell or periodic directions changed');
      assert(target.size === ids.size && snapshot.atoms.every((atom, index) => atom.id === raw.structure.atoms[index].id &&
        atom.element === raw.structure.atoms[index].element), 'PES path atom order changed');
    }
    if (raw.parameters.periodicPath !== undefined) {
      const path = raw.parameters.periodicPath;
      assert(periodic, 'Periodic path images require a fixed periodic cell');
      keys(path, ['endpointImages'], 'Invalid PES periodic path');
      assert(Array.isArray(path.endpointImages) && path.endpointImages.length === endpoints.length, 'Invalid PES path anchor images');
      for (const images of path.endpointImages) if (images !== null) latticeImages(images, ids.size, cell);
    }
  } else assert(raw.parameters.periodicPath === undefined, 'Periodic anchors are only available for PES paths');
  // Serialize once at the trust boundary. This also rejects cycles and any
  // truly unrepresentable input without limiting legitimate science sizes.
  return JSON.parse(JSON.stringify(raw));
}

function validateFfModel(model, request) {
  keys(model, ['schemaVersion', 'modelId', 'method', 'reference', 'atomOrder', 'parameterIdentity', 'solvation'], 'Invalid PES force-field model');
  assert(model.schemaVersion === 1 && model.method === 'gfnff' && string(model.modelId), 'Invalid PES force-field model identity');
  keys(model.reference, ['atoms', 'charge', 'multiplicity'], 'Invalid PES force-field reference');
  assert(model.reference.charge === request.charge && model.reference.multiplicity === request.uhf + 1, 'PES force-field reference electronic state changed');
  assert(isDeepStrictEqual(model.solvation, request.solvation), 'PES force-field reference solvation changed');
  assert(Array.isArray(model.reference.atoms) && model.reference.atoms.length === request.structure.atoms.length &&
    Array.isArray(model.atomOrder) && model.atomOrder.length === request.structure.atoms.length, 'Invalid PES force-field reference atoms');
  model.reference.atoms.forEach((atom, index) => {
    keys(atom, ['id', 'element', 'x', 'y', 'z'], 'Invalid PES force-field reference atom');
    const current = request.structure.atoms[index];
    assert(atom.id === current.id && atom.element === current.element && model.atomOrder[index] === current.id &&
      [atom.x, atom.y, atom.z].every(Number.isFinite), 'PES force-field reference atom order changed');
  });
  if (model.parameterIdentity !== undefined) {
    assert(plain(model.parameterIdentity), 'Invalid PES force-field parameter identity');
    validateData(model.parameterIdentity, 'Invalid PES force-field parameter identity', { request: true });
  }
}

function frameId(value) { return string(value, 1024) && /^[A-Za-z0-9_.:-]+$/.test(value); }

function validateFrame(frame, request, conformerTerminal = false) {
  assert(plain(frame) && frameId(frame.id) && frameId(frame.seriesId) && frameId(frame.phase)
    && frame.id.startsWith(`${request.runIdentity.runId}:${frame.seriesId}:`)
    && integer(frame.step) && FRAME_STATUSES.has(frame.status), 'Invalid PES frame identity/status');
  const atoms = request.structure.atoms;
  assert(Array.isArray(frame.positions) && frame.positions.length === atoms.length
    && frame.positions.every(row => finiteVector(row, 3)), 'Invalid PES frame geometry');
  assert(frame.energyHartree === undefined || frame.energyHartree === null || Number.isFinite(frame.energyHartree), 'Invalid PES frame energy');
  assert(frame.converged === undefined || typeof frame.converged === 'boolean', 'Invalid PES convergence status');
  assert(frame.cv === undefined || Array.isArray(frame.cv) && frame.cv.every(Number.isFinite), 'Invalid PES frame coordinates');
  if (validateCellOptFrame(frame, request) || conformerTerminal) return frame;
  const frozen = new Set(request.constraints.frozenAtomIds);
  for (const [index, atom] of atoms.entries()) {
    if (frozen.has(atom.id)) assert(['x', 'y', 'z'].every((axis, i) => atom[axis] === frame.positions[index][i]), 'PES frame moved a frozen atom');
  }
  return frame;
}

function validatePathRecord(record, request) {
  assert(plain(record) && frameId(record.id) && frameId(record.seriesId) && frameId(record.phase)
    && record.id === `${request.runIdentity.runId}:${record.seriesId}:${record.phase}:${record.step}`
    && integer(record.step) && ['initial', 'first-energy', 'interval', 'final'].includes(record.kind)
    && Array.isArray(record.frames) && record.frames.length > 0, 'Invalid PES path record');
  const ids = new Set();
  for (const item of record.frames) {
    assert(plain(item) && !Object.hasOwn(item, 'positions') && frameId(item.id) && !ids.has(item.id)
      && item.id.startsWith(`${record.id}:`) && item.seriesId === record.seriesId && item.phase === record.phase
      && item.step === record.step && FRAME_STATUSES.has(item.status) && integer(item.bead, 1)
      && (item.energyHartree === null || Number.isFinite(item.energyHartree)), 'Invalid PES path frame index');
    ids.add(item.id);
  }
  assert(record.pathId === undefined || frameId(record.pathId), 'Invalid PES logical path identity');
  assert(record.reactantFrameId === undefined || record.frames.some(item => item.id === record.reactantFrameId
    && item.bead === 1), 'Invalid PES reactant frame identity');
  assert(record.connections === undefined || Array.isArray(record.connections)
    && record.connections.every(edge => Array.isArray(edge) && edge.length === 2 && edge.every(id => ids.has(id))
      && record.frames.find(item => item.id === edge[1]).bead === record.frames.find(item => item.id === edge[0]).bead + 1),
  'Invalid PES path connections');
  return record;
}

function validateScanPoint(point) {
  assert(plain(point) && integer(point.pointIndex) && Array.isArray(point.indices)
    && point.indices.length >= 1 && point.indices.length <= 2 && point.indices.every(value => integer(value))
    && finiteVector(point.targets, point.indices.length)
    && ['converged', 'unconverged', 'stopped', 'failed', 'missing'].includes(point.status)
    && (point.energyHartree === null || Number.isFinite(point.energyHartree))
    && (point.actual === undefined || finiteVector(point.actual, point.indices.length))
    && (point.frameId === undefined || frameId(point.frameId)), 'Invalid PES scan point');
  return point;
}

function hessianSize(space, fullSize) {
  if (space === undefined) return fullSize;
  keys(space, ['kind', 'activeDofs'], 'Invalid PES Hessian space');
  if (space.kind === 'cartesian-full') {
    assert(space.activeDofs === undefined, 'A full PES Hessian has no active index list');
    return fullSize;
  }
  const active = space.activeDofs;
  assert(space.kind === 'cartesian-active' && Array.isArray(active)
    && active.every((index, i) => integer(index) && index < fullSize && (i === 0 || index > active[i - 1])),
  'Invalid active PES Hessian indices');
  return active.length;
}

function validateHessian(result, request, frames, files) {
  const atomIds = request.structure.atoms.map(atom => atom.id);
  const hessian = result.hessian;
  assert(plain(hessian) && isDeepStrictEqual(hessian.atomIds, atomIds) && frames.has(hessian.frameId)
    && isDeepStrictEqual(hessian.geometryAngstrom, frames.get(hessian.frameId).positions), 'Invalid PES Hessian source');
  const size = hessianSize(hessian.space, atomIds.length * 3);
  if (hessian.space?.kind === 'cartesian-active') {
    const frozen = new Set(request.constraints.frozenAtomIds);
    const active = atomIds.flatMap((id, index) => frozen.has(id) ? [] : [3 * index, 3 * index + 1, 3 * index + 2]);
    assert(isDeepStrictEqual(hessian.space.activeDofs, active)
      && isDeepStrictEqual(hessian.frozenAtomIds, atomIds.filter(id => frozen.has(id))),
    'PES active Hessian differs from the submitted frozen atoms');
  }
  if (files?.hessianMatrix) {
    assert(hessian.matrixHartreePerBohr2 === undefined && isDeepStrictEqual(files.hessianMatrix.shape, [size, size]),
      'Invalid PES Hessian binary shape');
  } else {
    assert(Array.isArray(hessian.matrixHartreePerBohr2) && hessian.matrixHartreePerBohr2.length === size
      && hessian.matrixHartreePerBohr2.every(row => finiteVector(row, size)), 'Invalid PES Hessian matrix');
  }
  if (files?.modeDisplacements) assert(isDeepStrictEqual(files.modeDisplacements.shape,
    [hessian.vibrationalDegreesOfFreedom, atomIds.length, 3]), 'Invalid PES vibration binary shape');
  assert(Array.isArray(result.frequencies) && result.frequencies.length === hessian.vibrationalDegreesOfFreedom
    && result.frequencies.every((mode, i) => plain(mode) && mode.mode === i + 1 && Number.isFinite(mode.wavenumberCm1)
      && mode.imaginary === (mode.wavenumberCm1 < 0)
      && (files?.modeDisplacements ? mode.displacements === undefined
        : Array.isArray(mode.displacements) && mode.displacements.length === atomIds.length
          && mode.displacements.every(row => finiteVector(row, 3)))), 'Invalid PES vibration modes');
}

function validateResult(result, request, alreadyAcceptedFrames, files) {
  assert(plain(result) && RESULT_STATUSES.has(result.status) && plain(result.provenance) && Array.isArray(result.frames), 'Invalid PES result');
  const frames = new Map();
  // The trusted conformer batch receives native terminal coordinates as evidence.
  // Ordinary PES frames and all of its trial/evaluation rules use exact freezes.
  const conformerTerminal = request.operation === 'opt' && request.parameters?.batchFinalOnly === true
    && ['completed', 'not-converged'].includes(result.status);
  for (const frame of result.frames) {
    if (alreadyAcceptedFrames?.get(frame.id) !== frame) validateFrame(frame, request, conformerTerminal);
    assert(!frames.has(frame.id), 'Duplicate PES result frame');
    frames.set(frame.id, frame);
  }
  if (result.pathRecords !== undefined) {
    assert(Array.isArray(result.pathRecords), 'Invalid PES path records');
    distinctIds(result.pathRecords, 'Duplicate PES path record');
    result.pathRecords.forEach(record => validatePathRecord(record, request));
    assert(result.lastPathRecordId == null || result.pathRecords.some(record => record.id === result.lastPathRecordId),
      'Invalid PES final path record');
  }
  if (result.scanPoints !== undefined) {
    assert(Array.isArray(result.scanPoints), 'Invalid PES scan points');
    const seen = new Set();
    for (const point of result.scanPoints) {
      validateScanPoint(point);
      assert(!seen.has(point.pointIndex), 'Duplicate PES scan point');
      seen.add(point.pointIndex);
    }
  }
  if (result.series !== undefined) {
    assert(Array.isArray(result.series) && result.series.every(item => plain(item) && frameId(item.id)), 'Invalid PES series');
    distinctIds(result.series, 'Duplicate PES result series');
    for (const item of result.series) {
      if (item.frameIds !== undefined) assert(Array.isArray(item.frameIds)
        && item.frameIds.every(id => frames.get(id)?.seriesId === item.id), 'PES result series has an invalid frame reference');
    }
  }
  if (files || (request.operation === 'hessian' && result.status === 'completed') || result.hessian !== undefined || result.frequencies !== undefined) {
    validateHessian(result, request, frames, files);
  }
  if (result.ociVibrations !== undefined) {
    const final = result.pathRecords?.find(record => record.id === result.lastPathRecordId);
    const entries = result.ociVibrations;
    assert(request.operation === 'path' && request.algorithm === 'ci-neb' && final?.phase === 'ci-neb-v2-final'
      && Array.isArray(entries) && entries.length > 0 && entries.length <= 3, 'Invalid OCI vibration collection');
    const seen = new Set();
    for (const [index, entry] of entries.entries()) {
      const item = frames.get(entry?.frameId);
      assert(plain(entry) && item?.offPathRefined === true && integer(entry.bead, 1)
        && final.frames.some(frame => frame.id === item.id && frame.bead === entry.bead && frame.offPathRefined === true)
        && !seen.has(item.id) && typeof entry.algorithm === 'string' && plain(entry.provenance),
        'Invalid OCI vibration source');
      seen.add(item.id);
      if (index === 0) {
        assert(result.hessian?.frameId === item.id && entry.hessian === undefined && entry.frequencies === undefined,
          'Invalid primary OCI vibration reference');
      } else {
        assert(entry.hessian?.frameId === item.id, 'Invalid OCI Hessian reference');
        validateHessian(entry, request, frames);
      }
    }
  }
  return result;
}

function validateNumericFiles(value) {
  keys(value, ['hessianMatrix', 'modeDisplacements'], 'Invalid PES terminal numeric files');
  const known = { hessianMatrix: ['hessian-matrix.f64', 2], modeDisplacements: ['vibration-displacements.f64', 3] };
  assert(Object.keys(value).length > 0, 'Empty PES terminal numeric files');
  for (const [kind, file] of Object.entries(value)) {
    const [name, rank] = known[kind];
    keys(file, ['name', 'shape', 'bytes', 'sha256'], 'Invalid PES terminal numeric file fields');
    assert(file.name === name && integer(file.bytes) && /^[a-f0-9]{64}$/.test(file.sha256)
      && Array.isArray(file.shape) && file.shape.length === rank && file.shape.every(dimension => integer(dimension))
      && file.shape.reduce((count, dimension) => count * dimension, 8) === file.bytes, 'Invalid PES terminal numeric file');
  }
}

function validateEvent(value, request, nextSeq, alreadyAcceptedFrames) {
  assert(plain(value) && value.schema === SCHEMA && isDeepStrictEqual(value.runIdentity, request.runIdentity)
    && integer(value.seq) && value.seq === nextSeq, 'PES worker identity/sequence changed');
  const base = ['schema', 'runIdentity', 'seq', 'event'];
  validateData(value, 'Invalid PES worker data');
  if (value.event === 'progress') {
    keys(value, [...base, 'stage', 'completed', 'total', 'elapsedSeconds'], 'Invalid PES progress fields');
    assert(frameId(value.stage) && (value.completed === undefined || integer(value.completed))
      && (value.total === undefined || integer(value.total, 1) && integer(value.completed) && value.completed <= value.total)
      && (value.elapsedSeconds === undefined || Number.isFinite(value.elapsedSeconds) && value.elapsedSeconds >= 0), 'Invalid PES progress');
  } else if (value.event === 'evaluation-started') {
    keys(value, [...base, 'physicalEvaluationStartedAtMs', 'backend', 'clockSource'], 'Invalid PES evaluation start fields');
    assert(Number.isFinite(value.physicalEvaluationStartedAtMs) && value.physicalEvaluationStartedAtMs > 0
      && frameId(value.backend) && value.clockSource === 'native-boundary', 'Invalid PES evaluation start');
  } else if (value.event === 'net-batch') {
    keys(value, [...base, 'size', 'batchSequence', 'memoryLimited'], 'Invalid NET batch observation fields');
    const limit = request.parameters?.netGpuBatchLimit;
    assert(NET_METHODS.includes(request.method) && (request.parameters?.device ?? 'gpu') === 'gpu'
      && integer(value.size, 1) && value.size <= (Number.isInteger(limit) ? limit : 32)
      && (value.batchSequence === undefined || integer(value.batchSequence, 1))
      && (value.memoryLimited === undefined || value.memoryLimited === true), 'Invalid NET GPU batch observation');
  } else if (value.event === 'optimization-timing') {
    keys(value, [...base, 'timing'], 'Invalid PES optimization timing fields');
    assert(request.operation === 'opt' && request.parameters?.batchFinalOnly !== true, 'Unexpected PES optimization timing');
    validateOptimizationTiming(value.timing);
  } else if (value.event === 'relay-reset') {
    keys(value, [...base, 'keepThroughFrameId'], 'Invalid PES relay reset fields');
    assert(request.parameters?.adaptiveRelay === true
      && (value.keepThroughFrameId === null || frameId(value.keepThroughFrameId)), 'Unexpected PES relay reset');
  } else if (value.event === 'frame' || value.event === 'terminal-frame') {
    keys(value, [...base, 'frame'], 'Invalid PES frame envelope');
    validateFrame(value.frame, request);
  } else if (value.event === 'path-record') {
    keys(value, [...base, 'record', 'artifact'], 'Invalid PES path record envelope');
    validatePathRecord(value.record, request);
    const artifact = value.artifact;
    assert(plain(artifact) && /^[a-f0-9]{64}\.json$/.test(artifact.name)
      && /^[a-f0-9]{64}$/.test(artifact.sha256) && integer(artifact.bytes, 1), 'Invalid PES path asset');
    keys(artifact, ['name', 'sha256', 'bytes'], 'Invalid PES path asset fields');
  } else if (value.event === 'scan-point') {
    keys(value, [...base, 'point'], 'Invalid PES scan point envelope');
    validateScanPoint(value.point);
  } else {
    keys(value, [...base, 'status', 'result', 'error', 'resultFrameIds', 'resultNumericFiles'], 'Invalid PES worker terminal fields');
    assert(value.event === 'terminal' && ['completed', 'stopped', 'failed'].includes(value.status), 'Invalid PES worker terminal');
    if (value.resultFrameIds !== undefined) {
      const { resultFrameIds, result, ...terminal } = value;
      assert(alreadyAcceptedFrames && Array.isArray(resultFrameIds) && resultFrameIds.every(frameId)
        && new Set(resultFrameIds).size === resultFrameIds.length
        && plain(result) && Array.isArray(result.frames), 'Invalid PES terminal ordered frame references');
      const listed = new Set(resultFrameIds), newFrames = new Map();
      for (const frame of result.frames) {
        assert(plain(frame) && listed.has(frame.id) && !newFrames.has(frame.id)
          && !alreadyAcceptedFrames.has(frame.id), 'PES terminal changed or repeated an accepted frame');
        newFrames.set(frame.id, frame);
      }
      assert([...alreadyAcceptedFrames.keys()].every(id => listed.has(id)), 'PES terminal omitted a live frame');
      const frames = resultFrameIds.map(id => {
        const frame = alreadyAcceptedFrames.get(id) ?? newFrames.get(id);
        assert(frame, 'Unknown PES terminal frame reference');
        return frame;
      });
      value = { ...terminal, result: { ...result, frames } };
    }
    if (value.result !== undefined) {
      if (value.resultNumericFiles !== undefined) validateNumericFiles(value.resultNumericFiles);
      validateResult(value.result, request, alreadyAcceptedFrames, value.resultNumericFiles);
      const incomplete = ['partial', 'not-converged'].includes(value.result.status);
      assert(value.result.status === value.status || incomplete && value.status !== 'stopped', 'PES worker terminal/result status mismatch');
      assert(value.status === 'failed' || value.result.error == null, 'PES worker cannot complete or stop with a result failure');
    }
    if (value.error !== undefined) {
      keys(value.error, ['message', 'detail', 'code'], 'Invalid PES worker error');
      assert(value.status === 'failed' && string(value.error.message, 8192)
        && (value.error.detail === undefined || typeof value.error.detail === 'string'
          && value.error.detail.length <= 65536 && !value.error.detail.includes('\0'))
        && (value.error.code === undefined || isScientificErrorCode(value.error.code)),
        'Invalid PES worker failure');
    }
    assert((value.status !== 'completed' && value.resultNumericFiles === undefined) || value.result !== undefined, 'Missing completed PES result');
  }
  return value;
}

function validateOptimizationTiming(timing) {
  const duration = value => Number.isFinite(value) && value >= 0;
  assert(plain(timing), 'Invalid PES optimization timing');
  if (timing.phase === 'worker-context-ready') {
    keys(timing, ['phase', 'contextMs'], 'Invalid PES worker context timing fields');
    assert(duration(timing.contextMs), 'Invalid PES worker context timing');
    return;
  }
  const base = ['phase', 'evaluation'];
  assert(timing.evaluation === 1 || timing.evaluation === 2, 'Invalid PES NET timing evaluation');
  switch (timing.phase) {
    case 'net-dispatched':
      keys(timing, base, 'Invalid PES NET dispatch timing fields');
      break;
    case 'net-lane-entered':
      keys(timing, [...base, 'brokerQueueMs', 'sessionQueueMs', 'weightCached'], 'Invalid PES NET queue timing fields');
      assert(duration(timing.brokerQueueMs) && duration(timing.sessionQueueMs)
        && (timing.weightCached === undefined || typeof timing.weightCached === 'boolean'), 'Invalid PES NET queue timing');
      break;
    case 'net-physical-started':
      keys(timing, [...base, 'physicalEvaluationStartedAtMs', 'brokerSetupMs', 'modelCached', 'modelLookupMs', 'weightCached'], 'Invalid PES NET start timing fields');
      assert(Number.isFinite(timing.physicalEvaluationStartedAtMs) && timing.physicalEvaluationStartedAtMs > 0
        && (timing.weightCached === undefined || typeof timing.weightCached === 'boolean')
        && duration(timing.brokerSetupMs) && (timing.modelCached === undefined && timing.modelLookupMs === undefined
          || typeof timing.modelCached === 'boolean' && duration(timing.modelLookupMs)), 'Invalid PES NET start timing');
      break;
    case 'net-returned':
      keys(timing, [...base, 'roundTripMs', 'brokerMs', 'physicalMs', 'ok'], 'Invalid PES NET return timing fields');
      assert(duration(timing.roundTripMs) && duration(timing.brokerMs) && typeof timing.ok === 'boolean'
        && (timing.physicalMs === undefined || duration(timing.physicalMs)), 'Invalid PES NET return timing');
      break;
    default:
      assert(false, 'Unknown PES worker optimization timing phase');
  }
}

module.exports = { SCHEMA, NET_METHODS, PERIODIC_ONLY, validateStart, validateNetSolvation, validateIdentity, validateEvent, validateFrame, validatePathRecord, validateData, requiresResidentLibrary, usesFixedCellTblite, isScientificErrorCode };
