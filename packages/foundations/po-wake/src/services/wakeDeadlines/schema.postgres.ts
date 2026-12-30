import { definePostgresModel } from '@agimon-ai/po-db-postgres/schema';
import { sql } from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';

import type { WakeOpportunityRecord, WakeRetryRecord, WakeDispositionRecord } from '../wakeOpportunityStore/type';
import type { WakeDeadline } from './type';

export const schema = definePostgresModel(({ table, index, constraintName, uniqueIndex }) => ({
  opportunities: table(
    'opportunities',
    {
      workspaceId: pg.text('workspace_id').notNull(),
      sessionId: pg.text('session_id').notNull(),
      itemId: pg.text('item_id').notNull(),
      ownerPrincipal: pg.text('owner_principal').notNull(),
      partitionKey: pg.text('partition_key').notNull(),
      opportunityKey: pg.text('opportunity_key').notNull(),
      evidenceRevision: pg.text('evidence_revision').notNull(),
      status: pg.text('status').$type<WakeOpportunityRecord['status']>().notNull(),
      idempotencyKey: pg.text('idempotency_key'),
      reservationToken: pg.text('reservation_token'),
      reservationExpiresAt: pg.bigint('reservation_expires_at', { mode: 'number' }),
      eligibleAt: pg.bigint('eligible_at', { mode: 'number' }).notNull(),
      expiresAt: pg.bigint('expires_at', { mode: 'number' }),
      reservedAt: pg.bigint('reserved_at', { mode: 'number' }),
      submittedAt: pg.bigint('submitted_at', { mode: 'number' }),
      acknowledgedAt: pg.bigint('acknowledged_at', { mode: 'number' }),
      expiredAt: pg.bigint('expired_at', { mode: 'number' }),
      updatedAt: pg.bigint('updated_at', { mode: 'number' }).notNull(),
      ownerRequested: pg.integer('owner_requested').notNull().default(0),
    },
    (t) => [
      pg.check(
        constraintName('opportunities_status_check'),
        sql`(status IN ('eligible', 'reserved', 'submitted', 'acknowledged', 'expired'))`,
      ),
      pg.primaryKey({ name: constraintName('opportunities_pk'), columns: [t.workspaceId, t.sessionId, t.itemId] }),
      uniqueIndex('opportunities_1_unique').on(t.workspaceId, t.sessionId, t.opportunityKey, t.evidenceRevision),
      uniqueIndex('opportunities_2_unique').on(t.workspaceId, t.sessionId, t.idempotencyKey),
      pg.check(constraintName('opportunities_owner_requested_check'), sql`(owner_requested IN (0, 1))`),
      index('opportunities_session').on(t.sessionId),
      index('opportunities_status').on(t.workspaceId, t.sessionId, t.status, t.reservationExpiresAt),
      index('opportunities_delivered').on(t.workspaceId, t.sessionId, t.ownerPrincipal, t.submittedAt),
      index('opportunities_key').on(t.workspaceId, t.sessionId, t.opportunityKey),
    ],
  ),
  dispositions: table(
    'dispositions',
    {
      workspaceId: pg.text('workspace_id').notNull(),
      sessionId: pg.text('session_id').notNull(),
      requestId: pg.text('request_id').notNull(),
      itemId: pg.text('item_id').notNull(),
      expectedRevision: pg.text('expected_revision').notNull(),
      action: pg.text('action').$type<WakeDispositionRecord['action']>().notNull(),
      ownerPrincipal: pg.text('owner_principal').notNull(),
      untilAt: pg.bigint('until_at', { mode: 'number' }),
      createdAt: pg.bigint('created_at', { mode: 'number' }).notNull(),
    },
    (t) => [
      pg.check(constraintName('dispositions_action_check'), sql`(action IN ('dismiss', 'snooze'))`),
      pg.primaryKey({ name: constraintName('dispositions_pk'), columns: [t.workspaceId, t.sessionId, t.requestId] }),
      pg.check(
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
      workspaceId: pg.text('workspace_id').notNull(),
      sessionId: pg.text('session_id').notNull(),
      itemId: pg.text('item_id').notNull(),
      evidenceRevision: pg.text('evidence_revision').notNull(),
      attemptCount: pg.integer('attempt_count').notNull(),
      nextAttemptAt: pg.bigint('next_attempt_at', { mode: 'number' }),
      failureClass: pg.text('failure_class').$type<WakeRetryRecord['failureClass']>().notNull(),
      reservationExpiresAt: pg.bigint('reservation_expires_at', { mode: 'number' }),
      updatedAt: pg.bigint('updated_at', { mode: 'number' }).notNull(),
    },
    (t) => [
      pg.check(constraintName('retries_attempt_count_check'), sql`(attempt_count >= 0)`),
      pg.check(
        constraintName('retries_failure_class_check'),
        sql`(failure_class IN ('transient', 'revoked', 'invalid_authority', 'schema_violation', 'expired'))`,
      ),
      pg.primaryKey({
        name: constraintName('retries_pk'),
        columns: [t.workspaceId, t.sessionId, t.itemId, t.evidenceRevision],
      }),
      index('retries_session').on(t.sessionId),
      index('retries_due').on(t.nextAttemptAt),
    ],
  ),
  settings: table('settings', { key: pg.text('key').primaryKey(), value: pg.text('value').notNull() }),
  deadlines: table(
    'deadlines',
    {
      workspaceId: pg.text('workspace_id').notNull(),
      sessionId: pg.text('session_id').notNull(),
      slot: pg.text('slot').$type<WakeDeadline['slot']>().notNull(),
      at: pg.bigint('at', { mode: 'number' }).notNull(),
      requestId: pg.text('request_id').notNull(),
      prompt: pg.text('prompt'),
      origin: pg.text('origin').$type<NonNullable<WakeDeadline['origin']>>(),
      profile: pg.text('profile'),
    },
    (t) => [
      pg.check(constraintName('deadlines_slot_check'), sql`(slot IN ('reminder', 'routine', 'self', 'recovery'))`),
      pg.check(constraintName('deadlines_origin_check'), sql`(origin IN ('agent', 'model'))`),
      pg.primaryKey({ name: constraintName('deadlines_pk'), columns: [t.workspaceId, t.sessionId, t.slot] }),
      index('deadlines_due').on(t.at, t.slot),
      index('deadlines_session').on(t.sessionId),
      index('deadlines_at').on(t.at),
    ],
  ),
}));
