import { parseHomeSnapshot, t, type HomeRequest, type HomeSnapshot } from '@agimon-ai/po-core/native';
import {
  homeQueryKey,
  readHomePage,
  saveHomePage,
  verifiedHomeCounts,
  offlineOutboxStore,
  type HomeCacheStorage,
  type HomeScope,
  hydrateHomeFromCache,
  mergeHomeSnapshotPage,
  traceStore,
  type CachedHomeEntry,
  type HomeReadStatus,
} from '@agimon-ai/po-web-dashboard/core';
import { Store } from '@tanstack/store';
import { Effect } from 'effect';

import { clientHomeCache } from './clientStorage';

export interface HomeReadState {
  supported: boolean | null;
  status?: HomeReadStatus;
  loading: boolean;
  stale?: boolean;
  updatedAt?: number;
  revision?: number;
  cacheReadyMs?: number;
  paused?: true;
  snapshot?: HomeSnapshot;
  error?: string;
  query?: string;
}

/** One reader belongs to one trusted connection, never to the focused agent. */
export function createHomeReader(
  read: (request: HomeRequest, signal: AbortSignal) => Promise<unknown>,
  scope?: HomeScope & {
    storage?: HomeCacheStorage;
    verified?: Promise<boolean>;
    current?: () => boolean;
    ownerEpoch?: number;
  },
) {
  const store = traceStore('home', new Store<HomeReadState>({ supported: null, loading: false }));
  const cache = scope?.authorityKey && scope.hostId ? (scope.storage ?? clientHomeCache) : undefined;
  let filter: HomeRequest = {};
  let epoch = 0;
  let closed = false;
  let active: { key: string; controller: AbortController; promise: Promise<void>; trailing: boolean } | undefined;
  const waiters: (() => void)[] = [];
  const settleWaiters = () => {
    while (waiters.length > 0) waiters.pop()!();
  };

  const clear = (supported: boolean | null = store.state.supported) => {
    filter = {};
    epoch += 1;
    active?.controller.abort();
    active = undefined;
    settleWaiters();
    store.setState(() => ({ supported, loading: false }));
  };

  let verified = scope?.verified === undefined;
  const verification = scope?.verified?.then(
    (value) => {
      verified = value;
      return value;
    },
    () => false,
  );
  const current = () => !closed && (scope?.current?.() ?? true);
  function hydrate(cached: CachedHomeEntry, started?: number) {
    if (!verified || !current() || store.state.supported === false) return;
    store.setState((state) => {
      const hydrated = hydrateHomeFromCache(
        { ...state, status: state.status ?? 'initial', query: homeQueryKey(filter, scope) },
        cached,
      );
      if (!hydrated) return state;
      return {
        ...state,
        ...hydrated,
        query: homeQueryKey(filter),
        cacheReadyMs: started === undefined ? undefined : performance.now() - started,
      };
    });
  }
  async function restore(request: HomeRequest, mine: number) {
    const started = performance.now();
    if (!cache || (verification && !(await verification)) || !current() || mine !== epoch) return;
    const entry = await readHomePage(cache, homeQueryKey(request, scope));
    if (entry && current() && mine === epoch && !store.state.snapshot) hydrate(entry, started);
  }
  async function persist(request: HomeRequest, mine: number, snapshot: HomeSnapshot) {
    if (!cache || (verification && !(await verification)) || !current() || mine !== epoch) return;
    await saveHomePage(cache, homeQueryKey(request, scope), snapshot);
  }
  if (cache) void restore({}, epoch);
  return {
    store,
    hydrate,
    counts() {
      const snapshot = store.state.snapshot;
      if (!snapshot) return undefined;
      return verifiedHomeCounts(
        snapshot,
        scope?.hostId ?? '',
        filter.workspaceId,
        verified && current() && scope ? offlineOutboxStore.state : [],
        (item) => item.hostAuthOwnerEpoch === (scope?.ownerEpoch ?? 0),
      );
    },
    setSupported(supported: boolean | null) {
      if (closed) return;
      if (cache && supported === true && store.state.supported === null) {
        store.setState((state) => ({ ...state, supported }));
      } else clear(supported);
    },
    clear() {
      if (!closed) clear();
    },
    pause() {
      if (closed) return;
      epoch += 1;
      active?.controller.abort();
      active = undefined;
      store.setState((state) => (state.paused && !state.loading ? state : { ...state, loading: false, paused: true }));
    },
    resume() {
      if (closed) return;
      store.setState((state) => {
        if (!state.paused) return state;
        const { paused: _paused, ...rest } = state;
        return rest;
      });
      settleWaiters();
    },
    cancel() {
      epoch += 1;
      active?.controller.abort();
      active = undefined;
      settleWaiters();
      store.setState((state) => ({ ...state, loading: false }));
    },
    refresh: function refresh(request: HomeRequest = {}, append = false): Promise<void> {
      if (closed || store.state.supported !== true) return Promise.resolve();
      if (store.state.paused)
        return Effect.runPromise(
          Effect.callback<void>((resume) => {
            const resolve = () => resume(Effect.void);
            waiters.push(resolve);
            return Effect.sync(() => {
              const index = waiters.indexOf(resolve);
              if (index !== -1) waiters.splice(index, 1);
            });
          }),
        );
      const key = JSON.stringify([request, append]);
      if (active?.key === key) {
        if (!append) active.trailing = true;
        return active.promise;
      }
      active?.controller.abort();
      const mine = ++epoch;
      const controller = new AbortController();
      filter = { source: request.source, workspaceId: request.workspaceId };
      const query = homeQueryKey(filter);
      store.setState((state) => ({
        ...state,
        query,
        loading: true,
        error: undefined,
        cacheReadyMs: state.query === query ? state.cacheReadyMs : undefined,
        snapshot: state.query === query ? state.snapshot : undefined,
        revision: state.query === query ? state.revision : undefined,
      }));
      if (cache && !append && !request.offset && !store.state.snapshot) void restore(filter, mine);
      const promise = Promise.resolve().then(async () => {
        try {
          if (closed || mine !== epoch || controller.signal.aborted) return;
          const snapshot = parseHomeSnapshot(await read(request, controller.signal));
          if (closed || mine !== epoch || controller.signal.aborted) return;
          if (snapshot === null)
            throw new Error(t('native.homeState.invalidSummary', 'Po returned an invalid Home summary.'));
          if (cache && !append && !request.offset) void persist(filter, mine, snapshot);
          store.setState((state) => {
            const merged = mergeHomeSnapshotPage(state.snapshot, snapshot, append);
            return {
              supported: true,
              status: merged.nextOffset === undefined ? 'full' : 'success',
              query,
              loading: false,
              stale: false,
              updatedAt: Date.now(),
              snapshot: merged,
            };
          });
        } catch (error) {
          if (closed || mine !== epoch || controller.signal.aborted) return;
          store.setState((state) => ({
            ...state,
            status: 'error',
            loading: false,
            ...(state.snapshot !== undefined ? { stale: true } : {}),
            error:
              error instanceof Error
                ? error.message
                : t('native.homeState.unavailable', 'Home summaries are unavailable.'),
          }));
        } finally {
          if (mine === epoch) {
            const trailing = active?.trailing;
            active = undefined;
            if (trailing) await refresh(request);
          }
        }
      });
      active = { key, controller, promise, trailing: false };
      return promise;
    },
    close() {
      closed = true;
      clear(null);
    },
  };
}

export type HomeReader = ReturnType<typeof createHomeReader>;
