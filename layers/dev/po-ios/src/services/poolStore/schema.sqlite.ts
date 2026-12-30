import { defineSqliteModel } from '@agimon-ai/po-db-sqlite/schema';
import * as lite from 'drizzle-orm/sqlite-core';

import type { DeviceState, LeaseKind } from './type';

export const schema = defineSqliteModel(({ table, index, uniqueIndex }) => ({
  builds_latest: table('builds_latest', {
    session_id: lite.text('session_id').primaryKey(),
    registration_json: lite.text('registration_json').notNull(),
  }),
  server: table('server', {
    server_id: lite.text('server_id').primaryKey(),
    pid: lite.integer('pid').notNull(),
    started_at: lite.text('started_at').notNull(),
    heartbeat_at: lite.integer('heartbeat_at').notNull(),
    max_booted: lite.integer('max_booted').notNull(),
  }),
  device: table('device', {
    udid: lite.text('udid').primaryKey(),
    name: lite.text('name').notNull(),
    device_type: lite.text('device_type').notNull(),
    runtime: lite.text('runtime').notNull(),
    state: lite.text('state').$type<DeviceState>().notNull(),
    dirty: lite.integer('dirty').notNull().default(0),
    needs_erase: lite.integer('needs_erase').notNull().default(0),
    claimed_by: lite.text('claimed_by'),
    installed_json: lite.text('installed_json').notNull().default('[]'),
    last_used_at: lite.integer('last_used_at').notNull(),
    created_at: lite.integer('created_at').notNull(),
  }),
  lease: table(
    'lease',
    {
      lease_id: lite.text('lease_id').primaryKey(),
      udid: lite.text('udid').notNull(),
      owner_root: lite.text('owner_root').notNull(),
      server_id: lite.text('server_id').notNull(),
      label: lite.text('label'),
      acquired_at: lite.integer('acquired_at').notNull(),
      last_used_at: lite.integer('last_used_at').notNull(),
      kind: lite.text('kind').$type<LeaseKind>().notNull().default('simulator'),
    },
    (t) => [uniqueIndex('lease_udid').on(t.udid), index('lease_owner').on(t.owner_root)],
  ),
  waiter: table('waiter', {
    ticket: lite.integer('ticket').primaryKey({ autoIncrement: true }),
    owner_root: lite.text('owner_root').notNull(),
    server_id: lite.text('server_id').notNull(),
    expires_at: lite.integer('expires_at').notNull(),
  }),
  lock: table('lock', {
    name: lite.text('name').primaryKey(),
    owner: lite.text('owner').notNull(),
    expires_at: lite.integer('expires_at').notNull(),
  }),
  sensitive_device: table('sensitive_device', { udid: lite.text('udid').primaryKey() }),
}));
