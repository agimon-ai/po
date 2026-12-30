import { describe, expect, it } from 'vitest';

import {
  captureNativeAuthorViewport,
  nativeAuthorCapture,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorNativeCapture';

const digest = 'a'.repeat(64);
const note = { id: 'n1', x: 0.2, y: 0.3, text: 'Change here', sourceSha256: digest };
const viewport = { width: 402, height: 852 };

describe('native Author capture anchors', () => {
  it('keeps panned, scaled layout geometry separate from capture and intrinsic raster dimensions', async () => {
    const geometry = { width: 100, height: 200, zoom: 2, originX: -25, originY: -80 };
    const { capture, viewport: snapshot } = await captureNativeAuthorViewport(
      async () => ({ width: 300, height: 600 }),
      () => geometry,
    );
    const result = nativeAuthorCapture(
      'image',
      1,
      { path: 'a.png', kind: 'image', version: 1, sourceSha256: digest, naturalWidth: 1000, naturalHeight: 2000 },
      [{ ...note, x: 0.25, y: 0.45 }],
      snapshot,
    );
    expect(result.packet.regions[0]?.viewport).toEqual(geometry);
    expect(result.packet.regions[0]?.anchor).toEqual({
      kind: 'image-point',
      point: { x: 0.25, y: 0.45 },
      naturalWidth: 1000,
      naturalHeight: 2000,
    });
    // The source point maps to layout (25,100), then raster (75,300), not the full source image.
    expect(((0.25 * snapshot.width * snapshot.zoom! + snapshot.originX!) * capture.width) / snapshot.width).toBe(75);
    expect(((0.45 * snapshot.height * snapshot.zoom! + snapshot.originY!) * capture.height) / snapshot.height).toBe(
      300,
    );
  });

  it('rejects gestures during asynchronous capture, even if they return to the starting transform', async () => {
    const initial = { width: 100, height: 200, zoom: 2, originX: -25, originY: -80 };
    let current = initial;
    let finish!: () => void;
    const pending = captureNativeAuthorViewport(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
      () => current,
    );
    current = { ...initial, originX: -10 };
    current = { ...initial };
    finish();
    await expect(pending).rejects.toThrow('moved during capture');
    await expect(
      captureNativeAuthorViewport(
        async () => null,
        () => undefined,
      ),
    ).rejects.toThrow('not ready');
  });

  it('retains PDF pages, frame time, cell identity and freehand geometry', () => {
    const pdf = nativeAuthorCapture(
      'pdf',
      1,
      { path: 'a.pdf', kind: 'pdf', version: 1, sourceSha256: digest },
      [{ ...note, page: 2 }],
      viewport,
    );
    expect(pdf.packet.regions[0]?.anchor).toEqual({ kind: 'pdf-page-point', page: 2, point: { x: 0.2, y: 0.3 } });
    const video = nativeAuthorCapture(
      'video',
      1,
      { path: 'a.mp4', kind: 'video', version: 1, sourceSha256: digest },
      [
        {
          ...note,
          timeSeconds: 2.5,
          points: [
            { x: 0.1, y: 0.1 },
            { x: 0.5, y: 0.5 },
          ],
        },
      ],
      viewport,
    );
    expect(video.packet.regions[0]).toMatchObject({
      mode: 'region',
      anchor: { kind: 'video-time-rect', timeSeconds: 2.5 },
      stroke: expect.any(Array),
    });
    const cell = nativeAuthorCapture(
      'cell',
      1,
      {
        path: 'a.csv',
        kind: 'csv',
        version: 1,
        sourceSha256: digest,
        fragments: [{ id: 'cell', kind: 'cell', location: 'B2', text: 'value' }],
      },
      [{ ...note, fragmentId: 'cell' }],
      viewport,
    );
    expect(cell.packet.regions[0]?.anchor).toEqual({ kind: 'cell', fragmentId: 'cell', location: 'B2' });
  });

  it('labels native text viewport feedback without inventing a source selection', () => {
    const result = nativeAuthorCapture(
      'text',
      1,
      { path: 'a.txt', kind: 'text', version: 1, sourceSha256: digest },
      [note],
      viewport,
    );
    expect(result.packet.regions[0]?.comment).toContain('not a source selection');
    expect(result.packet.document.sourceSha256).toBe(digest);
  });

  it('derives selection lines and quote from loaded canonical text, without attaching the whole source', () => {
    const sourceText = 'alpha\r\nbeta😀\r\ngamma';
    const textRange = { startOffset: sourceText.indexOf('beta'), endOffset: sourceText.indexOf('gamma') + 2 };
    const result = nativeAuthorCapture(
      'selection',
      1,
      { path: 'a.md', kind: 'text', version: 1, sourceSha256: digest, sourceText },
      [{ ...note, textRange }],
      viewport,
    );
    expect(result.packet.regions[0]).toMatchObject({
      mode: 'region',
      quote: 'beta😀\r\nga',
      anchor: { kind: 'text-range', ...textRange, startLine: 2, endLine: 3 },
    });
    expect(result.packet.regions[0]?.comment).toBe(note.text);
    expect(result.packet.document).not.toHaveProperty('sourceText');
  });

  it('refuses missing source/digest, invalid source ranges and stale selections', () => {
    const document = { path: 'a.txt', kind: 'text' as const, version: 1, sourceSha256: digest, sourceText: 'one\ntwo' };
    const selection = { ...note, textRange: { startOffset: 0, endOffset: 3 } };
    for (const textRange of [
      { startOffset: -1, endOffset: 2 },
      { startOffset: 1, endOffset: 1 },
      { startOffset: 1, endOffset: 20 },
      { startOffset: 0.5, endOffset: 2 },
      { startOffset: Number.NaN, endOffset: 2 },
    ]) {
      expect(() => nativeAuthorCapture('selection', 1, document, [{ ...selection, textRange }], viewport)).toThrow(
        'outside',
      );
    }
    expect(() =>
      nativeAuthorCapture('selection', 1, { ...document, sourceText: undefined }, [selection], viewport),
    ).toThrow('loaded text');
    expect(() =>
      nativeAuthorCapture('selection', 1, document, [{ ...selection, sourceSha256: undefined }], viewport),
    ).toThrow('source digest');
    expect(() => nativeAuthorCapture('selection', 1, { ...document, kind: 'image' }, [selection], viewport)).toThrow(
      'loaded text',
    );
    expect(() =>
      nativeAuthorCapture('selection', 1, document, [{ ...selection, sourceSha256: 'b'.repeat(64) }], viewport),
    ).toThrow('earlier file version');
  });

  it('refuses stale notes, invalid geometry, missing page/time and oversized collections', () => {
    const document = { path: 'a.pdf', kind: 'pdf' as const, version: 1, sourceSha256: digest };
    expect(() =>
      nativeAuthorCapture('id', 1, document, [{ ...note, sourceSha256: 'b'.repeat(64), page: 1 }], viewport),
    ).toThrow('earlier file version');
    expect(() => nativeAuthorCapture('id', 1, document, [{ ...note, page: 1, x: Number.NaN }], viewport)).toThrow(
      'coordinates',
    );
    expect(() => nativeAuthorCapture('id', 1, document, [note], viewport)).toThrow('page');
    expect(() => nativeAuthorCapture('id', 1, { ...document, kind: 'video' }, [note], viewport)).toThrow('frame time');
    expect(() =>
      nativeAuthorCapture(
        'id',
        1,
        document,
        Array.from({ length: 17 }, (_, i) => ({ ...note, id: String(i), page: 1 })),
        viewport,
      ),
    ).toThrow('16 regions');
  });
});
