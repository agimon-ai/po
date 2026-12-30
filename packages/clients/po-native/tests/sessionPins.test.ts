import { describe, expect, it, vi } from 'vitest';

vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 0,
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => undefined),
}));
vi.mock('../src/services/accountClient', () => ({
  loadLocalAccount: vi.fn(async () => null),
  selectedIdentityIssuer: vi.fn(async () => 'https://id.po'),
}));

import {
  createNativeSessionPinsController,
  type NativeSessionPinsStorage,
  pinnedIdsForNativeState,
} from '../src/app/sessionPins';

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const storage: NativeSessionPinsStorage = {
    getItemAsync: vi.fn(async (key: string) => data.get(key) ?? null),
    setItemAsync: vi.fn(async (key: string, value: string) => {
      data.set(key, value);
    }),
  };
  return { data, storage };
}

describe('native sessionPins controller', () => {
  it('round-trips pinned sessions through SecureStore and isolates scopes', async () => {
    const { storage } = memoryStorage();
    const controller = createNativeSessionPinsController(storage);

    await controller.hydrate('cloud|https://id.po|u1|net-1');
    expect(pinnedIdsForNativeState(controller.store.state)).toEqual([]);

    expect(await controller.setPinned('cloud|https://id.po|u1|net-1', 's1', true)).toBeUndefined();
    expect(await controller.setPinned('cloud|https://id.po|u1|net-1', 's2', true)).toBeUndefined();
    expect(pinnedIdsForNativeState(controller.store.state)).toEqual(['s2', 's1']);

    await controller.hydrate('local');
    expect(pinnedIdsForNativeState(controller.store.state)).toEqual([]);

    const fresh = createNativeSessionPinsController(storage);
    await fresh.hydrate('cloud|https://id.po|u1|net-1');
    expect(pinnedIdsForNativeState(fresh.store.state)).toEqual(['s2', 's1']);
  });

  it('serializes concurrent writes so no pin update is lost', async () => {
    let releaseFirst!: () => void;
    const firstWriteBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const data = new Map<string, string>();
    let writeCount = 0;
    const storage: NativeSessionPinsStorage = {
      getItemAsync: async (key) => data.get(key) ?? null,
      setItemAsync: async (key, value) => {
        writeCount += 1;
        if (writeCount === 1) await firstWriteBlocked;
        data.set(key, value);
      },
    };

    const controller = createNativeSessionPinsController(storage);
    await controller.hydrate('local');

    const p1 = controller.setPinned('local', 's1', true);
    const p2 = controller.setPinned('local', 's2', true);
    releaseFirst();

    await Promise.all([p1, p2]);
    expect(pinnedIdsForNativeState(controller.store.state)).toEqual(['s2', 's1']);
  });

  it('fences stale hydration results when the scope switches mid-flight', async () => {
    let releaseFirstRead!: (value: string | null) => void;
    const firstRead = new Promise<string | null>((resolve) => {
      releaseFirstRead = resolve;
    });
    let reads = 0;
    const storage: NativeSessionPinsStorage = {
      getItemAsync: async () => {
        reads += 1;
        if (reads === 1) return firstRead;
        return JSON.stringify({ version: 1, scopes: { 'scope-b': ['b1'] } });
      },
      setItemAsync: async () => undefined,
    };

    const controller = createNativeSessionPinsController(storage);
    const h1 = controller.hydrate('scope-a');
    await Promise.resolve();
    const h2 = controller.hydrate('scope-b');

    releaseFirstRead(JSON.stringify({ version: 1, scopes: { 'scope-a': ['a1'] } }));
    await Promise.all([h1, h2]);

    expect(reads).toBe(2);
    expect(controller.store.state.scopeKey).toBe('scope-b');
    expect(pinnedIdsForNativeState(controller.store.state)).toEqual(['b1']);
  });

  it('keeps prior state and reports an error when storage write fails, and prunes deleted pins', async () => {
    const { storage } = memoryStorage();
    const controller = createNativeSessionPinsController(storage);
    await controller.hydrate('local');
    expect(await controller.setPinned('local', 's1', true)).toBeUndefined();

    vi.mocked(storage.setItemAsync).mockRejectedValueOnce(new Error('Keychain locked'));
    const failed = await controller.setPinned('local', 's2', true);
    expect(failed?.error).toBeTruthy();
    expect(pinnedIdsForNativeState(controller.store.state)).toEqual(['s1']);

    await controller.pruneDeleted('local', 's1');
    expect(pinnedIdsForNativeState(controller.store.state)).toEqual([]);
  });
});
