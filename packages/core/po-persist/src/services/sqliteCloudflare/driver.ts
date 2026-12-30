// Vendored from Chord 1.8.0 by Earendil Works (MIT, see NOTICE).
import { DURABLE_OBJECT_SQLITE_DB_CAPABILITIES, UnsupportedCapabilityError } from '@agimon-ai/po-contract/db';
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@agimon-ai/po-contract/sqlite';

/** Values a Durable Object SQL binding accepts and returns. */
type DurableObjectSqlValue = ArrayBuffer | string | number | null;

/**
 * The parts of a SQLite-backed Durable Object's `ctx.storage` this adapter uses, typed structurally so the package
 * needs no Workers type dependency.
 */
export type DurableObjectSqliteStorage = {
  readonly sql: {
    exec(
      query: string,
      ...bindings: DurableObjectSqlValue[]
    ): {
      next():
        | { readonly done?: false; readonly value: Record<string, DurableObjectSqlValue> }
        | { readonly done: true; readonly value?: undefined };
      raw?(): Iterable<DurableObjectSqlValue[]>;
      toArray(): Record<string, DurableObjectSqlValue>[];
    };
  };
  transaction<T>(closure: () => Promise<T>): Promise<T>;
};

/** Runs synchronous operations immediately when idle and holds queued calls behind a transaction. */
class SerialQueue {
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;

  run<T>(operation: () => T | Promise<T>): Promise<T> {
    if (this.pending > 0) return this.enqueue(operation);
    try {
      return Promise.resolve(operation());
    } catch (error) {
      return Promise.reject(error);
    }
  }

  hold<T>(operation: () => Promise<T>): Promise<T> {
    return this.enqueue(operation);
  }

  private enqueue<T>(operation: () => T | Promise<T>): Promise<T> {
    this.pending++;
    const result = this.tail.then(operation).finally(() => {
      this.pending--;
    });
    this.tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
}

const storageQueues = new WeakMap<DurableObjectSqliteStorage, SerialQueue>();

function queueFor(storage: DurableObjectSqliteStorage): SerialQueue {
  let queue = storageQueues.get(storage);
  if (queue === undefined) {
    queue = new SerialQueue();
    storageQueues.set(storage, queue);
  }
  return queue;
}

/** Durable Object SQL binds numbers as doubles: a `bigint` outside the safe integer range would lose precision. */
function bindValue(value: SqliteValue): DurableObjectSqlValue {
  const { maxStringBytes } = DURABLE_OBJECT_SQLITE_DB_CAPABILITIES;
  if (
    (value instanceof Uint8Array && value.byteLength > maxStringBytes) ||
    (typeof value === 'string' &&
      value.length * 3 > maxStringBytes &&
      new TextEncoder().encode(value).byteLength > maxStringBytes)
  ) {
    throw new RangeError(`Durable Object SQL values cannot exceed ${maxStringBytes} bytes`);
  }
  if (value instanceof Uint8Array) return value.slice().buffer as ArrayBuffer;
  if (typeof value !== 'bigint') return value;
  if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`Durable Object SQL cannot bind ${value} without losing precision`);
  }
  return Number(value);
}

function bind(params: readonly SqliteValue[]): DurableObjectSqlValue[] {
  const { maxBindParams } = DURABLE_OBJECT_SQLITE_DB_CAPABILITIES;
  if (params.length > maxBindParams)
    throw new RangeError(`Durable Object SQL accepts at most ${maxBindParams} parameters`);
  return params.map(bindValue);
}

/** A row as returned, with `BLOB` columns converted to `Uint8Array` in place; no other copy is made. */
function row<T>(row: Record<string, DurableObjectSqlValue>): T {
  for (const key in row) {
    const value = row[key];
    if (value instanceof ArrayBuffer) (row as Record<string, unknown>)[key] = new Uint8Array(value);
  }
  return row as T;
}

/** Executes SQL through `ctx.storage.sql`, which has no separate prepare step. */
class DurableObjectSqliteExecutor implements SqliteExecutor {
  protected readonly storage: DurableObjectSqliteStorage;

  constructor(storage: DurableObjectSqliteStorage) {
    this.storage = storage;
  }

  async exec(sql: string): Promise<void> {
    this.check();
    this.storage.sql.exec(sql).toArray();
  }

  async run(sql: string, ...params: SqliteValue[]): Promise<void> {
    this.check();
    this.storage.sql.exec(sql, ...bind(params)).toArray();
  }

  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    this.check();
    this.storage.sql.exec(sql, ...bind(params)).toArray();
    // The cursor's `rowsWritten` is a billing count that includes index writes; SQLite's own count is exact.
    const counted = this.storage.sql.exec('SELECT changes() AS changes').toArray()[0];
    return counted ? Number(counted.changes) : 0;
  }

  async get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    this.check();
    // Drain the cursor before subsequent schema changes, even for a single-row read.
    const result = this.storage.sql.exec(sql, ...bind(params)).toArray()[0];
    return result && row<T>(result);
  }

  async all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    this.check();
    return this.storage.sql
      .exec(sql, ...bind(params))
      .toArray()
      .map((value) => row<T>(value));
  }

  private rawRows(sql: string, params: SqliteValue[]) {
    this.check();
    const cursor = this.storage.sql.exec(sql, ...bind(params));
    if (!cursor.raw)
      throw new UnsupportedCapabilityError({
        capability: 'allRows',
        message: 'Durable Object SQL cursor lacks raw positional rows',
      });
    return cursor.raw();
  }
  async getRow(sql: string, ...params: SqliteValue[]) {
    for (const values of this.rawRows(sql, params))
      return values.map((value) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value));
    return undefined;
  }
  async allRows(sql: string, ...params: SqliteValue[]): Promise<SqliteValue[][]> {
    return Array.from(this.rawRows(sql, params), (values) =>
      values.map((value) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value)),
    );
  }

  /** Throws when this handle may no longer run SQL. */
  protected check(): void {}
}

/** The handle a transaction callback receives; invalid once the callback settles. */
class DurableObjectSqliteTransaction extends DurableObjectSqliteExecutor {
  active = true;

  protected override check(): void {
    if (!this.active) throw new Error('SQLite transaction handle is no longer active');
  }
}

/**
 * `SqliteDatabase` adapter for the SQLite storage of a Cloudflare Durable Object. Adapters given the same storage
 * object share a queue; direct calls to the underlying storage bypass it. Integers are JavaScript numbers; binding a
 * `bigint` outside the safe integer range throws.
 */
export class DurableObjectSqliteDatabase extends DurableObjectSqliteExecutor implements SqliteDatabase {
  private readonly queue: SerialQueue;
  constructor(storage: DurableObjectSqliteStorage) {
    super(storage);
    this.queue = queueFor(storage);
  }

  override exec(sql: string): Promise<void> {
    return this.queue.run(() => super.exec(sql));
  }

  override run(sql: string, ...params: SqliteValue[]): Promise<void> {
    return this.queue.run(() => super.run(sql, ...params));
  }

  override runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return this.queue.run(() => super.runCounted(sql, ...params));
  }

  override get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.queue.run(() => super.get<T>(sql, ...params));
  }

  override all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.queue.run(() => super.all<T>(sql, ...params));
  }

  override getRow(sql: string, ...params: SqliteValue[]) {
    return this.queue.run(() => super.getRow(sql, ...params));
  }
  override allRows(sql: string, ...params: SqliteValue[]): Promise<SqliteValue[][]> {
    return this.queue.run(() => super.allRows(sql, ...params));
  }

  /** `ctx.storage.transaction()` commits when the callback resolves and rolls back when it rejects. */
  transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    return this.queue.hold(() =>
      this.storage.transaction(async () => {
        const transaction = new DurableObjectSqliteTransaction(this.storage);
        try {
          return await callback(transaction);
        } finally {
          transaction.active = false;
        }
      }),
    );
  }

  /**
   * Waits for queued work. The Durable Object owns its storage and its composition reuses one handle across
   * storage opens, so close never fences the handle.
   */
  close(): Promise<void> {
    return this.queue.run(() => {});
  }
}
