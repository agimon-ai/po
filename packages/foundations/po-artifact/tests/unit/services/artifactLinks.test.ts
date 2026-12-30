import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { PoHubSessionService } from '@agimon-ai/po-core/hubChannel';
import type { PoSessionStorageService, PoStoredSessionOrigin } from '@agimon-ai/po-core/platform';
import { nodeArtifactFiles } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LINK_AFTER_REMOVAL_MS } from '../../../src/constants/artifacts';
import { artifactRoot, ensureArtifactRoot } from '../../../src/services/artifactFiles';
import { createArtifactLinks } from '../../../src/services/artifactLinks';
import type { ArtifactLink } from '../../../src/services/artifactLinks/type';
import { createArtifactsApi } from '../../../src/services/artifactsApi';
import { testPath } from '../../testPath';

const origins = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@agimon-ai/po-core/platform', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-core/platform')>()),
  readStoredSessionOrigin: vi.fn(async (_sessions: unknown, sessionId: string) => {
    if (!origins.has(sessionId)) throw new Error('unreadable');
    return origins.get(sessionId) as PoStoredSessionOrigin;
  }),
}));

let home: string;
let environment: Record<string, string>;
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-artifact-links-'));
  environment = { HOME: home, PI_CODING_AGENT_DIR: path.join(home, 'agent') };
  origins.clear();
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true });
});

const NOW = Date.parse('2026-01-10T00:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();

function links(sessions: Partial<Pick<PoHubSessionService, 'scopes' | 'dormant' | 'removed'>>) {
  return createArtifactLinks(testPath, {
    sessions,
    sessionStorage: {} as PoSessionStorageService,
    environment,
    now: () => NOW,
  });
}

describe('artifact links', () => {
  it('links live and stopped children of the parent only, each at its own recorded folder', async () => {
    const agent = path.join(home, 'elsewhere');
    const custom = path.join(home, 'workspace', '.po', 'artifacts', 'pinned');
    origins.set('pinned', { directories: { agentDirectory: agent, artifactDirectory: custom } });
    origins.set('moved', { directories: { agentDirectory: agent } });
    origins.set('plain', {});
    const linked = await links({
      scopes: () => [
        { sessionId: 'live', name: 'Live', parentSessionId: 'parent', cwd: home, environment },
        { sessionId: 'stranger', name: 'Stranger', parentSessionId: 'other', cwd: home, environment },
        { sessionId: 'parent', cwd: home, environment },
      ],
      dormant: () => [
        { sessionId: 'pinned', name: 'Pinned', workspaceId: 'w', parentSessionId: 'parent' },
        { sessionId: 'moved', name: '', workspaceId: 'w', parentSessionId: 'parent' },
        { sessionId: 'plain', name: 'Plain', workspaceId: 'w', parentSessionId: 'parent' },
        { sessionId: 'unreadable', name: 'Unreadable', workspaceId: 'w', parentSessionId: 'parent' },
        { sessionId: 'cousin', name: 'Cousin', workspaceId: 'w', parentSessionId: 'other' },
        { sessionId: 'orphan', name: 'Orphan', workspaceId: 'w' },
      ],
    })('parent', 'w');
    expect(linked).toEqual([
      { id: 'live', name: 'Live', root: artifactRoot(testPath, 'live', environment) },
      { id: 'pinned', name: 'Pinned', root: custom },
      { id: 'moved', name: 'moved', root: path.join(agent, 'po-artifacts', 'moved') },
      { id: 'plain', name: 'Plain', root: artifactRoot(testPath, 'plain', environment) },
    ]);
  });

  it('keeps a removed child for one day, and only when its own identity names the parent', async () => {
    origins.set('recent', { parentSessionId: 'parent' });
    origins.set('expired', { parentSessionId: 'parent' });
    origins.set('foreign', { parentSessionId: 'other' });
    origins.set('unparented', {});
    const removed = vi.fn(async () => [
      { sessionId: 'recent', name: 'Recent', removedAt: ago(LINK_AFTER_REMOVAL_MS - 1000) },
      { sessionId: 'expired', name: 'Expired', removedAt: ago(LINK_AFTER_REMOVAL_MS) },
      { sessionId: 'foreign', name: 'Foreign', removedAt: ago(1000) },
      { sessionId: 'unparented', name: 'Unparented', removedAt: ago(1000) },
      { sessionId: 'unreadable', name: 'Unreadable', removedAt: ago(1000) },
      { sessionId: 'garbled', name: 'Garbled', removedAt: 'not a time' },
    ]);
    const linked = links({ scopes: () => [], dormant: () => [], removed });
    expect(await linked('parent', 'w')).toEqual([
      {
        id: 'recent',
        name: 'Recent',
        root: artifactRoot(testPath, 'recent', environment),
        removedAt: ago(LINK_AFTER_REMOVAL_MS - 1000),
      },
    ]);
    expect(removed).toHaveBeenCalledWith('w');
    // Without the parent's workspace there is nowhere to look for removed children.
    expect(await linked('parent', undefined)).toEqual([]);
  });

  it('links nothing when the host lists no sessions or its removal list fails', async () => {
    expect(await links({})('parent', 'w')).toEqual([]);
    const failing = links({ scopes: () => [], removed: () => Promise.reject(new Error('database closed')) });
    expect(await failing('parent', 'w')).toEqual([]);
  });
});

describe('linked artifact reads', () => {
  let root: string;
  let child: string;
  let link: ArtifactLink;
  const write = async (folder: string, name: string, content: string, modifiedAt = 1000) => {
    const target = path.join(folder, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
    await fs.utimes(target, modifiedAt / 1000, modifiedAt / 1000);
  };
  const api = (linked: ArtifactLink[] | null = [link]) =>
    createArtifactsApi(testPath, root, {
      fs: nodeArtifactFiles,
      readOptions: { followFileSymlinks: true },
      ...(linked ? { linked: async () => linked } : {}),
    });
  const read = (route: string, requested?: string, app = api()) =>
    app.request(
      `http://po.test${route}?scope=linked${requested === undefined ? '' : `&path=${encodeURIComponent(requested)}`}`,
    );

  beforeEach(async () => {
    root = artifactRoot(testPath, 'parent', environment);
    child = artifactRoot(testPath, 'child', environment);
    link = { id: 'child', name: 'Blog Post', root: child };
    await ensureArtifactRoot(testPath, root, nodeArtifactFiles);
    await ensureArtifactRoot(testPath, child, nodeArtifactFiles);
    await write(root, 'own.md', 'own');
    await write(child, 'draft/post.md', '# Post', 2000);
    await write(child, 'workflow/state.json', '{}');
  });

  it('lists each child under its session id and never sends its folder', async () => {
    const other = artifactRoot(testPath, 'second', environment);
    await ensureArtifactRoot(testPath, other, nodeArtifactFiles);
    await write(other, 'notes.md', 'notes', 3000);
    const response = await read(
      '/',
      undefined,
      api([link, { id: 'second', name: 'Second', root: other, removedAt: 'then' }]),
    );
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(text).not.toContain(home);
    expect(JSON.parse(text)).toEqual({
      items: [
        { path: 'second/notes.md', name: 'notes.md', size: 5, modifiedAt: 3000 },
        { path: 'child/draft/post.md', name: 'post.md', size: 6, modifiedAt: 2000 },
      ],
      linked: [
        { id: 'child', name: 'Blog Post' },
        { id: 'second', name: 'Second', removedAt: 'then' },
      ],
    });
  });

  it('reads a linked file and answers the path that was asked for', async () => {
    expect(await (await read('/preview', 'child/draft/post.md')).json()).toMatchObject({
      path: 'child/draft/post.md',
      content: '# Post',
    });
    const content = await read('/content', 'child/draft/post.md');
    expect(content.status).toBe(200);
    expect(await content.text()).toBe('# Post');
  });

  it('refuses sessions outside the link set, traversal, private workflow files and child symlinks', async () => {
    // A real sibling session the host did not link.
    const sibling = artifactRoot(testPath, 'sibling', environment);
    await ensureArtifactRoot(testPath, sibling, nodeArtifactFiles);
    await write(sibling, 'secret.md', 'secret');
    await fs.symlink(path.join(sibling, 'secret.md'), path.join(child, 'link.md'));
    for (const route of ['/preview', '/content']) {
      expect((await read(route, 'sibling/secret.md')).status).toBe(404);
      expect((await read(route, 'parent/own.md')).status).toBe(404);
      expect((await read(route, '../sibling/secret.md')).status).toBe(404);
      expect((await read(route, 'draft/post.md')).status).toBe(404);
      expect((await read(route)).status).toBe(404);
      expect((await read(route, 'child/../sibling/secret.md')).status).toBe(400);
      expect((await read(route, 'child')).status).toBe(400);
      expect((await read(route, 'child/workflow/state.json')).status).toBe(403);
      expect((await read(route, 'child/link.md')).status).toBe(403);
    }
    const { items } = (await (await read('/')).json()) as { items: { path: string }[] };
    expect(items.map((item) => item.path)).toEqual(['child/draft/post.md']);
  });

  it('lists nothing and reads nothing on a host that links no sessions', async () => {
    expect(await (await read('/', undefined, api(null))).json()).toEqual({ items: [], linked: [] });
    expect((await read('/preview', 'child/draft/post.md', api(null))).status).toBe(404);
  });
});
