import { definePostgresModel } from '@agimon-ai/po-db-postgres/schema';
import { sql } from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';

export const schema = definePostgresModel(({ table, constraintName, index }) => {
  const records = table(
    'records',
    {
      position: pg.bigserial('position', { mode: 'number' }).primaryKey(),
      id: pg.text('id').notNull().unique(constraintName('records_id_unique')),
      session_id: pg.text('session_id').notNull(),
      tool_call_id: pg.text('tool_call_id').notNull(),
      questions_json: pg.text('questions_json').notNull(),
      state: pg.text('state', { enum: ['pending', 'answered', 'declined', 'withdrawn', 'expired'] }).notNull(),
      revision: pg.integer('revision').notNull(),
      created_at: pg.bigint('created_at', { mode: 'number' }).notNull(),
      expires_at: pg.bigint('expires_at', { mode: 'number' }).notNull(),
      finished_at: pg.bigint('finished_at', { mode: 'number' }),
      result_json: pg.text('result_json'),
      delivered_at: pg.bigint('delivered_at', { mode: 'number' }),
    },
    (t) => [
      pg.check(
        constraintName('records_check0'),
        sql`(${t.state} IN ('pending','answered','declined','withdrawn','expired'))`,
      ),
      index('deadline').on(t.state, t.expires_at),
      index('session').on(t.session_id, t.state),
    ],
  );
  const blockers = table(
    'blockers',
    {
      blocker_id: pg.text('blocker_id').primaryKey(),
      revision: pg.integer('revision').notNull(),
      session_id: pg.text('session_id').notNull(),
      request_id: pg.text('request_id').notNull(),
      author_position_id: pg.text('author_position_id'),
      author_tenure: pg.integer('author_tenure'),
      action: pg.text('action').notNull(),
      impact: pg.text('impact'),
      tried_json: pg.text('tried_json').notNull(),
      evidence: pg.text('evidence'),
      decision_needed: pg.text('decision_needed').notNull(),
      questions_json: pg.text('questions_json').notNull(),
      objective_owner_type: pg.text('objective_owner_type', { enum: ['organization', 'workspace', 'position'] }),
      objective_owner_id: pg.text('objective_owner_id'),
      objective_id: pg.text('objective_id'),
      objective_revision: pg.integer('objective_revision'),
      state: pg.text('state', { enum: ['open', 'answered', 'declined', 'withdrawn', 'closed'] }).notNull(),
      outcome_by: pg.text('outcome_by'),
      outcome_json: pg.text('outcome_json'),
      finished_at: pg.bigint('finished_at', { mode: 'number' }),
      delivered_at: pg.bigint('delivered_at', { mode: 'number' }),
      created_at: pg.bigint('created_at', { mode: 'number' }).notNull(),
      updated_at: pg.bigint('updated_at', { mode: 'number' }).notNull(),
    },
    (t) => [
      pg.check(
        constraintName('blockers_check0'),
        sql`(${t.objective_owner_type} IN ('organization', 'workspace', 'position'))`,
      ),
      pg.check(
        constraintName('blockers_check1'),
        sql`(${t.state} IN ('open', 'answered', 'declined', 'withdrawn', 'closed'))`,
      ),
      pg.unique(constraintName('blockers_uq2')).on(t.session_id, t.request_id),
      pg.check(
        constraintName('blockers_check3'),
        sql`((${t.author_position_id} IS NULL) = (${t.author_tenure} IS NULL))`,
      ),
      pg.check(constraintName('blockers_check4'), sql`((${t.state} = 'open') = (${t.finished_at} IS NULL))`),
      pg.check(constraintName('blockers_check5'), sql`((${t.state} = 'open') = (${t.outcome_by} IS NULL))`),
      pg.check(constraintName('blockers_check6'), sql`(${t.delivered_at} IS NULL OR ${t.finished_at} IS NOT NULL)`),
      pg.check(
        constraintName('blockers_check7'),
        sql`((${t.objective_id} IS NULL) = (${t.objective_owner_type} IS NULL))`,
      ),
      pg.check(
        constraintName('blockers_check8'),
        sql`((${t.objective_id} IS NULL) = (${t.objective_owner_id} IS NULL))`,
      ),
      pg.check(
        constraintName('blockers_check9'),
        sql`((${t.objective_id} IS NULL) = (${t.objective_revision} IS NULL))`,
      ),
      index('blockers_open')
        .on(t.author_position_id)
        .where(sql`${t.state} = 'open'`),
      index('blockers_undelivered')
        .on(t.session_id)
        .where(sql`${t.finished_at} IS NOT NULL AND ${t.delivered_at} IS NULL`),
    ],
  );
  const blocker_sends = table(
    'blocker_sends',
    {
      blocker_id: pg.text('blocker_id').notNull(),
      send_number: pg.integer('send_number').notNull(),
      blocker_revision: pg.integer('blocker_revision').notNull(),
      asked_position_id: pg.text('asked_position_id'),
      asked_tenure: pg.integer('asked_tenure'),
      asked_at: pg.bigint('asked_at', { mode: 'number' }).notNull(),
      moves_up_at: pg.bigint('moves_up_at', { mode: 'number' }),
    },
    (t) => [
      pg.foreignKey({
        name: constraintName('blocker_sends_fk0'),
        columns: [t.blocker_id],
        foreignColumns: [blockers.blocker_id],
      }),
      pg.primaryKey({ name: constraintName('blocker_sends_pk1'), columns: [t.blocker_id, t.send_number] }),
      pg.check(
        constraintName('blocker_sends_check2'),
        sql`((${t.asked_position_id} IS NULL) = (${t.asked_tenure} IS NULL))`,
      ),
      pg.check(
        constraintName('blocker_sends_check3'),
        sql`(${t.asked_position_id} IS NOT NULL OR ${t.moves_up_at} IS NULL)`,
      ),
      index('blocker_asked').on(t.asked_position_id),
    ],
  );
  return { records, blockers, blocker_sends };
});
