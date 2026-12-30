import { migrationChecksum, type PoServerMigrationsManifest, sanitizePluginDbPrefix } from '@agimon-ai/po-contract/db';

async function baseline(statements: string[]) {
  const migration = { version: 1, name: 'baseline', statements };
  return [{ ...migration, checksum: await migrationChecksum(migration) }];
}

export async function probeMigrations(ownerPackage: string, statements: string[]) {
  return [
    { ownerPackage, prefix: sanitizePluginDbPrefix(ownerPackage), migrations: { sqlite: await baseline(statements) } },
  ];
}

/** What the Worker build writes for a package: its SQLite half only. */
export async function probeManifest(
  ownerPackage: string,
  statements: string[],
  models: readonly string[] = [],
): Promise<PoServerMigrationsManifest> {
  return {
    version: 2,
    namespaces: [{ prefix: sanitizePluginDbPrefix(ownerPackage), dialects: ['sqlite'] }],
    models: models.map((name) => ({ name, contract: '0'.repeat(64) })),
    dialects: {
      sqlite: {
        models: './models.sqlite.js',
        migrations: './migrations.sqlite.js',
        checksums: (await baseline(statements)).map(({ checksum }) => checksum),
      },
    },
  };
}

export const DB_PROBE = '@po-test/edge-db-probe';
const prefix = sanitizePluginDbPrefix(DB_PROBE);
export const dbProbeStatements = [
  'CREATE TABLE ' + prefix + '_sessions (session_id TEXT PRIMARY KEY) STRICT',
  'CREATE TABLE ' + prefix + '_batch (id INTEGER PRIMARY KEY) STRICT',
];
