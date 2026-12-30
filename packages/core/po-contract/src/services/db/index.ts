import { UnsupportedCapabilityError, UnsupportedDialectError } from '../../dataTypes/dbErrors';
import type {
  DbCapabilities,
  DbConnection,
  DbDialectRuntime,
  DbExecutor,
  DbOpenTarget,
  DbValue,
  PoDbAdapterService,
} from '../../schemas/db';
import type { PoSqliteContractService } from '../../schemas/hostServices';
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '../../schemas/sqlite';

export {
  formatPluginDbObjectName,
  PO_DB_IDENTIFIER_MAX_LENGTH,
  PO_DB_PREFIX_MAX_LENGTH,
  sanitizePluginDbPrefix,
} from './names';
export { applyDbMigrations, migrationChecksum, type DbMigrationOptions, type DbMigrationReport } from './migrations';

/** Capabilities of a local SQLite connection (Node file or memory). Durable Objects narrow them. */
export const SQLITE_DB_CAPABILITIES: DbCapabilities = Object.freeze({
  dialect: 'sqlite',
  placeholderStyle: 'qmark',
  isolation: 'serialized',
  supportsSavepoints: true,
  supportsReturning: true,
  maxBindParams: 32_766,
  maxStringBytes: 1_000_000_000,
  sharedDatabase: false,
  supportsConcurrentWrites: false,
  supportsSchemas: false,
});

/** Capabilities of a Cloudflare Durable Object's SQLite storage: 100 bound parameters, no savepoints. */
export const DURABLE_OBJECT_SQLITE_DB_CAPABILITIES: DbCapabilities = Object.freeze({
  ...SQLITE_DB_CAPABILITIES,
  supportsSavepoints: false,
  maxBindParams: 100,
  maxStringBytes: 2_000_000,
});

const sqliteValue = (value: DbValue): SqliteValue => (typeof value === 'boolean' ? (value ? 1 : 0) : value);
const sqliteValues = (values: readonly DbValue[]): SqliteValue[] => values.map(sqliteValue);

function sqliteExecutor(executor: SqliteExecutor, dialectRuntime?: DbDialectRuntime): DbExecutor {
  return {
    dialect: 'sqlite',
    ...(dialectRuntime && { dialectRuntime }),
    exec: (sql) => executor.exec(sql),
    run: (sql, ...params) => executor.run(sql, ...sqliteValues(params)),
    runCounted: (sql, ...params) => executor.runCounted(sql, ...sqliteValues(params)),
    get: (sql, ...params) => executor.get(sql, ...sqliteValues(params)),
    all: (sql, ...params) => executor.all(sql, ...sqliteValues(params)),
    getRow: async (sql, ...params) => {
      if (executor.getRow) return executor.getRow(sql, ...sqliteValues(params));
      if (executor.allRows) return (await executor.allRows(sql, ...sqliteValues(params)))[0];
      throw new UnsupportedCapabilityError({ capability: 'getRow', message: 'SQLite driver lacks positional rows' });
    },
    allRows: async (sql, ...params) => {
      if (executor.allRows === undefined) {
        throw new UnsupportedCapabilityError({
          capability: 'allRows',
          message: 'SQLite driver lacks positional rows; object rows lose duplicate column names',
        });
      }
      return executor.allRows(sql, ...sqliteValues(params));
    },
  };
}

/** A `DbConnection` over a portable SQLite facade. Closing the connection closes the facade. */
export function fromSqliteDatabase(
  database: SqliteDatabase,
  capabilities: DbCapabilities = SQLITE_DB_CAPABILITIES,
  dialectRuntime: DbDialectRuntime | undefined = database.dialectRuntime,
): DbConnection {
  return {
    ...sqliteExecutor(database, dialectRuntime),
    capabilities,
    transaction: (callback) =>
      database.transaction((transaction) => callback(sqliteExecutor(transaction, dialectRuntime))),
    close: () => database.close(),
  };
}

/** The SQLite facade under a SQLite connection, for code that still speaks `SqliteDatabase`. */
export function asSqliteDatabase(connection: DbConnection): SqliteDatabase {
  if (connection.dialect !== 'sqlite')
    throw new UnsupportedDialectError({
      message: `A SqliteDatabase view needs a sqlite connection, not ${connection.dialect}`,
      dialect: connection.dialect,
    });
  const executor = (handle: DbExecutor): SqliteExecutor => ({
    exec: (sql) => handle.exec(sql),
    run: (sql, ...params) => handle.run(sql, ...params),
    runCounted: (sql, ...params) => handle.runCounted(sql, ...params),
    get: (sql, ...params) => handle.get(sql, ...params),
    all: (sql, ...params) => handle.all(sql, ...params),
    getRow: async (sql, ...params) =>
      (handle.getRow ? await handle.getRow(sql, ...params) : (await handle.allRows(sql, ...params))[0]) as
        | SqliteValue[]
        | undefined,
    allRows: (sql, ...params) => handle.allRows(sql, ...params) as Promise<SqliteValue[][]>,
  });
  return {
    ...executor(connection),
    ...(connection.dialectRuntime && { dialectRuntime: connection.dialectRuntime }),
    transaction: (callback) => connection.transaction((tx) => callback(executor(tx))),
    close: () => connection.close(),
  };
}

const joinFile = (directory: string, file: string): string =>
  directory === ''
    ? file
    : directory.endsWith('/') || directory.endsWith('\\')
      ? directory + file
      : `${directory}/${file}`;

/** The SQLite file or memory path a target names; remote targets have none. */
export function sqliteTargetPath(target: DbOpenTarget): string {
  switch (target.kind) {
    case 'sqlite-file':
      return joinFile(target.directory, target.file);
    case 'sqlite-memory':
      return ':memory:';
    case 'remote':
      throw new UnsupportedDialectError({ message: 'A SQLite adapter cannot open a remote target', dialect: 'sqlite' });
  }
}

/**
 * The database adapter every SQLite host already has: derived from its `po/sqlite` opener, so hosts and tests that
 * bind only SQLite still publish `po/db-adapter`.
 */
export function fromSqliteService(
  service: PoSqliteContractService,
  capabilities: DbCapabilities = SQLITE_DB_CAPABILITIES,
  dialectRuntime?: DbDialectRuntime,
): PoDbAdapterService {
  const exists = service.exists?.bind(service);
  return {
    abiVersion: 1,
    dialect: 'sqlite',
    ...(dialectRuntime && { dialectRuntime }),
    capabilities,
    open: async (target, context) =>
      fromSqliteDatabase(await service.open(sqliteTargetPath(target), context), capabilities, dialectRuntime),
    ...(exists === undefined
      ? {}
      : {
          exists: (target: DbOpenTarget) =>
            target.kind === 'sqlite-file' ? exists(sqliteTargetPath(target)) : Promise.resolve(true),
        }),
  };
}

/** Rewrites `?` placeholders outside string literals and quoted identifiers to `$1`, `$2`, ... */
export function toDollarPlaceholders(sql: string): string {
  let index = 0;
  let quote: string | undefined;
  let out = '';
  for (const char of sql) {
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      out += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      out += char;
    } else if (char === '?') {
      index += 1;
      out += `$${index}`;
    } else out += char;
  }
  return out;
}
