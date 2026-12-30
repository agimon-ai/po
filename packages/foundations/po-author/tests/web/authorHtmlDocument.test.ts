// @vitest-environment jsdom
import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildAuthorHtmlSource } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorHtml';

const files: Record<string, { body: string; type: string }> = {
  'deck/a.png': { body: 'png', type: 'image/png' },
  'deck/deck.css': { body: 'h1 { background: url(img/bg.png) }', type: 'text/css' },
  'deck/img/bg.png': { body: 'bg', type: 'image/png' },
  'deck/app.js': { body: 'window.ready = true;', type: 'text/javascript' },
  'deck/icon.svg': { body: '<svg/>', type: 'image/svg+xml' },
};

beforeEach(() => {
  bindSessionApiWorkspace(() => 'w');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      const file = files[new URL(input, 'http://po.test').searchParams.get('path') ?? ''];
      return file === undefined
        ? new Response('no', { status: 404 })
        : new Response(file.body, { headers: { 'content-type': file.type } });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe('Author HTML document', () => {
  it('inlines relative assets, keeps external ones, injects the bridge, and names what is missing', async () => {
    const built = await buildAuthorHtmlSource(
      's1',
      'deck/index.html',
      `<!doctype html><html><head>
        <link rel="stylesheet" href="deck.css"><link rel="icon" href="icon.svg">
        <link rel="stylesheet" href="https://cdn.test/x.css">
        <script src="app.js"></script>
        <style>p { background: url(a.png) }</style>
      </head><body>
        <img src="a.png"><img src="gone.png"><img src="https://x.test/b.png"><video poster="a.png"></video>
      </body></html>`,
      new AbortController().signal,
    );
    const page = new DOMParser().parseFromString(built.html, 'text/html');
    expect(built.html.startsWith('<!doctype html>')).toBe(true);
    expect(page.head.firstElementChild?.textContent).toContain('po-author-html:');
    const images = [...page.images].map((image) => image.getAttribute('src'));
    expect(images).toEqual(['data:image/png;base64,cG5n', 'gone.png', 'https://x.test/b.png']);
    expect(page.querySelector('video')?.getAttribute('poster')).toBe('data:image/png;base64,cG5n');
    const styles = [...page.querySelectorAll('style')].map((style) => style.textContent);
    expect(styles).toEqual([
      'h1 { background: url("data:image/png;base64,Ymc=") }',
      'p { background: url("data:image/png;base64,cG5n") }',
    ]);
    expect(page.querySelector('link[rel="icon"]')?.getAttribute('href')).toMatch(/^data:image\/svg\+xml;base64,/u);
    expect(page.querySelector('link[rel="stylesheet"]')?.getAttribute('href')).toBe('https://cdn.test/x.css');
    const scripts = [...page.querySelectorAll('script')];
    expect(scripts[1]?.hasAttribute('src')).toBe(false);
    expect(scripts[1]?.textContent).toBe('window.ready = true;');
    expect(built.missing).toEqual(['deck/gone.png']);
  });

  it('builds a page without a doctype and stops when cancelled', async () => {
    const built = await buildAuthorHtmlSource('s1', 'page.html', '<p>hi</p>', new AbortController().signal);
    expect(built.html.startsWith('<html>')).toBe(true);
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    await expect(buildAuthorHtmlSource('s1', 'page.html', '<p>hi</p>', controller.signal)).rejects.toThrow('cancelled');
  });
});
