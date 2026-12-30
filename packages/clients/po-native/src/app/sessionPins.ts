import { t } from '@agimon-ai/po-core/native';
import {
  LOCAL_PIN_SCOPE,
  parseSessionPinsPayload,
  serializeSessionPinsPayload,
  SESSION_PINS_STORAGE_KEY,
  updatePinnedScopes,
} from '@agimon-ai/po-web-dashboard/core';
import { Store } from '@tanstack/store';
import * as SecureStore from 'expo-secure-store';

import { loadLocalAccount, selectedIdentityIssuer } from '../services/accountClient';
import { type CloudHostRecord, isCloudHost } from '../services/cloudHosts';
import { nativeLogger } from '../services/nativeLogger';

export interface NativeSessionPinsStorage {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
}

export interface NativeSessionPinsState {
  readonly scopeKey: string | null;
  readonly hydrated: boolean;
  readonly scopes: Readonly<Record<string, readonly string[]>>;
  readonly error?: string;
}

const EMPTY_PINS: readonly string[] = [];

/** Derives a personal scope key from the active cloud org or self-hosted phone account without network I/O. */
export async function resolveNativePinScope(hosts: readonly { host: object }[]): Promise<string> {
  const cloud = hosts.find((entry) => isCloudHost(entry.host))?.host as CloudHostRecord | undefined;
  if (cloud) return `cloud|${cloud.person.issuer}|${cloud.person.subject}|${cloud.networkId}`;
  try {
    const issuer = await selectedIdentityIssuer();
    const local = await loadLocalAccount(issuer);
    if (local) return `account|${local.issuer}|${local.subject}`;
  } catch (error) {
    nativeLogger.warn('Could not resolve native account scope for session pins:', error);
  }
  return LOCAL_PIN_SCOPE;
}

/** Ordered pinned session IDs (newest pin first) for the currently hydrated native scope. */
export function pinnedIdsForNativeState(state: NativeSessionPinsState): readonly string[] {
  if (!state.hydrated || state.scopeKey === null) return EMPTY_PINS;
  return Object.hasOwn(state.scopes, state.scopeKey) ? (state.scopes[state.scopeKey] ?? EMPTY_PINS) : EMPTY_PINS;
}

export function createNativeSessionPinsController(storage: NativeSessionPinsStorage = SecureStore) {
  const store = new Store<NativeSessionPinsState>({
    scopeKey: null,
    hydrated: false,
    scopes: {},
  });

  let generation = 0;
  let queue: Promise<void> = Promise.resolve();

  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work, work);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  async function readPersistedScopes(): Promise<Record<string, readonly string[]>> {
    try {
      return parseSessionPinsPayload(await storage.getItemAsync(SESSION_PINS_STORAGE_KEY));
    } catch (error) {
      nativeLogger.warn('Could not read persisted native session pins:', error);
      return {};
    }
  }

  function hydrate(scopeKey: string, options?: { force?: boolean }): Promise<void> {
    if (!options?.force && store.state.scopeKey === scopeKey && store.state.hydrated) {
      return Promise.resolve();
    }
    const token = ++generation;
    store.setState((state) => ({
      scopeKey,
      hydrated: false,
      scopes: state.scopes,
    }));
    return enqueue(async () => {
      if (token !== generation) return;
      const scopes = await readPersistedScopes();
      if (token !== generation) return;
      store.setState(() => ({
        scopeKey,
        hydrated: true,
        scopes,
      }));
    });
  }

  function setPinned(
    scopeKey: string | null,
    sessionId: string,
    pinned: boolean,
  ): Promise<{ error: string } | undefined> {
    if (scopeKey === null) {
      const error = t('native.sessionPins.loading', 'Pinned sessions are still loading. Try again in a moment.');
      store.setState((state) => ({ ...state, error }));
      return Promise.resolve({ error });
    }
    const id = sessionId.trim();
    if (!id) return Promise.resolve(undefined);
    return enqueue(async () => {
      if (store.state.scopeKey !== scopeKey) {
        return {
          error: t('native.sessionPins.accountChanged', 'Account changed before pinned sessions could be saved.'),
        };
      }
      const previousScopes = store.state.hydrated ? store.state.scopes : await readPersistedScopes();
      if (store.state.scopeKey !== scopeKey) {
        return {
          error: t('native.sessionPins.accountChanged', 'Account changed before pinned sessions could be saved.'),
        };
      }
      const nextScopes = updatePinnedScopes(previousScopes, scopeKey, id, pinned);
      try {
        await storage.setItemAsync(SESSION_PINS_STORAGE_KEY, serializeSessionPinsPayload(nextScopes));
      } catch {
        const error = t('native.sessionPins.saveFailed', 'Could not save pinned sessions on this device.');
        if (store.state.scopeKey === scopeKey) {
          store.setState((state) => ({
            ...state,
            scopes: previousScopes,
            error,
          }));
        }
        return { error };
      }
      if (store.state.scopeKey === scopeKey) {
        store.setState(() => ({
          scopeKey,
          hydrated: true,
          scopes: nextScopes,
        }));
      }
      return undefined;
    });
  }

  function pruneDeleted(scopeKey: string | null, sessionId: string): Promise<void> {
    if (scopeKey === null) return Promise.resolve();
    return enqueue(async () => {
      if (store.state.scopeKey !== scopeKey) return;
      const current = Object.hasOwn(store.state.scopes, scopeKey)
        ? (store.state.scopes[scopeKey] ?? EMPTY_PINS)
        : EMPTY_PINS;
      if (!current.includes(sessionId)) return;
      const nextScopes = updatePinnedScopes(store.state.scopes, scopeKey, sessionId, false);
      try {
        await storage.setItemAsync(SESSION_PINS_STORAGE_KEY, serializeSessionPinsPayload(nextScopes));
      } catch (error) {
        nativeLogger.warn('Could not prune deleted native session pin:', error);
        return;
      }
      if (store.state.scopeKey === scopeKey) {
        store.setState((state) => ({
          ...state,
          scopes: nextScopes,
        }));
      }
    });
  }

  return {
    store,
    hydrate,
    setPinned,
    pruneDeleted,
  };
}

const defaultPins = createNativeSessionPinsController();

export const nativeSessionPinsStore = defaultPins.store;
export const hydrateNativeSessionPins = defaultPins.hydrate;
export const setNativeSessionPin = defaultPins.setPinned;
export const pruneDeletedNativeSessionPin = defaultPins.pruneDeleted;
