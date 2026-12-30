import { describe, expect, it } from 'vitest';

import { authorHtmlPolicy } from '../src/components/richActivity/authorHtmlPolicy';
import {
  assertAuthorActive,
  authorCaptureSize,
  authorVideoFrameRate,
  authorVideoFrameTime,
  detachAuthorMedia,
  MAX_IMAGE_BYTES,
  validateAuthorCrop,
} from '../src/components/richActivity/authorMediaValidation';

const png = () => ({ sessionId: 's', mimeType: 'image/png', bytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]) });
describe('native Author byte boundary', () => {
  it('detaches admitted bytes', () => {
    const source = png();
    const result = detachAuthorMedia('s', source);
    source.bytes[0] = 0;
    expect(result.bytes[0]).toBe(137);
    expect(result.bytes.buffer).not.toBe(source.bytes.buffer);
  });
  it('rejects session mismatch, empty sessions, URLs, MIME spoofing and oversized media', () => {
    expect(() => detachAuthorMedia('other', png())).toThrow('another session');
    expect(() => detachAuthorMedia('', { ...png(), sessionId: '' })).toThrow();
    expect(() => detachAuthorMedia('s', { ...png(), bytes: 'https://example.test/a.png' as never })).toThrow();
    expect(() => detachAuthorMedia('s', { ...png(), mimeType: 'image/svg+xml' })).toThrow();
    expect(() => detachAuthorMedia('s', { ...png(), mimeType: 'application/pdf' })).toThrow('declared type');
    expect(() => detachAuthorMedia('s', { ...png(), bytes: new Uint8Array() })).toThrow();
    expect(() => detachAuthorMedia('s', { ...png(), bytes: new Uint8Array(MAX_IMAGE_BYTES + 1) })).toThrow();
  });
  it('admits native PDF and supported video signatures only', () => {
    for (const [mimeType, bytes] of [
      ['application/pdf', [37, 80, 68, 70, 45]],
      ['video/mp4', [0, 0, 0, 20, 102, 116, 121, 112, 0, 0, 0, 0]],
      ['video/webm', [26, 69, 223, 163]],
    ] as const)
      expect(detachAuthorMedia('s', { sessionId: 's', mimeType, bytes: new Uint8Array(bytes) }).mimeType).toBe(
        mimeType,
      );
  });
  it('accepts edge crops but rejects fractional, outside, negative and excessive rectangles', () => {
    expect(() => validateAuthorCrop({ originX: 0, originY: 0, width: 10, height: 20 }, 10, 20)).not.toThrow();
    for (const rect of [
      { originX: -1, originY: 0, width: 1, height: 1 },
      { originX: 0.5, originY: 0, width: 1, height: 1 },
      { originX: 9, originY: 0, width: 2, height: 1 },
      { originX: 0, originY: 0, width: 0, height: 1 },
    ])
      expect(() => validateAuthorCrop(rect, 10, 20)).toThrow();
    expect(() => validateAuthorCrop({ originX: 0, originY: 0, width: 1, height: 1 }, 100000, 100000)).toThrow();
  });
  it('rejects aborted work', () => {
    const controller = new AbortController();
    controller.abort();
    expect(() => assertAuthorActive(controller.signal)).toThrow('cancelled');
  });
});
describe('native Author capture pixel budget', () => {
  it('converts iOS points without multiplying the raster size twice', () => {
    expect(authorCaptureSize(1110, 834, 1600, 3)).toEqual({ width: 370, height: 278 });
    expect(authorCaptureSize(1110, 834, 1600, 1)).toEqual({ width: 1110, height: 834 });
    for (const density of [1, 2, 3]) {
      const size = authorCaptureSize(2400, 1800, 1600, density);
      expect(size.width * density).toBeCloseTo(1600);
      expect(size.height * density).toBeCloseTo(1200);
    }
    expect(authorCaptureSize(3, 3, 1, 3)).toEqual({ width: 1 / 3, height: 1 / 3 });
  });
  it('rejects invalid dimensions and scales', () => {
    for (const args of [
      [0, 10, 1600, 3],
      [10, 10, 0, 3],
      [10, 10, 1600, 0],
      [10, 10, 1600, NaN],
    ])
      expect(() => authorCaptureSize(args[0]!, args[1]!, args[2]!, args[3]!)).toThrow();
  });
});
describe('native Author video frame timing', () => {
  it('uses only a reported selected or sole track frame rate', () => {
    expect(authorVideoFrameRate(24000 / 1001, [{ frameRate: 60 }])).toBe(24000 / 1001);
    expect(authorVideoFrameRate(null, [{ frameRate: 24 }])).toBe(24);
    expect(authorVideoFrameRate(undefined, [{ frameRate: 24 }, { frameRate: 60 }])).toBeNull();
    for (const rate of [null, 0, -1, NaN, Infinity]) expect(authorVideoFrameRate(rate, [])).toBeNull();
  });
  it('steps in the requested direction at the reported rate and clamps to media bounds', () => {
    expect(authorVideoFrameTime(1, 10, 24, 1)).toBeCloseTo(1 + 1 / 24);
    expect(authorVideoFrameTime(1, 10, 24000 / 1001, -1)).toBeCloseTo(1 - 1001 / 24000);
    expect(authorVideoFrameTime(0, 10, 24, -1)).toBe(0);
    expect(authorVideoFrameTime(10, 10, 24, 1)).toBe(10);
    expect(authorVideoFrameTime(0, 0, 24, 1)).toBe(0);
  });
  it('refuses unknown metadata and invalid playback times rather than guessing a frame interval', () => {
    for (const [current, duration, rate, direction] of [
      [1, 10, 0, 1],
      [1, 10, NaN, 1],
      [NaN, 10, 24, 1],
      [-1, 10, 24, 1],
      [1, -1, 24, 1],
      [1, Infinity, 24, 1],
      [1, 10, 24, 0],
    ])
      expect(() => authorVideoFrameTime(current!, duration!, rate!, direction as -1 | 1)).toThrow();
  });
});
describe('native semantic HTML policy', () => {
  it('removes all resource-capable elements and unknown elements', () => {
    const policy = authorHtmlPolicy('<p>hello</p>');
    for (const name of [
      'img',
      'image',
      'svg',
      'iframe',
      'script',
      'style',
      'link',
      'video',
      'audio',
      'object',
      'embed',
      'source',
      'input',
      'form',
      'unknown',
    ])
      expect(policy.ignoreDomNode({ type: 'tag', name }, undefined)).toBe(true);
    expect(policy.ignoreDomNode({ type: 'tag', name: 'strong' }, undefined)).toBe(false);
    expect(policy.ignoreDomNode({ type: 'text' }, undefined)).toBe(false);
  });
  it('strips every attribute including URLs, CSS and handlers', () => {
    const element = {
      attribs: { href: 'https://evil.test', style: 'background:url(https://evil.test)', onclick: 'fetch()' },
    };
    authorHtmlPolicy('').domVisitors.onElement(element);
    expect(element.attribs).toEqual({});
  });
  it('bounds HTML size, markup count and nested rendering depth', () => {
    expect(() => authorHtmlPolicy('a'.repeat(128 * 1024 + 1))).toThrow();
    expect(() => authorHtmlPolicy('<br>'.repeat(10001))).toThrow();
    interface Parent {
      type: string;
      parent?: Parent;
    }
    let parent: Parent = { type: 'tag' };
    for (let i = 0; i < 65; i++) parent = { type: 'tag', parent };
    expect(authorHtmlPolicy('').ignoreDomNode({ type: 'text' }, parent)).toBe(true);
  });
});
