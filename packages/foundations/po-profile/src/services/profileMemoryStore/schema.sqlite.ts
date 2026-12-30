import { defineSqliteModel } from '@agimon-ai/po-db-sqlite/schema';
import { sql } from 'drizzle-orm';
import * as sqlite from 'drizzle-orm/sqlite-core';

export const schema = defineSqliteModel(
  ({ table, constraintName, index, uniqueIndex }) => ({
    people: table('people', {
      bucket: sqlite.text().primaryKey(),
      id: sqlite.text().notNull().unique(constraintName('people_id')),
      name: sqlite.text().notNull().default(''),
      avatar: sqlite.text(),
      role: sqlite.text().notNull().default(''),
      objective: sqlite.text().notNull().default(''),
      about_me: sqlite.text().notNull().default(''),
      revision: sqlite.integer().notNull().default(1),
    }),
    meta: table('memory_meta', { version: sqlite.integer().primaryKey() }, (t) => [
      sqlite.check(constraintName('memory_version'), sql`${t.version} BETWEEN 1 AND 3`),
    ]),
    epochs: table('memory_epochs', { profile: sqlite.text().primaryKey(), epoch: sqlite.integer().notNull() }),
    sources: table(
      'memory_sources',
      {
        profile: sqlite.text().notNull(),
        source_key: sqlite.text().notNull(),
        cursor: sqlite.text().notNull(),
        last_run_at: sqlite.integer().notNull(),
        suppressed: sqlite.integer().notNull().default(0),
      },
      (t) => [sqlite.primaryKey({ columns: [t.profile, t.source_key] })],
    ),
    entries: table(
      'memory_entries',
      {
        seq: sqlite.integer().primaryKey({ autoIncrement: true }),
        id: sqlite.text().notNull().unique(constraintName('memory_id')),
        scope: sqlite.text().notNull(),
        profile: sqlite.text().notNull(),
        title: sqlite.text().notNull(),
        body: sqlite.text().notNull(),
        revision: sqlite.integer().notNull(),
        origin: sqlite.text().$type<'manual' | 'extracted'>().notNull(),
        source_key: sqlite.text(),
        created_at: sqlite.integer().notNull(),
        updated_at: sqlite.integer().notNull(),
      },
      (t) => [
        sqlite.check(constraintName('memory_scope'), sql`${t.scope} IN ('profile','user')`),
        sqlite.check(constraintName('memory_origin'), sql`${t.origin} IN ('manual','extracted')`),
        index('memory_entries_recent').on(t.scope, t.profile, sql`${t.updated_at} DESC`, sql`${t.seq} DESC`),
        uniqueIndex('memory_entries_source')
          .on(t.scope, t.profile, t.source_key)
          .where(sql`${t.origin} = 'extracted'`),
      ],
    ),
  }),
  {
    explicitOnInsert: ['meta.version'],
    extensions: (prefix) => [
      `CREATE VIRTUAL TABLE ${prefix}_memory_fts USING fts5(
    title, body, content='${prefix}_memory_entries', content_rowid='seq'
  )`,
      `CREATE TRIGGER ${prefix}_memory_ai AFTER INSERT ON ${prefix}_memory_entries BEGIN
    INSERT INTO ${prefix}_memory_fts(rowid, title, body) VALUES (new.seq, new.title, new.body);
  END`,
      `CREATE TRIGGER ${prefix}_memory_ad AFTER DELETE ON ${prefix}_memory_entries BEGIN
    INSERT INTO ${prefix}_memory_fts(${prefix}_memory_fts, rowid, title, body)
      VALUES ('delete', old.seq, old.title, old.body);
  END`,
      `CREATE TRIGGER ${prefix}_memory_au AFTER UPDATE ON ${prefix}_memory_entries BEGIN
    INSERT INTO ${prefix}_memory_fts(${prefix}_memory_fts, rowid, title, body)
      VALUES ('delete', old.seq, old.title, old.body);
    INSERT INTO ${prefix}_memory_fts(rowid, title, body) VALUES (new.seq, new.title, new.body);
  END`,
    ],
  },
);
