import { defineSqliteModel } from '@agimon-ai/po-db-sqlite/schema';
import { sql } from 'drizzle-orm';
import * as lite from 'drizzle-orm/sqlite-core';

import type { WakeOpportunityRecord, WakeRetryRecord, WakeDispositionRecord } from '../wakeOpportunityStore/type';
import type { WakeDeadline } from './type';

export const schema = defineSqliteModel(({ table, index, constraintName, uniqueIndex }) => ({
  opportunities: table(
    'opportunities',
    {
      workspaceId: lite.text('workspace_id').notNull(),
      sessionId: lite.text('session_id').notNull(),
      itemId: lite.text('item_id').notNull(),
      ownerPrincipal: lite.text('owner_principal').notNull(),
      partitionKey: lite.text('partition_key').notNull(),
      opportunityKey: lite.text('opportunity_key').notNull(),
      evidenceRevision: lite.text('evidence_revision').notNull(),
      status: lite.text('status').$type<WakeOpportunityRecord['status']>().notNull(),
      idempotencyKey: lite.text('idempotency_key'),
      reservationToken: lite.text('reservation_token'),
      reservationExpiresAt: lite.integer('reservation_expires_at'),
      eligibleAt: lite.integer('eligible_at').notNull(),
      expiresAt: lite.integer('expires_at'),
      reservedAt: lite.integer('reserved_at'),
      submittedAt: lite.integer('submitted_at'),
      acknowledgedAt: lite.integer('acknowledged_at'),
      expiredAt: lite.integer('expired_at'),
      updatedAt: lite.integer('updated_at').notNull(),
      ownerRequested: lite.integer('owner_requested').notNull().default(0),
    },
    (t) => [
      lite.check(
        constraintName('opportunities_status_check'),
        sql`(status IN ('eligible', 'reserved', 'submitted', 'acknowledged', 'expired'))`,
      ),
      lite.primaryKey({ name: constraintName('opportunities_pk'), columns: [t.workspaceId, t.sessionId, t.itemId] }),
      uniqueIndex('opportunities_1_unique').on(t.workspaceId, t.sessionId, t.opportunityKey, t.evidenceRevision),
      uniqueIndex('opportunities_2_unique').on(t.workspaceId, t.sessionId, t.idempotencyKey),
      lite.check(constraintName('opportunities_owner_requested_check'), sql`(owner_requested IN (0, 1))`),
      index('opportunities_session').on(t.sessionId),
      index('opportunities_status').on(t.workspaceId, t.sessionId, t.status, t.reservationExpiresAt),
      index('opportunities_delivered').on(t.workspaceId, t.sessionId, t.ownerPrincipal, t.submittedAt),
      index('opportunities_key').on(t.workspaceId, t.sessionId, t.opportunityKey),
    ],
  ),
  dispositions: table(
    'dispositions',
    {
      workspaceId: lite.text('workspace_id').notNull(),
      sessionId: lite.text('session_id').notNull(),
      requestId: lite.text('request_id').notNull(),
      itemId: lite.text('item_id').notNull(),
      expectedRevision: lite.text('expected_revision').notNull(),
      action: lite.text('action').$type<WakeDispositionRecord['action']>().notNull(),
      ownerPrincipal: lite.text('owner_principal').notNull(),
      untilAt: lite.integer('until_at'),
      createdAt: lite.integer('created_at').notNull(),
    },
    (t) => [
      lite.check(constraintName('dispositions_action_check'), sql`(action IN ('dismiss', 'snooze'))`),
      lite.primaryKey({
        name: constraintName('dispositions_pk'),
        columns: [t.workspaceId, t.sessionId, t.requestId],
      }),
      lite.check(
        constraintName('dispositions_check_check'),
        sql`((action = 'snooze' AND until_at IS NOT NULL) OR (action = 'dismiss' AND until_at IS NULL))`,
      ),
      index('dispositions_session').on(t.sessionId),
      index('dispositions_item').on(t.workspaceId, t.sessionId, t.itemId, t.expectedRevision),
    ],
  ),
  retries: table(
    'retries',
    {
      workspaceId: lite.text('workspace_id').notNull(),
      sessionId: lite.text('session_id').notNull(),
      itemId: lite.text('item_id').notNull(),
      evidenceRevision: lite.text('evidence_revision').notNull(),
      attemptCount: lite.integer('attempt_count').notNull(),
      nextAttemptAt: lite.integer('next_attempt_at'),
      failureClass: lite.text('failure_class').$type<WakeRetryRecord['failureClass']>().notNull(),
      reservationExpiresAt: lite.integer('reservation_expires_at'),
      updatedAt: lite.integer('updated_at').notNull(),
    },
    (t) => [
      lite.check(constraintName('retries_attempt_count_check'), sql`(attempt_count >= 0)`),
      lite.check(
        constraintName('retries_failure_class_check'),
        sql`(failure_class IN ('transient', 'revoked', 'invalid_authority', 'schema_violation', 'expired'))`,
      ),
      lite.primaryKey({
        name: constraintName('retries_pk'),
        columns: [t.workspaceId, t.sessionId, t.itemId, t.evidenceRevision],
      }),
      index('retries_session').on(t.sessionId),
      index('retries_due').on(t.nextAttemptAt),
    ],
  ),
  settings: table('settings', { key: lite.text('key').primaryKey(), value: lite.text('value').notNull() }),
  deadlines: table(
    'deadlines',
    {
      workspaceId: lite.text('workspace_id').notNull(),
      sessionId: lite.text('session_id').notNull(),
      slot: lite.text('slot').$type<WakeDeadline['slot']>().notNull(),
      at: lite.integer('at').notNull(),
      requestId: lite.text('request_id').notNull(),
      prompt: lite.text('prompt'),
      origin: lite.text('origin').$type<NonNullable<WakeDeadline['origin']>>(),
      profile: lite.text('profile'),
    },
    (t) => [
      lite.check(constraintName('deadlines_slot_check'), sql`(slot IN ('reminder', 'routine', 'self', 'recovery'))`),
      lite.check(constraintName('deadlines_origin_check'), sql`(origin IN ('agent', 'model'))`),
      lite.primaryKey({ name: constraintName('deadlines_pk'), columns: [t.workspaceId, t.sessionId, t.slot] }),
      index('deadlines_due').on(t.at, t.slot),
      index('deadlines_session').on(t.sessionId),
      index('deadlines_at').on(t.at),
    ],
  ),
}));
