import { createRequire } from 'node:module';

import { createPoDb, type PoDbNamespace } from '@agimon-ai/po-db';
import { postgresDbRuntime } from '@agimon-ai/po-db-postgres';
import { scopedNamespace } from '@agimon-ai/po-db/testing';
import { describe, expect, it } from 'vitest';

import migrations, { models } from '../../generated/migrations';
const [migration] = migrations;
import {
  bindWakeOpportunityStore,
  UNSOLICITED_COOLDOWN_MS,
  UNSOLICITED_DAILY_WINDOW_MS,
} from '../../src/services/wakeOpportunityStore';

const pgUrl = process.env['PO_WAKE_TEST_PG_URL'];

interface PgClientLike {
  query(
    query: string | { text: string; values?: unknown[]; rowMode?: 'array' },
    values?: unknown[],
  ): Promise<{
    rows: Record<string, unknown>[];
    rowCount: number | null;
  }>;
  release(): void;
}

interface PgPoolLike {
  connect(): Promise<PgClientLike>;
  query(query: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
  end(): Promise<void>;
}

function toPgPlaceholders(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

function createMultiConnPostgres(
  pool: PgPoolLike,
  isolation: 'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE',
  schema: string,
  trace?: string[],
): PoDbNamespace['connection'] {
  const executor = (target: Pick<PgClientLike, 'query'>, recordTrace: boolean) => ({
    dialect: 'postgres' as const,
    dialectRuntime: postgresDbRuntime,
    exec: async (sql: string) => {
      if (recordTrace && trace) trace.push(`exec:${sql}`);
      await target.query(sql);
    },
    run: async (sql: string, ...params: unknown[]) => {
      if (recordTrace && trace) trace.push(`run:${sql.trim().split(/\s+/)[0]}`);
      await target.query(toPgPlaceholders(sql), params);
    },
    runCounted: async (sql: string, ...params: unknown[]) => {
      if (recordTrace && trace) trace.push(`runCounted:${sql.trim().split(/\s+/)[0]}`);
      return (await target.query(toPgPlaceholders(sql), params)).rowCount ?? 0;
    },
    get: async <T>(sql: string, ...params: unknown[]) => {
      if (recordTrace && trace) trace.push(`get:${sql.trim().replace(/\s+/g, ' ').slice(0, 60)}`);
      return (await target.query(toPgPlaceholders(sql), params)).rows[0] as T | undefined;
    },
    all: async <T>(sql: string, ...params: unknown[]) => {
      if (recordTrace && trace) trace.push(`all:${sql.trim().replace(/\s+/g, ' ').slice(0, 60)}`);
      return (await target.query(toPgPlaceholders(sql), params)).rows as T[];
    },
    getRow: async (sql: string, ...params: unknown[]) =>
      (await target.query({ text: toPgPlaceholders(sql), values: params, rowMode: 'array' })).rows[0] as unknown,
    allRows: async (sql: string, ...params: unknown[]) => {
      if (recordTrace && trace) trace.push(sql);
      return (await target.query({ text: toPgPlaceholders(sql), values: params, rowMode: 'array' })).rows as unknown[];
    },
  });

  return {
    ...executor(pool, false),
    capabilities: {
      dialect: 'postgres',
      placeholderStyle: 'dollar',
      isolation: 'serializable-retry',
      supportsSavepoints: true,
      supportsReturning: true,
      maxBindParams: 65_535,
      maxStringBytes: 1_000_000_000,
      sharedDatabase: true,
      supportsConcurrentWrites: true,
      supportsSchemas: true,
    },
    transaction: async <T>(callback: (tx: ReturnType<typeof executor>) => Promise<T>): Promise<T> => {
      const client = await pool.connect();
      try {
        await client.query(`SET search_path TO ${schema}`);
        await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
        const result = await callback(executor(client, true));
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
    close: async () => {},
  } as PoDbNamespace['connection'];
}

/** A server admits the models when it mounts the package. */
function openPoDb(connection: PoDbNamespace['connection']) {
  const poDb = createPoDb({ connection });
  poDb.admitModels('@agimon-ai/po-wake', models.postgres);
  return poDb;
}

async function withTestSchema<T>(fn: (pool: PgPoolLike, schema: string) => Promise<T>): Promise<T> {
  const require = createRequire(import.meta.url);
  const { Pool } = require('pg') as {
    Pool: new (config: { connectionString: string; max: number; options?: string }) => PgPoolLike;
  };
  const schema = `po_wake_budget_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const setupPool = new Pool({ connectionString: pgUrl!, max: 2 });
  await setupPool.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({
    connectionString: pgUrl!,
    max: 16,
    options: `-c search_path=${schema}`,
  });

  try {
    const poDb = openPoDb(createMultiConnPostgres(pool, 'READ COMMITTED', schema));
    const ns = poDb.namespace(migration.prefix, { ownerPackage: '@agimon-ai/po-wake' });
    await ns.migrate(migration.migrations, models);
    return await fn(pool, schema);
  } finally {
    await pool.end();
    await setupPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await setupPool.end();
  }
}

describe.skipIf(!pgUrl)('wakeOpportunityStore multi-connection PostgreSQL budget serialization', () => {
  it('switches isolation and acquires the per-scope advisory lock before the first read', async () => {
    await withTestSchema(async (pool, schema) => {
      const trace: string[] = [];
      const store = bindWakeOpportunityStore(
        scopedNamespace(
          openPoDb(createMultiConnPostgres(pool, 'SERIALIZABLE', schema, trace)).namespace(migration.prefix, migration),
        ),
      );
      const owner = { workspaceId: 'ws-order', sessionId: 'sess-order' };
      const t0 = 1_700_000_000_000;

      const reg = await store.register({
        owner,
        ownerPrincipal: 'user:alice',
        partitionKey: 'personal:alice',
        opportunityKey: 'opp-order',
        evidenceRevision: 'r1',
        eligibleAt: t0,
      });

      trace.length = 0;
      const budgeted = await store.reserve({
        owner,
        itemId: reg.record.itemId,
        evidenceRevision: 'r1',
        idempotencyKey: 'idem-order-1',
        now: t0,
        budget: {},
      });
      expect(budgeted.status).toBe('reserved');
      // The recorder labels each statement with the connection method that ran it. Only the SQL and its order matter.
      expect(trace[0]?.replace(/^\w+:/u, '')).toBe('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      expect(trace[1]).toContain('pg_advisory_xact_lock');
      expect(trace[2]).toMatch(/select/i);

      // Non-budgeted (solicited) reservation skips the budget advisory lock.
      const solicited = await store.register({
        owner,
        ownerPrincipal: 'user:alice',
        partitionKey: 'personal:alice',
        opportunityKey: 'opp-solicited',
        evidenceRevision: 'r1',
        eligibleAt: t0,
      });
      trace.length = 0;
      const solicitedRes = await store.reserve({
        owner,
        itemId: solicited.record.itemId,
        evidenceRevision: 'r1',
        idempotencyKey: 'idem-order-2',
        now: t0,
      });
      expect(solicitedRes.status).toBe('reserved');
      expect(trace.some((entry) => entry.includes('pg_advisory_xact_lock'))).toBe(false);
    });
  }, 30_000);

  it('prevents write skew across concurrent connections under READ COMMITTED, REPEATABLE READ, and SERIALIZABLE', async () => {
    await withTestSchema(async (pool, schema) => {
      const t0 = 1_700_000_000_000;
      const concurrency = 8;

      for (const isolation of ['READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE'] as const) {
        const store = bindWakeOpportunityStore(
          scopedNamespace(
            openPoDb(createMultiConnPostgres(pool, isolation, schema)).namespace(migration.prefix, migration),
          ),
        );
        const owner = { workspaceId: 'ws-1', sessionId: `sess-${isolation.replace(/ /g, '_')}` };

        const items = await Promise.all(
          Array.from({ length: concurrency }, (_, i) =>
            store.register({
              owner,
              ownerPrincipal: 'user:alice',
              partitionKey: 'personal:alice',
              opportunityKey: `opp-${i}`,
              evidenceRevision: 'r1',
              eligibleAt: t0,
            }),
          ),
        );

        const settled = await Promise.allSettled(
          items.map((reg, i) =>
            store.reserve({
              owner,
              itemId: reg.record.itemId,
              evidenceRevision: 'r1',
              idempotencyKey: `${owner.sessionId}-idem-${i}`,
              now: t0,
              budget: {},
            }),
          ),
        );

        const reserved = settled.filter((s) => s.status === 'fulfilled' && s.value.status === 'reserved');
        const blocked = settled.filter((s) => s.status === 'fulfilled' && s.value.status === 'budget_exceeded');
        const errors = settled.filter((s) => s.status === 'rejected');

        expect(errors).toHaveLength(0);
        expect(reserved).toHaveLength(1);
        expect(blocked).toHaveLength(concurrency - 1);
        for (const item of blocked) {
          expect.assert(item.status === 'fulfilled' && item.value.status === 'budget_exceeded');
          expect(item.value.reason).toBe('cooldown');
          expect(item.value.recentCount).toBe(1);
          expect(item.value.retryAfterAt).toBe(t0 + UNSOLICITED_COOLDOWN_MS);
        }
      }
    });
  }, 30_000);

  it('enforces daily cap atomically across concurrent connections and isolates distinct sessions', async () => {
    await withTestSchema(async (pool, schema) => {
      const store = bindWakeOpportunityStore(
        scopedNamespace(
          openPoDb(createMultiConnPostgres(pool, 'READ COMMITTED', schema)).namespace(migration.prefix, migration),
        ),
      );
      const ownerA = { workspaceId: 'ws-cap', sessionId: 'sess-a' };
      const ownerB = { workspaceId: 'ws-cap', sessionId: 'sess-b' };
      const t0 = 1_700_000_000_000;

      const submitAt = async (owner: typeof ownerA, key: string, at: number) => {
        const reg = await store.register({
          owner,
          ownerPrincipal: 'user:alice',
          partitionKey: 'personal:alice',
          opportunityKey: key,
          evidenceRevision: 'r1',
          eligibleAt: at,
        });
        const res = await store.reserve({
          owner,
          itemId: reg.record.itemId,
          evidenceRevision: 'r1',
          idempotencyKey: `idem-${owner.sessionId}-${key}`,
          now: at,
          budget: {},
        });
        expect.assert(res.status === 'reserved');
        const sub = await store.markSubmitted({
          owner,
          itemId: reg.record.itemId,
          evidenceRevision: 'r1',
          reservationToken: res.reservationToken,
          idempotencyKey: `idem-${owner.sessionId}-${key}`,
          now: at,
        });
        expect(sub.status).toBe('submitted');
      };

      await submitAt(ownerA, 'cap-1', t0);
      await submitAt(ownerA, 'cap-2', t0 + UNSOLICITED_COOLDOWN_MS);

      const raceTime = t0 + 2 * UNSOLICITED_COOLDOWN_MS;
      const raceItems = await Promise.all(
        [1, 2, 3, 4].map((i) =>
          store.register({
            owner: ownerA,
            ownerPrincipal: 'user:alice',
            partitionKey: 'personal:alice',
            opportunityKey: `cap-race-${i}`,
            evidenceRevision: 'r1',
            eligibleAt: raceTime,
          }),
        ),
      );
      const otherSessionItem = await store.register({
        owner: ownerB,
        ownerPrincipal: 'user:alice',
        partitionKey: 'personal:alice',
        opportunityKey: 'other-session-1',
        evidenceRevision: 'r1',
        eligibleAt: raceTime,
      });

      const [otherRes, ...raceRes] = await Promise.all([
        store.reserve({
          owner: ownerB,
          itemId: otherSessionItem.record.itemId,
          evidenceRevision: 'r1',
          idempotencyKey: 'idem-sess-b-1',
          now: raceTime,
          budget: {},
        }),
        ...raceItems.map((reg, i) =>
          store.reserve({
            owner: ownerA,
            itemId: reg.record.itemId,
            evidenceRevision: 'r1',
            idempotencyKey: `idem-cap-race-${i}`,
            now: raceTime,
            budget: {},
          }),
        ),
      ]);

      expect(otherRes.status).toBe('reserved');
      const reserved = raceRes.filter((r) => r.status === 'reserved');
      const blocked = raceRes.filter((r) => r.status === 'budget_exceeded');
      expect(reserved).toHaveLength(1);
      expect(blocked).toHaveLength(3);
      // All blocked callers see cooldown from the winner committed immediately before them.
      for (const b of blocked) {
        expect.assert(b.status === 'budget_exceeded');
        expect(b.reason).toBe('cooldown');
        expect(b.recentCount).toBe(3);
        expect(b.retryAfterAt).toBe(raceTime + UNSOLICITED_COOLDOWN_MS);
      }

      // Submit the 3rd winner so it counts toward the rolling 24h daily cap past its 2m lease.
      const winner = reserved[0]!;
      expect.assert(winner.status === 'reserved');
      const submitted = await store.markSubmitted({
        owner: ownerA,
        itemId: winner.record.itemId,
        evidenceRevision: 'r1',
        reservationToken: winner.reservationToken,
        idempotencyKey: winner.record.idempotencyKey!,
        now: raceTime,
      });
      expect(submitted.status).toBe('submitted');

      // Past cooldown, daily cap blocks the 4th item in the rolling 24h window.
      const cap4Time = raceTime + UNSOLICITED_COOLDOWN_MS;
      const cap4 = await store.register({
        owner: ownerA,
        ownerPrincipal: 'user:alice',
        partitionKey: 'personal:alice',
        opportunityKey: 'cap-4',
        evidenceRevision: 'r1',
        eligibleAt: cap4Time,
      });
      const cap4Res = await store.reserve({
        owner: ownerA,
        itemId: cap4.record.itemId,
        evidenceRevision: 'r1',
        idempotencyKey: 'idem-cap-4',
        now: cap4Time,
        budget: {},
      });
      expect(cap4Res).toMatchObject({
        status: 'budget_exceeded',
        reason: 'daily_cap',
        recentCount: 3,
        retryAfterAt: t0 + UNSOLICITED_DAILY_WINDOW_MS,
      });
    });
  }, 30_000);
});
