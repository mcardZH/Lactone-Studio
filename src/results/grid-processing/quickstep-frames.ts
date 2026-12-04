import { VibronicSha256 } from '../../core/gaussian-vibronic/sha256-stream';
import type { ScientificSourceFile } from '../input-file';

// Run only after the normal CUBE reader finds a second native Quickstep
// header. A header must occupy its own line. Keep the exact byte offsets.
export async function indexQuickstepFrames(file: ScientificSourceFile, signal?: AbortSignal) {
  const reader = file.stream().getReader(), hash = new VibronicSha256();
  const marker = new TextEncoder().encode('-Quickstep-');
  const starts: number[] = [];
  let lineStart = 0, matched = 0, offset = 0, atEnd = false, lastYield = performance.now();
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    while (true) {
      signal?.throwIfAborted();
      const next = await reader.read();
      signal?.throwIfAborted();
      if (next.done) { atEnd = true; break; }
      const chunk = next.value;
      hash.update(chunk);
      for (let i = 0; i < chunk.length; i++, offset++) {
        const b = chunk[i];
        if (b === 10 || b === 13) {
          if (matched === marker.length) starts.push(lineStart);
          matched = 0; lineStart = offset + 1;
        } else if (matched >= 0) {
          if (b === 32 || b === 9) {
            if (matched && matched !== marker.length) matched = -1;
          } else if (b === marker[matched]) matched++;
          else matched = -1;
        }
      }
      if (performance.now() - lastYield >= 12) {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        lastYield = performance.now();
      }
    }
    if (matched === marker.length) starts.push(lineStart);
    // The strict reader already verified the first header, including BOM.
    if (starts[0] !== 0) starts.unshift(0);
    if (offset !== file.size || starts.length < 2) throw new Error('CP2K 拼接 CUBE 的字节数或帧边界不完整。');
    return { starts, sourceRevision: hash.digest() };
  } finally {
    signal?.removeEventListener('abort', abort);
    if (!atEnd) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function quickstepFrameFile(parent: ScientificSourceFile, start: number, end: number): ScientificSourceFile {
  const size = end - start, name = parent.name;
  if (typeof File !== 'undefined' && parent instanceof File) return new File([parent.slice(start, end)], name, { lastModified: parent.lastModified });
  const slice = (from = 0, to = size) => parent.slice(start + from, start + to);
  return { name, size, slice, text: async () => new TextDecoder().decode(await slice().arrayBuffer()),
    retain: parent.retain?.bind(parent), stream() {
      let offset = 0;
      return new ReadableStream<Uint8Array<ArrayBuffer>>({ async pull(controller) {
        if (offset === size) { controller.close(); return; }
        const next = Math.min(size, offset + 262144);
        const bytes = new Uint8Array(await slice(offset, next).arrayBuffer());
        if (bytes.byteLength !== next - offset) throw new Error('CP2K CUBE 帧原件读取不完整。');
        offset = next; controller.enqueue(bytes);
      } });
    } };
}
