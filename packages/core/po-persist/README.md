# @agimon-ai/po-persist

Po's session persistence contracts and portable storage implementations. It provides the `po/session-storage` contract, session identity, lease handling, host-neutral SQLite storage, PostgreSQL session storage, session transfer and verification, and the Cloudflare Durable Object SQLite driver.

## Exports

- `@agimon-ai/po-persist`: `SessionStorage` contract, `PersistError`, `SessionLeaseHeldError`, `StorageSnapshotError`, session persistence helpers, `PostgresStorage` / `migratePostgresSessionSchema` / `POSTGRES_SESSIONS_SCHEMA`, session leases (`acquireSessionLease`, `renewSessionLease`, `releaseSessionLease`, `verifySessionLease`), and collaboration stores (`createCollaborationStores`, `collaborationStoresFor`, `attentionReaderFor`).
- `@agimon-ai/po-persist/sqlite`: host-neutral `SqliteStorage`, `openReadOnlySqliteStorage`, `SQLITE_MIGRATIONS`, `CURRENT_SQLITE_SCHEMA_VERSION`, and re-exported SQLite contract helpers from `@agimon-ai/po-contract/sqlite`.
- `@agimon-ai/po-persist/sqliteCloudflare`: Cloudflare Durable Object SQLite driver (`DurableObjectSqliteDatabase`, `openDurableObjectSqliteStorage`).
- `@agimon-ai/po-persist/history`: read saved session history and executions (`listSavedSessions`, `listSavedSessionRecords`, `readSavedExecution`).
- `@agimon-ai/po-persist/transfer`: copy and verify sessions across storage backends (`copySessionStorage`, `verifySessionCopy`, `STORAGE_SNAPSHOT_TABLES`).
- `@agimon-ai/po-persist/workspaceRecords`: workspace record persistence helpers.

## Runtime boundary

Portable across Node and Cloudflare Workers. Node-specific `node:sqlite` drivers and lock-owned session files live in `@agimon-ai/po-host-node`.

## Development

```bash
pnpm --filter @agimon-ai/po-persist build
pnpm --filter @agimon-ai/po-persist test
pnpm --filter @agimon-ai/po-persist typecheck
pnpm --filter @agimon-ai/po-persist lint
```

## License

MIT
