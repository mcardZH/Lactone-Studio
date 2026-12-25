import { deepJsonEqual } from '../core/deep-equal';
import { VibronicSha256 } from '../core/gaussian-vibronic/sha256-stream';
import type { Structure } from '../core/types';
import { molecularFormula } from '../core/elements';
import type { DesktopBridge } from '../modeling/contracts';
import { assertResultNotAborted, type ResultInputFile } from '../results/contracts';
import type { SurfaceScalarField } from '../results/surface-contracts';
import {
  analysisOriginalFileSnapshot, evictArchivedAnalysisSnapshot, getAnalysisProjectEntryRevision, getAnalysisProjectGeneration,
  hasRetainedAnalysisProjectSnapshot, loadAnalysisProjectSnapshot, loadImmutableAnalysisProjectSnapshot,
  openAnalysisOriginalFile, readAnalysisProjectSnapshot, subscribeAnalysisProjectEntry, updateRetainedAnalysisProjectSnapshots,
  type AnalysisOriginalFileSource, type AnalysisProjectSaveProjection,
} from './analysis-state';
import { PROJECT_CHUNK_BYTES } from './desktop-bridge';
import {
  borrowProjectCubeField, getProjectCubeBookRevision, listProjectCubeFieldMaterialRows, openProjectCubeOriginal,
  readProjectCubeFieldMaterialRow, removeProjectCubeFieldMaterials, renameProjectCubeField, setProjectCubeFieldReferences, setProjectCubeFieldRecycled,
  setProjectCubeFieldSaved, subscribeProjectCubeBook,
  type ProjectCubeFieldEntry, type ProjectCubeFieldMaterialRow,
} from './cube-field-registry';

export type ProjectCubeMaterialKind = 'structure' | 'wavefunction' | 'cube' | 'file';
export interface ProjectCubeMaterialSource {
  id: string;
  revision: string;
  name: string;
  format?: string;
  path?: string;
  program?: string;
  programVersion?: string;
  documentId?: string;
  resultId?: string;
  jobIndex?: number | null;
  frameIndex?: number | null;
  role?: string;
  stageId?: string;
}
export interface ProjectCubeMaterialEntry {
  id: string;
  kind: ProjectCubeMaterialKind;
  name: string;
  source: ProjectCubeMaterialSource;
  format?: string;
  original?: { bytes: number; sha256: string };
  field?: ProjectCubeFieldEntry;
  saved: boolean;
  recycledAt?: number;
  deleted?: true;
  provenance?: Readonly<Record<string, unknown>>;
  hasStructure?: boolean;
  formula?: string | null;
}
export interface ProjectCubeMaterialOriginal extends Omit<AnalysisOriginalFileSource, 'name'> {
  close?(): void | Promise<unknown>;
}
export interface ProjectCubeMaterialRegistration {
  kind: Exclude<ProjectCubeMaterialKind, 'cube'>;
  source: ProjectCubeMaterialSource;
  name?: string;
  original?: ProjectCubeMaterialOriginal;
  structure?: Structure;
  provenance?: ProjectCubeMaterialEntry['provenance'];
  reuseKey?: string;
  saved?: boolean;
}
export interface ProjectCubeMaterialReadSource extends AnalysisOriginalFileSource {
  stream(): ReadableStream<Uint8Array>;
}
export interface ProjectCubeMaterialLease {
  entry: ProjectCubeMaterialEntry;
  field?: SurfaceScalarField;
  structure?: Structure;
  original?: ProjectCubeMaterialReadSource;
  release(): void;
}

interface MaterialRow { identity: string; entry: ProjectCubeMaterialEntry; reuseKey?: string; unlisted?: true }
interface Materials {
  schema: 1;
  rows: MaterialRow[];
  references: { ownerId: string; ids: string[] }[];
}

const prefix = 'cube-material:';
const indexKey = prefix + 'index';
const originalKey = (sha256: string) => prefix + 'original:' + sha256;
const structureKey = (id: string) => prefix + 'structure:' + id;
const empty: Materials = { schema:1, rows:[], references:[] };
const sha = /^[0-9a-f]{64}$/;
const ownedOriginals = new WeakSet<ProjectCubeMaterialOriginal>();
let leases = { generation:-1, materials:new Map<string,number>(), originals:new Map<string,number>() };

function assertProject(generation: number): void {
  if (getAnalysisProjectGeneration() !== generation) throw Error('格点材料所属项目已切换。');
}

function readIndex(): Materials {
  const value = readAnalysisProjectSnapshot<Materials>(indexKey);
  if (!value) return empty;
  if (value.schema !== 1 || !Array.isArray(value.rows) || !Array.isArray(value.references)) throw Error('项目格点材料索引无效。');
  return value;
}

function removeUnownedDeletedMaterials(library: Materials, generation: number) {
  if (!library.rows.some(({entry})=>entry.deleted)) return { library, obsolete:[] };
  const own = active(generation), wanted = new Set(library.references.flatMap(owner => owner.ids));
  const discarded = library.rows.filter(({entry}) => entry.deleted && !wanted.has(entry.id) && !own.materials.has(entry.id));
  if (!discarded.length) return { library, obsolete:[] };
  const obsolete = new Set(discarded.map(({entry}) => structureKey(entry.id)));
  const omitted = new Set(discarded.map(({entry}) => entry.id));
  const rows = library.rows.filter(({entry}) => !omitted.has(entry.id));
  const retained = new Set(rows.flatMap(({entry}) => entry.original ? [entry.original.sha256] : []));
  for (const {entry} of discarded) {
    const revision = entry.original?.sha256;
    if (revision && !retained.has(revision) && !own.originals.has(revision)) obsolete.add(originalKey(revision));
  }
  return {library:{...library,rows},obsolete:[...obsolete]};
}

function finishDeletedMaterialLeases(generation: number) {
  const original = readIndex(), next = removeUnownedDeletedMaterials(original,generation);
  if (next.library !== original) updateRetainedAnalysisProjectSnapshots(new Map([[indexKey,next.library]]),next.obsolete);
}

async function ready(): Promise<number> {
  const generation = getAnalysisProjectGeneration();
  if (hasRetainedAnalysisProjectSnapshot(indexKey)) await loadAnalysisProjectSnapshot(indexKey);
  assertProject(generation);
  return generation;
}

function active(generation: number) {
  assertProject(generation);
  if (leases.generation !== generation) leases = { generation, materials:new Map(), originals:new Map() };
  return leases;
}

function displayName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw Error('请输入格点材料显示名。');
  return trimmed;
}

function assertInput(input: ProjectCubeMaterialRegistration): void {
  const { source, kind, original, structure } = input;
  if (!['structure','wavefunction','file'].includes(kind) || !source.id?.trim() || !source.revision?.trim() || !source.name?.trim()
    || [source.jobIndex,source.frameIndex].some(number => number !== undefined && number !== null && (!Number.isSafeInteger(number) || number < 0))) {
    throw Error('格点材料缺少有效来源、作业或帧身份。');
  }
  if (original && (!Number.isSafeInteger(original.bytes) || original.bytes < 0 || !sha.test(original.sourceRevision)))
    throw Error('格点材料原件缺少实际长度及 SHA-256。');
  if (!original && !structure) throw Error('格点材料没有可保留的结构或原始字节。');
}

function sourceIdentity(kind: ProjectCubeMaterialRegistration['kind'], source: ProjectCubeMaterialSource) {
  return JSON.stringify([kind,source.id,source.revision,source.name,source.format,source.path,
    source.program,source.programVersion,source.documentId,source.resultId,source.jobIndex,source.frameIndex,source.stageId,source.role]);
}

/** Read through an independent already-retained file owner. The caller gives
 * that owner to registerProjectCubeMaterial on success. */
export async function projectCubeMaterialOriginal(input: ResultInputFile, signal?: AbortSignal): Promise<ProjectCubeMaterialOriginal> {
  try {
    const digest = new VibronicSha256();
    for (let offset = 0; offset < input.size; offset += PROJECT_CHUNK_BYTES) {
      assertResultNotAborted(signal);
      const end = Math.min(input.size,offset + PROJECT_CHUNK_BYTES), page = await input.readRange(offset,end,signal);
      if (page.byteLength !== end - offset) throw Error('材料原件读取不完整。');
      digest.update(page);
    }
    assertResultNotAborted(signal);
    return { bytes:input.size, sourceRevision:digest.digest(),
      readRange:(offset,length) => input.readRange(offset,offset + length), close:() => input.close?.() };
  } catch (error) {
    await Promise.resolve().then(() => input.close?.()).catch(console.warn);
    throw error;
  }
}

type MaterialByteStore = Pick<DesktopBridge,'beginBinaryAsset'|'appendBinaryAsset'|'sealBinaryAsset'|'readBinaryAsset'|'releaseBinaryAsset'>;
/** Capture an independent original while the source tab still owns its reader.
 * On desktop the existing binary store receives bounded pages directly. */
export async function snapshotProjectCubeMaterialOriginal(options: {
  name: string;
  bytes: number;
  read(start:number,end:number,signal?:AbortSignal): Promise<Uint8Array>;
  assertCurrent(): void;
  signal?: AbortSignal;
  desktop?: MaterialByteStore;
}): Promise<ProjectCubeMaterialOriginal> {
  const {bytes,name,read,signal} = options;
  const desktop = options.desktop ?? (typeof window === 'undefined' ? undefined : window.sciyueDesktop);
  const current = () => { assertResultNotAborted(signal); options.assertCurrent(); };
  if (!name.trim() || !Number.isSafeInteger(bytes) || bytes < 0) throw Error('格点材料的原件名称或长度无效。');
  current();
  const pages = async (append: (page:Uint8Array, end:number)=>void|Promise<void>) => {
    for (let start = 0; start < bytes; start += PROJECT_CHUNK_BYTES) {
      const end = Math.min(bytes,start + PROJECT_CHUNK_BYTES);
      const page = await read(start,end,signal);
      current();
      if (page.byteLength !== end - start) throw Error('项目材料原件分片读取不完整。');
      await append(page,end);
      current();
    }
  };
  if (desktop?.beginBinaryAsset && desktop.appendBinaryAsset && desktop.sealBinaryAsset && desktop.readBinaryAsset && desktop.releaseBinaryAsset) {
    const {id} = await desktop.beginBinaryAsset(bytes);
    const append = desktop.appendBinaryAsset, seal = desktop.sealBinaryAsset,
      readOwned = desktop.readBinaryAsset, close = desktop.releaseBinaryAsset;
    let closing: Promise<void> | undefined, released = false;
    const release = () => closing ??= close(id).then(() => { released=true; }).catch(error => { closing=undefined; throw error; });
    try {
      current();
      await pages(async (page,end) => {
        const part = page.byteOffset === 0 && page.byteLength === page.buffer.byteLength ? page : page.slice();
        if ((await append(id,part)).size !== end) throw Error('项目材料原件分片写入不完整。');
      });
      const sealed = await seal(id);
      current();
      if (sealed.size !== bytes || !sealed.sha256 || !sha.test(sealed.sha256)) throw Error('项目材料原件封存身份无效。');
      return {bytes,sourceRevision:sealed.sha256,close:release,async readRange(offset,length) {
        if (closing || released) throw Error('项目材料原件已关闭。');
        return new Uint8Array(await readOwned(id,offset,length));
      }};
    } catch (error) {
      await release().catch(console.warn);
      throw error;
    }
  }
  const parts: Uint8Array<ArrayBuffer>[] = [], hash = new VibronicSha256();
  await pages(page => {
    hash.update(page);
    parts.push(Uint8Array.from(page));
  });
  const file = new Blob(parts);
  return {bytes,sourceRevision:hash.digest(),async readRange(offset,length) {
    return new Uint8Array(await file.slice(offset,offset + length).arrayBuffer());
  }};
}

function projectFieldMaterial(row: ProjectCubeFieldMaterialRow): ProjectCubeMaterialEntry {
  const { field, recycledAt, saved } = row;
  return {
    id:field.id, kind:'cube', name:field.name, field, format:'cube', saved, recycledAt,
    ...(row.deleted ? {deleted:true} : {}),
    source:{ id:field.source.id, revision:field.source.revision, name:field.source.name,
      format:'cube', program:field.provenance?.backend.name ?? field.source.producer,
      programVersion:field.provenance?.backend.version, documentId:field.context.documentId,
      jobIndex:field.context.jobIndex, frameIndex:field.context.sourceFrameIndex },
    formula:field.formula, ...(field.provenance ? {provenance:{...field.provenance}} : {}),
  };
}

export const getProjectCubeMaterialsRevision = () => Math.max(getAnalysisProjectEntryRevision(indexKey),getProjectCubeBookRevision());
export function subscribeProjectCubeMaterials(listener: () => void): () => void {
  const ordinary = subscribeAnalysisProjectEntry(indexKey,listener), cubes = subscribeProjectCubeBook(listener);
  return () => { ordinary(); cubes(); };
}

export async function listProjectCubeMaterials(options: { includeRecycled?: boolean; kind?: ProjectCubeMaterialKind } = {}): Promise<ProjectCubeMaterialEntry[]> {
  const generation = await ready();
  const cubes = !options.kind || options.kind === 'cube' ? await listProjectCubeFieldMaterialRows(options.includeRecycled) : [];
  assertProject(generation);
  const ordinary = readIndex().rows.filter(({entry,unlisted}) => !unlisted && (!options.kind || entry.kind === options.kind)
    && (options.includeRecycled || entry.recycledAt === undefined));
  return [...cubes.map(projectFieldMaterial),...ordinary.map(({entry}) => structuredClone(entry))];
}

export async function readProjectCubeMaterial(id: string): Promise<ProjectCubeMaterialEntry | undefined> {
  const generation = await ready();
  const row = readIndex().rows.find(({entry}) => entry.id === id);
  if (row) return structuredClone(row.entry);
  const cube = await readProjectCubeFieldMaterialRow(id);
  assertProject(generation);
  return cube && projectFieldMaterial(cube);
}

export async function findProjectCubeMaterialByReuseKey(reuseKey: string): Promise<ProjectCubeMaterialEntry | undefined> {
  const generation = await ready();
  assertProject(generation);
  const row = readIndex().rows.find(row => !row.entry.deleted && row.reuseKey === reuseKey && row.entry.original && row.entry.recycledAt === undefined
    && hasRetainedAnalysisProjectSnapshot(originalKey(row.entry.original.sha256)));
  return row && structuredClone(row.entry);
}

export async function registerProjectCubeMaterial(input: ProjectCubeMaterialRegistration): Promise<ProjectCubeMaterialEntry> {
  const { source, original, structure, kind, reuseKey, provenance } = input;
  let adopted = false;
  try {
    const generation = await ready();
    assertProject(generation);
    assertInput(input);
    const library = readIndex(), identity = sourceIdentity(kind,source);
    const existing = library.rows.find(row => !row.entry.deleted && row.identity === identity && row.entry.original?.sha256 === original?.sourceRevision
      && row.reuseKey === reuseKey);
    if (existing) {
      if (existing.entry.recycledAt !== undefined || existing.unlisted) {
        const entry = { ...existing.entry, recycledAt:undefined };
        updateRetainedAnalysisProjectSnapshots(new Map([[indexKey,{...library,rows:library.rows.map(row =>
          row === existing ? {...row,entry,unlisted:undefined} : row)}]]));
        return structuredClone(entry);
      }
      return structuredClone(existing.entry);
    }
    const id = crypto.randomUUID(), name = displayName(input.name ?? source.name);
    if (original && library.rows.some(row => row.entry.original?.sha256 === original.sourceRevision && row.entry.original.bytes !== original.bytes))
      throw Error('同一格点材料原件的长度不一致。');
    const entry: ProjectCubeMaterialEntry = {id,kind,name,source,format:source.format,saved:input.saved ?? true,
      ...(original ? {original:{bytes:original.bytes,sha256:original.sourceRevision}} : {}),
      ...(structure ? {hasStructure:true,formula:molecularFormula(structure.atoms) || null} : {}), ...(provenance ? {provenance} : {})};
    const updates = new Map<string,unknown>([[indexKey,{...library,rows:[...library.rows,{identity,entry,reuseKey}]}]]);
    if (structure) updates.set(structureKey(id),structure);
    const rawKey = original && originalKey(original.sourceRevision);
    if (original && rawKey && !hasRetainedAnalysisProjectSnapshot(rawKey)) {
      updates.set(rawKey,analysisOriginalFileSnapshot({name:source.name,bytes:original.bytes,
        sourceRevision:original.sourceRevision,readRange:(offset,length) => original.readRange(offset,length)},
      () => { void Promise.resolve().then(() => original.close?.()).catch(console.warn); }));
    }
    updateRetainedAnalysisProjectSnapshots(updates);
    adopted = !!rawKey && updates.has(rawKey);
    if (adopted && original) ownedOriginals.add(original);
    return structuredClone(entry);
  } finally {
    if (!adopted && original && !ownedOriginals.has(original)) await Promise.resolve().then(() => original.close?.()).catch(console.warn);
  }
}

async function changeMaterial(id: string, change:(entry:ProjectCubeMaterialEntry) => ProjectCubeMaterialEntry | undefined) {
  const generation = await ready();
  assertProject(generation);
  const library = readIndex(), selected = library.rows.find(row => row.entry.id === id);
  if (!selected) return undefined;
  if (selected.entry.deleted) return false;
  const entry = change(selected.entry);
  if (!entry) return false;
  updateRetainedAnalysisProjectSnapshots(new Map([[indexKey,{...library,rows:library.rows.map(row =>
    row === selected ? {...row,entry,unlisted:undefined} : row)}]]));
  return structuredClone(entry);
}

export async function renameProjectCubeMaterial(id: string, name: string): Promise<ProjectCubeMaterialEntry> {
  const generation = getAnalysisProjectGeneration();
  const result = await changeMaterial(id,entry => entry.recycledAt === undefined ? {...entry,name:displayName(name)} : undefined);
  assertProject(generation);
  if (result) return result;
  if (result === false) throw Error('材料已移入回收站。');
  await renameProjectCubeField(id,name);
  assertProject(generation);
  const renamed = await readProjectCubeMaterial(id);
  if (!renamed) throw Error('格点材料不可用。');
  return renamed;
}

export async function recycleProjectCubeMaterial(id: string): Promise<boolean> {
  const generation = getAnalysisProjectGeneration();
  const result = await changeMaterial(id,entry => entry.recycledAt === undefined ? {...entry,recycledAt:Date.now()} : undefined);
  assertProject(generation);
  if (result === undefined) return setProjectCubeFieldRecycled(id,true);
  if (result) trimRecycledProjectCubeMaterials();
  return Boolean(result);
}
export async function restoreProjectCubeMaterial(id: string): Promise<boolean> {
  const generation = getAnalysisProjectGeneration();
  const result = await changeMaterial(id,entry => entry.recycledAt === undefined ? undefined : {...entry,recycledAt:undefined});
  assertProject(generation);
  return result === undefined ? setProjectCubeFieldRecycled(id,false) : Boolean(result);
}
export async function setProjectCubeMaterialSaveMode(id: string, saved: boolean): Promise<boolean> {
  const generation = getAnalysisProjectGeneration();
  const result = await changeMaterial(id,entry => ({...entry,saved}));
  assertProject(generation);
  return result === undefined ? setProjectCubeFieldSaved(id,saved) : Boolean(result);
}

/** Use canonical IDs captured from the library. A retained consumer keeps its
 * actual payload but cannot make a permanently removed entry reappear. */
export async function permanentlyRemoveProjectCubeMaterials(options: {
  materialIds: readonly string[];
  cardOwnerIds: readonly string[];
  expectedGeneration: number;
  additionalUpdates?: readonly [string,unknown][];
  additionalRemovals?: readonly string[];
  verifyCurrent?(): void;
}): Promise<string[]> {
  const generation = await ready();
  assertProject(options.expectedGeneration);
  const ids = new Set(options.materialIds), owners = new Set(options.cardOwnerIds);
  let removed: string[] = [];
  await removeProjectCubeFieldMaterials(ids,owners,generation,fieldIds=>{
    assertProject(generation);
    options.verifyCurrent?.();
    const library = readIndex();
    const targets = library.rows.filter(({entry,unlisted}) => !unlisted && !entry.deleted && ids.has(entry.id));
    const selected = new Set(targets.map(({entry}) => entry.id));
    removed = [...fieldIds,...selected];
    if (removed.length !== ids.size) throw Error('材料库内容已变化，请重新确认删除。');
    const trimmed = removeUnownedDeletedMaterials({
      ...library,
      references:library.references.filter(reference => !owners.has(reference.ownerId)),
      rows:library.rows.map(row => selected.has(row.entry.id)
        ? {...row,unlisted:true,entry:{...row.entry,recycledAt:undefined,deleted:true}} : row),
    },generation);
    return {
      updates:[[indexKey,trimmed.library],...(options.additionalUpdates ?? [])],
      removals:[...trimmed.obsolete,...(options.additionalRemovals ?? [])],
    };
  });
  return removed;
}

/** Atomically retain the material references attached to a committed card.
 * Cube-only callers can continue using the existing field reference contract. */
export async function setProjectCubeMaterialReferences(ownerId: string, ids: readonly string[],
  additionalUpdates: readonly [string,unknown][] = [], additionalRemovals: readonly string[] = []): Promise<void> {
  if (!ownerId.trim()) throw Error('格点材料引用缺少所有者。');
  const generation = await ready();
  assertProject(generation);
  const ordinary = new Set(readIndex().rows.map(row => row.entry.id));
  const sources = [...new Set(ids.filter(id => ordinary.has(id)))].sort();
  const cubes = ids.filter(id => !ordinary.has(id));
  await setProjectCubeFieldReferences('material:'+ownerId,cubes,() => {
    assertProject(generation);
    const library = readIndex(), previous = library.references.find(owner => owner.ownerId === ownerId)?.ids ?? [];
    if (deepJsonEqual(previous, sources)) return additionalUpdates;
    const references = library.references.filter(owner => owner.ownerId !== ownerId);
    if (sources.length) references.push({ownerId,ids:sources});
    return [...additionalUpdates,[indexKey,{...library,references}]];
  },additionalRemovals);
  assertProject(generation);
  finishDeletedMaterialLeases(generation);
}

function readableOriginal(source: AnalysisOriginalFileSource,current:()=>void): ProjectCubeMaterialReadSource {
  const readRange = async (offset:number,length:number) => {
    current();
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || length > source.bytes - offset)
      throw Error('格点材料原件读取范围无效。');
    const result = await source.readRange(offset,length);
    current();
    if (result.byteLength !== length) throw Error('格点材料原件读取不完整。');
    return result;
  };
  return {...source,readRange,stream() {
    let offset = 0;
    return new ReadableStream<Uint8Array>({async pull(controller) {
      if (offset === source.bytes) { controller.close(); return; }
      const length = Math.min(source.bytes-offset,PROJECT_CHUNK_BYTES);
      controller.enqueue(await readRange(offset,length));
      offset += length;
    }});
  }};
}

function leaseCounter(counter: Map<string,number>, key:string) {
  counter.set(key,(counter.get(key) ?? 0) + 1);
  return () => {
    const left = (counter.get(key) ?? 1) - 1;
    if (left) counter.set(key,left);
    else counter.delete(key);
  };
}

export async function borrowProjectCubeMaterial(id: string, options: { original?: boolean } = {}): Promise<ProjectCubeMaterialLease> {
  const generation = await ready(), own = active(generation);
  const row = readIndex().rows.find(({entry}) => entry.id === id);
  if (!row) {
    const cube = await borrowProjectCubeField(id);
    try {
      const state = await readProjectCubeFieldMaterialRow(cube.entry.id);
      assertProject(generation);
      if (!state) throw Error('CUB 材料已不可用。');
      const source = options.original ? await openProjectCubeOriginal(cube.entry.id) : undefined;
      assertProject(generation);
      let held = true;
      return {entry:projectFieldMaterial(state),field:cube.field,
        ...(source ? {original:readableOriginal(source,() => { assertProject(generation); if (!held) throw Error('CUB 材料已归还。'); })} : {}),
        release() { if (held) { held=false;cube.release(); } }};
    } catch (error) {
      cube.release();
      throw error;
    }
  }
  const { entry } = row, revision = entry.original?.sha256;
  const releaseMaterial = leaseCounter(own.materials,id);
  const releaseOriginal = revision ? leaseCounter(own.originals,revision) : undefined;
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    releaseMaterial();
    releaseOriginal?.();
    if (generation === getAnalysisProjectGeneration()) {
      const current = readIndex().rows.find(row => row.entry.id === id);
      if (current?.entry.deleted) finishDeletedMaterialLeases(generation);
      else if (current?.entry.recycledAt !== undefined) trimRecycledProjectCubeMaterials();
    }
  };
  const current = () => { assertProject(generation); if (!held) throw Error('格点材料已归还。'); };
  try {
    const structure = entry.hasStructure ? await loadImmutableAnalysisProjectSnapshot<Structure>(structureKey(id)) : undefined;
    if (entry.hasStructure && !structure) throw Error('项目格点材料的结构缺失。');
    const original = revision && options.original !== false ? await openAnalysisOriginalFile(originalKey(revision)) : undefined;
    if (revision && options.original !== false && (!original || original.sourceRevision !== revision || original.bytes !== entry.original!.bytes))
      throw Error('项目格点材料原件缺失或内容身份不一致。');
    current();
    return {entry:structuredClone(entry),structure,original:original && readableOriginal({...original,name:entry.source.name},current),release};
  } catch (error) {
    release();
    throw error;
  }
}

export function trimRecycledProjectCubeMaterials(): void {
  const own = active(getAnalysisProjectGeneration()), library = readIndex();
  const retainedOriginals = new Set(library.rows.filter(row => row.entry.recycledAt === undefined).flatMap(row =>
    row.entry.original ? [row.entry.original.sha256] : []));
  for (const { entry } of library.rows) if (entry.recycledAt !== undefined) {
    if (!own.materials.has(entry.id)) evictArchivedAnalysisSnapshot(structureKey(entry.id));
    const revision = entry.original?.sha256;
    if (revision && !own.originals.has(revision) && !retainedOriginals.has(revision)) evictArchivedAnalysisSnapshot(originalKey(revision));
  }
}

export const isProjectCubeMaterialArchiveKey = (key: string) =>
  key.startsWith(prefix+'original:') || key.startsWith(prefix+'structure:');
export function projectCubeMaterialSaveProjection(): AnalysisProjectSaveProjection | undefined {
  const library = readIndex();
  if (library === empty) return undefined;
  const referenced = new Set(library.references.flatMap(owner => owner.ids));
  const rows = library.rows.filter(({entry}) => (!entry.deleted && entry.saved) || referenced.has(entry.id)).map(row =>
    row.entry.saved ? row : {...row,unlisted:true as const,entry:{...row.entry,recycledAt:undefined}});
  const selected = new Set([indexKey,...rows.flatMap(({entry}) => [
    ...(entry.hasStructure ? [structureKey(entry.id)] : []),
    ...(entry.original ? [originalKey(entry.original.sha256)] : []),
  ])]);
  return {include:key => !key.startsWith(prefix) || selected.has(key),overrides:new Map([[indexKey,{...library,rows}]])};
}
