import { defineSqliteModel } from '@agimon-ai/po-db-sqlite/schema';
import { isNotNull } from 'drizzle-orm';
import * as lite from 'drizzle-orm/sqlite-core';

import { CALENDAR_WORKER_INDEX_SQL } from '../../constants/calendar';
import { calendarIndexSupport } from '../calendarSql';

const seed = (prefix: string) => ['INSERT INTO ' + prefix + '_queue_sequence (id,value) VALUES (1,0)'];

export const schema = defineSqliteModel(
  ({ table, index, uniqueIndex }) => ({
    indexState: table('index_state', { name: lite.text('name').primaryKey(), cursor: lite.text('cursor').notNull() }),
    actionableDeadlines: table('actionable_deadlines', {
      occurrenceId: lite.text('occurrence_id').primaryKey(),
      phase: lite.text('phase').notNull(),
      deadlineMs: lite.integer('deadline_ms').notNull(),
    }),
    eventLanes: table('event_lanes', {
      eventId: lite.text('event_id').primaryKey(),
      setup: lite.text('setup').notNull(),
      host: lite.text('host').notNull(),
      sessionId: lite.text('session_id').notNull(),
    }),
    pendingJobs: table('pending_jobs', {
      occurrenceId: lite.text('occurrence_id').primaryKey(),
      eventId: lite.text('event_id').notNull(),
      lane: lite.text('lane').notNull(),
      sequence: lite.integer('sequence').notNull(),
      workspace: lite.text('workspace').notNull(),
      principal: lite.text('principal').notNull(),
      externalEligible: lite.integer('external_eligible').notNull(),
      localWakeEligible: lite.integer('local_wake_eligible').notNull(),
      localPinnedSessionId: lite.text('local_pinned_session_id').notNull(),
      localUnclaimable: lite.integer('local_unclaimable').notNull(),
    }),
    pendingWakes: table('pending_wakes', {
      occurrenceId: lite.text('occurrence_id').primaryKey(),
      wakeDueAt: lite.integer('wake_due_at').notNull(),
      retryAttempts: lite.integer('retry_attempts').notNull(),
    }),
    laneWorkerScopes: table(
      'lane_worker_scopes',
      {
        sessionId: lite.text('session_id').notNull(),
        setup: lite.text('setup').notNull(),
        host: lite.text('host').notNull(),
        securityScope: lite.text('security_scope').notNull(),
        workspace: lite.text('workspace').notNull(),
        principal: lite.text('principal').notNull(),
        nextRetryAtMs: lite.integer('next_retry_at_ms').notNull(),
      },
      (t) => [lite.primaryKey({ columns: [t.setup, t.host, t.securityScope, t.sessionId] })],
    ),
    sequence: table('queue_sequence', { id: lite.integer('id').primaryKey(), value: lite.integer('value').notNull() }),
    reservations: table('queue_reservations', {
      occurrenceId: lite.text('occurrence_id').primaryKey(),
      data: lite.text('data').notNull(),
    }),
    requests: table(
      'queue_requests',
      { id: lite.text('id').primaryKey(), data: lite.text('data').notNull(), expiresAt: lite.integer('expires_at') },
      (t) => [index('queue_requests_expiry').on(t.expiresAt).where(isNotNull(t.expiresAt))],
    ),
    outbox: table('outbox', {
      occurrenceId: lite.text('occurrence_id').primaryKey(),
      data: lite.text('data').notNull(),
      eligibleRetryAt: lite.integer('eligible_retry_at'),
    }),
    events: table('events', { id: lite.text('id').primaryKey(), data: lite.text('data').notNull() }),
    grants: table('profile_grants', {
      eventId: lite.text('event_id').primaryKey(),
      revision: lite.integer('revision').notNull(),
      snapshotDigest: lite.text('snapshot_digest').notNull(),
      data: lite.text('data').notNull(),
    }),
    occurrences: table(
      'occurrences',
      {
        id: lite.text('id').primaryKey(),
        eventId: lite.text('event_id').notNull(),
        revision: lite.integer('revision').notNull(),
        dueAt: lite.integer('due_at').notNull(),
        data: lite.text('data').notNull(),
      },
      (t) => [
        uniqueIndex('occurrences_unique').on(t.eventId, t.revision, t.dueAt),
        index('occurrences_event').on(t.eventId, t.dueAt, t.id),
      ],
    ),
    notices: table('notices', {
      occurrenceId: lite.text('occurrence_id').primaryKey(),
      data: lite.text('data').notNull(),
    }),
    inbox: table('worker_inbox', {
      id: lite.text('id').primaryKey(),
      phase: lite.text('phase').notNull(),
      data: lite.text('data').notNull(),
    }),
    receives: table('worker_receives', {
      id: lite.text('id').primaryKey(),
      requestId: lite.text('request_id').notNull(),
    }),
  }),
  {
    explicitOnInsert: ['sequence.id'],
    sqliteOnlyColumns: ['outbox.eligibleRetryAt'],
    sqliteOnlyTables: [
      'indexState',
      'actionableDeadlines',
      'eventLanes',
      'pendingJobs',
      'pendingWakes',
      'laneWorkerScopes',
    ],
    extensions: (prefix) => [
      ...seed(prefix),
      ...calendarIndexSupport(prefix),
      ...CALENDAR_WORKER_INDEX_SQL.map((statement) => statement.replaceAll('calendar_', prefix + '_')),
    ],
  },
);
