import { crc32, deflateSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { dropInvalidImages, invalidImageReason } from '../../src/schemas/headless';
import { toolAdapter } from '../../src/systems/main/adapters/headlessSessionHost';

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(body));
  return Buffer.concat([head, body, tail]);
}

function png(): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0, 255]))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// The fixture the model API rejected with "CRC error ... IDAT".
const CORRUPT_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=';

describe('invalidImageReason', () => {
  it('accepts a well-formed PNG', () => {
    expect(invalidImageReason(png().toString('base64'), 'image/png')).toBeUndefined();
  });

  it('rejects the corrupt IDAT fixture, a flipped byte, a truncated PNG and non-base64', () => {
    expect(invalidImageReason(CORRUPT_PNG, 'image/png')).toMatch(/checksum/);
    const flipped = png();
    flipped[flipped.length - 20] ^= 0xff;
    expect(invalidImageReason(flipped.toString('base64'), 'image/png')).toMatch(/checksum/);
    expect(invalidImageReason(png().subarray(0, 40).toString('base64'), 'image/png')).toMatch(/truncated/);
    expect(invalidImageReason('not base64 !!', 'image/png')).toMatch(/base64/);
  });

  it('checks the other signatures and ignores unknown types', () => {
    expect(invalidImageReason(Buffer.from([0xff, 0xd8, 0xff]).toString('base64'), 'image/jpeg')).toBeUndefined();
    expect(invalidImageReason(Buffer.from('nope').toString('base64'), 'image/jpeg')).toMatch(/JPEG/);
    expect(invalidImageReason(Buffer.from('GIF89a').toString('base64'), 'image/gif')).toBeUndefined();
    expect(invalidImageReason(Buffer.from('RIFF0000WEBP').toString('base64'), 'image/webp')).toBeUndefined();
    expect(invalidImageReason('AAAA', 'image/svg+xml')).toBeUndefined();
  });
});

describe('dropInvalidImages', () => {
  it('keeps valid images and replaces a bad one with a text note', () => {
    const good = { type: 'image' as const, data: png().toString('base64'), mimeType: 'image/png' };
    const out = dropInvalidImages([
      { type: 'text', text: 'hi' },
      good,
      { type: 'image', data: CORRUPT_PNG, mimeType: 'image/png' },
    ]);
    expect(out[1]).toBe(good);
    expect(out[2]).toEqual({ type: 'text', text: '[image omitted: a PNG chunk failed its checksum]' });
  });
});

describe('toolAdapter', () => {
  const tool = (content: unknown) =>
    toolAdapter(
      { name: 'shot', description: '', parameters: {} as never, execute: async () => ({ content }) as never },
      () => ({}) as never,
      new Set(),
    );
  const run = (adapter: ReturnType<typeof tool>) =>
    adapter.execute('call', {} as never, () => undefined, undefined as never, undefined as never, {} as never);

  it('replaces an undecodable image with a note before the result reaches the model or the history', async () => {
    const good = { type: 'image' as const, data: png().toString('base64'), mimeType: 'image/png' };
    const result = await run(
      tool([{ type: 'text', text: 'hi' }, good, { type: 'image', data: CORRUPT_PNG, mimeType: 'image/png' }]),
    );
    expect(result.content).toEqual([
      { type: 'text', text: 'hi' },
      good,
      { type: 'text', text: '[image omitted: a PNG chunk failed its checksum]' },
    ]);
  });
});
