import type { DbExecutor } from '@agimon-ai/po-contract/db';

/**
 * Every table and its column names, sorted by table, on either dialect: SQLite's schema table, or Postgres's
 * information schema in the connection's current schema. For operator tools that inspect tables they hold no model for.
 */
export async function tableColumns(
  executor: Pick<DbExecutor, 'dialect' | 'all'>,
): Promise<ReadonlyMap<string, readonly string[]>> {
  const rows = await executor.all<{ table_name: string; column_name: string }>(
    executor.dialect === 'sqlite'
      ? `SELECT t.name AS table_name, c.name AS column_name FROM sqlite_master t JOIN pragma_table_info(t.name) c
         WHERE t.type = 'table' ORDER BY t.name, c.cid`
      : `SELECT c.table_name, c.column_name FROM information_schema.columns c
         JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
         WHERE c.table_schema = current_schema() AND t.table_type = 'BASE TABLE'
         ORDER BY c.table_name, c.ordinal_position`,
  );
  const tables = new Map<string, string[]>();
  for (const { table_name, column_name } of rows) {
    const columns = tables.get(table_name);
    if (columns) columns.push(column_name);
    else tables.set(table_name, [column_name]);
  }
  return tables;
}
