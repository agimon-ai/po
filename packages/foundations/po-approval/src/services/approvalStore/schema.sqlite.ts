import { defineSqliteModel } from '@agimon-ai/po-db-sqlite/schema';
import { sql } from 'drizzle-orm';
import * as lite from 'drizzle-orm/sqlite-core';

export const schema = defineSqliteModel(({ table, index, uniqueIndex, constraintName }) => {
  const requests = table(
    'requests',
    {
      id: lite.text('id').primaryKey(),
      session_id: lite.text('session_id').notNull(),
      tool_call_id: lite.text('tool_call_id').notNull(),
      kind: lite.text('kind').notNull().$type<'tool' | 'member' | 'grant' | 'escalation' | 'review'>(),
      name: lite.text('name').notNull(),
      requirement: lite.text('requirement').notNull().$type<'ask' | 'human'>(),
      description_json: lite.text('description_json').notNull(),
      input_json: lite.text('input_json'),
      argument_format: lite.text('argument_format').$type<'positional'>(),
      state: lite
        .text('state')
        .notNull()
        .$type<
          | 'pending'
          | 'approved'
          | 'running'
          | 'succeeded'
          | 'failed'
          | 'denied'
          | 'withdrawn'
          | 'cancelled'
          | 'interrupted'
        >(),
      reason: lite.text('reason'),
      result_json: lite.text('result_json'),
      revision: lite.integer('revision').notNull(),
      created_at: lite.integer('created_at').notNull(),
      decided_at: lite.integer('decided_at'),
      finished_at: lite.integer('finished_at'),
      delivered_at: lite.integer('delivered_at'),
      feedback: lite.text('feedback'),
      approver_workspace_id: lite.text('approver_workspace_id'),
      approver_incumbent_session_id: lite.text('approver_incumbent_session_id'),
      authority_grant_id: lite.text('authority_grant_id'),
      authority_grant_revision: lite.integer('authority_grant_revision'),
      decision_mode: lite.text('decision_mode'),
      decided_by: lite.text('decided_by'),
      content_digest: lite.text('content_digest'),
      artifact_pins_json: lite.text('artifact_pins_json'),
      idempotency_key: lite.text('idempotency_key'),
      origin_workspace_id: lite.text('origin_workspace_id'),
      coordinator_workspace_id: lite.text('coordinator_workspace_id'),
      delegation_authority_epoch: lite.integer('delegation_authority_epoch'),
      coordination_revision: lite.integer('coordination_revision'),
      quarantined: lite.integer('quarantined'),
      conflict_key: lite.text('conflict_key'),
      correlation_id: lite.text('correlation_id'),
      decided_channel: lite.text('decided_channel').$type<'phone' | 'web' | 'voice'>(),
      review_binding_json: lite.text('review_binding_json'),
    },
    (t) => [
      lite.check(
        constraintName('requests_kind'),
        sql`${t.kind} IN ('tool', 'member', 'grant', 'escalation', 'review')`,
      ),
      lite.check(constraintName('requests_requirement'), sql`${t.requirement} IN ('ask', 'human')`),
      lite.check(constraintName('requests_argument_format'), sql`${t.argument_format} = 'positional'`),
      lite.check(
        constraintName('requests_state'),
        sql`${t.state} IN ('pending', 'approved', 'running', 'succeeded', 'failed', 'denied', 'withdrawn', 'cancelled', 'interrupted')`,
      ),
      index('requests_session_state').on(t.session_id, t.state),
      index('requests_session_idempotency')
        .on(t.session_id, t.idempotency_key)
        .where(sql`idempotency_key IS NOT NULL`),
      uniqueIndex('requests_session_pending_conflict')
        .on(t.session_id, t.conflict_key)
        .where(sql`state = 'pending' AND conflict_key IS NOT NULL`),
      index('requests_session_correlation').on(t.session_id, t.correlation_id),
    ],
  );
  const hook_grants = table(
    'hook_grants',
    {
      approval_id: lite.text('approval_id').primaryKey(),
      session_id: lite.text('session_id').notNull(),
      owner: lite.text('owner').notNull(),
      operation_kind: lite.text('operation_kind').notNull(),
      operation_name: lite.text('operation_name').notNull(),
      pin: lite.text('pin').notNull(),
      caller: lite.text('caller'),
      expires_at: lite.integer('expires_at').notNull(),
      state: lite.text('state').notNull().$type<'minted' | 'spent' | 'expired'>(),
      created_at: lite.integer('created_at').notNull(),
      spent_at: lite.integer('spent_at'),
    },
    (t) => [
      lite.check(constraintName('hook_grants_state'), sql`${t.state} IN ('minted', 'spent', 'expired')`),
      index('hook_grants_lookup').on(t.session_id, t.owner, t.operation_name, t.pin, t.state, t.expires_at),
      index('hook_grants_minted')
        .on(t.session_id, t.expires_at)
        .where(sql`state='minted'`),
    ],
  );
  const review_receipts = table(
    'review_receipts',
    {
      approval_id: lite.text('approval_id').primaryKey(),
      session_id: lite.text('session_id').notNull(),
      owner: lite.text('owner').notNull(),
      purpose: lite.text('purpose').notNull(),
      target_hash: lite.text('target_hash').notNull(),
      content_hash: lite.text('content_hash').notNull(),
      review_digest: lite.text('review_digest').notNull(),
      policy_revision: lite.text('policy_revision').notNull(),
      binding_version: lite.integer('binding_version').notNull(),
      decision: lite.text('decision').notNull().$type<'approved' | 'denied'>(),
      decided_by: lite.text('decided_by').notNull(),
      decided_channel: lite.text('decided_channel').notNull(),
      decided_at: lite.integer('decided_at').notNull(),
      expires_at: lite.integer('expires_at').notNull(),
      revoked_at: lite.integer('revoked_at'),
      revoked_by: lite.text('revoked_by'),
      feedback: lite.text('feedback'),
      revision: lite.integer('revision').notNull(),
    },
    (t) => [
      lite.foreignKey({
        name: constraintName('receipts_request'),
        columns: [t.approval_id],
        foreignColumns: [requests.id],
      }),
      lite.check(constraintName('review_receipts_decision'), sql`${t.decision} IN ('approved', 'denied')`),
      index('review_receipts_lookup').on(t.session_id, t.owner, t.purpose, t.target_hash, t.review_digest),
      uniqueIndex('review_receipts_active')
        .on(t.session_id, t.owner, t.purpose, t.target_hash, t.review_digest)
        .where(sql`revoked_at IS NULL`),
    ],
  );
  return { requests, hook_grants, review_receipts };
});
