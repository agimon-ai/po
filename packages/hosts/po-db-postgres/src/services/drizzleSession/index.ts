import { assertSavepoints, type DbConnection, type DbExecutor, withSavepoint } from '@agimon-ai/po-contract/db';
import { entityKind, fillPlaceholders, type Query, type TablesRelationalConfig } from 'drizzle-orm';
import {
  PgDatabase,
  PgDialect,
  PgPreparedQuery,
  type PgQueryResultHKT,
  PgSession,
  PgTransaction,
  type PreparedQueryConfig,
} from 'drizzle-orm/pg-core';

import { mapResultRow, type SelectedFields, toDbValues } from './hydrate';

/** `db.execute(sql)` over a Po connection resolves with plain row objects. */
export interface PoPgQueryResultHKT extends PgQueryResultHKT {
  readonly type: this['row'][];
}

type RelationalSchema<TSchema extends TablesRelationalConfig> =
  | { fullSchema: Record<string, unknown>; schema: TSchema; tableNamesMap: Record<string, string> }
  | undefined;

type CustomResultMapper = (rows: unknown[][], mapColumnValue?: (value: unknown) => unknown) => unknown;

/**
 * Drizzle's Postgres dialect writing `?` placeholders: every `DbExecutor` takes `?` and the adapter rewrites them to its
 * native `$n` style.
 */
export class PoPgDialect extends PgDialect {
  static override readonly [entityKind]: string = 'PoPgDialect';

  override escapeParam(_num: number): string {
    return '?';
  }
}

/** One drizzle statement over a Po executor. Field selections read positional rows, so duplicate names survive. */
export class PoPgPreparedQuery<T extends PreparedQueryConfig = PreparedQueryConfig> extends PgPreparedQuery<T> {
  static override readonly [entityKind]: string = 'PoPgPreparedQuery';

  constructor(
    private readonly executor: DbExecutor,
    query: Query,
    private readonly fields: SelectedFields | undefined,
    private readonly customResultMapper: CustomResultMapper | undefined,
  ) {
    super(query, undefined, undefined);
  }

  private params(placeholderValues: Record<string, unknown> | undefined) {
    return toDbValues(fillPlaceholders(this.query.params, placeholderValues ?? {}));
  }

  override async execute(placeholderValues?: Record<string, unknown>): Promise<T['execute']> {
    const params = this.params(placeholderValues);
    if (!this.fields && !this.customResultMapper) return this.executor.all(this.query.sql, ...params);
    const rows = await this.executor.allRows(this.query.sql, ...params);
    if (this.customResultMapper) return this.customResultMapper(rows);
    const joins = (this as unknown as { joinsNotNullableMap?: Record<string, boolean> }).joinsNotNullableMap;
    return rows.map((row) => mapResultRow(this.fields as SelectedFields, row, joins));
  }

  async all(placeholderValues?: Record<string, unknown>): Promise<T['all']> {
    return this.executor.all(this.query.sql, ...this.params(placeholderValues));
  }
}

/**
 * A drizzle Postgres session over a Po `DbConnection` (or one of its transaction handles). No raw driver: every
 * statement goes through the connection.
 */
export class PoPgDrizzleSession<
  TFullSchema extends Record<string, unknown> = Record<string, never>,
  TSchema extends TablesRelationalConfig = Record<string, never>,
> extends PgSession<PoPgQueryResultHKT, TFullSchema, TSchema> {
  static override readonly [entityKind]: string = 'PoPgDrizzleSession';

  constructor(
    readonly connection: DbConnection,
    readonly executor: DbExecutor,
    readonly pgDialect: PoPgDialect,
    readonly schema: RelationalSchema<TSchema>,
  ) {
    super(pgDialect);
  }

  override prepareQuery<T extends PreparedQueryConfig = PreparedQueryConfig>(
    query: Query,
    fields: SelectedFields | undefined,
    _name: string | undefined,
    _isResponseInArrayMode: boolean,
    customResultMapper?: CustomResultMapper,
  ): PgPreparedQuery<T> {
    return new PoPgPreparedQuery<T>(this.executor, query, fields, customResultMapper);
  }

  /**
   * Delegates to `connection.transaction`, which owns isolation (serializable with retry on Postgres), so drizzle's
   * per-transaction config is not applied and the callback must be retry-safe.
   */
  override transaction<T>(transaction: (tx: PoPgDrizzleTransaction<TFullSchema, TSchema>) => Promise<T>): Promise<T> {
    return this.connection.transaction((handle) => {
      const session = new PoPgDrizzleSession<TFullSchema, TSchema>(
        this.connection,
        handle,
        this.pgDialect,
        this.schema,
      );
      return transaction(new PoPgDrizzleTransaction(this.pgDialect, session, this.schema));
    });
  }
}

/** A drizzle Postgres transaction; nested ones are savepoints where the connection has them. */
export class PoPgDrizzleTransaction<
  TFullSchema extends Record<string, unknown> = Record<string, never>,
  TSchema extends TablesRelationalConfig = Record<string, never>,
> extends PgTransaction<PoPgQueryResultHKT, TFullSchema, TSchema> {
  static override readonly [entityKind]: string = 'PoPgDrizzleTransaction';

  override async transaction<T>(
    transaction: (tx: PoPgDrizzleTransaction<TFullSchema, TSchema>) => Promise<T>,
  ): Promise<T> {
    const session = (this as unknown as { session: PoPgDrizzleSession<TFullSchema, TSchema> }).session;
    assertSavepoints(session.connection.capabilities);
    const nested = new PoPgDrizzleTransaction<TFullSchema, TSchema>(
      session.pgDialect,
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

/** The drizzle database the runtime opens for a Postgres connection. */
export class PoPgDatabase<TFullSchema extends Record<string, unknown> = Record<string, never>> extends PgDatabase<
  PoPgQueryResultHKT,
  TFullSchema
> {
  static override readonly [entityKind]: string = 'PoPgDatabase';
}
