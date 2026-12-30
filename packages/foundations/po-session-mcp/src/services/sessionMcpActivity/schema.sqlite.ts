import { defineSqliteModel } from '@agimon-ai/po-db-sqlite/schema';
import { sql } from 'drizzle-orm';
import * as lite from 'drizzle-orm/sqlite-core';

export const schema = defineSqliteModel(({ table, index, uniqueIndex }) => {
  const calls = table(
    'calls',
    {
      sequence: lite.integer('sequence').primaryKey({ autoIncrement: true }),
      id: lite.text('id').notNull(),
      workspace_id: lite.text('workspace_id').notNull(),
      session_id: lite.text('session_id').notNull(),
      status: lite.text('status').notNull(),
      record: lite.text('record').notNull(),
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
});
