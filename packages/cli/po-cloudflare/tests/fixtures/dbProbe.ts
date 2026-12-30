import { defineEffectServerPlugin, defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { usePoDb } from '@agimon-ai/po-db';
import { defineSqliteModel } from '@agimon-ai/po-db-sqlite/schema';
import type { DbModelOf } from '@agimon-ai/po-db/model';
import * as lite from 'drizzle-orm/sqlite-core';
import { Effect } from 'effect';

import { DB_PROBE, dbProbeStatements, probeMigrations } from './probeMigrations';

export const migrations = () => probeMigrations(DB_PROBE, dbProbeStatements);
const schema = defineSqliteModel(({ table }) => ({
  sessions: table('sessions', { id: lite.text('session_id').primaryKey() }),
  batch: table('batch', { id: lite.integer('id').primaryKey() }),
}));
type ProbeModel = DbModelOf<'probe', typeof schema>;
export const models = { probe: schema };
const probe = defineRoot(
  Effect.gen(function* () {
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const stop = usePoDb(scope, {
      async onBind(namespace) {
        await namespace.transaction(async (tx) => {
          const { db, tables } = tx.query<ProbeModel>('probe');
          const ids = Array.from({ length: 101 }, (_, id) => ({ id }));
          for (let i = 0; i < ids.length; i += 99) {
            await db
              .insert(tables.batch)
              .values(ids.slice(i, i + 99))
              .onConflictDoNothing();
          }
          await db
            .insert(tables.sessions)
            .values({ id: host.context.sessionId ?? '' })
            .onConflictDoNothing();
        });
      },
    });
    yield* Effect.addFinalizer(() => Effect.sync(stop));
  }),
);
export const dbProbe = defineEffectServerPlugin({ name: DB_PROBE, session: { roots: [probe], contributions: {} } });
export default dbProbe;
