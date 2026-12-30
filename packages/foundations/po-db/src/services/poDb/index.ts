import {
  applyDbMigrations,
  asSqliteDatabase,
  type DbConnection,
  type DbDialectModel,
  type DbExecutor,
  type DbModelDialect,
  sanitizePluginDbPrefix,
  type DbMigrationReport,
  migrationChecksum,
  MigrationChecksumMismatchError,
  fromSqliteDatabase,
  UnsupportedDialectError,
} from '@agimon-ai/po-contract/db';
import type { SqliteDatabase } from '@agimon-ai/po-contract/sqlite';

import {
  PO_DB_NAMESPACES_TABLE,
  PO_DB_PREFIX_MAX_LENGTH,
  PO_DB_PREFIX_PATTERN,
  PO_DB_PURGE_RETENTION_MS,
  PO_DB_PURGED_SESSIONS_TABLE,
  PO_DB_RESERVED_PREFIXES,
} from '../../constants/db';
import { DbPrefixViolation, InvalidDbPrefix } from '../../dataTypes/poDbErrors';
import { tableExists } from '../tableExists';
import { dialectRuntime } from '../usePoDb/query';
import type {
  CreatePoDbOptions,
  PoDbHandle,
  PoDbMigrateOptions,
  PoDbMigrations,
  PoDbNamespace,
  PoDbPurgeLag,
  PoDbSessionHook,
} from './type';

interface NamespaceRow {
  readonly prefix: string;
  readonly owner_package: string;
  readonly has_session_hook: number | bigint;
  readonly last_reconciled_seq: number | bigint;
  readonly missed_purges: number | bigint;
}

/** sqlite names its own automatic indexes `sqlite_autoindex_*`; nobody owns those. */
const SQLITE_INTERNAL = 'sqlite_';

function assertPrefix(prefix: string, ownerPackage: string): void {
  if (
    prefix.length > PO_DB_PREFIX_MAX_LENGTH ||
    !PO_DB_PREFIX_PATTERN.test(prefix) ||
    prefix === 'sqlite' ||
    prefix.startsWith(SQLITE_INTERNAL)
  ) {
    throw new InvalidDbPrefix({ message: `Invalid po-db table prefix ${JSON.stringify(prefix)}.` });
  }
  if (PO_DB_RESERVED_PREFIXES.some((reserved) => prefix === reserved || prefix.startsWith(`${reserved}_`)))
    throw new InvalidDbPrefix({ message: `po-db table prefix ${JSON.stringify(prefix)} is reserved for Po itself.` });
  if (prefix !== sanitizePluginDbPrefix(ownerPackage))
    throw new InvalidDbPrefix({ message: 'Prefix does not match the admitted package.' });
}

const overlaps = (a: string, b: string): boolean => a === b || a.startsWith(`${b}_`) || b.startsWith(`${a}_`);

function guardSchema(prefix: string, before: Map<string, string>, after: Map<string, string>): void {
  for (const entry of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(entry) === after.get(entry)) continue;
    const [type, name = '', target = name] = entry.split('\0');
    if (name.startsWith(prefix + '_') && target.startsWith(prefix + '_')) continue;
    if ((type === 'index' || type === 'table') && name.startsWith(SQLITE_INTERNAL)) continue;
    const action = !before.has(entry) ? 'created' : !after.has(entry) ? 'dropped' : 'altered';
    throw new DbPrefixViolation({
      message:
        'po-db migration for ' +
        prefix +
        ' ' +
        action +
        ' ' +
        type +
        ' ' +
        JSON.stringify(name) +
        ' outside its prefix.',
    });
  }
}

const namespacesDdl = (dialect: string): string =>
  `CREATE TABLE IF NOT EXISTS ${PO_DB_NAMESPACES_TABLE} (
    prefix TEXT PRIMARY KEY,
    owner_package TEXT NOT NULL,
    registered_at ${dialect === 'sqlite' ? 'INTEGER' : 'BIGINT'} NOT NULL,
    has_session_hook INTEGER NOT NULL DEFAULT 0,
    last_reconciled_seq ${dialect === 'sqlite' ? 'INTEGER' : 'BIGINT'} NOT NULL DEFAULT 0,
    missed_purges ${dialect === 'sqlite' ? 'INTEGER' : 'BIGINT'} NOT NULL DEFAULT 0
  )`;

const purgedDdl = (dialect: string): string =>
  dialect === 'sqlite'
    ? `CREATE TABLE IF NOT EXISTS ${PO_DB_PURGED_SESSIONS_TABLE} (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, purged_at INTEGER NOT NULL)`
    : `CREATE TABLE IF NOT EXISTS ${PO_DB_PURGED_SESSIONS_TABLE} (
        seq BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, session_id TEXT NOT NULL, purged_at BIGINT NOT NULL)`;

async function ensurePurgedSessions(tx: DbExecutor) {
  await tx.exec(purgedDdl(tx.dialect));
  await tx.exec(
    `CREATE INDEX IF NOT EXISTS po_db_purged_sessions_expiry ON ${PO_DB_PURGED_SESSIONS_TABLE} (purged_at, seq)`,
  );
}
function assertOwner(owner: string): void {
  if (typeof owner !== 'string' || !owner || owner.trim() !== owner)
    throw new DbPrefixViolation({ message: 'po-db requires a nonempty ownerPackage.' });
}

async function checkOwner(tx: DbExecutor, prefix: string, ownerPackage: string): Promise<void> {
  const rows = await tx.all<NamespaceRow>('SELECT prefix, owner_package FROM po_db_namespaces');
  for (const row of rows) {
    if (row.prefix === prefix && row.owner_package === ownerPackage) continue;
    if (overlaps(row.prefix, prefix) || row.owner_package === ownerPackage)
      throw new DbPrefixViolation({ message: 'Namespace ownership overlaps an existing registration.' });
  }
}

// Always lock the registry before the individual ledger. Under SERIALIZABLE a waiting
// lock statement would pin the snapshot from before the previous writer committed.
async function lockRegistry(tx: DbExecutor): Promise<void> {
  if (tx.dialect !== 'postgres') return;
  await tx.exec('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
  await tx.get('SELECT pg_advisory_xact_lock(hashtextextended(?, 0)) AS locked', PO_DB_NAMESPACES_TABLE);
}

async function register(tx: DbExecutor, prefix: string, ownerPackage: string, now: number): Promise<void> {
  await tx.exec(namespacesDdl(tx.dialect));
  await checkOwner(tx, prefix, ownerPackage);
  await tx.run(
    'INSERT INTO po_db_namespaces (prefix, owner_package, registered_at) VALUES (?, ?, ?) ON CONFLICT (prefix) DO NOTHING',
    prefix,
    ownerPackage,
    now,
  );
}

function shared(connection: DbConnection, timed: DbConnection['transaction']): DbConnection {
  return {
    dialect: connection.dialect,
    ...(connection.dialectRuntime && { dialectRuntime: connection.dialectRuntime }),
    capabilities: connection.capabilities,
    exec: (sql) => connection.exec(sql),
    run: (sql, ...params) => connection.run(sql, ...params),
    runCounted: (sql, ...params) => connection.runCounted(sql, ...params),
    get: (sql, ...params) => connection.get(sql, ...params),
    all: (sql, ...params) => connection.all(sql, ...params),
    getRow: async (sql, ...params) =>
      connection.getRow ? connection.getRow(sql, ...params) : (await connection.allRows(sql, ...params))[0],
    allRows: (sql, ...params) => connection.allRows(sql, ...params),
    transaction: timed,
    close: async () => undefined,
  };
}

const toNumber = (value: number | bigint | null | undefined): number => Number(value ?? 0);

export function createPoDb(options: CreatePoDbOptions): PoDbHandle {
  const owned =
    options.connection ?? (options.database === undefined ? undefined : fromSqliteDatabase(options.database));
  if (owned === undefined) throw new TypeError('createPoDb needs a connection or a SQLite database.');
  const now = options.now ?? Date.now;
  const retention = options.purgeRetentionMs ?? PO_DB_PURGE_RETENTION_MS;
  const models = new Map<string, Readonly<Record<string, DbDialectModel>>>();
  const timed: DbConnection['transaction'] = (run) => {
    const callback: typeof run = (tx) =>
      run(Object.assign(Object.create(tx) as DbExecutor, { admittedModels: models }));
    if (options.slowTxWarnMs === undefined) return owned.transaction(callback);
    const started = now();
    return owned.transaction(callback).finally(() => {
      const duration = now() - started;
      if (duration >= options.slowTxWarnMs!) options.onSlowTransaction?.(duration);
    });
  };
  const connection = { ...shared(owned, timed), admittedModels: models };
  let sqliteView: SqliteDatabase | undefined;
  const hooks = new Map<string, PoDbSessionHook>();
  let closing: Promise<void> | undefined;
  const state = new Map<string, unknown>();

  const run = async (
    prefix: string,
    migrations: PoDbMigrations,
    migrateOptions: PoDbMigrateOptions,
    mode: 'inspect' | 'plan' | 'write',
  ) => {
    const { ownerPackage } = migrateOptions;
    assertOwner(ownerPackage);
    assertPrefix(prefix, ownerPackage);
    const bundle = structuredClone(migrations);
    const active = connection.dialect as DbModelDialect;
    if (active !== 'sqlite' && active !== 'postgres')
      throw new UnsupportedDialectError({ dialect: active, message: 'Unsupported plugin database dialect' });
    if (!bundle[active])
      throw new UnsupportedDialectError({
        dialect: active,
        message: `${ownerPackage} has no ${active} migrations, and this host runs ${active}`,
      });
    // A host loads one dialect. Only the combined format still carries both, and then both must be sound.
    for (const dialect of Object.keys(bundle) as DbModelDialect[]) {
      const list = bundle[dialect];
      if (!Array.isArray(list) || !list.length)
        throw new UnsupportedDialectError({ dialect, message: 'Missing generated migrations for ' + dialect });
      for (const [i, migration] of list.entries()) {
        if (
          migration.version !== i + 1 ||
          typeof migration.name !== 'string' ||
          !migration.name.trim() ||
          !Array.isArray(migration.statements) ||
          migration.statements.some((sql: string) => typeof sql !== 'string' || !sql.trim() || sql.includes('\0')) ||
          (migration.readableBy !== undefined &&
            (!Number.isInteger(migration.readableBy) ||
              migration.readableBy < 0 ||
              migration.readableBy > migration.version))
        )
          throw new Error('Invalid generated migration');
        const expected = await migrationChecksum(migration);
        if (migration.checksum !== expected)
          throw new MigrationChecksumMismatchError({
            message: 'Invalid generated checksum for ' + dialect,
            version: migration.version,
            expected,
            actual: typeof migration.checksum === 'string' ? migration.checksum : '',
            namespace: prefix,
          });
      }
    }
    if (bundle.sqlite && bundle.postgres && bundle.sqlite.length !== bundle.postgres.length)
      throw new Error('Unpaired dialect histories');
    const steps = bundle[active]!;
    const config = { table: prefix + '_migrations', namespace: prefix, allowMinReader: true, requireLedger: true };
    if (mode !== 'write') {
      if (await tableExists(connection, PO_DB_NAMESPACES_TABLE)) await checkOwner(connection, prefix, ownerPackage);
      return applyDbMigrations(connection, steps, { ...config, readOnly: mode === 'inspect', dryRun: mode === 'plan' });
    }
    const runtime = dialectRuntime(connection);
    const guarded: DbConnection = {
      ...connection,
      transaction: (callback) =>
        connection.transaction(async (tx) => {
          await lockRegistry(tx);
          await register(tx, prefix, ownerPackage, now());
          const before = await runtime.schemaObjects(tx);
          const result = await callback(tx);
          guardSchema(prefix, before, await runtime.schemaObjects(tx));
          return result;
        }),
    };
    return applyDbMigrations(guarded, steps, config);
  };
  const migrate = async (
    prefix: string,
    migrations: PoDbMigrations,
    options: PoDbMigrateOptions,
  ): Promise<DbMigrationReport> => {
    const report = await run(prefix, migrations, options, 'write');
    const admitted = options.models?.[connection.dialect as DbModelDialect];
    if (admitted) models.set(options.ownerPackage, admitted);
    return report;
  };

  /** Runs one namespace's hook for every logged purge it has not reconciled, one transaction per purge. */
  const reconcile = async (prefix: string, hook: PoDbSessionHook): Promise<boolean> => {
    await connection.transaction(async (tx) => {
      await ensurePurgedSessions(tx);
    });
    for (;;) {
      const row = await connection.get<{ seq: number | bigint; session_id: string }>(
        `SELECT p.seq, p.session_id FROM ${PO_DB_PURGED_SESSIONS_TABLE} p, ${PO_DB_NAMESPACES_TABLE} n
          WHERE n.prefix = ? AND p.seq > n.last_reconciled_seq ORDER BY p.seq LIMIT 1`,
        prefix,
      );
      if (row === undefined) return true;
      const seq = toNumber(row.seq);
      try {
        await connection.transaction(async (tx) => {
          await hook(row.session_id, tx);
          await tx.run(
            `UPDATE ${PO_DB_NAMESPACES_TABLE} SET last_reconciled_seq = ? WHERE prefix = ? AND last_reconciled_seq < ?`,
            seq,
            prefix,
            seq,
          );
        });
      } catch (error) {
        options.onHookError?.(prefix, row.session_id, error);
        // Keep the cursor behind the failed purge. Live notifications continue to other
        // namespaces; a new binding must not publish data until replay succeeds.
        return false;
      }
    }
  };

  /** Drops log rows every hooked namespace has seen, and rows past retention (counting them as missed). */
  const prune = async (): Promise<void> => {
    await connection.transaction(async (tx) => {
      const cutoff = now() - retention;
      const expired = await tx.get<{ seq: number | bigint | null }>(
        `SELECT MAX(seq) AS seq FROM ${PO_DB_PURGED_SESSIONS_TABLE} WHERE purged_at < ?`,
        cutoff,
      );
      const expiredSeq = toNumber(expired?.seq);
      if (expiredSeq > 0) {
        await tx.run(
          `UPDATE ${PO_DB_NAMESPACES_TABLE} SET missed_purges = missed_purges + (
             SELECT COUNT(*) FROM ${PO_DB_PURGED_SESSIONS_TABLE} p WHERE p.seq <= ? AND p.seq > last_reconciled_seq),
             last_reconciled_seq = CASE WHEN last_reconciled_seq < ? THEN ? ELSE last_reconciled_seq END
           WHERE has_session_hook = 1`,
          expiredSeq,
          expiredSeq,
          expiredSeq,
        );
        await tx.run(`DELETE FROM ${PO_DB_PURGED_SESSIONS_TABLE} WHERE seq <= ?`, expiredSeq);
      }
      const seen = await tx.get<{ seq: number | bigint | null; hooked: number | bigint }>(
        `SELECT MIN(last_reconciled_seq) AS seq, COUNT(*) AS hooked FROM ${PO_DB_NAMESPACES_TABLE} WHERE has_session_hook = 1`,
      );
      if (toNumber(seen?.hooked) > 0)
        await tx.run(`DELETE FROM ${PO_DB_PURGED_SESSIONS_TABLE} WHERE seq <= ?`, toNumber(seen?.seq));
    });
  };

  async function purgeSession(sessionId: string, commit?: (tx: DbExecutor) => Promise<void>) {
    // The evidence first, in its own transaction: a failing hook must not lose the purge record.
    await connection.transaction(async (tx) => {
      await tx.exec(namespacesDdl(tx.dialect));
      await ensurePurgedSessions(tx);
      await commit?.(tx);
      await tx.run(
        `INSERT INTO ${PO_DB_PURGED_SESSIONS_TABLE} (session_id, purged_at) VALUES (?, ?)`,
        sessionId,
        now(),
      );
    });
    const snapshot = [...hooks];
    for (const [prefix, hook] of snapshot) await reconcile(prefix, hook);
    await prune();
  }
  function sharedState<T>(key: string, init: () => T): T {
    if (!state.has(key)) state.set(key, init());
    return state.get(key) as T;
  }
  const namespace = (prefix: string, { ownerPackage }: PoDbMigrateOptions): PoDbNamespace => {
    const namespaceOptions = { ownerPackage };
    assertOwner(ownerPackage);
    assertPrefix(prefix, ownerPackage);
    return {
      prefix,
      ownerPackage,
      dialect: connection.dialect,
      connection,
      get models() {
        return models.get(ownerPackage) ?? {};
      },
      sharedState: (key, init) => sharedState(JSON.stringify([prefix, key]), init),
      inspect: (migrations) => run(prefix, migrations, namespaceOptions, 'inspect'),
      plan: (migrations) => run(prefix, migrations, namespaceOptions, 'plan'),
      migrate: (migrations, models) => migrate(prefix, migrations, { ...namespaceOptions, models }),
      async onSessionRemoved(hook) {
        await connection.transaction(async (tx) => {
          await lockRegistry(tx);
          await register(tx, prefix, ownerPackage, now());
          await tx.run(`UPDATE ${PO_DB_NAMESPACES_TABLE} SET has_session_hook = 1 WHERE prefix = ?`, prefix);
        });
        hooks.set(prefix, hook);
        try {
          if (!(await reconcile(prefix, hook))) throw new Error(`Pending session purge replay failed for ${prefix}.`);
        } catch (error) {
          if (hooks.get(prefix) === hook) hooks.delete(prefix);
          throw error;
        }
        return () => {
          if (hooks.get(prefix) === hook) hooks.delete(prefix);
        };
      },
    };
  };

  return {
    get dialect() {
      return connection.dialect;
    },
    connection,
    get database(): SqliteDatabase {
      sqliteView ??= asSqliteDatabase(connection);
      return sqliteView;
    },
    inspect: (prefix, list, options) => run(prefix, list, options, 'inspect'),
    plan: (prefix, list, options) => run(prefix, list, options, 'plan'),
    migrate,
    models,
    admitModels: (ownerPackage, admitted) => void models.set(ownerPackage, admitted),
    namespace,
    notifySessionRemoved: (id) => purgeSession(id),
    purgeSession,
    sharedState,
    async purgeLag() {
      const exists = await connection.get<{ present: number }>(
        connection.dialect === 'sqlite'
          ? "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?"
          : 'SELECT 1 AS present FROM information_schema.tables WHERE table_name = ? AND table_schema = current_schema()',
        PO_DB_PURGED_SESSIONS_TABLE,
      );
      if (exists === undefined) return [];
      const rows = await connection.all<NamespaceRow & { pending: number | bigint }>(
        `SELECT n.prefix, n.owner_package, n.has_session_hook, n.last_reconciled_seq, n.missed_purges,
           (SELECT COUNT(*) FROM ${PO_DB_PURGED_SESSIONS_TABLE} p WHERE p.seq > n.last_reconciled_seq) AS pending
           FROM ${PO_DB_NAMESPACES_TABLE} n WHERE n.has_session_hook = 1 ORDER BY n.prefix`,
      );
      return rows.map((row): PoDbPurgeLag => ({
        prefix: row.prefix,
        ownerPackage: row.owner_package,
        lastReconciledSeq: toNumber(row.last_reconciled_seq),
        pending: toNumber(row.pending),
        missed: toNumber(row.missed_purges),
      }));
    },
    close(): Promise<void> {
      closing ??= owned.close();
      return closing;
    },
  };
}
