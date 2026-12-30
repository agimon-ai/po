import type { PgTable } from 'drizzle-orm/pg-core';
import type { SQLiteColumn, SQLiteTable, SQLiteTableWithColumns } from 'drizzle-orm/sqlite-core';

export type SqliteTables = Record<string, SQLiteTable>;
export type PostgresTables = Record<string, PgTable>;

/** Intentional differences between the dialects of one model. Everything else must match SQLite. */
export interface DialectExceptions {
  /** Tables only SQLite has, such as projections Postgres computes in a query. */
  readonly sqliteOnlyTables?: string;
  /** Columns only SQLite has, as `table.column`, such as a generated index column. */
  readonly sqliteOnlyColumns?: string;
  /**
   * Columns SQLite fills when an insert leaves them out and Postgres does not, such as an integer primary key. The
   * portable type requires them, so an insert that only works on SQLite does not compile.
   */
  readonly explicitOnInsert?: string;
  /**
   * Columns Postgres always generates, such as an identity key. The portable type refuses a value for them, so an
   * insert that only works on SQLite does not compile.
   */
  readonly postgresGeneratedColumns?: string;
  /** Columns only Postgres has, as `table.column`, such as a synthetic `rowid`. */
  readonly postgresOnlyColumns?: string;
}

type SqliteOnly<X extends DialectExceptions> = X extends { readonly sqliteOnlyTables: infer T extends string }
  ? T
  : never;
type SqliteColumns<X extends DialectExceptions> = X extends { readonly sqliteOnlyColumns: infer C extends string }
  ? C
  : never;
type Explicit<X extends DialectExceptions> = X extends { readonly explicitOnInsert: infer C extends string }
  ? C
  : never;
type Generated<X extends DialectExceptions> = X extends { readonly postgresGeneratedColumns: infer C extends string }
  ? C
  : never;
type PostgresOnly<X extends DialectExceptions> = X extends { readonly postgresOnlyColumns: infer C extends string }
  ? C
  : never;
type ColumnOf<C extends string, Table extends string> = C extends `${Table}.${infer Column}` ? Column : never;
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Optional<T, K extends keyof T> = Record<never, never> extends Pick<T, K> ? true : false;

/** Names every column whose value type or optionality differs, so the compiler error says what to fix. */
type RowIssues<Lite, Pg, LiteOnly, Ignored, Required, At extends string> =
  | {
      [K in Exclude<keyof Lite & string, LiteOnly>]: K extends keyof Pg
        ? [
            Equal<K extends Required ? Exclude<Lite[K], undefined> : Lite[K], Pg[K]>,
            Equal<K extends Required ? false : Optional<Lite, K>, Optional<Pg, K>>,
          ] extends [true, true]
          ? never
          : `${At}.${K} differs`
        : `${At}.${K} is missing in postgres`;
    }[Exclude<keyof Lite & string, LiteOnly>]
  | { [K in keyof Pg & string]: K extends keyof Lite | Ignored ? never : `${At}.${K} is missing in sqlite` }[keyof Pg &
      string];

type TableIssues<S extends SqliteTables, P extends PostgresTables, X extends DialectExceptions> =
  | {
      [K in Exclude<keyof S & string, SqliteOnly<X>>]: K extends keyof P
        ? | RowIssues<
              S[K]['$inferSelect'],
              P[K]['$inferSelect'],
              ColumnOf<SqliteColumns<X>, K>,
              ColumnOf<PostgresOnly<X>, K>,
              never,
              `select ${K}`
            >
          | RowIssues<
              S[K]['$inferInsert'],
              P[K]['$inferInsert'],
              ColumnOf<SqliteColumns<X> | Generated<X>, K>,
              ColumnOf<PostgresOnly<X>, K>,
              ColumnOf<Explicit<X>, K>,
              `insert ${K}`
            >
        : `${K} is missing in postgres`;
    }[Exclude<keyof S & string, SqliteOnly<X>>]
  | `${Exclude<keyof P & string, Exclude<keyof S & string, SqliteOnly<X>>>} is not a portable sqlite table`;

type ExceptionIssues<S extends SqliteTables, P extends PostgresTables, X extends DialectExceptions> =
  | `exception ${Exclude<SqliteOnly<X>, keyof S & string>} is not a sqlite table`
  | `exception ${Exclude<PostgresOnly<X>, { [K in keyof P & string]: `${K}.${keyof P[K]['$inferSelect'] & string}` }[keyof P & string]>} is not a postgres column`;

/** Every way the Postgres tables differ from the SQLite ones, or `never`. */
export type DialectParityIssues<
  S extends SqliteTables,
  P extends PostgresTables,
  X extends DialectExceptions = DialectExceptions,
> = TableIssues<S, P, X> | ExceptionIssues<S, P, X>;

type ParityRequirement<S extends SqliteTables, P extends PostgresTables, X extends DialectExceptions> = [
  DialectParityIssues<S, P, X>,
] extends [never]
  ? unknown
  : { readonly dialectParity: DialectParityIssues<S, P, X> };

/**
 * The Postgres tables, once they are proven to match the SQLite ones. SQLite is canonical. A mismatch breaks the type
 * constraint, so the build fails at the model and names each table and column that differs.
 */
export type AssertDialectParity<
  S extends SqliteTables,
  P extends PostgresTables & ParityRequirement<S, P, X>,
  X extends DialectExceptions = Record<never, never>,
> = P;

/**
 * A model's name and tables as types only. Services import this instead of a schema module, so no dialect's runtime
 * code reaches them. Leave out `P` for a model that runs on SQLite only.
 */
export interface DbModelDescriptor<
  Name extends string,
  S extends SqliteTables,
  P extends PostgresTables = never,
  X extends DialectExceptions = Record<never, never>,
> {
  readonly name: Name;
  readonly sqlite: S;
  readonly postgres: P;
  readonly exceptions: X;
}
export type AnyDbModelDescriptor = DbModelDescriptor<string, SqliteTables, PostgresTables, DialectExceptions>;

type RequiredColumn<Column> =
  Column extends SQLiteColumn<infer Config> ? SQLiteColumn<Omit<Config, 'hasDefault'> & { hasDefault: false }> : Column;
type GeneratedColumn<Column> =
  Column extends SQLiteColumn<infer Config>
    ? SQLiteColumn<Omit<Config, 'identity' | 'hasDefault'> & { identity: 'always'; hasDefault: true }>
    : Column;
type PortableTable<T extends SQLiteTable, Dropped extends string, Required extends string, Filled extends string> = [
  Dropped | Required | Filled,
] extends [never]
  ? T
  : T extends SQLiteTableWithColumns<infer Config>
    ? SQLiteTableWithColumns<
        Omit<Config, 'columns'> & {
          columns: {
            [K in Exclude<keyof Config['columns'], Dropped>]: K extends Required
              ? RequiredColumn<Config['columns'][K]>
              : K extends Filled
                ? GeneratedColumn<Config['columns'][K]>
                : Config['columns'][K];
          };
        }
      >
    : T;

/** The tables and columns a query may use without naming a dialect. */
export type PortableTables<M extends AnyDbModelDescriptor> = {
  [K in Exclude<keyof M['sqlite'], SqliteOnly<M['exceptions']>>]: PortableTable<
    M['sqlite'][K],
    ColumnOf<SqliteColumns<M['exceptions']>, K & string>,
    ColumnOf<Explicit<M['exceptions']>, K & string>,
    ColumnOf<Generated<M['exceptions']>, K & string>
  >;
};

interface DeclaredSqlite<S extends SqliteTables, X extends string> {
  readonly tables: (tools: never) => S;
  readonly sqliteOnlyTables?: readonly X[];
  readonly sqliteOnlyColumns?: readonly string[];
  readonly explicitOnInsert?: readonly string[];
}
interface DeclaredPostgres<P extends PostgresTables, X extends string> {
  readonly tables: (tools: never) => P;
  readonly postgresOnlyColumns?: readonly X[];
  readonly postgresGeneratedColumns?: readonly string[];
}
type SqliteOf<M> = M extends DeclaredSqlite<infer S, string> ? S : never;
type PostgresOf<M> = M extends DeclaredPostgres<infer P, string> ? P : never;
type Listed<M, Key extends string> = M extends { readonly [K in Key]?: readonly (infer X extends string)[] }
  ? X
  : never;
interface ExceptionsOf<L, G> {
  readonly sqliteOnlyTables: Listed<L, 'sqliteOnlyTables'>;
  readonly sqliteOnlyColumns: Listed<L, 'sqliteOnlyColumns'>;
  readonly explicitOnInsert: Listed<L, 'explicitOnInsert'>;
  readonly postgresGeneratedColumns: Listed<G, 'postgresGeneratedColumns'>;
  readonly postgresOnlyColumns: Listed<G, 'postgresOnlyColumns'>;
}

/**
 * The descriptor of a model declared with `defineSqliteModel` and `definePostgresModel`. Read the schemas with
 * `import type`. The build fails here when the PostgreSQL tables differ from the SQLite ones in any undeclared way.
 */
export type DbModelOf<
  Name extends string,
  L extends DeclaredSqlite<SqliteTables, string>,
  G extends DeclaredPostgres<PostgresTables, string> & {
    readonly tables: (tools: never) => ParityRequirement<SqliteOf<L>, PostgresOf<G>, ExceptionsOf<L, G>>;
  } = never,
> = DbModelDescriptor<Name, SqliteOf<L>, [G] extends [never] ? never : PostgresOf<G>, ExceptionsOf<L, G>>;
