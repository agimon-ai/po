// Vendored from Chord 1.8.0 by Earendil Works (MIT, see NOTICE).
import { lstat, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { StatementSync } from 'node:sqlite';
import { DatabaseSync } from 'node:sqlite';

import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@agimon-ai/po-contract/sqlite';
import { sqliteDbRuntime } from '@agimon-ai/po-db-sqlite';
import { Deferred, Effect, Exit } from 'effect';

import { ForwardedError } from '../../dataTypes/hostErrors';
/** Node SQLite connection settings for a database file. */
export type NodeSqliteDatabaseOptions = {
  /**
   * `read-only` opens an existing file for reads (another process may write it): no directory is made, nothing is
   * configured or checkpointed, and transactions are deferred (`BEGIN`), reading one snapshot. `read-write` by default.
   */
  readonly mode?: NodeSqliteMode;
  /** SQLite WAL auto-checkpoint threshold. SQLite and this adapter default to 1,000 pages; 0 disables it. */
  readonly walAutoCheckpointPages?: number;
  /** Time SQLite waits for a competing file lock. SQLite defaults to 0; this adapter defaults to 5,000 ms. */
  readonly busyTimeoutMs?: number;
};

/** How a connection opens its file. */
export type NodeSqliteMode = 'read-write' | 'read-only';

const DEFAULT_WAL_AUTO_CHECKPOINT_PAGES = 1_000;
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;

type TransactionScope = { active: boolean };

/**
 * Runs operations in call order. An operation starts immediately when nothing is running or waiting;
 * otherwise it waits for everything before it. An asynchronous operation holds the queue until it settles.
 */
class SerialOperationQueue {
  private tail: Effect.Effect<void> = Effect.void;
  private pending = 0;

  run<T>(operation: () => T): Promise<T> {
    if (this.pending > 0) return this.enqueue(operation);
    try {
      return Promise.resolve(operation());
    } catch (error) {
      return Promise.reject(error);
    }
  }

  runAsync<T>(operation: () => Promise<T>): Promise<T> {
    if (this.pending > 0) return this.enqueue(operation);
    this.pending++;
    // Publish the barrier before the operation starts, so calls it makes synchronously wait behind it.
    const barrier = Deferred.makeUnsafe<void>();
    this.tail = Deferred.await(barrier);
    let started: Promise<T>;
    try {
      started = operation();
    } catch (error) {
      started = Promise.reject(error);
    }
    return started.finally(() => {
      this.pending--;
      Deferred.doneUnsafe(barrier, Exit.void);
    });
  }

  private enqueue<T>(operation: () => T | Promise<T>): Promise<T> {
    this.pending++;
    const previous = this.tail;
    const done = Deferred.makeUnsafe<void>();
    this.tail = Deferred.await(done);
    return Effect.runPromise(
      previous.pipe(
        Effect.flatMap(() =>
          Effect.tryPromise({
            try: async () => await operation(),
            catch: (cause) => new ForwardedError({ cause }),
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            this.pending--;
            Deferred.doneUnsafe(done, Exit.void);
          }),
        ),
      ),
    ).catch((error: unknown) => {
      throw error instanceof ForwardedError ? error.cause : error;
    });
  }
}

/** How many prepared statements one connection keeps. */
const STATEMENT_CACHE_LIMIT = 256;

/**
 * Executes SQL on one connection. Prepared statements are cached per connection by SQL text, so the
 * database and its transaction handles share them across transactions. The cache keeps the
 * `STATEMENT_CACHE_LIMIT` most recently used statements, so callers generating SQL of unbounded shapes
 * cannot grow it without bound.
 */
abstract class NodeSqliteExecutor implements SqliteExecutor {
  protected readonly database: DatabaseSync;
  protected readonly statements: Map<string, StatementSync>;

  constructor(database: DatabaseSync, statements: Map<string, StatementSync>) {
    this.database = database;
    this.statements = statements;
  }

  exec(sql: string): Promise<void> {
    return this.runOperation(() => {
      this.database.exec(sql);
    });
  }

  run(sql: string, ...params: SqliteValue[]): Promise<void> {
    return this.runOperation(() => {
      this.statement(sql).run(...params);
    });
  }

  runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return this.runOperation(() => Number(this.statement(sql).run(...params).changes));
  }

  get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.runOperation(() => this.statement(sql).get(...params) as T | undefined);
  }

  all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.runOperation(() => this.statement(sql).all(...params) as T[]);
  }

  getRow(sql: string, ...params: SqliteValue[]): Promise<SqliteValue[] | undefined> {
    return this.runOperation(() => this.statement(sql, true).get(...params) as unknown as SqliteValue[] | undefined);
  }
  /** Positional rows, so joins with duplicate column names keep every column. */
  allRows(sql: string, ...params: SqliteValue[]): Promise<SqliteValue[][]> {
    return this.runOperation(() => this.statement(sql, true).all(...params) as unknown as SqliteValue[][]);
  }

  protected abstract runOperation<T>(operation: () => T): Promise<T>;

  private statement(sql: string, arrays = false): StatementSync {
    const statements = this.statements;
    // Array-mode statements are cached apart: `setReturnArrays` changes every later run of that statement.
    const key = arrays ? `\0rows\0${sql}` : sql;
    let statement = statements.get(key);
    if (statement !== undefined) {
      // Recency matters only once evictions come near: a small cache keeps one lookup per statement.
      if (statements.size > STATEMENT_CACHE_LIMIT / 2) {
        statements.delete(key);
        statements.set(key, statement);
      }
      return statement;
    }
    statement = this.database.prepare(sql);
    if (arrays) statement.setReturnArrays(true);
    statements.set(key, statement);
    // A Map iterates in insertion order: its first key is the least recently used statement.
    if (statements.size > STATEMENT_CACHE_LIMIT) statements.delete(statements.keys().next().value!);
    return statement;
  }
}

class NodeSqliteTransaction extends NodeSqliteExecutor {
  private readonly scope: TransactionScope;

  constructor(database: DatabaseSync, statements: Map<string, StatementSync>, scope: TransactionScope) {
    super(database, statements);
    this.scope = scope;
  }

  protected async runOperation<T>(operation: () => T): Promise<T> {
    if (!this.scope.active) throw new Error('SQLite transaction handle is no longer active');
    return operation();
  }
}

/** `SqliteDatabase` adapter backed by Node's built-in `node:sqlite`. */
export class NodeSqliteDatabase extends NodeSqliteExecutor implements SqliteDatabase {
  readonly dialectRuntime = sqliteDbRuntime;
  private readonly access = new SerialOperationQueue();
  private readonly mode: NodeSqliteMode;
  private closed = false;

  constructor(database: DatabaseSync, mode: NodeSqliteMode = 'read-write') {
    super(database, new Map());
    this.mode = mode;
  }

  transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    return this.access.runAsync(async () => {
      // A writer takes the write lock at once; a read-only connection cannot, and reads one snapshot.
      this.database.exec(this.mode === 'read-only' ? 'BEGIN' : 'BEGIN IMMEDIATE');
      const scope = { active: true };
      try {
        const result = await callback(new NodeSqliteTransaction(this.database, this.statements, scope));
        scope.active = false;
        this.database.exec('COMMIT');
        return result;
      } catch (error) {
        scope.active = false;
        try {
          this.database.exec('ROLLBACK');
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], 'SQLite transaction failed and rollback failed');
        }
        throw error instanceof Error ? error : new Error('SQLite transaction failed', { cause: error });
      }
    });
  }

  close(): Promise<void> {
    return this.access.run(() => {
      if (this.closed) return;
      this.closed = true;
      this.statements.clear();
      try {
        if (this.mode === 'read-write') this.database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } finally {
        this.database.close();
      }
    });
  }

  protected runOperation<T>(operation: () => T): Promise<T> {
    return this.access.run(operation);
  }
}

/** Only a missing path rules out recovery. Permission and other errors require a normal open. */
export async function sqliteFileExists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Open and configure a Node-backed SQLite database facade. */
export async function openNodeSqliteDatabase(
  path: string,
  options: NodeSqliteDatabaseOptions = {},
): Promise<NodeSqliteDatabase> {
  const checkpointPages = options.walAutoCheckpointPages ?? DEFAULT_WAL_AUTO_CHECKPOINT_PAGES;
  const timeout = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  if (options.mode === 'read-only')
    return new NodeSqliteDatabase(new DatabaseSync(path, { timeout, readOnly: true }), 'read-only');
  if (path !== ':memory:') await mkdir(dirname(path), { recursive: true });
  const database = new DatabaseSync(path, { timeout });
  const adapter = new NodeSqliteDatabase(database);
  try {
    await adapter.exec('PRAGMA journal_mode = WAL');
    await adapter.exec('PRAGMA synchronous = NORMAL');
    await adapter.exec(`PRAGMA wal_autocheckpoint = ${checkpointPages}`);
    return adapter;
  } catch (error) {
    try {
      database.close();
    } catch (closeError) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new AggregateError([error, closeError], `SQLite configuration failed (${detail}) and close failed`);
    }
    throw error instanceof Error ? error : new Error('SQLite configuration failed', { cause: error });
  }
}
