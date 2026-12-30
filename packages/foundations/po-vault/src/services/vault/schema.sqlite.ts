import { defineSqliteModel } from '@agimon-ai/po-db-sqlite/schema';
import { sql } from 'drizzle-orm';
import * as sqlite from 'drizzle-orm/sqlite-core';

const blob = sqlite.customType<{ data: Uint8Array }>({ dataType: () => 'blob' });

export const schema = defineSqliteModel(
  ({ table, constraintName }) => ({
    meta: table('meta', { name: sqlite.text().primaryKey(), value: blob().notNull() }),
    entries: table(
      'entries',
      {
        namespace: sqlite.text().notNull(),
        key: sqlite.text().notNull(),
        revision: sqlite.integer().notNull(),
        updated_at: sqlite.integer().notNull(),
        iv: blob().notNull(),
        tag: blob().notNull(),
        ciphertext: blob().notNull(),
        redeeming: sqlite.integer().notNull().default(0),
        removal_id: sqlite.text(),
        undo_until: sqlite.integer(),
      },
      (t) => [
        sqlite.primaryKey({ columns: [t.namespace, t.key] }),
        sqlite.check(constraintName('entries_revision'), sql`${t.revision} >= 1`),
        sqlite.check(constraintName('entries_iv'), sql`length(${t.iv}) = 12`),
        sqlite.check(constraintName('entries_tag'), sql`length(${t.tag}) = 16`),
      ],
    ),
    lease: table('lease', {
      name: sqlite.text().primaryKey(),
      owner: sqlite.text().notNull(),
      expires_at: sqlite.integer().notNull(),
    }),
    deleted: table(
      'deleted',
      { namespace: sqlite.text().notNull(), key: sqlite.text().notNull(), revision: sqlite.integer().notNull() },
      (t) => [sqlite.primaryKey({ columns: [t.namespace, t.key] })],
    ),
  }),
  {
    extensions: (prefix) =>
      ['meta', 'entries', 'lease', 'deleted'].map(
        (name) => `-- po-table-options ${prefix}_${name} STRICT, WITHOUT ROWID`,
      ),
  },
);
