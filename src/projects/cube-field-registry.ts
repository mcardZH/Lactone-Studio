import { deepJsonEqual } from '../core/deep-equal';
import type { SurfaceProvenance, SurfaceScalarField } from '../results/surface-contracts';
import { validateCubeSamplingField } from '../results/grid-processing/grid-geometry';
import { cubeMolecularFormula } from '../results/grid-processing/cube-presentation';
import type { Structure } from '../core/types';
import { VibronicSha256 } from '../core/gaussian-vibronic/sha256-stream';
import {
  evictArchivedAnalysisSnapshot, getAnalysisProjectEntryRevision, getAnalysisProjectGeneration, hasRetainedAnalysisProjectSnapshot,
  loadAnalysisProjectSnapshot, loadImmutableAnalysisProjectSnapshot, subscribeAnalysisProjectEntry,
  openAnalysisOriginalCube, readAnalysisProjectSnapshot, retainImmutableAnalysisBuffer,
  updateRetainedAnalysisProjectSnapshots, type AnalysisProjectSaveProjection,
} from './analysis-state';

export interface ProjectCubeFieldEntry extends Pick<SurfaceScalarField, 'source' | 'context' | 'function' | 'functionLabel' | 'grid' | 'valueUnit'> {
  readonly id: string;
  readonly index: number;
  readonly alias: string;
  readonly name: string;
  readonly validDomainKind: SurfaceScalarField['validDomain']['kind'];
  readonly datasetOrdinal?: number;
  readonly provenance?: SurfaceProvenance;
  readonly formula?: string | null;
  readonly displayBonds?: ProjectCubeDisplayBonds;
}

export type ProjectCubeDisplayBonds = Pick<Structure,'bonds'|'bondSource'|'cell'>;

export interface ProjectCubeFieldRegistration {
  name?: string;
  datasetOrdinal?: number;
  provenance?: SurfaceProvenance;
  defaultName?: {sourceId:string;structureName:string;symbol:string};
  displayBonds?: ProjectCubeDisplayBonds;
}

export interface ProjectCubeFieldLease {
  readonly entry: ProjectCubeFieldEntry;
  readonly field: SurfaceScalarField;
  release(): void;
}

interface CubeFieldRow {
  entry: ProjectCubeFieldEntry;
  identity: string;
  inBook: boolean;
  recycledAt?: number;
  saved?: boolean;
  deleted?: true;
}

interface CubeBook {
  schema: 1;
  saved: boolean;
  nextIndex: number;
  rows: CubeFieldRow[];
  references: { ownerId: string; ids: readonly string[] }[];
  defaultNameCounters?: Record<string,number>;
}

const prefix = 'cube-book:';
const indexKey = prefix + 'index';
const payloadKey = (id: string) => prefix + 'field:' + id;
const originalKey = (revision: string) => prefix + 'original:' + revision;
const emptyBook: CubeBook = { schema: 1, saved: true, nextIndex: 1, rows: [], references: [] };
let leases = { generation: -1, counts: new Map<string, number>() };
const maskIdentities = new WeakMap<Uint8Array, string>();
const verifiedFieldPayloads = new WeakMap<SurfaceScalarField, string>();

export const getProjectCubeBookRevision = () => getAnalysisProjectEntryRevision(indexKey);
export const subscribeProjectCubeBook = (listener: () => void) => subscribeAnalysisProjectEntry(indexKey, listener);

function assertProject(generation: number) {
  if (generation !== getAnalysisProjectGeneration()) throw new Error('CUB 所属项目已切换。');
}

function readBook(): CubeBook {
  const book = readAnalysisProjectSnapshot<CubeBook>(indexKey);
  if (!book) return emptyBook;
  if (book.schema !== 1 || typeof book.saved !== 'boolean' || !Number.isSafeInteger(book.nextIndex) || book.nextIndex < 1
    || !Array.isArray(book.rows) || !Array.isArray(book.references)) throw new Error('项目 CUB 卡片册索引无效。');
  return book;
}

async function loadBook(): Promise<number> {
  const generation = getAnalysisProjectGeneration();
  if (hasRetainedAnalysisProjectSnapshot(indexKey)) await loadAnalysisProjectSnapshot<CubeBook>(indexKey);
  assertProject(generation);
  return generation;
}

function rowFor(book: CubeBook, id: string) {
  return book.rows.find(({ entry }) => entry.id === id || entry.alias === id);
}

function aliasName(value: string): string {
  const name = value.trim();
  if (!name) throw new Error('请输入 CUB 显示名。');
  return name;
}

function copyMetadata<T>(value: T): T { return structuredClone(value); }

/** Immutable source buffers can be shared by the viewport, the book and a save. */
export function retainProjectCubeBuffers(field: SurfaceScalarField): void {
  retainImmutableAnalysisBuffer(field.values);
  if (field.validDomain.kind === 'node-mask') retainImmutableAnalysisBuffer(field.validDomain.mask);
}

function fieldIdentity(field: SurfaceScalarField, ordinal: number | undefined, legacy = false) {
  const { context, source, validDomain } = field;
  const entity = [context.sourceId, context.sourceRevision, context.jobIndex, context.sourceFrameIndex,
    context.generation, context.documentId, context.documentRevision];
  const dataset = [ordinal, source.datasetId];
  const sourceIdentity = source.kind === 'external-cube' ? legacy ? source.revision : [source.revision,source.name]
    : [source.revision, source.id, field.id];
  const definition = source.kind === 'external-cube' ? null : [field.function, field.valueUnit];
  let domain: unknown;
  if (validDomain.kind === 'node-mask') {
    let digest = maskIdentities.get(validDomain.mask);
    if (!digest) {
      const hash = new VibronicSha256();
      hash.update(validDomain.mask);
      digest = hash.digest();
      maskIdentities.set(validDomain.mask, digest);
    }
    domain = [digest, validDomain.restrictedTo];
  }
  return JSON.stringify([source.kind, sourceIdentity, dataset, entity, definition,
    field.grid, validDomain.kind, domain]);
}

function matchesFieldIdentity(row: CubeFieldRow, sourceName: string, identity: string, legacyIdentity?: string) {
  return row.identity === identity || row.entry.source.name === sourceName && row.identity === legacyIdentity;
}

function shareOriginalSamples(book: CubeBook, field: SurfaceScalarField, ordinal: number | undefined): SurfaceScalarField {
  if (field.source.kind !== 'external-cube' || !/^[a-f0-9]{64}$/.test(field.source.revision)) return field;
  for (const {entry} of book.rows) {
    if (entry.source.kind !== 'external-cube' || entry.source.revision !== field.source.revision
      || entry.datasetOrdinal !== ordinal || entry.source.datasetId !== field.source.datasetId
      || entry.grid.coordinateUnit !== field.grid.coordinateUnit) continue;
    const active = readAnalysisProjectSnapshot<SurfaceScalarField>(payloadKey(entry.id));
    if (active?.values.length === field.values.length && (active.values === field.values
      || active.values.every((value,index) => Object.is(value,field.values[index])))) return {...field,values:active.values};
  }
  return field;
}

function publishBook(book: CubeBook, updates: readonly [string, unknown][] = [], removals: readonly string[] = []) {
  updateRetainedAnalysisProjectSnapshots(new Map([[indexKey, book], ...updates]), removals);
}

function activeLeases(generation: number) {
  assertProject(generation);
  if (leases.generation !== generation) leases = { generation, counts: new Map() };
  return leases;
}

function referencedIds(book: CubeBook) {
  return new Set(book.references.flatMap(({ ids }) => ids));
}

function releaseUnownedRows(book: CubeBook, generation: number) {
  const wanted = referencedIds(book), active = activeLeases(generation).counts;
  const removed = book.rows.filter(({ entry, inBook, recycledAt }) => !inBook && recycledAt === undefined && !wanted.has(entry.id) && !active.has(entry.id));
  const removedIds = new Set(removed.map(({ entry }) => entry.id));
  const rows = book.rows.filter(({ entry }) => !removedIds.has(entry.id));
  const liveRevisions = new Set(rows.map(({ entry }) => entry.source.revision));
  const obsolete = removed.flatMap(({ entry }) => [
    payloadKey(entry.id), ...(liveRevisions.has(entry.source.revision) ? [] : [originalKey(entry.source.revision)]),
  ]);
  return { book: { ...book, rows }, obsolete };
}

export interface ProjectCubeFieldMaterialRow {
  field: ProjectCubeFieldEntry;
  recycledAt?: number;
  saved: boolean;
  deleted?: true;
}
const materialRow = (book: CubeBook, row: CubeFieldRow): ProjectCubeFieldMaterialRow => ({
  field: copyMetadata(row.entry), recycledAt:row.recycledAt, saved:book.saved && row.saved !== false,
  ...(row.deleted ? {deleted:true} : {}),
});
export async function listProjectCubeFieldMaterialRows(includeRecycled = false): Promise<ProjectCubeFieldMaterialRow[]> {
  const generation = await loadBook();
  assertProject(generation);
  const book = readBook();
  return book.rows.filter(row => row.inBook || includeRecycled && row.recycledAt !== undefined).map(row => materialRow(book,row));
}
export async function readProjectCubeFieldMaterialRow(id: string): Promise<ProjectCubeFieldMaterialRow | undefined> {
  const generation = await loadBook();
  assertProject(generation);
  const book = readBook(), row = rowFor(book,id);
  return row && materialRow(book,row);
}

export async function listProjectCubeFields(): Promise<readonly ProjectCubeFieldEntry[]> {
  const generation = await loadBook();
  assertProject(generation);
  return readBook().rows.filter(row => row.inBook).map(({ entry }) => copyMetadata(entry));
}

export async function listProjectCubeFieldEntries(ids: readonly string[]): Promise<readonly ProjectCubeFieldEntry[]> {
  const generation = await loadBook();
  assertProject(generation);
  const book = readBook();
  return ids.flatMap(id => {
    const row = rowFor(book, id);
    return row ? [copyMetadata(row.entry)] : [];
  });
}

export async function readProjectCubeField(id: string): Promise<ProjectCubeFieldEntry | undefined> {
  return (await listProjectCubeFieldEntries([id]))[0];
}

export async function registerProjectCubeField(field: SurfaceScalarField, options: ProjectCubeFieldRegistration = {}): Promise<ProjectCubeFieldEntry> {
  const generation = await loadBook();
  assertProject(generation);
  validateCubeSamplingField(field);
  if (!field.id || !field.source.id || !field.source.revision || !field.context.sourceId || !field.context.sourceRevision
    || !Number.isSafeInteger(field.context.generation) || field.context.generation < 0) throw new Error('CUB 缺少可靠的场、来源或修订身份。');
  const { provenance } = options;
  const datasetOrdinal = options.datasetOrdinal ?? field.source.datasetOrdinal;
  if (datasetOrdinal !== undefined && (!Number.isSafeInteger(datasetOrdinal) || datasetOrdinal < 1)) throw new Error('CUB 数据集序号无效。');
  if (options.datasetOrdinal !== undefined && field.source.datasetOrdinal !== undefined && options.datasetOrdinal !== field.source.datasetOrdinal)
    throw new Error('CUB 登记序号与原始数据集身份不一致。');
  const identity = fieldIdentity(field,datasetOrdinal), book = readBook();
  const legacyIdentity = field.source.kind === 'external-cube' ? fieldIdentity(field,datasetOrdinal,true) : undefined;
  const existing = book.rows.find(row => !row.deleted && matchesFieldIdentity(row,field.source.name,identity,legacyIdentity));
  if (existing) {
    if (!existing.inBook) publishBook({ ...book, rows: book.rows.map(row => row === existing ? { ...row, inBook: true, recycledAt:undefined } : row) });
    return copyMetadata(existing.entry);
  }
  if (book.nextIndex === Number.MAX_SAFE_INTEGER) throw new Error('CUB 卡片册编号已用尽。');
  const index = book.nextIndex, alias = 'CUB' + index;
  const { context, source, function: fieldFunction, functionLabel, grid, valueUnit, validDomain } = field;
  let defaultName: string | undefined;
  let defaultNameCounters = book.defaultNameCounters;
  if (options.defaultName) {
    const {sourceId,structureName,symbol} = options.defaultName;
    const key = JSON.stringify([sourceId,symbol]);
    const prefix = structureName.trim() + '-' + symbol;
    const used = new Set(book.rows.map(({entry})=>entry.name));
    let next = defaultNameCounters?.[key] ?? 0;
    do { defaultName = prefix + String(++next).padStart(2,'0'); }
    while (used.has(defaultName));
    defaultNameCounters = {...defaultNameCounters, [key]:next};
  }
  const entry: ProjectCubeFieldEntry = {
    id: crypto.randomUUID(), index, alias, name: aliasName(options.name ?? defaultName ?? (source.name.trim() || functionLabel || alias)),
    source, context, function: fieldFunction, functionLabel, grid, valueUnit, validDomainKind: validDomain.kind,
    formula: cubeMolecularFormula(field.atoms) ?? null,
    ...(options.displayBonds === undefined ? {} : {displayBonds:copyMetadata(options.displayBonds)}),
    ...(datasetOrdinal === undefined ? {} : { datasetOrdinal }),
    ...(provenance === undefined ? {} : { provenance }),
  };
  const shared = shareOriginalSamples(book,field,datasetOrdinal);
  retainProjectCubeBuffers(shared);
  publishBook({ ...book, ...(defaultNameCounters ? {defaultNameCounters} : {}), nextIndex: index + 1, rows: [...book.rows, { entry, identity, inBook: true }] }, [[payloadKey(entry.id), shared]]);
  return copyMetadata(entry);
}

export async function renameProjectCubeField(id: string, nextName: string): Promise<ProjectCubeFieldEntry> {
  const generation = await loadBook();
  assertProject(generation);
  const name = aliasName(nextName), book = readBook(), existing = rowFor(book, id);
  if (!existing?.inBook) throw new Error('当前 CUB 卡片册没有此场。');
  if (existing.entry.name === name) return copyMetadata(existing.entry);
  const entry = { ...existing.entry, name };
  publishBook({ ...book, rows: book.rows.map(row => row === existing ? { ...row, entry } : row) });
  return copyMetadata(entry);
}

/** Attach a declared definition to imported samples without changing the source. */
export async function annotateProjectCubeField(id: string, definition: { functionLabel: string; valueUnit: string | null }): Promise<ProjectCubeFieldEntry> {
  const generation = getAnalysisProjectGeneration(), lease = await borrowProjectCubeField(id);
  try {
    assertProject(generation);
    const book = readBook(), existing = rowFor(book, lease.entry.id), source = lease.field.source;
    if (!existing?.inBook || source.kind !== 'external-cube') throw new Error('当前字段没有可补录的导入 CUB 定义。');
    const functionLabel = aliasName(definition.functionLabel), valueUnit = definition.valueUnit?.trim() || null;
    const entry = { ...existing.entry, functionLabel, valueUnit };
    const field: SurfaceScalarField = {
      ...lease.field, functionLabel, valueUnit,
      definitionEvidence: { kind: 'user-provided', description: '用户为导入 CUB 标注的物理量与样值单位。' },
    };
    publishBook({ ...book, rows: book.rows.map(row => row === existing ? { ...row, entry } : row) }, [[payloadKey(entry.id), field]]);
    return copyMetadata(entry);
  } finally {
    lease.release();
  }
}

export async function removeProjectCubeField(id: string): Promise<boolean> {
  const generation = await loadBook();
  assertProject(generation);
  const book = readBook(), existing = rowFor(book, id);
  if (!existing?.inBook) return false;
  const update = releaseUnownedRows({ ...book, rows: book.rows.map(row => row === existing ? { ...row, inBook: false } : row) }, generation);
  publishBook(update.book, [], update.obsolete);
  return true;
}

/** Remove exact library rows and workbench owners in the same project transaction as the ordinary material index. */
export async function removeProjectCubeFieldMaterials(
  ids: ReadonlySet<string>, owners: ReadonlySet<string>, generation: number,
  prepare: (fieldIds: readonly string[]) => { updates: readonly [string,unknown][]; removals: readonly string[] },
): Promise<string[]> {
  await loadBook();
  assertProject(generation);
  const book = readBook();
  const targets = book.rows.filter(row => (row.inBook || row.recycledAt !== undefined) && ids.has(row.entry.id));
  const removedIds = new Set(targets.map(row => row.entry.id));
  const {updates,removals} = prepare([...removedIds]);
  const next = releaseUnownedRows({
    ...book,
    rows:book.rows.map(row => removedIds.has(row.entry.id) ? {...row,inBook:false,recycledAt:undefined,deleted:true} : row),
    references:book.references.filter(reference => !owners.has(reference.ownerId) && !owners.has(reference.ownerId.replace(/^material:/,''))),
  },generation);
  publishBook(next.book,updates,[...next.obsolete,...removals]);
  return [...removedIds];
}

export async function setProjectCubeFieldRecycled(id: string, recycle: boolean): Promise<boolean> {
  const generation = await loadBook();
  assertProject(generation);
  const book = readBook(), existing = rowFor(book,id);
  if (!existing || (recycle ? !existing.inBook : existing.recycledAt === undefined)) return false;
  const recycledAt = recycle ? Date.now() : undefined;
  publishBook({ ...book, rows:book.rows.map(row => row === existing ? { ...row, inBook:!recycle, recycledAt } : row) });
  if (recycle) trimRecycledProjectCubeFields();
  return true;
}

export async function setProjectCubeFieldSaved(id: string, saved: boolean): Promise<boolean> {
  const generation = await loadBook();
  assertProject(generation);
  const book = readBook(), existing = rowFor(book,id);
  if (!existing) return false;
  if (existing.saved !== saved) publishBook({ ...book, rows:book.rows.map(row => row === existing ? { ...row, saved } : row) });
  return true;
}

export const isProjectCubeFieldArchiveKey = (key: string) => key.startsWith(prefix + 'field:');
export function trimRecycledProjectCubeFields(): void {
  const book = readBook();
  const active = activeLeases(getAnalysisProjectGeneration()).counts;
  for (const { entry, recycledAt } of book.rows) if (recycledAt !== undefined && !active.has(entry.id)) {
    evictArchivedAnalysisSnapshot(payloadKey(entry.id));
  }
}

export async function setProjectCubeFieldReferences(ownerId: string, ids: readonly string[],
  additionalUpdates: readonly [string, unknown][] | (() => readonly [string, unknown][]) = [], additionalRemovals: readonly string[] = []): Promise<void> {
  const generation = await loadBook();
  assertProject(generation);
  if (!ownerId.trim()) throw new Error('CUB 引用缺少工作卡身份。');
  const book = readBook(), previous = book.references.find(reference => reference.ownerId === ownerId);
  const resolved = [...new Set(ids.map(id => {
    const row = rowFor(book, id);
    if (!row) throw new Error('当前项目的 CUB 场已不可用。');
    return row.entry.id;
  }))].sort();
  const updates = typeof additionalUpdates === 'function' ? additionalUpdates() : additionalUpdates;
  if (deepJsonEqual(previous?.ids ?? [], resolved)) {
    if (updates.length || additionalRemovals.length)
      updateRetainedAnalysisProjectSnapshots(new Map(updates), additionalRemovals);
    return;
  }
  const references = [...book.references.filter(reference => reference.ownerId !== ownerId),
    ...(resolved.length ? [{ ownerId, ids: resolved }] : [])];
  const update = releaseUnownedRows({ ...book, references }, generation);
  publishBook(update.book, updates, [...update.obsolete, ...additionalRemovals]);
}

/** Retire all matching consumers and their small project snapshots together. */
export async function forgetProjectCubeFieldReferenceOwners(matches:(ownerId:string)=>boolean):Promise<void> {
  const generation=await loadBook();
  assertProject(generation);
  const book=readBook(), removed=book.references.filter(reference=>matches(reference.ownerId));
  if(!removed.length)return;
  const obsoleteKeys=new Set(removed.map(reference=>reference.ownerId));
  const update=releaseUnownedRows({...book,references:book.references.filter(reference=>!obsoleteKeys.has(reference.ownerId))},generation);
  publishBook(update.book,[],[...update.obsolete,...obsoleteKeys]);
}

export async function borrowProjectCubeField(id: string, options?: {onlyInBook?:boolean}): Promise<ProjectCubeFieldLease> {
  const generation = await loadBook(), active = activeLeases(generation);
  const row = rowFor(readBook(), id);
  if (!row || options?.onlyInBook && (!row.inBook || row.recycledAt !== undefined)) throw new Error('当前项目的 CUB 场已不可用。');
  const key = row.entry.id;
  active.counts.set(key, (active.counts.get(key) ?? 0) + 1);
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    const remaining = (active.counts.get(key) ?? 1) - 1;
    if (remaining) { active.counts.set(key, remaining); return; }
    active.counts.delete(key);
    if (generation !== getAnalysisProjectGeneration()) return;
    const book = readBook(), current = rowFor(book,key);
    if (current?.recycledAt !== undefined) { evictArchivedAnalysisSnapshot(payloadKey(key)); return; }
    if (current?.inBook) return;
    const update = releaseUnownedRows(book, generation);
    if (update.obsolete.length) publishBook(update.book, [], update.obsolete);
  };
  try {
    const field = await loadImmutableAnalysisProjectSnapshot<SurfaceScalarField>(payloadKey(key));
    assertProject(generation);
    if (!field || field.source.revision !== row.entry.source.revision) {
      throw new Error('项目 CUB 场与来源索引不一致。');
    }
    // The exact scientific payload is shared by concurrent borrowers. Only a
    // replacement or restored object needs another structure/identity check.
    if (verifiedFieldPayloads.get(field) !== row.identity) {
      validateCubeSamplingField(field);
      const identity = fieldIdentity(field,row.entry.datasetOrdinal);
      const legacyIdentity = field.source.kind === 'external-cube' && row.identity !== identity
        ? fieldIdentity(field,row.entry.datasetOrdinal,true) : undefined;
      if (!matchesFieldIdentity(row,field.source.name,identity,legacyIdentity)) throw new Error('项目 CUB 场与来源索引不一致。');
      retainProjectCubeBuffers(field);
      verifiedFieldPayloads.set(field, row.identity);
    }
    return { entry: copyMetadata(row.entry), field, release };
  } catch (error) {
    release();
    throw error;
  }
}

/** A single raw file may contain multiple datasets. Keep one original by digest. */
export function retainProjectCubeOriginal(entry: ProjectCubeFieldEntry, retain: (key: string) => void): boolean {
  const row = rowFor(readBook(), entry.id), key = originalKey(entry.source.revision);
  if (!row || row.entry.source.revision !== entry.source.revision || hasRetainedAnalysisProjectSnapshot(key)) return false;
  retain(key);
  return true;
}

export async function openProjectCubeOriginal(id: string) {
  const generation = await loadBook();
  assertProject(generation);
  const row = rowFor(readBook(), id);
  if (!row) return undefined;
  const original = await openAnalysisOriginalCube(originalKey(row.entry.source.revision));
  assertProject(generation);
  return original;
}

export async function isProjectCubeBookSaved(): Promise<boolean> {
  const generation = await loadBook();
  assertProject(generation);
  return readBook().saved;
}

export async function setProjectCubeBookSaved(saved: boolean): Promise<void> {
  const generation = await loadBook();
  assertProject(generation);
  const book = readBook();
  if (book.saved !== saved) publishBook({ ...book, saved });
}

export function projectCubeSaveProjection(): AnalysisProjectSaveProjection | undefined {
  // An unopened book already contains the projection selected by its prior
  // save. Retain those lazy entries without reading or trusting unrelated data.
  const book = readBook();
  if (book === emptyBook) return undefined;
  const referenced = referencedIds(book);
  const keepsListing = (row: CubeFieldRow) => book.saved && row.saved !== false;
  const rows = book.rows.filter(row => keepsListing(row) && (row.inBook || row.recycledAt !== undefined) || referenced.has(row.entry.id))
    .map(row => keepsListing(row) ? row : { ...row, inBook: false, recycledAt:undefined });
  const keys = new Set([indexKey, ...rows.flatMap(({ entry }) => [payloadKey(entry.id), originalKey(entry.source.revision)])]);
  return {
    include: key => !key.startsWith(prefix) || keys.has(key),
    overrides: new Map([[indexKey, { ...book, rows }]]),
  };
}
