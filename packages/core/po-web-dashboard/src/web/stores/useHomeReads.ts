import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import {
  HOME_PAGE_LIMIT,
  parseHomeSnapshot,
  type HomeQuery,
  type HomeSnapshot,
} from '@agimon-ai/po-core/sessionProtocol';
import { hostRevisionTopic, subscribeHubRevision } from '@agimon-ai/po-core/web';
import { useStore } from '@tanstack/react-store';
import { useEffect, useMemo, useState } from 'react';

import {
  homeQueryKey,
  hydrateHomeFromCache,
  readHomePage,
  saveHomePage,
  verifiedHomeCounts,
  type HomeCacheStorage,
  normalizeHostSlots,
  transitionHomeError,
  transitionHomeLoading,
  transitionHomeSuccess,
  type HomeReadStatus,
} from '../lib/homeReadState';
import { browserHomeCache } from '../lib/indexedDbHomeCache';
import { subscribeHubConnection } from '../lib/protocolHubSocket';
import { onHostConnected, readHostHome } from '../lib/transport';
import { accountStore, type AccountState } from './accountStore';
import { offlineOutboxStore } from './offlineOutboxStore';
import { sessionsStore } from './sessionsStore';

export interface HomeRead {
  query?: string;
  updatedAt?: number;
  cacheReadyMs?: number;
  counts?: ReturnType<typeof verifiedHomeCounts>;
  status?: HomeReadStatus;
  stale?: boolean;
  snapshot?: HomeSnapshot;
  loading: boolean;
  error?: string;
  loadMore?: () => void;
}

const NOT_CONNECTED = 'The hub protocol is not connected.';

function toSnapshotState(previous: HomeRead | undefined) {
  if (previous === undefined) return undefined;
  return {
    status: previous.status ?? ('initial' as const),
    query: previous.query,
    updatedAt: previous.updatedAt,
    cacheReadyMs: previous.cacheReadyMs,
    loading: previous.loading,
    snapshot: previous.snapshot,
    error: previous.error,
    stale: previous.stale,
  };
}

function homeOwner(account: AccountState) {
  const email = account.account?.email || account.status.email;
  if (!account.checked || !account.status.signedIn || !email?.trim()) return undefined;
  return sha256(JSON.stringify([account.account?.issuer, account.account?.org, account.account?.team, email]));
}

/**
 * Each visible host's Home summary by host id ('' for the page's own host): read on mount, when the host
 * raises its `home` revision, and after a reconnect. Host order is normalized so reordering never refetches.
 */
export function useHomeReads(
  hostIds: readonly (string | undefined)[],
  {
    authorityKey: explicitOwner,
    source,
    workspaceId,
    storage,
  }: HomeQuery & { authorityKey?: string; storage?: HomeCacheStorage } = {},
): Readonly<Record<string, HomeRead>> {
  const signedInOwner = useStore(accountStore, homeOwner);
  const epochs = useStore(sessionsStore, (s) => s.hostAuthOwnerEpochs);
  const outbox = useStore(offlineOutboxStore);
  const authorityKey = explicitOwner ?? signedInOwner;
  const key = JSON.stringify(normalizeHostSlots(hostIds).map((slot) => [slot, epochs?.[slot || 'default'] ?? 0]));
  const [reads, setReads] = useState<Readonly<Record<string, HomeRead>>>({});
  useEffect(() => {
    const stops: (() => void)[] = [];
    const cache = authorityKey ? (storage ?? browserHomeCache()) : undefined;
    if (cache && explicitOwner === undefined) {
      const accountSubscription = accountStore.subscribe(() => {
        if (homeOwner(accountStore.state) !== authorityKey) void cache.purgeAll().catch(() => undefined);
      });
      stops.push(() => accountSubscription.unsubscribe());
    }
    for (const [slot, epoch] of JSON.parse(key) as [string, number][]) {
      const hostId = slot === '' ? undefined : slot;
      const query = homeQueryKey(
        { source, workspaceId },
        { authorityKey: JSON.stringify([authorityKey, epoch]), hostId: slot },
      );
      let disposed = false;
      const current = () =>
        !disposed &&
        (explicitOwner !== undefined || homeOwner(accountStore.state) === authorityKey) &&
        (sessionsStore.state.hostAuthOwnerEpochs?.[slot || 'default'] ?? 0) === epoch;
      let active: { controller: AbortController; trailing: boolean; append: boolean } | undefined;
      let latestSnapshot: HomeSnapshot | undefined;
      const set = (update: (previous: HomeRead | undefined) => HomeRead) =>
        setReads((previous) => ({ ...previous, [slot]: update(previous[slot]) }));

      const run = (offset?: number): void => {
        if (disposed) return;
        const append = offset !== undefined;
        if (active !== undefined) {
          if (!append && !active.append) {
            active.trailing = true;
            return;
          }
          if (append && active.append) return;
          active.controller.abort();
        }
        const controller = new AbortController();
        const flight = { controller, trailing: false, append };
        active = flight;
        set((previous) => ({ ...transitionHomeLoading(toSnapshotState(previous), query), loadMore }));
        const request = {
          limit: HOME_PAGE_LIMIT,
          ...(offset === undefined ? {} : { offset }),
          ...(source === undefined ? {} : { source }),
          ...(workspaceId === undefined ? {} : { workspaceId }),
        };
        readHostHome(hostId, request, controller.signal)
          .then(
            (value) => {
              if (!current() || controller.signal.aborted) return;
              const snapshot = parseHomeSnapshot(value);
              if (!snapshot) {
                set((previous) => ({
                  ...transitionHomeError(toSnapshotState(previous), 'its summary was unreadable'),
                  loadMore,
                }));
                return;
              }
              if (cache && !append) void saveHomePage(cache, query, snapshot);
              set((previous) => {
                const next = transitionHomeSuccess(toSnapshotState(previous), snapshot, { append, query });
                latestSnapshot = next.snapshot;
                return { ...next, loadMore };
              });
            },
            (error: unknown) => {
              if (!current() || controller.signal.aborted) return;
              const message = error instanceof Error ? error.message : String(error);
              set((previous) => ({
                ...transitionHomeError(toSnapshotState(previous), message === NOT_CONNECTED ? undefined : message),
                loadMore,
              }));
            },
          )
          .finally(() => {
            if (active !== flight) return;
            const trailing = flight.trailing;
            active = undefined;
            if (trailing && !disposed) run();
          });
      };

      const loadMore = (): void => {
        const nextOffset = latestSnapshot?.nextOffset;
        if (nextOffset !== undefined && active === undefined) run(nextOffset);
      };

      const read = (): void => run();
      const started = performance.now();
      read();
      if (cache)
        void readHomePage(cache, query).then((entry) => {
          if (!current() || !entry || latestSnapshot) return;
          set((previous) => {
            if (!previous || previous.query !== query || previous.snapshot) return previous ?? { loading: false };
            const hydrated = hydrateHomeFromCache(toSnapshotState(previous), entry);
            if (!hydrated) return previous;
            latestSnapshot = hydrated.snapshot;
            return { ...previous, ...hydrated, cacheReadyMs: performance.now() - started, loadMore };
          });
        });
      stops.push(
        subscribeHubRevision(hostRevisionTopic('home', hostId), read),
        onHostConnected(hostId, read),
        subscribeHubConnection((connectedHostId, connected) => {
          if (connected && connectedHostId === hostId) read();
        }),
        () => {
          disposed = true;
          active?.controller.abort();
          active = undefined;
        },
      );
    }
    return () => {
      for (const stop of stops) stop();
    };
  }, [key, authorityKey, source, workspaceId, storage, explicitOwner]);
  return useMemo(() => {
    const visible: Record<string, HomeRead> = {};
    for (const [slot, epoch] of JSON.parse(key) as [string, number][]) {
      const query = homeQueryKey(
        { source, workspaceId },
        { authorityKey: JSON.stringify([authorityKey, epoch]), hostId: slot },
      );
      const read = reads[slot];
      if (read?.query !== query) continue;
      visible[slot] = read.snapshot
        ? {
            ...read,
            counts: verifiedHomeCounts(
              read.snapshot,
              slot || 'local',
              workspaceId,
              outbox,
              (item) => item.hostAuthOwnerEpoch === epoch,
            ),
          }
        : read;
    }
    return visible;
  }, [reads, key, authorityKey, source, workspaceId, outbox]);
}
