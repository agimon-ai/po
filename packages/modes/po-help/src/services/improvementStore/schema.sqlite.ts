import { defineSqliteModel } from '@agimon-ai/po-db-sqlite/schema';
import * as lite from 'drizzle-orm/sqlite-core';

export const schema = defineSqliteModel(({ table, index, constraintName }) => ({
  operations: table(
    'operations',
    {
      session_id: lite.text('session_id').notNull(),
      operation_id: lite.text('operation_id').notNull(),
      state: lite.text('state').notNull(),
      seq: lite.integer('seq').notNull(),
      record: lite.text('record').notNull(),
    },
    (t) => [
      lite.primaryKey({ name: constraintName('operations_pk'), columns: [t.session_id, t.operation_id] }),
      index('operations_order').on(t.session_id, t.seq, t.operation_id),
    ],
  ),
  improvements: table(
    'improvements',
    {
      proposal_id: lite.text('proposal_id').primaryKey(),
      session_id: lite.text('session_id').notNull(),
      state: lite.text('state').notNull(),
      created_at: lite.integer('created_at').notNull(),
      record: lite.text('record').notNull(),
      snapshot: lite.text('snapshot'),
    },
    (t) => [index('improvements_created').on(t.created_at)],
  ),
}));
