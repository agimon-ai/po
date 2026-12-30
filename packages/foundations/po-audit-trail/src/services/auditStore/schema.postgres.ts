import { definePostgresModel } from '@agimon-ai/po-db-postgres/schema';
import { sql } from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';

export const schema = definePostgresModel(({ table, constraintName, index }) => {
  const resources = table(
    'resources',
    {
      resource_id: pg.text('resource_id').primaryKey(),
      partition: pg.text('partition').notNull(),
      kind: pg.text('kind').notNull(),
      scope: pg.text('scope').notNull(),
      resource_key: pg.text('resource_key').notNull(),
      created_at: pg.bigint('created_at', { mode: 'number' }).notNull(),
    },
    (t) => [
      pg.unique(constraintName('resources_uq0')).on(t.partition, t.kind, t.scope, t.resource_key),
      pg.unique(constraintName('resources_uq1')).on(t.partition, t.resource_id),
    ],
  );
  const actors = table(
    'actors',
    {
      actor_id: pg.text('actor_id').primaryKey(),
      partition: pg.text('partition').notNull(),
      actor_kind: pg.text('actor_kind').notNull(),
      actor_hash: pg.text('actor_hash').notNull(),
      session_id: pg.text('session_id'),
      parent_session_id: pg.text('parent_session_id'),
      run_id: pg.text('run_id'),
      agent_ref: pg.text('agent_ref'),
      profile_ref: pg.text('profile_ref'),
      trusted: pg.integer('trusted'),
      human_profile_id: pg.text('human_profile_id'),
      system_service: pg.text('system_service'),
      anonymized: pg.integer('anonymized').notNull().default(0),
      created_at: pg.bigint('created_at', { mode: 'number' }).notNull(),
    },
    (t) => [
      pg.check(constraintName('actors_check0'), sql`(${t.actor_kind} IN ('assistant', 'human', 'system', 'unknown'))`),
      pg.check(constraintName('actors_check1'), sql`(${t.trusted} IS NULL OR ${t.trusted} IN (0, 1))`),
      pg.check(constraintName('actors_check2'), sql`(${t.anonymized} IN (0, 1))`),
      pg.unique(constraintName('actors_uq3')).on(t.partition, t.actor_hash),
      pg.unique(constraintName('actors_uq4')).on(t.partition, t.actor_id),
      index('actors_session').on(t.partition, t.session_id),
      index('actors_parent_session').on(t.partition, t.parent_session_id),
    ],
  );
  const entries = table(
    'entries',
    {
      entry_id: pg.text('entry_id').primaryKey(),
      partition: pg.text('partition').notNull(),
      mutation_key: pg.text('mutation_key').notNull(),
      resource_id: pg.text('resource_id').notNull(),
      previous_resource_id: pg.text('previous_resource_id'),
      actor_id: pg.text('actor_id').notNull(),
      action: pg.text('action').notNull(),
      producer: pg.text('producer').notNull(),
      occurred_at: pg.bigint('occurred_at', { mode: 'number' }).notNull(),
      revision_ref: pg.text('revision_ref'),
      turn_ref: pg.text('turn_ref'),
    },
    (t) => [
      pg.check(
        constraintName('entries_check0'),
        sql`(${t.action} IN ('create', 'update', 'delete', 'move', 'copy', 'trash', 'restore', 'cancel'))`,
      ),
      pg.unique(constraintName('entries_uq1')).on(t.partition, t.mutation_key, t.resource_id, t.action),
      pg.foreignKey({
        name: constraintName('entries_fk2'),
        columns: [t.partition, t.resource_id],
        foreignColumns: [resources.partition, resources.resource_id],
      }),
      pg.foreignKey({
        name: constraintName('entries_fk3'),
        columns: [t.partition, t.previous_resource_id],
        foreignColumns: [resources.partition, resources.resource_id],
      }),
      pg.foreignKey({
        name: constraintName('entries_fk4'),
        columns: [t.partition, t.actor_id],
        foreignColumns: [actors.partition, actors.actor_id],
      }),
      index('entries_resource_time').on(t.partition, t.resource_id, t.occurred_at.desc(), t.entry_id.desc()),
      index('entries_prev_resource_time').on(
        t.partition,
        t.previous_resource_id,
        t.occurred_at.desc(),
        t.entry_id.desc(),
      ),
      index('entries_occurred_at').on(t.occurred_at, t.entry_id),
    ],
  );
  const purged_sessions = table('purged_sessions', {
    session_id: pg.text('session_id').primaryKey(),
    purged_at: pg.bigint('purged_at', { mode: 'number' }).notNull(),
  });
  const pending = table('pending', {
    sequence_id: pg.bigserial('sequence_id', { mode: 'number' }).primaryKey(),
    entry_id: pg.text('entry_id').notNull().unique(constraintName('pending_entry_id_unique')),
    mutation_ref: pg.text('mutation_ref').notNull(),
  });
  return { resources, actors, entries, purged_sessions, pending };
});
