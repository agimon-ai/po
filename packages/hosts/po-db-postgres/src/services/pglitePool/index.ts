import type { DbConnection } from '@agimon-ai/po-contract/db';
import { PGlite } from '@electric-sql/pglite';
import { Deferred, Effect, Exit } from 'effect';

import type { PgClientLike, PgPoolLike, PgQueryConfig } from '../../schemas/postgresAdapter';
import { createPostgresDbAdapter } from '../postgresAdapter';

/**
 * A pg-Pool-shaped view of one in-memory PGlite engine, for tests only. PGlite has one session, so clients are handed
 * out one at a time: a checkout waits until the previous client is released, as a pool of size 1 would.
 */
export function pglitePool(db: PGlite = new PGlite()): PgPoolLike & { readonly db: PGlite; checkouts: number } {
  let queue: Effect.Effect<void> = Effect.void;
  const pool = {
    db,
    checkouts: 0,
    async connect(): Promise<PgClientLike> {
      const done = Deferred.makeUnsafe<void>();
      const previous = queue;
      queue = Deferred.await(done);
      await Effect.runPromise(previous);
      pool.checkouts += 1;
      let released = false;
      return {
        async query(config: PgQueryConfig) {
          if (config.values === undefined && config.rowMode === undefined) {
            const results = await db.exec(config.text);
            const last = results.at(-1);
            return { rows: last?.rows ?? [], rowCount: last?.affectedRows ?? 0 };
          }
          const parsers =
            config.types === undefined
              ? undefined
              : { 20: config.types.getTypeParser(20), 1700: config.types.getTypeParser(1700) };
          const result = await db.query(config.text, [...(config.values ?? [])], {
            ...(config.rowMode === undefined ? {} : { rowMode: config.rowMode }),
            ...(parsers === undefined ? {} : { parsers }),
          });
          return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
        },
        release() {
          if (released) return;
          released = true;
          Deferred.doneUnsafe(done, Exit.void);
        },
      };
    },
    async end() {
      await db.close();
    },
  };
  return pool;
}

/**
 * A Postgres `DbConnection` on a fresh in-memory PGlite engine, in schema `po_host`, for tests only. Pass it to
 * `createTestPoDb` from `@agimon-ai/po-db/testing` to run a store on Postgres without a server.
 */
export async function openPgliteConnection(options: { readonly schema?: string } = {}): Promise<DbConnection> {
  return createPostgresDbAdapter({ pool: pglitePool() }).open(
    { kind: 'remote', schema: options.schema ?? 'po_host' },
    {} as never,
  );
}
