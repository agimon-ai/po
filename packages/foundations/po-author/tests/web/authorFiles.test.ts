import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { beforeEach as beforeEachApiRoutes } from 'vitest';
beforeEachApiRoutes(() => bindSessionApiWorkspace(() => 'test-workspace'));
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  authorKindForPath,
  authorMarkdownImagePath,
  loadAuthorDocument,
  saveAuthorDocument,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorFiles';

const SOURCE_SHA = 'a'.repeat(64);
const SAVED_SHA = 'b'.repeat(64);

afterEach(() => vi.unstubAllGlobals());

describe('authorMarkdownImagePath', () => {
  it('reads images beside the document and keeps the artifact scheme', () => {
    expect(authorMarkdownImagePath('artifact:plan/reference/01.md', '../charts/c01.png')).toBe(
      'artifact:plan/charts/c01.png',
    );
    expect(authorMarkdownImagePath('docs/a.md', './img/x.png')).toBe('docs/img/x.png');
    expect(authorMarkdownImagePath('/abs/docs/a.md', '../x.png')).toBe('/abs/x.png');
    expect(() => authorMarkdownImagePath('artifact:a.md', '../x.png')).toThrow();
    expect(() => authorMarkdownImagePath('artifact:a.md', '/etc/x.png')).toThrow();
  });
});

it('opens Mermaid sources as previewable text', () => {
  expect(authorKindForPath('charts/c01.mmd')).toBe('markdown');
  expect(authorKindForPath('artifact:charts/C01.MERMAID')).toBe('markdown');
});

describe('Author browser file seams', () => {
  it('opens a generated image when its first read lands during session recomposition', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ error: 'Session selection is not ready.' }, { status: 503 }))
      .mockResolvedValueOnce(new Response('image bytes', { headers: { 'Content-Type': 'image/png' } }));
    vi.stubGlobal('fetch', fetch);

    const path = 'artifact:generated-images/review.png';
    const url =
      '/api/workspaces/test-workspace/sessions/session/plugins/artifacts/content?path=generated-images%2Freview.png';
    const bytes = new TextEncoder().encode('image bytes');
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) =>
      b.toString(16).padStart(2, '0'),
    ).join('');
    await expect(loadAuthorDocument('session', path)).resolves.toMatchObject({
      path,
      kind: 'image',
      mediaUrl: url,
      sourceSha256: digest,
    });
    expect(fetch.mock.calls.map(([input]) => input)).toEqual([url, url]);
  });

  it.each([403, 503])('does not retry an unrelated artifact refusal (%s)', async (status) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ error: 'Artifact unavailable.' }, { status }));
    vi.stubGlobal('fetch', fetch);

    await expect(loadAuthorDocument('session', 'artifact:generated-images/private.png')).rejects.toThrow(
      String(status),
    );
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('probes large video artifacts with a byte range when the whole-file read returns 413', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ error: 'This artifact is too large to download.' }, { status: 413 }))
      .mockResolvedValueOnce(
        new Response(new Uint8Array([0]), {
          status: 206,
          headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-0/30000000' },
        }),
      );
    vi.stubGlobal('fetch', fetch);

    const path = 'artifact:launch-v4/clip.mp4';
    const url = '/api/workspaces/test-workspace/sessions/session/plugins/artifacts/content?path=launch-v4%2Fclip.mp4';
    await expect(loadAuthorDocument('session', path)).resolves.toMatchObject({ path, kind: 'video', mediaUrl: url });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1]?.[1]).toMatchObject({ headers: { range: 'bytes=0-0' } });
  });
  it('opens a structured document through the session file and Author document APIs', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response('source', { headers: { 'X-File-SHA256': SOURCE_SHA } }))
      .mockResolvedValueOnce(
        Response.json({
          format: 'csv',
          manifest: { sourceDigest: SOURCE_SHA, metadata: { delimiter: ';', quote: '"', recordDelimiter: '\r\n' } },
          fragments: [{ id: 'cell', location: 'A1', text: 'before' }],
        }),
      );
    vi.stubGlobal('fetch', fetch);

    await expect(loadAuthorDocument('session/1', 'report.csv')).resolves.toMatchObject({
      path: 'report.csv',
      kind: 'csv',
      structuredFormat: 'csv',
      csvDialect: { delimiter: ';', quote: '"', recordDelimiter: '\r\n' },
      sourceSha256: SOURCE_SHA,
      fragments: [{ id: 'cell', location: 'A1', text: 'before' }],
      originalFragments: [{ id: 'cell', location: 'A1', text: 'before' }],
    });
    expect(fetch.mock.calls[0]?.[0]).toBe(
      '/api/workspaces/test-workspace/sessions/session%2F1/plugins/author/file?path=report.csv',
    );
    expect(fetch.mock.calls[1]?.[0]).toBe(
      '/api/workspaces/test-workspace/sessions/session%2F1/plugins/author/documents/open?session=session%2F1',
    );
    expect(JSON.parse((fetch.mock.calls[1]?.[1]?.body as string) ?? '')).toEqual({ path: 'report.csv', format: 'csv' });
  });

  it('preflights and serializes structured edits before an expected-SHA save', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ accepted: true, digest: 'digest', issues: [] }))
      .mockResolvedValueOnce(Response.json({ encoding: 'base64', bytes: 'aGk=' }))
      .mockResolvedValueOnce(new Response(null, { status: 204, headers: { 'X-File-SHA256': SAVED_SHA } }));
    vi.stubGlobal('fetch', fetch);

    await expect(
      saveAuthorDocument('session', {
        path: 'report.csv',
        kind: 'csv',
        structuredFormat: 'csv',
        csvDialect: { delimiter: ';', quote: '"', recordDelimiter: '\r\n' },
        sourceSha256: SOURCE_SHA,
        originalFragments: [{ id: 'cell', kind: 'cell', location: 'A1', text: 'before' }],
        fragments: [{ id: 'cell', kind: 'cell', location: 'A1', text: 'after' }],
      }),
    ).resolves.toBe(SAVED_SHA);

    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/workspaces/test-workspace/sessions/session/plugins/author/documents/preflight?session=session',
      '/api/workspaces/test-workspace/sessions/session/plugins/author/documents/serialize?session=session',
      '/api/workspaces/test-workspace/sessions/session/plugins/author/file?path=report.csv',
    ]);
    expect(JSON.parse((fetch.mock.calls[0]?.[1]?.body as string) ?? '')).toEqual({
      path: 'report.csv',
      format: 'csv',
      csvDialect: { delimiter: ';', quote: '"', recordDelimiter: '\r\n' },
      operations: [{ fragmentId: 'cell', replacement: 'after' }],
    });
    expect(fetch.mock.calls[2]?.[1]).toMatchObject({
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Expected-SHA256': SOURCE_SHA },
    });
  });

  it('crops an image against intrinsic pixels before saving it with the expected digest', async () => {
    const encoded = new Blob(['cropped'], { type: 'image/png' });
    const drawImage = vi.fn();
    const close = vi.fn();
    const canvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => ({ drawImage })),
      toBlob: vi.fn((resolve: (blob: Blob) => void) => resolve(encoded)),
    };
    vi.stubGlobal('window', { document: { createElement: vi.fn(() => canvas) } });
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 1000, height: 500, close })),
    );
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(new Blob(['source'], { type: 'image/png' })))
      .mockResolvedValueOnce(new Response(null, { status: 204, headers: { 'X-File-SHA256': SAVED_SHA } }));
    vi.stubGlobal('fetch', fetch);

    await expect(
      saveAuthorDocument('session', {
        path: 'photo.png',
        kind: 'image',
        mediaUrl: '/api/workspaces/test-workspace/sessions/session/plugins/author/file?path=photo.png',
        sourceSha256: SOURCE_SHA,
        crop: { x: 0.1, y: 0.2, width: 0.5, height: 0.4 },
      }),
    ).resolves.toBe(SAVED_SHA);

    expect(drawImage).toHaveBeenCalledWith(expect.anything(), 100, 100, 500, 200, 0, 0, 500, 200);
    expect(canvas).toMatchObject({ width: 500, height: 200 });
    expect(fetch.mock.calls[1]?.[1]).toMatchObject({
      method: 'PUT',
      body: encoded,
      headers: { 'Content-Type': 'application/octet-stream', 'X-Expected-SHA256': SOURCE_SHA },
    });
    expect(close).toHaveBeenCalledOnce();
  });
  it('rejects a source change between the file response and structured parsing', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(new Response('source', { headers: { 'X-File-SHA256': SOURCE_SHA } }))
        .mockResolvedValueOnce(Response.json({ manifest: { sourceDigest: SAVED_SHA }, fragments: [] })),
    );
    await expect(loadAuthorDocument('session', 'report.csv')).rejects.toThrow('source changed while opening');
  });

  it('does not serialize or write when preflight inspected a different source', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ accepted: true, digest: 'digest', sourceDigest: SAVED_SHA, issues: [] }));
    vi.stubGlobal('fetch', fetch);
    await expect(
      saveAuthorDocument('session', {
        path: 'report.csv',
        kind: 'csv',
        structuredFormat: 'csv',
        sourceSha256: SOURCE_SHA,
      }),
    ).rejects.toThrow('source changed before saving');
    expect(fetch).toHaveBeenCalledOnce();
  });
});
