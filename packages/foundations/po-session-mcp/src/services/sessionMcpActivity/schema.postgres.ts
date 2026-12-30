import { definePostgresModel } from '@agimon-ai/po-db-postgres/schema';
import { sql } from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';

export const schema = definePostgresModel(
  ({ table, index, uniqueIndex }) => {
    const calls = table(
      'calls',
      {
        sequence: pg.bigint('sequence', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
        id: pg.text('id').notNull(),
        workspace_id: pg.text('workspace_id').notNull(),
        session_id: pg.text('session_id').notNull(),
        status: pg.text('status').notNull(),
        record: pg.text('record').notNull(),
      },
      (t) => [
        uniqueIndex('calls_id').on(t.id),
        index('calls_session').on(t.workspace_id, t.session_id, t.sequence),
        index('calls_running')
          .on(t.id)
          .where(sql`status='running'`),
        index('calls_session_id').on(t.session_id),
      ],
    );
    return { calls };
  },
  { postgresGeneratedColumns: ['calls.sequence'] },
);
