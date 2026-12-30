# @agimon-ai/po-db-postgres

Optional Node host adapter for `po/db`. Plugins use `@agimon-ai/po-db` rather than importing this package or creating pools. The host shares a pool for `po_host` (plugin data) and `po_sessions` (session storage).

## Select PostgreSQL

Make this adapter available to the CLI and configure the host's `config.yaml`:

```yaml
database:
  adapter: postgres
  urlEnv: PO_DATABASE_URL
```

Supply the connection string through the named environment variable. Alternatively replace `urlEnv` with `secretFile` pointing to an absolute, owner-only file (mode 0600) outside `<po home>/db`. Never put credentials in configuration or logs. Use the same target for host and sessions. A missing adapter or secret is an error, not a request to fall back to SQLite. Selecting PostgreSQL does not copy SQLite data.

Back up before upgrading. Review `po db status` and `po db migrate --dry-run` for the admitted packages. Every active store needs PostgreSQL migrations. Resolve mismatches before approving changes.

## Adapter and tests

`createPostgresDbAdapter({ connectionString })` owns its pool. If you supply `{ pool }`, you own its lifetime. Serializable transactions can retry on serialization failures and deadlocks; keep callbacks free of network calls and external side effects.

For isolated tests use `openPgliteConnection` from `@agimon-ai/po-db-postgres/testing` with `createTestPoDb` from `@agimon-ai/po-db/testing`. This needs `@electric-sql/pglite` but no network, credentials or live server. PGlite does not test multi-client contention or deployment configuration.
