import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import nodePath, { join } from 'node:path';

import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { nodeGuardedFiles } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAuthorDocumentApi } from '../../src/extensions/workspaces/sessions/(backend)/api/author/_lib/authorDocumentApi';
import type { AuthorNativeStructuredFile } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorFiles.native';
import { parseStructuredDocument } from '../../src/services/structuredDocuments';
import { readOoxmlArchive } from '../../src/services/structuredDocuments/ooxmlArchive';

vi.mock('@agimon-ai/po-core/native', async () => ({
  ...(await import('@agimon-ai/po-core/web')),
  nativeApiTransport: (input: string, init?: RequestInit) => fetch(input, init),
  encodeBase64: (bytes: Uint8Array) => Buffer.from(bytes).toString('base64'),
  decodeBase64: (value: string) => {
    if (!/^(?:[A-Za-z\d+/]{4})*(?:[A-Za-z\d+/]{2}==|[A-Za-z\d+/]{3}=)?$/.test(value))
      throw new Error('Invalid Base64 input.');
    return Uint8Array.from(Buffer.from(value, 'base64'));
  },
}));

import {
  authorNativeCanOpen,
  loadAuthorFile,
  loadAuthorMarkdownImage,
  openAuthorNativeCanvas,
  saveAuthorNativeText,
  saveAuthorNativeImage,
  saveAuthorNativeStructured,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorFiles.native';

const SOURCE = 'a'.repeat(64);
const SAVED = 'b'.repeat(64);
const signal = () => new AbortController().signal;
beforeEach(() => bindSessionApiWorkspace(() => 'test-workspace'));
afterEach(() => vi.unstubAllGlobals());

describe('native Author file transport', () => {
  it('retains the source digest and writes edited text against it', async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('before', { headers: { 'Content-Type': 'text/plain', 'X-File-SHA256': SOURCE } }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204, headers: { 'X-File-SHA256': SAVED } }));
    vi.stubGlobal('fetch', request);
    await expect(loadAuthorFile('session', 'notes.txt', signal())).resolves.toEqual({
      kind: 'text',
      text: 'before',
      sourceSha256: SOURCE,
    });
    await expect(saveAuthorNativeText('session', 'notes.txt', 'after', SOURCE, signal())).resolves.toBe(SAVED);
    expect(request.mock.calls[1]).toMatchObject([
      '/api/workspaces/test-workspace/sessions/session/plugins/author/file?path=notes.txt',
      {
        method: 'PUT',
        body: 'after',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Expected-SHA256': SOURCE },
      },
    ]);
  });

  it('refuses stale writes and artifact edits', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response('changed', { status: 409 }));
    vi.stubGlobal('fetch', request);
    await expect(saveAuthorNativeText('session', 'notes.txt', 'after', SOURCE, signal())).rejects.toThrow(
      'changed elsewhere',
    );
    await expect(saveAuthorNativeText('session', 'artifact:notes.txt', 'after', SOURCE, signal())).rejects.toThrow(
      'read-only',
    );
    await expect(saveAuthorNativeText('session', 'notes.txt', 'after', '', signal())).rejects.toThrow('digest');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('uses the server-confirmed canvas alias and binds opening to the session', async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ alias: 'notes-2', path: 'notes.txt', byteLength: 4, sourceSha256: SOURCE }));
    vi.stubGlobal('fetch', request);
    await expect(openAuthorNativeCanvas('session/1', 'notes.txt', signal())).resolves.toEqual({
      alias: 'notes-2',
      path: 'notes.txt',
      sourceSha256: SOURCE,
    });
    expect(request.mock.calls[0]?.[0]).toBe(
      '/api/workspaces/test-workspace/sessions/session%2F1/plugins/author/documents/open?session=session%2F1',
    );
  });
  it.each([
    { alias: '' },
    { alias: 'A' },
    { alias: 'notes\n' },
    { alias: 'a'.repeat(65) },
    { path: '' },
    { path: 'a'.repeat(4097) },
    { path: null },
    { sourceSha256: undefined },
    { sourceSha256: 'A'.repeat(64) },
    { sourceSha256: `${SOURCE}\n` },
    { sourceSha256: 'a'.repeat(63) },
    { sourceSha256: 'a'.repeat(65) },
    { sourceSha256: 'g'.repeat(64) },
  ])('refuses malformed canvas open metadata %j', async (invalid) => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json({ alias: 'notes', path: 'notes.txt', sourceSha256: SOURCE, ...invalid })),
    );
    await expect(openAuthorNativeCanvas('session', 'notes.txt', signal())).rejects.toThrow('valid');
  });

  it('keeps supported file routing narrow', () => {
    expect(authorNativeCanOpen('image.JPG')).toBe(true);
    expect(authorNativeCanOpen('notes.md')).toBe(true);
    expect(authorNativeCanOpen('report.pdf')).toBe(true);
    expect(authorNativeCanOpen('no-extension')).toBe(false);
  });

  it('reads artifact text without a digest and images as base64', async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('notes', { headers: { 'Content-Type': 'text/plain' } }))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } }));
    vi.stubGlobal('fetch', request);
    await expect(loadAuthorFile('session', 'artifact:notes.txt', signal())).resolves.toEqual({
      kind: 'text',
      text: 'notes',
    });
    expect(request.mock.calls[0]?.[0]).toBe(
      '/api/workspaces/test-workspace/sessions/session/plugins/artifacts/content?path=notes.txt',
    );
    await expect(loadAuthorFile('session', 'image.png', signal())).resolves.toMatchObject({
      kind: 'image',
      mimeType: 'image/png',
      data: 'AQID',
    });
  });

  it('refuses oversized and unsupported reads', async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('x', { headers: { 'Content-Length': String(6 * 1024 * 1024) } }))
      .mockResolvedValueOnce(new Response('binary', { headers: { 'Content-Type': 'application/octet-stream' } }));
    vi.stubGlobal('fetch', request);
    await expect(loadAuthorFile('session', 'notes.txt', signal())).rejects.toThrow('too large');
    await expect(loadAuthorFile('session', 'binary.bin', signal())).rejects.toThrow('cannot be marked up');
  });

  it('keeps the decoded UTF-8 text budget when malformed bytes expand to replacement characters', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValue(new Response(new Uint8Array(2 * 1024 * 1024).fill(128))),
    );
    await expect(loadAuthorFile('s', 'notes.txt', signal())).rejects.toThrow('too large');
  });
  it('refuses an absent alias, a failed open, and an invalid saved digest', async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ path: 'notes.txt' }))
      .mockResolvedValueOnce(Response.json({ error: 'denied' }, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response('denied', { status: 403 }));
    vi.stubGlobal('fetch', request);
    await expect(openAuthorNativeCanvas('session', 'notes.txt', signal())).rejects.toThrow('alias');
    await expect(openAuthorNativeCanvas('session', 'notes.txt', signal())).rejects.toThrow('denied');
    await expect(saveAuthorNativeText('session', 'notes.txt', 'after', SOURCE, signal())).rejects.toThrow('digest');
    await expect(saveAuthorNativeText('session', 'notes.txt', 'after', SOURCE, signal())).rejects.toThrow('403');
  });
});

describe('native cropped image saves', () => {
  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  const jpeg = new Uint8Array([255, 216, 255, 224, 1]);

  it.each([
    ['crop.PNG', 'image/png', png],
    ['crop.jpg', 'image/jpeg', jpeg],
    ['crop.JPEG', 'image/jpeg', jpeg],
  ] as const)('saves %s as raw bytes with the source digest and signal', async (path, mimeType, bytes) => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 204, headers: { 'X-File-SHA256': SAVED } }));
    vi.stubGlobal('fetch', request);
    // A crop may be a view into a larger buffer. Never send surrounding bytes.
    const backing = new Uint8Array(bytes.length + 2);
    backing.set(bytes, 1);
    const abortSignal = signal();
    await expect(
      saveAuthorNativeImage(
        'session/1',
        path,
        {
          bytes: backing.subarray(1, -1),
          mimeType,
        },
        SOURCE,
        abortSignal,
      ),
    ).resolves.toBe(SAVED);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]).toMatchObject([
      `/api/workspaces/test-workspace/sessions/session%2F1/plugins/author/file?path=${path}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Expected-SHA256': SOURCE },
        signal: abortSignal,
      },
    ]);
    expect(new Uint8Array(request.mock.calls[0]![1]!.body as ArrayBuffer)).toEqual(bytes);
  });

  it('keeps the image source digest on load for a later crop save', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(png, { headers: { 'Content-Type': 'image/png', 'X-File-SHA256': SOURCE } })),
    );
    await expect(loadAuthorFile('s', 'crop.png', signal())).resolves.toEqual({
      kind: 'image',
      data: Buffer.from(png).toString('base64'),
      mimeType: 'image/png',
      sourceSha256: SOURCE,
    });
  });

  it.each(['', 'not-a-digest', 'A'.repeat(64), undefined])(
    'refuses invalid source digest %s before PUT',
    async (digest) => {
      const request = vi.fn<typeof fetch>();
      vi.stubGlobal('fetch', request);
      await expect(
        saveAuthorNativeImage('s', 'crop.png', { bytes: png, mimeType: 'image/png' }, digest as string, signal()),
      ).rejects.toThrow('digest');
      expect(request).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['artifact:crop.png', 'image/png', png, 'read-only'],
    ['crop.gif', 'image/png', png, 'encoding'],
    ['crop.webp', 'image/png', png, 'encoding'],
    ['crop.png', 'image/jpeg', jpeg, 'encoding'],
    ['crop.jpg', 'image/png', png, 'encoding'],
    ['crop.jpeg', 'image/gif', jpeg, 'encoding'],
    ['crop.png', 'image/png', jpeg, 'bytes'],
    ['crop.jpg', 'image/jpeg', png, 'bytes'],
    ['crop.png', 'image/png', png.subarray(0, 7), 'bytes'],
    ['crop.jpg', 'image/jpeg', jpeg.subarray(0, 2), 'bytes'],
    ['crop.png', 'image/png', new Uint8Array(), 'empty'],
    ['crop.png', 'image/png', new Uint8Array(32 * 1024 * 1024 + 1), 'too large'],
  ] as const)('refuses invalid crop %s (%s, %s)', async (path, mimeType, bytes, message) => {
    const request = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', request);
    await expect(
      saveAuthorNativeImage(
        's',
        path,
        {
          bytes,
          mimeType: mimeType as 'image/png' | 'image/jpeg',
        },
        SOURCE,
        signal(),
      ),
    ).rejects.toThrow(message);
    expect(request).not.toHaveBeenCalled();
  });

  it('allows the 32 MiB boundary', async () => {
    const bytes = new Uint8Array(32 * 1024 * 1024);
    bytes.set(png);
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204, headers: { 'X-File-SHA256': SAVED } })),
    );
    await expect(
      saveAuthorNativeImage('s', 'crop.png', { bytes, mimeType: 'image/png' }, SOURCE, signal()),
    ).resolves.toBe(SAVED);
  });

  it.each([
    [409, undefined, 'changed elsewhere'],
    [403, undefined, '403'],
    [204, undefined, 'invalid digest'],
    [204, 'bad', 'invalid digest'],
    [204, 'A'.repeat(64), 'invalid digest'],
    [204, SOURCE, 'stale digest'],
  ] as const)('refuses conflict or invalid save confirmation (%s, %s)', async (status, digest, message) => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(null, {
        status,
        headers: digest === undefined ? {} : { 'X-File-SHA256': digest },
      }),
    );
    vi.stubGlobal('fetch', request);
    await expect(
      saveAuthorNativeImage('s', 'crop.png', { bytes: png, mimeType: 'image/png' }, SOURCE, signal()),
    ).rejects.toThrow(message);
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('native PDF and video transport', () => {
  it.each(['artifact:clip.mp4', 'clip.mp4'])(
    'reads a 13.3 MB %s through bounded, version-checked requests',
    async (path) => {
      const root = await fs.mkdtemp(join(tmpdir(), 'author-video-'));
      const bytes = Uint8Array.from({ length: 13_895_756 }, (_, index) => index % 251);
      await fs.writeFile(join(root, 'clip.mp4'), bytes);
      const app = createAuthorDocumentApi({ path: nodePath, guardedFiles: nodeGuardedFiles, cwd: root });
      const request = vi.fn<typeof fetch>(async (_input, init) => {
        const headers = new Headers(init?.headers);
        let response: Response;
        if (path.startsWith('artifact:')) {
          const range = /^bytes=(\d+)-(\d+)$/.exec(headers.get('range') ?? '');
          if (!range) throw new Error('Sealed HTTP response exceeds the size limit.');
          const start = Number(range[1]);
          const end = Math.min(Number(range[2]), bytes.length - 1);
          response = new Response(bytes.slice(start, end + 1), {
            status: 206,
            headers: { 'Content-Range': `bytes ${start}-${end}/${bytes.length}`, ETag: '"video-v1"' },
          });
        } else response = await app.request('/file?path=clip.mp4', init);
        if ((await response.clone().arrayBuffer()).byteLength > 1024 * 1024)
          throw new Error('Sealed HTTP response exceeds the size limit.');
        return response;
      });
      vi.stubGlobal('fetch', request);
      try {
        const loaded = await loadAuthorFile('s', path, signal());
        expect(loaded).toMatchObject({ kind: 'video', mimeType: 'video/mp4' });
        if (loaded.kind !== 'video') throw new Error('Expected video bytes');
        expect(Buffer.from(loaded.bytes).equals(Buffer.from(bytes))).toBe(true);
        expect(request.mock.calls.length).toBeGreaterThan(1);
        const version = new Headers(request.mock.calls[1]![1]?.headers).get('if-match');
        expect(version).toBeTruthy();
        for (const [, init] of request.mock.calls.slice(1))
          expect(new Headers(init?.headers).get('if-match')).toBe(version);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(['missing range', 'missing version', 'weak version', 'oversized', 'wrong end', 'short body'])(
    'refuses a ranged read with %s',
    async (failure) => {
      const headers = new Headers({ 'Content-Range': 'bytes 0-0/1', ETag: '"one"' });
      if (failure === 'missing range') headers.delete('Content-Range');
      if (failure === 'missing version') headers.delete('ETag');
      if (failure === 'weak version') headers.set('ETag', 'W/"one"');
      if (failure === 'oversized') headers.set('Content-Range', `bytes 0-1048575/${128 * 1024 * 1024 + 1}`);
      if (failure === 'wrong end') headers.set('Content-Range', 'bytes 0-1/1');
      const response = new Response(new Uint8Array(failure === 'short body' ? 0 : 1), { status: 206, headers });
      vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(response));
      await expect(loadAuthorFile('s', 'artifact:clip.mp4', signal())).rejects.toThrow(
        failure === 'oversized' ? 'too large' : failure === 'short body' ? 'incomplete' : 'invalid',
      );
    },
  );

  it.each(['changed version', 'changed range', 'short body', 'precondition', 'cancelled'])(
    'does not stitch a second chunk with %s',
    async (failure) => {
      const controller = new AbortController();
      const size = 1024 * 1024 + 1;
      const first = new Response(new Uint8Array(size - 1), {
        status: 206,
        headers: { 'Content-Range': `bytes 0-${size - 2}/${size}`, ETag: '"one"' },
      });
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(first)
        .mockImplementationOnce(async () => {
          if (failure === 'cancelled') controller.abort();
          return new Response(new Uint8Array(failure === 'short body' ? 0 : 1), {
            status: failure === 'precondition' ? 412 : 206,
            headers: {
              'Content-Range': failure === 'changed range' ? 'bytes 0-0/1' : `bytes ${size - 1}-${size - 1}/${size}`,
              ETag: failure === 'changed version' ? '"two"' : '"one"',
            },
          });
        });
      vi.stubGlobal('fetch', request);
      await expect(loadAuthorFile('s', 'artifact:clip.mp4', controller.signal)).rejects.toThrow();
      expect(request).toHaveBeenCalledTimes(2);
    },
  );

  it('serves validated workspace ranges and refuses stale versions', async () => {
    const app = createAuthorDocumentApi({ path: nodePath, guardedFiles: nodeGuardedFiles, cwd: process.cwd() });
    const url = '/file?path=tests/fixtures/structured/table.csv';
    const bytes = await fs.readFile('tests/fixtures/structured/table.csv');
    const full = await app.request(url);
    expect(full.status).toBe(200);
    expect(Buffer.from(await full.arrayBuffer()).equals(bytes)).toBe(true);
    const version = full.headers.get('etag')!;
    for (const [range, start, end] of [
      ['bytes=1-2', 1, 2],
      ['bytes=-2', bytes.length - 2, bytes.length - 1],
      ['bytes=1-', 1, bytes.length - 1],
      ['bytes=0-9999', 0, bytes.length - 1],
    ] as const) {
      const part = await app.request(url, { headers: { Range: range, 'If-Match': version } });
      expect(part.status).toBe(206);
      expect(part.headers.get('content-range')).toBe(`bytes ${start}-${end}/${bytes.length}`);
      expect(Buffer.from(await part.arrayBuffer()).equals(bytes.subarray(start, end + 1))).toBe(true);
    }
    for (const range of [
      'bytes=-',
      'bytes=2-1',
      'bytes=-0',
      'bytes=9999-',
      'bytes=0-9007199254740992',
      'bytes=0-1,2-3',
    ]) {
      const part = await app.request(url, { headers: { Range: range } });
      expect(part.status).toBe(416);
      expect(part.headers.get('content-range')).toBe(`bytes */${bytes.length}`);
    }
    expect((await app.request(url, { headers: { 'If-Match': '"stale"' } })).status).toBe(412);
  });

  it('opens an empty ranged text file', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(null, {
          status: 416,
          headers: { 'Content-Range': 'bytes */0' },
        }),
      ),
    );
    await expect(loadAuthorFile('s', 'artifact:empty.txt', signal())).resolves.toEqual({ kind: 'text', text: '' });
  });
  it.each([
    ['report.PDF', 'pdf', 'application/pdf'],
    ['clip.mp4', 'video', 'video/mp4'],
    ['clip.m4v', 'video', 'video/mp4'],
    ['clip.MOV', 'video', 'video/quicktime'],
    ['clip.webm', 'video', 'video/webm'],
    ['artifact:report.pdf', 'pdf', 'application/pdf'],
    ['artifact:clip.mp4', 'video', 'video/mp4'],
  ] as const)('loads %s as detached bytes with extension-derived MIME', async (path, kind, mimeType) => {
    const bytes = new Uint8Array([0, 1, 2, 255]);
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(bytes, {
        headers: { 'Content-Type': 'application/octet-stream', 'X-File-SHA256': SOURCE },
      }),
    );
    vi.stubGlobal('fetch', request);
    const abortSignal = signal();
    const loaded = await loadAuthorFile('session/1', path, abortSignal);
    expect(loaded).toEqual({ kind, bytes, mimeType, sourceSha256: SOURCE });
    if (loaded.kind !== 'pdf' && loaded.kind !== 'video') throw new Error('Expected media bytes');
    expect(loaded.bytes).not.toBe(bytes);
    bytes[0] = 99;
    expect(loaded.bytes[0]).toBe(0);
    expect(authorNativeCanOpen(path)).toBe(true);
    const artifact = path.startsWith('artifact:');
    expect(request.mock.calls[0]).toMatchObject([
      `/api/workspaces/test-workspace/sessions/session%2F1/${artifact ? 'plugins/artifacts/content' : 'plugins/author/file'}?path=${artifact ? path.slice(9) : path}`,
      { signal: abortSignal },
    ]);
  });

  it.each([
    ['report.pdf', 32],
    ['clip.mp4', 128],
  ] as const)('enforces %s header and buffered byte budgets (%s MiB)', async (path, mib) => {
    const limit = mib * 1024 * 1024;
    const advertised = new Response(null, { headers: { 'Content-Length': String(limit + 1) } });
    const read = vi.spyOn(advertised, 'arrayBuffer');
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(advertised)
      .mockResolvedValueOnce(new Response(new Uint8Array(limit + 1)))
      .mockResolvedValueOnce(new Response(new Uint8Array(limit), { headers: { 'Content-Length': String(limit) } }));
    vi.stubGlobal('fetch', request);
    await expect(loadAuthorFile('s', path, signal())).rejects.toThrow('too large');
    expect(read).not.toHaveBeenCalled();
    await expect(loadAuthorFile('s', path, signal())).rejects.toThrow('too large');
    const loaded = await loadAuthorFile('s', path, signal());
    if (loaded.kind !== 'pdf' && loaded.kind !== 'video') throw new Error('Expected media bytes');
    expect(loaded.bytes.byteLength).toBe(limit);
    expect(loaded.sourceSha256).toBeUndefined();
  });

  it.each(['report.pdf', 'clip.mp4'])('refuses %s if cancelled during read', async (path) => {
    const controller = new AbortController();
    const response = new Response(null);
    vi.spyOn(response, 'arrayBuffer').mockImplementation(async () => {
      controller.abort();
      return new ArrayBuffer(1);
    });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(response));
    await expect(loadAuthorFile('s', path, controller.signal)).rejects.toThrow('cancelled');
  });
});

describe('native structured transport', () => {
  it.each(['csv', 'xlsx', 'pptx'] as const)(
    'round-trips %s through the real server parsers and serializer',
    async (format) => {
      const name = format === 'csv' ? 'table.csv' : `simple.${format}`;
      const path = `tests/fixtures/structured/${name}`;
      const app = createAuthorDocumentApi({ path: nodePath, guardedFiles: nodeGuardedFiles, cwd: process.cwd() });
      let saved: Uint8Array | undefined;
      const request = vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input, 'http://localhost');
        if (init?.method === 'PUT') {
          saved = new Uint8Array(init.body as ArrayBuffer);
          return new Response(null, { status: 204, headers: { 'X-File-SHA256': SAVED } });
        }
        return await app.request(url.pathname.slice(url.pathname.indexOf('/documents/')), init);
      });
      vi.stubGlobal('fetch', request);
      const loaded = await loadAuthorFile('session', path, signal());
      expect(loaded.kind).toBe('structured');
      if (loaded.kind !== 'structured') throw new Error('Expected structured file');
      const originalText = loaded.fragments[0]!.text;
      loaded.fragments = loaded.fragments.map((fragment, index) =>
        index === 0 ? { ...fragment, text: 'Updated' } : fragment,
      );
      expect(loaded.originalFragments[0]!.text).toBe(originalText);
      await expect(saveAuthorNativeStructured('session', path, loaded, signal())).resolves.toBe(SAVED);
      expect(request.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'POST', 'POST', 'PUT']);
      expect(JSON.parse(request.mock.calls[0]![1]!.body as string)).toEqual({ path, format });
      expect(request.mock.calls[3]![1]!.headers).toMatchObject({ 'X-Expected-SHA256': loaded.sourceSha256 });
      expect((await parseStructuredDocument(format, saved!)).fragments[0]!.text).toBe('Updated');
      if (format === 'pptx') {
        const original = await fs.readFile(path);
        const before = await readOoxmlArchive(original);
        const after = await readOoxmlArchive(saved!);
        expect(after.byName.get('marker.txt')!.data).toEqual(before.byName.get('marker.txt')!.data);
      }
      expect(authorNativeCanOpen(`UPPER.${format.toUpperCase()}`)).toBe(true);
    },
  );

  const structured = (): AuthorNativeStructuredFile => ({
    kind: 'structured',
    format: 'xlsx',
    sourceSha256: SOURCE,
    originalFragments: [{ id: 'cell', text: 'before', kind: 'cell', location: 'A1' }],
    fragments: [{ id: 'cell', text: 'after', kind: 'cell', location: 'A1' }],
  });
  const report = (overrides = {}) => ({
    accepted: true,
    sourceDigest: SOURCE,
    digest: SAVED,
    issues: [],
    ...overrides,
  });

  it('refuses artifacts, absent digests, unknown fragments and read-only edits before requests', async () => {
    const request = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', request);
    await expect(saveAuthorNativeStructured('s', 'artifact:book.xlsx', structured(), signal())).rejects.toThrow(
      'read-only',
    );
    await expect(
      saveAuthorNativeStructured('s', 'book.xlsx', { ...structured(), sourceSha256: '' }, signal()),
    ).rejects.toThrow('digest');
    const unknown = structured();
    unknown.fragments[0]!.id = 'unknown';
    await expect(saveAuthorNativeStructured('s', 'book.xlsx', unknown, signal())).rejects.toThrow('Unknown');
    const readOnly = structured();
    readOnly.originalFragments[0]!.readOnly = true;
    await expect(saveAuthorNativeStructured('s', 'book.xlsx', readOnly, signal())).rejects.toThrow('read-only');
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    [report({ sourceDigest: SAVED }), 'changed'],
    [report({ sourceDigest: undefined }), 'changed'],
    [report({ accepted: false, issues: [{ message: 'formula rejected' }] }), 'formula rejected'],
    [report({ digest: '' }), 'invalid digest'],
  ])('stops at a refused or unbound preflight', async (response, message) => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json(response));
    vi.stubGlobal('fetch', request);
    await expect(saveAuthorNativeStructured('s', 'book.xlsx', structured(), signal())).rejects.toThrow(message);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ encoding: 'utf8', bytes: 'a' }, 'encoding'],
    [{ encoding: 'base64', bytes: '??' }, 'Base64'],
    [{ encoding: 'base64', bytes: 'A'.repeat(7 * 1024 * 1024) }, 'too large'],
  ])('does not PUT invalid serialized bytes', async (serialized, message) => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(report()))
      .mockResolvedValueOnce(Response.json(serialized));
    vi.stubGlobal('fetch', request);
    await expect(saveAuthorNativeStructured('s', 'book.xlsx', structured(), signal())).rejects.toThrow(message);
    expect(request).toHaveBeenCalledTimes(2);
    expect(JSON.parse(request.mock.calls[1]![1]!.body as string).preflightDigest).toBe(SAVED);
  });

  it.each([409, 204])('refuses stale PUT or invalid returned digest (%s)', async (status) => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(report()))
      .mockResolvedValueOnce(Response.json({ encoding: 'base64', bytes: 'AQID' }))
      .mockResolvedValueOnce(new Response(null, { status }));
    vi.stubGlobal('fetch', request);
    await expect(saveAuthorNativeStructured('s', 'book.xlsx', structured(), signal())).rejects.toThrow(
      status === 409 ? 'changed elsewhere' : 'invalid digest',
    );
  });

  it('retains XLSX rich text and formula protection from the server', async () => {
    const app = createAuthorDocumentApi({ path: nodePath, guardedFiles: nodeGuardedFiles, cwd: process.cwd() });
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (_input, init) => await app.request('/documents/open', init)),
    );
    const loaded = await loadAuthorFile('s', 'tests/fixtures/structured/rich-text.xlsx', signal());
    if (loaded.kind !== 'structured') throw new Error('Expected structured');
    expect(loaded.fragments.find((fragment) => fragment.text === 'Rich text')!.readOnly).toBe(true);
    const fragment = loaded.fragments.find((fragment) => fragment.readOnly)!;
    fragment.text = 'flatten';
    await expect(saveAuthorNativeStructured('s', 'book.xlsx', loaded, signal())).rejects.toThrow('read-only');
  });

  it.each([
    [{ manifest: { format: 'csv', sourceDigest: '' }, fragments: [] }, 'digest'],
    [{ manifest: { format: 'csv', sourceDigest: SOURCE, byteLength: 6 * 1024 * 1024 }, fragments: [] }, 'too large'],
    [{ manifest: { format: 'csv', sourceDigest: SOURCE, byteLength: 1, metadata: {} }, fragments: [] }, 'dialect'],
  ])('refuses invalid structured opens without treating CSV as text', async (body, message) => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json(body));
    vi.stubGlobal('fetch', request);
    await expect(loadAuthorFile('s', 'table.csv', signal())).rejects.toThrow(message);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('loads relative Markdown images from artifact or workspace scope and blocks traversal', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(pngBytes, { headers: { 'Content-Type': 'image/png' } }))
      .mockResolvedValueOnce(new Response(pngBytes, { headers: { 'Content-Type': 'image/png' } }));
    vi.stubGlobal('fetch', request);

    const artifactImage = await loadAuthorMarkdownImage('s', 'artifact:reports/summary.md', './chart.png');
    expect(artifactImage.url).toBe(`data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`);
    expect(request.mock.calls[0]?.[0]).toBe(
      '/api/workspaces/test-workspace/sessions/s/plugins/artifacts/content?path=reports%2Fchart.png',
    );
    artifactImage.dispose();

    const workspaceImage = await loadAuthorMarkdownImage('s', 'docs/spec.md', '../images/hero.png');
    expect(workspaceImage.url).toBe(`data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`);
    expect(request.mock.calls[1]?.[0]).toBe(
      '/api/workspaces/test-workspace/sessions/s/plugins/author/file?path=images%2Fhero.png',
    );
    workspaceImage.dispose();

    await expect(loadAuthorMarkdownImage('s', 'artifact:reports/summary.md', '../../escape.png')).rejects.toThrow(
      'outside this folder',
    );
    expect(request).toHaveBeenCalledTimes(2);
  });
});
