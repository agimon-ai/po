import type { DbExecutor } from '@agimon-ai/po-contract/db';

/**
 * Whether table `name` exists, on either dialect: SQLite's schema table, or Postgres's information schema in the
 * connection's current schema. Use it for a read that must not fail before the owner's first migration.
 */
export async function tableExists(executor: Pick<DbExecutor, 'dialect' | 'get'>, name: string): Promise<boolean> {
  const row = await executor.get(
    executor.dialect === 'sqlite'
      ? "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?"
      : 'SELECT 1 AS present FROM information_schema.tables WHERE table_name = ? AND table_schema = current_schema()',
    name,
  );
  return row !== undefined;
}
