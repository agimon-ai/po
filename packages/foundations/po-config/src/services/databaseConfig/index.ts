import { Schema } from 'effect';

import { DatabaseConfigError } from '../../dataTypes/configErrors';
import { DatabaseConfigSchema } from '../../schemas/databaseConfig';
import type { DatabaseConfig, ResolvedDatabaseTarget } from '../../types/config';

/** Keys that would put a DSN, and with it a password, in a file people share and commit. */
const PLAINTEXT_KEYS = ['url', 'connectionString', 'dsn'] as const;
const decode = Schema.decodeUnknownSync(DatabaseConfigSchema, { onExcessProperty: 'error' });

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function refusePlaintext(value: Record<string, unknown>, location: string, filePath: string): void {
  for (const key of PLAINTEXT_KEYS)
    if (key in value)
      throw new DatabaseConfigError({
        message: `Po config at ${filePath} must not set ${location}.${key}: connection strings carry credentials. Name an environment variable in ${location}.urlEnv or a 0600 file in ${location}.secretFile.`,
        filePath,
      });
}

/** Validates config.yaml `database:`; absent means the default local SQLite database. */
export function parseDatabaseConfig(value: unknown, filePath: string): DatabaseConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value))
    throw new DatabaseConfigError({ message: `Po config at ${filePath} requires database to be an object`, filePath });
  refusePlaintext(value, 'database', filePath);
  for (const target of ['host', 'sessions'] as const) {
    const nested = value[target];
    if (isObject(nested)) refusePlaintext(nested, `database.${target}`, filePath);
  }
  try {
    return decode(value);
  } catch (error) {
    throw new DatabaseConfigError({
      message: `Po config at ${filePath} has an invalid database block: ${error instanceof Error ? error.message : String(error)}`,
      filePath,
    });
  }
}

/** One target's effective settings: its own block over the shared defaults, SQLite when nothing says otherwise. */
export function resolveDatabaseTarget(
  config: DatabaseConfig | undefined,
  target: 'host' | 'sessions',
): ResolvedDatabaseTarget {
  const { host: _host, sessions: _sessions, models: _models, ...defaults } = config ?? {};
  const merged = { ...defaults, ...config?.[target] };
  return { ...merged, adapter: merged.adapter ?? 'sqlite' };
}
