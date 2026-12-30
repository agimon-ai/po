import { defineSqliteModel } from '@agimon-ai/po-db-sqlite/schema';
import { sql } from 'drizzle-orm';
import * as lite from 'drizzle-orm/sqlite-core';

export const schema = defineSqliteModel(({ table, constraintName, index }) => {
  const records = table(
    'records',
    {
      position: lite.integer('position').primaryKey({ autoIncrement: true }),
      id: lite.text('id').notNull().unique(constraintName('records_id_unique')),
      session_id: lite.text('session_id').notNull(),
      tool_call_id: lite.text('tool_call_id').notNull(),
      questions_json: lite.text('questions_json').notNull(),
      state: lite.text('state', { enum: ['pending', 'answered', 'declined', 'withdrawn', 'expired'] }).notNull(),
      revision: lite.integer('revision').notNull(),
      created_at: lite.integer('created_at').notNull(),
      expires_at: lite.integer('expires_at').notNull(),
      finished_at: lite.integer('finished_at'),
      result_json: lite.text('result_json'),
      delivered_at: lite.integer('delivered_at'),
    },
    (t) => [
      lite.check(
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
      blocker_id: lite.text('blocker_id').primaryKey(),
      revision: lite.integer('revision').notNull(),
      session_id: lite.text('session_id').notNull(),
      request_id: lite.text('request_id').notNull(),
      author_position_id: lite.text('author_position_id'),
      author_tenure: lite.integer('author_tenure'),
      action: lite.text('action').notNull(),
      impact: lite.text('impact'),
      tried_json: lite.text('tried_json').notNull(),
      evidence: lite.text('evidence'),
      decision_needed: lite.text('decision_needed').notNull(),
      questions_json: lite.text('questions_json').notNull(),
      objective_owner_type: lite.text('objective_owner_type', { enum: ['organization', 'workspace', 'position'] }),
      objective_owner_id: lite.text('objective_owner_id'),
      objective_id: lite.text('objective_id'),
      objective_revision: lite.integer('objective_revision'),
      state: lite.text('state', { enum: ['open', 'answered', 'declined', 'withdrawn', 'closed'] }).notNull(),
      outcome_by: lite.text('outcome_by'),
      outcome_json: lite.text('outcome_json'),
      finished_at: lite.integer('finished_at'),
      delivered_at: lite.integer('delivered_at'),
      created_at: lite.integer('created_at').notNull(),
      updated_at: lite.integer('updated_at').notNull(),
    },
    (t) => [
      lite.check(
        constraintName('blockers_check0'),
        sql`(${t.objective_owner_type} IN ('organization', 'workspace', 'position'))`,
      ),
      lite.check(
        constraintName('blockers_check1'),
        sql`(${t.state} IN ('open', 'answered', 'declined', 'withdrawn', 'closed'))`,
      ),
      lite.unique(constraintName('blockers_uq2')).on(t.session_id, t.request_id),
      lite.check(
        constraintName('blockers_check3'),
        sql`((${t.author_position_id} IS NULL) = (${t.author_tenure} IS NULL))`,
      ),
      lite.check(constraintName('blockers_check4'), sql`((${t.state} = 'open') = (${t.finished_at} IS NULL))`),
      lite.check(constraintName('blockers_check5'), sql`((${t.state} = 'open') = (${t.outcome_by} IS NULL))`),
      lite.check(constraintName('blockers_check6'), sql`(${t.delivered_at} IS NULL OR ${t.finished_at} IS NOT NULL)`),
      lite.check(
        constraintName('blockers_check7'),
        sql`((${t.objective_id} IS NULL) = (${t.objective_owner_type} IS NULL))`,
      ),
      lite.check(
        constraintName('blockers_check8'),
        sql`((${t.objective_id} IS NULL) = (${t.objective_owner_id} IS NULL))`,
      ),
      lite.check(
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
      blocker_id: lite.text('blocker_id').notNull(),
      send_number: lite.integer('send_number').notNull(),
      blocker_revision: lite.integer('blocker_revision').notNull(),
      asked_position_id: lite.text('asked_position_id'),
      asked_tenure: lite.integer('asked_tenure'),
      asked_at: lite.integer('asked_at').notNull(),
      moves_up_at: lite.integer('moves_up_at'),
    },
    (t) => [
      lite.foreignKey({
        name: constraintName('blocker_sends_fk0'),
        columns: [t.blocker_id],
        foreignColumns: [blockers.blocker_id],
      }),
      lite.primaryKey({ name: constraintName('blocker_sends_pk1'), columns: [t.blocker_id, t.send_number] }),
      lite.check(
        constraintName('blocker_sends_check2'),
        sql`((${t.asked_position_id} IS NULL) = (${t.asked_tenure} IS NULL))`,
      ),
      lite.check(
        constraintName('blocker_sends_check3'),
        sql`(${t.asked_position_id} IS NOT NULL OR ${t.moves_up_at} IS NULL)`,
      ),
      index('blocker_asked').on(t.asked_position_id),
    ],
  );
  return { records, blockers, blocker_sends };
});
