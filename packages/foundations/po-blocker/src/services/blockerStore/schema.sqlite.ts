import { defineSqliteModel } from '@agimon-ai/po-db-sqlite/schema';
import { sql } from 'drizzle-orm';
import * as lite from 'drizzle-orm/sqlite-core';

export const schema = defineSqliteModel(
  ({ table, constraintName, index }) => {
    const items = table(
      'items',
      {
        blocker_id: lite.text('blocker_id').primaryKey(),
        revision: lite.integer('revision').notNull(),
        authority_partition: lite.text('authority_partition').notNull(),
        workspace_id: lite.text('workspace_id').notNull(),
        origin_session_id: lite.text('origin_session_id').notNull(),
        position_id: lite.text('position_id'),
        tenure_id: lite.text('tenure_id'),
        request_id: lite.text('request_id').notNull(),
        category: lite.text('category').notNull(),
        action: lite.text('action').notNull(),
        impact: lite.text('impact'),
        decision: lite.text('decision'),
        state: lite.text('state').notNull(),
        policy_id: lite.text('policy_id').notNull(),
        created_at: lite.integer('created_at').notNull(),
        escalated_at: lite.integer('escalated_at'),
        next_retry_at: lite.integer('next_retry_at'),
        next_escalation_at: lite.integer('next_escalation_at'),
        purged_at: lite.integer('purged_at'),
      },
      (t) => [
        lite.unique(constraintName('items_uq0')).on(t.origin_session_id, t.request_id),
        lite.check(constraintName('items_check1'), sql`((${t.position_id} IS NULL) = (${t.tenure_id} IS NULL))`),
        lite.check(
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
        blocker_id: lite.text('blocker_id').notNull(),
        entity_kind: lite.text('entity_kind').notNull(),
        entity_key: lite.text('entity_key').notNull(),
        relation: lite.text('relation').notNull(),
        entity_json: lite.text('entity_json').notNull(),
        session_id: lite.text('session_id'),
        retired_at: lite.integer('retired_at'),
      },
      (t) => [
        lite
          .foreignKey({
            name: constraintName('links_fk0'),
            columns: [t.blocker_id],
            foreignColumns: [items.blocker_id],
          })
          .onDelete('cascade'),
        lite.primaryKey({ name: constraintName('links_pk1'), columns: [t.blocker_id, t.entity_key, t.relation] }),
        index('entity').on(t.entity_key, t.retired_at),
        index('session').on(t.session_id),
      ],
    );
    const attempts = table(
      'attempts',
      {
        blocker_id: lite.text('blocker_id').notNull(),
        attempt_no: lite.integer('attempt_no').notNull(),
        claim_generation: lite.integer('claim_generation').notNull(),
        request_key: lite.text('request_key').notNull(),
        lease_token: lite.text('lease_token').notNull(),
        lease_deadline: lite.integer('lease_deadline').notNull(),
        outcome: lite.text('outcome'),
        evidence_refs: lite.text('evidence_refs'),
      },
      (t) => [
        lite
          .foreignKey({
            name: constraintName('attempts_fk0'),
            columns: [t.blocker_id],
            foreignColumns: [items.blocker_id],
          })
          .onDelete('cascade'),
        lite.primaryKey({ name: constraintName('attempts_pk1'), columns: [t.blocker_id, t.attempt_no] }),
        lite.unique(constraintName('attempts_uq2')).on(t.request_key),
        lite.check(constraintName('attempts_check3'), sql`(length(${t.evidence_refs})<=4096)`),
      ],
    );
    const events = table(
      'events',
      {
        event_id: lite.text('event_id').primaryKey(),
        blocker_id: lite.text('blocker_id').notNull(),
        revision: lite.integer('revision').notNull(),
        event_type: lite.text('event_type').notNull(),
        actor: lite.text('actor').notNull(),
        timestamp: lite.integer('timestamp').notNull(),
        payload: lite.text('payload'),
      },
      (t) => [
        lite
          .foreignKey({
            name: constraintName('events_fk0'),
            columns: [t.blocker_id],
            foreignColumns: [items.blocker_id],
          })
          .onDelete('cascade'),
        lite.unique(constraintName('events_uq1')).on(t.blocker_id, t.revision),
        lite.check(constraintName('events_check2'), sql`(length(${t.payload})<=4096)`),
      ],
    );
    const resumptions = table(
      'resumptions',
      {
        delivery_key: lite.text('delivery_key').primaryKey(),
        blocker_id: lite.text('blocker_id').notNull(),
        resolution_gen: lite.integer('resolution_gen').notNull(),
        workspace_id: lite.text('workspace_id').notNull(),
        session_id: lite.text('session_id').notNull(),
        admission_receipt: lite.text('admission_receipt'),
        state: lite.text('state').notNull(),
        retry_count: lite.integer('retry_count').notNull(),
        next_retry_at: lite.integer('next_retry_at'),
      },
      (t) => [
        lite
          .foreignKey({
            name: constraintName('resumptions_fk0'),
            columns: [t.blocker_id],
            foreignColumns: [items.blocker_id],
          })
          .onDelete('cascade'),
        lite.unique(constraintName('resumptions_uq1')).on(t.blocker_id, t.resolution_gen, t.workspace_id, t.session_id),
        index('delivery').on(t.state, t.next_retry_at),
      ],
    );
    const policies = table(
      'policies',
      {
        policy_id: lite.text('policy_id').primaryKey(),
        category: lite.text('category').notNull(),
        version: lite.integer('version').notNull(),
        first_retry_ms: lite.integer('first_retry_ms').notNull(),
        escalation_ms: lite.integer('escalation_ms').notNull(),
        attempt_cap: lite.integer('attempt_cap').notNull(),
        backoff_factor: lite.integer('backoff_factor').notNull(),
        max_retry_ms: lite.integer('max_retry_ms').notNull(),
        jitter_percent: lite.integer('jitter_percent').notNull(),
      },
      (t) => [lite.unique(constraintName('policies_uq0')).on(t.category, t.version)],
    );
    const source = table('source', {
      id: lite.integer('id').primaryKey(),
      revision: lite.integer('revision').notNull(),
    });
    return { items, links, attempts, events, resumptions, policies, source };
  },
  { explicitOnInsert: ['source.id'] },
);
