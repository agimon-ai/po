import type { DbExecutor, DbValue } from '@agimon-ai/po-contract/db';

/** SQLite reports aliases rather than table names. Allowlist only reviewed bounded walks. */
export async function assertIndexedQuery(
  db: DbExecutor,
  query: string,
  bindings: DbValue[] = [],
  allowedWalks: readonly string[] = [],
) {
  const plan = await db.all<{ detail: string }>('EXPLAIN QUERY PLAN ' + query, ...bindings);
  for (const { detail } of plan) {
    // An index SCAN (including a covering index) can still walk every row.
    const scan = /^SCAN (?:TABLE )?(.+?)(?: USING |$)/i.exec(detail);
    if (scan && scan[1] !== 'CONSTANT ROW' && !allowedWalks.includes(scan[1])) {
      throw new Error('Unbounded SQLite walk: ' + detail);
    }
  }
  return plan;
}
