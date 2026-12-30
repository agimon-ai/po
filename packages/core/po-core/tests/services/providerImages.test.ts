import { crc32, deflateSync } from 'node:zlib';

import { createImageFitter } from '@agimon-ai/po-agent/images';
import type { Message } from '@earendil-works/pi-ai';
import { describe, expect, it, vi } from 'vitest';

import { createProviderImageFitter } from '../../src/services/providerImages';
import { formatDimensionNote, resizeImage } from '../../src/services/providerImages/index.edge';

const photon = vi.hoisted(() => ({ prepare: vi.fn() }));
vi.mock('@agimon-ai/po-agent/images/cloudflare', () => ({ createCloudflarePhotonImages: () => photon }));

function png(width: number, height: number): string {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth, grayscale
  const rows = Buffer.alloc((width + 1) * height);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

describe('createProviderImageFitter', () => {
  it('shrinks an oversized stored image and leaves small ones untouched', async () => {
    const small = { type: 'image' as const, data: png(10, 10), mimeType: 'image/png' };
    const large = { type: 'image' as const, data: png(3438, 20), mimeType: 'image/png' };
    const messages: Message[] = [
      { role: 'user', content: [large, small], timestamp: 1 },
      { role: 'user', content: 'text only', timestamp: 2 },
    ];
    const [first, second] = await createProviderImageFitter()(messages);
    const [resized, kept] = (first as Extract<Message, { role: 'user' }>).content as (typeof small)[];
    expect(resized!.data).not.toBe(large.data);
    // A flat fixture stays PNG, whose width sits at byte 16.
    expect(resized!.mimeType).toBe('image/png');
    expect(Buffer.from(resized!.data, 'base64').readUInt32BE(16)).toBe(2000);
    expect(kept).toBe(small);
    expect(second).toBe(messages[1]);
  });
});

describe('edge inline image resizing', () => {
  it('adapts Photon dimensions and applies the configured limits', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    photon.prepare.mockResolvedValue({
      data: 'c21hbGw=',
      mimeType: 'image/jpeg',
      resized: { from: { width: 4000, height: 3000 }, to: { width: 1000, height: 750 } },
    });
    const result = await resizeImage(bytes, 'image/png', { maxWidth: 1000, maxHeight: 1000 });
    expect(photon.prepare).toHaveBeenLastCalledWith(bytes, 'image/png', {
      maxWidth: 1000,
      maxHeight: 1000,
      maxBytes: 4.5 * 1024 * 1024,
    });
    expect(result).toEqual({
      data: 'c21hbGw=',
      mimeType: 'image/jpeg',
      originalWidth: 4000,
      originalHeight: 3000,
      width: 1000,
      height: 750,
      wasResized: true,
    });
    expect(formatDimensionNote(result!)).toBe(
      '[Image: original 4000x3000, displayed at 1000x750. Multiply coordinates by 4.00 to map to original image.]',
    );
  });

  it('does not attach a dimension note to unchanged images and declines undecodable ones', async () => {
    photon.prepare.mockResolvedValue({ data: 'aW1hZ2U=', mimeType: 'image/png' });
    const result = await resizeImage(new Uint8Array([1]), 'image/png');
    expect(result?.wasResized).toBe(false);
    expect(formatDimensionNote(result!)).toBeUndefined();
    photon.prepare.mockResolvedValue(undefined);
    expect(await resizeImage(new Uint8Array([1]), 'image/png')).toBeNull();
  });
});

describe('createImageFitter', () => {
  const image = (data: string) => ({ type: 'image' as const, data, mimeType: 'image/png' });

  it('resizes each distinct image once per session', async () => {
    const calls: string[] = [];
    const fit = createImageFitter(async (part) => {
      calls.push(part.data);
      return image(`${part.data}-small`);
    });
    const message: Message = { role: 'user', content: [image('a')], timestamp: 1 };
    const [first] = await fit([message]);
    await fit([message]);
    expect((first as Extract<Message, { role: 'user' }>).content).toEqual([image('a-small')]);
    expect(calls).toEqual(['a']);
  });

  it('forgets an image once the context no longer carries it', async () => {
    const calls: string[] = [];
    const fit = createImageFitter(async (part) => {
      calls.push(part.data);
      return image(`${part.data}-small`);
    });
    const withImage: Message = { role: 'user', content: [image('a')], timestamp: 1 };
    const compacted: Message = { role: 'user', content: 'summary', timestamp: 2 };
    await fit([withImage]);
    await fit([compacted]);
    await fit([withImage]);
    expect(calls).toEqual(['a', 'a']);
  });

  it('keeps the original image when the resizer declines or fails', async () => {
    const declined: Message = { role: 'user', content: [image('keep')], timestamp: 1 };
    const failed: Message = { role: 'user', content: [image('broken')], timestamp: 2 };
    const fit = createImageFitter(async (part) => {
      if (part.data === 'broken') throw new Error('undecodable');
      return undefined;
    });
    const [first, second] = await fit([declined, failed]);
    expect(first).toBe(declined);
    expect(second).toBe(failed);
  });
});
