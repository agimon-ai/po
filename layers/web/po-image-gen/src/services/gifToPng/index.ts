import { MAX_GIF_PIXELS, PNG_SIGNATURE } from '../../constants/imagegen';
import { pngCrc32 } from '../imagePng';

const GIF_HEADERS = ['GIF87a', 'GIF89a'];
const MAX_LZW_CODES = 4096;
const MAX_LZW_BITS = 12;
// Interlaced GIFs store rows in four passes: [first row, step].
const INTERLACE_PASSES = [
  [0, 8],
  [4, 8],
  [2, 4],
  [1, 2],
] as const;

function malformed(reason: string): Error {
  return new Error(`Reference GIF is malformed: ${reason}.`);
}

export function isGif(bytes: Uint8Array): boolean {
  return bytes.length >= 6 && GIF_HEADERS.includes(String.fromCharCode(...bytes.subarray(0, 6)));
}

/**
 * The first frame of a GIF as an RGBA PNG, as Codex sends GIF references. Strict where common decoders are lax:
 * every read is bounds-checked, an LZW code may only name an entry that already exists (so no lookup chain can
 * loop), and the canvas is size-checked before it is allocated. Work stays linear in the file and the pixel count.
 */
export async function gifToPng(bytes: Uint8Array): Promise<Uint8Array> {
  if (!isGif(bytes)) throw malformed('it has no GIF87a or GIF89a header');
  let offset = 6;
  const take = (count: number): Uint8Array => {
    if (offset + count > bytes.length) throw malformed('the file ends early');
    offset += count;
    return bytes.subarray(offset - count, offset);
  };
  const byte = (): number => take(1)[0]!;
  const word = (): number => byte() | (byte() << 8);
  const colourTable = (flags: number): Uint8Array | undefined =>
    flags & 0x80 ? take(3 * (2 << (flags & 7))) : undefined;
  const subBlocks = (): Uint8Array[] => {
    const blocks: Uint8Array[] = [];
    for (let size = byte(); size !== 0; size = byte()) blocks.push(take(size));
    return blocks;
  };

  const width = word();
  const height = word();
  if (width === 0 || height === 0) throw malformed('its size is zero');
  if (width * height > MAX_GIF_PIXELS) throw new Error(`Reference GIF is larger than ${MAX_GIF_PIXELS} pixels.`);
  const screenFlags = byte();
  take(2); // Background colour and aspect ratio do not affect the first frame.
  const globalColours = colourTable(screenFlags);

  let transparent: number | undefined;
  for (let block = byte(); block !== 0x2c; block = byte()) {
    if (block === 0x3b) throw malformed('it has no image');
    if (block !== 0x21) throw malformed(`it has an unknown block 0x${block.toString(16)}`);
    const label = byte();
    const blocks = subBlocks();
    if (label === 0xf9) {
      const control = blocks[0];
      if (control?.length !== 4) throw malformed('its graphic control block is invalid');
      transparent = control[0]! & 1 ? control[3] : undefined;
    }
  }

  const left = word();
  const top = word();
  const frameWidth = word();
  const frameHeight = word();
  if (frameWidth === 0 || frameHeight === 0 || left + frameWidth > width || top + frameHeight > height)
    throw malformed('its first frame lies outside the image');
  const frameFlags = byte();
  const colours = colourTable(frameFlags) ?? globalColours;
  if (!colours) throw malformed('it has no colour table');
  const minCodeSize = byte();
  if (minCodeSize < 2 || minCodeSize > 8) throw malformed('its LZW code size is invalid');
  const data = concat(subBlocks());

  const pixels = frameWidth * frameHeight;
  const indices = new Uint8Array(pixels);
  const prefix = new Uint16Array(MAX_LZW_CODES);
  const suffix = new Uint8Array(MAX_LZW_CODES);
  const firstOf = new Uint8Array(MAX_LZW_CODES);
  const lengthOf = new Uint16Array(MAX_LZW_CODES);
  const clear = 1 << minCodeSize;
  const end = clear + 1;
  for (let code = 0; code < clear; code += 1) {
    suffix[code] = code;
    firstOf[code] = code;
    lengthOf[code] = 1;
  }
  let codeSize = minCodeSize + 1;
  let next = clear + 2;
  let previous = -1;
  let written = 0;
  const totalBits = data.length * 8;
  for (let bit = 0; written < pixels && bit + codeSize <= totalBits;) {
    let code = 0;
    for (let index = 0; index < codeSize; index += 1, bit += 1) code |= ((data[bit >> 3]! >> (bit & 7)) & 1) << index;
    if (code === clear) {
      codeSize = minCodeSize + 1;
      next = clear + 2;
      previous = -1;
      continue;
    }
    if (code === end) break;
    if (previous === -1) {
      if (code > clear) throw malformed('its image data starts with an undefined LZW code');
    } else {
      if (code > next) throw malformed('its image data has an undefined LZW code');
      if (next < MAX_LZW_CODES) {
        // The new entry is the previous string plus the first byte of this one; when this code is that very
        // entry (code === next), its first byte is the previous string's first byte.
        prefix[next] = previous;
        suffix[next] = code < next ? firstOf[code]! : firstOf[previous]!;
        firstOf[next] = firstOf[previous]!;
        lengthOf[next] = lengthOf[previous]! + 1;
        next += 1;
        if (next === 1 << codeSize && codeSize < MAX_LZW_BITS) codeSize += 1;
      }
    }
    // Write the string backwards from its last byte; prefixes always name lower codes, so this walk ends.
    const length = lengthOf[code]!;
    for (let index = length - 1, entry = code; index >= 0; index -= 1, entry = prefix[entry]!) {
      if (written + index < pixels) indices[written + index] = suffix[entry]!;
    }
    written = Math.min(pixels, written + length);
    previous = code;
  }

  const rows: number[] = [];
  if (frameFlags & 0x40) {
    for (const [first, step] of INTERLACE_PASSES) for (let row = first; row < frameHeight; row += step) rows.push(row);
  } else for (let row = 0; row < frameHeight; row += 1) rows.push(row);
  // Pixels the stream never reached stay transparent, as browsers show a short GIF.
  const canvas = new Uint8Array(width * height * 4);
  for (let pixel = 0; pixel < written; pixel += 1) {
    const index = indices[pixel]!;
    if (index === transparent) continue;
    if (index * 3 + 2 >= colours.length) throw malformed('its image data names a colour outside its colour table');
    const target = ((top + rows[Math.floor(pixel / frameWidth)]!) * width + left + (pixel % frameWidth)) * 4;
    canvas.set(colours.subarray(index * 3, index * 3 + 3), target);
    canvas[target + 3] = 255;
  }
  return encodePng(width, height, canvas);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(data.length + 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, data.length);
  bytes.set(new TextEncoder().encode(type), 4);
  bytes.set(data, 8);
  view.setUint32(8 + data.length, pngCrc32(bytes, 4, 8 + data.length));
  return bytes;
}

async function encodePng(width: number, height: number, rgba: Uint8Array): Promise<Uint8Array> {
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8; // Bit depth.
  header[9] = 6; // RGBA.
  const stride = width * 4;
  const scanlines = new Uint8Array(height * (stride + 1));
  for (let row = 0; row < height; row += 1) {
    scanlines.set(rgba.subarray(row * stride, (row + 1) * stride), row * (stride + 1) + 1);
  }
  const compressed = new Blob([scanlines]).stream().pipeThrough(new CompressionStream('deflate'));
  const data = new Uint8Array(await new Response(compressed).arrayBuffer());
  return concat([
    Uint8Array.from(PNG_SIGNATURE),
    chunk('IHDR', header),
    chunk('IDAT', data),
    chunk('IEND', new Uint8Array(0)),
  ]);
}
