import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SESSION_PINS_LIMIT, SESSION_PINS_STORAGE_KEY } from '../../src/web/lib/sessionRailModel';
import {
  clearSessionPinError,
  pinnedIdsForScope,
  pinScopeKeyForAccount,
  pruneDeletedSessionPin,
  reloadSessionPinsFromStorage,
  sessionPinsStore,
  setSessionPin,
} from '../../src/web/stores/sessionPinsStore';

function createMemoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear() {
      values.clear();
    },
    getItem(key: string) {
      return values.get(key) ?? null;
    },
    key(index: number) {
      return [...values.keys()][index] ?? null;
    },
    removeItem(key: string) {
      values.delete(key);
    },
    setItem(key: string, value: string) {
      values.set(key, value);
    },
  };
}

describe('sessionPinsStore', () => {
  let storage: Storage;

  beforeEach(() => {
    storage = createMemoryStorage();
    vi.stubGlobal('window', { localStorage: storage });
    reloadSessionPinsFromStorage();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    reloadSessionPinsFromStorage();
  });

  it('derives scope keys from account state and blocks writes until account check settles', () => {
    expect(pinScopeKeyForAccount({ checked: false, draftOwnerKey: null })).toBeNull();
    expect(pinScopeKeyForAccount({ checked: true, draftOwnerKey: null })).toBe('local');
    expect(pinScopeKeyForAccount({ checked: true, draftOwnerKey: 'acct:alice' })).toBe('acct:alice');

    const result = setSessionPin(null, 's1', true);
    expect(result?.error).toBeTruthy();
    expect(sessionPinsStore.state.error).toBe(result?.error);
    expect(pinnedIdsForScope(sessionPinsStore.state, null)).toEqual([]);

    clearSessionPinError();
    expect(sessionPinsStore.state.error).toBeUndefined();
  });

  it('persists newest-pin-first across reloads and isolates accounts', () => {
    expect(setSessionPin('acct:alice', 's1', true)).toBeUndefined();
    expect(setSessionPin('acct:alice', 's2', true)).toBeUndefined();
    expect(setSessionPin('acct:alice', 's1', true)).toBeUndefined();
    expect(setSessionPin('acct:bob', 's9', true)).toBeUndefined();

    expect(pinnedIdsForScope(sessionPinsStore.state, 'acct:alice')).toEqual(['s1', 's2']);
    expect(pinnedIdsForScope(sessionPinsStore.state, 'acct:bob')).toEqual(['s9']);

    reloadSessionPinsFromStorage();
    expect(pinnedIdsForScope(sessionPinsStore.state, 'acct:alice')).toEqual(['s1', 's2']);
    expect(pinnedIdsForScope(sessionPinsStore.state, 'acct:bob')).toEqual(['s9']);
    expect(pinnedIdsForScope(sessionPinsStore.state, 'local')).toEqual([]);

    expect(setSessionPin('acct:alice', 's1', false)).toBeUndefined();
    reloadSessionPinsFromStorage();
    expect(pinnedIdsForScope(sessionPinsStore.state, 'acct:alice')).toEqual(['s2']);
  });

  it('safely ignores corrupt or unknown-version payloads', () => {
    storage.setItem(SESSION_PINS_STORAGE_KEY, '{not-json');
    reloadSessionPinsFromStorage();
    expect(sessionPinsStore.state.scopes).toEqual({});

    storage.setItem(SESSION_PINS_STORAGE_KEY, JSON.stringify({ version: 99, scopes: { local: ['s1'] } }));
    reloadSessionPinsFromStorage();
    expect(sessionPinsStore.state.scopes).toEqual({});

    storage.setItem(
      SESSION_PINS_STORAGE_KEY,
      JSON.stringify({ version: 1, scopes: { local: ['s1', '', 42, 's1', 's2'] } }),
    );
    reloadSessionPinsFromStorage();
    expect(pinnedIdsForScope(sessionPinsStore.state, 'local')).toEqual(['s1', 's2']);
  });

  it('enforces the 50-item bound per scope', () => {
    for (let i = 0; i < SESSION_PINS_LIMIT + 5; i++) {
      expect(setSessionPin('local', `s-${i}`, true)).toBeUndefined();
    }
    const pins = pinnedIdsForScope(sessionPinsStore.state, 'local');
    expect(pins).toHaveLength(SESSION_PINS_LIMIT);
    expect(pins[0]).toBe(`s-${SESSION_PINS_LIMIT + 4}`);
    expect(pins.at(-1)).toBe('s-5');
  });

  it('keeps prior state and reports an error when storage write fails', () => {
    expect(setSessionPin('local', 's1', true)).toBeUndefined();
    vi.spyOn(storage, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });

    const result = setSessionPin('local', 's2', true);
    expect(result?.error).toBeTruthy();
    expect(pinnedIdsForScope(sessionPinsStore.state, 'local')).toEqual(['s1']);
    expect(sessionPinsStore.state.error).toBe(result?.error);
  });

  it('prunes explicitly deleted session IDs without touching storage when not pinned', () => {
    expect(setSessionPin('local', 's1', true)).toBeUndefined();
    const setItemSpy = vi.spyOn(storage, 'setItem');

    pruneDeletedSessionPin('local', 'not-pinned');
    expect(setItemSpy).not.toHaveBeenCalled();

    pruneDeletedSessionPin('local', 's1');
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    expect(pinnedIdsForScope(sessionPinsStore.state, 'local')).toEqual([]);
  });
});
