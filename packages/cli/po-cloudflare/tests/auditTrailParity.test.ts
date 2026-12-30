import { DatabaseSync } from 'node:sqlite';

import type { AuditStoreMutation, AuditStoreQuery } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it, vi } from 'vitest';

import {
  AUDIT_TRAIL_TABLES,
  createSessionAuditStore,
  openAuditAuthority,
  scheduleAuditRetention,
  type AuditAuthorityHost,
  type AuditAuthorityRpc,
  type AuditCaller,
} from '../src/composition/cloudAuditTrail';
import { CLOUD_PARITY_LEDGER } from '../src/composition/parityPolicy';

/** Minimal DurableObjectStorage SQLite shim backed by node:sqlite for cold-restart tests. */
function createSqliteStorage(db = new DatabaseSync(':memory:')) {
  const exec = <T extends Record<string, unknown> = Record<string, unknown>>(query: string, ...bindings: unknown[]) => {
    const stmt = db.prepare(query);
    const trimmed = query.trimStart().toUpperCase();
    const isRead = trimmed.startsWith('SELECT') || trimmed.startsWith('PRAGMA');
    if (isRead) {
      const rows = stmt.all(...(bindings as never[])) as T[];
      return { toArray: () => rows };
    }
    stmt.run(...(bindings as never[]));
    return { toArray: () => [] as T[] };
  };

  return {
    db,
    storage: {
      sql: { exec },
      sync: async () => {},
      transactionSync(callback: () => void) {
        db.exec('BEGIN');
        try {
          callback();
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
    } as unknown as AuditAuthorityHost['storage'],
  };
}

function makeHost(
  overrides: Partial<AuditAuthorityHost> & {
    storage: AuditAuthorityHost['storage'];
    workspaces?: Map<string, { id: string; name: string }>;
    sessions?: Map<string, { sessionId: string; workspaceId: string; name: string }>;
  },
): AuditAuthorityHost {
  const workspaces =
    overrides.workspaces ??
    new Map([
      ['ws-1', { id: 'ws-1', name: 'app' }],
      ['ws-2', { id: 'ws-2', name: 'app' }],
    ]);
  const sessions =
    overrides.sessions ??
    new Map([
      ['sess-a', { sessionId: 'sess-a', workspaceId: 'ws-1', name: 'Session A' }],
      ['sess-b', { sessionId: 'sess-b', workspaceId: 'ws-1', name: 'Session B' }],
      ['sess-c', { sessionId: 'sess-c', workspaceId: 'ws-2', name: 'Session C' }],
    ]);

  return {
    storage: overrides.storage,
    authorityId: overrides.authorityId ?? 'owner',
    ...(overrides.expectedOrg !== undefined ? { expectedOrg: overrides.expectedOrg } : {}),
    ...(overrides.orgIncarnation ? { orgIncarnation: overrides.orgIncarnation } : {}),
    ...(overrides.isPurged ? { isPurged: overrides.isPurged } : {}),
    ...(overrides.verifyMembership ? { verifyMembership: overrides.verifyMembership } : {}),
    ...(overrides.now ? { now: overrides.now } : {}),
    ...(overrides.retentionMs !== undefined ? { retentionMs: overrides.retentionMs } : {}),
    resolveWorkspace: async (id) => workspaces.get(id),
    resolveSession: async (id) => sessions.get(id),
  };
}

function makeMutation(overrides: Partial<AuditStoreMutation> = {}): AuditStoreMutation {
  return {
    partition: overrides.partition ?? 'workspace:ws-1',
    mutationKey: overrides.mutationKey ?? 'mut-1',
    entryId: overrides.entryId ?? 'entry-1',
    resource: overrides.resource ?? { kind: 'workspace.file', scope: 'ws-1', id: 'src/index.ts' },
    ...(overrides.previousResource ? { previousResource: overrides.previousResource } : {}),
    actor: overrides.actor ?? {
      kind: 'assistant',
      sessionId: 'sess-a',
      profileRef: 'prof-1',
      trusted: true,
    },
    action: overrides.action ?? 'update',
    producer: overrides.producer ?? 'po-file-edit',
    occurredAt: overrides.occurredAt ?? 1_700_000_000_000,
    ...(overrides.revisionRef ? { revisionRef: overrides.revisionRef } : {}),
    ...(overrides.turnRef ? { turnRef: overrides.turnRef } : {}),
  };
}

describe('cloudAuditTrail parity and authority isolation', () => {
  it('registers @agimon-ai/po-audit-trail in CLOUD_PARITY_LEDGER with cloud-prefixed DO tables', () => {
    const entry = CLOUD_PARITY_LEDGER.find((item) => item.packageName === '@agimon-ai/po-audit-trail');
    expect(entry).toMatchObject({
      target: 'server',
      profile: 'cloud',
      scopes: ['session'],
      acceptance: 'auditTrailParity.test.ts',
    });
    for (const table of AUDIT_TRAIL_TABLES) {
      expect(table.startsWith('cloud_audit_trail_')).toBe(true);
    }
  });

  it('batches concurrent writes at 50 and drains the tail before history', async () => {
    const { storage, db } = createSqliteStorage();
    const transactions = vi.spyOn(storage, 'transactionSync');
    const scheduleRetention = vi.fn(async () => {});
    const auth = openAuditAuthority({ ...makeHost({ storage }), scheduleRetention });
    const caller = { workspaceId: 'ws-1', sessionId: 'sess-a' };
    const writes = Array.from({ length: 51 }, (_, i) =>
      auth.append(caller, makeMutation({ entryId: String(i), mutationKey: String(i) })),
    );
    writes.push(auth.append(caller, makeMutation({ entryId: '0', mutationKey: '0' })));
    const page = await auth.history(caller, { ...makeMutation(), limit: 10 });
    await Promise.all(writes);
    expect(page.entries).toHaveLength(10);
    expect(db.prepare('SELECT COUNT(*) AS n FROM cloud_audit_trail_entries').get()?.n).toBe(51);
    expect(transactions).toHaveBeenCalledTimes(2);
    expect(scheduleRetention).toHaveBeenCalledTimes(2);
  });

  it('flushes serial durable appends on the next turn without a 100 ms wait', async () => {
    vi.useFakeTimers();
    try {
      const { storage } = createSqliteStorage();
      const auth = openAuditAuthority(makeHost({ storage }));
      const caller = { workspaceId: 'ws-1', sessionId: 'sess-a' };
      for (const id of ['a', 'b']) {
        const saved = vi.fn();
        const write = auth.append(caller, makeMutation({ entryId: id, mutationKey: id })).then(saved);
        await vi.advanceTimersByTimeAsync(1);
        expect(saved).toHaveBeenCalledOnce();
        await write;
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('rolls back a failed batch and waits for durable sync on retry', async () => {
    const { storage, db } = createSqliteStorage();
    const auth = openAuditAuthority(makeHost({ storage }));
    const caller = { workspaceId: 'ws-1', sessionId: 'sess-a' };
    db.exec(
      "CREATE TRIGGER fail BEFORE INSERT ON cloud_audit_trail_entries WHEN NEW.entry_id='bad' BEGIN SELECT RAISE(ABORT,'failed'); END",
    );
    const results = await Promise.allSettled([
      auth.append(caller, makeMutation()),
      auth.append(caller, makeMutation({ entryId: 'bad' })),
    ]);
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
    expect((await auth.history(caller, { ...makeMutation(), limit: 10 })).entries).toEqual([]);
    const sync = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    storage.sync = () => {
      started.resolve();
      return sync.promise;
    };
    const saved = vi.fn();
    const retry = auth.append(caller, makeMutation()).then(saved);
    await started.promise;
    expect(saved).not.toHaveBeenCalled();
    sync.resolve();
    await retry;
    expect(saved).toHaveBeenCalledOnce();
  });

  it('checks membership and purge at delivery without dropping unrelated writes', async () => {
    const { storage } = createSqliteStorage();
    let revoked = false;
    const auth = openAuditAuthority(
      makeHost({ storage, verifyMembership: async (caller) => caller.sessionId !== 'sess-a' || !revoked }),
    );
    const caller = { workspaceId: 'ws-1', sessionId: 'sess-b' };
    const denied = auth.append({ ...caller, sessionId: 'sess-a' }, makeMutation());
    const stale = auth.append(caller, makeMutation());
    const allowed = auth.append(caller, makeMutation({ actor: { kind: 'unknown' } }));
    revoked = true;
    auth.purgeDirectorySession('ws-1', 'sess-a');
    await Promise.all([expect(denied).rejects.toThrow(/revoked/), expect(stale).rejects.toThrow(/purged/), allowed]);
    expect((await auth.history(caller, { ...makeMutation(), limit: 10 })).entries).toHaveLength(1);
  });

  it('persists across two sessions and a cold restart (reopened authority)', async () => {
    const { db, storage } = createSqliteStorage();
    const callerA: AuditCaller = { workspaceId: 'ws-1', sessionId: 'sess-a' };
    const callerB: AuditCaller = { workspaceId: 'ws-1', sessionId: 'sess-b' };

    const auth1 = openAuditAuthority(makeHost({ storage }));
    const rpc1: AuditAuthorityRpc = {
      auditAppend: (c, m) => auth1.append(c, m),
      auditHistory: (c, q) => auth1.history(c, q),
      auditPurgeSession: (c, s) => auth1.purgeSession(c, s),
    };
    const storeA = createSessionAuditStore(rpc1, callerA);
    await storeA.append(makeMutation({ entryId: 'e-1', mutationKey: 'm-1', occurredAt: 1_700_000_000_100 }));

    const calendar = { kind: 'calendar.event', scope: 'workspace:ws-1', id: 'event-1' };
    const partition = 'calendar.event:' + calendar.scope;
    await storeA.append(
      makeMutation({
        entryId: 'e-calendar',
        mutationKey: 'm-calendar',
        resource: calendar,
        partition,
        producer: 'po-calendar',
      }),
    );
    // Simulate DO eviction and cold restart with a brand new authority instance on the same SQLite DB.
    const { storage: storageAfterRestart } = createSqliteStorage(db);
    const auth2 = openAuditAuthority(makeHost({ storage: storageAfterRestart }));
    const rpc2: AuditAuthorityRpc = {
      auditAppend: (c, m) => auth2.append(c, m),
      auditHistory: (c, q) => auth2.history(c, q),
      auditPurgeSession: (c, s) => auth2.purgeSession(c, s),
    };
    const storeB = createSessionAuditStore(rpc2, callerB);
    expect((await storeB.history({ partition, resource: calendar, limit: 1 })).entries).toMatchObject([
      { entryId: 'e-calendar', actor: { sessionId: 'sess-a' } },
    ]);
    const page = await storeB.history({
      partition: 'workspace:ws-1',
      resource: { kind: 'workspace.file', scope: 'ws-1', id: 'src/index.ts' },
      limit: 10,
    });

    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]).toMatchObject({
      entryId: 'e-1',
      action: 'update',
      producer: 'po-file-edit',
      actor: { kind: 'assistant', sessionId: 'sess-a', profileRef: 'prof-1', trusted: true },
    });
  });

  it('deduplicates retried mutations with the same mutationKey, resource, and action', async () => {
    const { storage } = createSqliteStorage();
    const auth = openAuditAuthority(makeHost({ storage }));
    const caller: AuditCaller = { workspaceId: 'ws-1', sessionId: 'sess-a' };

    await auth.append(caller, makeMutation({ entryId: 'e-1', mutationKey: 'dup-key' }));
    await auth.append(caller, makeMutation({ entryId: 'e-2', mutationKey: 'dup-key' }));

    const page = await auth.history(caller, {
      partition: 'workspace:ws-1',
      resource: { kind: 'workspace.file', scope: 'ws-1', id: 'src/index.ts' },
      limit: 10,
    });
    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]?.entryId).toBe('e-1');
  });

  it('supports Unicode-safe cursor pagination and rejects cursor replay across resources', async () => {
    const { storage, db } = createSqliteStorage();
    const auth = openAuditAuthority(makeHost({ storage }));
    const caller: AuditCaller = { workspaceId: 'ws-1', sessionId: 'sess-a' };
    const unicodeResource = {
      kind: 'workspace.file',
      scope: 'ws-1',
      id: 'tài-liệu/日本語/note-📝.md',
    };

    for (let i = 1; i <= 3; i++) {
      await auth.append(
        caller,
        makeMutation({
          entryId: `e-${i}`,
          mutationKey: `m-${i}`,
          resource: unicodeResource,
          occurredAt: 1_700_000_000_000 + (i === 3 ? 1000 : 0),
        }),
      );
    }

    const exec = vi.spyOn(storage.sql, 'exec');
    const page1 = await auth.history(caller, {
      partition: 'ignored-by-workspace-derivation',
      resource: unicodeResource,
      limit: 2,
    });
    expect(exec).toHaveBeenCalledTimes(1);
    expect(page1.entries.map((e) => e.entryId)).toEqual(['e-3', 'e-2']);
    expect(page1.cursor).toBeDefined();

    const page2 = await auth.history(caller, {
      partition: 'workspace:ws-1',
      resource: unicodeResource,
      limit: 2,
      cursor: page1.cursor,
    });
    expect(page2.entries.map((e) => e.entryId)).toEqual(['e-1']);
    expect(page2.cursor).toBeUndefined();

    expect(exec).toHaveBeenCalledTimes(2);
    for (const [query, ...bindings] of exec.mock.calls) {
      const plan = db.prepare('EXPLAIN QUERY PLAN ' + query).all(...(bindings as never[]));
      const details = plan.map((row) => row.detail).join(' ');
      expect(details).toContain('SEARCH e USING INDEX idx_cloud_audit_entries_resource');
      expect(details).toContain('SEARCH cloud_audit_trail_resources USING INDEX');
      expect(details).not.toContain('TEMP B-TREE');
    }

    // Cursor cannot be replayed against a different resource.
    await expect(
      auth.history(caller, {
        partition: 'workspace:ws-1',
        resource: { kind: 'workspace.file', scope: 'ws-1', id: 'other.md' },
        limit: 2,
        cursor: page1.cursor,
      }),
    ).rejects.toThrow(/cursor/i);
  });

  it('isolates same-named workspaces strictly by workspaceId', async () => {
    const { storage } = createSqliteStorage();
    const auth = openAuditAuthority(makeHost({ storage }));
    const callerWs1: AuditCaller = { workspaceId: 'ws-1', sessionId: 'sess-a' };
    const callerWs2: AuditCaller = { workspaceId: 'ws-2', sessionId: 'sess-c' };

    await auth.append(
      callerWs1,
      makeMutation({
        entryId: 'e-ws1',
        mutationKey: 'm-ws1',
        partition: 'workspace:ws-1',
        resource: { kind: 'workspace.file', scope: 'ws-1', id: 'README.md' },
      }),
    );

    // Cross-workspace read is rejected when resource.scope !== caller.workspaceId.
    await expect(
      auth.history(callerWs2, {
        partition: 'workspace:ws-1',
        resource: { kind: 'workspace.file', scope: 'ws-1', id: 'README.md' },
        limit: 10,
      }),
    ).rejects.toThrow(/workspace scope mismatch/i);

    // Same path in ws-2 has its own empty history.
    const ws2Page = await auth.history(callerWs2, {
      partition: 'workspace:ws-2',
      resource: { kind: 'workspace.file', scope: 'ws-2', id: 'README.md' },
      limit: 10,
    });
    expect(ws2Page.entries).toHaveLength(0);
  });

  it('denies cross-organization callers and unexpected org claims on owner authority', async () => {
    const { storage: ownerStorage } = createSqliteStorage();
    const ownerAuth = openAuditAuthority(makeHost({ storage: ownerStorage, authorityId: 'owner' }));
    await expect(
      ownerAuth.history(
        { org: 'org-evil', workspaceId: 'ws-1', sessionId: 'sess-a' },
        {
          partition: 'workspace:ws-1',
          resource: { kind: 'workspace.file', scope: 'ws-1', id: 'a.ts' },
          limit: 10,
        },
      ),
    ).rejects.toThrow(/unexpected org/i);

    const { storage: orgStorage } = createSqliteStorage();
    const orgAuth = openAuditAuthority(
      makeHost({ storage: orgStorage, authorityId: 'org:org-a', expectedOrg: 'org-a' }),
    );
    await expect(
      orgAuth.history(
        { org: 'org-b', workspaceId: 'ws-1', sessionId: 'sess-a' },
        {
          partition: 'workspace:ws-1',
          resource: { kind: 'workspace.file', scope: 'ws-1', id: 'a.ts' },
          limit: 10,
        },
      ),
    ).rejects.toThrow(/wrong audit tenant/i);
  });

  it('denies revoked members immediately on append and history', async () => {
    let memberActive = true;
    const { storage } = createSqliteStorage();
    const auth = openAuditAuthority(
      makeHost({
        storage,
        authorityId: 'org:org-a',
        expectedOrg: 'org-a',
        verifyMembership: async () => memberActive,
      }),
    );
    const caller: AuditCaller = { org: 'org-a', workspaceId: 'ws-1', sessionId: 'sess-a' };
    await auth.append(caller, makeMutation());

    memberActive = false;
    await expect(
      auth.history(caller, {
        partition: 'workspace:ws-1',
        resource: { kind: 'workspace.file', scope: 'ws-1', id: 'src/index.ts' },
        limit: 10,
      }),
    ).rejects.toThrow(/revoked/i);
    await expect(auth.append(caller, makeMutation({ entryId: 'e-2', mutationKey: 'm-2' }))).rejects.toThrow(/revoked/i);
  });

  it('rejects both missing and stale orgIncarnation claims', async () => {
    const { storage } = createSqliteStorage();
    const auth = openAuditAuthority(
      makeHost({
        storage,
        authorityId: 'org:org-a',
        expectedOrg: 'org-a',
        orgIncarnation: () => 2,
      }),
    );
    const query: AuditStoreQuery = {
      partition: 'workspace:ws-1',
      resource: { kind: 'workspace.file', scope: 'ws-1', id: 'a.ts' },
      limit: 10,
    };

    // Missing incarnation rejected.
    await expect(auth.history({ org: 'org-a', workspaceId: 'ws-1', sessionId: 'sess-a' }, query)).rejects.toThrow(
      /incarnation/i,
    );
    // Stale incarnation rejected.
    await expect(
      auth.history({ org: 'org-a', workspaceId: 'ws-1', sessionId: 'sess-a', orgIncarnation: 1 }, query),
    ).rejects.toThrow(/incarnation/i);
    // Current incarnation allowed.
    const page = await auth.history(
      { org: 'org-a', workspaceId: 'ws-1', sessionId: 'sess-a', orgIncarnation: 2 },
      query,
    );
    expect(page.entries).toEqual([]);
  });

  it.each(['session:ws-1:sess-a', 'host:edge:session:ws-1:sess-a'])(
    'purges private Calendar scope %s even after membership revocation',
    async (scope) => {
      const { storage } = createSqliteStorage();
      let active = true;
      const auth = openAuditAuthority(
        makeHost({ storage, verifyMembership: async (c) => active || c.sessionId === 'sess-b' }),
      );
      const caller = { workspaceId: 'ws-1', sessionId: 'sess-a' };
      const other = { ...caller, sessionId: 'sess-b' };
      const mutation = makeMutation({
        resource: { kind: 'calendar.event', scope, id: 'event' },
        partition: 'calendar.event:' + scope,
        actor: { kind: 'system', service: 'calendar' },
      });
      await auth.append(caller, mutation);
      active = false;
      auth.purgeDirectorySession(caller.workspaceId, caller.sessionId);
      expect(
        (await auth.history(other, { partition: mutation.partition, resource: mutation.resource, limit: 10 })).entries,
      ).toEqual([]);
      await expect(auth.append(other, mutation)).rejects.toThrow(/purged/i);
    },
  );

  it('schedules and drains expired child history on the audit alarm after eviction', async () => {
    const { storage } = createSqliteStorage();
    let value: unknown;
    Object.assign(storage, {
      transaction: async (run: (tx: unknown) => Promise<unknown>) =>
        run({
          get: async () => value,
          put: async (_key: string, next: unknown) => {
            value = next;
          },
          setAlarm: async () => {},
          deleteAlarm: async () => {},
        }),
    });
    const caller = { workspaceId: 'ws-1', sessionId: 'sess-a' };
    const mutation = makeMutation({
      actor: { kind: 'assistant', sessionId: 'child', parentSessionId: 'sess-a', runId: 'child' },
      occurredAt: 1,
    });
    await openAuditAuthority(makeHost({ storage })).append(caller, mutation);
    await scheduleAuditRetention(storage);
    const auth = openAuditAuthority(makeHost({ storage }));
    const query = { partition: mutation.partition, resource: mutation.resource, limit: 10 };
    expect((await auth.history(caller, query)).entries[0]?.actor).toMatchObject(mutation.actor);
    expect(value).toMatchObject({ slots: { 'audit-retention': { gen: 1 } } });
    await scheduleAuditRetention(storage, 1);
    expect((await auth.history(caller, query)).entries).toEqual([]);
    expect(value).toEqual({ generation: 1, slots: {} });
  });

  it('clears actor_hash on purge, anonymizes shared rows, deletes private artifacts, and blocks stale retries', async () => {
    const { db, storage } = createSqliteStorage();
    const auth = openAuditAuthority(makeHost({ storage }));
    const callerA: AuditCaller = { workspaceId: 'ws-1', sessionId: 'sess-a' };
    const callerB: AuditCaller = { workspaceId: 'ws-1', sessionId: 'sess-b' };

    // Shared resource edited by sess-a (with turnRef) moved from private artifact of sess-a.
    await auth.append(
      callerA,
      makeMutation({
        entryId: 'e-shared',
        mutationKey: 'm-shared',
        resource: { kind: 'workspace.file', scope: 'ws-1', id: 'shared.md' },
        previousResource: { kind: 'artifact.file', scope: 'sess-a', id: 'draft.md' },
        turnRef: 'turn-secret-123',
        actor: {
          kind: 'assistant',
          sessionId: 'sess-a',
          parentSessionId: 'parent-secret-999',
          runId: 'run-secret-456',
          profileRef: 'prof-secret-789',
          trusted: true,
        },
      }),
    );

    // Private artifact belonging to sess-a.
    await auth.append(
      callerA,
      makeMutation({
        entryId: 'e-priv',
        mutationKey: 'm-priv',
        partition: 'artifact.file:sess-a',
        resource: { kind: 'artifact.file', scope: 'sess-a', id: 'draft.md' },
      }),
    );

    // Purge is idempotent when called twice.
    await auth.purgeSession(callerA, 'sess-a');
    await auth.purgeSession(callerA, 'sess-a');

    // Private artifact history is deleted.
    const privPage = await auth.history(callerB, {
      partition: 'artifact.file:sess-a',
      resource: { kind: 'artifact.file', scope: 'sess-a', id: 'draft.md' },
      limit: 10,
    });
    expect(privPage.entries).toHaveLength(0);

    // Shared resource entry remains, anonymized with no previousResource or turnRef.
    const sharedPage = await auth.history(callerB, {
      partition: 'workspace:ws-1',
      resource: { kind: 'workspace.file', scope: 'ws-1', id: 'shared.md' },
      limit: 10,
    });
    expect(sharedPage.entries).toHaveLength(1);
    expect(sharedPage.entries[0]?.actor).toEqual({ kind: 'unknown' });
    expect(sharedPage.entries[0]?.previousResource).toBeUndefined();
    expect(sharedPage.entries[0]?.turnRef).toBeUndefined();

    // actor_hash itself must NOT contain any raw session/parent/run/profile IDs.
    const actorRows = db.prepare('SELECT actor_hash, anonymized FROM cloud_audit_trail_actors').all() as Array<{
      actor_hash: string;
      anonymized: number;
    }>;
    expect(actorRows.length).toBeGreaterThan(0);
    for (const row of actorRows) {
      expect(row.anonymized).toBe(1);
      expect(row.actor_hash).toMatch(/^purged:/);
      expect(row.actor_hash).not.toContain('sess-a');
      expect(row.actor_hash).not.toContain('parent-secret-999');
      expect(row.actor_hash).not.toContain('run-secret-456');
      expect(row.actor_hash).not.toContain('prof-secret-789');
    }

    // Stale retry referencing purged session is rejected.
    await expect(
      auth.append(
        callerB,
        makeMutation({
          entryId: 'e-retry-actor',
          mutationKey: 'm-retry-actor',
          actor: { kind: 'assistant', sessionId: 'sess-a' },
        }),
      ),
    ).rejects.toThrow(/purged/i);

    // Stale retry referencing purged parentSessionId is rejected.
    await expect(
      auth.append(
        callerB,
        makeMutation({
          entryId: 'e-retry-parent',
          mutationKey: 'm-retry-parent',
          actor: { kind: 'assistant', sessionId: 'sess-b', parentSessionId: 'sess-a' },
        }),
      ),
    ).rejects.toThrow(/parent session has been permanently purged/i);

    // Stale retry referencing purged previousResource artifact is rejected.
    await expect(
      auth.append(
        callerB,
        makeMutation({
          entryId: 'e-retry-prev',
          mutationKey: 'm-retry-prev',
          previousResource: { kind: 'artifact.file', scope: 'sess-a', id: 'old.md' },
          actor: { kind: 'assistant', sessionId: 'sess-b' },
        }),
      ),
    ).rejects.toThrow(/previous session artifact has been permanently purged/i);
  });

  it('prunes expired entries in bounded batches and supports Calendar event persistence', async () => {
    const nowMs = 1_710_000_000_000;
    const { storage } = createSqliteStorage();
    const auth = openAuditAuthority(makeHost({ storage, now: () => nowMs }));
    const callerA: AuditCaller = { workspaceId: 'ws-1', sessionId: 'sess-a' };
    const callerB: AuditCaller = { workspaceId: 'ws-1', sessionId: 'sess-b' };

    const ninetyOneDaysAgo = nowMs - 91 * 24 * 60 * 60 * 1000;
    await auth.append(
      callerA,
      makeMutation({
        entryId: 'e-old',
        mutationKey: 'm-old',
        partition: 'calendar.event:owner',
        resource: { kind: 'calendar.event', scope: 'owner', id: 'evt-old' },
        occurredAt: ninetyOneDaysAgo,
      }),
    );
    await auth.append(
      callerA,
      makeMutation({
        entryId: 'e-new',
        mutationKey: 'm-new',
        partition: 'calendar.event:owner',
        resource: { kind: 'calendar.event', scope: 'owner', id: 'evt-new' },
        occurredAt: nowMs - 1000,
      }),
    );

    expect(auth.pruneExpired(10)).toBe(1);
    const oldPage = await auth.history(callerB, {
      partition: 'calendar.event:owner',
      resource: { kind: 'calendar.event', scope: 'owner', id: 'evt-old' },
      limit: 10,
    });
    expect(oldPage.entries).toHaveLength(0);

    const newPage = await auth.history(callerB, {
      partition: 'calendar.event:owner',
      resource: { kind: 'calendar.event', scope: 'owner', id: 'evt-new' },
      limit: 10,
    });
    expect(newPage.entries).toHaveLength(1);
    expect(newPage.entries[0]?.entryId).toBe('e-new');
  });

  it('rejects malformed references and enforces purgeAll tombstone fencing', async () => {
    let purged = false;
    const { storage } = createSqliteStorage();
    const auth = openAuditAuthority(makeHost({ storage, isPurged: () => purged }));
    const caller: AuditCaller = { workspaceId: 'ws-1', sessionId: 'sess-a' };

    await expect(
      auth.append(caller, makeMutation({ resource: { kind: 'workspace.file', scope: 'ws-1', id: 'bad\npath' } })),
    ).rejects.toThrow(/Invalid audit/i);

    await expect(auth.append(caller, makeMutation({ action: 'exec' as AuditStoreMutation['action'] }))).rejects.toThrow(
      /Invalid audit action/i,
    );

    auth.purgeAll();
    purged = true;
    await expect(
      auth.history(caller, {
        partition: 'workspace:ws-1',
        resource: { kind: 'workspace.file', scope: 'ws-1', id: 'src/index.ts' },
        limit: 10,
      }),
    ).rejects.toThrow(/purged/i);
  });
});
