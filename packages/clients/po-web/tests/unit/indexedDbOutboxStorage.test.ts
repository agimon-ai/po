import { describe, expect, it } from 'vitest';

import { createIndexedDbOutboxStorage, purgeIndexedDbOutbox } from '../../src/web/lib/indexedDbOutboxStorage';

/** The slice of IndexedDB the adapter uses, backed by a Map, with async request callbacks as browsers fire them. */
function fakeIndexedDb() {
  const databases = new Map<string, Map<string, unknown>>();
  const fire = <T>(result: () => T) => {
    const request: {
      result?: T;
      error: null;
      onsuccess?: () => void;
      onerror?: () => void;
      onupgradeneeded?: () => void;
    } = {
      error: null,
    };
    queueMicrotask(() => {
      request.result = result();
      request.onsuccess?.();
    });
    return request;
  };
  const factory = {
    open(name: string) {
      const fresh = !databases.has(name);
      if (fresh) databases.set(name, new Map());
      const store = databases.get(name)!;
      const db = {
        objectStoreNames: { contains: () => !fresh },
        createObjectStore: () => undefined,
        transaction: () => {
          const tx: {
            oncomplete?: () => void;
            onerror?: () => void;
            onabort?: () => void;
            error: null;
            objectStore: () => unknown;
          } = {
            error: null,
            objectStore: () => ({
              get: (key: string) => fire(() => store.get(key)),
              put: (value: unknown, key: string) => {
                store.set(key, structuredClone(value));
                queueMicrotask(() => tx.oncomplete?.());
              },
            }),
          };
          return tx;
        },
      };
      const request = fire(() => db);
      queueMicrotask(() => {
        if (fresh) request.onupgradeneeded?.();
      });
      return request;
    },
    deleteDatabase(name: string) {
      return fire(() => {
        databases.delete(name);
        return undefined;
      });
    },
  };
  return factory as unknown as IDBFactory;
}

const item = (clientRequestId: string) => ({
  schemaVersion: 2 as const,
  accountKey: { userId: 'person', orgId: null },
  hostId: 'host',
  workspaceId: 'ws',
  destination: 'assistant' as const,
  targetProfileId: null,
  targetProfileVersion: null,
  audienceRevision: 0,
  participationRevision: 0,
  quotes: [],
  attachments: [],
  payloadDigest: '0'.repeat(64),
  deliveryState: 'pending' as const,
  clientRequestId,
  authority: 'host',
  sessionId: 's1',
  intent: 'next_run' as const,
  message: 'hello',
  createdAt: 1,
  expiresAt: 2,
  status: 'queued' as const,
  dispatchedOnce: false,
});

describe('IndexedDB offline outbox storage (plan 7.1)', () => {
  it('returns undefined without IndexedDB so the outbox stays in memory', () => {
    expect(createIndexedDbOutboxStorage(undefined)).toBeUndefined();
  });

  it('persists the whole list and restores it from a new adapter, then purges it', async () => {
    const factory = fakeIndexedDb();
    const first = createIndexedDbOutboxStorage(factory)!;
    expect(await first.load()).toEqual([]);
    await first.save([item('a'), item('b')]);
    const reloaded = createIndexedDbOutboxStorage(factory)!;
    expect((await reloaded.load()).map((entry) => entry.clientRequestId)).toEqual(['a', 'b']);
    await purgeIndexedDbOutbox(factory);
    expect(await createIndexedDbOutboxStorage(factory)!.load()).toEqual([]);
  });
});
