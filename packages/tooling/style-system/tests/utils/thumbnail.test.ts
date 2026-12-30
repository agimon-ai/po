import sharp from 'sharp';
import { describe, expect, it } from 'vitest';

import { createNodeStyleSystemHost } from '../../src/bin/nodeHost';
import { encodeStoryThumbnail, STORY_THUMBNAIL_HEIGHT, STORY_THUMBNAIL_WIDTH } from '../../src/utils/thumbnail';

describe('encodeStoryThumbnail', () => {
  it('resizes a PNG screenshot into a 144x92 WebP thumbnail', async () => {
    const source = await sharp({
      create: { width: 400, height: 300, channels: 4, background: { r: 24, g: 120, b: 220, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const thumbnail = await encodeStoryThumbnail(new Uint8Array(source), { host: createNodeStyleSystemHost() });
    expect(thumbnail.format).toBe('webp');
    expect(thumbnail.contentType).toBe('image/webp');
    expect(thumbnail.width).toBe(STORY_THUMBNAIL_WIDTH);
    expect(thumbnail.height).toBe(STORY_THUMBNAIL_HEIGHT);
    expect(thumbnail.bytes.byteLength).toBeGreaterThan(0);

    const metadata = await sharp(Buffer.from(thumbnail.bytes)).metadata();
    expect(metadata.format).toBe('webp');
    expect(metadata.width).toBe(144);
    expect(metadata.height).toBe(92);
  });

  it('rejects invalid image input', async () => {
    await expect(
      encodeStoryThumbnail(new Uint8Array([1, 2, 3, 4]), { host: createNodeStyleSystemHost() }),
    ).rejects.toThrow();
  });

  it('fails explicitly when no thumbnail host or encoder is injected', async () => {
    await expect(encodeStoryThumbnail(new Uint8Array([1, 2, 3, 4]))).rejects.toThrow(
      'encodeStoryThumbnail requires an injected StyleSystemHost.thumbnail service or encoder.',
    );
  });
});
