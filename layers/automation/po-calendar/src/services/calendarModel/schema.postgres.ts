import { definePostgresModel } from '@agimon-ai/po-db-postgres/schema';
import { isNotNull } from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';

const pgNumber = (name: string) => pg.bigint(name, { mode: 'number' });
const seed = (prefix: string) => ['INSERT INTO ' + prefix + '_queue_sequence (id,value) VALUES (1,0)'];

export const schema = definePostgresModel(
  ({ table, index, uniqueIndex }) => ({
    sequence: table('queue_sequence', { id: pgNumber('id').primaryKey(), value: pgNumber('value').notNull() }),
    reservations: table('queue_reservations', {
      occurrenceId: pg.text('occurrence_id').primaryKey(),
      data: pg.text('data').notNull(),
    }),
    requests: table(
      'queue_requests',
      { id: pg.text('id').primaryKey(), data: pg.text('data').notNull(), expiresAt: pgNumber('expires_at') },
      (t) => [index('queue_requests_expiry').on(t.expiresAt).where(isNotNull(t.expiresAt))],
    ),
    outbox: table('outbox', { occurrenceId: pg.text('occurrence_id').primaryKey(), data: pg.text('data').notNull() }),
    events: table('events', {
      rowid: pgNumber('rowid').generatedAlwaysAsIdentity(),
      id: pg.text('id').primaryKey(),
      data: pg.text('data').notNull(),
    }),
    grants: table('profile_grants', {
      eventId: pg.text('event_id').primaryKey(),
      revision: pgNumber('revision').notNull(),
      snapshotDigest: pg.text('snapshot_digest').notNull(),
      data: pg.text('data').notNull(),
    }),
    occurrences: table(
      'occurrences',
      {
        id: pg.text('id').primaryKey(),
        eventId: pg.text('event_id').notNull(),
        revision: pgNumber('revision').notNull(),
        dueAt: pgNumber('due_at').notNull(),
        data: pg.text('data').notNull(),
      },
      (t) => [
        uniqueIndex('occurrences_unique').on(t.eventId, t.revision, t.dueAt),
        index('occurrences_event').on(t.eventId, t.dueAt, t.id),
      ],
    ),
    notices: table('notices', { occurrenceId: pg.text('occurrence_id').primaryKey(), data: pg.text('data').notNull() }),
    inbox: table('worker_inbox', {
      id: pg.text('id').primaryKey(),
      phase: pg.text('phase').notNull(),
      data: pg.text('data').notNull(),
    }),
    receives: table('worker_receives', { id: pg.text('id').primaryKey(), requestId: pg.text('request_id').notNull() }),
  }),
  { postgresOnlyColumns: ['events.rowid'], extensions: seed },
);
