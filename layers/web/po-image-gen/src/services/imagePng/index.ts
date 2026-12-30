export const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});
export function pngCrc32(bytes: Uint8Array, start: number, end: number): number {
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) crc = CRC_TABLE[(crc ^ bytes[i]!) & 255]! ^ (crc >>> 8);
  return ~crc >>> 0;
}
function invalid(): never {
  throw new Error('Invalid or oversized PNG image.');
}
export function imageByteLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1) invalid();
  return Math.min(limit, MAX_IMAGE_BYTES);
}
function header(bytes: Uint8Array) {
  if (bytes.length < 33 || !SIGNATURE.every((b, i) => bytes[i] === b)) invalid();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) invalid();
  const width = view.getUint32(16),
    height = view.getUint32(20);
  if (!width || !height || width > 8192 || height > 8192 || width * height > 16_777_216) invalid();
  const depth = view.getUint8(24),
    color = view.getUint8(25);
  if (
    ![0, 2, 3, 4, 6].includes(color) ||
    ![1, 2, 4, 8, 16].includes(depth) ||
    (color === 3 && depth === 16) ||
    (color !== 0 && color !== 3 && depth < 8) ||
    bytes[26] ||
    bytes[27] ||
    view.getUint8(28) > 1
  )
    invalid();
  return { width, height };
}
/** Check PNG framing, CRCs and canvas bounds without inflating provider-controlled pixel data. */
export function validateImagePng(bytes: Uint8Array, maxBytes = MAX_IMAGE_BYTES) {
  if (bytes.length > imageByteLimit(maxBytes)) invalid();
  const dimensions = header(bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  let dataLength = 0,
    ended = false,
    palette = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const size = view.getUint32(offset);
    const end = offset + 8 + size;
    if (end + 4 > bytes.length) invalid();
    if (pngCrc32(bytes, offset + 4, end) !== view.getUint32(end)) invalid();
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    if (type === 'IHDR') {
      if (offset !== 8) invalid();
    } else if (type === 'PLTE') {
      if (palette || dataLength || !size || size > 768 || size % 3 || bytes[25] === 0 || bytes[25] === 4) invalid();
      palette = true;
    } else if (type === 'IDAT') {
      if (ended || (bytes[25] === 3 && !palette)) invalid();
      dataLength += size;
    } else if (type === 'IEND') {
      if (size || dataLength < 8 || end + 4 !== bytes.length) invalid();
      return dimensions;
    } else {
      if (!/^[a-z][A-Za-z][A-Z][A-Za-z]$/.test(type) || type === 'acTL') invalid();
      if (dataLength) ended = true;
    }
    offset = end + 4;
  }
  return invalid();
}
/** Decode canonical base64 in bounded slices, checking dimensions before allocating the original. */
export function decodeImagePng(data: string, maxBytes = MAX_IMAGE_BYTES): Uint8Array {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  const length = (data.length / 4) * 3 - padding;
  if (data.length % 4 || length < 57 || length > imageByteLimit(maxBytes)) invalid();
  const tail = data.slice(-4);
  if (!/^[A-Za-z0-9+/]{2,4}={0,2}$/.test(tail) || btoa(atob(tail)) !== tail) invalid();
  header(Uint8Array.from(atob(data.slice(0, 44)), (c) => c.charCodeAt(0)));
  const bytes = new Uint8Array(length);
  const chunk = 64 * 1024;
  for (let i = 0; i < data.length; i += chunk) {
    if (!/^[A-Za-z0-9+/]+$/.test(data.slice(i, Math.min(i + chunk, data.length - padding)))) invalid();
    const binary = atob(data.slice(i, i + chunk));
    for (let j = 0; j < binary.length; j++) bytes[(i / 4) * 3 + j] = binary.charCodeAt(j);
  }
  validateImagePng(bytes, maxBytes);
  return bytes;
}
