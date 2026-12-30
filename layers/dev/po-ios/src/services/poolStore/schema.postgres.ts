import { definePostgresModel } from '@agimon-ai/po-db-postgres/schema';
import * as pg from 'drizzle-orm/pg-core';

import type { DeviceState, LeaseKind } from './type';

export const schema = definePostgresModel(({ table, index, uniqueIndex }) => ({
  builds_latest: table('builds_latest', {
    session_id: pg.text('session_id').primaryKey(),
    registration_json: pg.text('registration_json').notNull(),
  }),
  server: table('server', {
    server_id: pg.text('server_id').primaryKey(),
    pid: pg.integer('pid').notNull(),
    started_at: pg.text('started_at').notNull(),
    heartbeat_at: pg.bigint('heartbeat_at', { mode: 'number' }).notNull(),
    max_booted: pg.integer('max_booted').notNull(),
  }),
  device: table('device', {
    udid: pg.text('udid').primaryKey(),
    name: pg.text('name').notNull(),
    device_type: pg.text('device_type').notNull(),
    runtime: pg.text('runtime').notNull(),
    state: pg.text('state').$type<DeviceState>().notNull(),
    dirty: pg.integer('dirty').notNull().default(0),
    needs_erase: pg.integer('needs_erase').notNull().default(0),
    claimed_by: pg.text('claimed_by'),
    installed_json: pg.text('installed_json').notNull().default('[]'),
    last_used_at: pg.bigint('last_used_at', { mode: 'number' }).notNull(),
    created_at: pg.bigint('created_at', { mode: 'number' }).notNull(),
  }),
  lease: table(
    'lease',
    {
      lease_id: pg.text('lease_id').primaryKey(),
      udid: pg.text('udid').notNull(),
      owner_root: pg.text('owner_root').notNull(),
      server_id: pg.text('server_id').notNull(),
      label: pg.text('label'),
      acquired_at: pg.bigint('acquired_at', { mode: 'number' }).notNull(),
      last_used_at: pg.bigint('last_used_at', { mode: 'number' }).notNull(),
      kind: pg.text('kind').$type<LeaseKind>().notNull().default('simulator'),
    },
    (t) => [uniqueIndex('lease_udid').on(t.udid), index('lease_owner').on(t.owner_root)],
  ),
  waiter: table('waiter', {
    ticket: pg.bigint('ticket', { mode: 'number' }).primaryKey().generatedByDefaultAsIdentity(),
    owner_root: pg.text('owner_root').notNull(),
    server_id: pg.text('server_id').notNull(),
    expires_at: pg.bigint('expires_at', { mode: 'number' }).notNull(),
  }),
  lock: table('lock', {
    name: pg.text('name').primaryKey(),
    owner: pg.text('owner').notNull(),
    expires_at: pg.bigint('expires_at', { mode: 'number' }).notNull(),
  }),
  sensitive_device: table('sensitive_device', { udid: pg.text('udid').primaryKey() }),
}));
