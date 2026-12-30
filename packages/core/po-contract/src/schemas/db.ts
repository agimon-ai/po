import type { Context as IoContext } from '../services/context';

/** SQL dialect of a connection. Open so a custom adapter needs no change here. */
export type DbDialect = 'sqlite' | 'postgres' | 'mysql' | (string & {});

/** Dialects Po can run models on. Narrower than `DbDialect`, so an adapter without a query runtime fails clearly. */
export type DbModelDialect = 'sqlite' | 'postgres';

/** Builds one model's tables from the dialect's table and index helpers. Only that dialect's runtime can call it. */
export type DbModelFactory = (tools: never) => Readonly<Record<string, object>>;

/** One logical model as one dialect declares it. */
export interface DbDialectModel {
  readonly dialect: DbModelDialect;
  readonly tables: DbModelFactory;
}

/** The models a host admitted together with their owners' migrations. */
export type AdmittedModels = ReadonlyMap<string, Readonly<Record<string, DbDialectModel>>>;

/** The query surface over one executor. Statements and builders are the dialect's own; this contract names no ORM. */
export interface DbQuerySession {
  readonly db: object;
  rows<T extends object>(statement: object): Promise<T[]>;
  write(statement: object): Promise<void>;
}

/**
 * How one dialect runs models. The host injects it with the adapter, so shared code carries no dialect's table
 * builders and a bundle holds only the dialects its host names.
 */
export interface DbDialectRuntime {
  readonly abiVersion: 1;
  readonly dialect: DbModelDialect;
  /** Builds the tables under an admitted prefix and refuses any table outside `${prefix}_`. */
  bindModel(factory: DbModelFactory, prefix: string): Readonly<Record<string, object>>;
  /** Every statement stays on `executor`; it never opens a connection or a transaction. */
  openQuery(executor: DbExecutor): DbQuerySession;
  /** Every object in the current schema with a fingerprint of its definition, to guard a migration's reach. */
  schemaObjects(executor: DbExecutor): Promise<Map<string, string>>;
}

/** Values a portable statement binds or returns. Adapters map `boolean` to their native form (SQLite: 0 or 1). */
export type DbValue = null | boolean | number | bigint | string | Uint8Array;

/**
 * What a connection can do. Callers branch on capabilities, never on the adapter class.
 *
 * - `placeholderStyle` is the native style; every `DbExecutor` still accepts `?` positional placeholders and the
 *   adapter rewrites them (Postgres: `$1`, `$2`, ...).
 * - `isolation`: `serialized` adapters run one operation or transaction at a time (SQLite). `serializable-retry`
 *   adapters run transactions at SERIALIZABLE and retry a callback on a serialization failure or deadlock, so callbacks
 *   must be retry-safe.
 */
export interface DbCapabilities {
  readonly dialect: DbDialect;
  readonly placeholderStyle: 'qmark' | 'dollar';
  readonly isolation: 'serialized' | 'serializable-retry';
  readonly supportsSavepoints: boolean;
  readonly supportsReturning: boolean;
  /** Most parameters one statement may bind (Durable Objects: 100). */
  readonly maxBindParams: number;
  /** Largest string or blob value one column may hold, in bytes. */
  readonly maxStringBytes: number;
  /** Several processes may open the same database at once, so migrations take a database lock. */
  readonly sharedDatabase: boolean;
  readonly supportsConcurrentWrites: boolean;
  /** Namespaces may live in their own schema (Postgres `CREATE SCHEMA`). */
  readonly supportsSchemas: boolean;
}

/** Where a connection points. Only `sqlite-file` targets prepare a local directory. */
export type DbOpenTarget =
  | { readonly kind: 'sqlite-file'; readonly directory: string; readonly file: string }
  | { readonly kind: 'sqlite-memory' }
  | { readonly kind: 'remote'; readonly schema?: string };

/**
 * Statements shared by a connection and its transaction handles. `exec` runs SQL text without bindings and may hold
 * several statements; the rest run one statement with positional `?` bindings. `runCounted` resolves with the rows
 * the statement changed. `allRows` returns positional rows, so joins with duplicate column names keep every column.
 */
export interface DbExecutor {
  readonly dialect: DbDialect;
  /** Set by the host's adapter on the connection and on every transaction handle. */
  readonly dialectRuntime?: DbDialectRuntime;
  /** Set by `po/db`: the models admitted on this database, by owner package and logical name. */
  readonly admittedModels?: AdmittedModels;
  exec(sql: string): Promise<void>;
  run(sql: string, ...params: DbValue[]): Promise<void>;
  runCounted(sql: string, ...params: DbValue[]): Promise<number>;
  get<T extends object>(sql: string, ...params: DbValue[]): Promise<T | undefined>;
  all<T extends object>(sql: string, ...params: DbValue[]): Promise<T[]>;
  getRow?(sql: string, ...params: DbValue[]): Promise<DbValue[] | undefined>;
  allRows(sql: string, ...params: DbValue[]): Promise<DbValue[][]>;
}

/**
 * One logical database. `transaction` pins one underlying connection for the callback only, and releases it on commit
 * or rollback. All work inside uses the handle it passes, which is invalid once the callback settles.
 *
 * Callbacks must be retry-safe: database work through `tx` only, no external side effects, because a
 * `serializable-retry` adapter may run the callback again. Calling the connection itself from inside a callback on a
 * `serialized` adapter waits for the transaction and never settles.
 */
export interface DbConnection extends DbExecutor {
  readonly capabilities: DbCapabilities;
  transaction<T>(callback: (tx: DbExecutor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** The host's database opener, published as `po/db-adapter`. */
export interface PoDbAdapterService {
  readonly abiVersion: 1;
  readonly dialect: DbDialect;
  /** Runs models on the connections this adapter opens. Its dialect must be the adapter's. */
  readonly dialectRuntime?: DbDialectRuntime;
  readonly capabilities: DbCapabilities;
  open(target: DbOpenTarget, context: IoContext): Promise<DbConnection>;
  /** Only false proves there is no database to recover. */
  exists?(target: DbOpenTarget, context: IoContext): Promise<boolean>;
  /** Copies the database before a migration and resolves with where the copy went, when the adapter can. */
  backup?(database: DbConnection, label: string, context: IoContext): Promise<string | undefined>;
}

/** One forward migration. Applied migrations are immutable: their checksum is pinned in the ledger. */
export interface DbMigration {
  readonly version: number;
  readonly name: string;
  readonly statements: readonly string[];
  /**
   * The oldest schema version whose code can still read a database after this migration (additive changes only).
   * Defaults to this migration's own version, so older code refuses the database.
   */
  readonly readableBy?: number;
}

/** Generated history is paired, immutable, and checked against the admitted npm identity. */
export interface DbGeneratedMigration extends DbMigration {
  readonly checksum: string;
}

/** Each dialect's history. A host loads only its own, so the other is usually absent. */
export type DbMigrationBundle = { readonly [D in DbModelDialect]?: readonly DbGeneratedMigration[] };

export interface DbMigrationContribution {
  readonly ownerPackage: string;
  readonly prefix: string;
  readonly migrations: DbMigrationBundle;
}

/** Legacy metadata: one module holds every dialect's history, and models are not declared. */
export interface PoServerMigrationsManifestV1 {
  readonly version: 1;
  readonly dist: string;
  readonly namespaces: readonly {
    readonly prefix: string;
    readonly dialects: readonly DbDialect[];
  }[];
}

/** One dialect's separately built modules and the checksums its history must load with. */
export interface PoServerDialectArtifacts {
  /** Default-exports this dialect's models by logical name. */
  readonly models: string;
  /** Default-exports one contribution holding only this dialect's history. */
  readonly migrations: string;
  readonly checksums: readonly string[];
}

/** Generated metadata a host reads to load exactly one dialect. */
export interface PoServerMigrationsManifestV2 {
  readonly version: 2;
  readonly namespaces: readonly { readonly prefix: string; readonly dialects: readonly DbModelDialect[] }[];
  /** `contract` hashes the portable tables, so another dialect's model can be checked against them. */
  readonly models: readonly { readonly name: string; readonly contract: string }[];
  readonly dialects: { readonly [D in DbModelDialect]?: PoServerDialectArtifacts };
}

export type PoServerMigrationsManifest = PoServerMigrationsManifestV1 | PoServerMigrationsManifestV2;
