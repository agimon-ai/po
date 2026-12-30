import {
  type DbDialectModel,
  type DbDialectRuntime,
  type DbExecutor,
  type DbModelDialect,
  sanitizePluginDbPrefix,
  UnsupportedDialectError,
} from '@agimon-ai/po-contract/db';
import type { SQL } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import type { BaseSQLiteDatabase } from 'drizzle-orm/sqlite-core';

import type { AnyDbModelDescriptor, PortableTables, PostgresTables, SqliteTables } from '../dbModel';

/** What a SQLite write resolves with. */
export interface PoSqliteRunResult {
  readonly changes: number;
}
/** Raw Postgres statements resolve with plain row objects. */
export interface PoPgQueryResultHKT extends PgQueryResultHKT {
  readonly type: this['row'][];
}
type SqliteDatabaseOf<S extends SqliteTables> = BaseSQLiteDatabase<'async', PoSqliteRunResult, S>;

type Builders = 'select' | 'selectDistinct' | 'insert' | 'update' | 'delete';

interface QueryContext<Db, Tables> {
  readonly db: Db;
  readonly tables: Tables;
  /** Runs a raw query and resolves with plain row objects. */
  readonly rows: <T extends object>(query: SQL) => Promise<T[]>;
  /** Runs a raw statement whose rows are not needed. */
  readonly write: (query: SQL) => Promise<void>;
}
/**
 * Drizzle's builders are generic at every step of a chain, so the SQLite-only terminals (`.all()`, `.get()`, `.run()`)
 * cannot be typed away. The `po-db-portable-query` lint rule and tests on both dialects reject them instead.
 */
export type PortableContext<S extends SqliteTables> = QueryContext<Pick<SqliteDatabaseOf<S>, Builders>, S>;
/** Adds `db.run(sql)`, whose `changes` counts the rows a raw statement touched. */
export type SqliteContext<S extends SqliteTables> = QueryContext<Pick<SqliteDatabaseOf<S>, Builders | 'run'>, S>;
export type PostgresContext<P extends PostgresTables> = QueryContext<
  Pick<PgDatabase<PoPgQueryResultHKT, P>, Builders | 'selectDistinctOn'>,
  P
>;

interface EveryDialect<F extends SqliteTables, P extends PostgresTables, R> {
  readonly default?: undefined;
  readonly sqlite: (context: SqliteContext<F>) => R;
  readonly postgres: (context: PostgresContext<P>) => R;
}
interface DefaultDialect<S extends SqliteTables, F extends SqliteTables, P extends PostgresTables, R> {
  readonly default: (context: PortableContext<S>) => R;
  readonly sqlite?: (context: SqliteContext<F>) => R;
  readonly postgres?: (context: PostgresContext<P>) => R;
}
interface OnlySqlite<S extends SqliteTables, F extends SqliteTables, R> {
  readonly default?: (context: PortableContext<S>) => R;
  readonly sqlite: (context: SqliteContext<F>) => R;
  readonly postgres?: undefined;
}

/**
 * Runs one branch, for the few queries the dialects really express differently. The branch decides whether the call is
 * synchronous: a SQL fragment comes back as is, a builder or async branch as a promise of its rows.
 */
export interface QueryVariant<S extends SqliteTables, P extends PostgresTables, F extends SqliteTables = S> {
  <R>(branches: EveryDialect<F, P, Promise<R>>): Promise<R>;
  <R>(branches: DefaultDialect<S, F, P, Promise<R>>): Promise<R>;
  <R>(branches: EveryDialect<F, P, R>): R;
  <R>(branches: DefaultDialect<S, F, P, R>): R;
}
interface SqliteVariant<S extends SqliteTables, F extends SqliteTables> {
  <R>(branches: OnlySqlite<S, F, Promise<R>>): Promise<R>;
  <R>(branches: OnlySqlite<S, F, R>): R;
}

/**
 * One query API for every dialect, so a service is written once. `S` holds the portable tables, `P` the Postgres tables
 * and `F` all SQLite tables, including those only a SQLite branch may use. Await a builder for its rows.
 */
export interface PortableQuery<
  S extends SqliteTables,
  P extends PostgresTables = PostgresTables,
  F extends SqliteTables = S,
> extends PortableContext<S> {
  readonly dialect: DbModelDialect;
  readonly variant: [P] extends [never] ? SqliteVariant<S, F> : QueryVariant<S, P, F>;
}

/** The query `tx.query<Model>(name)` returns, for a helper that names its return type. */
export type ModelQuery<M extends AnyDbModelDescriptor> = PortableQuery<PortableTables<M>, M['postgres'], M['sqlite']>;

const isBranch = (key: string) => key === 'default' || key === 'sqlite' || key === 'postgres';
type Branch = (context: QueryContext<unknown, unknown>) => unknown;

function dispatch(dialect: DbModelDialect, context: QueryContext<unknown, unknown>) {
  const variant = (branches: Readonly<Record<string, Branch | undefined>>) => {
    const unknown = Object.keys(branches).find((key) => !isBranch(key));
    if (unknown) throw new Error(`Unknown query variant "${unknown}". Use default, sqlite or postgres.`);
    const branch = branches[dialect] ?? branches.default;
    if (!branch)
      throw new UnsupportedDialectError({ message: `This query has no ${dialect} or default variant.`, dialect });
    return branch(context);
  };
  // The public overloads describe what each branch returns; at runtime a branch's own value passes through.
  return variant as never;
}

/** The host's own runtime for this connection's dialect. Shared code never picks or bundles one. */
export function dialectRuntime({ dialect, dialectRuntime: runtime }: DbExecutor): DbDialectRuntime {
  if (runtime !== undefined && runtime.dialect === dialect) return runtime;
  throw new UnsupportedDialectError({
    message:
      runtime === undefined
        ? `This host opened a ${dialect} database without a query runtime. Open it through @agimon-ai/po-db-sqlite or @agimon-ai/po-db-postgres.`
        : `This host paired a ${runtime.dialect} query runtime with a ${dialect} database.`,
    dialect,
  });
}

/** Builds a model's tables for the dialect this host runs, under an admitted prefix. */
export function bindTables(runtime: DbDialectRuntime, prefix: string, model: DbDialectModel) {
  if (model.dialect !== runtime.dialect)
    throw new UnsupportedDialectError({
      message: `This model holds ${model.dialect} tables, and this host runs ${runtime.dialect}`,
      dialect: runtime.dialect,
    });
  return runtime.bindModel(model.tables, prefix);
}

/** An owner's model by logical name. Models arrive with the owner's admission, never from a service import. */
export function admittedModel(
  models: Readonly<Record<string, DbDialectModel>> | undefined,
  name: string,
  owner: string,
): DbDialectModel {
  if (!models || !Object.hasOwn(models, name)) throw new Error(`No database model "${name}" is admitted for ${owner}`);
  return models[name]!;
}

/** Every statement runs on `executor`, in its own dialect. */
export function portableQuery<S extends SqliteTables, P extends PostgresTables, F extends SqliteTables = S>(
  executor: DbExecutor,
  tables: ReturnType<typeof bindTables>,
): PortableQuery<S, P, F> {
  const runtime = dialectRuntime(executor);
  const { dialect } = runtime;
  const context = { ...runtime.openQuery(executor), tables };
  // The one place a dialect's own session is viewed as the canonical SQLite shape. AssertDialectParity proves the
  // tables match, and a variant branch sees the same objects under their real types.
  return {
    ...(context as unknown as PortableContext<S>),
    dialect,
    variant: dispatch(dialect, context),
  };
}

/**
 * For Po's own database internals, which already hold an admitted transaction. Every statement stays on `tx`: no second
 * connection and no nested transaction. Extension services use `tx.query()` on their namespace instead.
 */
export function executorQuery<M extends AnyDbModelDescriptor = never>(
  tx: DbExecutor,
  ownerPackage: string,
  name: M['name'],
): PortableQuery<PortableTables<M>, M['postgres'], M['sqlite']>;
export function executorQuery(tx: DbExecutor, ownerPackage: string, name: string) {
  const model = admittedModel(tx.admittedModels?.get(ownerPackage), name, ownerPackage);
  return portableQuery(tx, bindTables(dialectRuntime(tx), sanitizePluginDbPrefix(ownerPackage), model));
}
