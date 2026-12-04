import type { ResultInputFile } from '../contracts';
import { VibronicSha256 } from '../../core/gaussian-vibronic/sha256-stream';
import { assertResultNotAborted } from '../contracts';
import {
  parseMolecularCubeDatasets, readMolecularCubeDatasetHeader, readMolecularCubeDatasets,
  type CubeDataset, type CubeDatasetReadOptions, type CubeDatasetStreamOptions,
  type KnownCubeDomain, type ParsedCubeDatasets,
} from '../cube-reader';
import type { CubeAtom, SurfaceGrid, SurfaceScalarField } from '../surface-contracts';
import { convertGridPosition, cubeGridPointCount, validateCubeSamplingField } from './grid-geometry';

export type { CubeDataset, CubeDatasetHeader, CubeDatasetReadOptions, CubeDatasetStreamOptions, ParsedCubeDatasets } from '../cube-reader';

type CubeStream = Pick<ResultInputFile, 'size' | 'stream'>;

export async function readCubeDatasets(file: CubeStream, options: CubeDatasetStreamOptions = {}): Promise<ParsedCubeDatasets & { sourceRevision: string; inputBytes: number }> {
  const hash = new VibronicSha256();
  const cube = await readMolecularCubeDatasets(file, { yieldToHost: true, ...options }, bytes => hash.update(bytes));
  return { ...cube, sourceRevision: hash.digest(), inputBytes: file.size };
}

export function readCubeDatasetHeader(file: CubeStream, options: CubeDatasetStreamOptions = {}) {
  return readMolecularCubeDatasetHeader(file, { yieldToHost: true, ...options });
}

export function parseCubeDatasets(text: string, options: CubeDatasetReadOptions = {}) {
  return parseMolecularCubeDatasets(text, options);
}

type FieldMetadata = Omit<SurfaceScalarField, 'grid' | 'atoms' | 'values' | 'precision'>;
type KnownCubeDatasetDomain = KnownCubeDomain & { datasetOrdinal?: number };

export function cubeDatasetField(cube: ParsedCubeDatasets, ordinal: number, metadata: FieldMetadata, knownDomain?: KnownCubeDatasetDomain): SurfaceScalarField {
  const dataset = cube.datasets.find(candidate => candidate.ordinal === ordinal);
  if (!dataset) throw Error('所选数据集未在本次读取中加载。');
  if ('sourceRevision' in cube && cube.sourceRevision !== metadata.source.revision) {
    throw Error('CUB 来源修订与实际读取的文件内容不一致。');
  }
  if (knownDomain && (knownDomain.sourceRevision !== metadata.source.revision
    || knownDomain.coordinateUnit && knownDomain.coordinateUnit !== cube.grid.coordinateUnit
    || (knownDomain.datasetOrdinal ?? (cube.datasetCount === 1 ? 1 : undefined)) !== ordinal)) {
    throw Error('CUB 有效域记录与内容、数据集或坐标单位不一致。');
  }
  const hasRestrictedMarker = cube.comments.some(comment =>
    /\brestricted-domain\s*;\s*requires bound domain metadata\b/i.test(comment)
    || /(?:^|;)\s*validDomain=(?:node-mask|unknown)(?:\s*;|$)/i.test(comment));
  const trustedDomain = hasRestrictedMarker && knownDomain?.validDomain.kind === 'full-grid' ? undefined : knownDomain?.validDomain;
  const validDomain = trustedDomain ?? (hasRestrictedMarker
    ? { kind: 'unknown' as const, reason: '源文件标明有效域受限，请提供与该内容及数据集绑定的原域记录。' }
    : metadata.validDomain);
  const { datasetId: _id, ...source } = metadata.source;
  const field = {
    ...metadata, validDomain,
    source: {
      ...source, comments: cube.comments, datasetOrdinal: ordinal, coordinateUnitEvidence: cube.coordinateUnitEvidence,
      ...(dataset.id === undefined ? {} : { datasetId: dataset.id }),
    },
    grid: cube.grid, atoms: cube.atoms, precision: cube.precision, values: dataset.values,
  };
  validateCubeSamplingField(field);
  return field;
}

export interface CubeDatasetExport {
  grid: SurfaceGrid;
  atoms: readonly CubeAtom[];
  datasets: readonly Pick<CubeDataset, 'id' | 'values'>[];
  comments?: readonly [string, string];
}

export interface CubeDatasetExportOptions {
  /** Standard export writes Cartesian geometry in Bohr. Source-unit keeps
   * Ångström geometry only for an explicitly paired ES domain record. */
  coordinateEncoding?: 'standard-bohr' | 'source-unit';
}

function textNumber(value: number): string {
  if (!Number.isFinite(value)) throw Error('CUB 包含非有限坐标或格点值。');
  return Object.is(value, -0) ? '-0.0000000000000000e+0' : value.toExponential(16);
}

/** Stream z-fastest records, with all selected datasets interleaved per voxel.
 * The data values are never rescaled when converting Cartesian coordinates. */
export function* cubeDatasetsText(input: CubeDatasetExport, options: CubeDatasetExportOptions = {}): Generator<string> {
  const { grid, atoms, datasets, comments } = input;
  const points = cubeGridPointCount(grid);
  if (!datasets.length || !Number.isSafeInteger(points * datasets.length) || datasets.some(dataset => dataset.values.length !== points)) {
    throw Error('输出数据集的样值数量与 CUB 网格尺寸不一致。');
  }
  const hasDatasetIds = datasets.some(dataset => dataset.id !== undefined);
  if (hasDatasetIds && (!atoms.length || datasets.some(dataset => !Number.isSafeInteger(dataset.id)))) {
    throw Error('带数据集标识的 CUB 需含原子记录，并为每个数据集指定整数标识。');
  }
  const coordinateUnit = options.coordinateEncoding === 'source-unit' ? grid.coordinateUnit : 'bohr';
  const vectorText = (vector: SurfaceGrid['origin']) => {
    const output = coordinateUnit === grid.coordinateUnit ? vector : convertGridPosition(vector, grid.coordinateUnit, coordinateUnit);
    return output.map(textNumber).join(' ');
  };
  const [first, second] = comments ?? ['Ester Studio CUB', ''];
  yield first.replace(/[\r\n]/g, ' ') + '\n' + second.replace(/[\r\n]/g, ' ') + '\n';
  const atomCount = hasDatasetIds ? -atoms.length : atoms.length;
  const nval = !hasDatasetIds && datasets.length > 1 ? ' ' + datasets.length : '';
  yield atomCount + ' ' + vectorText(grid.origin) + nval + '\n';
  for (const [axis, step] of grid.axes.entries()) {
    const count = grid.dimensions[axis] * (coordinateUnit === 'bohr' ? 1 : -1);
    yield count + ' ' + vectorText(step) + '\n';
  }
  for (const atom of atoms) {
    if (!Number.isSafeInteger(atom.atomicNumber) || atom.atomicNumber < 0 || atom.atomicNumber > 118) throw Error('输出 CUB 含无效原子序数。');
    yield atom.atomicNumber + ' ' + textNumber(atom.nuclearCharge) + ' ' + vectorText(atom.position) + '\n';
  }
  if (hasDatasetIds) {
    let identifiers = String(datasets.length);
    for (let i = 0; i < datasets.length; i++) {
      identifiers += ' ' + datasets[i].id;
      if (identifiers.length >= 120) { yield identifiers + '\n'; identifiers = ''; }
    }
    if (identifiers) yield identifiers + '\n';
  }
  const nz = grid.dimensions[2];
  for (let column = 0; column < points; column += nz) {
    let line = '', written = 0;
    for (let point = column; point < column + nz; point++) {
      for (const { values } of datasets) {
        line += (written ? ' ' : '') + textNumber(values[point]);
        if (++written === 6) { yield line + '\n'; written = 0; line = ''; }
      }
    }
    if (written) yield line + '\n';
  }
}

/** Bounded UTF-8 pages usable by a file sink or retained asset writer. */
export async function* cubeDatasetPages(input: CubeDatasetExport, options: CubeDatasetExportOptions & { signal?: AbortSignal } = {}): AsyncGenerator<Uint8Array> {
  const encoder = new TextEncoder();
  let page = '', lastYield = performance.now();
  for (const row of cubeDatasetsText(input, options)) {
    for (let offset = 0; offset < row.length;) {
      let stop = Math.min(row.length, offset + 16384 - page.length);
      if (stop < row.length && /[\uD800-\uDBFF]/.test(row[stop - 1])) stop--;
      page += row.slice(offset, stop);
      offset = stop;
      if (page.length >= 16383) {
        assertResultNotAborted(options.signal);
        yield encoder.encode(page);
        page = '';
        if (performance.now() - lastYield >= 10) {
          await new Promise<void>(resolve => setTimeout(resolve, 0));
          lastYield = performance.now();
        }
      }
    }
  }
  assertResultNotAborted(options.signal);
  if (page) yield encoder.encode(page);
}
