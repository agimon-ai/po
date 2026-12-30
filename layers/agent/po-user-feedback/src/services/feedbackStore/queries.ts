import type { ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { type SQL } from 'drizzle-orm';

import type { FeedbackModel } from './model';
type Tables = FeedbackModel['sqlite'];
type Patch<T> = { [K in keyof T]?: T[K] | SQL };

type Mutation<Row> = Promise<unknown> & { returning(): Promise<Row[]> };
type Selection<Row> = Promise<Row[]> & {
  limit(count: number): Promise<Row[]> & { offset(count: number): Promise<Row[]> };
};

/** Only expose the operations used by this store, not adapter internals in declarations. */
interface Queries {
  tables: Tables;
  rows<T extends object>(query: SQL): Promise<T[]>;
  deleteRecords(): {
    where(filter: SQL): Mutation<Tables['records']['$inferSelect']>;
  };
  updateRecords(values: Patch<Tables['records']['$inferInsert']>): {
    where(filter: SQL): Mutation<Tables['records']['$inferSelect']>;
  };
  selectRecords(where: SQL | undefined, order?: SQL): Selection<Tables['records']['$inferSelect']>;
  selectRecordsId(): {
    where(filter: SQL): Selection<Pick<Tables['records']['$inferSelect'], 'id'>>;
  };
  insertRecords(values: Tables['records']['$inferInsert']): Mutation<Tables['records']['$inferSelect']>;
  deleteBlockers(): {
    where(filter: SQL): Mutation<Tables['blockers']['$inferSelect']>;
  };
  deleteBlockerSends(): {
    where(filter: SQL): Mutation<Tables['blocker_sends']['$inferSelect']>;
  };
  updateBlockers(values: Patch<Tables['blockers']['$inferInsert']>): {
    where(filter: SQL): Mutation<Tables['blockers']['$inferSelect']>;
  };
  selectBlockerSends(where: SQL | undefined, order?: SQL): Selection<Tables['blocker_sends']['$inferSelect']>;
  insertBlockerSends(
    values: Tables['blocker_sends']['$inferInsert'],
  ): Mutation<Tables['blocker_sends']['$inferSelect']>;
  selectBlockers(where: SQL | undefined, order?: SQL): Selection<Tables['blockers']['$inferSelect']>;
  insertBlockers(values: Tables['blockers']['$inferInsert']): Mutation<Tables['blockers']['$inferSelect']>;
}
export function queries(tx: ScopedPoDbTransaction): Queries {
  const q = tx.query<FeedbackModel>('feedback');
  return {
    tables: q.tables,
    rows: q.rows,
    deleteRecords: () => q.db.delete(q.tables.records),
    updateRecords: (values: Patch<Tables['records']['$inferInsert']>) => q.db.update(q.tables.records).set(values),
    selectRecords: (where: SQL | undefined, order?: SQL) =>
      q.db
        .select()
        .from(q.tables.records)
        .where(where)
        .orderBy(...(order ? [order] : [])),
    selectRecordsId: () => q.db.select({ id: q.tables.records.id }).from(q.tables.records),
    insertRecords: (values: Tables['records']['$inferInsert']) => q.db.insert(q.tables.records).values(values),
    deleteBlockers: () => q.db.delete(q.tables.blockers),
    deleteBlockerSends: () => q.db.delete(q.tables.blocker_sends),
    updateBlockers: (values: Patch<Tables['blockers']['$inferInsert']>) => q.db.update(q.tables.blockers).set(values),
    selectBlockerSends: (where: SQL | undefined, order?: SQL) =>
      q.db
        .select()
        .from(q.tables.blocker_sends)
        .where(where)
        .orderBy(...(order ? [order] : [])),
    insertBlockerSends: (values: Tables['blocker_sends']['$inferInsert']) =>
      q.db.insert(q.tables.blocker_sends).values(values),
    selectBlockers: (where: SQL | undefined, order?: SQL) =>
      q.db
        .select()
        .from(q.tables.blockers)
        .where(where)
        .orderBy(...(order ? [order] : [])),
    insertBlockers: (values: Tables['blockers']['$inferInsert']) =>
      q.db
        .insert(q.tables.blockers)
        .values(values)
        .onConflictDoNothing({ target: [q.tables.blockers.session_id, q.tables.blockers.request_id] }),
  };
}
