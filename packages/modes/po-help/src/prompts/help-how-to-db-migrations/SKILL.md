---
name: help-how-to-db-migrations
description: Scaffold a po/db migration for SQLite and PostgreSQL, generate immutable SQL from Drizzle models and verify the migration lock with pnpm db:check.
---

# Add a database to a Po extension

1. Find `service:po/db` with `brain.node({ id: 'service:po/db' })`, or search the Brain skills graph for `migration`.
2. Load `skills.load({ name: 'help-how-to-db-migrations' })`. This guide targets the Po workspace, not a private standalone plugin.
3. Run the following scaffold and checks in that workspace. Substitute the actual package and store name throughout.

## Scaffold the first store

For a new package, set `database: true` when creating `scaffold-po-extension` in set `po-extension`. This prepares the manifest; add the feature separately. For SQLite only, set `sqliteOnly: true` on both scaffolds. Pick a lowercase store name with single underscores between words. This names the files and local table, not the physical namespace. The build derives the namespace from the admitted package name.

```ts
const input = {
  feature: 'scaffold-po-database',
  projectPath: 'layers/example/po-notes',
  variables: { packageName: 'po-notes', storeName: 'notes', sessionPurge: true },
};
const plan = await scaffold.previewFeature(input);
return plan.existingFiles.length ? plan : await scaffold.add(input);
```

Review collisions before writing. Add never overwrites existing files. Merge the binding into an existing host root. For an existing manifest add `host` to `poServer.scopes`, runtime dependencies `@agimon-ai/po-contract`, `@agimon-ai/po-db`, `drizzle-orm` and dev dependencies `@agimon-ai/po-host-node`, `@agimon-ai/po-db-sqlite`, `@agimon-ai/po-db-postgres`, `@electric-sql/pglite` at workspace-compatible versions.

## Declare a model and bind the store

In `src/services/notesStore/` export `schema` from `schema.sqlite.ts` with `defineSqliteModel` from `@agimon-ai/po-db-sqlite/schema`. For PostgreSQL use `schema.postgres.ts` and `definePostgresModel` from `@agimon-ai/po-db-postgres/schema`. Use the supplied table and index helpers. Default-export each schema from `src/extensions/(backend)/model/notes.sqlite.server.ts` or `notes.postgres.server.ts` respectively. Every model needs SQLite. Add PostgreSQL for all models or none.

In `model.ts` import only types: `DbModelOf` from `@agimon-ai/po-db/model` and the schemas as `sqlite` and `postgres`. Export `type NotesModel = DbModelOf<'notes', typeof sqlite, typeof postgres>`. For SQLite only, omit the third argument and PostgreSQL dependencies. Match select and insert types. Declare intentional differences in the schema options, not with casts. See the `@agimon-ai/po-db` README for parity exceptions and examples.

Bind with `usePoDb(scope, { onBind, onUnavailable })` in the host root. Do not pass an owner or prefix, open another connection or migrate from plugin code. Clear cached handles on withdrawal and surface unavailability. In `namespace.transaction` use `const q = tx.query<NotesModel>('notes')` and await `q.db.select().from(q.tables.items)` for an `items` table. Use `q.variant` for a synchronous SQL fragment or await it for dialect-specific queries. In `onSessionRemoved` reuse the supplied transaction and make deletion idempotent because purges replay.

Lint checks model layout, schema import boundaries, dialect runtimes and portable queries. Keep runtime schemas out of services and PostgreSQL out of edge bundles. Avoid SQLite-only terminals (`.all()`, `.get()`, `.run()`) in shared queries. Do not import drivers, open raw SQLite, mutate handles or rewrite locked migrations.

## Build and verify

Edit the schema files, not SQL. Run from the workspace root:

```sh
pnpm --filter @agimon-ai/po-notes build
pnpm --filter @agimon-ai/po-notes test
pnpm db:check
```

Review and commit the SQL and snapshots under `drizzle/sqlite/` and `drizzle/postgres/` with `drizzle/migrations.lock.json`, model changes and any manifest updates. Never edit shipped history. An unchanged schema must not produce another revision. Check `poServer.migrations` version 2 points to separate model and migration bundles for each dialect. Do not commit `generated/` or `dist/` output. Only tests and development tools use `generated/migrations.ts` for contributions and `{ models }`. Run the same store tests with `createTestPoDb()` and, for PostgreSQL, `createTestPoDb(await openPgliteConnection())`. Use `testNamespace(db, contribution, models)` and close each database. The read-only check detects drift; it does not authorize changing a deployed database. Fresh baselines are not an upgrade path for legacy databases. Never delete or reset existing data to make a check pass.

## Supply a dialect a plugin does not ship

A SQLite-only plugin stops on PostgreSQL. If its author cannot add PostgreSQL, the host owner can supply the models in the host `config.yaml` under `database.models`, by package, model name and dialect. See [self-hosting](https://github.com/agimon-ai/po/blob/main/docs/self-hosting.md#trusted-host-overrides) for the file layout.

1. `po db prepare <package>` compiles the files and prints the new SQL and a digest. It does not open the database.
2. Show the owner that SQL. Only after they agree, run `po db approve <package> <digest>`. Never approve on their behalf.
3. `po db migrate --dry-run`, then `--apply` with their approval.

The files need the same tables, columns, value types and null rules as the SQLite model. After a plugin update changes its tables, repeat all three steps. Never edit files under `db-models` in the Po home.
