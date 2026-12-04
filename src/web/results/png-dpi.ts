/** Pure TypeScript PNG pHYs DPI metadata injector (ISO/IEC 15948). */

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const METERS_PER_INCH = 0.0254;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start: number, length: number): number {
  let c = 0xffffffff;
  for (let i = start; i < start + length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makePhysChunk(dpi: number): Uint8Array {
  const ppm = Math.max(1, Math.round(dpi / METERS_PER_INCH));
  const chunk = new Uint8Array(21);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, 9, false);
  chunk[4] = 0x70; // p
  chunk[5] = 0x48; // H
  chunk[6] = 0x59; // Y
  chunk[7] = 0x73; // s
  view.setUint32(8, ppm, false);
  view.setUint32(12, ppm, false);
  chunk[16] = 1; // meters
  view.setUint32(17, crc32(chunk, 4, 13), false);
  return chunk;
}

/** Insert or replace a PNG pHYs chunk so print tools honor exact DPI.
 * Non-PNG blobs (including lightweight test mocks) are returned untouched. */
export async function injectPngDpi(blob: Blob, dpi?: number): Promise<Blob> {
  if (!dpi || !Number.isFinite(dpi) || dpi < 36 || dpi > 2400) return blob;
  if (typeof blob.arrayBuffer !== 'function' || blob.size < 33) return blob;
  const raw = new Uint8Array(await blob.arrayBuffer());
  for (let i = 0; i < PNG_SIGNATURE.length; i++) if (raw[i] !== PNG_SIGNATURE[i]) return blob;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const ihdrLength = view.getUint32(8, false);
  const insertAt = 8 + 12 + ihdrLength;
  if (insertAt > raw.byteLength) return blob;
  const phys = makePhysChunk(dpi);

  // Strip any existing pHYs chunk before inserting the updated one after IHDR.
  const parts: Uint8Array[] = [raw.subarray(0, insertAt), phys];
  let offset = insertAt;
  let chunkStart = insertAt;
  while (offset + 12 <= raw.byteLength) {
    const length = view.getUint32(offset, false);
    const total = 12 + length;
    if (offset + total > raw.byteLength) break;
    const isPhys = raw[offset + 4] === 0x70 && raw[offset + 5] === 0x48 && raw[offset + 6] === 0x59 && raw[offset + 7] === 0x73;
    if (isPhys) {
      if (offset > chunkStart) parts.push(raw.subarray(chunkStart, offset));
      chunkStart = offset + total;
    }
    offset += total;
  }
  if (chunkStart < raw.byteLength) parts.push(raw.subarray(chunkStart));
  const totalBytes = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(totalBytes);
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  return new Blob([out], { type: 'image/png' });
}
