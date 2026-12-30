import { crc32, inflateSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { gifToPng, isGif } from '../../../src/services/gifToPng';

const COLOURS = [
  [255, 0, 0],
  [0, 255, 0],
  [0, 0, 255],
  [255, 255, 255],
];

interface Frame {
  left?: number;
  top?: number;
  width: number;
  height: number;
  /** Raw LZW codes; defaults to literal codes for `indices`, each after a clear so the code size stays fixed. */
  codes?: number[];
  indices?: number[];
  interlace?: boolean;
  palette?: number[][];
}

function table(colours: number[][] | undefined): { flags: number; bytes: number[] } {
  if (!colours) return { flags: 0, bytes: [] };
  let bits = 1;
  while (1 << bits < colours.length) bits += 1;
  const padded = [...colours, ...Array.from({ length: (1 << bits) - colours.length }, () => [0, 0, 0])];
  return { flags: 0x80 | (bits - 1), bytes: padded.flat() };
}

function pack(codes: number[], size: number): number[] {
  const bytes: number[] = [];
  let bit = 0;
  for (const code of codes) {
    for (let index = 0; index < size; index += 1, bit += 1) {
      if ((bit & 7) === 0) bytes.push(0);
      bytes[bytes.length - 1]! |= ((code >> index) & 1) << (bit & 7);
    }
  }
  return bytes;
}

function gif(options: {
  width: number;
  height: number;
  palette?: number[][];
  transparent?: number;
  frames: Frame[];
  minCodeSize?: number;
}): Uint8Array {
  const word = (value: number) => [value & 0xff, value >> 8];
  const global = table(options.palette);
  const minCodeSize = options.minCodeSize ?? 2;
  const clear = 1 << minCodeSize;
  const bytes = [
    ...Buffer.from('GIF89a'),
    ...word(options.width),
    ...word(options.height),
    global.flags,
    0,
    0,
    ...global.bytes,
  ];
  if (options.transparent !== undefined) bytes.push(0x21, 0xf9, 4, 1, 0, 0, options.transparent, 0);
  for (const frame of options.frames) {
    const local = table(frame.palette);
    const codes = frame.codes ?? [...(frame.indices ?? []).flatMap((index) => [clear, index]), clear + 1];
    const data = pack(codes, minCodeSize + 1);
    bytes.push(0x2c, ...word(frame.left ?? 0), ...word(frame.top ?? 0), ...word(frame.width), ...word(frame.height));
    bytes.push(local.flags | (frame.interlace ? 0x40 : 0), ...local.bytes, minCodeSize);
    for (let start = 0; start < data.length; start += 255) {
      const block = data.slice(start, start + 255);
      bytes.push(block.length, ...block);
    }
    bytes.push(0);
  }
  bytes.push(0x3b);
  return Uint8Array.from(bytes);
}

/** Decodes the single-IDAT RGBA PNG gifToPng writes into rows of [r, g, b, a] pixels. */
function readPng(bytes: Uint8Array): number[][][] {
  expect(Buffer.isBuffer(bytes)).toBe(false);
  const png = Buffer.from(bytes);
  expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const length = png.readUInt32BE(33);
  expect(png.subarray(37, 41).toString('latin1')).toBe('IDAT');
  expect(png.readUInt32BE(41 + length)).toBe(crc32(png.subarray(37, 41 + length)));
  const raw = inflateSync(png.subarray(41, 41 + length));
  return Array.from({ length: height }, (_, row) =>
    Array.from({ length: width }, (_, column) => {
      const start = row * (width * 4 + 1) + 1 + column * 4;
      return [...raw.subarray(start, start + 4)];
    }),
  );
}

const RED = [255, 0, 0, 255];
const GREEN = [0, 255, 0, 255];
const BLUE = [0, 0, 255, 255];
const WHITE = [255, 255, 255, 255];
const CLEAR = [0, 0, 0, 0];

describe('gifToPng', () => {
  it('converts the first frame to exact RGBA pixels and ignores later frames', async () => {
    const bytes = gif({
      width: 2,
      height: 2,
      palette: COLOURS,
      frames: [
        { width: 2, height: 2, indices: [0, 1, 2, 3] },
        { width: 2, height: 2, indices: [3, 3, 3, 3] },
      ],
    });
    expect(isGif(bytes)).toBe(true);
    expect(readPng(await gifToPng(bytes))).toEqual([
      [RED, GREEN],
      [BLUE, WHITE],
    ]);
  });

  it('decodes table-built LZW strings, including a code that names the entry being built', async () => {
    // After clear: 0 (literal), then 6, which is the entry being built ("0 0"), then end; three pixels stay unset.
    const bytes = gif({
      width: 6,
      height: 1,
      palette: COLOURS,
      frames: [{ width: 6, height: 1, codes: [4, 0, 6, 5] }],
    });
    expect(readPng(await gifToPng(bytes))).toEqual([[RED, RED, RED, CLEAR, CLEAR, CLEAR]]);
  });

  it('honours transparency, frame offsets, local palettes and interlacing', async () => {
    const offset = gif({
      width: 3,
      height: 2,
      transparent: 1,
      frames: [{ left: 1, top: 1, width: 2, height: 1, indices: [0, 1], palette: COLOURS }],
    });
    expect(readPng(await gifToPng(offset))).toEqual([
      [CLEAR, CLEAR, CLEAR],
      [CLEAR, RED, CLEAR],
    ]);
    // Rows are stored in pass order 0, 2, 1, 3.
    const interlaced = gif({
      width: 1,
      height: 4,
      palette: COLOURS,
      frames: [{ width: 1, height: 4, indices: [0, 2, 1, 3], interlace: true }],
    });
    expect(readPng(await gifToPng(interlaced))).toEqual([[RED], [GREEN], [BLUE], [WHITE]]);
  });

  it.each([
    ['a first code that is not a literal', [4, 6, 5], /starts with an undefined LZW code/u],
    ['a code beyond the next free entry', [4, 0, 7, 5], /undefined LZW code/u],
  ])('rejects %s quickly', async (_name, codes, message) => {
    const bytes = gif({ width: 4, height: 4, palette: COLOURS, frames: [{ width: 4, height: 4, codes }] });
    const started = performance.now();
    await expect(gifToPng(bytes)).rejects.toThrow(message);
    expect(performance.now() - started).toBeLessThan(100);
  });

  it('rejects malformed structure before decoding pixels', async () => {
    const valid = gif({ width: 2, height: 1, palette: COLOURS, frames: [{ width: 2, height: 1, indices: [0, 1] }] });
    const cases: Array<[Uint8Array, RegExp]> = [
      [valid.subarray(0, valid.length - 6), /ends early/u],
      [Uint8Array.from([...Buffer.from('GIF89a'), 0xff, 0xff, 0xff, 0xff]), /larger than 16777216 pixels/u],
      [
        gif({ width: 2, height: 1, palette: COLOURS, frames: [{ left: 1, width: 2, height: 1, indices: [0] }] }),
        /outside/u,
      ],
      [gif({ width: 2, height: 1, frames: [{ width: 2, height: 1, indices: [0, 1] }] }), /no colour table/u],
      [
        gif({ width: 1, height: 1, palette: COLOURS, minCodeSize: 9, frames: [{ width: 1, height: 1, codes: [] }] }),
        /code size/u,
      ],
      [
        gif({ width: 1, height: 1, palette: COLOURS.slice(0, 2), frames: [{ width: 1, height: 1, indices: [3] }] }),
        /outside its colour table/u,
      ],
      [gif({ width: 1, height: 1, palette: COLOURS, frames: [] }), /no image/u],
      [Buffer.from('GIF90a'), /no GIF87a or GIF89a header/u],
    ];
    for (const [bytes, message] of cases) await expect(gifToPng(bytes)).rejects.toThrow(message);
  });
});
