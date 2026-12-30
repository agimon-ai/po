import { checkTransactionConformance, createTestPoDb } from '@agimon-ai/po-db/testing';
import { describe, expect, it } from 'vitest';

import { openPgliteConnection } from '../../src/exports/testing';

describe('transaction conformance on Postgres', () => {
  it('loses no update, lets one racing upsert win, and rolls back failures', async () => {
    const db = await createTestPoDb(await openPgliteConnection());
    expect(db.dialect).toBe('postgres');
    expect(await checkTransactionConformance(db.connection, { workers: 6 })).toEqual({
      counter: 6,
      inserted: 1,
      rolledBack: true,
    });
    await db.close();
  });
});
