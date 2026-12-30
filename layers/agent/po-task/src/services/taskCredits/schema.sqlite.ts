import { defineSqliteModel } from '@agimon-ai/po-db-sqlite/schema';
import * as lite from 'drizzle-orm/sqlite-core';

export const schema = defineSqliteModel(({ table, constraintName }) => {
  const facts = table(
    'facts',
    {
      workspace_id: lite.text('workspace_id').notNull(),
      session_id: lite.text('session_id').notNull(),
      binding_id: lite.text('binding_id').notNull(),
      definition_hash: lite.text('definition_hash').notNull(),
      evidence_hash: lite.text('evidence_hash').notNull(),
      link_hash: lite.text('link_hash').notNull(),
      completed_at: lite.integer('completed_at').notNull(),
    },
    (t) => [
      lite.primaryKey({
        name: constraintName('facts_pk0'),
        columns: [t.workspace_id, t.session_id, t.binding_id, t.definition_hash, t.evidence_hash],
      }),
    ],
  );
  const cursor = table(
    'cursor',
    {
      workspace_id: lite.text('workspace_id').notNull(),
      session_id: lite.text('session_id').notNull(),
      revision: lite.integer('revision').notNull(),
    },
    (t) => [lite.primaryKey({ name: constraintName('cursor_pk0'), columns: [t.workspace_id, t.session_id] })],
  );
  return { facts, cursor };
});
