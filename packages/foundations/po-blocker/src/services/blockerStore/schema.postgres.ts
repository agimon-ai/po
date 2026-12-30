import { definePostgresModel } from '@agimon-ai/po-db-postgres/schema';
import { sql } from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';

export const schema = definePostgresModel(({ table, constraintName, index }) => {
  const items = table(
    'items',
    {
      blocker_id: pg.text('blocker_id').primaryKey(),
      revision: pg.integer('revision').notNull(),
      authority_partition: pg.text('authority_partition').notNull(),
      workspace_id: pg.text('workspace_id').notNull(),
      origin_session_id: pg.text('origin_session_id').notNull(),
      position_id: pg.text('position_id'),
      tenure_id: pg.text('tenure_id'),
      request_id: pg.text('request_id').notNull(),
      category: pg.text('category').notNull(),
      action: pg.text('action').notNull(),
      impact: pg.text('impact'),
      decision: pg.text('decision'),
      state: pg.text('state').notNull(),
      policy_id: pg.text('policy_id').notNull(),
      created_at: pg.bigint('created_at', { mode: 'number' }).notNull(),
      escalated_at: pg.bigint('escalated_at', { mode: 'number' }),
      next_retry_at: pg.bigint('next_retry_at', { mode: 'number' }),
      next_escalation_at: pg.bigint('next_escalation_at', { mode: 'number' }),
      purged_at: pg.bigint('purged_at', { mode: 'number' }),
    },
    (t) => [
      pg.unique(constraintName('items_uq0')).on(t.origin_session_id, t.request_id),
      pg.check(constraintName('items_check1'), sql`((${t.position_id} IS NULL) = (${t.tenure_id} IS NULL))`),
      pg.check(
        constraintName('items_check2'),
        sql`(${t.state} IN ('open','recovering','escalated','resolved','cancelled'))`,
      ),
      index('partition').on(t.authority_partition, t.blocker_id),
      index('retry').on(t.next_retry_at),
      index('escalation').on(t.next_escalation_at),
    ],
  );
  const links = table(
    'links',
    {
      blocker_id: pg.text('blocker_id').notNull(),
      entity_kind: pg.text('entity_kind').notNull(),
      entity_key: pg.text('entity_key').notNull(),
      relation: pg.text('relation').notNull(),
      entity_json: pg.text('entity_json').notNull(),
      session_id: pg.text('session_id'),
      retired_at: pg.bigint('retired_at', { mode: 'number' }),
    },
    (t) => [
      pg
        .foreignKey({
          name: constraintName('links_fk0'),
          columns: [t.blocker_id],
          foreignColumns: [items.blocker_id],
        })
        .onDelete('cascade'),
      pg.primaryKey({ name: constraintName('links_pk1'), columns: [t.blocker_id, t.entity_key, t.relation] }),
      index('entity').on(t.entity_key, t.retired_at),
      index('session').on(t.session_id),
    ],
  );
  const attempts = table(
    'attempts',
    {
      blocker_id: pg.text('blocker_id').notNull(),
      attempt_no: pg.integer('attempt_no').notNull(),
      claim_generation: pg.integer('claim_generation').notNull(),
      request_key: pg.text('request_key').notNull(),
      lease_token: pg.text('lease_token').notNull(),
      lease_deadline: pg.bigint('lease_deadline', { mode: 'number' }).notNull(),
      outcome: pg.text('outcome'),
      evidence_refs: pg.text('evidence_refs'),
    },
    (t) => [
      pg
        .foreignKey({
          name: constraintName('attempts_fk0'),
          columns: [t.blocker_id],
          foreignColumns: [items.blocker_id],
        })
        .onDelete('cascade'),
      pg.primaryKey({ name: constraintName('attempts_pk1'), columns: [t.blocker_id, t.attempt_no] }),
      pg.unique(constraintName('attempts_uq2')).on(t.request_key),
      pg.check(constraintName('attempts_check3'), sql`(length(${t.evidence_refs})<=4096)`),
    ],
  );
  const events = table(
    'events',
    {
      event_id: pg.text('event_id').primaryKey(),
      blocker_id: pg.text('blocker_id').notNull(),
      revision: pg.integer('revision').notNull(),
      event_type: pg.text('event_type').notNull(),
      actor: pg.text('actor').notNull(),
      timestamp: pg.bigint('timestamp', { mode: 'number' }).notNull(),
      payload: pg.text('payload'),
    },
    (t) => [
      pg
        .foreignKey({
          name: constraintName('events_fk0'),
          columns: [t.blocker_id],
          foreignColumns: [items.blocker_id],
        })
        .onDelete('cascade'),
      pg.unique(constraintName('events_uq1')).on(t.blocker_id, t.revision),
      pg.check(constraintName('events_check2'), sql`(length(${t.payload})<=4096)`),
    ],
  );
  const resumptions = table(
    'resumptions',
    {
      delivery_key: pg.text('delivery_key').primaryKey(),
      blocker_id: pg.text('blocker_id').notNull(),
      resolution_gen: pg.integer('resolution_gen').notNull(),
      workspace_id: pg.text('workspace_id').notNull(),
      session_id: pg.text('session_id').notNull(),
      admission_receipt: pg.text('admission_receipt'),
      state: pg.text('state').notNull(),
      retry_count: pg.integer('retry_count').notNull(),
      next_retry_at: pg.bigint('next_retry_at', { mode: 'number' }),
    },
    (t) => [
      pg
        .foreignKey({
          name: constraintName('resumptions_fk0'),
          columns: [t.blocker_id],
          foreignColumns: [items.blocker_id],
        })
        .onDelete('cascade'),
      pg.unique(constraintName('resumptions_uq1')).on(t.blocker_id, t.resolution_gen, t.workspace_id, t.session_id),
      index('delivery').on(t.state, t.next_retry_at),
    ],
  );
  const policies = table(
    'policies',
    {
      policy_id: pg.text('policy_id').primaryKey(),
      category: pg.text('category').notNull(),
      version: pg.integer('version').notNull(),
      first_retry_ms: pg.integer('first_retry_ms').notNull(),
      escalation_ms: pg.integer('escalation_ms').notNull(),
      attempt_cap: pg.integer('attempt_cap').notNull(),
      backoff_factor: pg.integer('backoff_factor').notNull(),
      max_retry_ms: pg.integer('max_retry_ms').notNull(),
      jitter_percent: pg.integer('jitter_percent').notNull(),
    },
    (t) => [pg.unique(constraintName('policies_uq0')).on(t.category, t.version)],
  );
  const source = table('source', {
    id: pg.integer('id').primaryKey(),
    revision: pg.bigint('revision', { mode: 'number' }).notNull(),
  });
  return { items, links, attempts, events, resumptions, policies, source };
});
