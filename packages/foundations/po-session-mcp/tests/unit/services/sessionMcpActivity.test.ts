import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { createTestPoDb, testNamespace } from '@agimon-ai/po-db/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, expect, it } from 'vitest';

import migrations, { models } from '../../../generated/migrations';
const [migration] = migrations;
import { createSessionMcpActivityStore } from '../../../src/services/sessionMcpActivity';
import { createPortableSessionMcpActivityStore } from '../../../src/services/sessionMcpActivity/portable';
import type { SessionMcpInvocation } from '../../../src/types/sessionMcpActivity';

let directory: string;
const nodePlatform = createNodePlatform();
const activityHost = (dir: string) => ({
  path: nodePlatform.path,
  fs: nodePlatform.env(dir),
  sqlite: nodePlatform.sqlite,
});
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'po-mcp-activity-'));
});
afterEach(() => rm(directory, { recursive: true, force: true }));

const call = {
  clientName: 'Client',
  toolName: 'tool',
  startedAt: 10,
  input: '{}',
  status: 'succeeded',
  finishedAt: 11,
};
const invocation = (id: string): SessionMcpInvocation => ({
  ...call,
  id,
  input: {},
  parentSessionId: 's',
  clientId: 'c',
  status: 'succeeded',
});

it.each(['sqlite', 'postgres'])(
  'persists activity, interrupts unfinished calls on restart, paginates, and clears removed sessions on %s',
  async (dialect) => {
    const db = await createTestPoDb(dialect === 'postgres' ? await openPgliteConnection() : undefined);
    try {
      const namespace = await testNamespace(db, migration, models);
      const open = () => createSessionMcpActivityStore(directory, async () => namespace, activityHost(directory));
      const first = await open();
      first.record('w', 's', 'Client', invocation('done'));
      first.record('w', 's', 'Client', { ...invocation('live'), status: 'running', finishedAt: undefined });
      first.record('w', 'old', 'Client', invocation('removed'));
      await first.close();
      await db.notifySessionRemoved('old');

      const next = await open();
      expect((await next.read('w', 'old')).total).toBe(0);
      expect((await next.read('w', 's')).calls).toMatchObject([
        { id: 'live', status: 'interrupted', finishedAt: expect.any(Number) },
        { id: 'done', ...call },
      ]);
      next.record('w', 's', 'Client', { ...invocation('new'), status: 'running' });
      next.record('w', 's', 'Client', invocation('new'));
      await next.close();

      const paged = await open();
      expect((await paged.read('w', 's')).calls[0]).toMatchObject({ id: 'new', status: 'succeeded' });
      for (let i = 0; i < 50; i++) paged.record('w', 's', 'Client', invocation(String(i)));
      const page = await paged.read('w', 's');
      expect(page.total).toBe(53);
      expect((await paged.read('w', 's', page.nextBefore)).calls.map((row) => row.id)).toEqual(['new', 'live', 'done']);
      expect((await paged.read('other', 's')).total).toBe(0);
      await db.notifySessionRemoved('s');
      expect((await paged.read('w', 's')).total).toBe(0);
      await paged.close();

      const last = await open();
      expect((await last.read('w', 's')).total).toBe(0);
      await last.close();
    } finally {
      await db.close();
    }
  },
  30000,
);

it('reopens a portable ledger without closing the host connection', async () => {
  const db = await createTestPoDb();
  try {
    const first = await createPortableSessionMcpActivityStore(db.database);
    first.record('w', 's', 'Client', invocation('done'));
    await first.close();
    const second = await createPortableSessionMcpActivityStore(db.database);
    expect((await second.read('w', 's')).calls).toMatchObject([{ id: 'done', sequence: 1 }]);
    await second.close();
  } finally {
    await db.close();
  }
});
it('does not fall back to a standalone database when the host is unavailable', async () => {
  await expect(
    createSessionMcpActivityStore(
      directory,
      async () => {
        throw new Error('not ready');
      },
      activityHost(directory),
    ),
  ).rejects.toThrow('not ready');
  await expect(readFile(join(directory, 'session-mcp.sqlite'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('reopens standalone activity without moving a call to another owner', async () => {
  const first = await createSessionMcpActivityStore(directory, undefined, activityHost(directory));
  first.record('w', 's', 'Client', invocation('same'));
  first.record('other', 'other', 'Other', invocation('same'));
  await first.close();
  expect(() => first.record('w', 's', 'Client', invocation('late'))).toThrow(/closed/);
  const second = await createSessionMcpActivityStore(directory, undefined, activityHost(directory));
  try {
    expect((await second.read('w', 's')).calls).toMatchObject([{ id: 'same', clientName: 'Client' }]);
    expect((await second.read('other', 'other')).total).toBe(0);
  } finally {
    await second.close();
  }
});
