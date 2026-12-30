import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  drawableImageUrl,
  markdownMediaReview,
  markdownMediaReviewSlot,
  svgImageUrl,
} from '../../src/lib/markdownMedia';

afterEach(() => vi.unstubAllGlobals());

describe('markdown media review slot', () => {
  it('accepts only a version 1 panel contribution', () => {
    const panel = () => null;
    expect(markdownMediaReviewSlot.parse({ version: 1, panel })).toEqual({ version: 1, panel });
    for (const input of [null, 'x', { version: 2, panel }, { version: 1, panel: 'x' }]) {
      expect(markdownMediaReviewSlot.parse(input)).toBeNull();
    }
  });

  it('binds the installed panel to the host props, and is absent without one', () => {
    const panel = () => null;
    const host = {
      sessionId: 's',
      slotData: vi.fn(() => [{ data: { version: 1, panel } }]),
    } as unknown as WebPluginSlotProps;
    const review = markdownMediaReview(host)!;
    const close = vi.fn();
    const media = { kind: 'image' as const, title: 't', url: 'blob:x' };
    const element = review(media, close) as ReactElement<{ media: unknown; onClose: unknown; sessionId: string }>;
    expect(element.type).toBe(panel);
    expect(element.props).toMatchObject({ media, onClose: close, sessionId: 's' });
    expect(host.slotData).toHaveBeenCalledWith(markdownMediaReviewSlot);
    const empty = { slotData: () => [] } as unknown as WebPluginSlotProps;
    expect(markdownMediaReview(empty)).toBeUndefined();
    expect(markdownMediaReview(undefined)).toBeUndefined();
    expect(markdownMediaReview({} as WebPluginSlotProps)).toBeUndefined();
  });
});

describe('svgImageUrl', () => {
  // Node has no DOMParser; a tiny stand-in keeps the sizing decision testable.
  function stubSvg(nodeName: string, attributes: Record<string, string>) {
    const element = {
      nodeName,
      getAttribute: (name: string) => attributes[name] ?? null,
      setAttribute: (name: string, value: string) => (attributes[name] = value),
    };
    vi.stubGlobal(
      'DOMParser',
      class {
        parseFromString(_markup: string, type: string) {
          // Mermaid labels carry HTML `<br>`; an XML parse rejects the whole diagram.
          expect(type).toBe('text/html');
          return { querySelector: () => (nodeName === 'svg' ? element : null) };
        }
      },
    );
    vi.stubGlobal(
      'XMLSerializer',
      class {
        serializeToString() {
          return `<svg ${Object.entries(attributes)
            .map(([key, value]) => `${key}="${value}"`)
            .join(' ')}/>`;
        }
      },
    );
    return (url: string) => decodeURIComponent(url.slice('data:image/svg+xml;charset=utf-8,'.length));
  }

  it('sizes a percentage-width SVG from its viewBox', () => {
    const decode = stubSvg('svg', { width: '100%', viewBox: '4 4 1748.5 791' });
    const sized = decode(svgImageUrl('<svg/>'));
    expect(sized).toContain('width="1748.5"');
    expect(sized).toContain('height="791"');
  });

  it('keeps an absolute size and leaves an unsized SVG without a viewBox alone', () => {
    let decode = stubSvg('svg', { width: '20px', height: '10', viewBox: '0 0 99 99' });
    expect(decode(svgImageUrl('<svg/>'))).toContain('width="20px" height="10"');
    decode = stubSvg('svg', { width: '100%' });
    expect(decode(svgImageUrl('<svg/>'))).toBe('<svg width="100%"/>');
  });

  it('returns unparseable markup unchanged', () => {
    const decode = stubSvg('parsererror', {});
    expect(decode(svgImageUrl('<not svg'))).toBe('<not svg');
  });
});

describe('drawableImageUrl', () => {
  it('passes non-blob URLs through and keeps a raster blob URL', async () => {
    expect(await drawableImageUrl('data:image/png;base64,x')).toBe('data:image/png;base64,x');
    vi.stubGlobal('fetch', async () => new Response('png', { headers: { 'content-type': 'image/png' } }));
    expect(await drawableImageUrl('blob:raster', new AbortController().signal)).toBe('blob:raster');
  });

  it('re-reads a blob SVG as a data URL', async () => {
    vi.stubGlobal('fetch', async () => new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } }));
    vi.stubGlobal(
      'DOMParser',
      class {
        parseFromString() {
          return { querySelector: () => null };
        }
      },
    );
    expect(await drawableImageUrl('blob:svg')).toBe(`data:image/svg+xml;charset=utf-8,${encodeURIComponent('<svg/>')}`);
  });
});
