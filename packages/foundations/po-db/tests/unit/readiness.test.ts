import { sanitizePluginDbPrefix as prefix } from '@agimon-ai/po-contract/db';
import { expect, it, vi } from 'vitest';

import { createTestPoDb } from '../../src/services/testPoDb';
import { namespaceReadiness } from '../../src/services/usePoDb/readiness';
import { source } from '../support/migrations';

it('preflights each composition once and isolates optional drift without allowing a legacy retry', async () => {
  const db = await createTestPoDb();
  const notice = vi.fn();
  const readiness = namespaceReadiness(db, notice);
  try {
    const inspect = vi.spyOn(db, 'inspect');
    const old = source('old', undefined, false);
    await Promise.all([readiness.apply([old]), readiness.apply([old, old])]);
    expect(inspect).toHaveBeenCalledOnce();
    const drift = source('old', 'SELECT 1', false);
    await readiness.apply([drift, source('healthy')]);
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('MigrationChecksumMismatchError'));
    await expect(readiness.ready(prefix('old'), 'old')).rejects.toThrow('MigrationChecksumMismatchError');
    await expect(readiness.ready(prefix('healthy'), 'healthy')).resolves.toBeUndefined();
    await expect(readiness.ready(prefix('healthy'), 'other')).rejects.toThrow();
    await expect(readiness.ready(prefix('legacy'), 'legacy')).rejects.toThrow('not admitted');
    await expect(readiness.apply([{ ...drift, required: true }, source('blocked')])).rejects.toThrow(
      'Required migration failed',
    );
    await expect(readiness.ready(prefix('blocked'), 'blocked')).rejects.toThrow('Required migration failed');
    expect(
      await db.connection.all('SELECT name FROM sqlite_master WHERE name=?', prefix('blocked') + '_items'),
    ).toEqual([]);
  } finally {
    await db.close();
  }
});
