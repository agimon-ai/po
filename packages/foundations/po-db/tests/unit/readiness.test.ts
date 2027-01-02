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

it('reuses successful admission across 100 concurrent refreshes, but retries drift and rechecks mutable inputs', async () => {
  const db = await createTestPoDb();
  const notice = vi.fn();
  const readiness = namespaceReadiness(db, notice);
  const item = source('repeat', undefined, false);
  const sources = Object.freeze([Object.freeze(item)]);
  const inspect = vi.spyOn(db, 'inspect');
  const clone = vi.spyOn(globalThis, 'structuredClone');
  try {
    await readiness.apply(sources);
    clone.mockClear();
    await Promise.all(Array.from({ length: 99 }, () => readiness.apply(sources)));
    expect(inspect).toHaveBeenCalledOnce();
    expect(clone).not.toHaveBeenCalled();
    item.contributions[0]!.migrations = source('repeat', 'SELECT 1').contributions[0]!.migrations;
    await readiness.apply(sources);
    await readiness.apply(sources);
    expect(notice).toHaveBeenCalledTimes(2);
    item.contributions[0]!.prefix = 'wrong';
    await expect(readiness.apply(sources)).rejects.toThrow('namespace');
  } finally {
    clone.mockRestore();
    await db.close();
  }
});

it('readmits replaced models without inspecting successful history and retries identical required failures', async () => {
  const db = await createTestPoDb();
  const readiness = namespaceReadiness(db, vi.fn());
  try {
    const admit = vi.spyOn(db, 'admitModels');
    const inspect = vi.spyOn(db, 'inspect');
    const initial = source('reload');
    await readiness.apply([initial]);
    const models = {};
    await readiness.apply([{ ...initial, models }]);
    expect(admit.mock.calls.at(-1)?.[1]).toBe(models);
    expect(inspect).toHaveBeenCalledOnce();
    const drift = [source('reload', 'SELECT 1')];
    await expect(readiness.apply(drift)).rejects.toThrow('Required migration failed');
    await expect(readiness.apply(drift)).rejects.toThrow('Required migration failed');
    expect(inspect).toHaveBeenCalledTimes(3);
  } finally {
    await db.close();
  }
});
