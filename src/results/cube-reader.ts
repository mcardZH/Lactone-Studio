import type { Vector3 } from '../core/types';
import { CompleteByteLines } from './byte-text-lines';
import { assertResultNotAborted, type ResultInputFile } from './contracts';
import { SCIENTIFIC_NUMBER, scientificRoundingInterval } from './scientific-contracts';
import type { CubeAtom, SurfaceFieldPrecision, SurfaceGrid, SurfaceLengthUnit, SurfaceScalarField, SurfaceValidDomain } from './surface-contracts';

/** Bounds on exact indexing. Allocation failures are reported separately. */
export const CUBE_READ_LIMITS = Object.freeze({ points: Number.MAX_SAFE_INTEGER, bytes: Number.MAX_SAFE_INTEGER, atoms: Number.MAX_SAFE_INTEGER, line: Number.MAX_SAFE_INTEGER });
export class CubeReadError extends Error {
  constructor(readonly code: 'invalid' | 'truncated' | 'multiple-datasets' | 'appended-frames' | 'ambiguous-unit' | 'limit', message: string) { super(message); this.name = 'CubeReadError'; }
}
export interface CubeReadOptions {
  /** Explicit source/user metadata is required for a nonstandard negative-axis
   * header: implementations disagree about its unit convention. No rescaling. */
  coordinateUnit?: SurfaceLengthUnit; coordinateUnitEvidence?: string;
  maxPoints?: number;
  /** Use one shared authoritative field where the renderer can borrow it. */
  sharedValues?: boolean;
}
export interface MolecularCubeHeader {
  comments: [string, string]; grid: SurfaceGrid; atoms: CubeAtom[];
  precision: SurfaceFieldPrecision; datasetId?: number; coordinateUnitEvidence: string;
}
export interface ParsedMolecularCube extends MolecularCubeHeader { values: Float64Array }
export interface CubeDataset {
  /** One-based file order, independent of any producer-provided identifier. */
  ordinal: number;
  id?: number;
  values: Float64Array;
}
export interface CubeDatasetHeader extends Omit<MolecularCubeHeader, 'datasetId'> {
  datasetCount: number;
  datasetIds?: readonly number[];
}
export interface ParsedCubeDatasets extends CubeDatasetHeader { datasets: readonly CubeDataset[] }
export interface CubeDatasetReadOptions extends CubeReadOptions {
  /** Read and validate every token while materializing only these datasets. */
  datasetOrdinals?: readonly number[];
}
const fail = (code: CubeReadError['code'], message: string): never => { throw new CubeReadError(code, message); };
const cubeNumericToken = new RegExp('^' + SCIENTIFIC_NUMBER + '$');
const nonzeroSignificand = /^[^dDeE]*[1-9]/;
// CP2K's E13.5E3 data columns touch when the following field is negative.
// Require the complete native record grammar before splitting a token.
const joinedQuickstepValues = /^[+-]?\d\.\d{5}[EeDd][+-]\d{3}(?:[+-]\d\.\d{5}[EeDd][+-]\d{3})+$/;
function integer(token: string): number {
  if (!/^[+-]?\d+$/.test(token)) return fail('invalid', 'Cube整数头字段无效。');
  const value = Number(token); if (!Number.isSafeInteger(value)) return fail('invalid', 'Cube整数头字段超出安全范围。');
  return value;
}
function number(token: string): number {
  // Tokens here come from nonempty whitespace-delimited records. Number
  // accepts decimal E notation directly, but also accepts nondecimal radix
  // prefixes. Reject those and validate the uncommon Fortran D path.
  if (token.charCodeAt(0) === 48) {
    const prefix = token.charCodeAt(1) | 32;
    if (prefix === 120 || prefix === 98 || prefix === 111) return fail('invalid', 'Cube含非有限、下溢或无效数值。');
  }
  let value = Number(token);
  if (Number.isNaN(value) && cubeNumericToken.test(token)) value = Number(token.replace(/[dD]/, 'e'));
  if (!Number.isFinite(value) || value === 0 && nonzeroSignificand.test(token)) return fail('invalid', 'Cube含非有限、下溢或无效数值。');
  return value;
}
function vector(tokens: string[]): Vector3 { return tokens.map(number) as Vector3; }
function rounding(tokens: string[]): Vector3 { return tokens.map(token => scientificRoundingInterval(token) ?? 0) as Vector3; }
const det = (axes: readonly Vector3[]) => axes[0][0] * (axes[1][1] * axes[2][2] - axes[1][2] * axes[2][1]) - axes[0][1] * (axes[1][0] * axes[2][2] - axes[1][2] * axes[2][0]) + axes[0][2] * (axes[1][0] * axes[2][1] - axes[1][1] * axes[2][0]);

/** Only the header is line-oriented. Scalar fields can have arbitrary record widths. */
class CubeParser {
  private lineNumber = 0;
  private comments: [string, string] = ['', ''];
  private count: number | null = null; private negativeAtoms = false;
  private origin: Vector3 = [0, 0, 0]; private originRounding: Vector3 = [0, 0, 0];
  private axes: Vector3[] = []; private axisRounding: Vector3[] = []; private signedDimensions: number[] = [];
  private atoms: CubeAtom[] = []; private atomRounding: Vector3[] = []; private nuclearRounding: number[] = [];
  private values = new Map<number, Float64Array>(); private singleValues?: Float64Array;
  private points = 0; private filled = 0; private expectedValues = 0;
  private datasetCount = 0; private datasetIds: number[] = [];
  private selected: Set<number> | null = null;
  private unit: SurfaceLengthUnit = 'bohr';
  private pendingLine = ''; private pendingToken = ''; private skipLf = false;
  constructor(private options: CubeDatasetReadOptions, private advanced: boolean) {
    if (options.maxPoints !== undefined && (!Number.isSafeInteger(options.maxPoints) || options.maxPoints < 1)) fail('limit', 'Cube点数预算须为可精确表示的正整数。');
    if (options.coordinateUnit && (!['bohr', 'angstrom'].includes(options.coordinateUnit) || !options.coordinateUnitEvidence?.trim())) fail('ambiguous-unit', '显式Cube空间单位需要来源依据。');
    if (advanced && options.datasetOrdinals !== undefined) {
      if (!options.datasetOrdinals.length || options.datasetOrdinals.some(ordinal => !Number.isSafeInteger(ordinal) || ordinal < 1)) fail('invalid', 'Cube数据集序号须为有效的一基整数。');
      this.selected = new Set(options.datasetOrdinals);
    }
  }
  get headerComplete() { return this.atData && !this.datasetPending; }
  private get atData() { return this.count !== null && this.axes.length === 3 && this.atoms.length === this.count; }
  private get datasetPending() { return this.negativeAtoms && (!this.datasetCount || this.datasetIds.length !== this.datasetCount); }
  private validateDatasetCount(): void {
    if (this.datasetCount < 1) fail('invalid', 'Cube声明的数据集个数须为正整数。');
    if (!this.advanced && this.datasetCount !== 1) fail('multiple-datasets', 'Cube含多个数据集，当前入口需要单标量场。');
    this.expectedValues = this.points * this.datasetCount;
    if (!Number.isSafeInteger(this.expectedValues)) fail('limit', 'Cube声明的总样值数量超出安全整数范围。');
    if (this.selected && [...this.selected].some(ordinal => ordinal > this.datasetCount)) fail('invalid', '所选Cube数据集序号超过文件声明的范围。');
  }
  private headerLine(raw: string): void {
    if (raw.length > CUBE_READ_LIMITS.line) fail('limit', 'Cube单行超过整数表示范围。');
    this.lineNumber++;
    if (this.lineNumber <= 2) { this.comments[this.lineNumber - 1] = raw.replace(/^\uFEFF/, ''); return; }
    const tokens = raw.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) return;
    if (this.count === null) {
      if (tokens.length !== 4 && tokens.length !== 5) fail('invalid', 'Cube原子数/原点头布局未支持。');
      const declared = integer(tokens[0]); this.count = Math.abs(declared); this.negativeAtoms = declared < 0;
      if (!this.advanced && !this.count || this.count > CUBE_READ_LIMITS.atoms) fail('limit', '分子Cube须含真实原子且数量可精确表示。');
      const nval = tokens[4] === undefined ? 1 : integer(tokens[4]);
      if (!this.advanced && nval !== 1) fail('multiple-datasets', 'Cube每点含多个数值，当前入口需要单标量场。');
      if (this.negativeAtoms && nval !== 1) fail('invalid', '含DSET_IDS的Cube须省略NVAL或将其设为1。');
      if (!this.negativeAtoms) {
        this.datasetCount = nval;
        this.validateDatasetCount();
      }
      this.origin = vector(tokens.slice(1, 4)); this.originRounding = rounding(tokens.slice(1, 4)); return;
    }
    if (this.axes.length < 3) {
      if (tokens.length !== 4) fail('invalid', 'Cube仿射步进向量头无效。');
      const dimension = integer(tokens[0]); if (!dimension) fail('invalid', 'Cube方向点数不能为0。');
      this.signedDimensions.push(dimension); this.axes.push(vector(tokens.slice(1))); this.axisRounding.push(rounding(tokens.slice(1)));
      if (this.axes.length === 3) {
        const signs = new Set(this.signedDimensions.map(Math.sign));
        if (signs.size !== 1) fail('ambiguous-unit', 'Cube各方向计数符号冲突；未猜空间单位。');
        if (this.signedDimensions[0] < 0 && !this.options.coordinateUnit) fail('ambiguous-unit', '负方向计数的Cube单位存在格式差异；请明确来源单位。');
        this.unit = this.options.coordinateUnit ?? 'bohr';
        const normalized = this.axes.map(axis => { const norm = Math.hypot(...axis); return axis.map(value => value / norm) as Vector3; });
        if (!normalized.flat().every(Number.isFinite) || det(normalized) === 0) fail('invalid', 'Cube网格仿射矩阵退化。');
        const points = this.signedDimensions.reduce((product, count) => product * Math.abs(count), 1);
        if (!Number.isSafeInteger(points) || points > (this.options.maxPoints ?? CUBE_READ_LIMITS.points)) fail('limit', 'Cube点数超出本次预算或现有传输上限。');
        this.points = points;
        if (!this.negativeAtoms) this.validateDatasetCount();
      }
      return;
    }
    if (tokens.length !== 5) fail('invalid', 'Cube逐原子行须含原子序数、有效核电荷及三个坐标。');
    const z = integer(tokens[0]); if (z < (this.advanced ? 0 : 1) || z > 118) fail('invalid', '当前Cube入口不支持此原子序数。');
    this.atoms.push({ sourceIndex: this.atoms.length + 1, atomicNumber: z, nuclearCharge: number(tokens[1]), position: vector(tokens.slice(2)) });
    this.atomRounding.push(rounding(tokens.slice(2))); this.nuclearRounding.push(scientificRoundingInterval(tokens[1]) ?? 0);
  }
  private scalar(token: string): void {
    if (this.datasetPending) {
      if (!this.datasetCount) {
        this.datasetCount = integer(token);
        this.validateDatasetCount();
      } else {
        this.datasetIds.push(integer(token));
      }
      return;
    }
    if (this.filled >= this.expectedValues) {
      if (this.advanced && token === '-Quickstep-' && this.comments[0].trim() === token) {
        fail('appended-frames', 'CP2K 文件包含多个完整 CUBE 头。');
      }
      fail('invalid', 'Cube数值多于网格和数据集声明。');
    }
    if (token.length >= 25 && this.comments[0].trim() === '-Quickstep-' && joinedQuickstepValues.test(token)) {
      for (const field of token.split(/(?=[+-]\d\.)/)) this.scalar(field);
      return;
    }
    const value = number(token);
    const offset = this.filled++;
    if (this.datasetCount === 1) {
      this.singleValues ??= this.allocateValues(1);
      this.singleValues[offset] = value;
      return;
    }
    const ordinal = offset % this.datasetCount + 1;
    if (this.selected && !this.selected.has(ordinal)) return;
    const target = this.values.get(ordinal) ?? this.allocateValues(ordinal);
    target[Math.floor(offset / this.datasetCount)] = value;
  }
  private allocateValues(ordinal: number): Float64Array {
    try {
      const target = this.options.sharedValues && typeof SharedArrayBuffer === 'function'
        ? new Float64Array(new SharedArrayBuffer(this.points * Float64Array.BYTES_PER_ELEMENT)) : new Float64Array(this.points);
      this.values.set(ordinal, target);
      return target;
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      return fail('limit', '无法分配完整精度的 Cube 数组，原始来源仍保留。');
    }
  }
  push(part: string, headerOnly: boolean, final = false): void {
    if (!this.atData) {
      if (this.skipLf && part.length) { if (part.startsWith('\n')) part = part.slice(1); this.skipLf = false; }
      const lineEnd = /\r\n|[\r\n]/g;
      while (!this.atData) {
        const start = lineEnd.lastIndex, end = lineEnd.exec(part);
        if (!end) {
          this.pendingLine += part.slice(start);
          if (final && this.pendingLine) this.headerLine(this.pendingLine);
          return;
        }
        this.headerLine(this.pendingLine + part.slice(start, end.index));
        this.pendingLine = '';
        if (end[0] === '\r' && lineEnd.lastIndex === part.length) this.skipLf = true;
      }
      part = part.slice(lineEnd.lastIndex);
    }
    if (headerOnly && this.headerComplete) return;
    const text = this.pendingToken + part;
    this.pendingToken = '';
    for (const match of text.matchAll(/\S+/g)) {
      const token = match[0];
      if (!final && match.index + token.length === text.length) { this.pendingToken = token; break; }
      this.scalar(token);
      if (headerOnly && this.headerComplete) return;
    }
  }
  datasetHeader(): CubeDatasetHeader {
    if (!this.headerComplete) return fail('truncated', 'Cube头部或原子记录截断。');
    return { comments: this.comments, grid: { coordinateUnit: this.unit, origin: this.origin, axes: this.axes as SurfaceGrid['axes'], dimensions: this.signedDimensions.map(Math.abs) as SurfaceGrid['dimensions'], ordering: 'z-fastest' },
      atoms: this.atoms, precision: { origin: this.originRounding, axes: this.axisRounding as SurfaceGrid['axes'], atomCoordinates: this.atomRounding, nuclearCharges: this.nuclearRounding },
      datasetCount: this.datasetCount, ...(this.negativeAtoms ? { datasetIds: this.datasetIds } : {}),
      coordinateUnitEvidence: this.options.coordinateUnitEvidence ?? 'Gaussian-style Cube on-disk atomic-coordinate convention (Bohr)' };
  }
  header(): MolecularCubeHeader {
    const { datasetCount: _count, datasetIds, ...header } = this.datasetHeader();
    return { ...header, ...(datasetIds === undefined ? {} : { datasetId: datasetIds[0] }) };
  }
  finish(): ParsedMolecularCube {
    const header = this.header();
    const values = this.values.get(1);
    if (!values || this.filled !== this.points) return fail('truncated', 'Cube标量数据截断；未补零。');
    return { ...header, values };
  }
  finishDatasets(): ParsedCubeDatasets {
    const header = this.datasetHeader();
    if (this.filled !== this.expectedValues) return fail('truncated', 'Cube标量数据截断；未补零。');
    return { ...header, datasets: [...this.values].map(([ordinal, values]) => ({
      ordinal, ...(header.datasetIds ? { id: header.datasetIds[ordinal - 1] } : {}), values,
    })) };
  }
}
export function parseMolecularCube(text: string, options: CubeReadOptions = {}): ParsedMolecularCube {
  const parser = new CubeParser(options, false);
  parser.push(text, false, true);
  return parser.finish();
}
export function parseMolecularCubeDatasets(text: string, options: CubeDatasetReadOptions = {}): ParsedCubeDatasets {
  const parser = new CubeParser(options, true);
  parser.push(text, false, true);
  return parser.finishDatasets();
}
export interface DisplayCubeRead { text: string; bytes: number; keepOriginal: boolean }
export interface DisplayCubeData { parsed: ParsedMolecularCube; originalBytes?: Uint8Array }
/** Keep the exact UTF-8 payload for project archival when the file is new. */
export function parseDisplayCube({text, bytes, keepOriginal}: DisplayCubeRead): DisplayCubeData {
  const originalBytes = new TextEncoder().encode(text);
  if (originalBytes.byteLength !== bytes) fail('invalid', 'Cube快照字节数与可信来源不符。');
  return { parsed: parseMolecularCube(text), ...(keepOriginal ? {originalBytes} : {}) };
}
type CubeStreamSource = Pick<ResultInputFile, 'size' | 'stream'>;
export type CubeStreamOptions = CubeReadOptions & { signal?: AbortSignal; yieldToHost?: boolean };
export type CubeDatasetStreamOptions = CubeDatasetReadOptions & Pick<CubeStreamOptions, 'signal' | 'yieldToHost'>;
async function readCubeParser(file: CubeStreamSource, options: CubeDatasetStreamOptions, headerOnly: boolean, advanced = false, observeBytes?: (bytes: Uint8Array) => void): Promise<CubeParser> {
  assertResultNotAborted(options.signal);
  if (!Number.isSafeInteger(file.size) || file.size < 1) fail('limit', 'Cube文件须非空且字节数可精确表示。');
  const parser = new CubeParser(options, advanced), reader = file.stream().getReader(), scanner = new CompleteByteLines();
  const rows: string[] = [];
  let bodyDecoder: TextDecoder | undefined, damagedBody = false, scanned = 0, bodyBytes = 0, bodyMayCarry = false;
  function flush(final = false) {
    parser.push(rows.join(''), headerOnly, final);
    rows.length = 0;
  }
  const receive = ({text}: {text: string}) => rows.push(text + '\n');
  // Header comments may use a Windows legacy encoding. Once in the numeric
  // data, keep the existing chunked fast path. On a corrupt suffix, commit
  // only tokens whose terminating whitespace preceded the damaged bytes.
  function readBody(page: Uint8Array, final = false) {
    if (damagedBody) return;
    const width = scanner.textEncoding === 'utf-16le' ? 2 : 1;
    let text: string;
    try { text = bodyDecoder!.decode(page, { stream: !final }); }
    catch {
      damagedBody = true;
      let safe = 0;
      while (!bodyMayCarry && safe + width <= page.length) {
        const code = width === 2 ? page[safe] | page[safe + 1] << 8 : page[safe];
        if (code === 0) fail('invalid', 'Cube文本包含NUL，可能是二进制文件。');
        if (code > 0x7f) break;
        safe += width;
      }
      text = new TextDecoder(scanner.textEncoding).decode(page.subarray(0, safe));
      final = false;
    }
    if (text.includes('\0')) fail('invalid', 'Cube文本包含NUL，可能是二进制文件。');
    parser.push(text, headerOnly, final);
    bodyBytes += page.length;
    bodyMayCarry = width === 1
      ? page.length > 0 && page[page.length - 1] > 0x7f
      : bodyBytes % 2 !== 0 || page[page.length - 1] >= 0xd8;
  }
  let bytes = 0, complete = false, lastYield = performance.now();
  const abort = () => { void reader.cancel().catch(() => {}); };
  options.signal?.addEventListener('abort', abort, { once: true });
  try {
    while (true) {
      assertResultNotAborted(options.signal);
      const next = await reader.read(); assertResultNotAborted(options.signal);
      if (next.done) {
        complete = true;
        if (bodyDecoder) readBody(new Uint8Array(), true);
        else { scanner.final(receive); flush(true); }
        break;
      }
      bytes += next.value.byteLength; if (bytes > file.size) fail('invalid', 'Cube来源超过声明字节数。');
      for (let offset = 0; offset < next.value.length; offset += 65536) {
        const page = next.value.subarray(offset, offset + 65536);
        observeBytes?.(page);
        if (bodyDecoder) readBody(page);
        else {
          scanner.append(page, receive);
          flush();
          if (scanner.damageReason === 'NUL') fail('invalid', 'Cube文本包含NUL，可能是二进制文件。');
          if (parser.headerComplete && !headerOnly && !scanner.damageReason) {
            bodyDecoder = new TextDecoder(scanner.textEncoding, { fatal: true });
            readBody(page.subarray(scanner.consumedByteEnd - scanned));
          }
        }
        scanned += page.length;
        if (headerOnly && parser.headerComplete) return parser;
        if (options.yieldToHost && performance.now() - lastYield >= 10) {
          await new Promise<void>(resolve => setTimeout(resolve, 0));
          assertResultNotAborted(options.signal);
          lastYield = performance.now();
        }
      }
    }
    if (bytes !== file.size) fail('invalid', 'Cube来源大小与导入时声明不一致。');
    if (scanner.damageReason === 'NUL') fail('invalid', 'Cube文本包含NUL，可能是二进制文件。');
    return parser;
  } finally {
    options.signal?.removeEventListener('abort', abort);
    if (!complete) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export async function readMolecularCube(file: CubeStreamSource, options: CubeStreamOptions = {}): Promise<ParsedMolecularCube> {
  return (await readCubeParser(file, options, false)).finish();
}
/** Verify just the molecular header. The scalar data may be unavailable or
 * incomplete; callers must never claim a usable field from this result. */
export async function readMolecularCubeHeader(file: CubeStreamSource, options: CubeStreamOptions = {}): Promise<MolecularCubeHeader> {
  return (await readCubeParser(file, options, true)).header();
}
export async function readMolecularCubeDatasets(file: CubeStreamSource, options: CubeDatasetStreamOptions = {}, observeBytes?: (bytes: Uint8Array) => void): Promise<ParsedCubeDatasets> {
  return (await readCubeParser(file, options, false, true, observeBytes)).finishDatasets();
}
export async function readMolecularCubeDatasetHeader(file: CubeStreamSource, options: CubeDatasetStreamOptions = {}): Promise<CubeDatasetHeader> {
  return (await readCubeParser(file, options, true, true)).datasetHeader();
}
/** Binding metadata is explicit; comments and filename do not define a field's
 * physical quantity, producer, electronic state or valid calculation domain. */
export interface KnownCubeDomain { sourceRevision: string; validDomain: SurfaceValidDomain; coordinateUnit?: SurfaceLengthUnit }
export function molecularCubeField(parsed: ParsedMolecularCube, metadata: Omit<SurfaceScalarField, 'grid' | 'atoms' | 'values' | 'precision'>, knownDomain?: KnownCubeDomain): SurfaceScalarField {
  if (knownDomain && knownDomain.sourceRevision !== metadata.source.revision) throw new Error('已知Cube有效域记录与本次内容身份不一致。');
  // An owner that recognizes an exported/reimported content revision must pass
  // its retained restriction; new slot metadata cannot elevate it to full-grid.
  return { ...metadata, ...(knownDomain ? { validDomain: knownDomain.validDomain } : {}), source: { ...metadata.source, comments: parsed.comments, ...(parsed.datasetId === undefined ? {} : { datasetId: parsed.datasetId }) }, grid: parsed.grid, atoms: parsed.atoms, values: parsed.values, precision: parsed.precision };
}
