import { definePostgresModel } from '@agimon-ai/po-db-postgres/schema';
import { sql } from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';

export const schema = definePostgresModel(
  ({ table, constraintName, index, uniqueIndex }) => ({
    people: table('people', {
      bucket: pg.text().primaryKey(),
      id: pg.text().notNull().unique(constraintName('people_id')),
      name: pg.text().notNull().default(''),
      avatar: pg.text(),
      role: pg.text().notNull().default(''),
      objective: pg.text().notNull().default(''),
      about_me: pg.text().notNull().default(''),
      revision: pg.integer().notNull().default(1),
    }),
    meta: table('memory_meta', { version: pg.integer().primaryKey() }, (t) => [
      pg.check(constraintName('memory_version'), sql`${t.version} BETWEEN 1 AND 3`),
    ]),
    epochs: table('memory_epochs', { profile: pg.text().primaryKey(), epoch: pg.integer().notNull() }),
    sources: table(
      'memory_sources',
      {
        profile: pg.text().notNull(),
        source_key: pg.text().notNull(),
        cursor: pg.text().notNull(),
        last_run_at: pg.bigint({ mode: 'number' }).notNull(),
        suppressed: pg.integer().notNull().default(0),
      },
      (t) => [pg.primaryKey({ columns: [t.profile, t.source_key] })],
    ),
    entries: table(
      'memory_entries',
      {
        seq: pg.bigserial({ mode: 'number' }).primaryKey(),
        id: pg.text().notNull().unique(constraintName('memory_id')),
        scope: pg.text().notNull(),
        profile: pg.text().notNull(),
        title: pg.text().notNull(),
        body: pg.text().notNull(),
        revision: pg.integer().notNull(),
        origin: pg.text().$type<'manual' | 'extracted'>().notNull(),
        source_key: pg.text(),
        created_at: pg.bigint({ mode: 'number' }).notNull(),
        updated_at: pg.bigint({ mode: 'number' }).notNull(),
      },
      (t) => [
        pg.check(constraintName('memory_scope'), sql`${t.scope} IN ('profile','user')`),
        pg.check(constraintName('memory_origin'), sql`${t.origin} IN ('manual','extracted')`),
        index('memory_entries_recent').on(t.scope, t.profile, t.updated_at.desc(), t.seq.desc()),
        uniqueIndex('memory_entries_source')
          .on(t.scope, t.profile, t.source_key)
          .where(sql`${t.origin} = 'extracted'`),
      ],
    ),
  }),
  {
    extensions: (prefix) => [
      `ALTER TABLE ${prefix}_memory_entries ADD COLUMN search_vector tsvector GENERATED ALWAYS AS (to_tsvector('simple', title || ' ' || body)) STORED`,
      `CREATE INDEX ${prefix}_memory_search ON ${prefix}_memory_entries USING GIN (search_vector)`,
    ],
  },
);
