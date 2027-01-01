import { defineSqliteModel } from '@agimon-ai/po-db-sqlite/schema';
import * as lite from 'drizzle-orm/sqlite-core';

export const schema = defineSqliteModel(({ table, constraintName }) => {
  const tabs = table('tabs', {
    id: lite.text('id').primaryKey(),
    title: lite.text('title').notNull(),
    requestedBy: lite.text('requested_by').notNull(),
    position: lite.integer('position').notNull(),
    createdAt: lite.integer('created_at').notNull(),
  });
  const widgets = table(
    'widgets',
    {
      tabId: lite.text('tab_id').notNull(),
      id: lite.text('id').notNull(),
      title: lite.text('title').notNull(),
      column: lite.text('column_name').notNull(),
      position: lite.integer('position').notNull(),
      content: lite.text('content').notNull(),
      sessionId: lite.text('session_id').notNull(),
      updatedAt: lite.integer('updated_at').notNull(),
    },
    (t) => [lite.primaryKey({ name: constraintName('widgets_pk'), columns: [t.tabId, t.id] })],
  );
  return { tabs, widgets };
});
