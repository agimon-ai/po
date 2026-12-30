import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { PoSpaceService } from '@agimon-ai/po-core/platform';
import { createNodePlatform, nodeArtifactFiles } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ArtifactAccessError } from '../src/dataTypes/artifactAccessErrors';
import { validateArtifactRead } from '../src/services/artifactFiles/artifactPaths';
import * as edge from '../src/services/artifactFiles/index.edge';
import { createArtifactStorage } from '../src/services/artifacts';
import { createArtifactApi, createArtifactsApi, moveArtifactToSpace } from '../src/services/artifactsApi';
import { createArtifactSession, type ArtifactSessionInput } from '../src/services/artifactSession';
import { artifactsChannelType } from '../src/types/artifacts';
import { testPath } from './testPath';

vi.mock('../src/services/artifactFiles', () => import('../src/services/artifactFiles/index.edge'));

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** The host's `po/fs` over a temporary home: what a session without a local artifact disk hands the package. */
function host() {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'po-artifact-edge-')));
  homes.push(home);
  const environment = { HOME: home };
  const fs = createNodePlatform({ homeDirectory: home }).env(home);
  return { environment, fs, root: edge.artifactRoot(testPath, 'session_1', environment) };
}

const context = (environment: Record<string, string>) =>
  ({
    sessionId: 'session_1',
    environment,
    cwd: '/',
    client: { setStatus: vi.fn() },
  }) as unknown as PoHeadlessExecutionContext;

describe('edge artifact files', () => {
  it('shares strict relative-path and workflow-read policy with virtual document readers', () => {
    for (const invalid of ['', '../other/session.txt', '/private.txt', 'nested/../private.txt', 'a\\\\b', 'a//b'])
      expect(() => validateArtifactRead(invalid)).toThrow('Invalid artifact path');
    expect(() => validateArtifactRead('workflow/private.txt')).toThrow('private');
    expect(() => validateArtifactRead('workflows/repo/key/run.json')).toThrow('private');
    // The policy sees the session-relative path, folder included, so it can tell both workflow layouts apart.
    const visible = vi.fn((relative: string, kind: string) => relative === 'workflow/public.txt' && kind === 'file');
    expect(validateArtifactRead('workflow/public.txt', visible)).toEqual(['workflow', 'public.txt']);
    expect(visible).toHaveBeenCalledWith('workflow/public.txt', 'file');
    expect(validateArtifactRead('notes.md')).toEqual(['notes.md']);
  });

  it('reports artifacts as unavailable without a file system instead of faking access', async () => {
    const { root } = host();
    expect(await edge.listArtifacts(testPath, root)).toEqual({
      items: [],
      error: 'Artifacts are unavailable on this host.',
    });
    await expect(edge.ensureArtifactRoot(testPath, root)).rejects.toMatchObject({ status: 404 });
    await expect(edge.openArtifact(testPath, root, 'notes.md')).rejects.toBeInstanceOf(ArtifactAccessError);
    await expect(edge.readArtifactBytes(undefined, 1)).rejects.toMatchObject({ status: 404 });
    await expect(edge.writeArtifactText(testPath, root, 'notes.md', 'x')).rejects.toMatchObject({ status: 404 });
    await expect(edge.removeArtifact(testPath, root, 'notes.md')).rejects.toMatchObject({ status: 404 });
    expect(await edge.listArtifactSessions(testPath, { HOME: '/home/edge' })).toEqual([]);
    expect(edge.artifactMimeType(testPath, 'notes.md')).toBe('text/markdown; charset=utf-8');
  });

  it('distinguishes unavailable temporary storage from a missing file and confines scoped reads', async () => {
    const { root, fs } = host();
    const temporaryRoot = `${root}-temp`;
    await edge.writeArtifactText(testPath, root, 'notes.md', 'artifact', fs);
    await edge.writeArtifactText(testPath, temporaryRoot, 'notes.md', 'scratch', fs);
    await edge.writeArtifactText(testPath, temporaryRoot, 'folder/item.md', 'nested', fs);
    const request = '/content?scope=temporary&path=';
    const app = createArtifactsApi(testPath, root, { temporaryRoot, fs });
    expect(await (await app.request(`${request}notes.md`)).text()).toBe('scratch');
    expect((await app.request(`${request}missing.md`)).status).toBe(404);
    expect((await app.request(`${request}folder`)).status).toBe(404);
    for (const invalid of ['../session_1/notes.md', 'artifact:notes.md', 'zero\0.md']) {
      expect((await app.request(`${request}${encodeURIComponent(invalid)}`)).status).toBe(400);
    }
    const unavailable = createArtifactsApi(testPath, root, { temporaryRoot });
    expect((await unavailable.request(`${request}notes.md`)).status).toBe(503);
  });
  it('writes, lists, opens, moves and removes artifacts through the host file system', async () => {
    const { environment, fs, root } = host();
    expect(await edge.listArtifacts(testPath, root, undefined, undefined, fs)).toEqual({ items: [] });
    await edge.ensureArtifactRoot(testPath, root, fs);
    await edge.writeArtifactText(testPath, root, 'notes.md', 'hello artifact', fs);
    await edge.writeArtifactText(testPath, root, 'reports/q3.txt', 'quarter', fs);
    await edge.writeArtifactText(testPath, root, 'workflow/private.txt', 'hidden', fs);
    await edge.writeArtifactText(testPath, root, '.upload.tmp', 'in flight', fs);

    const listed = await edge.listArtifacts(testPath, root, undefined, undefined, fs);
    expect(listed.error).toBeUndefined();
    expect(listed.items.map((item) => item.path).toSorted()).toEqual(['notes.md', 'reports/q3.txt']);
    expect(listed.items.find((item) => item.path === 'notes.md')).toMatchObject({ name: 'notes.md', size: 14 });
    expect(await edge.listArtifactSessions(testPath, environment, fs)).toEqual(['session_1']);

    const file = await edge.openArtifact(testPath, root, 'notes.md', undefined, fs);
    expect(file).toMatchObject({ path: 'notes.md', mimeType: 'text/markdown; charset=utf-8', stat: { size: 14 } });
    expect(new TextDecoder().decode(await edge.readArtifactBytes(file.handle, 5, 6))).toBe('artif');
    expect(await file.handle.stat()).toEqual(file.stat);
    await file.handle.close();
    await expect(edge.openArtifact(testPath, root, 'reports', undefined, fs)).rejects.toMatchObject({ status: 404 });
    await expect(edge.openArtifact(testPath, root, 'missing.md', undefined, fs)).rejects.toMatchObject({ status: 404 });
    await expect(edge.openArtifact(testPath, root, 'workflow/private.txt', undefined, fs)).rejects.toMatchObject({
      status: 403,
    });

    const download = await edge.openArtifactDownload(testPath, root, 'reports/q3.txt', fs);
    expect(await new Response(download.stream()).text()).toBe('quarter');

    const storage = createArtifactStorage(testPath, environment, fs);
    const shelf = edge.hostArtifactRoot(testPath, environment);
    // po-space's edge move, without depending on the default package.
    const space = {
      moveIn: async (_caller: unknown, id: string, source: { root: string; path: string }) => ({
        path: source.path,
        reference: `@space:${id}/${source.path}`,
        ...(await edge.moveArtifact(testPath, source.root, shelf, source.path, undefined, fs)),
      }),
    } as unknown as PoSpaceService;
    expect(await moveArtifactToSpace(root, storage, space, 'notes.md')).toEqual({
      path: 'notes.md',
      reference: '@space:personal/notes.md',
    });
    expect(
      (await edge.listArtifacts(testPath, shelf, undefined, undefined, fs)).items.map((item) => item.path),
    ).toEqual(['notes.md']);
    await edge.writeArtifactText(testPath, root, 'notes.md', 'second', fs);
    await expect(moveArtifactToSpace(root, storage, space, 'notes.md')).rejects.toMatchObject({ status: 409 });
    await expect(moveArtifactToSpace(root, storage, undefined, 'notes.md')).rejects.toMatchObject({ status: 503 });

    await edge.removeArtifact(testPath, root, 'reports', fs);
    expect((await edge.listArtifacts(testPath, root, undefined, undefined, fs)).items).toHaveLength(2);
    await edge.removeArtifact(testPath, root, 'reports/q3.txt', fs);
    await edge.removeArtifact(testPath, root, 'reports', fs);
    await edge.removeArtifact(testPath, root, 'reports', fs);
    expect((await edge.listArtifacts(testPath, root, undefined, undefined, fs)).items.map((item) => item.path)).toEqual(
      ['notes.md'],
    );
  });

  it('serves the list, a preview and ranged bytes from the API', async () => {
    const { fs, root } = host();
    await edge.writeArtifactText(testPath, root, 'notes.md', 'hello artifact', fs);
    const api = createArtifactsApi(testPath, root, { fs });
    const get = (url: string, headers?: Record<string, string>) => api.request(`http://po.test${url}`, { headers });
    expect(await (await get('/')).json()).toMatchObject({ items: [{ path: 'notes.md', size: 14 }] });
    expect(await (await get('/preview?path=notes.md')).json()).toMatchObject({ content: 'hello artifact' });
    const content = await get('/content?path=notes.md');
    expect(content.status).toBe(200);
    expect(await content.text()).toBe('hello artifact');
    const ranged = await get('/content?path=notes.md', { range: 'bytes=6-13' });
    expect(ranged.status).toBe(206);
    expect(await ranged.text()).toBe('artifact');
    expect((await get('/content?path=missing.md')).status).toBe(404);
  });

  it('declares the folder and publishes its files when the host passes a file system', async () => {
    const { environment, fs, root } = host();
    await edge.writeArtifactText(testPath, root, 'notes.md', 'hello artifact', fs);
    const publish = vi.fn();
    const storage = createArtifactStorage(testPath, environment, fs);
    const demand = storage.listDemand!.acquire('session_1');
    const runtime = createArtifactSession(
      testPath,
      {
        host: { context: { environment, directEvents: { publish }, onNotice: vi.fn() } },
        agent: undefined,
      } as unknown as ArtifactSessionInput,
      storage,
    );
    const prompt = await runtime.beforeAgentStart.handle({ systemPrompt: 'Prior guidance' }, context(environment));
    expect((prompt as { systemPrompt: string }).systemPrompt).toContain(`Session artifact folder: ${root}`);
    const stop = await runtime.activities[0]!.start(context(environment));
    await vi.waitFor(() =>
      expect(publish).toHaveBeenCalledWith(
        artifactsChannelType,
        'session_1',
        expect.objectContaining({ items: [expect.objectContaining({ path: 'notes.md' })] }),
        { retain: false },
      ),
    );
    demand.release();
    await stop?.();
    await runtime.onDispose();
  });

  it('skips the folder declaration and the refresh activity without a file system', async () => {
    const { environment } = host();
    const publish = vi.fn();
    const runtime = createArtifactSession(testPath, {
      host: { context: { environment, directEvents: { publish } } },
      agent: undefined,
    } as unknown as ArtifactSessionInput);
    expect(await runtime.beforeAgentStart.handle({ systemPrompt: 'Prior guidance' }, context(environment))).toEqual({
      systemPrompt: 'Prior guidance',
    });
    const stop = await runtime.activities[0]!.start(context(environment));
    expect(publish).not.toHaveBeenCalled();
    await stop?.();
    await runtime.onDispose();
  });

  it('refuses desktop reveal and enforces workflow visibility and size cap on edge downloads', async () => {
    const { environment, fs, root } = host();
    await edge.ensureArtifactRoot(testPath, root, fs);
    await edge.writeArtifactText(testPath, root, 'notes.md', 'hello artifact', fs);
    await edge.writeArtifactText(testPath, root, 'workflow/private.txt', 'secret', fs);

    await expect(edge.resolveArtifactRevealPath(testPath, root, 'notes.md', fs)).rejects.toMatchObject({ status: 404 });
    await expect(edge.openArtifactDownload(testPath, root, 'workflow/private.txt', fs)).rejects.toMatchObject({
      status: 403,
    });
    await expect(edge.openArtifactDownload(testPath, root, 'notes.md', fs, undefined, 5)).rejects.toMatchObject({
      status: 413,
    });

    const storage = createArtifactStorage(testPath, environment, fs);
    const route = createArtifactApi(testPath, storage).start({
      scope: 'session',
      sessionId: 'session_1',
      environment,
      onNotice: vi.fn(),
    });
    const actionsRes = await route.fetch(new Request('http://po.test/actions') as never);
    expect(actionsRes.status).toBe(200);
    expect(actionsRes.headers.get('cache-control')).toBe('no-store');
    expect(await actionsRes.json()).toEqual({ reveal: false, share: false });
    const contentRes = await route.fetch(new Request('http://po.test/content?path=notes.md') as never);
    expect(contentRes.status).toBe(200);
    expect(await contentRes.text()).toBe('hello artifact');
  });

  it('enforces edge FileSystem temporary-root isolation, rejects traversal/NUL/directory, and surfaces missing FileSystem capability', async () => {
    const { fs, root } = host();
    const tempRoot = `${path.posix.dirname(root)}/temp-session-1`;
    await edge.ensureArtifactRoot(testPath, tempRoot, fs);
    await edge.writeArtifactText(testPath, tempRoot, 'scratch/shot.png', new Uint8Array([137, 80, 78, 71]), fs);
    await edge.writeArtifactText(testPath, root, 'scratch/shot.png', new Uint8Array([1, 2, 3, 4]), fs);

    const tempFile = await edge.openArtifact(testPath, tempRoot, 'scratch/shot.png', () => true, fs);
    try {
      expect(Array.from(await edge.readArtifactBytes(tempFile.handle, 4))).toEqual([137, 80, 78, 71]);
    } finally {
      await tempFile.handle.close();
    }
    const artFile = await edge.openArtifact(testPath, root, 'scratch/shot.png', undefined, fs);
    try {
      expect(Array.from(await edge.readArtifactBytes(artFile.handle, 4))).toEqual([1, 2, 3, 4]);
    } finally {
      await artFile.handle.close();
    }
    await expect(
      edge.openArtifact(testPath, tempRoot, '../session_1/scratch/shot.png', () => true, fs),
    ).rejects.toMatchObject({
      status: 400,
    });
    await expect(edge.openArtifact(testPath, tempRoot, 'bad\0.png', () => true, fs)).rejects.toMatchObject({
      status: 400,
    });
    await expect(edge.openArtifact(testPath, tempRoot, 'scratch', () => true, fs)).rejects.toMatchObject({
      status: 404,
    });
    // Missing FileSystem capability fails cleanly with explicit host-unavailable wording.
    await expect(edge.openArtifact(testPath, tempRoot, 'scratch/shot.png', () => true, undefined)).rejects.toThrow(
      'Artifacts are unavailable on this host.',
    );
  });

  it('requires atomic publication and cleans up the staged file on a collision', async () => {
    const { fs, root } = host();
    const board = 'boards/map.canvas.json';
    await expect(edge.createArtifactText(testPath, root, board, 'first', fs)).rejects.toMatchObject({ status: 503 });
    const renameFileExclusive = vi
      .fn(async (...args: Parameters<typeof fs.renameFile>) => {
        const result = await fs.renameFile(...args);
        return result.ok ? { ok: true as const, value: true } : result;
      })
      .mockResolvedValueOnce({ ok: true, value: false });
    const capable = Object.assign(fs, { renameFileExclusive });
    await expect(edge.createArtifactText(testPath, root, board, 'loser', capable)).rejects.toMatchObject({
      status: 409,
    });
    expect(await edge.listArtifacts(testPath, root, undefined, undefined, capable)).toEqual({ items: [] });
    await edge.createArtifactText(testPath, root, board, 'first', capable);
    expect(
      (await edge.listArtifacts(testPath, root, undefined, undefined, capable)).items.map(({ path }) => path),
    ).toEqual([board]);
  });

  it('treats a local-disk PoArtifactFilesDriver capability as unavailable on edge without crashing', async () => {
    const { root } = host();
    expect(edge.artifactFileSystemAvailable(nodeArtifactFiles)).toBe(false);
    expect(await edge.listArtifacts(testPath, root, undefined, undefined, nodeArtifactFiles)).toEqual({
      items: [],
      error: 'Artifacts are unavailable on this host.',
    });
    expect(await edge.listArtifactSessions(testPath, { HOME: '/home/edge' }, nodeArtifactFiles)).toEqual([]);
    await expect(edge.ensureArtifactRoot(testPath, root, nodeArtifactFiles)).rejects.toMatchObject({ status: 404 });
    await expect(edge.openArtifact(testPath, root, 'notes.md', undefined, nodeArtifactFiles)).rejects.toMatchObject({
      status: 404,
    });
    await expect(edge.openArtifactDownload(testPath, root, 'notes.md', nodeArtifactFiles)).rejects.toMatchObject({
      status: 404,
    });
    await expect(
      edge.createArtifactText(testPath, root, 'notes.md', 'x', nodeArtifactFiles, { createRoot: false }),
    ).rejects.toMatchObject({ status: 503 });
    const app = createArtifactsApi(testPath, root, { temporaryRoot: `${root}-temp`, fs: nodeArtifactFiles });
    expect((await app.request('/content?scope=temporary&path=notes.md')).status).toBe(503);
  });
});
