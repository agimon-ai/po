import type {
  AdmittedModels,
  DbConnection,
  DbDialect,
  DbDialectModel,
  DbModelDialect,
  DbExecutor,
  DbMigrationReport,
  DbGeneratedMigration,
  DbMigrationBundle,
} from '@agimon-ai/po-contract/db';
import type { SqliteDatabase } from '@agimon-ai/po-contract/sqlite';

export type PoDbMigration = DbGeneratedMigration;
export type PoDbMigrations = DbMigrationBundle;

/**
 * Removes one purged session's rows. Runs in a transaction it must only use through `tx`; it may run again for the
 * same session (after a crash or on a later mount), so it must be idempotent.
 */
export type PoDbSessionHook = (sessionId: string, tx: DbExecutor) => Promise<void>;

/** A package's models by dialect, then by logical name. */
export type DialectModels = { readonly [D in DbModelDialect]?: Readonly<Record<string, DbDialectModel>> };

export interface PoDbMigrateOptions {
  /** The package that owns the prefix. The prefix must match its admitted name. */
  readonly ownerPackage: string;
  /** The owner's models, admitted with this dialect's history. */
  readonly models?: DialectModels;
}

/** One package's scoped view of the shared database. */
export interface PoDbNamespace {
  sharedState<T>(key: string, init: () => T): T;
  readonly prefix: string;
  readonly ownerPackage: string;
  readonly dialect: DbDialect;
  /** The shared connection; `close()` is a no-op. */
  readonly connection: DbConnection;
  /** This owner's admitted models, once its package or the host has admitted them. */
  readonly models: Readonly<Record<string, DbDialectModel>>;
  inspect(migrations: PoDbMigrations): Promise<DbMigrationReport>;
  plan(migrations: PoDbMigrations): Promise<DbMigrationReport>;
  /** Applies the history and admits the models that read it, so queries can name them. */
  migrate(migrations: PoDbMigrations, models?: DialectModels): Promise<DbMigrationReport>;
  /**
   * Registers this namespace's cleanup for purged sessions, first replaying every purge it has not yet seen (it may
   * have been unloaded when they happened). Resolves with the unregister function.
   */
  onSessionRemoved(hook: PoDbSessionHook): Promise<() => void>;
}

/** How far one namespace with a session hook lags the purge log, for `po db status`. */
export interface PoDbPurgeLag {
  readonly prefix: string;
  readonly ownerPackage: string;
  readonly lastReconciledSeq: number;
  /** Logged purges this namespace has not reconciled yet. */
  readonly pending: number;
  /** Purges pruned by retention before this namespace saw them; its rows for those sessions may remain. */
  readonly missed: number;
}

/**
 * The process's shared Po database.
 *
 * Every package that keeps rows here owns one table prefix: its tables, indexes, views and triggers all start with
 * `<prefix>_`, its schema version lives in `<prefix>_migrations` and its applied history in `<prefix>_migrations_log`.
 */
export interface PoDb {
  readonly dialect: DbDialect;
  /** The process's shared connection. `close()` is a no-op. Transaction callbacks must be retry-safe. */
  readonly connection: DbConnection;
  /**
   * The shared connection as a SQLite facade, for SQLite-only code. Throws `UnsupportedDialectError` on other dialects.
   * `close()` is a no-op; no PRAGMA, no ATTACH, no paths.
   */
  readonly database: SqliteDatabase;
  /** Applies migrations in `<prefix>_migrations`; every new table and index must start with `<prefix>_`. */
  migrate(prefix: string, migrations: PoDbMigrations, options: PoDbMigrateOptions): Promise<DbMigrationReport>;
  /** Read-only inspection, without creating or backfilling any tables. */
  inspect(prefix: string, migrations: PoDbMigrations, options: PoDbMigrateOptions): Promise<DbMigrationReport>;
  /** Reports pending migrations in a transaction without writing. */
  plan(prefix: string, migrations: PoDbMigrations, options: PoDbMigrateOptions): Promise<DbMigrationReport>;
  /** Models by owner package. Transactions this database opens carry the same map. */
  readonly models: AdmittedModels;
  /** Records an owner's models for this dialect. Only package admission and the host's own sources call it. */
  admitModels(ownerPackage: string, models: Readonly<Record<string, DbDialectModel>>): void;
  namespace(prefix: string, options: { readonly ownerPackage: string }): PoDbNamespace;
  /**
   * Records a confirmed session purge (positive evidence, never inferred from a listing) and runs the mounted
   * namespaces' cleanup hooks. Hook failures are kept for replay and do not fail the call.
   */
  notifySessionRemoved(sessionId: string): Promise<void>;
  /** Commit host removal and durable purge evidence atomically, then reconcile hooks. */
  purgeSession(sessionId: string, commit: (tx: DbExecutor) => Promise<void>): Promise<void>;
  purgeLag(): Promise<readonly PoDbPurgeLag[]>;
  /**
   * Per-connection state a package keeps beside this handle (caches, activation registries), created once by `init`.
   * It lives as long as this connection, survives a package's module reload, and never mutates the handle. Key it
   * with the package name.
   */
  sharedState<T>(key: string, init: () => T): T;
}

/** The owner's view: only the root that opened the connection closes it. */
export interface PoDbHandle extends PoDb {
  close(): Promise<void>;
}

export interface CreatePoDbOptions {
  /** A SQLite connection the handle owns (legacy); its `close` runs once, from the handle. */
  readonly database?: SqliteDatabase;
  /** Any dialect's connection the handle owns. Wins over `database`. */
  readonly connection?: DbConnection;
  /** Transactions slower than this are reported to `onSlowTransaction`. */
  readonly slowTxWarnMs?: number;
  readonly onSlowTransaction?: (durationMs: number) => void;
  /** Hook failures (kept for replay) are reported here. */
  readonly onHookError?: (prefix: string, sessionId: string, error: unknown) => void;
  /** Purge log rows older than this are pruned even when a namespace has not seen them. Default 30 days. */
  readonly purgeRetentionMs?: number;
  readonly now?: () => number;
}

/** Whether the host's `po/db` opened, published at the host for every outcome. */
export type PoDbStatus =
  | { readonly status: 'ready' }
  | { readonly status: 'unavailable'; readonly reason: 'no_home' }
  | { readonly status: 'unavailable'; readonly reason: 'open_failed'; readonly error: unknown };
