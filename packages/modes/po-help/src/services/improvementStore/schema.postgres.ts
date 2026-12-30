import { definePostgresModel } from '@agimon-ai/po-db-postgres/schema';
import * as pg from 'drizzle-orm/pg-core';

export const schema = definePostgresModel(({ table, index, constraintName }) => ({
  operations: table(
    'operations',
    {
      session_id: pg.text('session_id').notNull(),
      operation_id: pg.text('operation_id').notNull(),
      state: pg.text('state').notNull(),
      seq: pg.bigint('seq', { mode: 'number' }).notNull(),
      record: pg.text('record').notNull(),
    },
    (t) => [
      pg.primaryKey({ name: constraintName('operations_pk'), columns: [t.session_id, t.operation_id] }),
      index('operations_order').on(t.session_id, t.seq, t.operation_id),
    ],
  ),
  improvements: table(
    'improvements',
    {
      proposal_id: pg.text('proposal_id').primaryKey(),
      session_id: pg.text('session_id').notNull(),
      state: pg.text('state').notNull(),
      created_at: pg.bigint('created_at', { mode: 'number' }).notNull(),
      record: pg.text('record').notNull(),
      snapshot: pg.text('snapshot'),
    },
    (t) => [index('improvements_created').on(t.created_at)],
  ),
}));
