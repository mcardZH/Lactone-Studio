export type CubeOperator = '+' | '-' | '*' | '/' | 'unary+' | 'unary-';
export type CubeInstruction = { kind: 'input'; slot: number } | { kind: 'constant'; value: number } | { kind: 'operator'; operator: CubeOperator };

export const cubeBlockSize = 4096;
type Slot = { values: Float64Array; source: boolean };

/** An aligned array can run one instruction over a small contiguous block.
 * Keep the formula's exact grouping. In particular an overflow in a
 * denominator remains undefined even if a subsequent reciprocal is finite. */
export function compileAlignedCubeBlocks(code: readonly CubeInstruction[], inputs: readonly Float64Array[], factors: readonly number[]) {
  const steps: ((offset: number, length: number) => void)[] = [];
  const temporary = (): Slot => ({ values: new Float64Array(cubeBlockSize), source: false });
  const slots = inputs.map((values, slot): Slot => {
    const factor = factors[slot];
    if (factor === 1) return { values, source: true };
    const scaled = temporary();
    steps.push((start, n) => {
      for (let j = 0; j < n; j++) {
        const v = values[start + j] * factor;
        scaled.values[j] = Number.isFinite(v) ? v : NaN;
      }
    });
    return scaled;
  });
  const stack: Slot[] = [];
  for (const instruction of code) {
    if (instruction.kind === 'input') { stack.push(slots[instruction.slot]); continue; }
    if (instruction.kind === 'constant') {
      const result = temporary();
      result.values.fill(instruction.value);
      stack.push(result);
      continue;
    }
    const operator = instruction.operator;
    if (operator === 'unary+') continue;
    const right = stack.pop()!, result = temporary();
    if (operator === 'unary-') {
      steps.push((start, n) => {
        const b = right.source ? start : 0;
        for (let j = 0; j < n; j++) result.values[j] = -right.values[b + j];
      });
    } else {
      const left = stack.pop()!;
      steps.push((start, n) => {
        const a = left.source ? start : 0, b = right.source ? start : 0;
        const out = result.values, x = left.values, y = right.values;
        switch (operator) {
          case '+': for (let j = 0; j < n; j++) out[j] = x[a+j] + y[b+j]; break;
          case '-': for (let j = 0; j < n; j++) out[j] = x[a+j] - y[b+j]; break;
          case '*': for (let j = 0; j < n; j++) out[j] = x[a+j] * y[b+j]; break;
          case '/': for (let j = 0; j < n; j++) out[j] = x[a+j] / y[b+j]; break;
        }
        for (let j = 0; j < n; j++) if (!Number.isFinite(out[j])) out[j] = NaN;
      });
    }
    stack.push(result);
  }
  const last = stack[0];
  return { values: last.values, source: last.source, evaluate(start: number, length: number) {
    for (const step of steps) step(start, length);
  } };
}
