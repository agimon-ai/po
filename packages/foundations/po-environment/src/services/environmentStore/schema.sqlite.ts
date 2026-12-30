import { defineSqliteModel } from '@agimon-ai/po-db-sqlite/schema';
import { sql } from 'drizzle-orm';
import * as lite from 'drizzle-orm/sqlite-core';

export const schema = defineSqliteModel(
  ({ table, index, constraintName }) => {
    const state = table(
      'state',
      {
        id: lite.integer('id').primaryKey(),
        revision: lite.integer('revision').notNull(),
        sequence: lite.integer('sequence').notNull(),
        default_generation: lite.integer('default_generation').notNull(),
        document: lite.text('document').notNull(),
      },
      (t) => [lite.check(constraintName('state_id'), sql`${t.id} = 1`)],
    );
    const session = table('session', {
      session_id: lite.text('session_id').primaryKey(),
      profile_id: lite.text('profile_id'),
      generation: lite.integer('generation').notNull(),
    });
    const setting = table(
      'setting',
      {
        profile_id: lite.text('profile_id').notNull(),
        caller: lite.text('caller').notNull(),
        key: lite.text('key').notNull(),
        payload: lite.text('payload'),
        revision: lite.integer('revision').notNull(),
      },
      (t) => [
        lite.check(constraintName('setting_revision'), sql`${t.revision} > 0`),
        lite.primaryKey({ name: constraintName('setting_pk'), columns: [t.profile_id, t.caller, t.key] }),
      ],
    );
    const switches = table(
      'switch',
      {
        session_id: lite.text('session_id').notNull(),
        request_id: lite.text('request_id').notNull(),
        profile_id: lite.text('profile_id'),
        expected_generation: lite.integer('expected_generation').notNull(),
        generation: lite.integer('generation').notNull(),
      },
      (t) => [lite.primaryKey({ name: constraintName('switch_pk'), columns: [t.session_id, t.request_id] })],
    );
    const grant = table(
      'grant',
      {
        requestId: lite.text('request_id').primaryKey(),
        hostId: lite.text('host_id').notNull(),
        workspaceId: lite.text('workspace_id').notNull(),
        sessionId: lite.text('session_id').notNull(),
        caller: lite.text('caller').notNull(),
        generation: lite.integer('generation').notNull(),
        targetId: lite.text('target_id').notNull(),
        sourceId: lite.text('source_id').notNull(),
        holderId: lite.text('holder_id').notNull(),
        namespace: lite.text('namespace').notNull(),
        key: lite.text('key').notNull(),
        purpose: lite.text('purpose').notNull(),
        destination: lite.text('destination').notNull(),
        expiresAt: lite.integer('expires_at').notNull(),
        revision: lite.integer('revision').notNull(),
        state: lite.text('state').notNull().$type<'pending' | 'active' | 'denied' | 'revoked'>(),
      },
      (t) => [
        lite.check(constraintName('grant_state'), sql`${t.state} IN ('pending','active','denied','revoked')`),
        index('grant_lookup').on(t.sessionId, t.caller, t.state, t.expiresAt),
      ],
    );
    const host = table(
      'host',
      {
        id: lite.integer('id').primaryKey(),
        identity: lite.text('identity').notNull(),
      },
      (t) => [lite.check(constraintName('host_id'), sql`${t.id}=1`)],
    );
    return { state, session, setting, switches, grant, host };
  },
  {
    explicitOnInsert: ['state.id', 'host.id'],
    extensions: (prefix) => [
      ...['INSERT', 'UPDATE OF document'].map(
        (event, i) =>
          `CREATE TRIGGER ${prefix}_format_${i} BEFORE ${event} ON ${prefix}_state WHEN json_extract(NEW.document, '$.version') IS NOT 2 BEGIN SELECT RAISE(ABORT, 'Unsupported environment format'); END`,
      ),
      `INSERT INTO ${prefix}_host VALUES (1,lower(hex(randomblob(16))))`,
    ],
  },
);
