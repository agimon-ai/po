import { describe, expect, it } from 'vitest';

import { checkTransactionConformance, createTestPoDb } from '../../src/exports/testing';

describe('checkTransactionConformance', () => {
  it('passes on SQLite and leaves no scratch table', async () => {
    const db = await createTestPoDb();
    expect(await checkTransactionConformance(db.connection, { workers: 6 })).toEqual({
      counter: 6,
      inserted: 1,
      rolledBack: true,
    });
    expect(await db.connection.get("SELECT name FROM sqlite_master WHERE name = 'po_db_tx_conformance'")).toBe(
      undefined,
    );
    await db.close();
  });

  it('detects writes retained after a failed transaction and cleans up', async () => {
    const db = await createTestPoDb();
    try {
      const broken = Object.create(db.connection) as typeof db.connection;
      Object.defineProperty(broken, 'transaction', {
        value: (work: (tx: typeof db.connection) => Promise<unknown>) => work(db.connection),
      });
      await expect(checkTransactionConformance(broken, { workers: 1 })).rejects.toThrow(
        'A failing transaction kept its write.',
      );
      expect(
        await db.connection.get("SELECT name FROM sqlite_master WHERE name = 'po_db_tx_conformance'"),
      ).toBeUndefined();
    } finally {
      await db.close();
    }
  });

  it('rejects inflated upsert counts', async () => {
    const db = await createTestPoDb();
    try {
      const broken = Object.create(db.connection) as typeof db.connection;
      Object.defineProperties(broken, {
        transaction: { value: (work: (tx: typeof db.connection) => Promise<unknown>) => work(broken) },
        runCounted: { value: async () => 2 },
      });
      await expect(checkTransactionConformance(broken, { workers: 1 })).rejects.toThrow(
        'Racing upserts inserted 2 rows, expected 1.',
      );
    } finally {
      await db.close();
    }
  });

  it('reports a connection whose transactions lose updates', async () => {
    const db = await createTestPoDb();
    const lossy = Object.create(db.connection) as typeof db.connection;
    Object.defineProperty(lossy, 'transaction', {
      value: (work: (tx: typeof db.connection) => Promise<unknown>) =>
        work(lossy).then(async (result) => {
          await db.connection.run("UPDATE scratch SET n = 0 WHERE id = 'counter'");
          return result;
        }),
    });
    await expect(checkTransactionConformance(lossy, { table: 'scratch' })).rejects.toThrow('Lost updates');
    await db.close();
  });
});
