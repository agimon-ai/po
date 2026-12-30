import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { it, expect } from 'vitest';

import { createHomeReader } from '../src/app/homeState';
import { createSqliteHomeCache } from '../src/services/homeCacheStorage';

it('reopens a persisted Home before connection and isolates hosts, owners and purges', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'po-home-'));
  const databases: DatabaseSync[] = [];
  const open = async () => {
    const database = new DatabaseSync(join(dir, 'home.db'));
    databases.push(database);
    return {
      execAsync: async (sql: string) => database.exec(sql),
      runAsync: async (sql: string, ...params: string[]) => database.prepare(sql).run(...params),
      getFirstAsync: async <T>(sql: string, ...params: string[]) =>
        (database.prepare(sql).get(...params) ?? null) as T | null,
    };
  };
  try {
    const storage = createSqliteHomeCache(open);
    const observedAt = '2026-01-01T00:00:00Z';
    const snapshot = {
      version: 1 as const,
      observedAt,
      counts: { decision: 50, failure: 0, blocked: 0, paused: 0, completed: 0, running: 0, queued: 5 },
      sources: [],
      total: 50,
      items: Array.from({ length: 50 }, (_, i) => ({
        id: String(i),
        sessionId: 's',
        updatedAt: observedAt,
        source: 'workflow',
        kind: 'decision' as const,
        title: '界'.repeat(160),
        detail: '界'.repeat(320),
      })),
    };
    const scope = { authorityKey: 'account', hostId: 'host' };
    const reader = createHomeReader(async () => snapshot, { ...scope, storage });
    reader.setSupported(true);
    await reader.refresh();
    const key = JSON.stringify(['account', 'host', '[null,null]']);
    const entry = await storage.read(key);
    expect(entry?.snapshot.items.length).toBeLessThan(50);
    reader.close();
    const times: number[] = [];
    for (let i = 0; i < 10; i++) {
      const cold = createHomeReader(async () => snapshot, { ...scope, storage: createSqliteHomeCache(open) });
      await expect.poll(() => cold.store.state.cacheReadyMs, { interval: 1, timeout: 1000 }).toBeDefined();
      times.push(cold.store.state.cacheReadyMs!);
      expect(cold.store.state.stale).toBe(true);
      expect(cold.counts()).toEqual({ decisions: 50, affectedSessions: 1, queuedLocalPrompts: 0 });
      cold.close();
    }
    times.sort((a, b) => a - b);
    console.info('Home SQLite open-to-state ms (10 runs)', { p50: times[4], p95: times[9] });
    expect(await storage.read(JSON.stringify(['other', 'host', '[null,null]']))).toBeUndefined();
    await storage.purgeHost('other');
    expect(await storage.read(key)).toEqual(entry);
    await storage.purgeHost('host');
    expect(await storage.read(key)).toBeUndefined();
    await storage.write(key, entry!);
    await storage.purgeAll();
    expect(await storage.read(key)).toBeUndefined();
  } finally {
    for (const db of databases) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
