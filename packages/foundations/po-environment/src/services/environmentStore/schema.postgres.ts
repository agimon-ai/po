import { definePostgresModel } from '@agimon-ai/po-db-postgres/schema';
import { sql } from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';

export const schema = definePostgresModel(
  ({ table, index, constraintName }) => {
    const state = table(
      'state',
      {
        id: pg.bigint('id', { mode: 'number' }).primaryKey(),
        revision: pg.bigint('revision', { mode: 'number' }).notNull(),
        sequence: pg.bigint('sequence', { mode: 'number' }).notNull(),
        default_generation: pg.bigint('default_generation', { mode: 'number' }).notNull(),
        document: pg.text('document').notNull(),
      },
      (t) => [
        pg.check(constraintName('state_id'), sql`${t.id} = 1`),
        pg.check(
          constraintName('state_document'),
          sql`(${t.document}::jsonb -> 'version') IS NOT DISTINCT FROM '2'::jsonb`,
        ),
      ],
    );
    const session = table('session', {
      session_id: pg.text('session_id').primaryKey(),
      profile_id: pg.text('profile_id'),
      generation: pg.bigint('generation', { mode: 'number' }).notNull(),
    });
    const setting = table(
      'setting',
      {
        profile_id: pg.text('profile_id').notNull(),
        caller: pg.text('caller').notNull(),
        key: pg.text('key').notNull(),
        payload: pg.text('payload'),
        revision: pg.bigint('revision', { mode: 'number' }).notNull(),
      },
      (t) => [
        pg.check(constraintName('setting_revision'), sql`${t.revision} > 0`),
        pg.primaryKey({ name: constraintName('setting_pk'), columns: [t.profile_id, t.caller, t.key] }),
      ],
    );
    const switches = table(
      'switch',
      {
        session_id: pg.text('session_id').notNull(),
        request_id: pg.text('request_id').notNull(),
        profile_id: pg.text('profile_id'),
        expected_generation: pg.bigint('expected_generation', { mode: 'number' }).notNull(),
        generation: pg.bigint('generation', { mode: 'number' }).notNull(),
      },
      (t) => [pg.primaryKey({ name: constraintName('switch_pk'), columns: [t.session_id, t.request_id] })],
    );
    const grant = table(
      'grant',
      {
        rowid: pg.bigint('rowid', { mode: 'number' }).generatedAlwaysAsIdentity().unique(constraintName('grant_rowid')),
        requestId: pg.text('request_id').primaryKey(),
        hostId: pg.text('host_id').notNull(),
        workspaceId: pg.text('workspace_id').notNull(),
        sessionId: pg.text('session_id').notNull(),
        caller: pg.text('caller').notNull(),
        generation: pg.bigint('generation', { mode: 'number' }).notNull(),
        targetId: pg.text('target_id').notNull(),
        sourceId: pg.text('source_id').notNull(),
        holderId: pg.text('holder_id').notNull(),
        namespace: pg.text('namespace').notNull(),
        key: pg.text('key').notNull(),
        purpose: pg.text('purpose').notNull(),
        destination: pg.text('destination').notNull(),
        expiresAt: pg.bigint('expires_at', { mode: 'number' }).notNull(),
        revision: pg.bigint('revision', { mode: 'number' }).notNull(),
        state: pg.text('state').notNull().$type<'pending' | 'active' | 'denied' | 'revoked'>(),
      },
      (t) => [
        pg.check(constraintName('grant_state'), sql`${t.state} IN ('pending','active','denied','revoked')`),
        index('grant_lookup').on(t.sessionId, t.caller, t.state, t.expiresAt),
      ],
    );
    const host = table(
      'host',
      {
        id: pg.integer('id').primaryKey(),
        identity: pg.text('identity').notNull(),
      },
      (t) => [pg.check(constraintName('host_id'), sql`${t.id}=1`)],
    );
    return { state, session, setting, switches, grant, host };
  },
  {
    postgresOnlyColumns: ['grant.rowid'],
    extensions: (prefix) => [`INSERT INTO ${prefix}_host VALUES (1,replace(gen_random_uuid()::text,'-',''))`],
  },
);
