import { randomUUID } from 'node:crypto';

import { createSession } from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import type { PoDbAdapterService } from '@agimon-ai/po-contract/db';
import {
  acquireSessionLease,
  initializeSessionIdentity,
  migratePostgresSessionSchema,
  POSTGRES_SESSIONS_SCHEMA,
  POSTGRES_SESSION_TABLES,
  type PoSessionStorageService,
  PostgresStorage,
  releaseSessionLease,
  renewSessionLease,
  SessionLeaseHeldError,
  verifySessionLease,
} from '@agimon-ai/po-persist';

const TTL_MS = 30_000;
// ':' cannot occur in an admitted session id. Keep existing session keys unchanged.
const RECEIPTS = 'receipts:';

/** One sessions connection borrows the host adapter's pool until host shutdown. */
export async function openPostgresSessionStores(adapter: PoDbAdapterService) {
  const db = await adapter.open({ kind: 'remote', schema: POSTGRES_SESSIONS_SCHEMA }, BACKGROUND_CONTEXT);
  try {
    await migratePostgresSessionSchema(db);
  } catch (error) {
    await db.close();
    throw error;
  }
  const writers = new Set<() => Promise<void>>();
  let closed = false;
  function store(prefix: string): PoSessionStorageService {
    function key(id: string) {
      if (closed) throw new Error('Postgres session storage is closed');
      if (!/^[a-zA-Z0-9_-]+$/u.test(id)) throw new Error('Invalid Postgres session id');
      return prefix + id;
    }
    const acquire = (sessionId: string) => acquireSessionLease(db, sessionId, { ownerId: randomUUID(), ttlMs: TTL_MS });
    return {
      abiVersion: 1,
      openExclusiveExisting(sessionId, context) {
        return this.open({ sessionId, existing: true }, context);
      },
      async open(request, context) {
        const id = request.sessionId ?? randomUUID();
        const sessionId = key(id);
        const lease = await acquire(sessionId);
        let storage: PostgresStorage | undefined;
        try {
          storage = await PostgresStorage.open(db, { sessionId, lease, existing: request.existing });
          const existing = !storage.emptyOnOpen;
          if (request.existing && !existing) throw new Error('Postgres session not found: ' + id);
          const session = createSession(storage);
          await initializeSessionIdentity(session, { id, existing, parentSessionId: request.parentSessionId }, context);
          if (closed) throw new Error('Postgres session storage is closed');
          const assertWritable = async () => {
            if (!(await renewSessionLease(db, lease, TTL_MS))) throw new Error('Postgres session lease lost: ' + id);
          };
          // A transient heartbeat failure can recover; every commit still checks the durable fence.
          const heartbeat = setInterval(() => void assertWritable().catch(() => {}), TTL_MS / 3);
          heartbeat.unref();
          const release = async (releaseContext = BACKGROUND_CONTEXT) => {
            clearInterval(heartbeat);
            await session.close(releaseContext);
            await releaseSessionLease(db, lease);
            writers.delete(release);
          };
          writers.add(release);
          return { storage, assertWritable, release };
        } catch (error) {
          await storage?.close(context);
          await releaseSessionLease(db, lease);
          throw error;
        }
      },
      async openReadOnly(id) {
        return PostgresStorage.open(db, { sessionId: key(id), readOnly: true });
      },
      async list() {
        if (closed) throw new Error('Postgres session storage is closed');
        const rows = await db.all<{ session_id: string; updated_at: number }>(
          'SELECT session_id, updated_at FROM sessions WHERE next_seq > 1 AND starts_with(session_id, ?) = ? ORDER BY updated_at DESC, session_id',
          RECEIPTS,
          prefix === RECEIPTS ? 1 : 0,
        );
        return rows.map((row) => ({
          sessionId: row.session_id.slice(prefix.length),
          updatedAt: Number(row.updated_at),
        }));
      },
      async remove(id) {
        const sessionId = key(id);
        let lease;
        try {
          lease = await acquire(sessionId);
        } catch (error) {
          if (error instanceof SessionLeaseHeldError) return 'busy';
          throw error;
        }
        try {
          await db.transaction(async (tx) => {
            await verifySessionLease(tx, lease);
            for (const table of [...Object.values(POSTGRES_SESSION_TABLES), 'sessions'])
              await tx.run('DELETE FROM ' + table + ' WHERE session_id = ?', sessionId);
          });
        } finally {
          await releaseSessionLease(db, lease);
        }
        return 'removed';
      },
    };
  }
  return {
    sessions: store(''),
    receipts: store(RECEIPTS),
    async [Symbol.asyncDispose]() {
      closed = true;
      try {
        const results = await Promise.allSettled([...writers].map((release) => release()));
        const failures = results.filter((result) => result.status === 'rejected');
        if (failures.length)
          throw new AggregateError(
            failures.map((result) => result.reason),
            'Postgres writer shutdown failed',
          );
      } finally {
        await db.close();
      }
    },
  };
}
