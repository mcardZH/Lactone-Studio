import type { FingertipFrame } from './contracts';

// Each view seals a published range. Appending at the tail preserves every
// published range. Branching shares complete blocks and copies the boundary.
const blockSize = 256;
interface FrameSequence { blocks: FingertipFrame[][]; length: number }
interface FrameRange { sequence: FrameSequence; start: number; end: number }
const ranges = new WeakMap<readonly FingertipFrame[], FrameRange>();

export function fingertipFrameSharedPrefix(a: readonly FingertipFrame[], b: readonly FingertipFrame[]): number | undefined {
  if (a === b) return a.length;
  const left = ranges.get(a), right = ranges.get(b);
  if (!left || !right || left.start !== right.start) return;
  const length = Math.min(a.length, b.length);
  if (left.sequence === right.sequence) return length;
  for (let i = 0; i < length;) {
    const absolute = left.start + i, block = Math.floor(absolute / blockSize), offset = absolute % blockSize;
    const first = left.sequence.blocks[block], second = right.sequence.blocks[block];
    const count = Math.min(blockSize - offset, length - i);
    if (first !== second) {
      for (let j = 0; j < count; j++) if (first[offset + j] !== second[offset + j]) return i + j;
    }
    i += count;
  }
  return length;
}

function pushFrames(sequence: FrameSequence, frames: readonly FingertipFrame[]) {
  for (const frame of frames) {
    const offset = sequence.length % blockSize;
    if (offset === 0) sequence.blocks.push([]);
    sequence.blocks.at(-1)!.push(frame);
    sequence.length++;
  }
}

function arrayView(sequence: FrameSequence, start = 0, end = sequence.length): FingertipFrame[] {
  const target: FingertipFrame[] = [];
  const length = end - start;
  const index = (key: PropertyKey) => {
    if (typeof key !== 'string' || key.length === 0) return -1;
    const first = key.charCodeAt(0);
    if (first < 48 || first > 57) return -1;
    const number = Number(key);
    return Number.isInteger(number) && number < length && String(number) === key ? number : -1;
  };
  const read = (at: number) => {
    const index = start + at;
    return sequence.blocks[Math.floor(index / blockSize)][index % blockSize];
  };
  const view = new Proxy(target, {
    get(array, key, receiver) {
      if (key === 'length') return length;
      const at = index(key);
      return at < 0 ? Reflect.get(array, key, receiver) : read(at);
    },
    has(array, key) { return index(key) >= 0 || Reflect.has(array, key); },
    getOwnPropertyDescriptor(array, key) {
      if (key === 'length') return { value: length, writable: true, enumerable: false, configurable: false };
      const at = index(key);
      return at < 0 ? Reflect.getOwnPropertyDescriptor(array, key) :
        { value: read(at), configurable: true, enumerable: true, writable: false };
    },
    ownKeys() { return [...Array.from({ length }, (_, at) => String(at)), 'length']; },
    set() { return false; },
    deleteProperty() { return false; },
    defineProperty() { return false; },
    preventExtensions() { return false; },
  });
  ranges.set(view, { sequence, start, end });
  return view;
}

export function fingertipFrameRange(source: FingertipFrame[], start: number, end = source.length): FingertipFrame[] {
  if (start === 0 && end === source.length) return source;
  const range = ranges.get(source);
  if (!range) return source.slice(start, end);
  return arrayView(range.sequence, range.start + start, range.start + end);
}

export function joinFingertipFrameRanges(left: FingertipFrame[], right: FingertipFrame[]): FingertipFrame[] {
  if (!left.length) return right;
  if (!right.length) return left;
  const first = ranges.get(left), second = ranges.get(right);
  if (first && second && first.sequence === second.sequence && first.end === second.start)
    return arrayView(first.sequence, first.start, second.end);
  return appendFingertipFrames(left, right);
}

export function appendFingertipFrames(source: FingertipFrame[], added: readonly FingertipFrame[]): FingertipFrame[] {
  if (added.length === 0) return source;
  const range = ranges.get(source);
  let sequence: FrameSequence;
  if (!range || range.start !== 0) {
    sequence = { blocks: [], length: 0 };
    pushFrames(sequence, source);
  } else if (range.end === range.sequence.length) {
    sequence = range.sequence;
  } else {
    const complete = Math.floor(range.end / blockSize), partial = range.end % blockSize;
    const blocks = range.sequence.blocks.slice(0, complete);
    if (partial) blocks.push(range.sequence.blocks[complete].slice(0, partial));
    sequence = { blocks, length: range.end };
  }
  pushFrames(sequence, added);
  return arrayView(sequence);
}
