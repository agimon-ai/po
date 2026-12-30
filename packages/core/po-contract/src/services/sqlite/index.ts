import { NewerSchemaError } from '../../dataTypes/dbErrors';
import type { SqliteDatabase } from '../../schemas/sqlite';

export type SqliteMigration = {
  readonly readableBy?: number;
  readonly version: number;
  readonly statements: readonly string[];
};

type SchemaRow = { readonly version: number };

/** Validate a prefix before using it as part of a SQLite identifier. */
export function validateSqliteSchemaPrefix(prefix: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(prefix)) {
    throw new Error(`Invalid SQLite schema prefix ${JSON.stringify(prefix)}`);
  }
  if (prefix.toLowerCase().startsWith('sqlite_')) {
    throw new Error(`SQLite schema prefix ${JSON.stringify(prefix)} is reserved`);
  }
}

/** Apply all pending migrations atomically, tracking their version in the named metadata table. */
export async function applySqliteMigrations(
  database: SqliteDatabase,
  migrations: readonly SqliteMigration[],
  options: { readonly table: string },
): Promise<void> {
  const { table } = options;
  validateSqliteSchemaPrefix(table);
  for (let index = 0; index < migrations.length; index++) {
    if (migrations[index]?.version !== index + 1) {
      throw new Error('SQLite migrations must have contiguous versions starting at 1');
    }
  }

  await database.transaction(async (transaction) => {
    await transaction.exec(`CREATE TABLE IF NOT EXISTS ${table} (
			singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
			version INTEGER NOT NULL CHECK (version >= 0)
		) STRICT`);
    await transaction.run(`INSERT OR IGNORE INTO ${table} (singleton, version) VALUES (1, 0)`);
    const row = await transaction.get<SchemaRow>(`SELECT version FROM ${table} WHERE singleton = 1`);
    if (row === undefined) throw new Error('SQLite schema metadata is missing');
    const currentVersion = migrations.at(-1)?.version ?? 0;
    if (row.version > currentVersion) {
      throw new NewerSchemaError({
        message: `SQLite schema version ${row.version} is newer than supported version ${currentVersion}`,
        version: row.version,
      });
    }
    for (const migration of migrations) {
      if (migration.version <= row.version) continue;
      for (const statement of migration.statements) await transaction.exec(statement);
      await transaction.run(`UPDATE ${table} SET version = ? WHERE singleton = 1`, migration.version);
    }
  });
}
