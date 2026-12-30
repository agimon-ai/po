import { definePostgresModel } from '@agimon-ai/po-db-postgres/schema';
import { sql } from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';

export const schema = definePostgresModel(
  ({ table, index, uniqueIndex, constraintName }) => {
    const requests = table(
      'requests',
      {
        rowid: pg
          .bigint('rowid', { mode: 'number' })
          .generatedAlwaysAsIdentity()
          .unique(constraintName('requests_rowid')),
        id: pg.text('id').primaryKey(),
        session_id: pg.text('session_id').notNull(),
        tool_call_id: pg.text('tool_call_id').notNull(),
        kind: pg.text('kind').notNull().$type<'tool' | 'member' | 'grant' | 'escalation' | 'review'>(),
        name: pg.text('name').notNull(),
        requirement: pg.text('requirement').notNull().$type<'ask' | 'human'>(),
        description_json: pg.text('description_json').notNull(),
        input_json: pg.text('input_json'),
        argument_format: pg.text('argument_format').$type<'positional'>(),
        state: pg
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
        reason: pg.text('reason'),
        result_json: pg.text('result_json'),
        revision: pg.bigint('revision', { mode: 'number' }).notNull(),
        created_at: pg.bigint('created_at', { mode: 'number' }).notNull(),
        decided_at: pg.bigint('decided_at', { mode: 'number' }),
        finished_at: pg.bigint('finished_at', { mode: 'number' }),
        delivered_at: pg.bigint('delivered_at', { mode: 'number' }),
        feedback: pg.text('feedback'),
        approver_workspace_id: pg.text('approver_workspace_id'),
        approver_incumbent_session_id: pg.text('approver_incumbent_session_id'),
        authority_grant_id: pg.text('authority_grant_id'),
        authority_grant_revision: pg.bigint('authority_grant_revision', { mode: 'number' }),
        decision_mode: pg.text('decision_mode'),
        decided_by: pg.text('decided_by'),
        content_digest: pg.text('content_digest'),
        artifact_pins_json: pg.text('artifact_pins_json'),
        idempotency_key: pg.text('idempotency_key'),
        origin_workspace_id: pg.text('origin_workspace_id'),
        coordinator_workspace_id: pg.text('coordinator_workspace_id'),
        delegation_authority_epoch: pg.bigint('delegation_authority_epoch', { mode: 'number' }),
        coordination_revision: pg.bigint('coordination_revision', { mode: 'number' }),
        quarantined: pg.bigint('quarantined', { mode: 'number' }),
        conflict_key: pg.text('conflict_key'),
        correlation_id: pg.text('correlation_id'),
        decided_channel: pg.text('decided_channel').$type<'phone' | 'web' | 'voice'>(),
        review_binding_json: pg.text('review_binding_json'),
      },
      (t) => [
        pg.check(
          constraintName('requests_kind'),
          sql`${t.kind} IN ('tool', 'member', 'grant', 'escalation', 'review')`,
        ),
        pg.check(constraintName('requests_requirement'), sql`${t.requirement} IN ('ask', 'human')`),
        pg.check(constraintName('requests_argument_format'), sql`${t.argument_format} = 'positional'`),
        pg.check(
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
        rowid: pg
          .bigint('rowid', { mode: 'number' })
          .generatedAlwaysAsIdentity()
          .unique(constraintName('hook_grants_rowid')),
        approval_id: pg.text('approval_id').primaryKey(),
        session_id: pg.text('session_id').notNull(),
        owner: pg.text('owner').notNull(),
        operation_kind: pg.text('operation_kind').notNull(),
        operation_name: pg.text('operation_name').notNull(),
        pin: pg.text('pin').notNull(),
        caller: pg.text('caller'),
        expires_at: pg.bigint('expires_at', { mode: 'number' }).notNull(),
        state: pg.text('state').notNull().$type<'minted' | 'spent' | 'expired'>(),
        created_at: pg.bigint('created_at', { mode: 'number' }).notNull(),
        spent_at: pg.bigint('spent_at', { mode: 'number' }),
      },
      (t) => [
        pg.check(constraintName('hook_grants_state'), sql`${t.state} IN ('minted', 'spent', 'expired')`),
        index('hook_grants_lookup').on(t.session_id, t.owner, t.operation_name, t.pin, t.state, t.expires_at),
        index('hook_grants_minted')
          .on(t.session_id, t.expires_at)
          .where(sql`state='minted'`),
      ],
    );
    const review_receipts = table(
      'review_receipts',
      {
        rowid: pg
          .bigint('rowid', { mode: 'number' })
          .generatedAlwaysAsIdentity()
          .unique(constraintName('review_receipts_rowid')),
        approval_id: pg.text('approval_id').primaryKey(),
        session_id: pg.text('session_id').notNull(),
        owner: pg.text('owner').notNull(),
        purpose: pg.text('purpose').notNull(),
        target_hash: pg.text('target_hash').notNull(),
        content_hash: pg.text('content_hash').notNull(),
        review_digest: pg.text('review_digest').notNull(),
        policy_revision: pg.text('policy_revision').notNull(),
        binding_version: pg.integer('binding_version').notNull(),
        decision: pg.text('decision').notNull().$type<'approved' | 'denied'>(),
        decided_by: pg.text('decided_by').notNull(),
        decided_channel: pg.text('decided_channel').notNull(),
        decided_at: pg.bigint('decided_at', { mode: 'number' }).notNull(),
        expires_at: pg.bigint('expires_at', { mode: 'number' }).notNull(),
        revoked_at: pg.bigint('revoked_at', { mode: 'number' }),
        revoked_by: pg.text('revoked_by'),
        feedback: pg.text('feedback'),
        revision: pg.bigint('revision', { mode: 'number' }).notNull(),
      },
      (t) => [
        pg.foreignKey({
          name: constraintName('receipts_request'),
          columns: [t.approval_id],
          foreignColumns: [requests.id],
        }),
        pg.check(constraintName('review_receipts_decision'), sql`${t.decision} IN ('approved', 'denied')`),
        index('review_receipts_lookup').on(t.session_id, t.owner, t.purpose, t.target_hash, t.review_digest),
        uniqueIndex('review_receipts_active')
          .on(t.session_id, t.owner, t.purpose, t.target_hash, t.review_digest)
          .where(sql`revoked_at IS NULL`),
      ],
    );
    return { requests, hook_grants, review_receipts };
  },
  { postgresOnlyColumns: ['requests.rowid', 'hook_grants.rowid', 'review_receipts.rowid'] },
);
