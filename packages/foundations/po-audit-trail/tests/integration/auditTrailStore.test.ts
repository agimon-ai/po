import { defineEffectServerPlugin, defineRoot } from '@agimon-ai/po-core/pluginAbi';
import {
  loadServerPackages,
  type PoServerScopeService,
  createPoServerHost,
  PO_AUDIT_STORE_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PoServerScope,
  type AuditStoreMutation,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_DB_SCOPED_PROVIDER } from '@agimon-ai/po-db';
import { migrationRunner, PO_DB_STATUS_CONTRACT } from '@agimon-ai/po-db';
import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { scopedNamespace } from '@agimon-ai/po-db/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect, FiberSet } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import bundles, { models } from '../../generated/migrations';
const [contribution] = bundles;
import { pruneExpiredAuditEntries, purgeAuditSession } from '../../src/services/auditRetention';
import {
  AUDIT_TRAIL_OWNER_PACKAGE,
  bindAuditStore,
  createBatchedAuditStore,
  createAuditStore,
  decodeAuditCursor,
  encodeAuditCursor,
} from '../../src/services/auditStore';

const DAY_MS = 86_400_000;

function makeMutation(overrides: Partial<AuditStoreMutation> = {}): AuditStoreMutation {
  return {
    partition: 'ws:alpha',
    mutationKey: 'mut-1',
    entryId: 'entry-1',
    resource: { kind: 'workspace.file', scope: 'ws-alpha', id: 'src/app.ts' },
    actor: {
      kind: 'assistant',
      sessionId: 'sess-1',
      runId: 'run-1',
      agent: 'po-developer',
      profileRef: 'profile-a',
      trusted: true,
    },
    action: 'update',
    producer: 'po-edit',
    occurredAt: 1_700_000_000_000,
    ...overrides,
  };
}

async function openMigratedDb(target: 'sqlite' | 'pglite') {
  const db = await createTestPoDb(target === 'sqlite' ? ':memory:' : await openPgliteConnection());
  const runner = migrationRunner(db, [
    {
      ownerPackage: AUDIT_TRAIL_OWNER_PACKAGE,
      required: true,
      contributions: [contribution],
      models: models[db.dialect as 'sqlite'],
    },
  ]);
  const reports = await runner.apply();
  return { db, runner, reports };
}

describe.each(['sqlite', 'pglite'] as const)('auditTrailStore on %s', (target) => {
  it('migrates, binds PO_AUDIT_STORE_CONTRACT, reports unavailable and withdraws', async () => {
    const { db, runner, reports } = await openMigratedDb(target);
    const scope = await PoServerScope.open('host');
    const host = createPoServerHost({ scope: 'host', context: { scope: 'host', cwd: '/repo', onNotice: vi.fn() } });
    try {
      expect(reports).toMatchObject([{ committed: true }]);
      expect(await runner.plan()).toMatchObject([{ pending: [] }]);
      await scope.serve({ host, platform: createNodePlatform() });

      let getStore!: ReturnType<typeof bindAuditStore>;
      const root = defineRoot(
        Effect.gen(function* () {
          getStore = bindAuditStore(yield* PO_SERVER_SCOPE_CONTRACT, yield* FiberSet.makeRuntime());
          return {};
        }),
        { id: 'audit-store-test/root', inject: [PO_SERVER_SCOPE_CONTRACT] },
      );
      const dbName = '@agimon-ai/po-db';
      let provider!: PoServerScopeService;
      const dbRoot = defineRoot(
        Effect.gen(function* () {
          provider = yield* PO_SERVER_SCOPE_CONTRACT;
          return {};
        }),
        { id: 'db-test/root', inject: [PO_SERVER_SCOPE_CONTRACT] },
      );
      const sources = [dbName, AUDIT_TRAIL_OWNER_PACKAGE].map((packageName, i) => ({
        packageName,
        module: './fixture' + i + '.mjs',
        url: 'file:///fixture' + i + '.mjs',
        entry: 'index.ts',
        required: true,
        scopes: ['host' as const],
        owners: [{ preset: 'test', layer: 'default' }],
      }));
      const { packages } = await loadServerPackages('host', {
        entries: sources,
        trustedStorageSources: new Map(sources.map((entry) => [entry.packageName, entry])),
        preset: 'test',
        activeLayers: [],
        importer: async (url) => {
          const isDb = String(url).includes('fixture0');
          return {
            default: defineEffectServerPlugin({
              name: isDb ? dbName : AUDIT_TRAIL_OWNER_PACKAGE,
              host: { roots: [isDb ? dbRoot : root], contributions: {} },
            }),
          };
        },
      });
      await scope.install(packages);
      const clearStatus = await provider.provide(PO_DB_STATUS_CONTRACT, { status: 'unavailable', reason: 'no_home' });
      expect(getStore).toThrow('no_home');
      expect(scope.resolve(PO_AUDIT_STORE_CONTRACT)).toBeUndefined();
      await clearStatus();

      const withdraw = await provider.provide(PO_DB_SCOPED_PROVIDER, async (ownerPackage) =>
        scopedNamespace(db.namespace(contribution.prefix, { ownerPackage })),
      );
      await vi.waitFor(() => expect(getStore()).toBeDefined());
      await vi.waitFor(() => expect(scope.resolve(PO_AUDIT_STORE_CONTRACT)).toBeDefined());

      const resolved = scope.resolve(PO_AUDIT_STORE_CONTRACT)!;
      await resolved.append(makeMutation({ entryId: 'e-bind', mutationKey: 'm-bind' }));
      const page = await resolved.history({
        partition: 'ws:alpha',
        resource: { kind: 'workspace.file', scope: 'ws-alpha', id: 'src/app.ts' },
        limit: 10,
      });
      expect(page.entries).toHaveLength(1);
      expect(page.entries[0]?.entryId).toBe('e-bind');
      const sample = makeMutation({ entryId: 'pending-shared', mutationKey: 'pending-shared' });
      const privateFile = { kind: 'artifact.file', scope: 'sess-1', id: 'private.txt' };
      await Promise.all([
        resolved.append(sample),
        resolved.append({ ...sample, entryId: 'pending-private', resource: privateFile }),
      ]);
      const query = { partition: sample.partition, resource: sample.resource, limit: 10 };
      expect((await resolved.recent!(query)).entries.length).toBeGreaterThan(0);
      await db.notifySessionRemoved('sess-1');
      expect((await resolved.recent!(query)).entries.map((row) => row.actor)).toEqual([
        { kind: 'unknown' },
        { kind: 'unknown' },
      ]);
      expect((await resolved.history({ ...query, resource: privateFile })).entries).toEqual([]);
      expect((await resolved.history(query)).entries.map((row) => row.actor)).toEqual([
        { kind: 'unknown' },
        { kind: 'unknown' },
      ]);
      await resolved.append({ ...sample, entryId: 'stale', mutationKey: 'stale' });
      expect(await db.connection.all(`SELECT entry_id FROM ${contribution.prefix}_pending`)).toEqual([]);
      expect((await resolved.recent!(query)).entries.every((row) => row.actor.kind === 'unknown')).toBe(true);

      await withdraw();
      await vi.waitFor(() => expect(getStore).toThrow('withdrawn'));
      await vi.waitFor(() => expect(scope.resolve(PO_AUDIT_STORE_CONTRACT)).toBeUndefined());
    } finally {
      await scope.dispose();
      host.dispose();
      await db.close();
    }
  }, 30_000);

  it('groups concurrent submissions, reads hints locally, and drains before explicit history and shutdown', async () => {
    const { db } = await openMigratedDb(target);
    const ns = scopedNamespace(db.namespace(contribution.prefix, { ownerPackage: AUDIT_TRAIL_OWNER_PACKAGE }));
    const store = createBatchedAuditStore(ns, Effect.runFork);
    const sample = makeMutation({ occurredAt: Date.now() });
    const query = { partition: sample.partition, resource: sample.resource, limit: 50 };
    const transactions = vi.spyOn(db.connection, 'transaction');
    try {
      await Promise.all(
        Array.from({ length: 20 }, (_, i) => store.append({ ...sample, entryId: String(i), mutationKey: String(i) })),
      );
      expect(transactions).not.toHaveBeenCalled();
      expect(await db.connection.all(`SELECT entry_id FROM ${contribution.prefix}_pending`)).toEqual([]);
      const get = vi.spyOn(db.connection, 'get');
      const all = vi.spyOn(db.connection, 'all');
      expect((await store.recent(query)).entries).toHaveLength(10);
      expect(get).not.toHaveBeenCalled();
      expect(all).not.toHaveBeenCalled();
      await Promise.all(Array.from({ length: 10 }, () => store.recent({ ...query, partition: 'missing' })));
      expect((await store.recent({ ...query, partition: 'missing' })).entries).toEqual([]);
      expect(get).not.toHaveBeenCalled();
      expect(all).toHaveBeenCalledOnce();
      expect(transactions).not.toHaveBeenCalled();
      const pages = await Promise.all([store.history(query), store.history(query)]);
      expect(pages.map((p) => p.entries.length)).toEqual([20, 20]);
      expect(transactions).toHaveBeenCalledOnce();
      await store.append(sample);
      await store.close();
      expect((await createAuditStore(ns).history(query)).entries).toHaveLength(21);
      expect((await store.recent(query)).entries).toEqual([]);
      await expect(store.append(sample)).rejects.toThrow('unavailable');
    } finally {
      vi.restoreAllMocks();
      await db.close();
    }
  }, 30000);

  it('commits each full batch in a single transaction and creates no idle flush loop', async () => {
    const { db } = await openMigratedDb(target);
    const ns = scopedNamespace(db.namespace(contribution.prefix, { ownerPackage: AUDIT_TRAIL_OWNER_PACKAGE }));
    const scheduled = vi.fn();
    const writer = createBatchedAuditStore(ns, (effect, options) => {
      if (options) scheduled();
      return Effect.runFork(effect, options);
    });
    const transactions = vi.spyOn(db.connection, 'transaction');
    try {
      const input = makeMutation({ occurredAt: Date.now() });
      await Promise.all(
        Array.from({ length: 100 }, (_, i) => writer.append({ ...input, entryId: String(i), mutationKey: String(i) })),
      );
      await vi.waitFor(async () =>
        expect(await db.connection.all(`SELECT entry_id FROM ${contribution.prefix}_entries`)).toHaveLength(100),
      );
      expect(transactions).toHaveBeenCalledTimes(2);
      // One cache wake, one cancelled deadline and one immediate drain for both full batches.
      expect(scheduled).toHaveBeenCalledTimes(3);
      expect(await db.connection.all(`SELECT entry_id FROM ${contribution.prefix}_pending`)).toHaveLength(0);
      await writer.append(input);
      expect(scheduled).toHaveBeenCalledTimes(4);
      await vi.waitFor(async () =>
        expect(await db.connection.all(`SELECT entry_id FROM ${contribution.prefix}_entries`)).toHaveLength(101),
      );
      expect(scheduled).toHaveBeenCalledTimes(4);
      expect(transactions).toHaveBeenCalledTimes(3);
      await writer.close();
    } finally {
      vi.restoreAllMocks();
      await db.close();
    }
  }, 30000);

  it('keeps new mutations in memory only and recovers legacy staging on bind', async () => {
    const { db } = await openMigratedDb(target);
    const ns = scopedNamespace(db.namespace(contribution.prefix, { ownerPackage: AUDIT_TRAIL_OWNER_PACKAGE }));
    const writer = createBatchedAuditStore(ns, (effect, options) => (options ? undefined : Effect.runFork(effect)));
    const sample = { ...makeMutation({ occurredAt: Date.now() }), contents: 'not for storage' };
    try {
      await writer.append(sample);
      const query = { partition: sample.partition, resource: sample.resource, limit: 5 };
      expect((await writer.recent(query)).entries[0]).not.toHaveProperty('contents');
      expect(await db.connection.all(`SELECT entry_id FROM ${contribution.prefix}_pending`)).toEqual([]);
      expect((await createAuditStore(ns).history(query)).entries).toEqual([]);
      // Simulate a pending row left by an older host. Replaying the in-memory copy must be idempotent.
      await db.connection.run(
        `INSERT INTO ${contribution.prefix}_pending (entry_id,mutation_ref) VALUES (?,?)`,
        sample.entryId,
        JSON.stringify(makeMutation({ occurredAt: sample.occurredAt })),
      );
      const reader = createBatchedAuditStore(ns, Effect.runFork);
      await reader.recover();
      const read = vi.spyOn(db.connection, 'all');
      expect((await reader.recent(query)).entries).toHaveLength(1);
      expect((await reader.recent(query)).entries).toHaveLength(1);
      expect(read).toHaveBeenCalledOnce();
      read.mockRestore();
      await writer.close();
      expect((await reader.history(query)).entries).toHaveLength(1);
      expect(await db.connection.all(`SELECT entry_id FROM ${contribution.prefix}_pending`)).toEqual([]);
      await reader.close();
    } finally {
      await db.close();
    }
  }, 30000);

  it('discards hints rejected by a concurrent purge and loads fences on restart', async () => {
    const { db } = await openMigratedDb(target);
    const ns = scopedNamespace(db.namespace(contribution.prefix, { ownerPackage: AUDIT_TRAIL_OWNER_PACKAGE }));
    const writer = createBatchedAuditStore(ns, () => undefined);
    const sample = makeMutation();
    const query = { partition: sample.partition, resource: sample.resource, limit: 10 };
    try {
      await writer.append(sample);
      await ns.transaction((tx) => purgeAuditSession('sess-1', tx));
      expect((await writer.history(query)).entries).toEqual([]);
      expect((await writer.recent(query)).entries).toEqual([]);
      await writer.close();
      const restarted = createBatchedAuditStore(ns, () => undefined);
      await restarted.recover();
      await restarted.append(sample);
      await restarted.append({
        ...sample,
        actor: { kind: 'assistant', sessionId: 'child', parentSessionId: 'sess-1' },
      });
      expect((await restarted.recent(query)).entries).toEqual([]);
      await restarted.close();
    } finally {
      await db.close();
    }
  }, 30000);
  it('bounds admission and keeps a failed batch available for retry', async () => {
    const { db } = await openMigratedDb(target);
    const ns = scopedNamespace(db.namespace(contribution.prefix, { ownerPackage: AUDIT_TRAIL_OWNER_PACKAGE }));
    const writer = createBatchedAuditStore(ns, () => undefined);
    const transactions = vi.spyOn(db.connection, 'transaction');
    try {
      const input = makeMutation({ occurredAt: Date.now() });
      await Promise.all(
        Array.from({ length: 500 }, (_, i) => writer.append({ ...input, entryId: String(i), mutationKey: String(i) })),
      );
      expect(transactions).not.toHaveBeenCalled();
      transactions.mockRejectedValueOnce(new Error('offline'));
      await expect(writer.append(input)).rejects.toThrow('offline');
      const waiting = Array.from({ length: 50 }, (_, i) =>
        writer.append({ ...input, entryId: 'extra' + i, mutationKey: 'extra' + i }),
      );
      await expect(writer.append(input)).rejects.toThrow('full');
      await Promise.all(waiting);
      expect(transactions).toHaveBeenCalledTimes(2);
      await writer.close();
      expect(await db.connection.all(`SELECT entry_id FROM ${contribution.prefix}_entries`)).toHaveLength(550);
    } finally {
      vi.restoreAllMocks();
      await db.close();
    }
  }, 30000);

  it('uses one indexed query per history page including tied cursor timestamps', async () => {
    const { db } = await openMigratedDb(target);
    const ns = scopedNamespace(db.namespace(contribution.prefix, { ownerPackage: AUDIT_TRAIL_OWNER_PACKAGE }));
    const store = createAuditStore(ns);
    try {
      const sample = makeMutation();
      await store.append(sample);
      await store.append({ ...sample, entryId: 'entry-2', mutationKey: 'mut-2' });
      const query = { partition: sample.partition, resource: sample.resource, limit: 1 };
      const get = vi.spyOn(db.connection, 'get');
      const all = vi.spyOn(db.connection, 'all');
      const first = await store.history(query);
      expect(first.cursor).toBeDefined();
      const next = await store.history({ ...query, cursor: first.cursor! });
      expect([...first.entries, ...next.entries].map((row) => row.entryId)).toEqual(['entry-2', 'entry-1']);
      expect(get).not.toHaveBeenCalled();
      expect(all).toHaveBeenCalledTimes(2);
      if (target === 'sqlite')
        for (const [sql, ...params] of all.mock.calls.slice(0, 2)) {
          const plan = await db.connection.all<{ detail: string }>('EXPLAIN QUERY PLAN ' + sql, ...params);
          const detail = plan.map((row) => row.detail).join('\n');
          expect(detail).toContain(`${contribution.prefix}_entries_resource_time`);
          expect(detail).toContain(`SEARCH ${contribution.prefix}_resources`);
          expect(detail).not.toContain('TEMP B-TREE');
        }
    } finally {
      vi.restoreAllMocks();
      await db.close();
    }
  }, 30000);
  it('deduplicates mutations, normalizes actors/resources, paginates with bound cursors and isolates partitions', async () => {
    const { db } = await openMigratedDb(target);
    try {
      const ns = scopedNamespace(db.namespace(contribution.prefix, { ownerPackage: AUDIT_TRAIL_OWNER_PACKAGE }));
      const store = createAuditStore(ns);
      const resource = { kind: 'workspace.file', scope: 'ws-alpha', id: 'src/index.ts' };

      // Duplicate mutationKey + resource + action is idempotent.
      await store.append(makeMutation({ entryId: 'e-1', mutationKey: 'm-1', resource, occurredAt: 1000 }));
      await store.append(makeMutation({ entryId: 'e-1-dup', mutationKey: 'm-1', resource, occurredAt: 1001 }));
      // Same resource & actor, distinct mutations.
      await store.append(makeMutation({ entryId: 'e-2', mutationKey: 'm-2', resource, occurredAt: 2000 }));
      await store.append(
        makeMutation({
          entryId: 'e-3',
          mutationKey: 'm-3',
          resource,
          previousResource: { kind: 'workspace.file', scope: 'ws-alpha', id: 'src/old.ts' },
          action: 'move',
          actor: { kind: 'human', profileId: 'human-1' },
          occurredAt: 2000,
          revisionRef: 'rev-abc',
          turnRef: 'turn-1',
        }),
      );
      await store.append(
        makeMutation({
          entryId: 'e-4',
          mutationKey: 'm-4',
          resource,
          actor: { kind: 'system', service: 'scheduler' },
          occurredAt: 3000,
        }),
      );
      await store.append(
        makeMutation({
          entryId: 'e-5',
          mutationKey: 'm-5',
          resource,
          actor: { kind: 'unknown' },
          occurredAt: 4000,
        }),
      );
      // Same resource path in a different partition must stay isolated.
      await store.append(
        makeMutation({
          partition: 'ws:beta',
          entryId: 'e-beta',
          mutationKey: 'm-beta',
          resource,
          occurredAt: 5000,
        }),
      );

      const p1 = await store.history({ partition: 'ws:alpha', resource, limit: 2 });
      expect(p1.entries.map((e) => e.entryId)).toEqual(['e-5', 'e-4']);
      expect(p1.entries[0]?.actor).toEqual({ kind: 'unknown' });
      expect(p1.entries[1]?.actor).toEqual({ kind: 'system', service: 'scheduler' });
      expect(p1.cursor).toBeDefined();

      // Cursor bound to partition/resource: probing another partition or resource yields empty.
      expect(await store.history({ partition: 'ws:beta', resource, limit: 10, cursor: p1.cursor })).toEqual({
        entries: [],
      });
      expect(
        await store.history({
          partition: 'ws:alpha',
          resource: { kind: 'workspace.file', scope: 'ws-alpha', id: 'src/other.ts' },
          limit: 10,
          cursor: p1.cursor,
        }),
      ).toEqual({ entries: [] });
      expect(await store.history({ partition: 'ws:alpha', resource, limit: 10, cursor: 'not-valid!' })).toEqual({
        entries: [],
      });

      const p2 = await store.history({ partition: 'ws:alpha', resource, limit: 2, cursor: p1.cursor });
      expect(p2.entries.map((e) => e.entryId)).toEqual(['e-3', 'e-2']);
      expect(p2.entries[0]?.previousResource).toEqual({ kind: 'workspace.file', scope: 'ws-alpha', id: 'src/old.ts' });
      expect(p2.entries[0]?.actor).toEqual({ kind: 'human', profileId: 'human-1' });
      expect(p2.entries[0]?.revisionRef).toBe('rev-abc');
      expect(p2.entries[0]?.turnRef).toBe('turn-1');
      expect(p2.cursor).toBeDefined();

      const p3 = await store.history({ partition: 'ws:alpha', resource, limit: 2, cursor: p2.cursor });
      expect(p3.entries.map((e) => e.entryId)).toEqual(['e-1']);
      expect(p3.cursor).toBeUndefined();

      // Verify normalization: 5 alpha entries share 1 resource row and 1 assistant actor row.
      const resRows = await db.connection.all(
        `SELECT resource_id FROM ${contribution.prefix}_resources WHERE partition = ? AND resource_key = ?`,
        'ws:alpha',
        'src/index.ts',
      );
      expect(resRows).toHaveLength(1);
      const actorRows = await db.connection.all(
        `SELECT actor_id FROM ${contribution.prefix}_actors WHERE partition = ? AND actor_kind = ?`,
        'ws:alpha',
        'assistant',
      );
      expect(actorRows).toHaveLength(1);

      const betaPage = await store.history({ partition: 'ws:beta', resource, limit: 10 });
      expect(betaPage.entries.map((e) => e.entryId)).toEqual(['e-beta']);

      // Unknown resource returns empty page.
      expect(
        await store.history({
          partition: 'ws:alpha',
          resource: { kind: 'workspace.file', scope: 'ws-alpha', id: 'missing.ts' },
          limit: 10,
        }),
      ).toEqual({ entries: [] });
    } finally {
      await db.close();
    }
  }, 30_000);

  it('commits repeated edits directly and rechecks purge fences even for the last actor', async () => {
    const { db } = await openMigratedDb(target);
    try {
      const ns = scopedNamespace(db.namespace(contribution.prefix, { ownerPackage: AUDIT_TRAIL_OWNER_PACKAGE }));
      const writer = createAuditStore(ns);
      const first = makeMutation();
      const second = makeMutation({ entryId: 'second', mutationKey: 'second', occurredAt: first.occurredAt + 1 });
      await writer.append(first);
      await writer.append(second);
      await writer.append(second);
      const reader = createAuditStore(ns);
      const query = { partition: first.partition, resource: first.resource, limit: 10 };
      expect((await reader.history(query)).entries.map((entry) => entry.entryId)).toEqual(['second', first.entryId]);
      await ns.transaction((tx) => purgeAuditSession('sess-1', tx));
      await writer.append(makeMutation({ entryId: 'stale', mutationKey: 'stale' }));
      expect((await reader.history(query)).entries.map((entry) => entry.actor)).toEqual([
        { kind: 'unknown' },
        { kind: 'unknown' },
      ]);
    } finally {
      await db.close();
    }
  }, 30_000);

  it('validates bounded reference fields and rejects absolute file paths', async () => {
    const { db } = await openMigratedDb(target);
    try {
      const ns = scopedNamespace(db.namespace(contribution.prefix, { ownerPackage: AUDIT_TRAIL_OWNER_PACKAGE }));
      const store = createAuditStore(ns);

      await expect(
        store.append(makeMutation({ resource: { kind: 'workspace.file', scope: 'ws', id: '/etc/passwd' } })),
      ).rejects.toThrow('relative path');
      await expect(store.append(makeMutation({ mutationKey: '' }))).rejects.toThrow('non-empty');
      await expect(store.append(makeMutation({ producer: 'x'.repeat(200) }))).rejects.toThrow('maximum length');
      await expect(store.append(makeMutation({ revisionRef: 'bad\0ref' }))).rejects.toThrow('NUL');
      await expect(store.append(makeMutation({ occurredAt: -5 }))).rejects.toThrow('timestamp');
      await expect(store.append(makeMutation({ action: 'invalid' as never }))).rejects.toThrow('invalid');
      await expect(store.append(makeMutation({ actor: { kind: 'bogus' } as never }))).rejects.toThrow('invalid');

      const cursor = encodeAuditCursor(
        'p1',
        { kind: 'calendar.event', scope: 'cal-1', id: 'evt-1' },
        {
          occurredAt: 100,
          entryId: 'e1',
        },
      );
      expect(decodeAuditCursor(cursor, 'p1', { kind: 'calendar.event', scope: 'cal-1', id: 'evt-1' })).toEqual({
        occurredAt: 100,
        entryId: 'e1',
      });
      expect(decodeAuditCursor(cursor, 'p2', { kind: 'calendar.event', scope: 'cal-1', id: 'evt-1' })).toBeUndefined();
    } finally {
      await db.close();
    }
  }, 30_000);

  it('prunes expired entries in bounded batches and removes unreferenced rows', async () => {
    const { db } = await openMigratedDb(target);
    try {
      const ns = scopedNamespace(db.namespace(contribution.prefix, { ownerPackage: AUDIT_TRAIL_OWNER_PACKAGE }));
      const store = createAuditStore(ns);
      const now = 200 * DAY_MS;

      for (let i = 0; i < 5; i++) {
        await store.append(
          makeMutation({
            entryId: `old-${i}`,
            mutationKey: `m-old-${i}`,
            resource: { kind: 'workspace.file', scope: 'ws-alpha', id: `old-${i}.ts` },
            actor: { kind: 'assistant', sessionId: `old-sess-${i}` },
            occurredAt: now - (95 + i) * DAY_MS,
          }),
        );
      }
      await store.append(
        makeMutation({
          entryId: 'fresh-1',
          mutationKey: 'm-fresh-1',
          resource: { kind: 'workspace.file', scope: 'ws-alpha', id: 'fresh.ts' },
          actor: { kind: 'assistant', sessionId: 'fresh-sess' },
          occurredAt: now - 10 * DAY_MS,
        }),
      );

      // First pass limited to 1 batch of 2 rows reports hasMore: true.
      const first = await store.pruneExpired({ now, batchSize: 2, maxBatches: 1 });
      expect(first.deletedEntries).toBe(2);
      expect(first.hasMore).toBe(true);

      // Second pass finishes the remaining 3 expired entries.
      const second = await pruneExpiredAuditEntries(ns, { now, batchSize: 2, maxBatches: 10 });
      expect(second.deletedEntries).toBe(3);
      expect(second.hasMore).toBe(false);

      const remaining = await db.connection.all<{ entry_id: string }>(
        `SELECT entry_id FROM ${contribution.prefix}_entries`,
      );
      expect(remaining).toEqual([{ entry_id: 'fresh-1' }]);
      const resources = await db.connection.all<{ resource_key: string }>(
        `SELECT resource_key FROM ${contribution.prefix}_resources`,
      );
      expect(resources).toEqual([{ resource_key: 'fresh.ts' }]);
      const actors = await db.connection.all<{ session_id: string }>(
        `SELECT session_id FROM ${contribution.prefix}_actors`,
      );
      expect(actors).toEqual([{ session_id: 'fresh-sess' }]);

      await expect(pruneExpiredAuditEntries(ns, { retentionDays: 0 })).rejects.toThrow('retentionDays');
      await expect(pruneExpiredAuditEntries(ns, { batchSize: 0 })).rejects.toThrow('batchSize');
      await expect(pruneExpiredAuditEntries(ns, { maxBatches: 0 })).rejects.toThrow('maxBatches');
    } finally {
      await db.close();
    }
  }, 30_000);

  it('keeps resources known only as a move source and prunes them through both resource indexes', async () => {
    const { db } = await openMigratedDb(target);
    try {
      const ns = scopedNamespace(db.namespace(contribution.prefix, { ownerPackage: AUDIT_TRAIL_OWNER_PACKAGE }));
      const now = 200 * DAY_MS;
      await createAuditStore(ns).append(
        makeMutation({
          action: 'move',
          resource: { kind: 'workspace.file', scope: 'ws-alpha', id: 'new.ts' },
          previousResource: { kind: 'workspace.file', scope: 'ws-alpha', id: 'old.ts' },
          occurredAt: now - DAY_MS,
        }),
      );
      const statements: string[] = [];
      const transaction = db.connection.transaction.bind(db.connection);
      vi.spyOn(db.connection, 'transaction').mockImplementation(((work: (tx: object) => unknown, ...rest: []) =>
        transaction(
          (tx) =>
            work(
              new Proxy(tx, {
                get(source, key) {
                  const value = Reflect.get(source, key, source);
                  if (typeof value !== 'function') return value;
                  return (...args: unknown[]) => {
                    if (typeof args[0] === 'string') statements.push(args[0]);
                    return value.apply(source, args);
                  };
                },
              }),
            ) as Promise<unknown>,
          ...rest,
        )) as typeof db.connection.transaction);

      expect((await pruneExpiredAuditEntries(ns, { now })).deletedResources).toBe(0);

      if (target === 'sqlite') {
        const prune = statements.find((sql) => /^delete from "?\w+_resources"?/i.test(sql));
        expect(prune).toBeDefined();
        const plan = await db.connection.all<{ detail: string }>('EXPLAIN QUERY PLAN ' + prune);
        const searches = plan.map((row) => row.detail).filter((detail) => detail.startsWith('SEARCH e '));
        expect(searches).toEqual([
          expect.stringContaining('(partition=? AND resource_id=?)'),
          expect.stringContaining('(partition=? AND previous_resource_id=?)'),
        ]);
      }
    } finally {
      vi.restoreAllMocks();
      await db.close();
    }
  }, 30_000);

  it('purges private session history, anonymizes shared links, replays safely and rejects stale retries', async () => {
    const { db } = await openMigratedDb(target);
    try {
      const ns = scopedNamespace(db.namespace(contribution.prefix, { ownerPackage: AUDIT_TRAIL_OWNER_PACKAGE }));
      const store = createAuditStore(ns);

      const privateArtifact = { kind: 'artifact.file', scope: 'sess-bye', id: 'notes/draft.md' };
      const sharedFile = { kind: 'workspace.file', scope: 'ws-alpha', id: 'shared.ts' };
      const otherFile = { kind: 'workspace.file', scope: 'ws-alpha', id: 'other.ts' };

      // 1. Private session artifact entry (must be deleted on purge).
      await store.append(
        makeMutation({
          entryId: 'e-priv',
          mutationKey: 'm-priv',
          resource: privateArtifact,
          actor: { kind: 'assistant', sessionId: 'sess-bye', runId: 'run-bye', profileRef: 'prof-bye', trusted: true },
          occurredAt: 1000,
        }),
      );
      // 2. Shared file edit by sess-bye referencing private artifact as previousResource (lineage unlinked, actor anonymized).
      await store.append(
        makeMutation({
          entryId: 'e-shared-bye',
          mutationKey: 'm-shared-bye',
          resource: sharedFile,
          previousResource: privateArtifact,
          actor: {
            kind: 'assistant',
            sessionId: 'child-of-bye',
            parentSessionId: 'sess-bye',
            runId: 'run-child',
            profileRef: 'prof-child',
            trusted: false,
          },
          turnRef: 'turn-secret',
          action: 'move',
          occurredAt: 2000,
        }),
      );
      // 3. Unrelated session edit on otherFile (must stay untouched).
      await store.append(
        makeMutation({
          entryId: 'e-keep',
          mutationKey: 'm-keep',
          resource: otherFile,
          actor: { kind: 'assistant', sessionId: 'sess-keep', profileRef: 'prof-keep', trusted: true },
          turnRef: 'turn-keep',
          occurredAt: 3000,
        }),
      );

      const privateEvent = { kind: 'calendar.event', scope: 'session:work:sess-bye', id: 'event-1' };
      const event = makeMutation({ entryId: 'event-private', resource: privateEvent, actor: { kind: 'unknown' } });
      await store.append(event);
      const events = () => store.history({ partition: event.partition, resource: privateEvent, limit: 10 });
      expect((await events()).entries).toHaveLength(1);
      // Register purge hook via namespace and trigger permanent removal.
      const unhook = await ns.onSessionRemoved(async (sessionId, tx) => {
        await purgeAuditSession(sessionId, tx, 9999);
      });
      try {
        await db.notifySessionRemoved('sess-bye');
        // Replay is idempotent.
        await ns.transaction((tx) => purgeAuditSession('sess-bye', tx, 9999));
      } finally {
        unhook();
      }

      await store.append(event);
      expect((await events()).entries).toHaveLength(0);
      // Private artifact history is gone.
      expect(await store.history({ partition: 'ws:alpha', resource: privateArtifact, limit: 10 })).toEqual({
        entries: [],
      });

      // Shared file entry remains, but actor is unknown, turnRef cleared, and previousResource unlinked.
      const sharedPage = await store.history({ partition: 'ws:alpha', resource: sharedFile, limit: 10 });
      expect(sharedPage.entries).toHaveLength(1);
      expect(sharedPage.entries[0]?.entryId).toBe('e-shared-bye');
      expect(sharedPage.entries[0]?.actor).toEqual({ kind: 'unknown' });
      expect(sharedPage.entries[0]?.turnRef).toBeUndefined();
      expect(sharedPage.entries[0]?.previousResource).toBeUndefined();

      // Unrelated session history is untouched.
      const keepPage = await store.history({ partition: 'ws:alpha', resource: otherFile, limit: 10 });
      expect(keepPage.entries[0]?.actor).toEqual({
        kind: 'assistant',
        sessionId: 'sess-keep',
        profileRef: 'prof-keep',
        trusted: true,
      });
      expect(keepPage.entries[0]?.turnRef).toBe('turn-keep');

      // Actor row hash was scrubbed.
      const anonymizedRows = await db.connection.all<{ actor_hash: string; anonymized: number }>(
        `SELECT actor_hash, anonymized FROM ${contribution.prefix}_actors WHERE anonymized = 1`,
      );
      expect(anonymizedRows).toHaveLength(1);
      expect(anonymizedRows[0]?.actor_hash).toMatch(/^purged:/u);

      // Stale retries after purge must NOT resurrect private data or purged actor identity.
      await store.append(
        makeMutation({
          entryId: 'e-stale-actor',
          mutationKey: 'm-stale-actor',
          resource: sharedFile,
          actor: { kind: 'assistant', sessionId: 'sess-bye' },
          occurredAt: 4000,
        }),
      );
      await store.append(
        makeMutation({
          entryId: 'e-stale-parent',
          mutationKey: 'm-stale-parent',
          resource: sharedFile,
          actor: { kind: 'assistant', sessionId: 'child-new', parentSessionId: 'sess-bye' },
          occurredAt: 4001,
        }),
      );
      await store.append(
        makeMutation({
          entryId: 'e-stale-art',
          mutationKey: 'm-stale-art',
          resource: privateArtifact,
          actor: { kind: 'assistant', sessionId: 'sess-keep' },
          occurredAt: 4002,
        }),
      );
      // Shared file retry by live session with purged previousResource strips only the purged lineage.
      await store.append(
        makeMutation({
          entryId: 'e-live-strip-prev',
          mutationKey: 'm-live-strip-prev',
          resource: sharedFile,
          previousResource: privateArtifact,
          actor: { kind: 'assistant', sessionId: 'sess-keep' },
          action: 'copy',
          occurredAt: 4003,
        }),
      );

      expect(await store.history({ partition: 'ws:alpha', resource: privateArtifact, limit: 10 })).toEqual({
        entries: [],
      });
      const afterRetry = await store.history({ partition: 'ws:alpha', resource: sharedFile, limit: 10 });
      expect(afterRetry.entries.map((e) => e.entryId)).toEqual(['e-live-strip-prev', 'e-shared-bye']);
      expect(afterRetry.entries[0]?.previousResource).toBeUndefined();
      expect(afterRetry.entries[0]?.actor).toEqual({ kind: 'assistant', sessionId: 'sess-keep' });
    } finally {
      await db.close();
    }
  }, 30_000);
});
