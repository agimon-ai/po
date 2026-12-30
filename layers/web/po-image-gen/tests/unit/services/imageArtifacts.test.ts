import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';

import { createApiClient } from '@agimon-ai/po-core/web';
import { Path } from 'effect';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { IMAGE_ARTIFACT_CHUNK_BYTES, MAX_REFERENCE_BYTES } from '../../../src/constants/imagegen';
import { createImageApi } from '../../../src/extensions/workspaces/sessions/(backend)/api/images/_lib/imageApi';
import { readImageChunks } from '../../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/imageChunks.native';
import {
  imageArtifactDirectory,
  imageArtifactIdForCall,
  listImageArtifacts as listImageArtifactsEffect,
  readImageArtifact as readImageArtifactEffect,
  saveImageArtifact as saveImageArtifactEffect,
} from '../../../src/services/imageArtifacts';
import { routes } from '../../../src/types/apiRoutes';
import { nativePath, runEffect } from '../../runEffect';

it('uses host path semantics for Windows image directories', async () => {
  const paths = Path.make({ ...nativePath, ...win32 });
  const home = 'C:/users/me';
  const temp = '//server/share/temp';
  expect(await runEffect(imageArtifactDirectory(paths, home, 'session'))).toBe(
    win32.join(home, 'generated_images', 'session'),
  );
  expect(await runEffect(imageArtifactDirectory(paths, home, 'session', temp))).toBe(win32.join(temp, 'images'));
});

const readImageArtifact = (...args: Parameters<typeof readImageArtifactEffect>) =>
  runEffect(readImageArtifactEffect(...args));
const saveImageArtifact = (...args: Parameters<typeof saveImageArtifactEffect>) =>
  runEffect(saveImageArtifactEffect(...args));
const listImageArtifacts = (...args: Parameters<typeof listImageArtifactsEffect>) =>
  runEffect(listImageArtifactsEffect(...args));
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3ioAAAAASUVORK5CYII=',
  'base64',
);
let home: string;
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'image-artifacts-')));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});
const save = (session: string, id: string) => saveImageArtifact(home, session, id, png.toString('base64'));

it('lists earlier saved session files newest first with deterministic ties and bounded pages', async () => {
  const a = await save('session', 'a');
  const b = await save('session', 'b');
  const c = await save('session', 'c');
  await save('other', 'private');
  await utimes(a, 1, 1);
  await utimes(b, 2, 2);
  await utimes(c, 2, 2);
  const first = await listImageArtifacts(home, 'session', 2);
  expect(first.items.map((item) => item.id)).toEqual(['b', 'c']);
  expect(first.nextCursor).toBe('2');
  expect((await listImageArtifacts(home, 'session', 2, 2)).items.map((item) => item.id)).toEqual(['a']);
  expect((await listImageArtifacts(home, 'absent')).items).toEqual([]);
  await expect(listImageArtifacts(home, 'session', 25)).rejects.toThrow('page');
});

it('reads verified original provenance and resolves legacy sanitized long/punctuation calls', async () => {
  const id = '../call:🌊é' + 'a'.repeat(400);
  const path = await save('session', id);
  const expectedId = '___call___' + 'a'.repeat(86) + '_' + createHash('sha256').update(id).digest('hex').slice(0, 24);
  expect(await runEffect(imageArtifactIdForCall(id))).toBe(expectedId);
  const artifact = await readImageArtifact(home, 'session', expectedId);
  expect(artifact).toMatchObject({
    originalPath: path,
    data: png.toString('base64'),
    sourceSha256: createHash('sha256').update(png).digest('hex'),
  });
  const api = createImageApi(home, runEffect).start({ scope: 'session', sessionId: 'session', onNotice() {} });
  const response = await api.fetch(new Request(`http://test/artifact?toolCallId=${encodeURIComponent(id)}`));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ originalPath: path });
  expect((await api.fetch(new Request('http://test/artifact?id=../call'))).status).toBe(400);
  expect((await api.fetch(new Request('http://test/artifact?id=a&toolCallId=a'))).status).toBe(400);
  expect((await api.fetch(new Request('http://test/artifact?id=missing'))).status).toBe(404);
  expect((await api.fetch(new Request('http://test/artifacts?limit=-1'))).status).toBe(400);
});

it('rejects invalid sessions, cross-session identities, invalid bytes, oversized files and symlinks', async () => {
  await save('other', 'private');
  await expect(readImageArtifact(home, 'session', 'private')).rejects.toThrow();
  await expect(listImageArtifacts(home, '../session')).rejects.toThrow('session');
  const directory = join(home, 'generated_images', 'session');
  await mkdir(directory);
  await writeFile(join(directory, 'invalid.png'), 'not image bytes');
  const large = await save('session', 'large');
  await truncate(large, MAX_REFERENCE_BYTES + 1);
  await symlink(join(home, 'generated_images', 'other', 'private.png'), join(directory, 'link.png'));
  await mkdir(join(directory, 'folder.png'));
  for (const id of ['invalid', 'large', 'link', 'folder'])
    await expect(readImageArtifact(home, 'session', id)).rejects.toThrow();
  expect((await listImageArtifacts(home, 'session')).items).toEqual([]);
  await symlink(join(home, 'generated_images', 'other'), join(home, 'generated_images', 'alias'));
  await expect(listImageArtifacts(home, 'alias')).rejects.toThrow('Unsafe');
});

it('stores new originals in session temp while listing and reading legacy originals', async () => {
  const temporaryDirectory = join(home, 'session-temp');
  const otherDirectory = join(home, 'other-temp');
  await mkdir(temporaryDirectory);
  await mkdir(otherDirectory);
  const oldPath = await save('session', 'old');
  const newPath = await saveImageArtifact(
    home,
    'session',
    'new',
    png.toString('base64'),
    undefined,
    temporaryDirectory,
  );
  expect(newPath).toBe(join(temporaryDirectory, 'images', 'new.png'));
  expect(
    (await listImageArtifacts(home, 'session', 6, 0, undefined, temporaryDirectory)).items
      .map((item) => item.id)
      .sort(),
  ).toEqual(['new', 'old']);
  expect((await readImageArtifact(home, 'session', 'old', undefined, temporaryDirectory)).originalPath).toBe(oldPath);
  expect((await readImageArtifact(home, 'session', 'new', undefined, temporaryDirectory)).originalPath).toBe(newPath);
  await expect(readImageArtifact(home, 'other', 'new', undefined, otherDirectory)).rejects.toThrow();
  const api = createImageApi(home, runEffect).start({
    scope: 'session',
    sessionId: 'session',
    environment: { PO_SESSION_TEMP_DIR: temporaryDirectory },
    onNotice() {},
  });
  expect((await api.fetch(new Request('http://test/artifact?id=new'))).status).toBe(200);
  await rm(temporaryDirectory, { recursive: true });
  expect(
    (await listImageArtifacts(home, 'session', 6, 0, undefined, temporaryDirectory)).items.map((item) => item.id),
  ).toEqual(['old']);
});

it('rejects unsafe session image output directories without overwriting originals', async () => {
  const temporaryDirectory = join(home, 'session-temp');
  await mkdir(temporaryDirectory);
  await symlink(home, join(temporaryDirectory, 'images'));
  await expect(
    saveImageArtifact(home, 'session', 'new', png.toString('base64'), undefined, temporaryDirectory),
  ).rejects.toThrow('Unsafe');
});

it('does not admit image APIs outside a session mount', () => {
  expect(() => createImageApi(home, runEffect).start({ scope: 'host', onNotice() {} })).toThrow('session');
});

/** Exercise the native reader through the generated client's real JSON response boundary. */
function nativeClient(
  handler: ReturnType<ReturnType<typeof createImageApi>['start']>,
  after?: (response: Response) => Promise<Response>,
) {
  const transport = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://test');
    url.pathname = url.pathname.slice(url.pathname.lastIndexOf('/'));
    let response = await handler.fetch(new Request(url, init));
    if (after) response = await after(response);
    const bytes = Buffer.from(await response.arrayBuffer());
    // Same two Base64 layers as remoteHttp, with AEAD tag and envelope overhead.
    const plaintext = JSON.stringify({
      v: 1,
      status: response.status,
      headers: [...response.headers],
      body: bytes.toString('base64'),
    });
    expect(4 * Math.ceil((Buffer.byteLength(plaintext) + 16) / 3) + 256).toBeLessThan(8 * 1024 * 1024);
    return new Response(bytes, { status: response.status, headers: response.headers });
  });
  const client = createApiClient(routes, {
    scopes: ['session'],
    basePath: 'images',
    transport,
    sessionAddress: (sessionId) => ({ scope: 'session', workspaceId: 'workspace', sessionId }),
  }).session('session');
  return { client, transport };
}

it('transfers an admitted 20 MiB image over finite native JSON chunks while retaining legacy full reads', async () => {
  const bytes = Buffer.alloc(MAX_REFERENCE_BYTES, 123);
  png.copy(bytes);
  await saveImageArtifact(home, 'session', 'large', bytes.toString('base64'));
  const handler = createImageApi(home, runEffect).start({ scope: 'session', sessionId: 'session', onNotice() {} });
  const { client, transport } = nativeClient(handler);
  const loaded = await readImageChunks(client, 'session', 'large', new AbortController().signal);
  expect(Buffer.from(loaded!.data, 'base64').equals(bytes)).toBe(true);
  expect(loaded!.sourceSha256).toBe(createHash('sha256').update(bytes).digest('hex'));
  expect(transport).toHaveBeenCalledTimes(Math.ceil(bytes.length / IMAGE_ARTIFACT_CHUNK_BYTES));
  const legacy = await handler.fetch(new Request('http://test/artifact?id=large'));
  const full = (await legacy.json()) as Record<string, unknown>;
  expect(full.offset).toBeUndefined();
  expect(full.data).toBe(bytes.toString('base64'));
  expect(4 * Math.ceil((4 * Math.ceil(JSON.stringify(full).length / 3)) / 3)).toBeGreaterThan(8 * 1024 * 1024);
});

it('rejects invalid chunks, requires a validator after the first chunk, and refuses changed originals', async () => {
  const bytes = Buffer.alloc(IMAGE_ARTIFACT_CHUNK_BYTES + 1, 123);
  png.copy(bytes);
  const file = await saveImageArtifact(home, 'session', 'large', bytes.toString('base64'));
  const handler = createImageApi(home, runEffect).start({ scope: 'session', sessionId: 'session', onNotice() {} });
  for (const query of [
    'offset=0',
    'count=3',
    'offset=-1&count=3',
    'offset=1&count=3',
    'offset=0&count=4',
    `offset=0&count=${IMAGE_ARTIFACT_CHUNK_BYTES + 3}`,
    `offset=${IMAGE_ARTIFACT_CHUNK_BYTES}&count=3`,
    'offset=0&count=3&sourceSha256=wrong',
    'offset=Infinity&count=3',
  ])
    expect((await handler.fetch(new Request(`http://test/artifact?id=large&${query}`))).status).toBe(400);
  let requests = 0;
  const { client, transport } = nativeClient(handler, async (response) => {
    if (++requests === 1) {
      bytes[100] = 42;
      await writeFile(file, bytes);
    }
    return response;
  });
  await expect(readImageChunks(client, 'session', 'large', new AbortController().signal)).rejects.toThrow('changed');
  expect(transport).toHaveBeenCalledTimes(2);
});

it('stops before further chunks when cancelled and rejects malformed native chunk responses', async () => {
  const bytes = Buffer.alloc(IMAGE_ARTIFACT_CHUNK_BYTES + 1, 123);
  png.copy(bytes);
  await saveImageArtifact(home, 'session', 'large', bytes.toString('base64'));
  const handler = createImageApi(home, runEffect).start({ scope: 'session', sessionId: 'session', onNotice() {} });
  const controller = new AbortController();
  const cancelled = nativeClient(handler, async (response) => {
    controller.abort();
    return response;
  });
  await expect(readImageChunks(cancelled.client, 'session', 'large', controller.signal)).rejects.toThrow('cancelled');
  expect(cancelled.transport).toHaveBeenCalledTimes(1);
  const preCancelled = nativeClient(handler);
  await expect(readImageChunks(preCancelled.client, 'session', 'large', controller.signal)).rejects.toThrow(
    'cancelled',
  );
  expect(preCancelled.transport).not.toHaveBeenCalled();
  for (const patch of [
    { sessionId: 'other' },
    { id: 'other' },
    { mimeType: 'text/html' },
    { sourceSha256: 'invalid' },
    { byteLength: MAX_REFERENCE_BYTES + 1 },
    { byteLength: 0 },
    { offset: 3 },
    { data: 'AQ==' },
  ]) {
    const invalid = nativeClient(handler, async (response) =>
      Response.json({ ...((await response.json()) as Record<string, unknown>), ...patch }),
    );
    await expect(readImageChunks(invalid.client, 'session', 'large', new AbortController().signal)).rejects.toThrow();
    expect(invalid.transport).toHaveBeenCalledTimes(1);
  }
  expect(
    await readImageChunks(nativeClient(handler).client, 'session', 'missing', new AbortController().signal),
  ).toBeNull();
});

it('keeps session-temp precedence and deterministic ordering with more candidates than permits', async () => {
  const temp = join(home, 'temp');
  await mkdir(temp);
  for (let i = 0; i < 18; i++) {
    const path = await save('session', String(i).padStart(2, '0'));
    await utimes(path, 2, 2);
  }
  const path = await saveImageArtifact(home, 'session', '01', png.toString('base64'), undefined, temp);
  await utimes(path, 1, 1);
  const list = await listImageArtifacts(home, 'session', 24, 0, undefined, temp);
  expect(list.items.map((item) => item.id)).toEqual([
    '00',
    ...Array.from({ length: 16 }, (_, i) => String(i + 2).padStart(2, '0')),
    '01',
  ]);
  expect(list.nextCursor).toBeNull();
});
