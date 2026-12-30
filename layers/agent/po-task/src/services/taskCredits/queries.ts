import type { PortableQuery, ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { type SQL, sql } from 'drizzle-orm';

import type { TaskCreditsModel } from './model';
type Tables = TaskCreditsModel['sqlite'];

type Mutation<Row> = Promise<unknown> & { returning(): Promise<Row[]> };
type Selection<Row> = Promise<Row[]> & {
  limit(count: number): Promise<Row[]> & { offset(count: number): Promise<Row[]> };
};

/** Only expose the operations used by this store, not adapter internals in declarations. */
interface Queries extends Pick<PortableQuery<Tables, TaskCreditsModel['postgres']>, 'tables' | 'rows'> {
  insertCursor(values: Tables['cursor']['$inferInsert']): Mutation<Tables['cursor']['$inferSelect']>;
  insertFacts(values: Tables['facts']['$inferInsert']): Mutation<Tables['facts']['$inferSelect']>;
  selectCursor(): {
    where(filter: SQL): Selection<Tables['cursor']['$inferSelect']>;
  };
  deleteCursor(): {
    where(filter: SQL): Mutation<Tables['cursor']['$inferSelect']>;
  };
  deleteFacts(): { where(filter: SQL): Mutation<Tables['facts']['$inferSelect']> };
}
export function queries(tx: ScopedPoDbTransaction): Queries {
  const { db, tables, rows } = tx.query<TaskCreditsModel>('taskCredits');
  const { cursor, facts } = tables;
  return {
    tables,
    rows,
    insertCursor: (values) =>
      db
        .insert(cursor)
        .values(values)
        .onConflictDoUpdate({
          target: [cursor.workspace_id, cursor.session_id],
          set: { revision: values.revision },
          setWhere: sql`${cursor.revision}<${values.revision}`,
        }),
    insertFacts: (values) => db.insert(facts).values(values).onConflictDoNothing(),
    selectCursor: () => db.select().from(cursor),
    deleteCursor: () => db.delete(cursor),
    deleteFacts: () => db.delete(facts),
  };
}
