import type { CachedHomeEntry, OutboxItem } from '@agimon-ai/po-web-dashboard/core';
import { Effect, Exit, Result } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import {
  HomeCacheStorageError,
  HostChoicePreferenceError,
  OfflineOutboxStorageError,
} from '../src/dataTypes/clientStorageErrors';
import { makeClientStorageLayer } from '../src/services/clientStorage';
import { HomeCacheStorageTag, type HomeDatabase } from '../src/services/homeCacheStorage';
import { HostChoicePreferenceTag } from '../src/services/hostChoicePreference';
import { OfflineOutboxStorageTag, type OutboxDatabase } from '../src/services/offlineOutboxStorage';

const sampleEntry: CachedHomeEntry = {
  savedAt: 1735689600000,
  query: '[null,null]',
  snapshot: {
    version: 1,
    observedAt: '2026-01-01T00:00:00Z',
    counts: { decision: 0, failure: 0, blocked: 0, paused: 0, completed: 0, running: 0, queued: 0 },
    sources: [],
    total: 0,
    items: [],
  },
};

const sampleOutboxItem: OutboxItem = {
  schemaVersion: 2,
  accountKey: { userId: 'u', orgId: null },
  hostId: 'host-1',
  workspaceId: 'w',
  sessionId: 's',
  destination: 'assistant',
  targetProfileId: null,
  targetProfileVersion: null,
  audienceRevision: 1,
  participationRevision: 1,
  quotes: [],
  attachments: [],
  clientRequestId: 'req-1',
  createdAt: 1735689600000,
  expiresAt: 1735776000000,
  payloadDigest: 'digest',
  deliveryState: 'pending',
  authority: 'host-1',
  intent: 'next_run',
  message: 'hello',
  status: 'queued',
  dispatchedOnce: false,
};

function makeHomeDb(): HomeDatabase {
  const rows = new Map<string, { host: string; value: string }>();
  return {
    execAsync: async () => undefined,
    getFirstAsync: async <T>(_sql: string, key: string) => {
      const row = rows.get(key);
      return (row ? { value: row.value } : null) as T | null;
    },
    runAsync: async (sql: string, ...params: string[]) => {
      if (sql.startsWith('DELETE FROM home_cache WHERE host = ?')) {
        for (const [key, row] of rows) {
          if (row.host === params[0]) rows.delete(key);
        }
      } else if (sql.startsWith('DELETE FROM home_cache')) {
        rows.clear();
      } else {
        rows.set(params[0]!, { host: params[1]!, value: params[2]! });
      }
    },
  };
}

function makeOutboxDb(): OutboxDatabase {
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
    withExclusiveTransactionAsync: async (work) => work({ runAsync }),
  };
}

function makeSecureStorage() {
  let raw: string | null = null;
  return {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1 as const,
    getItemAsync: vi.fn(async () => raw),
    setItemAsync: vi.fn(async (_key: string, value: string) => {
      raw = value;
    }),
    deleteItemAsync: vi.fn(async () => {
      raw = null;
    }),
    peek: () => raw,
  };
}

describe('clientStorage Effect DI composition', () => {
  it('composes home cache, offline outbox, and host choice preference through layers', async () => {
    const homeDb = makeHomeDb();
    const outboxDb = makeOutboxDb();
    const secureStorage = makeSecureStorage();

    const layer = makeClientStorageLayer({
      openHomeDatabase: () => Effect.succeed(homeDb),
      openOutboxDatabase: () => Effect.succeed(outboxDb),
      secureStorage,
    });

    const key = JSON.stringify(['account-a', 'host-1', '[null,null]']);
    const program = Effect.gen(function* () {
      const home = yield* HomeCacheStorageTag;
      const outbox = yield* OfflineOutboxStorageTag;
      const choice = yield* HostChoicePreferenceTag;

      yield* home.write(key, sampleEntry);
      const cached = yield* home.read(key);
      yield* home.purgeHost('other');
      const kept = yield* home.read(key);
      yield* home.purgeHost('host-1');
      const purged = yield* home.read(key);

      expect(yield* outbox.load()).toEqual([]);
      yield* outbox.save([sampleOutboxItem]);
      const loaded = yield* outbox.load();
      yield* outbox.purge();
      const cleared = yield* outbox.load();

      yield* choice.select('host-1', 'ns-1');
      const restored = yield* choice.restore((id) => (id === 'host-1' ? 'ns-1' : undefined));
      const dropped = yield* choice.restore(() => 'other');

      return { cached, kept, purged, loaded, cleared, restored, dropped };
    }).pipe(Effect.provide(layer));

    const result = await Effect.runPromise(program);
    expect(result.cached).toEqual(sampleEntry);
    expect(result.kept).toEqual(sampleEntry);
    expect(result.purged).toBeUndefined();
    expect(result.loaded).toHaveLength(1);
    expect(result.cleared).toEqual([]);
    expect(result.restored).toBe('host-1');
    expect(result.dropped).toBeUndefined();
    expect(secureStorage.peek()).toBeNull();
  });

  it('retries failed lazy database opens and surfaces typed errors', async () => {
    let attempts = 0;
    const homeDb = makeHomeDb();
    const secureStorage = makeSecureStorage();
    secureStorage.setItemAsync.mockRejectedValueOnce(new Error('keychain locked'));

    const layer = makeClientStorageLayer({
      openHomeDatabase: () => {
        attempts += 1;
        return attempts === 1
          ? Effect.fail(new HomeCacheStorageError({ operation: 'open', cause: new Error('busy') }))
          : Effect.succeed(homeDb);
      },
      openOutboxDatabase: () =>
        Effect.fail(new OfflineOutboxStorageError({ operation: 'open', cause: new Error('locked') })),
      secureStorage,
    });

    const program = Effect.gen(function* () {
      const home = yield* HomeCacheStorageTag;
      const outbox = yield* OfflineOutboxStorageTag;
      const choice = yield* HostChoicePreferenceTag;

      const firstHome = yield* Effect.exit(home.read('k'));
      const secondHome = yield* Effect.exit(home.read('k'));
      const outboxExit = yield* Effect.exit(outbox.load());
      const choiceResult = yield* Effect.result(choice.select('h', 'ns'));

      return { firstHome, secondHome, outboxExit, choiceResult };
    }).pipe(Effect.provide(layer));

    const { firstHome, secondHome, outboxExit, choiceResult } = await Effect.runPromise(program);
    expect(Exit.isFailure(firstHome)).toBe(true);
    expect(Exit.isSuccess(secondHome)).toBe(true);
    expect(attempts).toBe(2);
    expect(Exit.isFailure(outboxExit)).toBe(true);
    expect(Result.isFailure(choiceResult)).toBe(true);
    if (Result.isFailure(choiceResult)) {
      expect(choiceResult.failure).toBeInstanceOf(HostChoicePreferenceError);
    }
  });
});
