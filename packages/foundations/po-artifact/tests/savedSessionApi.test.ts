import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

import { testPath } from './testPath';

const loaded = vi.hoisted(() => vi.fn());
vi.mock('../src/services/artifactsApi', async (original) => {
  loaded();
  return original();
});

it('reads only explicitly admitted saved artifacts on demand', async ({ onTestFinished }) => {
  const { loadSavedSessionApi } = await import('../src/exports/apiContracts');
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'po-saved-artifacts-')));
  onTestFinished(() => fs.rm(home, { recursive: true, force: true }));
  const root = path.join(home, 'saved');
  const files = createNodePlatform().env(home);
  const read = (route: string, grant?: string, init?: RequestInit) =>
    loadSavedSessionApi({
      path: testPath,
      sessionId: 'saved',
      cwd: home,
      homeDirectory: home,
      files,
      environment: { HOME: home, PO_SESSION_ARTIFACT_DIR: grant, PO_SESSION_TEMP_DIR: home },
      request: new Request('http://po.local' + route, init),
    });
  expect((await read('/')).status).toBe(503);
  expect((await read('/move', root, { method: 'POST' })).status).toBe(405);
  expect(await (await read('/actions')).json()).toEqual({ reveal: false, share: false });
  for (const scope of ['temporary', 'linked']) expect((await read('/?scope=' + scope, root)).status).toBe(503);
  expect(loaded).not.toHaveBeenCalled();
  expect((await read('/', path.join(home, 'other'))).status).toBe(503);
  expect(await (await read('/', root)).json()).toEqual({ items: [] });
  expect(await fs.readdir(home)).toEqual([]);
  await fs.mkdir(path.join(root, 'workflow'), { recursive: true });
  await fs.writeFile(path.join(root, 'workflow', 'private'), 'private');
  await fs.writeFile(path.join(root, 'note.txt'), 'hello');
  await fs.symlink(path.join(root, 'note.txt'), path.join(root, 'link'));
  expect(await (await read('/', root)).json()).toEqual({ items: [expect.objectContaining({ path: 'note.txt' })] });
  expect(loaded).toHaveBeenCalledOnce();
  expect(await (await read('/preview?path=note.txt', root)).json()).toMatchObject({ content: 'hello' });
  const range = await read('/content?path=note.txt', root, { headers: { range: 'bytes=1-2' } });
  expect(range.status).toBe(206);
  expect(await range.text()).toBe('el');
  for (const file of ['workflow/private', 'link', '../note.txt', home]) {
    const denied = await read('/content?path=' + encodeURIComponent(file), root);
    expect(denied.ok).toBe(false);
    expect(await denied.text()).toBe('');
  }
});

it('matches admitted saved GETs with shared host and standalone live readers', async ({ onTestFinished }) => {
  const { makeAdmittedSessionReadContext } = await import('@agimon-ai/po-core/server');
  const { loadSavedSessionApi } = await import('../src/exports/apiContracts');
  const { createArtifactStorage } = await import('../src/services/artifacts');
  const { createArtifactApi } = await import('../src/services/artifactsApi');
  const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'po-read-artifacts-')));
  onTestFinished(() => fs.rm(cwd, { recursive: true, force: true }));
  const files = createNodePlatform().env(cwd);
  const storage = createArtifactStorage(testPath, {}, files);
  const list = vi.spyOn(storage.reader!, 'list');
  const open = vi.spyOn(storage.reader!, 'open');
  const createRoot = vi.spyOn(storage, 'rootForSession');
  const root = path.join(cwd, 'first');
  const controller = new AbortController();
  const admission = (artifactRoot?: string, sessionId = 'first') =>
    makeAdmittedSessionReadContext({
      record: { sessionId, cwd, workspaceId: 'w', name: sessionId, createdAt: '2026-01-01' },
      sessionId,
      workspaceId: 'w',
      signal: controller.signal,
      revision: '1',
      artifactRoot,
    });
  const saved = (route: string, readContext = admission()) =>
    loadSavedSessionApi({
      path: testPath,
      sessionId: 'first',
      cwd,
      homeDirectory: cwd,
      files,
      environment: { PO_SESSION_ARTIFACT_DIR: path.join(cwd, 'other', 'first') },
      request: new Request('http://po.local' + route),
      readContext,
    });
  const mount = async (sessionId: string, standalone = false) =>
    createArtifactApi(
      testPath,
      standalone ? undefined : storage,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      files,
    ).start({
      scope: 'session',
      sessionId,
      environment: { PO_SESSION_ARTIFACT_DIR: path.join(cwd, sessionId) },
      onNotice: vi.fn(),
    });
  const first = await mount('first');
  const sibling = await mount('second');
  const standalone = await mount('first', true);
  const get = (handler: typeof first, route: string) =>
    handler.fetch(new Request('http://po.local' + route) as unknown as Parameters<typeof handler.fetch>[0]);
  expect((await saved('/')).status).toBe(503);
  expect((await saved('/', admission(root, 'second'))).status).toBe(503);
  expect(await (await saved('/', admission(root))).json()).toEqual({ items: [] });
  expect(await (await get(first, '/')).json()).toEqual({ items: [] });
  expect(await fs.readdir(cwd)).toEqual([]);
  for (const id of ['first', 'second']) {
    await fs.mkdir(path.join(cwd, id));
    await fs.writeFile(path.join(cwd, id, 'note.txt'), id);
  }
  for (const route of ['/', '/preview?path=note.txt', '/content?path=note.txt']) {
    const response = await saved(route, admission(root));
    expect(response.status).toBe(200);
    const body = await response.text();
    for (const handler of [first, standalone]) expect(await (await get(handler, route)).text()).toBe(body);
  }
  first.close();
  expect(await (await get(sibling, '/content?path=note.txt')).text()).toBe('second');
  expect(list).toHaveBeenCalledTimes(2);
  expect(open).toHaveBeenCalledTimes(3);
  expect(createRoot).not.toHaveBeenCalled();
  const stale = admission(root);
  controller.abort();
  expect((await saved('/', stale)).status).toBe(503);
  sibling.close();
  standalone.close();
});
