/** One query as the driver takes it: pg's `QueryConfig` subset Po uses. */
export interface PgQueryConfig {
  readonly text: string;
  readonly values?: readonly unknown[];
  readonly rowMode?: 'array';
  readonly types?: { getTypeParser(oid: number, format?: string): (value: string) => unknown };
}

export interface PgQueryResultLike {
  readonly rows: readonly unknown[];
  readonly rowCount: number | null;
}

/** A checked-out connection; `release` returns it to the pool (`true` or an error destroys it). */
export interface PgClientLike {
  query(config: PgQueryConfig): Promise<PgQueryResultLike>;
  release(destroy?: boolean | Error): void;
}

/** The part of a `pg.Pool` the adapter uses, so tests can drive another engine behind the same code. */
export interface PgPoolLike {
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
}

export interface PostgresRetryOptions {
  /** Attempts per transaction, the first included. Default 5. */
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  /** Injected for tests. */
  readonly random?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

interface PostgresAdapterCommonOptions {
  /** Schema a target without one opens in. Default `po_host`. */
  readonly schema?: string;
  /** False for schema inspection: never initialize a missing schema or fall back to public tables. */
  readonly initializeSchema?: boolean;
  readonly retry?: PostgresRetryOptions;
}

/**
 * Either a DSN the adapter builds its own pool from (ended when the last connection closes), or a pool the caller
 * owns and ends. Never put a DSN in config.yaml: the CLI reads it from an environment variable or a 0600 file.
 */
export type CreatePostgresDbAdapterOptions = PostgresAdapterCommonOptions &
  (
    | { readonly connectionString: string; readonly maxConnections?: number; readonly pool?: never }
    | { readonly pool: PgPoolLike; readonly connectionString?: never; readonly maxConnections?: never }
  );
