import { defineSqliteModel } from '@agimon-ai/po-db-sqlite/schema';
import * as lite from 'drizzle-orm/sqlite-core';

export const schema = defineSqliteModel(({ table, index, uniqueIndex }) => ({
  entries: table(
    'session_removal_entries',
    {
      homeScope: lite.text('home_scope').notNull(),
      sessionId: lite.text('session_id').notNull(),
      workspaceId: lite.text('workspace_id').notNull(),
      name: lite.text('name').notNull(),
      firstMessage: lite.text('first_message').notNull(),
      createdAt: lite.text('created_at').notNull(),
      removedAt: lite.integer('removed_at').notNull(),
      purgeAfter: lite.integer('purge_after').notNull(),
      claimedAt: lite.integer('claimed_at'),
      snapshot: lite.text('snapshot'),
      cleanup: lite.text('cleanup'),
    },
    (t) => [
      uniqueIndex('removal_session').on(t.homeScope, t.sessionId),
      index('removal_workspace').on(t.homeScope, t.workspaceId, t.removedAt),
      index('removal_due').on(t.homeScope, t.purgeAfter),
    ],
  ),
}));
