import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { INK_ART, inkLayout } from '../../src/extensions/(frontend)/fill/_lib/inkArt';

const ASSETS = path.resolve(import.meta.dirname, '../../src/extensions/(frontend)/fill/_lib/assets');

/** The canvas size of a WebP with alpha (a VP8X header): two 24-bit little-endian values, each one less. */
function webpSize(file: string): { width: number; height: number } {
  const data = fs.readFileSync(path.join(ASSETS, file));
  expect(data.toString('ascii', 12, 16)).toBe('VP8X');
  return { width: data.readUIntLE(24, 3) + 1, height: data.readUIntLE(27, 3) + 1 };
}

describe('inkArt', () => {
  it('ships layers cut exactly where the layout expects them', () => {
    const { width, height, cut } = INK_ART;
    for (const scheme of ['day', 'night']) {
      expect(webpSize(`${scheme}-right.webp`)).toEqual({ width: width - cut.x1, height });
      expect(webpSize(`${scheme}-top-left.webp`)).toEqual({ width: cut.x1, height: cut.y });
      expect(webpSize(`${scheme}-bottom-left.webp`)).toEqual({ width: cut.x2 + cut.blend, height: height - cut.y });
    }
  });

  it('sizes every layer by the backdrop height', () => {
    expect(inkLayout()).toEqual({
      right: { aspectRatio: '869 / 992' },
      topLeft: { height: '53.226%', maxWidth: 'calc(100% - 87.601cqh)' },
      bottomLeft: { height: '46.774%', maxWidth: 'calc(100% - 76.310cqh)' },
    });
  });
});
