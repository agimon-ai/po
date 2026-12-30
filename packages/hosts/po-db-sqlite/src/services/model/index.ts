import { formatPluginDbObjectName } from '@agimon-ai/po-contract/db';
import { getTableName } from 'drizzle-orm';
import { index, sqliteTableCreator, type SQLiteTable, uniqueIndex } from 'drizzle-orm/sqlite-core';

/** A table creator whose names all start with the owner's prefix. */
export const poSqliteTable = (prefix: string) => sqliteTableCreator((name) => formatPluginDbObjectName(prefix, name));

/** Table and index helpers for one owner. Names stay inside `${prefix}_` and the identifier length limit. */
export function sqliteModelTools(prefix: string) {
  const constraintName = (name: string) => formatPluginDbObjectName(prefix, name);
  return {
    prefix,
    table: poSqliteTable(prefix),
    constraintName,
    index: (name: string) => index(constraintName(name)),
    uniqueIndex: (name: string) => uniqueIndex(constraintName(name)),
  };
}
export type SqliteModelTools = ReturnType<typeof sqliteModelTools>;
export type SqliteTables = Record<string, SQLiteTable>;

export interface SqliteModel<
  T extends SqliteTables = SqliteTables,
  X extends string = string,
  C extends string = string,
  E extends string = string,
> {
  readonly dialect: 'sqlite';
  readonly tables: (tools: SqliteModelTools) => T;
  /** Statements Drizzle cannot generate, such as triggers and FTS5 tables. Read by the build only. */
  readonly extensions?: (prefix: string) => readonly string[];
  /** Tables PostgreSQL does not have, such as projections. Only a SQLite variant may use them. */
  readonly sqliteOnlyTables?: readonly X[];
  /** `table.column` names PostgreSQL does not have, such as a generated index column. */
  readonly sqliteOnlyColumns?: readonly C[];
  /** `table.column` names every insert must supply, because PostgreSQL does not fill them as SQLite does. */
  readonly explicitOnInsert?: readonly E[];
  /** Builds the tables under `prefix` and refuses any other table. */
  bind(prefix: string): T;
}

/** Declares one logical model's SQLite tables. No driver and no connection, so the build can load it. */
export function defineSqliteModel<
  T extends SqliteTables,
  const X extends string = never,
  const C extends string = never,
  const E extends string = never,
>(
  tables: SqliteModel<T>['tables'],
  options: Omit<SqliteModel<T, X, C, E>, 'dialect' | 'tables' | 'bind'> = {},
): SqliteModel<T, X, C, E> {
  return { dialect: 'sqlite', tables, ...options, bind: (prefix) => bindSqliteTables(tables, prefix) };
}

export function bindSqliteTables<T extends SqliteTables>(tables: SqliteModel<T>['tables'], prefix: string): T {
  const bound = tables(sqliteModelTools(prefix));
  for (const table of Object.values(bound))
    if (!getTableName(table).startsWith(prefix + '_')) throw new Error('Table outside admitted database namespace');
  return bound;
}
