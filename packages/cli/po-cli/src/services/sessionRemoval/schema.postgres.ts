import { definePostgresModel } from '@agimon-ai/po-db-postgres/schema';
import * as pg from 'drizzle-orm/pg-core';

export const schema = definePostgresModel(({ table, index, uniqueIndex }) => ({
  entries: table(
    'session_removal_entries',
    {
      homeScope: pg.text('home_scope').notNull(),
      sessionId: pg.text('session_id').notNull(),
      workspaceId: pg.text('workspace_id').notNull(),
      name: pg.text('name').notNull(),
      firstMessage: pg.text('first_message').notNull(),
      createdAt: pg.text('created_at').notNull(),
      removedAt: pg.bigint('removed_at', { mode: 'number' }).notNull(),
      purgeAfter: pg.bigint('purge_after', { mode: 'number' }).notNull(),
      claimedAt: pg.bigint('claimed_at', { mode: 'number' }),
      snapshot: pg.text('snapshot'),
      cleanup: pg.text('cleanup'),
    },
    (t) => [
      uniqueIndex('removal_session').on(t.homeScope, t.sessionId),
      index('removal_workspace').on(t.homeScope, t.workspaceId, t.removedAt),
      index('removal_due').on(t.homeScope, t.purgeAfter),
    ],
  ),
}));
