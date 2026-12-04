import type { Structure } from '../../core/types';
import { listProjectCubeFields, readProjectCubeField } from '../../projects/cube-field-registry';
import {
  listProjectCubeMaterials, readProjectCubeMaterial, renameProjectCubeMaterial,
  setProjectCubeMaterialSaveMode, type ProjectCubeMaterialEntry,
} from '../../projects/cube-material-registry';
import { addPostprocessCubeField, listPostprocessCubeFields } from '../../projects/postprocess-cube-fields';
import {
  gridInteractionFunctionNumbers, gridRecipeAttachmentId, type GridGenerationParameters, type GridGenerationSource, type GridRecipeAttachment,
} from '../../results/grid-processing/generation-contracts';
import { gridGenerationCatalogue, gridGenerationFunctions, gridGenerationGroups } from '../../results/grid-processing/grid-generation-catalogue';
import { gridMapCoordinates, gridMapRanges, gridSampleValue, type GridSampleResult } from '../../results/grid-processing/sampling';
import { MESH_FINISH_LIMITS, MESH_FINISH_PRESETS, normalizeMeshFinish } from '../../results/mesh-appearance';
import { surfaceAppearanceChoices } from '../../results/surface-appearance-presets';
import { ANALYSIS_COLORBAR_FONTS, ANALYSIS_COLORBAR_LIMITS } from '../results/analysis-colorbar-layout';
import type { GridAnalysisPayload } from '../grid-processing/grid-analysis-result';
import { readGridGenerationAttempt, readGridGenerationCardRun, runGridGenerationCard, stopGridGenerationCard } from '../grid-processing/grid-generation-card';
import { gridGenerationFile } from '../grid-processing/grid-generation-files';
import { gridAttachmentLocalName, gridAttachmentWorkingPath } from '../grid-processing/grid-generation-material';
import { gridFileIdentityMatches, gridWavefunctionIdentityMatches, loadGridGenerationDraft } from '../grid-processing/grid-generation-draft';
import type { GridRigidTransform } from '../grid-processing/grid-rigid-settings';
import {
  applyGridWorkbenchRigidTransform, fitGridWorkbenchRigid, getGridWorkbenchCardRun, GridResultUnavailableError, readGridWorkbenchResult, registerGridWorkbenchPlacement,
  runGridWorkbenchCard, stopGridWorkbenchCard, type GridWorkbenchResult,
} from '../grid-processing/grid-workbench-actions';
import { captureGridDeletion, deleteGridWorkbenchAfterSettlement, GridDeletionConflictError } from '../grid-processing/grid-workbench-card-lifecycle';
import { addGridProjectMaterialCandidate, type GridProjectMaterialCandidate } from '../grid-processing/grid-workbench-material-actions';
import {
  assertGridProject, createGridWorkbenchCard, getGridWorkbenchState, GridCardRetiredError, gridColorScales, gridMappedAppearanceFamilies, gridProjectGeneration, gridWorkbenchCard,
  gridWorkbenchKinds, isRetiredGridKind, selectGridWorkbenchCard, selectGridWorkbenchMaterial, setGridLinePlaneSource,
  setGridWorkbenchCardOverlay, setGridWorkbenchMaterialVisible, updateGridWorkbenchCard,
  type GridCardKind, type GridWorkbenchCard, type GridWorkbenchCardPatch, type GridWorkbenchState,
} from '../grid-processing/grid-workbench-state';
import { readGridViewportMcpResult } from './grid-viewport-mcp-results';
import { objectSchema, presentationFields, presentationMode, toolError, type McCall, type McpPresentationMode, type McTool } from './types';

export interface GridToolScope {
  projectRef?: string;
  tabRef?: string;
  tabRevision?: number;
  active?: boolean;
}

export interface GridToolPresentation {
  open(mode: Exclude<McpPresentationMode, 'background'>, call?: McCall): unknown | Promise<unknown>;
  generationSource(kind: GridGenerationSource['kind'], call?: McCall): Promise<GridGenerationSource | {
    source:Extract<GridGenerationSource,{kind:'structure'}>; sourceStructure:Structure;
  }>;
  scope?(): GridToolScope;
  materialSources?(call?: McCall): readonly GridProjectMaterialCandidate[] | Promise<readonly GridProjectMaterialCandidate[]>;
  plotIdentity?(target: { cardId: string; resultId: string; fieldId: string; sourceRevision: string }): { plotId: string } | undefined;
  quantitativePlots?(target: { cardId: string; resultId: string }): readonly { plotId: string; kind: string }[];
}

const ref = { type: 'string', minLength: 1 };
const text = { type: 'string' };
const number = { type: 'number' };
const nonnegative = { ...number, minimum: 0 };
const positive = { ...number, exclusiveMinimum: 0 };
const ratio = { ...number, minimum: 0, maximum: 1 };
const boolean = { type: 'boolean' };
const index = { type: 'integer', minimum: 0 };
const unit = { enum: ['angstrom', 'bohr'] };
const color = { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' };
const tuple = (items: object, size: number) => ({ type: 'array', minItems: size, maxItems: size, items });
const nullable = (schema: object) => ({ anyOf: [schema, { type: 'null' }] });
const bounded = ([minimum, maximum]: readonly [number, number]) => ({ ...number, minimum, maximum });
const vector = tuple(number, 3);
const pair = tuple(number, 2);
const planeRange = { ...pair, description: 'Lower and upper limits along the plane axis in plane.coordinateUnit (default Å).' };
const page = { cursor: index, limit: { type: 'integer', minimum: 1 } };
const atomOrdinal = { type: 'integer', minimum: 1 };
const atomOrdinals = { type: 'array', items: atomOrdinal, uniqueItems: true, description: 'One-based atom positions in the named source.' };
const atoms = { ...atomOrdinals, minItems: 3 };
const axis = { enum: [0, 1, 2] };
const projectField = { ...ref, description: 'Stable field id from grid_fields. A CUBn alias also works for field metadata reads.' };
const cardRef = { ...ref, description: 'Card id returned by grid_card.' };
const expectedRevision = { ...index, description: 'Use the card revision you previously read to guard against concurrent parameter edits.' };
const scopeFields = {
  projectRef: { ...ref, description: 'Project owner returned by grid_context or a prior grid tool.' },
  tabRef: { ...ref, description: 'Dedicated Grid Processing tab identity returned by grid_context.' },
  projectGeneration: { ...index, description: 'Optional exact live project generation from the last receipt. Re-read after the project is reopened.' },
};
const legacyConfirm = { const: true, description: 'Legacy argument accepted so the retired recycle operation can report its replacement.' };
const deletionFields = {
  confirm: { const: true, description: 'Explicitly confirm this permanent action after reviewing its preview.' },
  confirmationRef: { ...ref, description: 'Exact reference returned by the matching permanent deletion or clear preview.' },
};
const materialRef = { ...ref, description: 'Material id from grid_materials. A CUBn alias identifies the corresponding field.' };
const attachmentFileName = { ...ref, pattern: '^\\s*[A-Za-z0-9][A-Za-z0-9_.+()-]*\\s*$',
  description: 'Managed native basename. For atomwfn use an element name such as H.wfn.' };
const attachmentRef = { oneOf: [materialRef, objectSchema({ materialId: materialRef, fileName: attachmentFileName, folder: { const: 'atomwfn' } }, ['materialId'])] };
const attachmentIds = { type: 'array', items: attachmentRef, description: 'Ordered project material references for an isolated recipe. Use grid_materials attachment-names for the native working names. An atomwfn attachment uses the native element .wfn name.' };
const recipeAttachments = { type: 'object', additionalProperties: attachmentIds,
  description: 'Ordered attachment material ids per custom catalogueId. The shared native runner resolves the material originals.' };
const positiveInteger = { type: 'integer', minimum: 1 };
const xtbGeneration = objectSchema({
  method: { enum: ['gfn2', 'gxtb'] }, charge: { type: 'integer' }, multiplicity: positiveInteger, threads: positiveInteger,
  solvation: objectSchema({ model: { const: 'alpb' }, solvent: ref }, ['model', 'solvent']),
  maxSccIterations: positiveInteger,
}, ['method', 'charge', 'multiplicity', 'threads']);

const nativeFunctionInput = objectSchema({
  orbital: ref, lengthBohr: positive, edrExpansion: vector, referenceBohr: vector, sourceMode: { enum: [1, 2] },
  probeAtomicNumber: { type: 'integer', minimum: 1 }, userFunction: { type: 'integer', minimum: -2147483648, maximum: 2147483647 },
});
const nativeRecipe = (recipe: string, options: Record<string, unknown>, required = Object.keys(options)) =>
  objectSchema({ route: { const: 'native' }, recipe: { const: recipe }, options: objectSchema(options, required) }, ['route', 'recipe', 'options']);
const generationParameters = objectSchema({
  functions: { type: 'array', minItems: 1, items: { oneOf: [
    objectSchema({ route: { const: 'main5' }, function: { enum: gridGenerationFunctions.map(row => row.number) }, options: nativeFunctionInput }, ['route', 'function']),
    objectSchema({ route: { const: 'interaction' }, function: { enum: gridInteractionFunctionNumbers },
      options: objectSchema({ fragments: { type: 'array', minItems: 2, items: { type: 'array', minItems: 1, items: atomOrdinal, uniqueItems: true } } },
        ['fragments']) }, ['route', 'function']),
    objectSchema({ route: { const: 'orbitals' }, options: objectSchema({ orbitals: ref, output: { enum: ['separate', 'combined'] } }, ['orbitals']) }, ['route', 'options']),
    nativeRecipe('dual-function', { firstFunction: positiveInteger, secondFunction: positiveInteger, firstOrbital: positiveInteger,
      secondOrbital: positiveInteger }, ['firstFunction', 'secondFunction']),
    nativeRecipe('surface-grid', { isovalue: positive, spacingBohr: positive, mapping: { enum: ['none', 'esp', 'alie'] } }),
    nativeRecipe('ow-fukui', { deltaHartree: positive }),
    nativeRecipe('vdw-components', { probeAtomicNumber: positiveInteger }),
    nativeRecipe('free-volume', { originAngstrom: vector, lengthsAngstrom: tuple(positive, 3), spacingAngstrom: positive,
      radiusScale: positive, smooth: boolean, closeBoundary: boolean }, ['originAngstrom', 'lengthsAngstrom', 'spacingAngstrom']),
    objectSchema({ route: { const: 'custom' }, label: ref, beforeGrid: { type: 'array', items: text },
      afterGrid: { type: 'array', items: text }, outputs: { type: 'array', minItems: 1, items: ref }, useGrid: boolean, valueUnit: text,
      catalogueId: ref, workFiles: { type: 'array', items: ref },
      fullGrid: { ...boolean, description: 'Explicitly declare that the custom function has a known value at every exported node.' } },
      ['route', 'label', 'beforeGrid', 'afterGrid', 'outputs', 'useGrid']),
  ] } },
  grid: { oneOf: [
    objectSchema({ mode: { enum: ['low', 'medium', 'high'] } }, ['mode']),
    objectSchema({ mode: { const: 'dimensions' }, dimensions: tuple({ type: 'integer', minimum: 1 }, 3) }, ['mode', 'dimensions']),
    objectSchema({ mode: { const: 'spacing' }, spacingBohr: positive }, ['mode', 'spacingBohr']),
    objectSchema({ mode: { const: 'box' }, originBohr: vector, spacingBohr: tuple(positive, 3),
      dimensions: tuple(positiveInteger, 3) }, ['mode', 'originBohr', 'spacingBohr', 'dimensions']),
    objectSchema({ mode: { const: 'periodic-cell' }, spacingBohr: positive, originBohr: vector }, ['mode', 'spacingBohr']),
    objectSchema({ mode: { const: 'reference' }, fieldId: projectField }, ['mode', 'fieldId']),
  ] },
}, ['functions', 'grid']);

const cumulative = nullable(objectSchema({
  direction: { oneOf: [
    objectSchema({ kind: { enum: ['cell', 'axis'] }, axis, flip: boolean }, ['kind', 'axis']),
    objectSchema({ kind: { const: 'atoms' }, atomIndices: { ...atomOrdinals, maxItems: 2 }, flip: boolean }, ['kind', 'atomIndices']),
    objectSchema({ kind: { enum: ['line-fit', 'plane-fit'] }, atomIndices: atomOrdinals, flip: boolean }, ['kind', 'atomIndices']),
    objectSchema({ kind: { const: 'principal' }, axis, atomIndices: atomOrdinals, flip: boolean }, ['kind', 'axis']),
    objectSchema({ kind: { const: 'vector' }, vector, flip: boolean }, ['kind', 'vector']),
    objectSchema({ kind: { const: 'plane' }, planeId: ref, flip: boolean }, ['kind']),
  ] },
  coordinateUnit: unit,
  from: number,
  to: number,
  step: positive,
  reference: number,
}, ['direction']));

const patchSchema = objectSchema({
  fieldId: nullable(projectField),
  mappingId: nullable(projectField),
  open: boolean,
  formula: { ...text, description: 'Expression using the project aliases CUB1, CUB2, etc.' },
  resolution: { enum: ['fine', 'coarse'] },
  referenceGridId: nullable(projectField),
  resultName: text,
  planeId: nullable(ref),
  lineId: nullable(ref),
  plane: objectSchema({ center: vector, normal: vector, offset: number, width: positive, height: positive, pitch: positive,
    coordinateUnit: unit, uAxis: vector, xRange: planeRange, yRange: planeRange }, ['center', 'normal', 'offset', 'width', 'height', 'pitch']),
  line: { ...tuple(vector, 2), description: 'Cartesian endpoints in Å.' },
  pitch: { ...positive, description: 'Line sample spacing in Å.' },
  lineRange: { ...pair, description: 'Start and end positions in Å along the current line direction.' },
  lineCoordinateUnit: { ...unit, description: 'Coordinate unit used in the line plot and exported samples.' },
  lineFraction: { ...ratio, description: 'Position of the synchronized line marker, from the first endpoint (0) to the last (1).' },
  thickness: { ...pair, description: 'Lower and upper displacements in Å along the plane normal.' },
  axis: { ...axis, description: 'Zero-based source lattice axis for the plane average or integral.' },
  fraction: ratio,
  measure: { enum: ['mean', 'integral'] },
  coordinate: { enum: ['distance', 'fraction'] },
  averageUnit: { ...unit, description: 'Length unit for cell layer distances and area integrals.' },
  snapMode: {
    enum: ['off', 'atom', 'bond', 'both'],
    description: 'Use atom or off for drag snapping on a line, slice or projection card. Legacy line modes bond and both are applied as atom.',
  },
  snapTargets: {
    enum: ['atom', 'bond', 'both'],
    description: 'Legacy preference accepted for compatibility. Use snapMode to control line snapping.',
  },
  outside: { enum: ['valid', 'zero'] },
  cumulative,
  rigid: objectSchema({
    pose: objectSchema({
      rotation: { ...tuple(vector, 3), description: 'Absolute 3 × 3 rotation matrix in row order, orthogonal with determinant +1.' },
      translationAngstrom: { ...vector, description: 'Absolute Cartesian translation of the pose in Å.' },
    }, ['rotation', 'translationAngstrom']),
    sourceIndices: atomOrdinals,
    targetIndices: atomOrdinals,
  }, ['pose']),
  isovalue: nonnegative,
  mode: { enum: ['positive', 'negative', 'both'] },
  color,
  negativeColor: color,
  appearancePreset: { enum: [...surfaceAppearanceChoices(['density', ...gridMappedAppearanceFamilies]).map(preset => preset.id), 'custom'],
    description: 'Native surface appearance preset. Preset selection does not change the field or isovalue.' },
  finish: { oneOf: [
    objectSchema({ preset: { enum: MESH_FINISH_PRESETS.map(preset => preset.id) } }, ['preset']),
    objectSchema({ preset: { const: 'custom' }, specular: bounded(MESH_FINISH_LIMITS.specular),
      exponent: bounded(MESH_FINISH_LIMITS.exponent), ambient: bounded(MESH_FINISH_LIMITS.ambient),
      diffuse: bounded(MESH_FINISH_LIMITS.diffuse), outline: ratio, outlineWidth: ratio, facingOpacity: { const: true },
    }, ['preset', 'specular', 'exponent']),
  ] },
  opacity: ratio,
  mappingColors: nullable({ ...tuple(color, 3), description: 'Low, middle and high colors for a mapped isosurface.' }),
  colorbarLayout: nullable(objectSchema({
    x: ratio, y: ratio, length: { ...number, minimum:ANALYSIS_COLORBAR_LIMITS.length.min, maximum:ANALYSIS_COLORBAR_LIMITS.length.max },
    orientation: { enum: ['horizontal', 'vertical'] },
    thickness: { ...number, minimum:ANALYSIS_COLORBAR_LIMITS.thickness.min, maximum:ANALYSIS_COLORBAR_LIMITS.thickness.max },
    fontFamily: { enum: Object.keys(ANALYSIS_COLORBAR_FONTS) },
    fontSize: { ...number, minimum:ANALYSIS_COLORBAR_LIMITS.fontSize.min, maximum:ANALYSIS_COLORBAR_LIMITS.fontSize.max },
    ink: color, numberFormat: objectSchema({ mode: { enum: ['decimal', 'significant'] }, digits: { ...index, maximum: 8 } }, ['mode', 'digits']),
  }, ['x', 'y', 'length'])),
  mappingRange: nullable({ ...pair, description: 'Fixed mapped-isosurface value range.' }),
  reverse: { ...boolean, description: 'Reverse the mapped-isosurface color scale.' },
  zeroCentered: { ...boolean, description: 'Place zero at the center of the mapped-isosurface color scale.' },
  colorScale: { enum: gridColorScales, description: 'Use auto or a named linear palette for a slice or projection.' },
  wrapped: boolean,
  periodicity: nullable(objectSchema({ vectors: tuple(vector, 3), coordinateUnit: unit, periodic: tuple(boolean, 3), evidence: ref },
    ['vectors', 'coordinateUnit', 'evidence'])),
  sameFrame: { ...boolean, description: 'Explicitly confirm the sources already share Cartesian coordinates.' },
});

const form = (action: string, fields: Record<string, unknown> = {}, required = Object.keys(fields)) =>
  objectSchema({ action: { const: action }, ...scopeFields, ...fields }, ['action', ...required]);

const legacyRecycleAction = {
  const: 'recycle', description: 'Retired. This action does not mutate anything. Use delete-preview and delete for permanent deletion.',
};
const legacyRestoreAction = { const: 'restore', description: 'Retired. Previously saved entries can still be read.' };

function gridScope(presentation: GridToolPresentation, args: Record<string, unknown>, call?: McCall) {
  call?.signal.throwIfAborted();
  const generation = gridProjectGeneration();
  const native = presentation.scope?.();
  const identity = { ...(native?.projectRef ? { projectRef: native.projectRef } : {}),
    ...(native?.tabRef ? { tabRef: native.tabRef } : {}), projectGeneration: generation };
  if (args.projectRef !== undefined && args.projectRef !== identity.projectRef ||
      args.projectGeneration !== undefined && args.projectGeneration !== generation) {
    throw toolError('grid_project_changed', '格点操作所属项目已变化。', identity);
  }
  if (args.tabRef !== undefined && args.tabRef !== identity.tabRef) {
    throw toolError('grid_tab_changed', '格点标签身份已变化。', identity);
  }
  const check = () => {
    call?.signal.throwIfAborted();
    if (generation !== gridProjectGeneration()) throw toolError('grid_project_changed', '格点操作所属项目已变化。', identity);
  };
  const checkOwner = () => {
    check();
    const live = presentation.scope?.();
    if (live?.projectRef !== identity.projectRef) throw toolError('grid_project_changed', '格点操作所属项目已变化。', identity);
    if (live?.tabRef !== identity.tabRef) throw toolError('grid_tab_changed', '格点标签身份已变化。', identity);
  };
  return { generation, identity, active: native?.active, tabRevision: native?.tabRevision, check, checkOwner,
    receipt<T extends object>(value: T) { check(); return { ...value, ...identity }; },
  };
}

async function gridDeletion(
  target: Parameters<typeof captureGridDeletion>[0],
  preview: boolean,
  args: Record<string, unknown>,
  scope: ReturnType<typeof gridScope>,
  call?: McCall,
) {
  if (!preview && (args.confirm !== true || typeof args.confirmationRef !== 'string')) {
    throw toolError('confirmation_required', '请先查看并确认永久操作的范围。');
  }
  try {
    const impact = await captureGridDeletion(target);
    scope.checkOwner();
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(
      JSON.stringify([scope.identity, call?.session, impact]),
    )));
    const confirmationRef = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
    scope.checkOwner();
    if (preview) return scope.receipt({ status: 'preview', permanent: true, confirmationRef, impact });
    if (args.confirmationRef !== confirmationRef) throw new GridDeletionConflictError();
    return scope.receipt({ status: 'deleted', ...await deleteGridWorkbenchAfterSettlement(impact) });
  } catch (error) {
    if (error instanceof GridDeletionConflictError) throw toolError('grid_deletion_changed', error.message, scope.identity);
    throw error;
  }
}

function retiredRecycle() {
  return toolError('grid_recycle_retired', '回收和恢复入口已退役。已有记录仍可读取。永久删除请先查看 delete-preview。');
}

function writableGridCard(card: GridWorkbenchCard) {
  if (isRetiredGridKind(card.kind)) throw toolError('grid_card_retired', '这张旧分析卡仅供读取或导出。', { cardId: card.id });
  return card;
}

function gridFieldsSchema() {
  const properties = { fieldId: projectField, candidateId: ref, ...page };
  return {
    ...objectSchema({ action: { enum: ['list', 'read', 'postprocess', 'add'] }, ...scopeFields, ...properties }, ['action']),
    oneOf: [form('list', page, []), form('read', { fieldId: projectField }),
      form('postprocess', page, []), form('add', { candidateId: ref })],
  };
}

function gridCardSchema() {
  const kind = { enum: gridWorkbenchKinds };
  const identity = { cardId: cardRef, expectedRevision };
  const registration = { movingId: projectField, targetId: projectField, movingAtoms: atoms, targetAtoms: atoms };
  const rigidFit = {
    sourceIndices: { ...atoms, description: 'At least three noncollinear atoms from the moving CUBE, numbered from 1 in their source file. Sorted ascending before pairing.' },
    targetIndices: { ...atoms, description: 'Same number of atoms from the reference CUBE, numbered from 1 in its source file. Sorted independently before pairing.' },
  };
  const rigidTransform = { oneOf: [
    objectSchema({ kind: { const: 'translate' }, deltaAngstrom: { ...vector, description: 'Cartesian displacement in Å, applied to the preview pose.' } }, ['kind', 'deltaAngstrom']),
    objectSchema({ kind: { const: 'matrix' }, matrix: { ...tuple(vector, 3), description: 'Incremental 3 × 3 rotation in row order, orthogonal with determinant +1.' } }, ['kind', 'matrix']),
    objectSchema({ kind: { const: 'axis-angle' }, axis: { ...vector, description: 'Nonzero Cartesian rotation axis.' },
      degrees: { ...number, description: 'Right-hand rotation angle in degrees.' } }, ['kind', 'axis', 'degrees']),
  ], description: 'Incremental change to the preview pose. Rotation uses the displayed structure’s geometric center, or the grid box center for a CUBE without atoms.' };
  const linePlane = {
    planeId: nullable({ ...ref, description: 'Plane definition id from a slice or projection card. Omit or use null to detach.' }),
    followPlane: { ...boolean, description: 'Follow edits to the specified plane. The default takes its current geometry once.' },
  };
  const executionId = { ...ref, description: 'Exact live execution id returned by grid_card read.' };
  const generation = { source: { enum: ['card-file', 'wavefunction', 'structure'],
    description: 'Use materialId for an exact project material. A saved card file or matching wavefunction can be reused by default.' },
    parameters: generationParameters, materialId: materialRef, attachmentIds, recipeAttachments, xtb: xtbGeneration, resultName: text, retry: boolean };
  return {
    ...objectSchema({ action: { enum: ['list', 'read', 'create', 'update', 'line-plane', 'select', 'set-overlay', 'register', 'rigid-fit', 'rigid-transform', 'run', 'generate', 'stop',
      'delete-preview', 'delete', 'recycle', 'restore'] },
      ...scopeFields, ...identity, ...presentationFields, kind, patch: patchSchema, ...registration, ...rigidFit, transform: rigidTransform, ...linePlane, ...generation,
      executionId, includeRecycled: boolean, visible: boolean, ...deletionFields }, ['action']),
    oneOf: [form('list', { includeRecycled: boolean }, []), form('read', { ...identity, includeRecycled: boolean }, ['cardId']),
      form('create', { kind, patch: patchSchema }, ['kind']),
      form('update', { ...identity, patch: patchSchema }, ['cardId', 'patch']),
      form('line-plane', { ...identity, ...linePlane }, ['cardId']),
      form('select', { cardId: cardRef, ...presentationFields }, ['cardId']),
      form('set-overlay', { cardId: cardRef, visible: boolean }),
      form('register', { cardId: cardRef, ...registration }),
      form('rigid-fit', { ...identity, ...rigidFit }, ['cardId', 'sourceIndices', 'targetIndices']),
      form('rigid-transform', { ...identity, transform: rigidTransform }, ['cardId', 'transform']),
      form('generate', { ...identity, ...generation }, ['cardId']),
      form('stop', { cardId: cardRef, executionId }),
      form('delete-preview', { cardId: cardRef }),
      form('delete', { cardId: cardRef, ...deletionFields }),
      objectSchema({ action: legacyRecycleAction, ...scopeFields, ...identity, executionId, confirm: legacyConfirm }, ['action', 'cardId', 'confirm']),
      objectSchema({ action: legacyRestoreAction, ...scopeFields, cardId: cardRef }, ['action', 'cardId']),
      form('run', identity, ['cardId'])],
  };
}

function readPatch(value: unknown): GridWorkbenchCardPatch {
  if (value === undefined) return {};
  const patch = Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .map(([key, entry]) => [key, key === 'cumulative' ? entry : entry ?? undefined])) as GridWorkbenchCardPatch;
  if (patch.finish) patch.finish = normalizeMeshFinish(patch.finish);
  return patch;
}

function offsetOf(total: number, args: Record<string, unknown>) {
  const cursor = Math.min((args.cursor as number | undefined) ?? 0, total);
  const stop = cursor + Math.min((args.limit as number | undefined) ?? 100, total - cursor);
  return { cursor, stop, nextCursor: stop < total ? stop : null, total };
}

function pageOf<T>(rows: readonly T[], args: Record<string, unknown>) {
  const { cursor, stop, nextCursor, total } = offsetOf(rows.length, args);
  return { items: rows.slice(cursor, stop), nextCursor, total };
}

const materialKind = { enum: ['structure', 'wavefunction', 'cube', 'file'] };
const materialSourceRef = { ...ref, description: 'Exact sourceRef returned by grid_materials sources.' };
const materialSourceRevision = { ...ref, description: 'Optional source revision observed in the candidate receipt.' };
const materialForms = [
  form('list', { ...page, kind: materialKind, includeRecycled: boolean }, []),
  form('read', { materialId: materialRef }),
  form('sources', page, []),
  form('attachment-names', { attachmentIds }),
  form('add', { sourceRef: materialSourceRef, sourceRevision: materialSourceRevision }, ['sourceRef']),
  form('select', { materialId: materialRef, ...presentationFields }, ['materialId']),
  form('set-visible', { materialId: materialRef, visible: boolean }),
  form('rename', { materialId: materialRef, name: ref }),
  form('set-save-mode', { materialId: materialRef, saved: boolean }),
  form('delete-preview', { materialId: materialRef }),
  form('delete', { materialId: materialRef, ...deletionFields }),
  objectSchema({ action: legacyRecycleAction, ...scopeFields, materialId: materialRef, confirm: legacyConfirm }, ['action', 'materialId', 'confirm']),
  objectSchema({ action: legacyRestoreAction, ...scopeFields, materialId: materialRef }, ['action', 'materialId']),
];
const materialSchema = {
  ...objectSchema({ action: { enum: materialForms.map(form => (form.properties.action as { const: string }).const) },
    ...scopeFields, ...page, ...presentationFields, materialId: materialRef, kind: materialKind, includeRecycled: boolean,
    sourceRef: materialSourceRef, sourceRevision: materialSourceRevision, attachmentIds, visible: boolean, name: ref, saved: boolean, ...deletionFields }, ['action']),
  oneOf: materialForms,
};

const materialSourceKey = (owner: 'project' | 'postprocess', id: string) => JSON.stringify([owner, id]);

async function projectMaterialCandidates(presentation: GridToolPresentation, call?: McCall) {
  const [project, fields] = await Promise.all([presentation.materialSources?.(call) ?? [], listPostprocessCubeFields()]);
  return [
    ...project.map(candidate => ({
      source: { sourceRef: materialSourceKey('project', candidate.id), label: candidate.label, kind: candidate.kind,
        sourceDocumentId: candidate.sourceDocumentId, sourceRevision: candidate.sourceRevision, sourceId: candidate.sourceId,
        resultId: candidate.resultId, stageId: candidate.stageId, jobIndex: candidate.jobIndex, frameIndex: candidate.frameIndex, format: candidate.format,
        program: candidate.program, programVersion: candidate.programVersion, role: candidate.role },
      add: () => addGridProjectMaterialCandidate(candidate, call?.signal),
    })),
    ...fields.map(candidate => ({
      source: { sourceRef: materialSourceKey('postprocess', candidate.id), label: candidate.name, kind: 'cube',
        sourceDocumentId: candidate.context.documentId, sourceRevision: candidate.source.revision, sourceId: candidate.source.id,
        jobIndex: candidate.context.jobIndex, frameIndex: candidate.context.sourceFrameIndex, program: candidate.source.producer },
      async add() {
        const field = await addPostprocessCubeField(candidate.id);
        return readProjectCubeMaterial(field.id);
      },
    })),
  ];
}

function materialView(material: ProjectCubeMaterialEntry, state: GridWorkbenchState) {
  return { material, selected: state.selectedMaterialId === material.id, visible: state.visibleMaterialIds.includes(material.id) };
}

function gridMaterialTool(presentation: GridToolPresentation): McTool {
  return {
    name: 'grid_materials',
    description: 'List and read Grid Processing materials. Use sources and add for a project tab, es_import for external paths, and set-visible for display. Use delete-preview, then delete with explicit confirmation, to permanently remove a material.',
    inputSchema: materialSchema,
    async call(args, call) {
      const scope = gridScope(presentation, args, call);
      const { generation } = scope;
      if (args.action === 'recycle' || args.action === 'restore') throw retiredRecycle();
      if (args.action === 'attachment-names') {
        const items = await Promise.all((args.attachmentIds as GridRecipeAttachment[]).map(async (item, i) => {
          const id = gridRecipeAttachmentId(item);
          const material = await readProjectCubeMaterial(id);
          scope.check();
          if (!material?.original) throw toolError('grid_material_original_unavailable', '该材料没有可作附件的原件。', { materialId: id, ...scope.identity });
          return { materialId: material.id, name: gridAttachmentLocalName(material.source.name, i, item),
            workingPath: gridAttachmentWorkingPath(material.source.name, i, item), sourceRevision: material.original.sha256 };
        }));
        return scope.receipt({ items });
      }
      if (args.action === 'list') {
        const materials = await listProjectCubeMaterials({ includeRecycled: args.includeRecycled === true, kind: args.kind as ProjectCubeMaterialEntry['kind'] | undefined });
        const state = await getGridWorkbenchState(generation);
        return scope.receipt({ ...pageOf(materials, args), selectedMaterialId: state.selectedMaterialId, visibleMaterialIds: state.visibleMaterialIds });
      }
      if (args.action === 'sources' || args.action === 'add') {
        const candidates = await projectMaterialCandidates(presentation, call);
        scope.check();
        if (args.action === 'sources') return scope.receipt(pageOf(candidates.map(row => row.source), args));
        const candidate = candidates.find(row => row.source.sourceRef === args.sourceRef);
        if (!candidate || args.sourceRevision !== undefined && candidate.source.sourceRevision !== args.sourceRevision) {
          throw toolError('grid_material_source_changed', '该项目材料来源已变化，请重新列出可用来源。', {
            sourceRef: args.sourceRef, ...scope.identity,
          });
        }
        const material = await candidate.add();
        scope.check();
        if (!material) throw toolError('grid_material_unavailable', '已加入的材料当前无法读取。', scope.identity);
        return scope.receipt({ material, source: candidate.source });
      }
      const materialId = args.materialId as string;
      const material = await readProjectCubeMaterial(materialId);
      scope.check();
      if (!material) throw toolError('grid_material_unavailable', '当前项目中找不到指定的材料。', { materialId, ...scope.identity });
      if (material.recycledAt !== undefined && ['select', 'set-visible'].includes(String(args.action))) {
        throw toolError('grid_material_recycled', '这项旧回收记录可以读取或经确认删除。', { materialId: material.id, ...scope.identity });
      }
      switch (args.action) {
        case 'read':
          return scope.receipt(materialView(material, await getGridWorkbenchState(generation)));
        case 'select': {
          const mode = presentationMode(args);
          await selectGridWorkbenchMaterial(material.id, mode !== 'background');
          scope.check();
          const view = mode === 'background' ? undefined : await presentation.open(mode, call);
          scope.check();
          const shown = mode === 'background' ? scope : gridScope(presentation, {}, call);
          return shown.receipt({ ...materialView(material, await getGridWorkbenchState(generation)), ...(view === undefined ? {} : { presentation: view }) });
        }
        case 'set-visible':
          await setGridWorkbenchMaterialVisible(material.id, args.visible === true);
          return scope.receipt(materialView(material, await getGridWorkbenchState(generation)));
        case 'rename':
          await renameProjectCubeMaterial(material.id, args.name as string);
          break;
        case 'set-save-mode':
          await setProjectCubeMaterialSaveMode(material.id, args.saved === true);
          break;
        case 'delete-preview':
        case 'delete':
          return gridDeletion({ kind: 'material', id: material.id }, args.action === 'delete-preview', args, scope, call);
        default:
          throw toolError('invalid_arguments', '请选择支持的材料操作。');
      }
      scope.check();
      const current = await readProjectCubeMaterial(material.id);
      if (!current) throw toolError('grid_material_unavailable', '当前项目中无法读取该材料。', { materialId, ...scope.identity });
      return scope.receipt(materialView(current, await getGridWorkbenchState(generation)));
    },
  };
}

function cardDetails(state: GridWorkbenchState, card: GridWorkbenchCard) {
  const binding = card.kind === 'generate' ? gridGenerationFile(card.id) : undefined;
  const generationRun = card.kind === 'generate' ? readGridGenerationCardRun(card.id) : null;
  return {
    card, editorExpanded: state.selectedId === card.id && card.open,
    selected: state.selectedId === card.id, overlayVisible: state.visibleCardIds?.includes(card.id) ?? false,
    ...(isRetiredGridKind(card.kind) ? { readOnly: true } : {}),
    plane: state.planes.find(plane => plane.id === card.planeId),
    line: state.lines.find(line => line.id === card.lineId),
    run: generationRun ? { ...generationRun, state: generationRun.status, cardId: card.id } : getGridWorkbenchCardRun(card.id),
    ...(card.kind === 'generate' ? { generationRun } : {}),
    ...(binding ? { generationSource: { kind: 'card-file', name: binding.name, context: binding.source.context } } : {}),
  };
}

function sampleReceipt(data: GridSampleResult, args: Record<string, unknown>) {
  const { fieldId, fieldLabel, sourceId, sourceRevision, coordinateUnit, valueUnit, kind, mode } = data;
  const total = data.kind === 'curve' ? data.points.length : data.values.length;
  const ranges = data.kind === 'map' ? gridMapRanges(data) : undefined;
  const metadata = { fieldId, fieldLabel, sourceId, sourceRevision, coordinateUnit, valueUnit, kind, mode, total, exteriorValue: 0,
    ...(data.kind === 'curve' ? { xLabel: data.xLabel, axisUnit: data.axisUnit } : {
      shape: [data.nx, data.ny], width: data.width, height: data.height, xRange: ranges?.x, yRange: ranges?.y, ordering: 'u-fastest',
    }),
  };
  if (args.samples !== true) return metadata;
  if (data.kind === 'curve') {
    const page = pageOf(data.points, args);
    return { ...metadata, ...page, items: page.items.map(point => ({
      ...point, value: gridSampleValue(point.value, point.coverage, point.outside),
    })) };
  }
  const { cursor, stop, nextCursor } = offsetOf(total, args);
  const items = [];
  for (let index = cursor; index < stop; index++) {
    const [u, v] = gridMapCoordinates(data, index);
    const coverage = data.coverage[index], outside = data.outside[index];
    items.push({ index, u, v, value: gridSampleValue(data.values[index], coverage, outside), coverage, outside });
  }
  return { ...metadata, items, nextCursor };
}

function fieldReceipt(data: Extract<GridWorkbenchResult, { kind: 'field' }>) {
  const { summaryUnavailable, ...available } = data;
  return { ...available, ...(summaryUnavailable === true ? { summaryUnavailable: true } : {}) };
}

const quantitativeParts = ['histogram', 'samples', 'basins', 'slice-labels', 'points', 'paths', 'path-points'] as const;
type QuantitativePart = typeof quantitativeParts[number];
type QuantitativeTable = { part: QuantitativePart; total: number };

function analysisPart<T extends QuantitativePart>(args: Record<string, unknown>, supported: readonly T[]): T {
  if (args.part === undefined) return supported[0];
  const part = args.part as T;
  if (!supported.includes(part)) {
    throw toolError('grid_result_part_unavailable', '该结果不提供所请求的数据分区。', { available: supported });
  }
  return part;
}

function quantitativeResult(analysis: GridAnalysisPayload['analysis'], data: object, tables: QuantitativeTable[], page?: object) {
  return { kind: 'quantitative', analysis, data, tables, ...(page ? { page } : {}) };
}

function analysisRows<T>(part: QuantitativePart, rows: readonly T[], args: Record<string, unknown>) {
  return args.samples === true ? { part, ...pageOf(rows, args) } : undefined;
}

function regionReceipt(payload: Extract<GridAnalysisPayload, { analysis: 'region' }>, args: Record<string, unknown>) {
  const { settings, maskFieldId } = payload;
  const { histogram, ...summary } = payload.data;
  const data = { ...summary, settings, ...(maskFieldId ? { maskFieldId } : {}) };
  const part = analysisPart(args, histogram ? ['histogram'] : []);
  if (!histogram) return quantitativeResult('region', data, []);
  const { bins, ...histogramSummary } = histogram;
  return quantitativeResult('region', { ...data, histogram: histogramSummary },
    [{ part, total: bins.length }], analysisRows(part, bins, args));
}

function chargeReceipt(data: Extract<GridAnalysisPayload, { analysis: 'charge' }>['data'], args: Record<string, unknown>) {
  const { points, ...summary } = data;
  const part = analysisPart(args, ['samples']);
  return quantitativeResult('charge', summary, [{ part, total: points.length }], analysisRows(part, points, args));
}

function basinReceipt(data: Extract<GridAnalysisPayload, { analysis: 'basin' }>['data'], args: Record<string, unknown>) {
  const { rows, slice, ...summary } = data;
  const { labels, ...sliceGeometry } = slice;
  const part = analysisPart(args, ['basins', 'slice-labels'] as const);
  const tables: QuantitativeTable[] = [{ part: 'basins', total: rows.length }, { part: 'slice-labels', total: labels.length }];
  let selectedPage;
  if (part === 'basins') selectedPage = analysisRows(part, rows, args);
  else if (args.samples === true) {
    const { cursor, stop, nextCursor, total } = offsetOf(labels.length, args);
    selectedPage = { part, offset: cursor, items: Array.from(labels.subarray(cursor, stop)), nextCursor, total };
  }
  return quantitativeResult('basin', { ...summary, slice: sliceGeometry }, tables, selectedPage);
}

function topologyReceipt(data: Extract<GridAnalysisPayload, { analysis: 'topology' }>['data'], args: Record<string, unknown>) {
  const { points, paths, ...summary } = data;
  const part = analysisPart(args, ['points', 'paths', 'path-points'] as const);
  const tables: QuantitativeTable[] = [{ part: 'points', total: points.length }, { part: 'paths', total: paths.length }];
  if (part === 'path-points') {
    if (args.pathId === undefined) throw toolError('invalid_arguments', '读取键径样点时需要指定 pathId。');
    const path = paths.find(row => row.id === args.pathId);
    if (!path) throw toolError('grid_path_unavailable', '当前分析结果找不到所请求的键径。', { pathId: args.pathId });
    const { id, endpointIds, points: rows } = path;
    const page = analysisRows(part, rows, args);
    return quantitativeResult('topology', { ...summary, path: { id, endpointIds, pointCount: rows.length } },
      [...tables, { part, total: rows.length }], page && { ...page, pathId: id });
  }
  if (part === 'paths' && args.samples === true) {
    const { items, ...paging } = pageOf(paths, args);
    return quantitativeResult('topology', summary, tables, { part, ...paging, items: items.map(path => ({
      id: path.id, endpointIds: path.endpointIds, pointCount: path.points.length,
    })) });
  }
  return quantitativeResult('topology', summary, tables, part === 'points' ? analysisRows(part, points, args) : undefined);
}

function quantitativeReceipt(payload: GridAnalysisPayload, args: Record<string, unknown>) {
  switch (payload.analysis) {
    case 'region': return regionReceipt(payload, args);
    case 'charge': return chargeReceipt(payload.data, args);
    case 'basin': return basinReceipt(payload.data, args);
    case 'topology': return topologyReceipt(payload.data, args);
  }
}

function gridCardOperation(tool: McTool): McTool {
  return { ...tool, async call(args, call) {
    try {
      return await tool.call(args, call);
    } catch (error) {
      if (error instanceof GridCardRetiredError) {
        throw toolError('grid_card_retired', error.message, { cardId: args.cardId });
      }
      throw error;
    }
  } };
}

export function gridProcessingTools(presentation: GridToolPresentation): McTool[] {
  const catalogueFields = { ...page, group: { enum: Object.keys(gridGenerationGroups) }, query: text };
  return [
    {
      name: 'grid_context',
      description: 'Read or open the project’s Grid Processing tab, or list the native Multiwfn field catalogue. Use clear-preview and then explicitly confirm clear to permanently empty this project’s grid workbench.',
      inputSchema: { ...objectSchema({ action: { enum: ['read', 'open', 'catalogue', 'clear-preview', 'clear'] },
        ...scopeFields, ...presentationFields, ...catalogueFields, ...deletionFields }, ['action']),
        oneOf: [form('read'), form('open', presentationFields, []), form('catalogue', catalogueFields, []),
          form('clear-preview'), form('clear', deletionFields)] },
      async call(args, call) {
        const scope = gridScope(presentation, args, call);
        const window = call && { instanceId: call.session.instanceId, windowId: call.session.windowId };
        if (args.action === 'clear-preview' || args.action === 'clear') {
          return gridDeletion({ kind: 'clear' }, args.action === 'clear-preview', args, scope, call);
        }
        if (args.action === 'read') return scope.receipt({ active: scope.active, tabRevision: scope.tabRevision, window });
        if (args.action === 'catalogue') {
          const query = (args.query as string | undefined)?.trim().toLowerCase();
          const rows = gridGenerationCatalogue.filter(row => (!args.group || row.group === args.group)
            && (!query || [row.id, row.label, row.menu, ...row.outputs].some(value => value.toLowerCase().includes(query))));
          return scope.receipt({ ...pageOf(rows, args), groups: gridGenerationGroups });
        }
        const mode = presentationMode(args);
        if (mode === 'background') return scope.receipt({ status: 'background', active: scope.active, window });
        const view = await presentation.open(mode, call);
        scope.check();
        const shown = gridScope(presentation, {}, call);
        return shown.receipt({ active: shown.active, tabRevision: shown.tabRevision, window, presentation: view });
      },
    },
    {
      name: 'grid_fields',
      description: 'List or read CUBE scalar field metadata in the bound project. Use es_import mode=auto for .cub or .cube paths. The postprocess action finds already available analysis fields, and add puts a chosen candidate in the project CUB book.',
      inputSchema: gridFieldsSchema(),
      async call(args, call) {
        const scope = gridScope(presentation, args, call);
        if (args.action === 'read') {
          const field = await readProjectCubeField(args.fieldId as string);
          scope.check();
          if (!field) throw toolError('grid_field_unavailable', '当前项目中找不到指定的格点场。', { fieldId: args.fieldId });
          return scope.receipt({ field });
        }
        if (args.action === 'add') return scope.receipt({ field: await addPostprocessCubeField(args.candidateId as string) });
        const fields = args.action === 'postprocess' ? await listPostprocessCubeFields() : await listProjectCubeFields();
        return scope.receipt(pageOf(fields, args));
      },
    },
    gridMaterialTool(presentation),
    gridCardOperation({
      name: 'grid_card',
      description: 'Manage native Grid Processing cards and read their outputs through grid_result. On a CUBE geometric transformation card (kind rigid), rigid-transform previews translation or rotation. Rigid-fit pairs one-based atom numbers after independently sorting each source list. Run the card to publish a transformed CUBE. Use delete-preview, then delete with explicit confirmation, to permanently remove a card.',
      inputSchema: gridCardSchema(),
      async call(args, call) {
        const signal = call?.signal;
        const scope = gridScope(presentation, args, call);
        const { generation } = scope;
        const id = args.cardId as string;
        const revision = args.expectedRevision as number | undefined;
        const writable = async () => {
          const card = writableGridCard(gridWorkbenchCard(await getGridWorkbenchState(generation), id, revision));
          scope.check();
          return card;
        };
        switch (args.action) {
          case 'list': {
            const state = await getGridWorkbenchState(generation);
            return scope.receipt({ cards: state.cards, selectedId: state.selectedId, planes: state.planes, lines: state.lines,
              ...(args.includeRecycled === true ? { recycledCards: state.recycledCards } : {}),
              retiredCardIds: state.cards.filter(card => isRetiredGridKind(card.kind)).map(card => card.id) });
          }
          case 'read': {
            const state = await getGridWorkbenchState(generation);
            const recycled = args.includeRecycled === true ? state.recycledCards.find(item => item.card.id === id) : undefined;
            if (recycled && revision !== undefined && recycled.card.revision !== revision) {
              throw toolError('grid_card_changed', '格点卡的修订已变化。', { cardId: id, ...scope.identity });
            }
            const card = recycled?.card ?? gridWorkbenchCard(state, id, revision);
            const attempt = card.kind === 'generate' ? await readGridGenerationAttempt(card.id) : undefined;
            return scope.receipt({ ...cardDetails(state, card), ...(attempt ? { attempt } : {}),
              ...(recycled ? { readOnly: true, recycledAt: recycled.recycledAt } : {}) });
          }
          case 'create':
            return scope.receipt({ card: await createGridWorkbenchCard(args.kind as GridCardKind, readPatch(args.patch)) });
          case 'update':
            await writable();
            return scope.receipt({ card: await updateGridWorkbenchCard(id, readPatch(args.patch), revision) });
          case 'line-plane': {
            await writable();
            const planeId = (args.planeId as string | null | undefined) ?? undefined;
            if (args.followPlane === true && planeId === undefined) {
              throw toolError('invalid_arguments', '随来源平面更新需要指定来源平面。');
            }
            const card = await setGridLinePlaneSource(id, planeId, args.followPlane === true, revision);
            const state = await getGridWorkbenchState(generation);
            return scope.receipt(cardDetails(state, gridWorkbenchCard(state, id, card.revision)));
          }
          case 'select': {
            await selectGridWorkbenchCard(id, presentationMode(args) !== 'background');
            assertGridProject(generation);
            signal?.throwIfAborted();
            const mode = presentationMode(args);
            const nativeView = mode === 'background' ? undefined : await presentation.open(mode, call);
            scope.check();
            const state = await getGridWorkbenchState(generation);
            const shown = mode === 'background' ? scope : gridScope(presentation, {}, call);
            return shown.receipt({ ...cardDetails(state, gridWorkbenchCard(state, id)), ...(nativeView === undefined ? {} : { presentation: nativeView }) });
          }
          case 'set-overlay': {
            await writable();
            await setGridWorkbenchCardOverlay(id, args.visible === true);
            const state = await getGridWorkbenchState(generation);
            return scope.receipt({ cardId: id, overlayVisible: state.visibleCardIds?.includes(id) ?? false });
          }
          case 'register':
            await writable();
            return scope.receipt(await registerGridWorkbenchPlacement(id, args.movingId as string, args.targetId as string,
              args.movingAtoms as number[], args.targetAtoms as number[]));
          case 'rigid-fit': {
            const card = await writable();
            scope.check();
            return scope.receipt({ card: await fitGridWorkbenchRigid(card.id, args.sourceIndices as number[], args.targetIndices as number[], card.revision) });
          }
          case 'rigid-transform': {
            const card = await writable();
            return scope.receipt({ card: await applyGridWorkbenchRigidTransform(card.id, args.transform as GridRigidTransform, card.revision) });
          }
          case 'stop': {
            const card = await writable();
            scope.check();
            const executionId = args.executionId as string;
            const stopRequested = card.kind === 'generate' ? stopGridGenerationCard(card.id, executionId) : stopGridWorkbenchCard(card.id, executionId);
            const generationRun = readGridGenerationCardRun(card.id);
            return scope.receipt({ cardId: card.id, stopRequested, generationRun,
              run: generationRun ? { ...generationRun, state: generationRun.status, cardId: card.id } : getGridWorkbenchCardRun(card.id) });
          }
          case 'delete-preview':
          case 'delete':
            return gridDeletion({ kind: 'card', id }, args.action === 'delete-preview', args, scope, call);
          case 'recycle':
          case 'restore':
            throw retiredRecycle();
          case 'generate': {
            const requested = await writable();
            if (requested.kind !== 'generate') throw toolError('grid_generation_card_required', '请选择生成 CUB 卡片。');
            const desktop = window.sciyueDesktop;
            if (!desktop?.openGridGeneration) throw toolError('grid_generation_unavailable', '当前环境缺少 Multiwfn 格点生成入口。');
            const retry = args.retry === true;
            if (retry && ['source', 'materialId', 'attachmentIds', 'recipeAttachments', 'parameters', 'xtb', 'resultName'].some(key => args[key] !== undefined)) {
              throw toolError('invalid_arguments', '重试沿用原运行的材料和参数。使用新的生成操作可提交改过的设置。');
            }
            if (!retry && args.parameters === undefined) throw toolError('invalid_arguments', '新生成需要提供 parameters。');
            if (args.source !== undefined && args.materialId !== undefined) throw toolError('invalid_arguments', '请选择一个生成来源。');
            const savedSource = !retry && args.source === undefined && args.materialId === undefined ? (await loadGridGenerationDraft(id)).source : undefined;
            scope.check();
            const materialId = (args.materialId as string | undefined) ?? (savedSource?.kind === 'material' ? savedSource.materialId : undefined);
            if ((args.xtb !== undefined || retry) && !scope.identity.tabRef) {
              throw toolError('grid_tab_required', '请先打开同项目的格点处理标签。', {
                ...scope.identity, next: { tool: 'grid_context', arguments: { action: 'open', ...scope.identity } },
              });
            }
            let source: GridGenerationSource | undefined;
            let sourceStructure: Structure | undefined;
            if (!retry && !materialId) {
              const binding = gridGenerationFile(id);
              const requestedSource = args.source ?? (savedSource?.kind === 'file' ? 'card-file' : savedSource?.kind ?? (binding ? 'card-file' : 'wavefunction'));
              if (savedSource?.kind === 'structure' && (scope.active || presentation.scope?.().active)) {
                throw toolError('grid_generation_source_unavailable', '旧生成卡未记录结构身份。请明确传入材料库中的 materialId。', {
                  cardId: id, ...scope.identity, next: { tool: 'grid_materials', arguments: { action: 'list', kind: 'structure', ...scope.identity } },
                });
              }
              if (requestedSource === 'card-file' && (!binding || savedSource?.kind === 'file' && !gridFileIdentityMatches(binding.identity, savedSource.identity))) {
                throw toolError('grid_generation_source_unavailable', savedSource?.kind === 'file'
                  ? `请重新选择此卡的原始文件 ${savedSource.identity.name}，或明确指定当前来源。`
                  : '此生成卡没有已插入的来源文件。');
              }
              const selected = requestedSource === 'card-file' ? binding!.source
                : await presentation.generationSource(requestedSource as GridGenerationSource['kind'], call);
              if('sourceStructure' in selected){source=selected.source;sourceStructure=selected.sourceStructure;}
              else source=selected;
              if (savedSource?.kind === 'wavefunction' &&
                !gridWavefunctionIdentityMatches(savedSource, source.kind === 'wavefunction' ? source.sourceRevision : undefined, source.context)) {
                throw toolError('grid_generation_source_unavailable', `请打开此卡的原波函数 ${savedSource.name}，或明确指定当前来源。`);
              }
            }
            scope.check();
            const cleanupWarnings: string[] = [];
            const result = await runGridGenerationCard({ cardId: id, desktop, source, sourceStructure, signal, expectedRevision: requested.revision,
              parameters: args.parameters as GridGenerationParameters | undefined,
              materialId, attachmentIds: args.attachmentIds as GridRecipeAttachment[] | undefined,
              recipeAttachments: args.recipeAttachments as Record<string, GridRecipeAttachment[]> | undefined,
              xtb: args.xtb as Parameters<typeof runGridGenerationCard>[0]['xtb'],
              runtimeDocumentId: scope.identity.tabRef, runtimeRevision: scope.tabRevision,
              resultName: args.resultName as string | undefined, retry,
              onCleanupError: error => cleanupWarnings.push(error instanceof Error ? error.message : String(error)),
            });
            const status = cleanupWarnings.length && result.attempt.status === 'completed' ? 'partial' : result.attempt.status;
            return scope.receipt({ ...result, status, source: source?.context ?? {
              materialId: result.attempt.materialId, sourceRevision: result.attempt.materialRevision,
            }, ...(cleanupWarnings.length ? { cleanupWarnings } : {}),
              ...(result.attempt.outputs.length && result.card.result ? { next: { tool: 'grid_result', arguments: { ...scope.identity, cardId: id, resultId: result.card.result.id } } } : {}),
            });
          }
          case 'run': {
            const current = await writable();
            scope.check();
            let executionId: string | undefined;
            const desktop = typeof window === 'undefined' ? undefined : window.sciyueDesktop;
            const card = await runGridWorkbenchCard(id, signal, current.revision, undefined, id => { executionId = id; }, desktop);
            return scope.receipt({ card, executionId, ...(card.result ? { next: { tool: 'grid_result', arguments: { ...scope.identity, cardId: id, resultId: card.result.id } } } : {}) });
          }
          default:
            throw toolError('invalid_arguments', '请选择支持的格点卡片操作。');
        }
      },
    }),
    gridCardOperation({
      name: 'grid_result',
      description: 'Read a grid card’s existing result without recomputing. Returns field ids, isosurface settings, sampling metadata, or quantitative analysis and its available tables. Set samples=true to page rows and keep the same resultId when following nextCursor. For quantitative results choose part from tables. Read paths first, then supply pathId with part=path-points for one topology path. Follow next to any available native figure.',
      inputSchema: objectSchema({ ...scopeFields, cardId: cardRef, resultId: ref, samples: boolean,
        includeRecycled: boolean,
        part: { enum: quantitativeParts, description: 'Optional table for a quantitative result.' },
        pathId: { ...index, description: 'Exact topology path id from the paths table, used only with path-points.' }, ...page }, ['cardId']),
      async call(args, call) {
        if (args.pathId !== undefined && args.part !== 'path-points') {
          throw toolError('invalid_arguments', 'pathId 仅用于读取键径样点。');
        }
        const scope = gridScope(presentation, args, call);
        const { generation } = scope;
        const readCard = (state: GridWorkbenchState, cardId: string) => {
          const old = args.includeRecycled === true ? state.recycledCards.find(item => item.card.id === cardId) : undefined;
          return old?.card ?? gridWorkbenchCard(state, cardId);
        };
        const state = await getGridWorkbenchState(generation);
        const card = readCard(state, args.cardId as string);
        if (args.resultId !== undefined && args.resultId !== card.result?.id) {
          throw toolError('grid_result_changed', '卡片的结果已变化，请读取当前结果身份。', {
            cardId: card.id, resultId: card.result?.id ?? null,
          });
        }
        let data: GridWorkbenchResult | undefined;
        let unavailable: GridResultUnavailableError | undefined;
        try {
          data = await readGridWorkbenchResult(card);
        } catch (error) {
          if (!(error instanceof GridResultUnavailableError)) throw error;
          unavailable = error;
        }
        scope.check();
        const current = readCard(await getGridWorkbenchState(generation), card.id);
        if (current.result?.id !== card.result?.id) {
          throw toolError('grid_result_changed', '读取期间卡片结果已变化，请读取当前结果身份。', {
            cardId: card.id, resultId: current.result?.id ?? null,
          });
        }
        const readOnly = isRetiredGridKind(card.kind) || !state.cards.some(row => row.id === card.id);
        const identity = { cardId: card.id, revision: current.revision, ...(readOnly ? { readOnly: true } : {}) };
        if (unavailable) return scope.receipt({ ...identity, resultId: unavailable.resultId, resultRevision: current.result?.cardRevision,
          status: 'unavailable', result: null, message: unavailable.message });
        if (!data || !current.result) return scope.receipt({ ...identity, status: 'unavailable', result: null });
        const { id: resultId, cardRevision: resultRevision, display } = current.result;
        if (args.part !== undefined && data.kind !== 'quantitative') {
          throw toolError('grid_result_part_unavailable', '此结果没有定量分析分区。', { cardId: card.id, resultId });
        }
        const plot = data.kind === 'sample' ? presentation.plotIdentity?.({
          cardId: card.id, resultId, fieldId: data.data.fieldId, sourceRevision: data.data.sourceRevision,
        }) : undefined;
        const plots = data.kind === 'quantitative' ? presentation.quantitativePlots?.({ cardId: card.id, resultId }) : undefined;
        const quantitativePlots = plots?.map(item => ({ ...item, next: { tool: 'plot_read', arguments: { plotId: item.plotId } } }));
        const view = data.kind === 'view' && display ? { ...data, display } : undefined;
        const viewport = view && scope.identity.tabRef && scope.active !== false ? readGridViewportMcpResult({
          generation, tabRef: scope.identity.tabRef, cardId: current.id, cardRevision: resultRevision,
          resultId, display: view.display,
        }) : undefined;
        return scope.receipt({ ...identity, status: resultRevision === current.revision ? 'ready' : 'stale',
          resultId, resultRevision,
          result: data.kind === 'sample' ? { kind: 'sample', data: sampleReceipt(data.data, args) }
            : data.kind === 'field' ? fieldReceipt(data)
              : data.kind === 'quantitative' ? quantitativeReceipt(data.payload, args) : view ?? data,
          ...(viewport ? { viewport } : {}),
          ...(quantitativePlots?.length ? { plots: quantitativePlots } : {}),
          ...(quantitativePlots?.length === 1 ? { plotId: quantitativePlots[0].plotId, next: quantitativePlots[0].next } : {}),
          ...(plot ? { ...plot, next: { tool: 'plot_read', arguments: plot } } : {}) });
      },
    }),
  ];
}
