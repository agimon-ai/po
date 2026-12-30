import {
  type DbCapabilities,
  type DbConnection,
  type DbExecutor,
  type DbOpenTarget,
  type DbValue,
  type PoDbAdapterService,
  toDollarPlaceholders,
  UnsupportedDialectError,
} from '@agimon-ai/po-contract/db';
import { Effect } from 'effect';
import pg from 'pg';

import {
  POSTGRES_DEFAULT_MAX_CONNECTIONS,
  POSTGRES_DEFAULT_RETRY,
  POSTGRES_DEFAULT_SCHEMA,
  POSTGRES_INT8_OID,
  POSTGRES_NUMERIC_OID,
  POSTGRES_RETRYABLE_SQLSTATES,
  POSTGRES_SAFE_NUMERIC_DIGITS,
  POSTGRES_SCHEMA_PATTERN,
} from '../../constants/postgres';
import {
  InvalidPostgresSchemaError,
  PostgresRetryExhaustedError,
  PostgresTransactionClosedError,
} from '../../dataTypes/postgresAdapterErrors';
import type {
  CreatePostgresDbAdapterOptions,
  PgClientLike,
  PgPoolLike,
  PgQueryConfig,
  PostgresRetryOptions,
} from '../../schemas/postgresAdapter';
import { postgresDbRuntime } from '../dbRuntime';

/** What one Postgres connection can do. Every Po process shares the database, so migrations take an advisory lock. */
export const POSTGRES_DB_CAPABILITIES: DbCapabilities = Object.freeze({
  dialect: 'postgres',
  placeholderStyle: 'dollar',
  isolation: 'serializable-retry',
  supportsSavepoints: true,
  supportsReturning: true,
  maxBindParams: 65_535,
  // A text or bytea value holds at most 1 GB.
  maxStringBytes: 1_073_741_823,
  sharedDatabase: true,
  supportsConcurrentWrites: true,
  supportsSchemas: true,
});

const RETRYABLE = new Set<string>(POSTGRES_RETRYABLE_SQLSTATES);

/** int8 (COUNT, BIGINT columns) as a number when it is a safe integer, otherwise a bigint. */
export function parsePostgresInt8(value: string): number | bigint {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : BigInt(value);
}

/** numeric (SUM, AVG) as a number when a double holds it exactly enough, otherwise the exact text. */
export function parsePostgresNumeric(value: string): number | string {
  const number = Number(value);
  const digits = value.replace(/^-/u, '').replace('.', '').replace(/^0+/u, '');
  return Number.isFinite(number) && digits.length <= POSTGRES_SAFE_NUMERIC_DIGITS ? number : value;
}

/** Per-query type parsers, so the process-wide `pg.types` registry stays untouched. */
export const POSTGRES_TYPE_PARSERS: NonNullable<PgQueryConfig['types']> = {
  getTypeParser: (oid, format) => {
    if (oid === POSTGRES_INT8_OID) return parsePostgresInt8;
    if (oid === POSTGRES_NUMERIC_OID) return parsePostgresNumeric;
    return (pg.types.getTypeParser as (oid: number, format?: string) => (value: string) => unknown)(oid, format);
  },
};

// pg binds Uint8Array views as bytea using their exact offset and length.
const bind = (value: DbValue): unknown => (typeof value === 'bigint' ? value.toString() : value);

/** Drivers that hand back bigints (PGlite) get the same safe-number mapping as the int8 parser. */
const outValue = (value: unknown): unknown =>
  typeof value === 'bigint' && Number.isSafeInteger(Number(value)) ? Number(value) : value;

const outObject = (row: unknown): object =>
  Object.fromEntries(Object.entries(row as Record<string, unknown>).map(([key, value]) => [key, outValue(value)]));

/** The SQLSTATE of a driver error, also when another error wraps it. */
export function postgresSqlState(error: unknown): string | undefined {
  for (let current: unknown = error, depth = 0; current !== null && typeof current === 'object' && depth < 4; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/u.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function checkSchema(schema: string): string {
  if (!POSTGRES_SCHEMA_PATTERN.test(schema))
    throw new InvalidPostgresSchemaError({
      message: `Postgres schema ${JSON.stringify(schema)} must be a lowercase identifier`,
      schema,
    });
  return schema;
}

type WithClient = <R>(use: (client: PgClientLike) => Promise<R>) => Promise<R>;

function executor(withClient: WithClient): DbExecutor {
  const query = (sql: string, params: readonly DbValue[], rowMode?: 'array') =>
    withClient((client) =>
      client.query({
        text: toDollarPlaceholders(sql),
        values: params.map(bind),
        types: POSTGRES_TYPE_PARSERS,
        ...(rowMode === undefined ? {} : { rowMode }),
      }),
    );
  return {
    dialect: 'postgres',
    dialectRuntime: postgresDbRuntime,
    exec: async (sql) => {
      await withClient((client) => client.query({ text: sql }));
    },
    run: async (sql, ...params) => {
      await query(sql, params);
    },
    runCounted: async (sql, ...params) => (await query(sql, params)).rowCount ?? 0,
    get: async <T extends object>(sql: string, ...params: DbValue[]) => {
      const row = (await query(sql, params)).rows[0];
      return row === undefined ? undefined : (outObject(row) as T);
    },
    all: async <T extends object>(sql: string, ...params: DbValue[]) =>
      (await query(sql, params)).rows.map((row) => outObject(row) as T),
    allRows: async (sql, ...params) =>
      (await query(sql, params, 'array')).rows.map((row) => (row as unknown[]).map(outValue) as DbValue[]),
  };
}

interface ResolvedRetry {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly random: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

const resolveRetry = (retry: PostgresRetryOptions | undefined): ResolvedRetry => ({
  maxAttempts: Math.max(1, retry?.maxAttempts ?? POSTGRES_DEFAULT_RETRY.maxAttempts),
  baseDelayMs: retry?.baseDelayMs ?? POSTGRES_DEFAULT_RETRY.baseDelayMs,
  maxDelayMs: retry?.maxDelayMs ?? POSTGRES_DEFAULT_RETRY.maxDelayMs,
  random: retry?.random ?? Math.random,
  sleep: retry?.sleep ?? ((ms) => Effect.runPromise(Effect.sleep(ms))),
});

export interface PostgresConnectionOptions {
  readonly schemaOnly?: boolean;
  readonly schema: string;
  readonly retry?: PostgresRetryOptions;
  /** Which schema each pooled client's session search_path points at; shared by connections over one pool. */
  readonly searchPaths?: WeakMap<PgClientLike, string>;
  readonly onClose?: () => Promise<void>;
}

/**
 * A `DbConnection` over a pg pool. Statements outside a transaction run on any pooled client with its search_path set
 * to the schema; a transaction pins one client for its callback only, at SERIALIZABLE, and re-runs the callback with
 * jittered backoff on a serialization failure or deadlock.
 */
export function createPostgresConnection(pool: PgPoolLike, options: PostgresConnectionOptions): DbConnection {
  const schema = checkSchema(options.schema);
  const searchPath = options.schemaOnly ? `"${schema}"` : `"${schema}", public`;
  const retry = resolveRetry(options.retry);
  const searchPaths = options.searchPaths ?? new WeakMap<PgClientLike, string>();
  let closed = false;

  const withPooledClient: WithClient = async (use) => {
    const client = await pool.connect();
    let broken = false;
    try {
      if (searchPaths.get(client) !== searchPath) {
        await client.query({ text: `SET search_path TO ${searchPath}` });
        searchPaths.set(client, searchPath);
      }
      return await use(client);
    } catch (error) {
      broken = postgresSqlState(error) === undefined;
      throw error;
    } finally {
      // A non-SQL failure (dropped socket) may leave the client unusable: destroy it instead of pooling it.
      client.release(broken || undefined);
    }
  };

  const attempt = async <T>(callback: (tx: DbExecutor) => Promise<T>): Promise<T> => {
    const client = await pool.connect();
    let open = true;
    let destroy = false;
    try {
      await client.query({ text: 'BEGIN ISOLATION LEVEL SERIALIZABLE' });
      await client.query({ text: `SET LOCAL search_path TO ${searchPath}` });
      const handle = executor(async (use) => {
        if (!open)
          throw new PostgresTransactionClosedError({ message: 'The transaction handle was used after it settled' });
        return use(client);
      });
      const result = await callback(handle);
      await client.query({ text: 'COMMIT' });
      return result;
    } catch (error) {
      try {
        await client.query({ text: 'ROLLBACK' });
      } catch {
        destroy = true;
      }
      throw error;
    } finally {
      open = false;
      client.release(destroy || undefined);
    }
  };

  return {
    ...executor(withPooledClient),
    capabilities: POSTGRES_DB_CAPABILITIES,
    async transaction<T>(callback: (tx: DbExecutor) => Promise<T>): Promise<T> {
      for (let tries = 1; ; tries++) {
        try {
          return await attempt(callback);
        } catch (error) {
          const sqlState = postgresSqlState(error);
          if (sqlState === undefined || !RETRYABLE.has(sqlState)) throw error;
          if (tries >= retry.maxAttempts)
            throw new PostgresRetryExhaustedError({
              message: `A serializable transaction failed with SQLSTATE ${sqlState} ${tries} times`,
              attempts: tries,
              sqlState,
              cause: error,
            });
          const ceiling = Math.min(retry.maxDelayMs, retry.baseDelayMs * 2 ** (tries - 1));
          await retry.sleep(Math.round(ceiling * retry.random()));
        }
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      await options.onClose?.();
    },
  };
}

/**
 * Po's Postgres `po/db-adapter`: one pool shared by every connection it opens (host database and sessions). Each
 * remote target opens in its schema (default `po_host`), created on open. Only remote targets open here.
 */
export function createPostgresDbAdapter(options: CreatePostgresDbAdapterOptions): PoDbAdapterService {
  const defaultSchema = checkSchema(options.schema ?? POSTGRES_DEFAULT_SCHEMA);
  const searchPaths = new WeakMap<PgClientLike, string>();
  let pool: PgPoolLike | undefined = options.pool;
  let users = 0;

  const acquire = (): PgPoolLike => {
    pool ??= new pg.Pool({
      connectionString: options.connectionString,
      max: options.maxConnections ?? POSTGRES_DEFAULT_MAX_CONNECTIONS,
    }) as unknown as PgPoolLike;
    users += 1;
    return pool;
  };
  const release = async (): Promise<void> => {
    users -= 1;
    if (users > 0 || options.pool !== undefined || pool === undefined) return;
    const owned = pool;
    pool = undefined;
    await owned.end();
  };

  return {
    abiVersion: 1,
    dialect: 'postgres',
    dialectRuntime: postgresDbRuntime,
    capabilities: POSTGRES_DB_CAPABILITIES,
    async open(target: DbOpenTarget) {
      if (target.kind !== 'remote')
        throw new UnsupportedDialectError({
          message: `The Postgres adapter opens remote targets, not ${target.kind}`,
          dialect: 'postgres',
        });
      const schema = checkSchema(target.schema ?? defaultSchema);
      const connection = createPostgresConnection(acquire(), {
        schema,
        searchPaths,
        schemaOnly: options.initializeSchema === false,
        onClose: release,
        ...(options.retry === undefined ? {} : { retry: options.retry }),
      });
      if (options.initializeSchema === false) return connection;
      try {
        await connection.exec(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
      } catch (error) {
        // Two processes creating the schema at once: the loser sees a duplicate, which is the outcome it wanted.
        const sqlState = postgresSqlState(error);
        if (sqlState !== '23505' && sqlState !== '42P06') {
          await connection.close();
          throw error;
        }
      }
      return connection;
    },
  };
}
