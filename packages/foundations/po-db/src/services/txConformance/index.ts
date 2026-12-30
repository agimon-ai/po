import type { DbConnection } from '@agimon-ai/po-contract/db';

export interface TransactionConformanceOptions {
  /** A scratch table the check creates and drops; it must not exist. Default `po_db_tx_conformance`. */
  readonly table?: string;
  /** Concurrent transactions per check. Default 8. */
  readonly workers?: number;
}

export interface TransactionConformanceReport {
  /** The counter after every read-modify-write transaction committed; equals `workers` when none was lost. */
  readonly counter: number;
  /** Rows the racing `INSERT ... ON CONFLICT DO NOTHING` statements reported; 1 when exactly one won. */
  readonly inserted: number;
  /** Whether a failing callback rolled back its write. */
  readonly rolledBack: boolean;
}

/**
 * The concurrent-transaction contract every `po/db` consumer relies on, run against any connection: concurrent
 * read-modify-write transactions lose no update (SQLite serializes them, Postgres retries serialization failures),
 * racing portable upserts let exactly one row win, and a failing callback leaves no write behind. Throws on a broken
 * contract and resolves with what it observed.
 */
export async function checkTransactionConformance(
  connection: DbConnection,
  options: TransactionConformanceOptions = {},
): Promise<TransactionConformanceReport> {
  const table = options.table ?? 'po_db_tx_conformance';
  const workers = options.workers ?? 8;
  await connection.exec(`CREATE TABLE ${table} (id TEXT PRIMARY KEY, n BIGINT NOT NULL)`);
  try {
    await connection.run(`INSERT INTO ${table} (id, n) VALUES ('counter', 0)`);
    await Promise.all(
      Array.from({ length: workers }, () =>
        connection.transaction(async (tx) => {
          const row = await tx.get<{ n: number }>(`SELECT n FROM ${table} WHERE id = 'counter'`);
          await tx.run(`UPDATE ${table} SET n = ? WHERE id = 'counter'`, Number(row?.n ?? 0) + 1);
        }),
      ),
    );
    const counter = Number((await connection.get<{ n: number }>(`SELECT n FROM ${table} WHERE id = 'counter'`))?.n);
    const counts = await Promise.all(
      Array.from({ length: workers }, (_, index) =>
        connection.transaction((tx) =>
          tx.runCounted(`INSERT INTO ${table} (id, n) VALUES ('race', ?) ON CONFLICT (id) DO NOTHING`, index),
        ),
      ),
    );
    const inserted = counts.reduce((sum, count) => sum + count, 0);
    const marker = new Error('conformance rollback');
    await connection
      .transaction(async (tx) => {
        await tx.run(`INSERT INTO ${table} (id, n) VALUES ('rollback', 1)`);
        throw marker;
      })
      .catch((error: unknown) => {
        if (error !== marker) throw error;
      });
    const rolledBack = (await connection.get(`SELECT id FROM ${table} WHERE id = 'rollback'`)) === undefined;
    if (counter !== workers) throw new Error(`Lost updates: counter is ${counter}, expected ${workers}.`);
    if (inserted !== 1) throw new Error(`Racing upserts inserted ${inserted} rows, expected 1.`);
    if (!rolledBack) throw new Error('A failing transaction kept its write.');
    return { counter, inserted, rolledBack };
  } finally {
    await connection.exec(`DROP TABLE ${table}`);
  }
}
