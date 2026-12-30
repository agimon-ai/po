import type { TranscriptPage } from '@agimon-ai/po-core/sessionProtocol';
import { describe, expect, it, vi } from 'vitest';

import { bindImageReader, imageRefStatus, loadImageRef } from '../../src/web/stores/imageRefStore';

const page = (content: unknown[]): TranscriptPage =>
  ({ entries: [{ type: 'message', id: '7', message: { role: 'user', content } }] }) as unknown as TranscriptPage;

describe('imageRefStore', () => {
  it('reads an image from its saved entry once, and forgets a failed read', async () => {
    const read = vi.fn(async () =>
      page([
        { type: 'text', text: 'look' },
        { type: 'image', data: 'cG5n', mimeType: 'image/png' },
      ]),
    );
    const unbind = bindImageReader('s1', read);

    await expect(loadImageRef('s1', { entryId: '7', part: 1 })).resolves.toBe('cG5n');
    await expect(loadImageRef('s1', { entryId: '7', part: 1 })).resolves.toBe('cG5n');
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith('7');

    await expect(loadImageRef('s1', { entryId: '7', part: 0 })).rejects.toThrow('The referenced image was not found.');
    await expect(loadImageRef('s1', { entryId: '7', part: 0 })).rejects.toThrow('The referenced image was not found.');
    expect(read).toHaveBeenCalledTimes(3);

    unbind();
    await expect(loadImageRef('s1', { entryId: '7', part: 1 })).rejects.toThrow(
      'No transcript reader is bound for this image.',
    );
  });

  it('keeps a newer reader bound when an older fold unbinds late', async () => {
    const unbindOld = bindImageReader('s2', async () => page([]));
    bindImageReader('s2', async () => page([{ type: 'image', data: 'bmV3', mimeType: 'image/png' }]));

    unbindOld();

    await expect(loadImageRef('s2', { entryId: '7', part: 0 })).resolves.toBe('bmV3');
  });

  it('reads an image named by its path, such as an exec call result in the details', async () => {
    const image = { type: 'image', data: 'ZGV0', mimeType: 'image/png' };
    bindImageReader(
      's3',
      async () =>
        ({
          entries: [
            {
              type: 'message',
              id: '9',
              message: { content: [], details: { calls: [{ result: { content: [image] } }] } },
            },
          ],
        }) as unknown as TranscriptPage,
    );

    await expect(
      loadImageRef('s3', { entryId: '9', path: ['details', 'calls', 0, 'result', 'content', 0] }),
    ).resolves.toBe('ZGV0');
    await expect(loadImageRef('s3', { entryId: '9', path: ['details', 'missing', 0] })).rejects.toThrow(
      'The referenced image was not found.',
    );
  });

  it('keeps the latest images within 32 MB and reads a dropped one again', async () => {
    const data = 'x'.repeat(10 * 1024 * 1024);
    const read = vi.fn(async () => page([{ type: 'image', data, mimeType: 'image/png' }]));
    const unbind = bindImageReader('s5', read);
    const show = (entryId: string) => loadImageRef('s5', { entryId, part: 0 });

    for (const entryId of ['1', '2', '3']) await show(entryId);
    // Shown again, so the second image is now the oldest.
    await show('1');
    expect(read).toHaveBeenCalledTimes(3);
    await show('4');
    await show('1');
    await show('3');
    expect(read).toHaveBeenCalledTimes(4);
    await expect(show('2')).resolves.toBe(data);
    expect(read).toHaveBeenCalledTimes(5);
    unbind();
  });

  it('reads an entry once for every image in it asked for together', async () => {
    const image = { type: 'image', data: 'Ym90aA==', mimeType: 'image/png' };
    const read = vi.fn(
      async () =>
        ({
          entries: [
            {
              type: 'message',
              id: '4',
              message: { content: [image], details: { calls: [{ result: { content: [image] } }] } },
            },
          ],
        }) as unknown as TranscriptPage,
    );
    bindImageReader('s4', read);

    await expect(
      Promise.all([
        loadImageRef('s4', { entryId: '4', part: 0 }),
        loadImageRef('s4', { entryId: '4', path: ['details', 'calls', 0, 'result', 'content', 0] }),
      ]),
    ).resolves.toEqual(['Ym90aA==', 'Ym90aA==']);
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe('imageRefStatus', () => {
  it('is loading until every reference has data, and error once any read failed', () => {
    expect(imageRefStatus(['a', 'b'], { a: 'x' }, new Set())).toBe('loading');
    expect(imageRefStatus(['a', 'b'], { a: 'x', b: 'y' }, new Set())).toBe('ready');
    expect(imageRefStatus(['a', 'b'], { a: 'x' }, new Set(['b']))).toBe('error');
    expect(imageRefStatus([], {}, new Set())).toBe('ready');
  });
});
