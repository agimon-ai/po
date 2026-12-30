import { describe, expect, it } from 'vitest';

import {
  configureOfflineOutboxStorage,
  enqueueOfflinePrompt,
  offlineOutboxStore,
  setOutboxAccount,
  setOutboxRoom,
} from '../../../../core/po-web-dashboard/src/web/stores/offlineOutboxStore';
import { createSqliteOutboxStorage } from '../../src/services/offlineOutboxStorage';

function fakeDatabase() {
  const rows = new Map<string, string>();
  const runAsync = async (sql: string, ...params: unknown[]) => {
    if (sql.startsWith('DELETE')) rows.clear();
    else rows.set(String(params[0]), String(params[1]));
  };
  return {
    execAsync: async () => undefined,
    getFirstAsync: async <T>(_sql: string, key: unknown) =>
      (rows.has(String(key)) ? { value: rows.get(String(key))! } : null) as T | null,
    runAsync,
    withExclusiveTransactionAsync: async (work: (tx: { runAsync: typeof runAsync }) => Promise<void>) =>
      work({ runAsync }),
  };
}

describe('native SQLite offline outbox storage (plan 7.2)', () => {
  it('persists, restores across adapters and purges', async () => {
    const db = fakeDatabase();
    const first = createSqliteOutboxStorage(async () => db);
    expect(await first.load()).toEqual([]);
    await configureOfflineOutboxStorage(first);
    const authority = 'host-1';
    const sessionId = 'room';
    setOutboxAccount(authority, { userId: 'person', orgId: null });
    setOutboxRoom(authority, sessionId, 'space', 1, 2);
    const result = await enqueueOfflinePrompt({ authority, sessionId, message: 'hello' });
    expect(result.ok).toBe(true);
    const relaunched = createSqliteOutboxStorage(async () => db);
    await configureOfflineOutboxStorage(relaunched);
    expect(offlineOutboxStore.state).toMatchObject([
      { schemaVersion: 2, message: 'hello', workspaceId: 'space', audienceRevision: 1, participationRevision: 2 },
    ]);
    setOutboxAccount(authority, { userId: 'other', orgId: null });
    expect(offlineOutboxStore.state).toEqual([]);
    await configureOfflineOutboxStorage(relaunched);
    expect(await relaunched.load()).toEqual([]);
    await db.runAsync('INSERT', 'items', JSON.stringify([{ authority, message: 'legacy private text' }]));
    await configureOfflineOutboxStorage(relaunched);
    expect(offlineOutboxStore.state).toEqual([]);
    expect(await relaunched.load()).toEqual([]);
    await configureOfflineOutboxStorage(undefined);
    await relaunched.purge();
    expect(await relaunched.load()).toEqual([]);
  });
});
