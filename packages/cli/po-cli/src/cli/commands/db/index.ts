import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { piAgentDirectory, poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import {
  createPoDb,
  migrationCatalog,
  migrationRunner,
  tableColumns,
  tableExists,
  PO_DB_FILE,
  type MigrationSource,
  type PoDbHandle,
} from '@agimon-ai/po-db';
import { migratePostgresSessionSchema, POSTGRES_SESSIONS_SCHEMA } from '@agimon-ai/po-persist';

import { createCliPlatform, cliHost } from '../../../bin/hostBootstrap';
import { readHostDbAdapter } from '../../../builders/server/databaseAdapter';
import { approveDatabaseModels, hasModelBinding, prepareDatabaseModels } from '../../../builders/server/databaseModels';
import { HostDatabaseError } from '../../../dataTypes/databaseAdapterErrors';
import { parseAdmin } from '../../adminProgram';
import { cliText } from '../../locale';
import { commandHelp } from '../../program';
import { wantsHelp } from '../../router';
import { databaseModelTarget, databaseSources } from './sources';

const { openReadOnlyNodeSqliteDatabase } = cliHost.drivers;

export interface DbOutput {
  write(chunk: string): void;
}

export interface DbCommandDependencies {
  open(write: boolean, initialize: boolean): Promise<PoDbHandle | undefined>;
  sources?(): Promise<readonly MigrationSource[]>;
  listSessions(): Promise<readonly string[]>;
}

const SESSION_COLUMNS = ['session_id', 'owner_session_id'] as const;

/** Session ids that plugin tables reference, by table, through the conventional session columns. */
async function referencedSessions(db: PoDbHandle, prefixes: readonly string[]): Promise<Map<string, Set<string>>> {
  const found = new Map<string, Set<string>>();
  for (const [name, columns] of await tableColumns(db.connection)) {
    if (!prefixes.some((prefix) => name.startsWith(`${prefix}_`))) continue;
    if (!/^[a-z_][a-z0-9_]*$/u.test(name)) throw new Error('Unsafe session table');
    for (const column of SESSION_COLUMNS.filter((candidate) => columns.includes(candidate))) {
      const rows = await db.connection.all<{ id: string | null }>(`SELECT DISTINCT ${column} AS id FROM ${name}`);
      for (const { id } of rows) {
        if (typeof id !== 'string' || id === '') continue;
        const tablesFor = found.get(id) ?? new Set<string>();
        tablesFor.add(name);
        found.set(id, tablesFor);
      }
    }
  }
  return found;
}

async function report(
  db: PoDbHandle,
  sources: readonly MigrationSource[],
  apply: boolean,
  json: boolean,
  output: DbOutput,
): Promise<number> {
  const runner = migrationRunner(db, sources);
  const rows = apply ? await runner.apply() : await runner.plan();
  const purgeLag = await db.purgeLag();
  const namespaces = [];
  for (const row of rows) {
    const log = `${row.prefix}_migrations_log`;
    const ledger =
      row.installedVersion !== null && (await tableExists(db.connection, log))
        ? Number((await db.connection.get<{ n: number | bigint }>(`SELECT COUNT(*) AS n FROM ${log}`))?.n ?? 0)
        : 0;
    namespaces.push({ ...row, ledger });
  }
  if (json) output.write(JSON.stringify({ dialect: db.dialect, namespaces, purgeLag }) + '\n');
  else {
    output.write(`dialect       ${db.dialect}\n`);
    if (!rows.length) output.write(cliText('cli.db.noNamespaces', 'namespaces    none registered yet\n'));
    for (const row of namespaces)
      output.write(
        `namespace     ${row.prefix} ${row.ownerPackage} v${row.installedVersion ?? '?'} ledger ${row.ledger} ${row.status} ${row.compatibility} target ${row.targetVersion ?? '-'} pending ${row.pending.join(',') || '-'}${row.committed ? ' committed' : ''}${row.failure ? ' ' + row.failure : ''}\n`,
      );
    for (const lag of purgeLag)
      output.write(`purge log     ${lag.prefix} pending ${lag.pending} missed ${lag.missed}\n`);
    if (purgeLag.some((lag) => lag.missed > 0))
      output.write(
        cliText(
          'cli.db.missed',
          'Some namespaces missed pruned purges; their rows for those sessions may remain. Run po db gc --orphans.\n',
        ),
      );
  }
  return rows.some((row) => row.status === 'failed') ? 1 : 0;
}

/**
 * Finds plugin rows for sessions that no longer exist. Dry run by default; `--apply` records each orphan in the purge
 * log (positive evidence the operator confirmed), so every namespace's cleanup hook removes its rows on its next mount.
 * Refuses when the session listing is empty while plugin rows still name sessions: an empty listing (a moved or
 * unmounted home) is not evidence that every session is gone.
 */
async function gcOrphans(
  db: PoDbHandle,
  sessions: readonly string[],
  apply: boolean,
  output: DbOutput,
): Promise<number> {
  const prefixes = (await migrationRunner(db, []).plan()).map((row) => row.prefix);
  const referenced = await referencedSessions(db, prefixes);
  if (sessions.length === 0 && referenced.size > 0) {
    output.write(
      cliText(
        'cli.db.gcRefused',
        'Refusing: the session listing is empty while plugin rows still name sessions. Check that the Po home is mounted.\n',
      ),
    );
    return 1;
  }
  const live = new Set(sessions);
  const orphans = [...referenced.keys()].filter((id) => !live.has(id)).sort();
  for (const id of orphans) output.write(`orphan        ${id}  ${[...(referenced.get(id) ?? [])].join(', ')}\n`);
  if (orphans.length === 0) output.write(cliText('cli.db.gcNone', 'No orphaned session rows.\n'));
  if (!apply) {
    if (orphans.length > 0)
      output.write(cliText('cli.db.gcDryRun', 'Dry run. Re-run with --apply to record these purges.\n'));
    return 0;
  }
  for (const id of orphans) await db.notifySessionRemoved(id);
  if (orphans.length > 0)
    output.write(cliText('cli.db.gcApplied', 'Recorded. Each package removes its rows when it next mounts.\n'));
  return 0;
}

function defaultDependencies(environment: Record<string, string | undefined>): DbCommandDependencies {
  const homeDirectory = environment.HOME ?? createCliPlatform({}).homeDirectory;
  const platform = createCliPlatform({
    homeDirectory,
    sessionsRoot: cliHost.path.join(piAgentDirectory(environment, homeDirectory, cliHost.path), 'server', 'sessions'),
  });
  const file = cliHost.path.join(poHomeDirectory(homeDirectory, environment, cliHost.path), ...PO_DB_FILE);
  let adapter: Awaited<ReturnType<typeof readHostDbAdapter>>;
  return {
    sources: () => databaseSources(homeDirectory, environment),
    async open(write: boolean, initialize: boolean) {
      adapter = await readHostDbAdapter(homeDirectory, environment, initialize);
      if (adapter) return createPoDb({ connection: await adapter.open({ kind: 'remote' }, BACKGROUND_CONTEXT) });
      if (!initialize && platform.sqlite.exists && !(await platform.sqlite.exists(file))) {
        if (write) return undefined;
        return createPoDb({ database: await platform.sqlite.open(':memory:', BACKGROUND_CONTEXT) });
      }
      if (write) return createPoDb({ database: await platform.sqlite.open(file, BACKGROUND_CONTEXT) });
      return createPoDb({ database: await openReadOnlyNodeSqliteDatabase(file) });
    },
    async listSessions() {
      if (!adapter) return (await platform.sessions.list(BACKGROUND_CONTEXT)).map((entry) => entry.sessionId);
      const db = await adapter.open({ kind: 'remote', schema: POSTGRES_SESSIONS_SCHEMA }, BACKGROUND_CONTEXT);
      try {
        await migratePostgresSessionSchema(db, { readOnly: true });
        // A partial listing under row security is not authoritative proof of deletion.
        const catalog = await db.get(`SELECT 1 FROM pg_class WHERE oid = to_regclass('sessions')
          AND relnamespace = current_schema()::regnamespace AND relkind='r' AND NOT row_security_active(oid)`);
        if (!catalog) throw new Error('Missing or restricted session catalog');
        return (
          await db.all<{ session_id: string }>(
            "SELECT session_id FROM sessions WHERE NOT starts_with(session_id, 'receipts:')",
          )
        ).map((row) => row.session_id);
      } finally {
        await db.close();
      }
    },
  };
}

/** Names a failure without its message, which can quote config.yaml, credentials or private rows. */
function failureKind(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  return 'code' in error && typeof error.code === 'string' ? error.code : error.name;
}

/** Compiles or approves the host owner's models for a package. Neither opens the database. */
async function runModelOverride(
  environment: Record<string, string | undefined>,
  output: DbOutput,
  command: ReturnType<typeof parseAdmin>,
  json: boolean,
): Promise<number> {
  const [owner = '', digest = ''] = command.args;
  try {
    const homeDirectory = environment.HOME ?? createCliPlatform({}).homeDirectory;
    const { databaseModels, installed, manifest } = await databaseModelTarget(homeDirectory, environment, owner);
    if (!hasModelBinding(databaseModels, owner))
      throw new HostDatabaseError({ message: `config.yaml has no database.models entry for ${owner}.` });
    if (!installed) throw new HostDatabaseError({ message: `${owner} is not part of this host.` });
    if (command.name() === 'approve') {
      await approveDatabaseModels(databaseModels, owner, digest);
      output.write(
        json
          ? JSON.stringify({ approved: digest }) + '\n'
          : cliText('cli.db.modelsApproved', 'Approved. Preview the tables with po db migrate --dry-run.\n'),
      );
      return 0;
    }
    const prepared = await prepareDatabaseModels(databaseModels, owner, manifest);
    if (json) output.write(JSON.stringify(prepared) + '\n');
    else {
      for (const { version, statements } of prepared.pending)
        output.write(`-- revision ${version}\n${statements.map((sql) => sql.trim() + ';').join('\n')}\n`);
      output.write(
        prepared.approved
          ? cliText('cli.db.modelsCurrent', 'Nothing changed. These models are already approved.\n')
          : `\nRead the SQL above, then run:\n  po db approve ${owner} ${prepared.digest}\n`,
      );
    }
    return 0;
  } catch (error) {
    const message =
      error instanceof HostDatabaseError ? error.message : `The models could not be read (${failureKind(error)}).`;
    output.write(json ? JSON.stringify({ error: message }) + '\n' : `po db: ${message}\n`);
    return 1;
  }
}

export async function runDb(
  args: string[],
  environment: Record<string, string | undefined> = process.env,
  output: DbOutput = process.stdout,
  dependencies?: DbCommandDependencies,
  parsed?: ReturnType<typeof parseAdmin>,
): Promise<number> {
  const flags = args.slice(2);
  let command;
  try {
    command = parsed ?? parseAdmin('db', args.slice(1));
  } catch {
    output.write(commandHelp('db'));
    return wantsHelp(args.slice(1)) ? 0 : 1;
  }
  const sub = command.name();
  const {
    json = false,
    apply = false,
    dryRun = false,
  } = command.opts<{ json?: boolean; apply?: boolean; dryRun?: boolean }>();
  if ((sub === 'migrate' && !apply && !dryRun) || flags.includes('--') || new Set(flags).size !== flags.length) {
    output.write(commandHelp('db', sub));
    return 1;
  }
  if (sub === 'prepare' || sub === 'approve') return runModelOverride(environment, output, command, json);
  let phase = 'Configuration';
  try {
    const deps = dependencies ?? defaultDependencies(environment);
    phase = 'Admission';
    const sources = sub === 'gc' ? [] : ((await deps.sources?.()) ?? []);
    phase = 'Catalog';
    migrationCatalog(sources);
    phase = 'DatabaseOpen';
    const db = await deps.open(apply, sub === 'migrate' && apply);
    if (!db) {
      output.write(
        json
          ? '{"error":"DatabaseMissing"}\n'
          : cliText('cli.db.missing', 'No Po database yet: it is created when the Po server first starts.\n'),
      );
      return sub === 'status' ? 0 : 1;
    }
    try {
      phase = 'Inspection';
      if (sub !== 'gc') return await report(db, sources, apply, json, output);
      phase = 'SessionCatalog';
      return await gcOrphans(db, await deps.listSessions(), apply, output);
    } finally {
      await db.close();
    }
  } catch (cause) {
    // Report the failed phase and exit nonzero. Driver messages may contain credentials or private rows.
    const error = phase + 'Failed';
    output.write(
      json
        ? JSON.stringify({ error }) + '\n'
        : `po db: ${error} (${failureKind(cause)}). Check the configured database and admitted packages.\n`,
    );
    return 1;
  }
}
