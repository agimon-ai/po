import { PO_DB_NAMESPACES_TABLE, PO_DB_PREFIX_PATTERN, PO_DB_PREFIX_MAX_LENGTH } from '../../constants/db';
import { migrationCatalog } from '../migrationCatalog';
import type { MigrationSource } from '../migrationCatalog/type';
import type { PoDb } from '../poDb/type';
import { tableExists } from '../tableExists';
import type { NamespaceReport } from './type';

type MigrationPhase = 'plan' | 'apply';

const KNOWN_TAGS = new Set([
  'MigrationChecksumMismatchError',
  'NewerSchemaError',
  'UnsupportedDialectError',
  'InvalidDbPrefix',
  'DbPrefixViolation',
]);

// Match only fixed, allowlisted error classes. Never echo driver messages, SQL, table names, or row data.
function safeErrorReason(error: unknown): string {
  if (!(error && typeof error === 'object')) return 'Unknown';
  const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined;
  if (code === '42P07' || code === '42710') return 'AlreadyExists';
  if (code === '42P01') return 'NoSuchTable';
  if (code === '42703') return 'NoSuchColumn';
  if (code === '42601') return 'SyntaxError';
  if (code?.startsWith('23')) return 'ConstraintViolation';
  if (code === '42501') return 'PermissionDenied';
  if (code === '40001' || code === '40P01' || code === 'SQLITE_BUSY') return 'BusyOrConflict';
  const message = 'message' in error && typeof error.message === 'string' ? error.message.toLowerCase() : '';
  if (message.includes('already exists')) return 'AlreadyExists';
  if (message.includes('no such table')) return 'NoSuchTable';
  if (message.includes('no such column')) return 'NoSuchColumn';
  if (message.includes('no such module')) return 'NoSuchModule';
  if (message.includes('syntax error')) return 'SyntaxError';
  if (message.includes('constraint failed') || message.includes('unique constraint')) return 'ConstraintViolation';
  if (message.includes('readonly database') || message.includes('permission denied')) return 'PermissionDenied';
  if (message.includes('database is locked') || message.includes('sqlite_busy')) return 'BusyOrConflict';
  if (message.includes('transaction handle is no longer active')) return 'TransactionInactive';
  if (message.includes('cannot start a transaction within a transaction')) return 'NestedTransaction';
  const name = 'name' in error && typeof error.name === 'string' ? error.name : undefined;
  if (name === 'RangeError' || name === 'TypeError') return name;
  return 'Unknown';
}

// Never include arbitrary exception messages: driver errors can contain connection strings or row data.
function failureCode(error: unknown, phase: MigrationPhase): string {
  const tag = error && typeof error === 'object' && '_tag' in error ? error._tag : undefined;
  if (typeof tag === 'string' && KNOWN_TAGS.has(tag)) return tag;
  return `MigrationFailed:${phase}:${safeErrorReason(error)}`;
}

export function migrationRunner(db: PoDb, sources: readonly MigrationSource[]) {
  const catalog = migrationCatalog(sources);
  const { dialect, connection } = db;
  async function plan(): Promise<NamespaceReport[]> {
    const reports: NamespaceReport[] = [];
    const registry = (await tableExists(connection, PO_DB_NAMESPACES_TABLE))
      ? await connection.all<{ prefix: string; owner_package: string }>(
          `SELECT prefix, owner_package FROM ${PO_DB_NAMESPACES_TABLE} ORDER BY prefix`,
        )
      : [];
    for (const { prefix, ownerPackage, migrations } of catalog) {
      const history =
        dialect === 'sqlite' ? migrations?.sqlite : dialect === 'postgres' ? migrations?.postgres : undefined;
      const targetVersion = Array.isArray(history) ? (history.at(-1)?.version ?? 0) : 0;
      const base = { prefix, ownerPackage, dialect, targetVersion, committed: false };
      try {
        const state = await db.inspect(prefix, migrations, { ownerPackage });
        reports.push({
          ...base,
          installedVersion: state.from,
          pending: state.applied,
          backfill: state.backfilled,
          compatibility: state.newerReadable ? 'newer-readable' : 'compatible',
          status: 'active',
        });
      } catch (error) {
        reports.push({
          ...base,
          installedVersion: null,
          pending: [],
          backfill: [],
          compatibility: 'incompatible',
          status: 'failed',
          failure: failureCode(error, 'plan'),
        });
      }
    }
    for (const { prefix, owner_package: ownerPackage } of registry) {
      if (catalog.some((entry) => entry.prefix === prefix)) continue;
      if (!PO_DB_PREFIX_PATTERN.test(prefix) || prefix.length > PO_DB_PREFIX_MAX_LENGTH)
        throw new Error('Invalid stored migration prefix');
      const table = `${prefix}_migrations`;
      const version = (await tableExists(connection, table))
        ? await connection.get<{ version: number | bigint }>(`SELECT version FROM ${table} WHERE singleton = 1`)
        : undefined;
      reports.push({
        prefix,
        ownerPackage,
        dialect,
        installedVersion: Number(version?.version ?? 0),
        targetVersion: null,
        pending: [],
        backfill: [],
        compatibility: 'unknown',
        status: 'orphaned',
        committed: false,
      });
    }
    return reports;
  }
  async function apply(): Promise<NamespaceReport[]> {
    for (const { ownerPackage, models } of sources) if (models) db.admitModels(ownerPackage, models);
    const reports = await plan();
    if (catalog.some((entry, i) => entry.required && reports[i]?.status === 'failed')) return reports;
    for (const [i, entry] of catalog.entries()) {
      const before = reports[i]!;
      if (before.status === 'failed') continue;
      try {
        const state = await db.migrate(entry.prefix, entry.migrations, { ownerPackage: entry.ownerPackage });
        reports[i] = { ...before, committed: true, installedVersion: state.to, pending: [], backfill: [] };
      } catch (error) {
        reports[i] = { ...before, status: 'failed', failure: failureCode(error, 'apply') };
        if (entry.required) break;
      }
    }
    return reports;
  }
  return { plan, apply };
}
