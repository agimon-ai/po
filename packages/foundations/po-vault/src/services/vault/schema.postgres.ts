import { definePostgresModel } from '@agimon-ai/po-db-postgres/schema';
import { sql } from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';

const bytea = pg.customType<{ data: Uint8Array }>({ dataType: () => 'bytea' });

export const schema = definePostgresModel(({ table, constraintName }) => ({
  meta: table('meta', { name: pg.text().primaryKey(), value: bytea().notNull() }),
  entries: table(
    'entries',
    {
      namespace: pg.text().notNull(),
      key: pg.text().notNull(),
      revision: pg.bigint({ mode: 'number' }).notNull(),
      updated_at: pg.bigint({ mode: 'number' }).notNull(),
      iv: bytea().notNull(),
      tag: bytea().notNull(),
      ciphertext: bytea().notNull(),
      redeeming: pg.integer().notNull().default(0),
      removal_id: pg.text(),
      undo_until: pg.bigint({ mode: 'number' }),
    },
    (t) => [
      pg.primaryKey({ columns: [t.namespace, t.key] }),
      pg.check(constraintName('entries_revision'), sql`${t.revision} >= 1`),
      pg.check(constraintName('entries_iv'), sql`length(${t.iv}) = 12`),
      pg.check(constraintName('entries_tag'), sql`length(${t.tag}) = 16`),
    ],
  ),
  lease: table('lease', {
    name: pg.text().primaryKey(),
    owner: pg.text().notNull(),
    expires_at: pg.bigint({ mode: 'number' }).notNull(),
  }),
  deleted: table(
    'deleted',
    { namespace: pg.text().notNull(), key: pg.text().notNull(), revision: pg.bigint({ mode: 'number' }).notNull() },
    (t) => [pg.primaryKey({ columns: [t.namespace, t.key] })],
  ),
}));
