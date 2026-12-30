import {
  type DatabaseConfig,
  globalPoConfigPath,
  parseDatabaseConfig,
  resolveDatabaseTarget,
  type ResolvedDatabaseTarget,
} from '@agimon-ai/po-config/config';
import type { DbModelDialect } from '@agimon-ai/po-contract/db';
import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import type { PoPlatform } from '@agimon-ai/po-core/platform';
import { parse as parseYaml } from 'yaml';

import { cliHost, path } from '../../bin/hostBootstrap';
import { HostDatabaseError } from '../../dataTypes/databaseAdapterErrors';
import type { HostDatabaseModels } from './databaseModels';

type DbAdapter = NonNullable<PoPlatform['dbAdapter']>;

/** The environment variable a Postgres connection string is read from when config.yaml names none. */
export const DEFAULT_DATABASE_URL_ENV = 'PO_DATABASE_URL';

export interface HostDbAdapterOptions {
  readonly initializeSchema?: boolean;
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** The Po database folder (`<po home>/db`); a secret file inside it would ship with database backups. */
  readonly poDbDirectory: string;
  /** Reads a secret file and its permission bits. */
  readonly readSecretFile: (file: string) => Promise<{ readonly mode: number; readonly text: string }>;
  /** Loads the optional Postgres package; injected so the selection is testable without it. */
  readonly loadPostgres?: () => Promise<{
    createPostgresDbAdapter(options: {
      readonly connectionString: string;
      readonly initializeSchema?: boolean;
    }): DbAdapter;
  }>;
}

const sameSource = (a: ResolvedDatabaseTarget, b: ResolvedDatabaseTarget): boolean =>
  a.adapter === b.adapter && a.urlEnv === b.urlEnv && a.secretFile === b.secretFile;

async function connectionString(target: ResolvedDatabaseTarget, options: HostDbAdapterOptions): Promise<string> {
  if (target.secretFile !== undefined) {
    const file = target.secretFile;
    if (!path.isAbsolute(file))
      throw new HostDatabaseError({ message: `database.secretFile must be an absolute path, not ${file}` });
    const relative = path.relative(path.resolve(options.poDbDirectory), path.resolve(file));
    if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative)))
      throw new HostDatabaseError({
        message: `database.secretFile must live outside ${options.poDbDirectory}, which database backups copy`,
      });
    let secret: { readonly mode: number; readonly text: string };
    try {
      secret = await options.readSecretFile(file);
    } catch (cause) {
      throw new HostDatabaseError({ message: `Could not read database.secretFile ${file}`, cause });
    }
    if ((secret.mode & 0o077) !== 0)
      throw new HostDatabaseError({
        message: `database.secretFile ${file} must be readable by its owner only (chmod 600), not ${(secret.mode & 0o777).toString(8)}`,
      });
    const text = secret.text.trim();
    if (text === '') throw new HostDatabaseError({ message: `database.secretFile ${file} is empty` });
    return text;
  }
  const variable = target.urlEnv ?? DEFAULT_DATABASE_URL_ENV;
  const value = options.environment[variable]?.trim();
  if (value === undefined || value === '')
    throw new HostDatabaseError({
      message: `config.yaml selects the Postgres database, but ${variable} is not set. Set it, or point database.urlEnv or database.secretFile at the connection string.`,
    });
  return value;
}

/**
 * The host's shared database adapter from config.yaml `database:`. Undefined keeps the default: serve() derives the
 * local SQLite adapter. Postgres builds ONE adapter (one pool) for the host database and sessions, importing the
 * optional `@agimon-ai/po-db-postgres` only then.
 */
export async function selectHostDbAdapter(
  config: DatabaseConfig | undefined,
  options: HostDbAdapterOptions,
): Promise<DbAdapter | undefined> {
  const host = resolveDatabaseTarget(config, 'host');
  const sessions = resolveDatabaseTarget(config, 'sessions');
  if (host.adapter === 'sqlite' && sessions.adapter === 'sqlite') return undefined;
  if (!sameSource(host, sessions))
    throw new HostDatabaseError({
      message:
        'database.host and database.sessions must name the same database for now: Po shares one database and pool between them.',
    });
  const dsn = await connectionString(host, options);
  // pg can interpret a malformed URL as local connection defaults. Never echo the secret in a diagnostic.
  if (!URL.canParse(dsn) || !['postgres:', 'postgresql:'].includes(new URL(dsn).protocol))
    throw new HostDatabaseError({ message: 'Expected a postgres:// or postgresql:// database URL.' });
  const load = options.loadPostgres ?? (() => import('@agimon-ai/po-db-postgres'));
  let module: Awaited<ReturnType<typeof load>>;
  try {
    module = await load();
  } catch (cause) {
    throw new HostDatabaseError({
      message: 'config.yaml selects the Postgres database, but @agimon-ai/po-db-postgres is not installed.',
      cause,
    });
  }
  return module.createPostgresDbAdapter({
    connectionString: dsn,
    ...(options.initializeSchema === false && { initializeSchema: false }),
  });
}

/**
 * Reads only `database:` from the host config.yaml (a mistake elsewhere in the file is reported by the usual config
 * reader, not here).
 */
async function readHostDatabaseConfig(
  homeDirectory: string,
  environment: Readonly<Record<string, string | undefined>>,
): Promise<DatabaseConfig | undefined> {
  const file = globalPoConfigPath(homeDirectory, environment, path);
  let text: string;
  try {
    text = await cliHost.hostControlFiles.readFile(file, 'utf8');
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return undefined;
    throw error;
  }
  const document: unknown = parseYaml(text);
  const raw =
    typeof document === 'object' && document !== null ? (document as Record<string, unknown>).database : undefined;
  return parseDatabaseConfig(raw, file);
}

/** The host owner's models for dialects a package does not ship, with the folders they may live in. */
export async function readHostDatabaseModels(
  homeDirectory: string,
  environment: Readonly<Record<string, string | undefined>>,
): Promise<HostDatabaseModels | undefined> {
  const models = (await readHostDatabaseConfig(homeDirectory, environment))?.models;
  if (models === undefined) return undefined;
  return {
    models,
    configDirectory: path.dirname(globalPoConfigPath(homeDirectory, environment, path)),
    storage: path.join(poHomeDirectory(homeDirectory, environment, path), 'db-models'),
  };
}

/** The dialect the host database runs, without resolving its credentials. */
export const readHostDbDialect = async (...host: Parameters<typeof readHostDatabaseConfig>): Promise<DbModelDialect> =>
  resolveDatabaseTarget(await readHostDatabaseConfig(...host), 'host').adapter;

/** Builds the adapter config.yaml selects. Undefined keeps the local SQLite database. */
export async function readHostDbAdapter(
  homeDirectory: string,
  environment: Readonly<Record<string, string | undefined>>,
  initializeSchema = true,
): Promise<DbAdapter | undefined> {
  return selectHostDbAdapter(await readHostDatabaseConfig(homeDirectory, environment), {
    initializeSchema,
    environment,
    poDbDirectory: path.join(poHomeDirectory(homeDirectory, environment, path), 'db'),
    readSecretFile: async (secret) => ({
      mode: (await cliHost.hostControlFiles.stat(secret)).mode,
      text: await cliHost.hostControlFiles.readFile(secret, 'utf8'),
    }),
  });
}
