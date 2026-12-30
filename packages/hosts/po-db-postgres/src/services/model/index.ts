import { formatPluginDbObjectName } from '@agimon-ai/po-contract/db';
import { getTableName } from 'drizzle-orm';
import { index, pgTableCreator, type PgTable, uniqueIndex } from 'drizzle-orm/pg-core';

/** A table creator whose names all start with the owner's prefix. */
export const poPgTable = (prefix: string) => pgTableCreator((name) => formatPluginDbObjectName(prefix, name));

/** Table and index helpers for one owner. Names stay inside `${prefix}_` and the identifier length limit. */
export function postgresModelTools(prefix: string) {
  const constraintName = (name: string) => formatPluginDbObjectName(prefix, name);
  return {
    prefix,
    table: poPgTable(prefix),
    constraintName,
    index: (name: string) => index(constraintName(name)),
    uniqueIndex: (name: string) => uniqueIndex(constraintName(name)),
  };
}
export type PostgresModelTools = ReturnType<typeof postgresModelTools>;
export type PostgresTables = Record<string, PgTable>;

export interface PostgresModel<
  T extends PostgresTables = PostgresTables,
  X extends string = string,
  G extends string = string,
> {
  readonly dialect: 'postgres';
  readonly tables: (tools: PostgresModelTools) => T;
  /** Statements Drizzle cannot generate, such as triggers, GIN indexes and generated columns. Read by the build only. */
  readonly extensions?: (prefix: string) => readonly string[];
  /** `table.column` names SQLite does not have, such as a synthetic `rowid`. Only a PostgreSQL variant may use them. */
  readonly postgresOnlyColumns?: readonly X[];
  /** `table.column` names PostgreSQL always generates and SQLite only defaults. No portable insert may supply them. */
  readonly postgresGeneratedColumns?: readonly G[];
  /** Builds the tables under `prefix` and refuses any other table. */
  bind(prefix: string): T;
}

/** Declares one logical model's PostgreSQL tables. No driver and no connection, so the build can load it. */
export function definePostgresModel<
  T extends PostgresTables,
  const X extends string = never,
  const G extends string = never,
>(
  tables: PostgresModel<T>['tables'],
  options: Omit<PostgresModel<T, X, G>, 'dialect' | 'tables' | 'bind'> = {},
): PostgresModel<T, X, G> {
  return { dialect: 'postgres', tables, ...options, bind: (prefix) => bindPostgresTables(tables, prefix) };
}

export function bindPostgresTables<T extends PostgresTables>(tables: PostgresModel<T>['tables'], prefix: string): T {
  const bound = tables(postgresModelTools(prefix));
  for (const table of Object.values(bound))
    if (!getTableName(table).startsWith(prefix + '_')) throw new Error('Table outside admitted database namespace');
  return bound;
}
