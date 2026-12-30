import { assertSavepoints, type DbConnection, type DbExecutor, withSavepoint } from '@agimon-ai/po-contract/db';
import { entityKind, fillPlaceholders, type Query, type TablesRelationalConfig } from 'drizzle-orm';
import {
  BaseSQLiteDatabase,
  type PreparedQueryConfig,
  SQLiteAsyncDialect,
  type SQLiteExecuteMethod,
  SQLitePreparedQuery,
  SQLiteSession,
  SQLiteTransaction,
} from 'drizzle-orm/sqlite-core';

import { mapResultRow, type SelectedFields, toDbValues } from './hydrate';

/** What a drizzle `run()` resolves with over a Po connection. */
export interface PoSqliteRunResult {
  readonly changes: number;
}

type RelationalSchema<TSchema extends TablesRelationalConfig> =
  | { fullSchema: Record<string, unknown>; schema: TSchema; tableNamesMap: Record<string, string> }
  | undefined;

type CustomResultMapper = (rows: unknown[][], mapColumnValue?: (value: unknown) => unknown) => unknown;

/** One drizzle statement over a Po executor. Field selections read positional rows, so duplicate names survive. */
export class PoSqlitePreparedQuery<
  T extends PreparedQueryConfig = PreparedQueryConfig & { type: 'async' },
> extends SQLitePreparedQuery<T> {
  static override readonly [entityKind]: string = 'PoSqlitePreparedQuery';

  constructor(
    private readonly executor: DbExecutor,
    query: Query,
    executeMethod: SQLiteExecuteMethod,
    private readonly fields: SelectedFields | undefined,
    private readonly customResultMapper: CustomResultMapper | undefined,
  ) {
    super('async', executeMethod, query);
  }

  private params(placeholderValues: Record<string, unknown> | undefined) {
    return toDbValues(fillPlaceholders(this.query.params, placeholderValues ?? {}));
  }

  private hydrate(rows: unknown[][]): unknown[] {
    if (this.customResultMapper) return [this.customResultMapper(rows)].flat();
    const joins = (this as unknown as { joinsNotNullableMap?: Record<string, boolean> }).joinsNotNullableMap;
    return rows.map((row) => mapResultRow(this.fields as SelectedFields, row, joins));
  }

  override async run(placeholderValues?: Record<string, unknown>): Promise<T['run']> {
    return { changes: await this.executor.runCounted(this.query.sql, ...this.params(placeholderValues)) };
  }

  override async all(placeholderValues?: Record<string, unknown>): Promise<T['all']> {
    const params = this.params(placeholderValues);
    if (!this.fields && !this.customResultMapper) return this.executor.all(this.query.sql, ...params);
    const rows = await this.executor.allRows(this.query.sql, ...params);
    return this.customResultMapper ? this.customResultMapper(rows) : this.hydrate(rows);
  }

  override async get(placeholderValues?: Record<string, unknown>): Promise<T['get']> {
    const params = this.params(placeholderValues);
    if (!this.fields && !this.customResultMapper) return this.executor.get(this.query.sql, ...params);
    const row = this.executor.getRow
      ? await this.executor.getRow(this.query.sql, ...params)
      : (await this.executor.allRows(this.query.sql, ...params))[0];
    if (row === undefined) return undefined;
    return this.customResultMapper ? this.customResultMapper([row]) : this.hydrate([row])[0];
  }

  override async values(placeholderValues?: Record<string, unknown>): Promise<T['values']> {
    return this.executor.allRows(this.query.sql, ...this.params(placeholderValues));
  }
}

/**
 * A drizzle SQLite session over a Po `DbConnection` (or one of its transaction handles). No raw driver: every statement
 * goes through the connection, so the same code runs on Node SQLite and Durable Objects.
 */
export class PoSqliteDrizzleSession<
  TFullSchema extends Record<string, unknown> = Record<string, never>,
  TSchema extends TablesRelationalConfig = Record<string, never>,
> extends SQLiteSession<'async', PoSqliteRunResult, TFullSchema, TSchema> {
  static override readonly [entityKind]: string = 'PoSqliteDrizzleSession';

  constructor(
    readonly connection: DbConnection,
    readonly executor: DbExecutor,
    readonly sqliteDialect: SQLiteAsyncDialect,
    readonly schema: RelationalSchema<TSchema>,
  ) {
    super(sqliteDialect);
  }

  override prepareQuery(
    query: Query,
    fields: SelectedFields | undefined,
    executeMethod: SQLiteExecuteMethod,
    _isResponseInArrayMode: boolean,
    customResultMapper?: CustomResultMapper,
  ): PoSqlitePreparedQuery<PreparedQueryConfig & { type: 'async' }> {
    return new PoSqlitePreparedQuery(this.executor, query, executeMethod, fields, customResultMapper);
  }

  /** Delegates to `connection.transaction`, so retries, locking and isolation stay the connection's. */
  override transaction<T>(
    transaction: (tx: PoSqliteDrizzleTransaction<TFullSchema, TSchema>) => Promise<T>,
  ): Promise<T> {
    return this.connection.transaction((handle) => {
      const session = new PoSqliteDrizzleSession<TFullSchema, TSchema>(
        this.connection,
        handle,
        this.sqliteDialect,
        this.schema,
      );
      return transaction(new PoSqliteDrizzleTransaction('async', this.sqliteDialect, session, this.schema));
    });
  }
}

/** A drizzle SQLite transaction; nested ones are savepoints where the connection has them. */
export class PoSqliteDrizzleTransaction<
  TFullSchema extends Record<string, unknown> = Record<string, never>,
  TSchema extends TablesRelationalConfig = Record<string, never>,
> extends SQLiteTransaction<'async', PoSqliteRunResult, TFullSchema, TSchema> {
  static override readonly [entityKind]: string = 'PoSqliteDrizzleTransaction';

  override async transaction<T>(
    transaction: (tx: PoSqliteDrizzleTransaction<TFullSchema, TSchema>) => Promise<T>,
  ): Promise<T> {
    const session = (this as unknown as { session: PoSqliteDrizzleSession<TFullSchema, TSchema> }).session;
    assertSavepoints(session.connection.capabilities);
    const nested = new PoSqliteDrizzleTransaction<TFullSchema, TSchema>(
      'async',
      session.sqliteDialect,
      session,
      this.schema,
      this.nestedIndex + 1,
    );
    return withSavepoint(
      (sql) => session.executor.exec(sql),
      `po_sp${this.nestedIndex + 1}`,
      () => transaction(nested),
    );
  }
}

/** The drizzle database the runtime opens for a SQLite connection. */
export class PoSqliteDatabase<
  TFullSchema extends Record<string, unknown> = Record<string, never>,
> extends BaseSQLiteDatabase<'async', PoSqliteRunResult, TFullSchema> {
  static override readonly [entityKind]: string = 'PoSqliteDatabase';
}
