import { readFileSync } from 'node:fs';

import { sanitizePluginDbPrefix } from '@agimon-ai/po-contract/db';
import type {
  RegistryOpenSession,
  RegistryTransfer,
  RegistryPortLease,
  RegistryProcessLease,
  RegistryRuntimeLock,
} from '@agimon-ai/po-contract/registry';
import { postgresDbRuntime } from '@agimon-ai/po-db-postgres';
import { sqliteDrizzle } from '@agimon-ai/po-db-sqlite';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { and, eq } from 'drizzle-orm';
import { it, expect, afterEach } from 'vitest';

import pgModels from '../../generated/models.postgres';
import models from '../../generated/models.sqlite';
import { createRegistryStore, createRegistryTransaction } from '../../src/exports';
import { schema } from '../../src/services/registry/schema.sqlite';

const session: RegistryOpenSession = {
  homeScope: 'a',
  sessionId: 's',
  generation: 1,
  revision: 1,
  workspaceId: 'w',
  parentSessionId: 'p',
  coordinatorSessionId: 'c',
  cwd: '/project',
  groups: ['shared'],
  appliedProfile: { id: 'agent' },
  recovery: { path: 'record' },
  createdAt: 1,
  updatedAt: 2,
};
const shared = { authorityScope: 'a', ownerKind: 'tool', ownerId: 'test', generation: 1, metadata: { key: 'value' } };
const port: RegistryPortLease = {
  ...shared,
  leaseId: 'one',
  port: 12345,
  serviceKey: 'tool',
  state: 'claimed',
  claimTokenHash: 'hash',
  expiresAt: 45000,
  processLeaseId: null,
};
const proc: RegistryProcessLease = {
  ...shared,
  leaseId: 'two',
  pid: 12,
  processStartId: 'start',
  pgid: 12,
  isGroupLeader: true,
  commandSummary: 'test',
  resourceKey: 'tool',
  leaseTokenHash: 'hash',
  state: 'active',
};
const lock: RegistryRuntimeLock = {
  authorityScope: 'a',
  ownerId: 'test',
  lockKey: 'tool',
  fencingToken: 1,
  state: 'starting',
  expiresAt: 5000,
  processLeaseId: null,
  lockTokenHash: 'hash',
};
const opened: Awaited<ReturnType<typeof createTestPoDb>>[] = [];
afterEach(async () => {
  for (const db of opened.splice(0)) await db.close();
});
async function fixture() {
  const db = await createTestPoDb();
  db.admitModels('@agimon-ai/po-registry', models);
  opened.push(db);
  await db.connection.exec(readFileSync(new URL('../../drizzle/sqlite/0001_baseline.sql', import.meta.url), 'utf8'));
  return { db, ...createRegistryStore(db, 'a') };
}
it('round trips session fields and rejects stale summaries, removals and cross-home writes', async () => {
  const { db, sessions } = await fixture();
  expect(await sessions.create(session)).toBe(true);
  expect(await sessions.create(session)).toBe(false);
  expect(await sessions.list()).toEqual([session]);
  const other = createRegistryStore(db, 'b');
  expect(await other.sessions.get('s')).toBeNull();
  expect(await other.sessions.create(session)).toBe(false);
  const changed = { ...session, revision: 2, summary: 'updated', parentSessionId: undefined };
  expect(await sessions.update(changed, session)).toBe(true);
  expect(await sessions.update({ ...changed, revision: 3 }, session)).toBe(false);
  expect(await sessions.remove('s', session)).toBe(false);
  await expect(
    db.connection.transaction(async (tx) => {
      const { sessions } = createRegistryTransaction(tx, 'a');
      expect(await sessions.remove('s', changed)).toBe(true);
      throw new Error('rollback');
    }),
  ).rejects.toThrow('rollback');
  expect(await sessions.get('s')).toEqual(changed);
  expect(await sessions.remove('s', changed)).toBe(true);
  expect(await sessions.update({ ...changed, revision: 3 }, changed)).toBe(false);
});
it('conditions transfer transitions on state and immutable placement', async () => {
  const { db, transfers } = await fixture();
  const record: RegistryTransfer = {
    transferId: 'id',
    sessionId: 's',
    sourceHome: 'a',
    destHome: 'b',
    sourceGeneration: 1,
    state: 'staged',
    manifest: { items: ['s'] },
    createdAt: 1,
    updatedAt: 1,
  };
  expect(await transfers.create(record)).toBe(true);
  expect(await transfers.get('id')).toEqual(record);
  expect(await createRegistryStore(db, 'other').transfers.list()).toEqual([]);
  expect(await transfers.update({ ...record, destHome: 'new' }, 'staged')).toBe(false);
  expect(await transfers.update({ ...record, state: 'dest_committed' }, 'staged')).toBe(true);
  expect(await transfers.update({ ...record, state: 'aborted' }, 'staged')).toBe(false);
  expect((await transfers.list())[0].state).toBe('dest_committed');
});
it('arbitrates exclusive ports, service keys and process resources, fencing stale releases', async () => {
  const { leases } = await fixture();
  const wins = await Promise.all([1, 2].map(() => leases.transaction((tx) => tx.putPort(port, null))));
  expect(wins.filter(Boolean)).toHaveLength(1);
  await leases.transaction(async (tx) => {
    expect(await tx.putPort({ ...port, leaseId: 'new', port: 2 }, null)).toBe(false);
    expect(await tx.putPort({ ...port, leaseId: 'new', serviceKey: 'another' }, null)).toBe(false);
    expect(await tx.getPort({ port: port.port })).toEqual(port);
    expect(await tx.getPort({ leaseId: 'one' })).toEqual(port);
    expect(await tx.putProcess(proc, null)).toBe(true);
    expect(await tx.putProcess({ ...proc, leaseId: 'new' }, null)).toBe(false);
    expect(await tx.getProcess({ leaseId: 'two' })).toEqual(proc);
    expect(await tx.getProcess({ resourceKey: 'tool' })).toEqual(proc);
    expect(await tx.listProcesses()).toEqual([proc]);
    const confirmed = { ...port, state: 'confirmed' as const, expiresAt: null, processLeaseId: 'two' };
    expect(await tx.putPort(confirmed, port)).toBe(true);
    expect(await tx.getPort({ serviceKey: 'tool' })).toEqual(confirmed);
    expect(await tx.deletePort(port)).toBe(false);
    expect(await tx.deletePort(confirmed)).toBe(true);
    const stopping = { ...proc, state: 'stopping' as const };
    expect(await tx.putProcess(stopping, proc)).toBe(true);
    expect(await tx.deleteProcess(proc)).toBe(false);
    expect(await tx.deleteProcess(stopping)).toBe(true);
  });
});
it('retains monotone lock fences across release and reopen', async () => {
  const { db, leases } = await fixture();
  await leases.transaction(async (tx) => {
    expect(await tx.nextFence('tool')).toBe(1);
    expect(await tx.putLock(lock, null)).toBe(true);
    expect(await tx.putLock(lock, null)).toBe(false);
    const confirmed = { ...lock, state: 'confirmed' as const, expiresAt: null, processLeaseId: 'two' };
    expect(await tx.putLock(confirmed, lock)).toBe(true);
    expect(await tx.getLock('tool')).toEqual(confirmed);
    expect(await tx.deleteLock(confirmed)).toBe(true);
  });
  await createRegistryStore(db, 'a').leases.transaction(async (tx) => {
    expect(await tx.nextFence('tool')).toBe(2);
    expect(await tx.putLock({ ...lock, fencingToken: 2 }, null)).toBe(true);
    expect(await tx.deleteLock(lock)).toBe(false);
  });
});
it('uses selective composite indexes for bound SQLite lookups', async () => {
  const { db, sessions, leases } = await fixture();
  await sessions.create(session);
  await leases.transaction((tx) => tx.putPort(port, null));
  const d = sqliteDrizzle(db.connection);
  const { openSessions: s, ports: p } = schema.bind(sanitizePluginDbPrefix('@agimon-ai/po-registry'));
  const queries = [
    ...[s.sessionId, s.parentSessionId, s.coordinatorSessionId, s.workspaceId].map((col) =>
      d
        .select()
        .from(s)
        .where(and(eq(s.homeScope, 'a'), eq(col, 's'))),
    ),
    d
      .select()
      .from(p)
      .where(and(eq(p.authorityScope, 'a'), eq(p.port, 12345))),
  ];
  for (const q of queries) {
    const { sql, params } = q.toSQL();
    const plan = await db.connection.all<{ detail: string }>(
      'EXPLAIN QUERY PLAN ' + sql,
      ...(params as (string | number)[]),
    );
    expect(plan[0].detail).toMatch(/SEARCH .* USING INDEX .* AND /);
  }
});

it('locks PostgreSQL reads in transactions and emits conditional writes with returning', async () => {
  const { db } = await fixture();
  db.admitModels('@agimon-ai/po-registry', pgModels);
  const statements: string[] = [];
  const connection: typeof db.connection = {
    ...db.connection,
    dialect: 'postgres',
    dialectRuntime: postgresDbRuntime,
    async allRows(statement, ...values) {
      statements.push(statement);
      expect(values.length).toBeLessThan(100);
      return [];
    },
    transaction: (fn) => fn(connection),
  };
  const store = createRegistryStore({ ...db, connection }, 'a');
  await store.sessions.get('s');
  await store.leases.transaction(async (tx) => {
    expect(await tx.getPort({ port: port.port })).toBeNull();
    await tx.putPort(port, null);
    await tx.putProcess(proc, proc);
    await tx.deleteLock(lock);
  });
  expect(statements[0]).not.toMatch(/for update/i);
  expect(statements[1]).toMatch(/for update/i);
  expect(statements[2]).toMatch(/on conflict do nothing returning/i);
  expect(statements[3]).toMatch(/where .*generation.* returning/i);
  expect(statements[4]).toMatch(/where .*fencing_token.* returning/i);
});
