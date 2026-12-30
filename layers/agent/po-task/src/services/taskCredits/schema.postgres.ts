import { definePostgresModel } from '@agimon-ai/po-db-postgres/schema';
import * as pg from 'drizzle-orm/pg-core';

export const schema = definePostgresModel(({ table, constraintName }) => {
  const facts = table(
    'facts',
    {
      workspace_id: pg.text('workspace_id').notNull(),
      session_id: pg.text('session_id').notNull(),
      binding_id: pg.text('binding_id').notNull(),
      definition_hash: pg.text('definition_hash').notNull(),
      evidence_hash: pg.text('evidence_hash').notNull(),
      link_hash: pg.text('link_hash').notNull(),
      completed_at: pg.bigint('completed_at', { mode: 'number' }).notNull(),
    },
    (t) => [
      pg.primaryKey({
        name: constraintName('facts_pk0'),
        columns: [t.workspace_id, t.session_id, t.binding_id, t.definition_hash, t.evidence_hash],
      }),
    ],
  );
  const cursor = table(
    'cursor',
    {
      workspace_id: pg.text('workspace_id').notNull(),
      session_id: pg.text('session_id').notNull(),
      revision: pg.bigint('revision', { mode: 'number' }).notNull(),
    },
    (t) => [pg.primaryKey({ name: constraintName('cursor_pk0'), columns: [t.workspace_id, t.session_id] })],
  );
  return { facts, cursor };
});
