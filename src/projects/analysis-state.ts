import { createContext, useContext, useEffect, useMemo } from 'react';
import type { ProjectAssetReader, ProjectAssetWriter } from './result-snapshot';
import { PROJECT_CHUNK_BYTES } from './desktop-bridge';
import { VibronicSha256 } from '../core/gaussian-vibronic/sha256-stream';
import type { SurfaceContext } from '../results/surface-contracts';
import type { CubeAtom, SurfaceGrid, SurfaceValidDomain, SurfaceScalarField } from '../results/surface-contracts';

/** Scientific caches contain data only. Native owners, workers and meshes are
 * deliberately rejected rather than silently omitted from a complete save. */
type Encoded = null | boolean | string | number | Encoded[] | { [key: string]: Encoded };
export interface AnalysisProjectEntry { key: string; assetId: string; citationMetadata?:unknown; /** Complete immutable dependency closure, including assetId itself. */ assetReferences?: string[] }
export interface AnalysisProjectState { schema: 1; entries: AnalysisProjectEntry[]; /** Legacy entries lack dependency indexes; same-project GC must conservatively retain the prior manifest. */ preserveUnlistedAssets?: true }
export interface AnalysisProjectScope { documentId: string; documentIds?: readonly string[]; sourceIds: readonly string[] }
/** Compare parsed identity tokens, never substrings (document `a` is not `aa`). */
export function analysisProjectEntryInScope(key: string, scope: AnalysisProjectScope): boolean {
  if (key.startsWith('cube-candidate:')) return false;
  const start = key.indexOf('['); if (start < 0) return false;
  let parts: unknown; try { parts = JSON.parse(key.slice(start)); } catch { return false; }
  if (!Array.isArray(parts)) return false;
  const documentIndex = key.startsWith('controls:') ? 2 : ['cube-source:', 'surface-family:', 'excitation-selection:', 'postprocess-plot-windows:', 'hirshfeld:', 'analysis-panel:'].some(prefix => key.startsWith(prefix)) ? 0 : -1;
  if (documentIndex >= 0) return parts[documentIndex] === scope.documentId || scope.documentIds?.includes(parts[documentIndex] as string) === true || key.startsWith('controls:') && parts[documentIndex] === null && scope.sourceIds.includes(parts[0] as string);
  return parts.some(value => value === scope.documentId) || parts.some(value => typeof value === 'string' && scope.sourceIds.includes(value));
}
interface Owner { capture(): unknown | Promise<unknown>; citationMetadata?():unknown; restore?(value: unknown): void; onError?(message: string): void }
export interface AnalysisCitationOwner {documentId?:string;sourceId?:string;sourceRevision?:string;analysisId?:string}
export const AnalysisCitationContext=createContext<AnalysisCitationOwner|undefined>(undefined);
const retainedCitationMetadata=new Map<string,unknown>();
/** Pure projection: do not touch getters, scientific buffers, grids or runtime owners. */
export function analysisCitationMetadata(value:unknown,owner?:AnalysisCitationOwner):unknown {
 const emptyArrays=new Set(['atoms','bonds','vertices','pairs','frontier','points','bins','metrics','integrals']);
 const skipped=new Set(['values','coordinates','originalBytes','precision','grid','mask','rawArtifacts','request','pending','controller','file','pendingFile','failedFile']);
 const seen=new WeakSet<object>();
 const visit=(v:unknown):unknown=>{
  if(!v||typeof v!=='object')return typeof v==='function'?undefined:v;
  if(ArrayBuffer.isView(v)||v instanceof ArrayBuffer||seen.has(v))return undefined;
  seen.add(v);
  try{if(v instanceof Map)return new Map([...v].map(([k,x])=>[k,visit(x)]));if(Array.isArray(v))return v.map(visit);if(v instanceof Set)return [...v].map(visit);if(Object.getPrototypeOf(v)!==Object.prototype&&Object.getPrototypeOf(v)!==null)return undefined;const result:Record<string,unknown>={};for(const [k,d]of Object.entries(Object.getOwnPropertyDescriptors(v))){if(skipped.has(k)||!('value'in d))continue;result[k]=emptyArrays.has(k)?[]:visit(d.value);}return result;}finally{seen.delete(v);}
 };
 const data=visit(value);return owner?{citationOwner:{...owner},citationData:data}:data;
}
const owners = new Map<string, Owner>();
const retained = new Map<string, unknown | Promise<unknown>>();
const lazy = new Map<string, { assetId: string; citationMetadata?:unknown; assetReferences?: string[]; reader: ProjectAssetReader; pending?: Promise<unknown>; retainArchive?: boolean }>();
const loading = new Map<string, Promise<void>>();
const settledAnalysisPromises=new WeakSet<Promise<unknown>>();
function trackAnalysisPromise<T>(promise:Promise<T>):Promise<T>{void promise.then(()=>settledAnalysisPromises.add(promise),()=>settledAnalysisPromises.add(promise));return promise;}
let analysisRevision = 0;
let analysisGeneration = 0;
let analysisEntryResetRevision = 0;
const analysisListeners = new Set<() => void>();
const analysisEntryRevisions = new Map<string, number>();
const analysisEntryListeners = new Map<string, Set<() => void>>();
export const getAnalysisProjectRevision = () => analysisRevision;
export const getAnalysisProjectGeneration = () => analysisGeneration;
export function subscribeAnalysisProjectState(listener: () => void): () => void { analysisListeners.add(listener); return () => { analysisListeners.delete(listener); }; }
export function getAnalysisProjectEntryRevision(key: string): number {
  return analysisEntryRevisions.get(key) ?? analysisEntryResetRevision;
}
/** Observe changes to a retained snapshot, including full project replacement. */
export function subscribeAnalysisProjectEntry(key: string, listener: () => void): () => void {
  const existing = analysisEntryListeners.get(key);
  const listeners = existing ?? new Set();
  if (!existing) analysisEntryListeners.set(key, listeners);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size && analysisEntryListeners.get(key) === listeners) analysisEntryListeners.delete(key);
  };
}
export function notifyAnalysisProjectStateChanged(): void { publishAnalysisProjectChange(); }
function publishAnalysisProjectChange(keys?: Iterable<string> | 'all'): void {
  analysisRevision++;
  if (keys) {
    const listeners = new Set<() => void>();
    if (keys === 'all') {
      analysisEntryResetRevision = analysisRevision;
      analysisEntryRevisions.clear();
      for (const subscribers of analysisEntryListeners.values()) for (const listener of subscribers) listeners.add(listener);
    } else {
      for (const key of keys) {
        if (retained.has(key) || lazy.has(key)) analysisEntryRevisions.set(key, analysisRevision);
        else analysisEntryRevisions.delete(key);
        for (const listener of analysisEntryListeners.get(key) ?? []) listeners.add(listener);
      }
    }
    for (const listener of listeners) listener();
  }
  for (const listener of analysisListeners) listener();
}
const restoredData = new WeakSet<object>();
function markRestored(value: unknown): void {
  if (!value || typeof value !== 'object' || restoredData.has(value)) return;
  restoredData.add(value);
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return;
  if (value instanceof Map) { for (const [key, item] of value) { markRestored(key); markRestored(item); } }
  else if (value instanceof Set) for (const item of value) markRestored(item);
  else for (const item of Object.values(value)) markRestored(item);
}
export function isRestoredAnalysisData(value: unknown): boolean { return !!value && typeof value === 'object' && restoredData.has(value); }
export function markRestoredAnalysisData<T>(value: T): T { markRestored(value); return value; }
export interface AnalysisOriginalCube { name: string; originalBytes: Uint8Array; sourceRevision: string; fieldMetadata: Omit<SurfaceScalarField, 'values'> }
export interface AnalysisOriginalFileSource {
  name: string;
  sourceRevision: string;
  bytes: number;
  readRange(offset: number, length: number): Promise<Uint8Array>;
}
export interface AnalysisOriginalCubeSource extends AnalysisOriginalFileSource {
  fieldMetadata: AnalysisOriginalCube['fieldMetadata'];
}
// Use the same source shard boundaries as the workspace's OUT and wavefunction archives.
const sourceShardBytes = 8 * PROJECT_CHUNK_BYTES;
class PagedCubeBytes {
  private references = 1;
  constructor(readonly bytes: number, readonly sha256: string, readonly readRange: AnalysisOriginalFileSource['readRange'],
    private readonly onLastRelease: () => void, readonly fileName?: string) {}
  retain() { this.references++; }
  release() { if (--this.references === 0) this.onLastRelease(); }
}
export const analysisOriginalCubeKey = (analysisId: string, context: SurfaceContext, fieldId: string) => `cube-source:${JSON.stringify([context.documentId, analysisId, context.sourceId, context.sourceRevision, fieldId])}`;
export async function captureAnalysisOriginalSources(scope: AnalysisProjectScope): Promise<{ key: string; source: AnalysisOriginalCubeSource }[]> {
  const keys = new Set([...retained.keys(), ...lazy.keys()]); const result: { key: string; source: AnalysisOriginalCubeSource }[] = [];
  for (const key of keys) if (key.startsWith('cube-source:') && analysisProjectEntryInScope(key, scope)) {
    const source = await openAnalysisOriginalCube(key);
    if (!source?.sourceRevision || !source.name) throw Error('插入的Cube原始来源不完整，不能保存任务。');
    result.push({ key, source });
  }
  return result;
}
function releaseRetainedCube(key: string) {
  const bytes = (retained.get(key) as { originalBytes?: unknown } | undefined)?.originalBytes;
  if (bytes instanceof PagedCubeBytes) bytes.release();
}
export function retainAnalysisProjectSnapshot(key: string, value: unknown): void {
  const frozen = freeze(value, key);
  releaseRetainedCube(key);
  retained.set(key, frozen); retainedCitationMetadata.set(key, analysisCitationMetadata(value)); publishAnalysisProjectChange([key]);
}
/** Publish a group of project-owned records together, replacing unread versions. */
export function updateRetainedAnalysisProjectSnapshots(updates: ReadonlyMap<string, unknown>, removals: readonly string[] = []): void {
  const prepared = [...updates].map(([key, value]) => ({ key, value: freeze(value, key), citation: analysisCitationMetadata(value) }));
  for (const key of [...removals, ...updates.keys()]) {
    releaseRetainedCube(key);
    retained.delete(key);
    lazy.delete(key);
    loading.delete(key);
    retainedCitationMetadata.delete(key);
  }
  for (const { key, value, citation } of prepared) {
    retained.set(key, value);
    retainedCitationMetadata.set(key, citation);
  }
  publishAnalysisProjectChange(new Set([...removals, ...updates.keys()]));
}
export function hasRetainedAnalysisProjectSnapshot(key: string): boolean { return retained.has(key) || lazy.has(key); }
export function listRetainedAnalysisProjectSnapshotKeys(prefix: string): string[] {
  return [...new Set([...retained.keys(), ...lazy.keys()])].filter(key => key.startsWith(prefix));
}
export function retainAnalysisOriginalCube(key: string, source: AnalysisOriginalCubeSource, release: () => void): void {
  const { name, sourceRevision, fieldMetadata, bytes, readRange } = source;
  retainAnalysisProjectSnapshot(key, { name, sourceRevision, fieldMetadata, originalBytes: new PagedCubeBytes(bytes, sourceRevision, readRange, release) });
}
export function analysisOriginalFileSnapshot(source: AnalysisOriginalFileSource, release: () => void) {
  const { name, sourceRevision, bytes, readRange } = source;
  return { name, sourceRevision, originalBytes: new PagedCubeBytes(bytes, sourceRevision, readRange, release, name) };
}
export function evictArchivedAnalysisSnapshot(key: string): boolean {
  const entry = lazy.get(key);
  if (!entry?.retainArchive || !retained.has(key)) return false;
  releaseRetainedCube(key);
  retained.delete(key);
  retainedCitationMetadata.delete(key);
  entry.pending = undefined;
  return true;
}
/** Give another analysis or the project book an independent owner of the
 * same original bytes. An unread archive remains a paged reference. */
export function retainAnalysisOriginalCubeAlias(from: string, to: string): boolean {
  if (hasRetainedAnalysisProjectSnapshot(to)) return true;
  const archived = lazy.get(from);
  if (archived) {
    lazy.set(to, { ...archived, pending: undefined });
  } else {
    const value = readAnalysisProjectSnapshot<Omit<AnalysisOriginalCube, 'originalBytes'> & { originalBytes: PagedCubeBytes | Uint8Array }>(from);
    if (!value) return false;
    if (value.originalBytes instanceof PagedCubeBytes) value.originalBytes.retain();
    retained.set(to, value);
    retainedCitationMetadata.set(to, retainedCitationMetadata.get(from));
  }
  publishAnalysisProjectChange([to]);
  return true;
}
const typed = { Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array };
const immutableAnalysisBuffers = new WeakSet<ArrayBufferView>();
/** A producer can transfer a completed grid whose values will never be changed. */
export function retainImmutableAnalysisBuffer(values: Float64Array | Uint8Array): void { immutableAnalysisBuffers.add(values); }
const utf8 = new TextEncoder();
const text = new TextDecoder('utf-8', { fatal: true });
const bad = (path: string, detail: string): never => { throw new Error(`无法完整保存分析结果 ${path}：${detail}`); };
function freeze(value: unknown, path: string, stack = new Set<object>()): unknown {
  if (typeof value === 'function' || typeof value === 'symbol') return bad(path, '存在函数或其他未适配的运行对象。');
  if (!value || typeof value !== 'object') return value;
  if (value instanceof PagedCubeBytes) return value;
  if (stack.has(value)) return bad(path, '存在循环引用。');
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    if (value instanceof DataView) return bad(path, 'DataView尚未适配。');
    if (ArrayBuffer.isView(value) && immutableAnalysisBuffers.has(value)) return value;
    return structuredClone(value);
  }
  stack.add(value);
  try {
    if (value instanceof Map) return new Map([...value].map(([key, item]) => [freeze(key, path, stack), freeze(item, path, stack)]));
    if (value instanceof Set) return new Set([...value].map(item => freeze(item, path, stack)));
    if (Array.isArray(value)) return value.map((item, index) => freeze(item, `${path}[${index}]`, stack));
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return bad(path, `${value.constructor?.name ?? '对象'}尚未适配。`);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, freeze(item, `${path}.${key}`, stack)]));
  } finally { stack.delete(value); }
}

async function encode(value: unknown, writer: ProjectAssetWriter, path: string, stack = new Set<object>()): Promise<Encoded> {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0) ? value : { $sy: 'number', value: Object.is(value, -0) ? '-0' : String(value) };
  if (typeof value === 'undefined') return { $sy: 'undefined' };
  if (typeof value === 'bigint') return { $sy: 'bigint', value: String(value) };
  if (typeof value !== 'object') return bad(path, '存在函数或其他未适配的运行对象。');
  if (stack.has(value)) return bad(path, '存在循环引用。');
  if (value instanceof PagedCubeBytes) {
    if (value.fileName !== undefined) {
      const digest = new VibronicSha256(), parts: Encoded[] = [];
      for (let offset = 0; offset < value.bytes; offset += sourceShardBytes) {
        const length = Math.min(sourceShardBytes, value.bytes - offset);
        const bytes = await value.readRange(offset, length);
        if (bytes.byteLength !== length) throw Error('项目材料原件分片长度与来源不符。');
        digest.update(bytes);
        const { assetId } = await writer.write('sources', value.fileName, bytes);
        parts.push({ $sy:'buffer', type:'Uint8Array', role:'source', assetId, bytes:length });
      }
      if (digest.digest() !== value.sha256) throw Error('项目材料原件内容已改变。');
      return { $sy:'paged-original', bytes:value.bytes, parts };
    }
    let assetId: string;
    if (writer.writeRange) {
      ({ assetId } = await writer.writeRange('sources', 'original-cube.bin', value));
    } else {
      const bytes = await value.readRange(0, value.bytes);
      if (bytes.byteLength !== value.bytes) throw new Error('项目 Cube 原件长度与索引不符。');
      ({ assetId } = await writer.write('sources', 'original-cube.bin', bytes));
    }
    return { $sy: 'buffer', type: 'Uint8Array', assetId, bytes: value.bytes, role: 'source' };
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    if (value instanceof DataView) return bad(path, 'DataView尚未适配。');
    const name = value instanceof ArrayBuffer ? 'ArrayBuffer' : value.constructor.name;
    if (name !== 'ArrayBuffer' && !Object.hasOwn(typed, name)) return bad(path, '未知类型化数组。');
    const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    const { assetId } = await writer.write(path.endsWith('.originalBytes') ? 'sources' : 'results', path.endsWith('.originalBytes') ? 'original-cube.bin' : 'analysis-grid.bin', bytes);
    return { $sy: 'buffer', type: name, assetId, bytes: bytes.byteLength, role: path.endsWith('.originalBytes') ? 'source' : 'grid',
      ...(ArrayBuffer.isView(value) && immutableAnalysisBuffers.has(value) ? { immutable: true } : {}) };
  }
  stack.add(value);
  try {
    if (Array.isArray(value)) return { $sy: 'array', values: await Promise.all(value.map((item, index) => encode(item, writer, `${path}[${index}]`, new Set(stack)))) };
    if (value instanceof Map) return { $sy: 'map', values: await Promise.all([...value].map(async ([key, item], index) => [await encode(key, writer, `${path}.key${index}`, new Set(stack)), await encode(item, writer, `${path}.value${index}`, new Set(stack))])) };
    if (value instanceof Set) return { $sy: 'set', values: await Promise.all([...value].map((item, index) => encode(item, writer, `${path}.set${index}`, new Set(stack)))) };
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return bad(path, `${value.constructor?.name ?? '对象'}尚未适配。`);
    return { $sy: 'object', values: await Promise.all(Object.entries(value).map(async ([key, item]) => [key, await encode(item, writer, `${path}.${key}`, new Set(stack))])) };
  } finally { stack.delete(value); }
}
type SharedAnalysisGrid = Float64Array | Uint8Array;
const sharedAnalysisGrids = new WeakMap<ProjectAssetReader, Map<string, WeakRef<SharedAnalysisGrid> | Promise<SharedAnalysisGrid>>>();
async function readAnalysisGridBuffer(reader: ProjectAssetReader, assetId: string, length: number, type: Encoded | undefined, role: Encoded | undefined, pageBytes = 64 * 1024): Promise<ArrayBufferLike> {
  if (reader.readRange && length > 0 && role === 'grid') {
    const buffer = type === 'Float64Array' && globalThis.crossOriginIsolated && typeof SharedArrayBuffer === 'function'
      ? new SharedArrayBuffer(length) : new ArrayBuffer(length);
    const output = new Uint8Array(buffer);
    for (let offset = 0; offset < length; offset += pageBytes) {
      const size = Math.min(pageBytes, length - offset), page = await reader.readRange(assetId, offset, size, length);
      if (page.byteLength !== size) throw new Error('项目分析格点分页长度不符。');
      output.set(page, offset);
    }
    return buffer;
  }
  const bytes = await reader.read(assetId);
  if (bytes.byteLength !== length) throw new Error('项目分析格点字节长度不符。');
  return bytes.slice().buffer;
}
function decodeSharedAnalysisGrid(reader: ProjectAssetReader, assetId: string, length: number, type: 'Float64Array' | 'Uint8Array'): Promise<SharedAnalysisGrid> {
  let entries = sharedAnalysisGrids.get(reader);
  if (!entries) { entries = new Map(); sharedAnalysisGrids.set(reader, entries); }
  const key = JSON.stringify([assetId, length, type]), cached = entries.get(key);
  if (cached instanceof Promise) return cached;
  const shared = cached?.deref();
  if (shared) return Promise.resolve(shared);
  const index = entries;
  const pending = readAnalysisGridBuffer(reader, assetId, length, type, 'grid', PROJECT_CHUNK_BYTES).then(buffer => {
    if (type === 'Float64Array' && length % Float64Array.BYTES_PER_ELEMENT) throw new Error('项目分析格点类型或长度无效。');
    const grid = type === 'Float64Array' ? new Float64Array(buffer) : new Uint8Array(buffer);
    retainImmutableAnalysisBuffer(grid);
    index.set(key, new WeakRef(grid));
    return grid;
  }).catch(error => { index.delete(key); throw error; });
  index.set(key, pending);
  return pending;
}
async function decode(value: Encoded, reader: ProjectAssetReader): Promise<unknown> {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) throw new Error('项目分析数组索引无效。');
  if (value.$sy === 'undefined') return undefined;
  if (value.$sy === 'number') return value.value === '-0' ? -0 : Number(value.value);
  if (value.$sy === 'bigint') return BigInt(value.value as string);
  if (value.$sy === 'buffer') {
    const assetId=value.assetId as string, length=value.bytes;
    if(typeof length!=='number'||!Number.isSafeInteger(length)||length<0)throw new Error('项目分析格点字节长度无效。');
    if (value.role === 'grid' && value.immutable === true && (value.type === 'Float64Array' || value.type === 'Uint8Array'))
      return decodeSharedAnalysisGrid(reader, assetId, length, value.type);
    const buffer = await readAnalysisGridBuffer(reader, assetId, length, value.type, value.role);
    if (value.type === 'ArrayBuffer') return buffer;
    const ctor = typed[value.type as keyof typeof typed];
    if (!ctor || buffer.byteLength % ctor.BYTES_PER_ELEMENT) throw new Error('项目分析格点类型或长度无效。');
    if (!(buffer instanceof ArrayBuffer)) return new Float64Array(buffer);
    return new ctor(buffer);
  }
  if (!Array.isArray(value.values)) throw new Error('项目分析结果索引无效。');
  if (value.$sy === 'array' || value.$sy === 'set') {
    const entries = await Promise.all(value.values.map(item => decode(item, reader)));
    return value.$sy === 'array' ? entries : new Set(entries);
  }
  if (value.$sy === 'map' || value.$sy === 'object') {
    const entries = await Promise.all(value.values.map(async pair => {
      if (!Array.isArray(pair) || pair.length !== 2) throw new Error('项目分析键值索引无效。');
      return [value.$sy === 'map' ? await decode(pair[0], reader) : pair[0], await decode(pair[1], reader)] as [string, unknown];
    }));
    return value.$sy === 'map' ? new Map(entries) : Object.fromEntries(entries);
  }
  throw new Error('未知项目分析数据类型。');
}

export function readAnalysisProjectSnapshot<T>(key: string): T | undefined {
  const value = retained.get(key);
  if (value instanceof Promise) return undefined;
  return value as T | undefined;
}
async function load(key: string, retainArchive = false): Promise<unknown> {
  const entry = lazy.get(key);
  if (!entry) return retained.get(key);
  if (retainArchive) entry.retainArchive = true;
  if (entry.pending) return entry.pending;
  const pending = trackAnalysisPromise((async () => {
    const value = await decode(JSON.parse(text.decode(await entry.reader.read(entry.assetId))) as Encoded, entry.reader);
    markRestored(value);
    if (lazy.get(key) === entry) {
      retained.set(key, value);
      if(entry.citationMetadata!==undefined)retainedCitationMetadata.set(key,decodeCitationMetadata(entry.citationMetadata as Encoded));
      if (!entry.retainArchive) lazy.delete(key);
    }
    return value;
  })());
  entry.pending = pending;
  void pending.catch(() => {
    if (lazy.get(key) === entry && entry.pending === pending) entry.pending = undefined;
  });
  return pending;
}
export async function loadAnalysisProjectSnapshot<T>(key: string): Promise<T | undefined> { return await load(key) as T | undefined; }
/** This consumer keeps exact decoded science immutable. Retain the serialized
 * asset closure for an unchanged same-project save, even after a grid is viewed. */
export async function loadImmutableAnalysisProjectSnapshot<T>(key: string): Promise<T | undefined> { return await load(key, true) as T | undefined; }

type OriginalFileMetadata = Pick<AnalysisOriginalFileSource,'name'|'sourceRevision'> & Partial<Pick<AnalysisOriginalCubeSource,'fieldMetadata'>>;
type OpenedOriginalFile = AnalysisOriginalFileSource & OriginalFileMetadata;
/** Read an archived original in bounded ranges without materializing the payload. */
export async function openAnalysisOriginalFile(key: string): Promise<OpenedOriginalFile | undefined> {
  const entry = lazy.get(key);
  if (!entry) {
    const value = await retained.get(key) as (OriginalFileMetadata & { originalBytes: PagedCubeBytes | Uint8Array }) | undefined;
    if (!value) return undefined;
    const { originalBytes, ...metadata } = value;
    if (originalBytes instanceof PagedCubeBytes) return { ...metadata, bytes: originalBytes.bytes, readRange: originalBytes.readRange };
    if (!(originalBytes instanceof Uint8Array)) throw new Error('项目原始来源字段无效。');
    return { ...metadata, bytes: originalBytes.byteLength, readRange: async (offset,length) => originalBytes.subarray(offset, offset + length) };
  }
  const encoded = JSON.parse(text.decode(await entry.reader.read(entry.assetId))) as Encoded;
  if (!encoded || typeof encoded !== 'object' || Array.isArray(encoded) || encoded.$sy !== 'object' || !Array.isArray(encoded.values)) throw new Error('项目原始来源索引无效。');
  const values = encoded.values as [string, Encoded][];
  const original = values.find(([key]) => key === 'originalBytes')?.[1];
  if (!original || typeof original !== 'object' || Array.isArray(original) || typeof original.bytes !== 'number'
    || !Number.isSafeInteger(original.bytes) || original.bytes < 0) throw new Error('项目原件引用无效。');
  const { bytes } = original;
  const entries = original.$sy === 'paged-original' && Array.isArray(original.parts) ? original.parts : [original];
  let total = 0;
  const segments = entries.map(part => {
    if (!part || typeof part !== 'object' || Array.isArray(part) || part.$sy !== 'buffer' || part.type !== 'Uint8Array'
      || typeof part.assetId !== 'string' || typeof part.bytes !== 'number' || !Number.isSafeInteger(part.bytes) || part.bytes <= 0)
      throw Error('项目原件分片引用无效。');
    const offset = total;
    total += part.bytes;
    return { assetId:part.assetId, bytes:part.bytes, offset };
  });
  if (total !== bytes) throw Error('项目原件分片总长度不一致。');
  const metadata = await decode({ ...encoded, values: values.filter(([key]) => key !== 'originalBytes') }, entry.reader) as OriginalFileMetadata;
  const current = () => { if (lazy.get(key) !== entry) throw Error('项目原件所属快照已更改。'); };
  current();
  return { ...metadata, bytes, async readRange(offset, length) {
    current();
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || length > bytes - offset)
      throw Error('项目原件读取范围无效。');
    const end = offset + length;
    let output: Uint8Array | undefined;
    for (const part of segments) {
      const from = Math.max(offset, part.offset), to = Math.min(end, part.offset + part.bytes);
      if (from >= to) continue;
      const start = from - part.offset, size = to - from;
      if (entry.reader.readRange) {
        for (let cursor = 0; cursor < size; cursor += PROJECT_CHUNK_BYTES) {
          const pageLength = Math.min(PROJECT_CHUNK_BYTES, size - cursor);
          const page = await entry.reader.readRange(part.assetId,start + cursor,pageLength,part.bytes);
          current();
          if (page.byteLength !== pageLength) throw Error('项目原件分片分页不完整。');
          if (pageLength === length) return page;
          (output ??= new Uint8Array(length)).set(page,from - offset + cursor);
        }
      } else {
        const content = await entry.reader.read(part.assetId);
        current();
        if (content.byteLength !== part.bytes) throw Error('项目原件分片长度不一致。');
        const selected = content.subarray(start,start + size);
        if (size === length) return selected;
        (output ??= new Uint8Array(length)).set(selected,from - offset);
      }
    }
    return output ?? new Uint8Array(length);
  } };
}
export async function openAnalysisOriginalCube(key: string): Promise<AnalysisOriginalCubeSource | undefined> {
  const source = await openAnalysisOriginalFile(key);
  if (!source) return undefined;
  if (!source.fieldMetadata) throw Error('项目 Cube 原来源缺少场元数据。');
  return { ...source, fieldMetadata:source.fieldMetadata };
}

/** Share the committed archive with an unchanged live entry. Publication is
 * deferred until the project writer committed, so failed saves cannot evict it. */
export function prepareAnalysisArchiveAdoption(reader: ProjectAssetReader, include: (key: string) => boolean) {
  const generation = getAnalysisProjectGeneration();
  const live = new Map([...retained].filter(([key]) => include(key)));
  return (dto: AnalysisProjectState) => {
    if (getAnalysisProjectGeneration() !== generation) return;
    for (const row of dto.entries) {
      if (!live.has(row.key) || retained.get(row.key) !== live.get(row.key) || lazy.has(row.key)) continue;
      lazy.set(row.key, { ...row, reader, retainArchive: true, pending: Promise.resolve(live.get(row.key)) });
    }
  };
}
function decodeCitationMetadata(value:Encoded):unknown {
 if(!value||typeof value!=='object')return value;if(Array.isArray(value))return value.map(decodeCitationMetadata);
 if(value.$sy==='buffer'||value.$sy==='undefined')return undefined;if(value.$sy==='number')return Number(value.value);
 if(value.$sy==='array'||value.$sy==='set')return (value.values as Encoded[]).map(decodeCitationMetadata);
 if(value.$sy==='object'||value.$sy==='map'){
  const skip=new Set(['values','coordinates','originalBytes','grid','mask','rawArtifacts']),empty=new Set(['atoms','bonds','vertices','pairs','frontier','points','bins','metrics','integrals']);
  const pairs=(value.values as Encoded[][]).filter(pair=>value.$sy==='map'||!skip.has(String(pair[0]))).map(pair=>[value.$sy==='map'?decodeCitationMetadata(pair[0]):pair[0],value.$sy==='object'&&empty.has(String(pair[0]))?[]:decodeCitationMetadata(pair[1])]);
  return value.$sy==='map'?new Map(pairs as [unknown,unknown][]):Object.fromEntries(pairs as [string,unknown][]);
 }
 return undefined;
}
/** Bibliography inspection decodes only saved JSON metadata. Buffer assets are
 * deliberately not read, and no owner restoration or scientific task is run. */
export async function captureAnalysisCitationSnapshots(): Promise<{key:string;snapshot:unknown;warning?:string}[]> {
  const withLegacyOwner=(key:string,snapshot:unknown)=>{if(snapshot&&typeof snapshot==='object'&&'citationOwner'in snapshot)return snapshot;try{if(key.startsWith('analysis-panel:')){const parts=JSON.parse(key.slice('analysis-panel:'.length));return {citationOwner:{analysisId:parts[1],sourceId:parts[3],sourceRevision:parts[4]??parts[3]},citationData:snapshot};}if(key.startsWith('controls:')){const parts=JSON.parse(key.slice(key.indexOf('[')));if(typeof parts[9]==='string')return {citationOwner:{sourceId:parts[0],sourceRevision:parts[1],documentId:parts[2]??undefined,analysisId:parts[9]},citationData:snapshot};}}catch{/* Unsupported old keys do not establish an owner. */}return snapshot;};
  const metadata=decodeCitationMetadata;
  const result:{key:string;snapshot:unknown;warning?:string}[]=[];
  for (const key of new Set([...retained.keys(),...lazy.keys(),...owners.keys()])) {
    const entry=lazy.get(key);
    if(entry){result.push({key,snapshot:withLegacyOwner(key,entry.citationMetadata!==undefined?metadata(entry.citationMetadata as Encoded):metadata(JSON.parse(text.decode(await entry.reader.read(entry.assetId))) as Encoded))});continue;}
    const owner=owners.get(key);
    if(owner){if(owner.citationMetadata)result.push({key,snapshot:analysisCitationMetadata(owner.citationMetadata())});else result.push({key,snapshot:null,warning:`分析条目尚无只读引用元数据适配：${key}`});}
    else result.push({key,snapshot:withLegacyOwner(key,retainedCitationMetadata.has(key)?retainedCitationMetadata.get(key):analysisCitationMetadata(await retained.get(key)))});
  }
  return result;
}
/** Activation is a live view lease, never scientific identity. Rebind only an
 * exact source/job/frame/document match; unrelated cached frames stay intact. */
export function rebindAnalysisContext<T>(value: T, context: SurfaceContext): T {
  const visit = (part: unknown): unknown => {
    if (!part || typeof part !== 'object' || ArrayBuffer.isView(part) || part instanceof ArrayBuffer) return part;
    if (part instanceof Map) return new Map([...part].map(([key, item]) => [key, visit(item)]));
    if (part instanceof Set) return new Set([...part].map(visit));
    if (Array.isArray(part)) return part.map(visit);
    const record = part as Record<string, unknown>;
    const keys = ['sourceId', 'sourceRevision', 'jobIndex', 'sourceFrameIndex', 'generation', 'documentId', 'documentRevision'] as const;
    const matches = 'activationEpoch' in record && keys.every(key => record[key] === context[key]);
    const result = Object.fromEntries(Object.entries(record).map(([key, item]) => [key, matches && key === 'activationEpoch' ? context.activationEpoch : visit(item)]));
    if (restoredData.has(part)) restoredData.add(result);
    return result;
  };
  return visit(value) as T;
}
export function registerAnalysisProjectSnapshot(key: string, owner: Owner): () => void {
  if (!key || owners.has(key)) throw new Error(`分析结果保存owner重复：${key}`);
  const saved = retained.get(key);
  if (saved !== undefined && !(saved instanceof Promise)) owner.restore?.(saved);
  owners.set(key, owner);
  if (!lazy.has(key) && saved === undefined) notifyAnalysisProjectStateChanged();
  if (lazy.has(key) || saved instanceof Promise) {
    const pending = trackAnalysisPromise(load(key).then(value => { if (owners.get(key) === owner) owner.restore?.(value); }));
    loading.set(key, pending);
    void pending.then(() => { if (loading.get(key) === pending) loading.delete(key); }, error => owner.onError?.(error instanceof Error ? error.message : String(error)));
  }
  return () => {
    if (owners.get(key) !== owner) return;
    if(owner.citationMetadata)retainedCitationMetadata.set(key,analysisCitationMetadata(owner.citationMetadata()));
    if (!loading.has(key) && !lazy.has(key)) {
      try {
        // A replacement view has a new native lease, just like a reopened project.
        const retain = (snapshot: unknown) => markRestoredAnalysisData(freeze(snapshot, key));
        const value = owner.capture();
        if (value instanceof Promise) {
          const pending = trackAnalysisPromise(value.then(retain)); retained.set(key, pending);
          void pending.then(snapshot => { if (retained.get(key) === pending) retained.set(key, snapshot); }, error => owner.onError?.(error instanceof Error ? error.message : String(error)));
        } else retained.set(key, retain(value));
      } catch (error) { const failed = trackAnalysisPromise(Promise.reject(error)); void failed.catch(() => {}); retained.set(key, failed); owner.onError?.(error instanceof Error ? error.message : String(error)); }
    }
    owners.delete(key);
  };
}
/** Capture must exclude transient request/progress/hover and include every
 * completed numeric result and scientific field, including node masks. */
export function useAnalysisProjectSnapshot<T>(key: string, capture: () => T | Promise<T>, restore: (value: T) => void, onError?: (message: string) => void, citationMetadata?:()=>unknown): void {
  const citationOwner=useContext(AnalysisCitationContext);
  const latest = useMemo(() => ({ current: { capture, restore, onError,citationMetadata,citationOwner } }), [key]); latest.current = { capture, restore, onError,citationMetadata,citationOwner };
  useEffect(() => registerAnalysisProjectSnapshot(key, { capture: () => latest.current.capture(), ...(citationMetadata?{citationMetadata:()=>analysisCitationMetadata(latest.current.citationMetadata!(),latest.current.citationOwner)}:{}),restore: value => latest.current.restore(value as T), onError: message => latest.current.onError?.(message) }), [key,latest,Boolean(citationMetadata)]);
}
export function forgetAnalysisProjectSnapshots(prefix?: string): void {
  if (prefix === undefined) analysisGeneration++;
  const changed = prefix === undefined ? 'all' : listRetainedAnalysisProjectSnapshotKeys(prefix);
  for(const key of retainedCitationMetadata.keys())if(prefix===undefined||key.startsWith(prefix))retainedCitationMetadata.delete(key);
  for (const key of owners.keys()) if (prefix === undefined || key.startsWith(prefix)) owners.delete(key);
  for (const key of retained.keys()) if (prefix === undefined || key.startsWith(prefix)) { releaseRetainedCube(key); retained.delete(key); }
  for (const key of lazy.keys()) if (prefix === undefined || key.startsWith(prefix)) lazy.delete(key);
  for (const key of loading.keys()) if (prefix === undefined || key.startsWith(prefix)) loading.delete(key);
  publishAnalysisProjectChange(changed);
}
/** Source-only orbital/charge entries can be shared by two documents. Main
 * supplies still-live source IDs so closing one consumer retains shared data. */
const analysisOwnerTokens=new WeakMap<object,number>();let analysisOwnerSerial=0;
export function describeAnalysisProjectDocument(documentId:string,sourceIds:readonly string[]=[]):{revision:string;hasData:boolean;busy:boolean;labels:string[]}{
  const quotedDocument=JSON.stringify(documentId),sources=sourceIds.map(id=>JSON.stringify(id));
  const keys=[...new Set([...owners.keys(),...retained.keys(),...lazy.keys(),...loading.keys()])].filter(key=>key.includes(quotedDocument)||sources.some(source=>key.includes(source))).sort();
  const token=(value:unknown):unknown=>{if(!value||typeof value!=='object')return value;let id=analysisOwnerTokens.get(value);if(!id){id=++analysisOwnerSerial;analysisOwnerTokens.set(value,id);}return id;};
  const busy=keys.some(key=>[loading.get(key),retained.get(key),lazy.get(key)?.pending].some(value=>value instanceof Promise&&!settledAnalysisPromises.has(value)));
  return{revision:JSON.stringify([analysisRevision,keys.map(key=>[key,token(owners.get(key)),token(retained.get(key)),token(lazy.get(key)),token(loading.get(key))])]),hasData:keys.length>0,busy,labels:keys.length?['已保存或已挂载的分析内容']:[]};
}
export function forgetAnalysisProjectDocument(documentId: string, sourceIds: readonly string[] = [], stillLiveSourceIds: readonly string[] = []): void {
  const quotedDocument = JSON.stringify(documentId), sources = sourceIds.filter(id => !stillLiveSourceIds.includes(id)).map(id => JSON.stringify(id));
  const keys = new Set([...owners.keys(), ...retained.keys(), ...lazy.keys()]);
  const changed: string[] = [];
  const documentBound=(key:string)=>{
    try{const start=key.indexOf('[');if(start<0)return false;const parts=JSON.parse(key.slice(start));if(!Array.isArray(parts))return false;
      return(key.startsWith('controls:')?parts[2]:['cube-source:','cube-candidate:','surface-family:','excitation-selection:','postprocess-plot-windows:','hirshfeld:','analysis-panel:'].some(prefix=>key.startsWith(prefix))?parts[0]:undefined)===documentId;
    }catch{return false;}
  };
  for (const key of keys) if (documentBound(key) || !stillLiveSourceIds.includes(documentId)&&key.includes(quotedDocument) || sources.some(source => key.includes(source))) {
    changed.push(key);
    releaseRetainedCube(key);
    owners.delete(key); retained.delete(key); lazy.delete(key); loading.delete(key);
    retainedCitationMetadata.delete(key);
  }
  publishAnalysisProjectChange(changed);
}
export interface AnalysisProjectSaveProjection {
  include(key: string): boolean;
  overrides: ReadonlyMap<string, unknown>;
}
export async function captureAnalysisProjectState(writer: ProjectAssetWriter, options: {
  reuse?: boolean; scope?: AnalysisProjectScope; projection?: AnalysisProjectSaveProjection | (() => AnalysisProjectSaveProjection | undefined);
} = {}): Promise<AnalysisProjectState> {
  const projectionForSave = () => typeof options.projection === 'function' ? options.projection() : options.projection;
  let projection = projectionForSave();
  const included = (key: string) => (!options.scope || analysisProjectEntryInScope(key, options.scope)) && (!projection || projection.include(key));
  // Freeze every owner before the first asset write, so later UI updates cannot
  // mix source revisions or half-completed numeric buffers into this generation.
  const pendingReads = [...loading].filter(([key]) => included(key));
  if (pendingReads.length) await Promise.all(pendingReads.map(async ([key, pending]) => {
    try { await pending; } catch (error) {
      // A failed partial read does not authorize replacing an existing object
      // with its empty UI defaults. Keep the immutable old entry in this root.
      if (!options.reuse || !lazy.has(key)) throw error;
    }
  }));
  if (pendingReads.length) projection = projectionForSave();
  // Viewing a saved result moves it from lazy to retained while the writer is
  // awaiting IO. Capture both sets together so that move cannot omit an entry.
  const archived = new Map([...lazy].filter(([key]) => included(key)));
  const values = new Map([...retained].filter(([key]) => included(key)));
  if (options.reuse) for (const key of archived.keys()) values.delete(key);
  for (const [key, owner] of owners) if (included(key) && (!options.reuse || !archived.has(key))) values.set(key, owner.capture());
  for (const [key, value] of projection?.overrides ?? []) if (included(key)) values.set(key, value);
  const originalOwners = new Set<PagedCubeBytes>();
  for (const value of values.values()) {
    const original = (value as {originalBytes?: unknown} | null | undefined)?.originalBytes;
    if (original instanceof PagedCubeBytes && !originalOwners.has(original)) {
      original.retain();
      originalOwners.add(original);
    }
  }
  try {
    const frozen = await Promise.all([...values].map(async ([key, value]) => [key, freeze(await value, key)] as const));
    const entries: AnalysisProjectState['entries'] = [];
    const uploads = new WeakMap<ArrayBufferLike, Map<string, Promise<{assetId: string}>>>();
    const trackedWriter = (references: Set<string>): ProjectAssetWriter => ({ async write(category, name, bytes) {
      if (typeof bytes === 'string') {
        const result = await writer.write(category, name, bytes);
        references.add(result.assetId);
        return result;
      }
      let ranges = uploads.get(bytes.buffer);
      if (!ranges) { ranges = new Map(); uploads.set(bytes.buffer, ranges); }
      const range = JSON.stringify([category, bytes.byteOffset, bytes.byteLength]);
      const existing = ranges.get(range);
      const pending = existing ?? writer.write(category, name, bytes);
      if (!existing) ranges.set(range, pending);
      const result = await pending;
      references.add(result.assetId);
      return result;
    }, ...(writer.writeRange ? { async writeRange(category, name, source) {
      const result = await writer.writeRange!(category, name, source); references.add(result.assetId); return result;
    } } : {}) });
    for (const [key, value] of frozen) {
      const references = new Set<string>(), target = trackedWriter(references);
      const encoded = await encode(value, target, key);
      const owner=owners.get(key),citation=projection?.overrides.has(key)?analysisCitationMetadata(value):owner?.citationMetadata?owner.citationMetadata():retainedCitationMetadata.get(key)??analysisCitationMetadata(value);
      entries.push({ key, citationMetadata:await encode(analysisCitationMetadata(citation),target,`${key}:citation-metadata`),...(await target.write('results', 'analysis-state.json', utf8.encode(JSON.stringify(encoded)))), assetReferences: [...references] });
    }
    // Untouched entries are copied as encoded assets, without allocating their
    // scientific grids. This also makes Save As self-contained in the new root.
    const copy = async (encoded: Encoded, reader: ProjectAssetReader, target: ProjectAssetWriter): Promise<Encoded> => {
      if (!encoded || typeof encoded !== 'object') return encoded;
      if (Array.isArray(encoded)) {
        const values = [];
        for (const item of encoded) values.push(await copy(item, reader, target));
        return values;
      }
      if (encoded.$sy === 'buffer') {
        const { assetId, bytes, role } = encoded;
        if (typeof assetId !== 'string' || typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) throw new Error('项目分析格点引用无效。');
        const category = role === 'source' ? 'sources' : 'results', name = role === 'source' ? 'original-cube.bin' : 'analysis-grid.bin';
        if (reader.readRange && target.writeRange && /^[a-f0-9]{64}$/.test(assetId)) {
          return { ...encoded, ...(await target.writeRange(category, name, { bytes, sha256: assetId,
            readRange: (offset, length) => reader.readRange!(assetId, offset, length, bytes) })) };
        }
        const complete = await reader.read(assetId);
        if (complete.byteLength !== bytes) throw new Error('项目分析格点字节长度不符。');
        return { ...encoded, ...(await target.write(category, name, complete)) };
      }
      const values: [string, Encoded][] = [];
      for (const [key, item] of Object.entries(encoded)) values.push([key, await copy(item, reader, target)]);
      return Object.fromEntries(values);
    };
    let preserveUnlistedAssets = false;
    for (const [key, entry] of archived) if (!values.has(key)) {
      if (options.reuse) {
        entries.push({ key, assetId: entry.assetId,...(entry.citationMetadata!==undefined?{citationMetadata:entry.citationMetadata}:{}), ...(entry.assetReferences ? { assetReferences: [...entry.assetReferences] } : {}) });
        if (!entry.assetReferences) preserveUnlistedAssets = true;
        continue;
      }
      const references = new Set<string>(), target = trackedWriter(references);
      const encoded = JSON.parse(text.decode(await entry.reader.read(entry.assetId))) as Encoded;
      entries.push({ key, ...(entry.citationMetadata!==undefined?{citationMetadata:entry.citationMetadata}:{}),...(await target.write('results', 'analysis-state.json', utf8.encode(JSON.stringify(await copy(encoded, entry.reader, target))))), assetReferences: [...references] });
    }
    return { schema: 1, entries, ...(preserveUnlistedAssets ? { preserveUnlistedAssets: true as const } : {}) };
  } finally {
    for (const original of originalOwners) original.release();
  }
}
/** Call before mounting restored documents. This only reads saved data; no
 * native session, worker, mesh or scientific command is created. */
type AnalysisRestoreOptions = { additive?: boolean; scope?: AnalysisProjectScope; transform?(value: unknown): unknown; transformCitation?(value: unknown): unknown; onInvalidEntry?(key: string, error: unknown): void };
export function prepareAnalysisProjectRestore(dto: AnalysisProjectState, reader: ProjectAssetReader, options: AnalysisRestoreOptions = {}) {
  if (dto?.schema !== 1 || !Array.isArray(dto.entries)) throw new Error('不支持的项目分析结果版本。');
  const next = new Map<string, { assetId: string; citationMetadata?:unknown; assetReferences?: string[]; reader: ProjectAssetReader }>();
  const conflicting = new Set<string>();
  for (const entry of dto.entries) {
    try {
      if (typeof entry?.key !== 'string' || !entry.key) throw new Error('项目分析结果身份无效。');
      if (options.scope && !analysisProjectEntryInScope(entry.key, options.scope)) continue;
      if (next.has(entry.key) || conflicting.has(entry.key)) { next.delete(entry.key);conflicting.add(entry.key);throw new Error('项目分析结果身份重复。'); }
      if (typeof entry.assetId !== 'string' || !entry.assetId) throw new Error('项目分析结果资产身份无效。');
      if (entry.assetReferences !== undefined && (!Array.isArray(entry.assetReferences) || entry.assetReferences.some(id => typeof id !== 'string' || !id))) throw new Error('项目分析资产依赖索引无效。');
      next.set(entry.key, { assetId: entry.assetId, reader,...(entry.citationMetadata!==undefined?{citationMetadata:entry.citationMetadata}:{}), ...(entry.assetReferences ? { assetReferences: [...new Set([...entry.assetReferences, entry.assetId])] } : {}) });
    } catch (error) { if(!options.additive)throw error;options.onInvalidEntry?.(entry?.key,error); }
  }
  return async function publishAnalysisProjectRestore() {
    if (!options.additive) { analysisGeneration++; for (const key of retained.keys()) releaseRetainedCube(key); retained.clear();retainedCitationMetadata.clear(); lazy.clear(); loading.clear(); }
    for (const [key, value] of next) {
      if (options.additive) {
        try { const decoded = await decode(JSON.parse(text.decode(await value.reader.read(value.assetId))) as Encoded, value.reader); const restored = options.transform ? options.transform(decoded) : decoded; markRestored(restored); releaseRetainedCube(key); retained.set(key, restored); }
        catch (error) { options.onInvalidEntry?.(key, error); next.delete(key); continue; }
        retainedCitationMetadata.delete(key);if(value.citationMetadata!==undefined){const citation=decodeCitationMetadata(value.citationMetadata as Encoded);retainedCitationMetadata.set(key,options.transformCitation?options.transformCitation(citation):citation);}loading.delete(key); lazy.delete(key); continue;
      }
      lazy.set(key, value);
    }
    for (const [key, owner] of owners) if (next.has(key)) {
      const pending = load(key).then(value => { if (owners.get(key) === owner) owner.restore?.(value); }); loading.set(key, pending);
      void pending.then(() => { if (loading.get(key) === pending) loading.delete(key); }, error => owner.onError?.(error instanceof Error ? error.message : String(error)));
    }
    publishAnalysisProjectChange(options.additive ? next.keys() : 'all');
  };
}
export async function restoreAnalysisProjectState(dto: AnalysisProjectState, reader: ProjectAssetReader, options: AnalysisRestoreOptions = {}): Promise<void> {
  await prepareAnalysisProjectRestore(dto, reader, options)();
}

/** Export saved scientific grids directly. The companion records physical
 * units/domain; a restricted node mask is never presented as a full-grid field. */
export function analysisProjectCubeArtifacts(field: { grid: SurfaceGrid; atoms: readonly CubeAtom[]; values: Float64Array; valueUnit: string | null; validDomain: SurfaceValidDomain }, label = 'Ester Studio saved scientific field'): { cube: string; metadata: string } {
  const { grid, atoms, values } = field;
  if (grid.ordering !== 'z-fastest' || values.length !== grid.dimensions.reduce((a, b) => a * b, 1) || !values.every(Number.isFinite)) throw new Error('保存格点的数值、尺寸或排序无效，不能导出Cube。');
  const number = (value: number) => { if (!Number.isFinite(value)) throw new Error('Cube包含无效坐标。'); return Object.is(value, -0) ? '-0.0000000000000000e+0' : value.toExponential(16); };
  const rows = [label.replace(/[\r\n]/g, ' '), `valueUnit=${field.valueUnit ?? 'unknown'}; validDomain=${field.validDomain.kind}; see .metadata.json`, `${atoms.length} ${grid.origin.map(number).join(' ')}`];
  grid.axes.forEach((axis, index) => rows.push(`${grid.coordinateUnit === 'angstrom' ? -grid.dimensions[index] : grid.dimensions[index]} ${axis.map(number).join(' ')}`));
  for (const atom of atoms) rows.push(`${atom.atomicNumber} ${number(atom.nuclearCharge)} ${atom.position.map(number).join(' ')}`);
  for (let start = 0; start < values.length; start += 6) rows.push([...values.subarray(start, start + 6)].map(number).join(' '));
  const { values: _values, ...metadata } = field;
  return { cube: rows.join('\n') + '\n', metadata: JSON.stringify({ schema: 'sciyue-saved-grid/v1', ...metadata }, (_key, value) => ArrayBuffer.isView(value) ? Array.from(value as unknown as ArrayLike<number>) : value, 2) };
}
