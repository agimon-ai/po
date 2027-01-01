import { definePostgresModel } from '@agimon-ai/po-db-postgres/schema';
import * as pg from 'drizzle-orm/pg-core';

export const schema = definePostgresModel(({ table, constraintName }) => {
  const tabs = table('tabs', {
    id: pg.text('id').primaryKey(),
    title: pg.text('title').notNull(),
    requestedBy: pg.text('requested_by').notNull(),
    position: pg.integer('position').notNull(),
    createdAt: pg.bigint('created_at', { mode: 'number' }).notNull(),
  });
  const widgets = table(
    'widgets',
    {
      tabId: pg.text('tab_id').notNull(),
      id: pg.text('id').notNull(),
      title: pg.text('title').notNull(),
      column: pg.text('column_name').notNull(),
      position: pg.integer('position').notNull(),
      content: pg.text('content').notNull(),
      sessionId: pg.text('session_id').notNull(),
      updatedAt: pg.bigint('updated_at', { mode: 'number' }).notNull(),
    },
    (t) => [pg.primaryKey({ name: constraintName('widgets_pk'), columns: [t.tabId, t.id] })],
  );
  return { tabs, widgets };
});
