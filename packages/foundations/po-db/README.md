# @agimon-ai/po-db

The host binds one `po/db` for all workspaces and sessions. Node defaults to SQLite at `<po home>/db/po.sqlite`. A configured adapter can provide PostgreSQL instead. Extensions consume the host connection, not a path, pool or driver.

## Add a store

Load `help-how-to-db-migrations` from `@agimon-ai/po-help`. Use `scaffold-po-extension` with `database: true`, then add `scaffold-po-database`. See `packages/foundations/po-approval/src/services/approvalStore/` for a working store.

For a model named `notes`, export `schema` from each file in `src/services/notesStore/`:

- `schema.sqlite.ts` uses `defineSqliteModel` from `@agimon-ai/po-db-sqlite/schema`.
- `schema.postgres.ts` uses `definePostgresModel` from `@agimon-ai/po-db-postgres/schema`.

Keep the adapter packages in dev dependencies. Use the factory’s `table`, `index`, `uniqueIndex` and `constraintName` helpers. Default-export each schema from its own `src/extensions/(backend)/model/notes.<dialect>.server.ts` entry. The build rejects missing or unknown dialect suffixes, duplicates, missing SQLite entries and partial PostgreSQL coverage. SQLite-only packages omit all PostgreSQL files and types.

Keep `model.ts` type-only:

```ts
import type { DbModelOf } from '@agimon-ai/po-db/model';

import type { schema as postgres } from './schema.postgres';
import type { schema as sqlite } from './schema.sqlite';

export type NotesModel = DbModelOf<'notes', typeof sqlite, typeof postgres>;
```

`DbModelOf` checks dialect parity (use `AssertDialectParity` directly for table maps). Select and insert types, including optional fields, must match. The build also checks table and column names, value kinds and nullability. Declare intentional exceptions as arrays in the factory’s second argument, for example `{ postgresOnlyColumns: ['items.rowid'] }`. Use table keys for tables and `table.column` for columns.

- SQLite: `sqliteOnlyTables` and `sqliteOnlyColumns` restrict access to the SQLite branch. `explicitOnInsert` requires a value in portable inserts even if SQLite supplies one.
- PostgreSQL: `postgresOnlyColumns` restricts access to the PostgreSQL branch. `postgresGeneratedColumns` forbids supplying generated values in portable inserts.

## Query the bound namespace

Call `usePoDb(scope, { onBind, onUnavailable })` in the host root. Admission supplies ownership. Bind after migration readiness, return teardown from `onBind` and report unavailability. Only the host opens and closes the database. Keep transactions short and safe to retry. Use the supplied transaction for idempotent `onSessionRemoved(sessionId, tx)` cleanup.

```ts
import { sql } from 'drizzle-orm';

import type { NotesModel } from './model';

// Inside onBind(namespace), for a model with an items table:
const items = await namespace.transaction(async (tx) => {
  const q = tx.query<NotesModel>('notes');
  return await q.db.select().from(q.tables.items);
});
```

Await builders directly. Use `q.variant` only where SQL differs. Supply every dialect or a portable `default` with overrides. A fragment returns synchronously; await a builder or async branch.

```ts
// Inside the same transaction:
const now = q.variant({ sqlite: () => sql`unixepoch()`, postgres: () => sql`extract(epoch from now())` });
const clock = await q.variant({
  sqlite: ({ rows }) => rows<{ value: string }>(sql`select time('now') as value`),
  postgres: ({ rows }) => rows<{ value: string }>(sql`select localtime::text as value`),
});
```

## Build and test

Build the owner package, run its tests, then run `pnpm db:check`. Review `poServer.migrations` version 2, SQL, snapshots and `drizzle/migrations.lock.json`. Never change shipped revisions. The build bundles `generated/{models,migrations}.<dialect>.ts` as `dist/extensions/{models,migrations}.<dialect>.mjs`. Hosts load only their dialect. SQLite-only edge hosts must not import PostgreSQL code or the development aggregate.

Run the same store assertions on each supported dialect. For example, in `tests/support/database.ts` on Node.js 24+:

```ts
import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { createTestPoDb, testNamespace } from '@agimon-ai/po-db/testing';

import migrations, { models } from '../../generated/migrations';

for (const dialect of ['sqlite', 'postgres']) {
  const db = dialect === 'sqlite' ? await createTestPoDb() : await createTestPoDb(await openPgliteConnection());
  try {
    const namespace = await testNamespace(db, migrations[0], models);
    // Exercise the store with namespace.
  } finally {
    await db.close();
  }
}
```
