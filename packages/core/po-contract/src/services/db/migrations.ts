import { MigrationChecksumMismatchError, NewerSchemaError } from '../../dataTypes/dbErrors';
import type { DbConnection, DbExecutor, DbMigration } from '../../schemas/db';
import { validateSqliteSchemaPrefix } from '../sqlite';

export interface DbMigrationOptions {
  /** The singleton version table, kept so older code still sees newer versions. The ledger is `<table>_log`. */
  readonly table: string;
  /** Inspect only: issue no DDL and no writes. Checksums are verified when the ledger already exists. */
  readonly readOnly?: boolean;
  /** Generated plugin histories must never adopt an unverified schema by backfilling checksums. */
  readonly requireLedger?: boolean;
  /** Report what would run without writing. */
  readonly dryRun?: boolean;
  /** Recorded in the ledger. */
  readonly poVersion?: string;
  /**
   * Turns a runtime statement into its canonical template before hashing, so prefixed copies of one schema (Durable
   * Object `pc<slot>_` tables) share one checksum per version.
   */
  readonly canonicalize?: (statement: string) => string;
  /**
   * Lets code read a newer database when every newer migration declares `readableBy` at or below this code's
   * version. Off by default: newer databases are refused.
   */
  readonly allowMinReader?: boolean;
  /** Namespace named in errors. */
  readonly namespace?: string;
  readonly now?: () => number;
}

export interface DbMigrationReport {
  /** Stored version before the run; 0 for a new database. */
  readonly from: number;
  /** Stored version after the run (unchanged for read-only and dry runs). */
  readonly to: number;
  /** Versions applied (or, for dry and read-only runs, pending). */
  readonly applied: readonly number[];
  /** Versions recorded in a new ledger for a database migrated before the ledger existed. */
  readonly backfilled: readonly number[];
  /** A newer database this code may still read (`allowMinReader`). */
  readonly newerReadable: boolean;
}

type LogRow = { readonly version: number; readonly checksum: string; readonly min_reader: number };

const hex = (bytes: ArrayBuffer): string =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');

/** SHA-256 of a migration's canonical statements, joined by NUL. */
export async function migrationChecksum(
  migration: DbMigration,
  canonicalize: (statement: string) => string = (statement) => statement,
): Promise<string> {
  const text = migration.statements.map((statement) => canonicalize(statement)).join('\u0000');
  return hex(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

function checkMigrations(migrations: readonly DbMigration[]): void {
  for (let index = 0; index < migrations.length; index++) {
    const migration = migrations[index]!;
    if (migration.version !== index + 1) throw new Error('Migrations must have contiguous versions starting at 1');
    if (migration.readableBy !== undefined && (migration.readableBy < 0 || migration.readableBy > migration.version))
      throw new Error(`Migration ${migration.version} readableBy must be between 0 and its own version`);
  }
}

const versionTableDdl = (connection: DbConnection, table: string): string =>
  connection.dialect === 'sqlite'
    ? `CREATE TABLE IF NOT EXISTS ${table} (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), version INTEGER NOT NULL CHECK (version >= 0)) STRICT`
    : `CREATE TABLE IF NOT EXISTS ${table} (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), version INTEGER NOT NULL CHECK (version >= 0))`;

const logTableDdl = (connection: DbConnection, log: string): string =>
  connection.dialect === 'sqlite'
    ? `CREATE TABLE IF NOT EXISTS ${log} (version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, origin TEXT NOT NULL CHECK (origin IN ('applied', 'backfilled')), applied_at INTEGER NOT NULL, po_version TEXT NOT NULL, min_reader INTEGER NOT NULL) STRICT`
    : `CREATE TABLE IF NOT EXISTS ${log} (version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, origin TEXT NOT NULL CHECK (origin IN ('applied', 'backfilled')), applied_at BIGINT NOT NULL, po_version TEXT NOT NULL, min_reader INTEGER NOT NULL)`;

async function tableExists(executor: DbExecutor, table: string): Promise<boolean> {
  if (executor.dialect === 'sqlite')
    return (
      (await executor.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", table)) !== undefined
    );
  const [schema, name] = table.includes('.') ? table.split('.', 2) : [undefined, table];
  return (
    (await executor.get(
      'SELECT 1 AS present FROM information_schema.tables WHERE table_name = ? AND table_schema = COALESCE(?, current_schema())',
      name ?? table,
      schema ?? null,
    )) !== undefined
  );
}

async function storedVersion(executor: DbExecutor, table: string): Promise<number | undefined> {
  if (!(await tableExists(executor, table))) return undefined;
  const row = await executor.get<{ readonly version: number | bigint }>(
    `SELECT version FROM ${table} WHERE singleton = 1`,
  );
  return row === undefined ? 0 : Number(row.version);
}

async function readLog(executor: DbExecutor, log: string): Promise<readonly LogRow[] | undefined> {
  if (!(await tableExists(executor, log))) return undefined;
  const rows = await executor.all<{ version: number | bigint; checksum: string; min_reader: number | bigint }>(
    `SELECT version, checksum, min_reader FROM ${log} ORDER BY version`,
  );
  return rows.map((row) => ({
    version: Number(row.version),
    checksum: row.checksum,
    min_reader: Number(row.min_reader),
  }));
}

/**
 * Applies pending migrations in one transaction and records each in an append-only ledger, `<table>_log`, next to
 * the singleton version row older code reads. A database migrated before the ledger existed gets its ledger
 * backfilled on the first writable open. A ledger checksum that disagrees with the code fails with
 * `MigrationChecksumMismatchError`; a newer stored version fails with `NewerSchemaError` unless `allowMinReader`
 * and every newer migration's `readableBy` admit this code. Shared databases (`capabilities.sharedDatabase`) take a
 * transaction-scoped advisory lock so concurrent hosts migrate one at a time.
 */
export async function applyDbMigrations(
  connection: DbConnection,
  migrations: readonly DbMigration[],
  options: DbMigrationOptions,
): Promise<DbMigrationReport> {
  const { table } = options;
  const log = `${table}_log`;
  for (const part of table.split('.')) validateSqliteSchemaPrefix(part);
  checkMigrations(migrations);
  const codeVersion = migrations.at(-1)?.version ?? 0;
  const checksums = await Promise.all(
    migrations.map((migration) => migrationChecksum(migration, options.canonicalize)),
  );
  const minReader = (migration: DbMigration): number => migration.readableBy ?? migration.version;

  const verify = (stored: number, rows: readonly LogRow[] = []): void => {
    if (options.requireLedger && (rows.length !== stored || rows.some((row, i) => row.version !== i + 1)))
      throw new Error('Generated migrations require a complete ledger');
    for (const row of rows) {
      if (row.version > codeVersion) continue;
      const expected = checksums[row.version - 1]!;
      if (row.checksum !== expected)
        throw new MigrationChecksumMismatchError({
          message: `Migration ${row.version} of ${table} changed after it was applied`,
          version: row.version,
          expected,
          actual: row.checksum,
          ...(options.namespace === undefined ? {} : { namespace: options.namespace }),
        });
    }
  };

  const newer = (stored: number, rows: readonly LogRow[] | undefined): DbMigrationReport => {
    const readers = rows?.filter((row) => row.version > codeVersion).map((row) => row.min_reader) ?? [];
    const required = readers.length === stored - codeVersion ? Math.max(...readers) : stored;
    if (options.allowMinReader === true && required <= codeVersion)
      return { from: stored, to: stored, applied: [], backfilled: [], newerReadable: true };
    throw new NewerSchemaError({
      message: `Schema ${table} version ${stored} is newer than supported version ${codeVersion}`,
      version: stored,
      minReader: required,
      ...(options.namespace === undefined ? {} : { namespace: options.namespace }),
    });
  };

  const inspect = async (executor: DbExecutor): Promise<DbMigrationReport> => {
    const stored = (await storedVersion(executor, table)) ?? 0;
    const rows = await readLog(executor, log);
    verify(stored, rows);
    if (stored > codeVersion) return newer(stored, rows);
    const pending = migrations.filter((migration) => migration.version > stored).map((migration) => migration.version);
    const backfilled = rows === undefined ? migrations.slice(0, stored).map((migration) => migration.version) : [];
    return { from: stored, to: stored, applied: pending, backfilled, newerReadable: false };
  };

  if (options.readOnly === true) return inspect(connection);
  if (options.dryRun === true) return connection.transaction(inspect);

  const now = options.now ?? Date.now;
  const poVersion = options.poVersion ?? '';
  return connection.transaction(async (tx) => {
    if (connection.capabilities.sharedDatabase && connection.dialect === 'postgres')
      await tx.get('SELECT pg_advisory_xact_lock(hashtextextended(?, 0)) AS locked', table);
    await tx.exec(versionTableDdl(connection, table));
    if ((await tx.get(`SELECT version FROM ${table} WHERE singleton = 1`)) === undefined)
      await tx.run(`INSERT INTO ${table} (singleton, version) VALUES (1, 0)`);
    const stored = (await storedVersion(tx, table)) ?? 0;
    const existing = await readLog(tx, log);
    verify(stored, existing);
    if (stored > codeVersion) return newer(stored, existing);

    const backfilled: number[] = [];
    if (existing === undefined) {
      await tx.exec(logTableDdl(connection, log));
      for (const migration of migrations.slice(0, stored)) {
        await tx.run(
          `INSERT INTO ${log} (version, name, checksum, origin, applied_at, po_version, min_reader) VALUES (?, ?, ?, 'backfilled', ?, ?, ?)`,
          migration.version,
          migration.name,
          checksums[migration.version - 1]!,
          now(),
          poVersion,
          minReader(migration),
        );
        backfilled.push(migration.version);
      }
    }
    const applied: number[] = [];
    for (const migration of migrations) {
      if (migration.version <= stored) continue;
      for (const statement of migration.statements) await tx.exec(statement);
      await tx.run(`UPDATE ${table} SET version = ? WHERE singleton = 1`, migration.version);
      await tx.run(
        `INSERT INTO ${log} (version, name, checksum, origin, applied_at, po_version, min_reader) VALUES (?, ?, ?, 'applied', ?, ?, ?)`,
        migration.version,
        migration.name,
        checksums[migration.version - 1]!,
        now(),
        poVersion,
        minReader(migration),
      );
      applied.push(migration.version);
    }
    return { from: stored, to: Math.max(stored, codeVersion), applied, backfilled, newerReadable: false };
  });
}
