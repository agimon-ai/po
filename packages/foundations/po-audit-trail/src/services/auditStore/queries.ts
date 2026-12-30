import type { ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { type SQL } from 'drizzle-orm';

import type { AuditTrailModel } from './model';
type Tables = AuditTrailModel['sqlite'];
type Patch<T> = { [K in keyof T]?: T[K] | SQL };

type Mutation<Row> = Promise<unknown> & { returning(): Promise<Row[]> };
type Selection<Row> = Promise<Row[]> & {
  limit(count: number): Promise<Row[]> & { offset(count: number): Promise<Row[]> };
};

/** Only expose the operations used by this store, not adapter internals in declarations. */
interface Queries {
  tables: Tables;
  rows<T extends object>(query: SQL): Promise<T[]>;
  selectPurgedSessions(): Selection<Tables['purged_sessions']['$inferSelect']>;
  deletePending(): {
    where(filter: SQL): Mutation<Tables['pending']['$inferSelect']>;
  };
  selectPending(order?: SQL): Selection<Tables['pending']['$inferSelect']>;
  insertEntries(values: Tables['entries']['$inferInsert'][]): Mutation<Tables['entries']['$inferSelect']>;
  selectActors(): {
    where(filter: SQL): Selection<Tables['actors']['$inferSelect']>;
  };
  insertActors(values: Tables['actors']['$inferInsert']): Mutation<Tables['actors']['$inferSelect']>;
  selectResources(): {
    where(filter: SQL): Selection<Tables['resources']['$inferSelect']>;
  };
  insertResources(values: Tables['resources']['$inferInsert']): Mutation<Tables['resources']['$inferSelect']>;
  selectEntries(where: SQL | undefined, order?: SQL): Selection<Tables['entries']['$inferSelect']>;
  deleteEntries(): {
    where(filter: SQL): Mutation<Tables['entries']['$inferSelect']>;
  };
  updateActors(values: Patch<Tables['actors']['$inferInsert']>): {
    where(filter: SQL): Mutation<Tables['actors']['$inferSelect']>;
  };
  updateEntries(values: Patch<Tables['entries']['$inferInsert']>): {
    where(filter: SQL): Mutation<Tables['entries']['$inferSelect']>;
  };
  insertPurgedSessions(
    values: Tables['purged_sessions']['$inferInsert'],
  ): Mutation<Tables['purged_sessions']['$inferSelect']>;
  deleteActors(): {
    where(filter: SQL): Mutation<Tables['actors']['$inferSelect']>;
  };
  deleteResources(): {
    where(filter: SQL): Mutation<Tables['resources']['$inferSelect']>;
  };
}
export function queries(tx: ScopedPoDbTransaction): Queries {
  const q = tx.query<AuditTrailModel>('auditTrail');
  return {
    tables: q.tables,
    rows: q.rows,
    selectPurgedSessions: () => q.db.select().from(q.tables.purged_sessions),
    deletePending: () => q.db.delete(q.tables.pending),
    selectPending: (order?: SQL) =>
      q.db
        .select()
        .from(q.tables.pending)
        .orderBy(...(order ? [order] : [])),
    insertEntries: (values: Tables['entries']['$inferInsert'][]) =>
      q.db.insert(q.tables.entries).values(values).onConflictDoNothing(),
    selectActors: () => q.db.select().from(q.tables.actors),
    insertActors: (values: Tables['actors']['$inferInsert']) =>
      q.db
        .insert(q.tables.actors)
        .values(values)
        .onConflictDoNothing({ target: [q.tables.actors.partition, q.tables.actors.actor_hash] }),
    selectResources: () => q.db.select().from(q.tables.resources),
    insertResources: (values: Tables['resources']['$inferInsert']) =>
      q.db
        .insert(q.tables.resources)
        .values(values)
        .onConflictDoNothing({
          target: [
            q.tables.resources.partition,
            q.tables.resources.kind,
            q.tables.resources.scope,
            q.tables.resources.resource_key,
          ],
        }),
    selectEntries: (where: SQL | undefined, order?: SQL) =>
      q.db
        .select()
        .from(q.tables.entries)
        .where(where)
        .orderBy(...(order ? [order] : [])),
    deleteEntries: () => q.db.delete(q.tables.entries),
    updateActors: (values: Patch<Tables['actors']['$inferInsert']>) => q.db.update(q.tables.actors).set(values),
    updateEntries: (values: Patch<Tables['entries']['$inferInsert']>) => q.db.update(q.tables.entries).set(values),
    insertPurgedSessions: (values: Tables['purged_sessions']['$inferInsert']) =>
      q.db
        .insert(q.tables.purged_sessions)
        .values(values)
        .onConflictDoNothing({ target: [q.tables.purged_sessions.session_id] }),
    deleteActors: () => q.db.delete(q.tables.actors),
    deleteResources: () => q.db.delete(q.tables.resources),
  };
}
