import type { Vector3 } from '../../core/types';
import { assertResultNotAborted } from '../contracts';
import { isEnergyUnit, convertEnergy } from '../energy';
import type { SurfaceContext, SurfaceGrid, SurfaceProvenance, SurfaceScalarField } from '../surface-contracts';
import { cubeSourceIntegral, densityVolumeUnit, integrateCubeField, type GridIntegralBalance } from './grid-integrals';
import { compileAlignedCubeBlocks, cubeBlockSize, type CubeInstruction as Instruction, type CubeOperator as Operator } from './arithmetic-block';
import {
  affineGridIndex, applyCubeGridRegistration, convertGridPosition, createCubeGridCartesianSampler,
  cubeGridPointCount, gridCorners, gridPoint, resolveCubeGridPeriodicity, rotateCubeGridPeriodicity,
  validateCubeSamplingField,
  type CubeGridPeriodicity, type CubeGridRegistration,
} from './grid-geometry';

const precedence: Record<Operator, number> = { '+': 1, '-': 1, '*': 2, '/': 2, 'unary+': 3, 'unary-': 3 };
const invalidExpression = () => Error('请输入包含 CUB 编号、有限数值、四则运算和配对括号的完整公式。');

function parseExpression(text: string) {
  const source = text.trim().replace(/[−×÷]/g, token => token === '−' ? '-' : token === '×' ? '*' : '/');
  const pattern = /\s*(CUB\d+|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|[()+*/-])/igy;
  const slots = new Map<number, number>(), code: Instruction[] = [], operators: ('(' | Operator)[] = [];
  let expectOperand = true;
  const emit = (operator: Operator) => code.push({ kind: 'operator', operator });
  while (pattern.lastIndex < source.length) {
    const match = pattern.exec(source);
    if (!match) throw invalidExpression();
    const token = match[1].toUpperCase();
    if (token === '(') {
      if (!expectOperand) throw invalidExpression();
      operators.push(token);
    } else if (token === ')') {
      if (expectOperand) throw invalidExpression();
      let operator = operators.pop();
      while (operator !== undefined && operator !== '(') {
        emit(operator);
        operator = operators.pop();
      }
      if (operator !== '(') throw invalidExpression();
    } else if (token === '+' || token === '-' || token === '*' || token === '/') {
      if (expectOperand) {
        if (token === '*' || token === '/') throw invalidExpression();
        operators.push(token === '+' ? 'unary+' : 'unary-');
      } else {
        let top = operators.at(-1);
        while (top !== undefined && top !== '(' && precedence[top] >= precedence[token]) {
          operators.pop();
          emit(top);
          top = operators.at(-1);
        }
        operators.push(token);
        expectOperand = true;
      }
    } else {
      if (!expectOperand) throw invalidExpression();
      if (token.startsWith('CUB')) {
        const id = Number(token.slice(3));
        if (!Number.isSafeInteger(id) || id < 1) throw invalidExpression();
        if (!slots.has(id)) slots.set(id, slots.size);
        code.push({ kind: 'input', slot: slots.get(id)! });
      } else {
        const value = Number(token);
        if (!Number.isFinite(value) || value === 0 && /[1-9]/.test(token.split('E')[0])) throw invalidExpression();
        code.push({ kind: 'constant', value });
      }
      expectOperand = false;
    }
  }
  if (expectOperand || !slots.size) throw invalidExpression();
  for (let operator = operators.pop(); operator !== undefined; operator = operators.pop()) {
    if (operator === '(') throw invalidExpression();
    emit(operator);
  }
  return { ids: [...slots.keys()], code };
}

const evaluationOp = {
  constant: 0, input: 1, 'unary-': 2, '+': 3, '-': 4, '*': 5, '/': 6,
} as const;

function evaluator(code: readonly Instruction[]) {
  // Build a compact stack program once; the sampled loop never reads the
  // parser's instruction objects. Unary plus needs no runtime instruction.
  const operations = new Uint8Array(code.length), argumentsByStep = new Float64Array(code.length);
  let steps = 0;
  for (const item of code) {
    if (item.kind === 'operator') {
      if (item.operator === 'unary+') continue;
      operations[steps++] = evaluationOp[item.operator];
    } else {
      operations[steps] = evaluationOp[item.kind];
      argumentsByStep[steps++] = item.kind === 'constant' ? item.value : item.slot;
    }
  }
  const stack = new Float64Array(code.length);
  return (inputs: ArrayLike<number>): number => {
    let length = 0;
    for (let step = 0; step < steps; step++) {
      const operation = operations[step];
      switch (operation) {
        case evaluationOp.constant:
          stack[length++] = argumentsByStep[step];
          break;
        case evaluationOp.input: {
          const value = inputs[argumentsByStep[step]];
          if (!Number.isFinite(value)) return NaN;
          stack[length++] = value;
          break;
        }
        case evaluationOp['unary-']:
          stack[length - 1] = -stack[length - 1];
          break;
        default: {
          const right = stack[--length], left = stack[length - 1];
          const value = operation === evaluationOp['+'] ? left + right : operation === evaluationOp['-'] ? left - right
            : operation === evaluationOp['*'] ? left * right : left / right;
          if (!Number.isFinite(value)) return NaN;
          stack[length - 1] = value;
        }
      }
    }
    return stack[0];
  };
}

export function compileCubeExpression(text: string): { ids: number[]; evaluate: (inputs: ArrayLike<number>) => number } {
  const { ids, code } = parseExpression(text);
  return { ids, evaluate: evaluator(code) };
}

type Unit = ReadonlyMap<string, number> | null | 'number';
const canonicalUnit = (field: SurfaceScalarField): string | null => {
  const unit = field.valueUnit?.trim();
  if (!unit) return null;
  if (/^(?:a\.?u\.?)$/i.test(unit)) {
    if (field.definitionEvidence.kind === 'unknown') return null;
    if (field.function === 'electron-density') return 'e/bohr^3';
    if (field.function === 'esp') return 'hartree/e';
    if (field.function === 'alie') return 'hartree';
    return null;
  }
  if (unit === 'e/bohr³' || unit === 'bohr^-3' && field.function === 'electron-density') return 'e/bohr^3';
  if (['e/Å³', 'e/angstrom^3'].includes(unit)) return 'e/Å^3';
  if (['dimensionless', '无量纲'].includes(unit)) return '1';
  return unit;
};
const dimensional = (unit: Unit): ReadonlyMap<string, number> => unit && unit !== 'number' ? unit : new Map();
const sameUnit = (a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>) => a.size === b.size && [...a].every(([key, power]) => b.get(key) === power);

function unitScale(unit: string | null): { family: string; scale: number } | undefined {
  if (!unit) return;
  const length = densityVolumeUnit(unit);
  if (length) return { family: 'density', scale: convertGridPosition([1, 0, 0], 'bohr', length)[0] ** 3 };
  if (unit === 'hartree/e' || unit === 'Eh/e') return { family: 'potential', scale: 1 };
  if (unit === 'V' || unit === 'eV/e') return { family: 'potential', scale: convertEnergy({ value: 1, unit: 'eV' }, 'hartree')! };
  if (isEnergyUnit(unit)) {
    const scale = convertEnergy({ value: 1, unit }, 'hartree');
    if (scale !== null) return { family: 'energy', scale };
  }
}

function expressionUnit(code: readonly Instruction[], inputUnits: readonly (string | null)[]) {
  const inputs = inputUnits.map(unit => unit === null ? null : new Map(unit === '1' ? [] : [[unit, 1] as const]));
  const stack: Unit[] = [];
  let implicitOffset = false, incompatibleAddends = false;
  for (const item of code) {
    if (item.kind === 'constant') stack.push('number');
    else if (item.kind === 'input') stack.push(inputs[item.slot]);
    else if (item.operator !== 'unary+' && item.operator !== 'unary-') {
      const right = stack.pop()!, left = stack.pop()!;
      if (left === null || right === null) {
        stack.push(null);
      } else if (item.operator === '+' || item.operator === '-') {
        const leftPowers = dimensional(left), rightPowers = dimensional(right);
        if (left === 'number' || right === 'number') {
          implicitOffset ||= leftPowers.size > 0 || rightPowers.size > 0;
          stack.push(left === 'number' ? right : left);
        } else if (sameUnit(leftPowers, rightPowers)) {
          stack.push(left);
        } else {
          incompatibleAddends = true;
          stack.push(null);
        }
      } else if (left === 'number' && right === 'number') {
        stack.push('number');
      } else {
        const powers = new Map(dimensional(left));
        for (const [key, exponent] of dimensional(right)) {
          const power = (powers.get(key) ?? 0) + (item.operator === '*' ? exponent : -exponent);
          if (power) powers.set(key, power);
          else powers.delete(key);
        }
        stack.push(powers);
      }
    }
  }
  const result = stack[0], powers = dimensional(result);
  const valueUnit = result === null ? null : !powers.size ? '1'
    : [...powers].map(([unit, exponent]) => exponent === 1 && powers.size === 1 ? unit : '(' + unit + ')^' + exponent).join('·');
  const notices = [
    ...(implicitOffset ? ['公式加减常数按另一操作数的场值单位解释。'] : []),
    ...(incompatibleAddends ? ['有已声明场值单位不一致的加减项，结果只保留原数值运算，场值单位未确定。']
      : result === null ? ['至少一个输入的场值单位未知，结果单位未确定。'] : []),
  ];
  return { valueUnit, notices };
}

export interface CubeArithmeticInput {
  index: number;
  field: SurfaceScalarField;
  periodic?: CubeGridPeriodicity;
  registration?: CubeGridRegistration;
}

export type CubeArithmeticResolution = 'fine' | 'coarse';
export interface CubeArithmeticRequest {
  expression: string;
  inputs: readonly CubeArithmeticInput[];
  resolution: CubeArithmeticResolution;
  referenceGrid?: Pick<SurfaceScalarField, 'id' | 'grid' | 'source'> & Partial<Pick<SurfaceScalarField, 'precision'>>;
  identity: { id: string; name: string; context: SurfaceContext };
  signal?: AbortSignal;
  onProgress?(value: { completed: number; total: number }): void;
}
export interface CubeArithmeticStatistics {
  totalPoints: number;
  validPoints: number;
  zeroFilledPoints: number;
  outsideUnionPoints: number;
  invalidInputPoints: number;
  invalidExpressionPoints: number;
}
export interface CubeArithmeticResult {
  field: SurfaceScalarField;
  statistics: CubeArithmeticStatistics;
  integrals: GridIntegralBalance;
  provenance: SurfaceProvenance;
}

const sameVector = (a: Vector3, b: Vector3) => a.every((n, i) => n === b[i]);
const sameGrid = (a: SurfaceGrid, b: SurfaceGrid) => a.coordinateUnit === b.coordinateUnit && a.ordering === b.ordering
  && sameVector(a.dimensions, b.dimensions) && sameVector(a.origin, b.origin) && a.axes.every((axis, i) => sameVector(axis, b.axes[i]));

/** The first referenced grid defines orientation and lattice anchor. Each
 * corresponding axis independently takes the smallest/largest step norm. */
export function cubeArithmeticGrid(grids: readonly SurfaceGrid[], resolution: CubeArithmeticResolution): SurfaceGrid {
  if (!grids.length || resolution !== 'fine' && resolution !== 'coarse') throw Error('CUB 运算需要格点以及有效的取细或取粗方式。');
  const reference = grids[0];
  if (grids.every(grid => sameGrid(grid, reference))) {
    cubeGridPointCount(reference);
    return reference;
  }
  const { coordinateUnit } = reference;
  const candidateAxes = reference.axes.map((step, i) => {
    const referenceLength = Math.hypot(...step);
    const pick = resolution === 'fine' ? Math.min : Math.max;
    let size = referenceLength;
    for (const grid of grids) {
      const converted = convertGridPosition(grid.axes[i], grid.coordinateUnit, coordinateUnit);
      size = pick(size, Math.hypot(...converted));
    }
    return size === referenceLength ? step : step.map(value => value / referenceLength * size) as Vector3;
  }) as SurfaceGrid['axes'];
  const lattice: SurfaceGrid = { ...reference, axes: candidateAxes };
  const toIndex = affineGridIndex(lattice);
  const lower: Vector3 = [Infinity, Infinity, Infinity], upper: Vector3 = [-Infinity, -Infinity, -Infinity];
  for (const grid of grids) {
    for (const point of gridCorners(grid)) {
      const indexes = toIndex(convertGridPosition(point, grid.coordinateUnit, coordinateUnit));
      for (let i = 0; i < 3; i++) {
        const value = indexes[i], nearest = Math.round(value);
        const stable = Math.abs(value - nearest) <= Math.min(0.125, 32 * Number.EPSILON * Math.max(1, Math.abs(value))) ? nearest : value;
        lower[i] = Math.min(lower[i], Math.floor(stable));
        upper[i] = Math.max(upper[i], Math.ceil(stable));
      }
    }
  }
  const origin = gridPoint(lattice, ...lower);
  const dimensions = upper.map((end, i) => end - lower[i] + 1) as Vector3;
  if (!lower.every(Number.isSafeInteger) || !upper.every(Number.isSafeInteger)) throw Error('CUB 运算外包范围超出精确格点索引。');
  const grid = { ...lattice, origin, dimensions };
  cubeGridPointCount(grid);
  return grid;
}

function prepareInputs(request: CubeArithmeticRequest, ids: readonly number[]) {
  const indexed = new Map<number, CubeArithmeticInput>();
  const needed = new Set(ids);
  for (const input of request.inputs) {
    if (!needed.has(input.index)) continue;
    if (indexed.has(input.index)) throw Error('同一 CUB 编号匹配到了多个输入场。');
    indexed.set(input.index, input);
  }
  return ids.map(id => {
    const input = indexed.get(id);
    if (!input) throw Error('公式中引用了未选入的 CUB' + id + '。');
    if (!input.registration) return input;
    const { registration, field, periodic } = input;
    const reference = request.inputs.find(candidate => candidate.field.id === registration.target.id && candidate.field.source.revision === registration.target.revision);
    // A display-only fit can also target a registered field outside this
    // arithmetic expression. Its original identity remains in provenance.
    if (!reference && request.inputs.some(candidate => candidate.field.id === registration.target.id)) {
      throw Error('刚体配准的参考场修订已变化。');
    }
    return { ...input, field: applyCubeGridRegistration(field, registration), periodic: periodic && rotateCubeGridPeriodicity(periodic, registration) };
  });
}

interface CubeArithmeticOperand {
  values: Float64Array | null;
  mask: Uint8Array | null;
  sample: ReturnType<typeof createCubeGridCartesianSampler> | null;
}

function sampleAccess(input: CubeArithmeticInput, grid: SurfaceGrid): CubeArithmeticOperand {
  const { field, periodic } = input;
  const domain = field.validDomain;
  if (!periodic && sameGrid(field.grid, grid)) {
    validateCubeSamplingField(field);
    return {
      values: domain.kind === 'unknown' ? null : field.values,
      mask: domain.kind === 'node-mask' ? domain.mask : null,
      sample: null,
    };
  }
  const sample = createCubeGridCartesianSampler(field, { periodic, coordinateUnit: grid.coordinateUnit });
  return { values: null, mask: null, sample };
}

function commonOutputPeriods(output: SurfaceScalarField, inputs: readonly CubeArithmeticInput[]) {
  return ([0, 1, 2] as const).map(axis => {
    let count: number | null = null;
    for (const { periodic } of inputs) {
      if (!periodic || periodic.periodic?.[axis] === false) return null;
      const enabled: [boolean, boolean, boolean] = [false, false, false];
      enabled[axis] = true;
      // Input periodicity is validated by its sampler. A union or reference
      // grid can cover less or more than a cell; only remove a seam if this
      // axis spans the same proven period for every operand on the new grid.
      let period: number | null;
      try { period = resolveCubeGridPeriodicity(output, { ...periodic, periodic: enabled })[axis]; }
      catch { return null; }
      if (period === null || count !== null && period !== count) return null;
      count = period;
    }
    return count;
  });
}

/** Trilinear arithmetic on the snapped affine envelope of all source grids.
 * A missing operand contributes zero only outside its geometric coverage.
 * Invalid samples inside a source remain invalid in the output mask. */
export async function calculateCubeExpression(request: CubeArithmeticRequest): Promise<CubeArithmeticResult> {
  const { signal, onProgress, expression, resolution, identity } = request;
  assertResultNotAborted(signal);
  if (!identity.id.trim() || !identity.name.trim() || !identity.context.sourceId || !identity.context.sourceRevision) throw Error('CUB 运算结果需要确定的项目归属与名称。');
  const parsed = parseExpression(expression), evaluate = evaluator(parsed.code);
  const inputs = prepareInputs(request, parsed.ids);
  const fields = inputs.map(input => input.field);
  // Reject malformed input geometry before using its Cartesian corners.
  for (const field of fields) cubeGridPointCount(field.grid);
  const grid = request.referenceGrid?.grid ?? cubeArithmeticGrid(fields.map(field => field.grid), resolution);
  const sources = inputs.map(input => sampleAccess(input, grid));
  const hasInterpolation = sources.some(source => source.sample);
  const alignedSources = sources.every(source => source.values) ? sources.map(source => source.values!) : null;
  const inputMasks = alignedSources ? sources.flatMap(source => source.mask ? [source.mask] : []) : [];
  const totalPoints = cubeGridPointCount(grid);
  const statistics: CubeArithmeticStatistics = { totalPoints, validPoints: 0, zeroFilledPoints: 0, outsideUnionPoints: 0, invalidInputPoints: 0, invalidExpressionPoints: 0 };
  const inputUnits = fields.map(canonicalUnit);
  const commonUnits = new Map<string, { unit: string; scale: number }>();
  const conversions = inputUnits.map(unit => {
    const quantity = unitScale(unit);
    if (!quantity || !unit) return { unit, factor: 1 };
    const target = commonUnits.get(quantity.family) ?? { unit, scale: quantity.scale };
    commonUnits.set(quantity.family, target);
    return { unit: target.unit, factor: quantity.scale / target.scale };
  });
  const factors = conversions.map(item => item.factor);
  const converted = factors.some(factor => factor !== 1);
  const { valueUnit, notices } = expressionUnit(parsed.code, conversions.map(item => item.unit));
  if (converted) notices.push('同量纲场已换算至公式首个同类场的单位。各输入换算因子已记录。');
  const aligned = alignedSources && compileAlignedCubeBlocks(parsed.code, alignedSources, factors);
  const values = new Float64Array(totalPoints), operands = new Float64Array(inputs.length);
  let mask: Uint8Array | null = null, lastYield = performance.now();
  onProgress?.({ completed: 0, total: totalPoints });
  const { dimensions: [, ny, nz], axes: [a, b, c], origin } = grid;
  for (let start = 0; start < totalPoints; start += cubeBlockSize) {
    assertResultNotAborted(signal);
    if (performance.now() - lastYield >= 12) {
      onProgress?.({ completed: start, total: totalPoints });
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      assertResultNotAborted(signal);
      lastYield = performance.now();
    }
    const end = Math.min(start + cubeBlockSize, totalPoints), count = end - start;
    if (aligned) {
      aligned.evaluate(start, count);
      const from = aligned.source ? start : 0;
      values.set(aligned.values.subarray(from, from + count), start);
      statistics.validPoints += count;
      for (const inputMask of inputMasks) for (let i = start; i < end; i++) if (!inputMask[i] && (!mask || mask[i])) {
        mask ??= new Uint8Array(totalPoints).fill(1);
        mask[i] = 0; values[i] = 0;
        statistics.validPoints--; statistics.invalidInputPoints++;
      }
      for (let i = start; i < end; i++) if (!Number.isFinite(values[i])) {
        mask ??= new Uint8Array(totalPoints).fill(1);
        mask[i] = 0; values[i] = 0;
        statistics.validPoints--; statistics.invalidExpressionPoints++;
      }
      continue;
    }
    let x = Math.floor(start / (ny * nz)), y = Math.floor(start / nz) % ny, z = start % nz;
    for (let offset = start; offset < end; offset++) {
      let covered = false, invalid = false, padded = false;
      const px = hasInterpolation ? origin[0] + a[0] * x + b[0] * y + c[0] * z : 0;
      const py = hasInterpolation ? origin[1] + a[1] * x + b[1] * y + c[1] * z : 0;
      const pz = hasInterpolation ? origin[2] + a[2] * x + b[2] * y + c[2] * z : 0;
      for (let slot = 0; slot < sources.length; slot++) {
        const { sample, values: samples, mask: valid } = sources[slot];
        const value = sample ? sample(px, py, pz) : samples && (!valid || valid[offset] === 1) ? samples[offset] : null;
        covered ||= value !== undefined;
        invalid ||= value === null;
        padded ||= value === undefined;
        operands[slot] = value ?? 0;
      }
      if (converted) for (let slot = 0; slot < operands.length; slot++) operands[slot] *= factors[slot];
      const value = (covered || request.referenceGrid) && !invalid ? evaluate(operands) : NaN;
      if (Number.isFinite(value)) {
        values[offset] = value;
        statistics.validPoints++;
        if (padded) statistics.zeroFilledPoints++;
      } else {
        mask ??= new Uint8Array(totalPoints).fill(1);
        mask[offset] = 0;
        if (!covered) statistics.outsideUnionPoints++;
        else if (invalid) statistics.invalidInputPoints++;
        else statistics.invalidExpressionPoints++;
      }
      if (++z === nz) { z = 0; if (++y === ny) { y = 0; x++; } }
    }
  }
  assertResultNotAborted(signal);
  if (!statistics.validPoints) throw Error('公式在源网格并集内没有有限且有效的格点结果。');
  const first = fields[0];
  const domainEvidence = '仿射格点运算：仅源外补零，源内未知及非有限表达式结果保留为无效节点。';
  const coordinateChange = grid.coordinateUnit !== first.grid.coordinateUnit;
  const convertFirst = (p: Vector3) => convertGridPosition(p, first.grid.coordinateUnit, grid.coordinateUnit);
  const gridPrecision = request.referenceGrid?.precision ?? fields.find(source => sameGrid(grid, source.grid))?.precision;
  const field: SurfaceScalarField = {
    id: identity.id, context: { ...identity.context },
    source: { id: identity.id, revision: identity.id, name: identity.name, kind: 'derived-cube', producer: 'ester-studio',
      coordinateUnitEvidence: request.referenceGrid ? '沿用指定参考场的原点、步进、点数和坐标单位。' : '沿用首个引用场的坐标单位和网格方向。' },
    function: 'external', functionLabel: identity.name, valueUnit,
    definitionEvidence: { kind: 'user-provided', description: expression },
    grid, atoms: coordinateChange ? first.atoms.map(atom => ({ ...atom, position: convertFirst(atom.position) })) : first.atoms, values,
    precision: { ...first.precision, origin: gridPrecision?.origin ?? [0, 0, 0], axes: gridPrecision?.axes ?? [[0, 0, 0], [0, 0, 0], [0, 0, 0]],
      atomCoordinates: coordinateChange ? first.precision.atomCoordinates.map(convertFirst) : first.precision.atomCoordinates },
    validDomain: mask ? { kind: 'node-mask', mask, evidence: domainEvidence } : { kind: 'full-grid', evidence: domainEvidence },
  };
  const operandsAudit: GridIntegralBalance['operands'] = [];
  for (const [slot, input] of inputs.entries()) {
    const integral = await cubeSourceIntegral(input.field, inputUnits[slot], input.periodic, signal);
    operandsAudit.push({ alias: 'CUB' + input.index, fieldId: input.field.id, integral });
  }
  const integrals: GridIntegralBalance = { method: 'voxel-sum', operands: operandsAudit,
    result: await integrateCubeField(field, valueUnit, { signal, periods: commonOutputPeriods(field, inputs) }) };
  onProgress?.({ completed: totalPoints, total: totalPoints });
  assertResultNotAborted(signal);
  const provenance: SurfaceProvenance = {
    backend: { name: 'Ester Studio CUB arithmetic', version: '1' },
    sourceIds: [...new Set([...fields.map(source => source.source.id), ...(request.referenceGrid ? [request.referenceGrid.source.id] : [])])],
    parameters: {
      expression, resolution: request.referenceGrid ? 'reference-grid' : resolution,
      boundary: request.referenceGrid ? 'reference-zero-pad' : 'union-zero-pad', interpolation: 'affine-trilinear',
      ...(request.referenceGrid ? { referenceGridId: request.referenceGrid.id, referenceRevision: request.referenceGrid.source.revision } : {}),
      ...(converted ? { inputValueFactors: factors } : {}), integrals: JSON.stringify(integrals),
      coordinateUnit: grid.coordinateUnit, valueUnit: valueUnit ?? 'unknown', gridOrigin: grid.origin, gridAxes: grid.axes.flat(),
      gridDimensions: grid.dimensions, ...statistics,
      inputs: JSON.stringify(inputs.map(({ index, field: source, registration, periodic }) => ({
        index, fieldId: source.id, sourceId: source.source.id, revision: source.source.revision,
        datasetOrdinal: source.source.datasetOrdinal, datasetId: source.source.datasetId, context: source.context,
        valueUnit: source.valueUnit, grid: source.grid, validDomain: source.validDomain.kind, registration, periodic,
      }))),
    },
    rawArtifacts: fields.map(source => ({ role: 'operand', name: source.source.name, revision: source.source.revision })),
    notices,
  };
  return { field, statistics, integrals, provenance };
}
