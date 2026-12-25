export type ChemistryTextEncoding = 'utf-8' | 'utf-16le';

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const utf16 = new TextDecoder('utf-16le', { fatal: true, ignoreBOM: true });
const gb18030 = new TextDecoder('gb18030', { fatal: true });

export function chemistryTextEncoding(bytes: Uint8Array): ChemistryTextEncoding {
  return bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : 'utf-8';
}

/** External files can mix UTF-8 and Windows legacy text in different rows.
 * Callers that know byte boundaries use this on each complete physical row.
 * Embedded NUL is handled by the caller, including FCHK H records. */
export function decodeChemistryLine(bytes: Uint8Array, encoding: ChemistryTextEncoding = 'utf-8'): string {
  if (encoding === 'utf-16le') return utf16.decode(bytes);
  try { return utf8.decode(bytes); }
  catch { return gb18030.decode(bytes); }
}

interface ChemistryTextOptions {
  legacy?: boolean;
  encoding?: ChemistryTextEncoding;
  preserveBOM?: boolean;
  allowDamagedTail?: boolean;
}

/** Decode a bounded external text block, preserving every complete row.
 * Never replace damaged byte sequences inside a row with invented text.
 * Callers may explicitly retain a prefix when only the last row is damaged. */
export function decodeChemistryBytes(bytes: Uint8Array, options: ChemistryTextOptions = {}): string {
  if (options.legacy === false) {
    const text = utf8.decode(bytes);
    if (text.includes('\0')) throw new Error('UTF-8文本包含NUL。');
    return options.preserveBOM ? text : text.replace(/^\uFEFF/, '');
  }
  const encoding = options.encoding ?? chemistryTextEncoding(bytes);
  const width = encoding === 'utf-16le' ? 2 : 1;
  let text: string;
  try { text = (encoding === 'utf-16le' ? utf16 : utf8).decode(bytes); }
  catch {
    let start = 0;
    const parts: string[] = [];
    for (let i = 0; i + width <= bytes.length; i += width) {
      const code = width === 2 ? bytes[i] | bytes[i + 1] << 8 : bytes[i];
      if (code !== 10 && code !== 13) continue;
      const end = i + width;
      parts.push(decodeChemistryLine(bytes.subarray(start, end), encoding));
      start = end;
    }
    if (start < bytes.length) {
      try { parts.push(decodeChemistryLine(bytes.subarray(start), encoding)); }
      catch (error) {
        if (!options.allowDamagedTail || !start) throw error;
      }
    }
    text = parts.join('');
  }
  if (text.includes('\0')) throw new Error('科学文本包含NUL，可能是二进制文件。');
  return options.preserveBOM ? text : text.replace(/^\uFEFF/, '');
}

/** Byte-backed scientific sources also cover objects implementing File. */
export async function readChemistryText(file: {size: number; stream(): ReadableStream<Uint8Array>}, options?: ChemistryTextOptions, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const reader = file.stream().getReader();
  const chunks: Uint8Array[] = [];
  let size = 0, complete = false;
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    for (;;) {
      const next = await reader.read();
      signal?.throwIfAborted();
      if (next.done) { complete = true; break; }
      size += next.value.byteLength;
      if (size > file.size) throw new Error('科学文本来源超出声明字节数。');
      chunks.push(next.value);
    }
    if (size !== file.size) throw new Error('科学文本来源大小发生变化。');
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return decodeChemistryBytes(bytes, options);
  } finally {
    signal?.removeEventListener('abort', abort);
    if (!complete) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function readStructureImportText(file: {
  name: string;
  size: number;
  text(): Promise<string>;
  stream(): ReadableStream<Uint8Array>;
  decodedText?: true;
}): Promise<string> {
  if (file.decodedText) return file.text();
  return readChemistryText(file, {
    legacy: !/\.(?:es|sciyue|json)$/i.test(file.name),
    allowDamagedTail: /\.(?:xyz|extxyz)$/i.test(file.name),
  });
}
