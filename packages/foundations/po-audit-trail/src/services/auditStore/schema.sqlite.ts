import { defineSqliteModel } from '@agimon-ai/po-db-sqlite/schema';
import { sql } from 'drizzle-orm';
import * as lite from 'drizzle-orm/sqlite-core';

export const schema = defineSqliteModel(({ table, constraintName, index }) => {
  const resources = table(
    'resources',
    {
      resource_id: lite.text('resource_id').primaryKey(),
      partition: lite.text('partition').notNull(),
      kind: lite.text('kind').notNull(),
      scope: lite.text('scope').notNull(),
      resource_key: lite.text('resource_key').notNull(),
      created_at: lite.integer('created_at').notNull(),
    },
    (t) => [
      lite.unique(constraintName('resources_uq0')).on(t.partition, t.kind, t.scope, t.resource_key),
      lite.unique(constraintName('resources_uq1')).on(t.partition, t.resource_id),
    ],
  );
  const actors = table(
    'actors',
    {
      actor_id: lite.text('actor_id').primaryKey(),
      partition: lite.text('partition').notNull(),
      actor_kind: lite.text('actor_kind').notNull(),
      actor_hash: lite.text('actor_hash').notNull(),
      session_id: lite.text('session_id'),
      parent_session_id: lite.text('parent_session_id'),
      run_id: lite.text('run_id'),
      agent_ref: lite.text('agent_ref'),
      profile_ref: lite.text('profile_ref'),
      trusted: lite.integer('trusted'),
      human_profile_id: lite.text('human_profile_id'),
      system_service: lite.text('system_service'),
      anonymized: lite.integer('anonymized').notNull().default(0),
      created_at: lite.integer('created_at').notNull(),
    },
    (t) => [
      lite.check(
        constraintName('actors_check0'),
        sql`(${t.actor_kind} IN ('assistant', 'human', 'system', 'unknown'))`,
      ),
      lite.check(constraintName('actors_check1'), sql`(${t.trusted} IS NULL OR ${t.trusted} IN (0, 1))`),
      lite.check(constraintName('actors_check2'), sql`(${t.anonymized} IN (0, 1))`),
      lite.unique(constraintName('actors_uq3')).on(t.partition, t.actor_hash),
      lite.unique(constraintName('actors_uq4')).on(t.partition, t.actor_id),
      index('actors_session').on(t.partition, t.session_id),
      index('actors_parent_session').on(t.partition, t.parent_session_id),
    ],
  );
  const entries = table(
    'entries',
    {
      entry_id: lite.text('entry_id').primaryKey(),
      partition: lite.text('partition').notNull(),
      mutation_key: lite.text('mutation_key').notNull(),
      resource_id: lite.text('resource_id').notNull(),
      previous_resource_id: lite.text('previous_resource_id'),
      actor_id: lite.text('actor_id').notNull(),
      action: lite.text('action').notNull(),
      producer: lite.text('producer').notNull(),
      occurred_at: lite.integer('occurred_at').notNull(),
      revision_ref: lite.text('revision_ref'),
      turn_ref: lite.text('turn_ref'),
    },
    (t) => [
      lite.check(
        constraintName('entries_check0'),
        sql`(${t.action} IN ('create', 'update', 'delete', 'move', 'copy', 'trash', 'restore', 'cancel'))`,
      ),
      lite.unique(constraintName('entries_uq1')).on(t.partition, t.mutation_key, t.resource_id, t.action),
      lite.foreignKey({
        name: constraintName('entries_fk2'),
        columns: [t.partition, t.resource_id],
        foreignColumns: [resources.partition, resources.resource_id],
      }),
      lite.foreignKey({
        name: constraintName('entries_fk3'),
        columns: [t.partition, t.previous_resource_id],
        foreignColumns: [resources.partition, resources.resource_id],
      }),
      lite.foreignKey({
        name: constraintName('entries_fk4'),
        columns: [t.partition, t.actor_id],
        foreignColumns: [actors.partition, actors.actor_id],
      }),
      index('entries_resource_time').on(
        t.partition,
        t.resource_id,
        sql`${t.occurred_at} DESC`,
        sql`${t.entry_id} DESC`,
      ),
      index('entries_prev_resource_time').on(
        t.partition,
        t.previous_resource_id,
        sql`${t.occurred_at} DESC`,
        sql`${t.entry_id} DESC`,
      ),
      index('entries_occurred_at').on(t.occurred_at, t.entry_id),
    ],
  );
  const purged_sessions = table('purged_sessions', {
    session_id: lite.text('session_id').primaryKey(),
    purged_at: lite.integer('purged_at').notNull(),
  });
  const pending = table('pending', {
    sequence_id: lite.integer('sequence_id').primaryKey({ autoIncrement: true }),
    entry_id: lite.text('entry_id').notNull().unique(constraintName('pending_entry_id_unique')),
    mutation_ref: lite.text('mutation_ref').notNull(),
  });
  return { resources, actors, entries, purged_sessions, pending };
});
