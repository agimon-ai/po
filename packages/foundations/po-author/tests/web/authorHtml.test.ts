import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  authorCaptureContext,
  createAuthorCapturePacket,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorCapture';
import { authorKindForPath } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorFiles';
import {
  AUTHOR_HTML_ASSET_MAX_BYTES,
  AUTHOR_HTML_CAPTURE_MAX_CHARS,
  authorHtmlAssetPath,
  authorHtmlDataUrl,
  authorHtmlImageBlob,
  createAuthorHtmlAssets,
  parseAuthorHtmlMessage,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorHtml';
import type { AuthorWorkspaceDocument } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorWorkspaceStore';

const view = { scrollX: 0, scrollY: 1080, width: 1920, height: 1080 };

beforeEach(() => bindSessionApiWorkspace(() => 'w'));
afterEach(() => vi.unstubAllGlobals());

function stubFiles(files: Record<string, { body: BodyInit; type: string } | number>) {
  const fetch = vi.fn(async (input: string) => {
    const path = new URL(input, 'http://po.test').searchParams.get('path') ?? '';
    const file = files[path];
    if (file === undefined) return new Response('no', { status: 404 });
    if (typeof file === 'number')
      return new Response(new Uint8Array(file), { headers: { 'content-type': 'image/png' } });
    return new Response(file.body, { headers: { 'content-type': file.type } });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

describe('Author HTML assets', () => {
  it('resolves page-relative URLs from the document folder and leaves the rest alone', () => {
    expect(authorHtmlAssetPath('deck/index.html', 'img/a%20b.png?v=1#x')).toBe('deck/img/a b.png');
    expect(authorHtmlAssetPath('deck/index.html', '../shared/x.css')).toBe('shared/x.css');
    expect(authorHtmlAssetPath('artifact:deck/index.html', 'a.png')).toBe('artifact:deck/a.png');
    for (const url of ['https://x.test/a.png', '//cdn/a.png', 'data:image/png;base64,AA', '#top', ' ', '?q=1']) {
      expect(authorHtmlAssetPath('deck/index.html', url)).toBeUndefined();
    }
    expect(authorHtmlAssetPath('index.html', '../escape.png')).toBeUndefined();
    expect(authorHtmlAssetPath('index.html', '%E0%A4%A.png')).toBeUndefined();
  });

  it('inlines CSS url() assets once each and names the ones it could not load', async () => {
    const fetch = stubFiles({
      'deck/img/bg.png': { body: 'png', type: 'image/png' },
      'deck/huge.png': AUTHOR_HTML_ASSET_MAX_BYTES + 1,
    });
    const assets = createAuthorHtmlAssets('s1', new AbortController().signal);
    const css = await assets.inlineCss(
      'a { background: url(img/bg.png) } b { background: url("img/bg.png") } c { background: url(gone.png) } d { background: url(huge.png) } e { background: url(https://x.test/y.png) }',
      'deck/index.html',
    );
    expect(css).toBe(
      'a { background: url("data:image/png;base64,cG5n") } b { background: url("data:image/png;base64,cG5n") } c { background: url(gone.png) } d { background: url(huge.png) } e { background: url(https://x.test/y.png) }',
    );
    expect(assets.missing).toEqual(['deck/gone.png', 'deck/huge.png']);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls[0]?.[0]).toBe('/api/workspaces/w/sessions/s1/plugins/author/file?path=deck%2Fimg%2Fbg.png');
  });

  it('treats an unbuildable URL as missing but propagates cancellation', async () => {
    bindSessionApiWorkspace(() => {
      throw new Error('no workspace');
    });
    const assets = createAuthorHtmlAssets('s1', new AbortController().signal);
    await expect(assets.load('a.png')).resolves.toBeUndefined();
    expect(assets.missing).toEqual(['a.png']);

    bindSessionApiWorkspace(() => 'w');
    stubFiles({});
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    await expect(createAuthorHtmlAssets('s1', controller.signal).load('a.png')).rejects.toThrow('cancelled');
  });

  it('encodes data URLs with a fallback type', async () => {
    await expect(authorHtmlDataUrl(new Blob(['hi']))).resolves.toBe('data:application/octet-stream;base64,aGk=');
  });
});

describe('Author HTML canvas', () => {
  it('opens .html and .htm as rendered HTML, other markup as text', () => {
    expect(authorKindForPath('deck/index.html')).toBe('html');
    expect(authorKindForPath('artifact:Page.HTM')).toBe('html');
    expect(authorKindForPath('feed.xml')).toBe('text');
  });

  it('accepts only well-formed, bounded messages from the untrusted page', () => {
    expect(parseAuthorHtmlMessage({ type: 'po-author-html:view', ...view })).toEqual({ type: 'view', ...view });
    expect(parseAuthorHtmlMessage({ type: 'po-author-html:view', ...view, width: 0 })).toBeUndefined();
    expect(parseAuthorHtmlMessage({ type: 'other', ...view })).toBeUndefined();
    expect(parseAuthorHtmlMessage('po-author-html:view')).toBeUndefined();
    expect(parseAuthorHtmlMessage({ type: 'po-author-html:inspected', id: '1', view })).toBeUndefined();

    const image = 'data:image/png;base64,iVBORw0KGgo=';
    expect(
      parseAuthorHtmlMessage({
        type: 'po-author-html:inspected',
        id: 3,
        view,
        element: { selector: 'x'.repeat(2000), tag: 'section' },
        quote: 'q'.repeat(2000),
        image,
      }),
    ).toEqual({
      type: 'inspected',
      id: 3,
      view,
      element: { selector: 'x'.repeat(512), tag: 'section' },
      quote: 'q'.repeat(600),
      image,
    });
    const rejected = parseAuthorHtmlMessage({
      type: 'po-author-html:inspected',
      id: 4,
      view,
      element: { selector: 1 },
      image: 'data:text/html;base64,PGgxPg==',
    });
    expect(rejected).toEqual({ type: 'inspected', id: 4, view });
    expect(
      parseAuthorHtmlMessage({
        type: 'po-author-html:inspected',
        id: 5,
        view,
        image: `data:image/png;base64,${'A'.repeat(AUTHOR_HTML_CAPTURE_MAX_CHARS)}`,
      }),
    ).toEqual({ type: 'inspected', id: 5, view });
    expect(authorHtmlImageBlob(image).type).toBe('image/png');
  });

  it('tells the agent which element was marked and to edit the HTML source', () => {
    const document: AuthorWorkspaceDocument = {
      path: 'deck/index.html',
      kind: 'html',
      content: '<h1>Hi</h1>',
      sourceSha256: 'sha',
      annotations: [],
      revisions: [],
      saveRequest: 0,
      version: 1,
      savedVersion: 1,
    };
    const packet = createAuthorCapturePacket('capture', 1, document, [
      {
        id: 'r1',
        documentPath: document.path,
        revision: 1,
        sourceSha256: 'sha',
        comment: 'Make this bigger',
        quote: 'Document Automation',
        mode: 'region',
        anchor: {
          kind: 'html-rect',
          rect: { x: 0.1, y: 0.2, width: 0.5, height: 0.1 },
          element: { selector: 'section:nth-of-type(2) > h1', tag: 'h1' },
        },
        viewport: view,
        createdAt: 1,
      },
    ]);
    const { content } = authorCaptureContext(packet);
    expect(content).toContain('editing this HTML source');
    expect(content).toContain('[rendered page section:nth-of-type(2) > h1, x 10%, y 20%, w 50%, h 10%]');
    expect(content).toContain('Quoted text: Document Automation');
  });
});
