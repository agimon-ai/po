import { afterEach, describe, expect, it, vi } from 'vitest';

import { authorMarkdownMediaDocument } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorMarkdownMedia';

// The shared helper turns a blob SVG into a sized data URL; its own tests cover how.
vi.mock('@agimon-ai/po-web-components', () => ({
  drawableImageUrl: async (url: string) => (url === 'blob:chart' ? 'data:image/svg+xml;charset=utf-8,sized' : url),
}));

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);

/** Node has no Image or canvas: stand-ins record what the browser would draw. */
function stubBrowser({
  width = 2000,
  height = 1000,
  blob = new Blob([PNG], { type: 'image/png' }) as Blob | null,
  toBlobError,
}: { width?: number; height?: number; blob?: Blob | null; toBlobError?: Error } = {}) {
  const drawn: { src?: string; size?: [number, number] } = {};
  vi.stubGlobal(
    'Image',
    class {
      naturalWidth = width;
      naturalHeight = height;
      set src(value: string) {
        drawn.src = value;
      }
      decode() {
        return Promise.resolve();
      }
    },
  );
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ drawImage: () => (drawn.size = [canvas.width, canvas.height]) }),
    toBlob: (resolve: (value: Blob | null) => void) => {
      if (toBlobError) throw toBlobError;
      resolve(blob);
    },
  };
  vi.stubGlobal('document', { createElement: () => canvas });
  return drawn;
}

afterEach(() => vi.unstubAllGlobals());

describe('authorMarkdownMediaDocument', () => {
  it('holds a mermaid diagram as content-addressed PNG bytes with its provenance', async () => {
    const drawn = stubBrowser();
    const input = await authorMarkdownMediaDocument(
      {
        kind: 'mermaid',
        title: 'Diagram',
        url: 'data:image/svg+xml;charset=utf-8,x',
        documentPath: 'docs/a.md',
        mermaidSource: 'graph TD;'.repeat(2000),
      },
      new AbortController().signal,
    );
    expect(drawn.src).toBe('data:image/svg+xml;charset=utf-8,x');
    expect(drawn.size).toEqual([2000, 1000]);
    expect(input).toMatchObject({ kind: 'image', title: 'Diagram', imageData: btoa(String.fromCharCode(...PNG)) });
    expect(input.path).toBe(`markdown-media/${input.sourceSha256}.png`);
    expect(input.markdownMedia).toMatchObject({ kind: 'mermaid', documentPath: 'docs/a.md' });
    expect(input.markdownMedia?.mermaidSource).toHaveLength(8 * 1024);
    expect(input.markdownMedia).not.toHaveProperty('sourcePath');
  });

  it('draws what the shared helper returns and caps the raster size', async () => {
    const drawn = stubBrowser({ width: 8192, height: 100 });
    const input = await authorMarkdownMediaDocument(
      { kind: 'image', title: 'Chart', url: 'blob:chart', sourcePath: 'charts/c.svg' },
      new AbortController().signal,
    );
    expect(drawn.src).toBe('data:image/svg+xml;charset=utf-8,sized');
    expect(drawn.size).toEqual([4096, 50]);
    expect(input.markdownMedia).toEqual({ kind: 'image', sourcePath: 'charts/c.svg' });
  });

  it('keeps a raster blob URL and refuses pictures it cannot draw', async () => {
    const drawn = stubBrowser();
    await authorMarkdownMediaDocument({ kind: 'image', title: 'p', url: 'blob:p' }, new AbortController().signal);
    expect(drawn.src).toBe('blob:p');
    stubBrowser({ width: 0 });
    await expect(
      authorMarkdownMediaDocument({ kind: 'image', title: 'p', url: 'https://x/p.png' }, new AbortController().signal),
    ).rejects.toThrow('no size');
    stubBrowser({ blob: null });
    await expect(
      authorMarkdownMediaDocument({ kind: 'image', title: 'p', url: 'https://x/p.png' }, new AbortController().signal),
    ).rejects.toThrow('could not be prepared');
  });

  it('preserves the cause when canvas.toBlob throws', async () => {
    const cause = new DOMException('tainted', 'SecurityError');
    stubBrowser({ toBlobError: cause });
    await expect(
      authorMarkdownMediaDocument({ kind: 'image', title: 'p', url: 'https://x/p.png' }, new AbortController().signal),
    ).rejects.toMatchObject({ message: expect.stringContaining('another site'), cause });
  });
});
