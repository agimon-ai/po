import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createTestPoDb } from '@agimon-ai/po-db/testing';
import {
  createHistoryOwnership,
  createNodePlatform,
  DURABLE_BACKGROUND_CONTEXT as context,
  openSqliteSessionStorage,
} from '@agimon-ai/po-host-node';
import { DurableNavigationDoc, SessionMetadataDoc } from '@agimon-ai/po-persist';
import { createRegistryStore } from '@agimon-ai/po-registry';
import registryMigrations from '@agimon-ai/po-registry/extensions/migrations.sqlite';
import registryModels from '@agimon-ai/po-registry/extensions/models.sqlite';
import { readTranscriptItemsSqlite } from '@agimon-ai/po-session/history';
import { expect, it, vi } from 'vitest';

import { createRequestHandler } from '../../src/builders/server/headlessRequestHandler';
import type { HeadlessServerOptions } from '../../src/builders/server/headlessServerOptions';
import { createOpenSessionRegistry } from '../../src/builders/server/openSessionRegistry';

function fixture(saved?: Pick<HeadlessServerOptions, 'dormantSessions' | 'readDormantTranscript'>) {
  const record = { sessionId: 's', workspaceId: 'w', cwd: '/repo', name: 'Saved', createdAt: 'then' };
  const live = { ...record, id: 's' };
  const session = vi.fn((): typeof live | undefined => undefined);
  const current = vi.fn(() => true);
  const reaches = vi.fn(() => true);
  const read = vi.fn(async () => ({ entries: ['saved'] }));
  const persisted = vi.fn(() => true);
  const workspaces = vi.fn((): object[] => [{ id: 'w', root: '/repo' }]);
  const options = {
    headlessHub: { session, workspaces },
    dormantSessions: () => [record],
    readDormantTranscript: read,
    isSessionPersisted: persisted,
    ...saved,
  };
  const state = {
    options,
    sessionAccess: { current, permits: reaches },
    actorOf: () => ({ kind: 'host' }),
    accountRelayOf: () => undefined,
    publicRouteFor: () => undefined,
    starterOf: vi.fn(() => ({ issuer: 'team', subject: 'person' })),
    removing: new Set(),
    movingWorkspaces: new Map(),
    changingWorkspaces: new Set(),
    restarting: new Map(),
    reviving: new Map(),
  };
  const get = async (query = '') => {
    const response = { writeHead: vi.fn(), end: vi.fn() };
    const url = '/api/workspaces/w/sessions/s/transcript' + query;
    await createRequestHandler(state as never)({ method: 'GET', headers: {}, url } as never, response as never);
    return [response.writeHead.mock.calls[0]![0], JSON.parse(response.end.mock.calls[0]![0])];
  };
  return { get, session, live, current, reaches, persisted, workspaces, read, record, state };
}

it('uses the same saved reader before, during and after a wake', async () => {
  const f = fixture();
  const page = [200, { entries: ['saved'] }];
  expect(await f.get()).toEqual(page);
  const settled = new Promise<void>(() => {});
  f.state.reviving.set('s', { settled });
  f.state.restarting.set('s', settled);
  expect(await f.get('?format=items-v1&items=5')).toEqual(page);
  f.session.mockReturnValue(f.live);
  f.state.reviving.clear();
  f.state.restarting.clear();
  expect(await f.get('?format=grouped-v1')).toEqual(page);
  expect(await f.get('?format=activity-run-v1&cursor=c')).toEqual(page);
  expect(f.read).toHaveBeenLastCalledWith(f.record, { format: 'activity-run-v1', cursor: 'c' }, expect.anything());
});

it('serves host history before a restart readmits its workspace, but never a disconnected container', async () => {
  const f = fixture();
  f.workspaces.mockReturnValue([{ id: 'w', root: '/repo', available: false }]);
  expect(await f.get('?format=items-v1')).toEqual([200, { entries: ['saved'] }]);
  f.read.mockClear();
  f.workspaces.mockReturnValue([{ id: 'w', root: '/repo', available: false, sandbox: 'container' }]);
  expect((await f.get('?format=items-v1'))[0]).toBe(404);
  f.workspaces.mockReturnValue([]);
  expect((await f.get('?format=items-v1'))[0]).toBe(404);
  expect(f.read).not.toHaveBeenCalled();
});

it('never substitutes live context for missing or mismatched persistence', async () => {
  const f = fixture();
  f.session.mockReturnValue({ ...f.live, workspaceId: 'other' });
  expect((await f.get())[0]).toBe(404);
  f.session.mockReturnValue(f.live);
  f.persisted.mockReturnValue(false);
  expect((await f.get())[0]).toBe(404);
  expect(f.read).not.toHaveBeenCalled();
});

it.each(['current', 'reaches', 'placement', 'owner'] as const)('withholds a page after a change to %s', async (key) => {
  const f = fixture();
  f.read.mockImplementation(async () => {
    if (key === 'placement') f.session.mockReturnValue({ ...f.live, cwd: '/other' });
    else if (key === 'owner') f.state.starterOf.mockReturnValue({ issuer: 'team', subject: 'other' });
    else f[key].mockReturnValue(false);
    return { entries: ['secret'] };
  });
  expect(await f.get()).toEqual([404, { error: 'Session transcript unavailable.' }]);
  expect(f.read).toHaveBeenCalledOnce();
});

it.each([true, false])(
  'reads stopped SQLite pages after registry and storage restart (navigation: %s)',
  async (hasNavigation) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'po-stopped-'));
    const db = await createTestPoDb();
    try {
      const migration = registryMigrations[0];
      await db.migrate(migration.prefix, migration.migrations, {
        ownerPackage: migration.ownerPackage,
        models: { sqlite: registryModels },
      });
      const { sessions: store } = createRegistryStore(db, directory);
      const placement = { cwd: '/repo', repoRoot: '/repo', groupingRoot: '/repo', workspaceId: 'w' };
      const opened = await openSqliteSessionStorage(
        { sessionsRoot: directory, sessionId: 's', historyOwnership: createHistoryOwnership() },
        context,
      );
      try {
        await opened.session.commit(async (tx) => {
          const metadata = await tx.doc(SessionMetadataDoc);
          metadata.workspaceRoot = placement.repoRoot;
          metadata.execution = JSON.stringify(placement);
          const selected = await tx.createConversation({ ownership: { kind: 'ownerless' } });
          if (hasNavigation) (await tx.doc(DurableNavigationDoc)).activeConversationId = selected.id;
          for (const content of ['first', 'second', 'third']) {
            await tx.appendEntry(selected.id, { kind: 'pi.user', model: [{ role: 'user', content, timestamp: 100 }] });
          }
          const other = await tx.createConversation({ ownership: { kind: 'ownerless' } });
          await tx.appendEntry(other.id, {
            kind: 'pi.user',
            model: [{ role: 'user', content: 'unselected', timestamp: 101 }],
          });
        }, context);
      } finally {
        await opened.session.close(context);
        await opened.historyLease.release();
      }
      const writer = createOpenSessionRegistry();
      await writer.hydrate(store, directory);
      expect(
        await writer.add({
          ...placement,
          sessionId: 's',
          name: 'Saved',
          createdAt: '2026-01-01T00:00:00Z',
        }),
      ).toBe(true);
      const restart = async () => {
        const registry = createOpenSessionRegistry();
        await registry.hydrate(store, directory);
        const { sessions } = createNodePlatform({ sessionsRoot: directory });
        return fixture({
          dormantSessions: () => registry.list(),
          readDormantTranscript: (record, request, ctx) =>
            readTranscriptItemsSqlite(sessions, record.sessionId, request, ctx, {
              sessionId: record.sessionId,
              workspaceId: record.workspaceId,
              workspaceRoot: record.repoRoot!,
              groupingRoot: record.groupingRoot!,
            }),
        });
      };
      const query = '?format=items-v1&items=2';
      const [status, latest] = await (await restart()).get(query);
      expect(status).toBe(200);
      if (!hasNavigation) {
        expect(latest).toMatchObject({ items: [], olderCursor: null });
        return;
      }
      const item = (content: string) => ({ kind: 'entry', entry: { message: { content } } });
      expect(latest.items).toMatchObject([item('second'), item('third')]);
      expect(latest.olderCursor).toBeTruthy();
      expect(
        await (await restart()).get(query + '&direction=older&cursor=' + encodeURIComponent(latest.olderCursor)),
      ).toMatchObject([200, { items: [item('first')], olderCursor: null }]);
    } finally {
      await db.close();
      await fs.rm(directory, { recursive: true, force: true });
    }
  },
);
