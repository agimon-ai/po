import { hostRevisionTopic, subscribeHubRevision, useT, type HomeRequest } from '@agimon-ai/po-core/native';
import {
  pluginHomeContributions,
  qualifyHostId,
  sessionsStore,
  splitHostId,
  subscribeWebPluginRegistry,
  useRailEntries,
  webPluginRegistryForHost,
  type HomeHostRead,
  type HomeSessionInput,
  type InstalledHomeContribution,
} from '@agimon-ai/po-web-dashboard/core';
import { useFocusEffect } from '@react-navigation/native';
import { useStore } from '@tanstack/react-store';
import { Store } from '@tanstack/store';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';

import { homeOverview, mergeHomeOverviews } from '../screens/homeModel';
import { recordNativeLog } from '../services/logExport';
import type { HomeReadState } from './homeState';
import type { LiveRuntime } from './liveRuntime';
import { useRailWorkspaces } from './railWorkspaces';
import { useSessionAvatars } from './sessionAvatars';

const disconnected = new Store<HomeReadState>({ supported: null, loading: false });

/** One computer's read, as the cockpit's Home model takes it. The reader already qualifies ids. */
function hostRead(
  state: HomeReadState,
  label: string,
  contributions: readonly InstalledHomeContribution[],
  hostId?: string,
): HomeHostRead {
  return {
    ...(hostId === undefined ? {} : { hostId }),
    label,
    loading: state.loading,
    ...(state.snapshot === undefined ? {} : { snapshot: state.snapshot }),
    ...(state.error === undefined ? {} : { error: state.error }),
    contributions,
  };
}

/** Home reads compact summaries only while its route is visible and the app is active. */
export function useHome(
  runtime?: LiveRuntime,
  filter: Pick<HomeRequest, 'workspaceId' | 'source'> = {},
  hostId?: string,
  attention = false,
) {
  const t = useT();
  const revisionTopic = hostRevisionTopic('home', hostId);
  const reader = attention ? (runtime?.attentionHome ?? runtime?.home) : runtime?.home;
  const current = useStore(reader?.store ?? disconnected, (value) => value);
  const matches = current.query === JSON.stringify([filter.source, filter.workspaceId]);
  const state = matches ? current : { ...current, snapshot: undefined, error: undefined };
  // Renders on what Home shows; the recency sort then reads `updatedAt` fresh from the store.
  useRailEntries();
  const byId = sessionsStore.state.byId;
  const workspaces = useRailWorkspaces();
  const [registryVersion, registryChanged] = useState(0);
  useEffect(() => subscribeWebPluginRegistry(() => registryChanged((version) => version + 1)), []);
  const contributions = useMemo(() => {
    const entries = [
      ...pluginHomeContributions({ scope: 'host' }),
      ...workspaces.flatMap((workspace) => pluginHomeContributions({ scope: 'workspace', workspaceId: workspace.id })),
    ];
    return [
      ...new Map(entries.map((item) => [JSON.stringify([item.pluginId, item.id, item.mount]), item])).values(),
    ].map((item) => ({ ...item, data: { ...item.data, label: item.data.translateLabel?.(t) ?? item.data.label } }));
  }, [registryVersion, workspaces, t]);
  const { source, workspaceId } = filter;
  // The host still builds a full snapshot before paging. This bounds client reads, not host
  // snapshot work; incremental snapshots need a separate protocol change.
  const refresh = useCallback(
    () => reader?.refresh({ source, workspaceId, limit: 50 }) ?? Promise.resolve(),
    [reader, source, workspaceId],
  );
  useFocusEffect(
    useCallback(() => {
      const update = () => {
        if (AppState.currentState !== 'active') {
          reader?.cancel();
          return;
        }
        void refresh();
      };
      update();
      const offRevision = subscribeHubRevision(revisionTopic, () => {
        if (AppState.currentState === 'active') void refresh();
      });
      let paused = reader?.store.state.paused;
      const pauseSubscription = reader?.store.subscribe(() => {
        const next = reader.store.state.paused;
        const resumed = paused === true && next !== true;
        paused = next;
        if (resumed && AppState.currentState === 'active') void refresh();
      });
      const subscription = AppState.addEventListener('change', update);
      return () => {
        offRevision();
        pauseSubscription?.unsubscribe();
        subscription.remove();
        reader?.cancel();
      };
    }, [reader, refresh, state.supported, revisionTopic]),
  );
  const overview = homeOverview(
    state,
    runtime && state.supported !== null ? Object.values(byId).map((item) => item.summary) : [],
    runtime ? workspaces : [],
    contributions,
  );
  overview.rows = overview.rows.filter(
    (row) => (!workspaceId || row.workspaceId === workspaceId) && (!source || row.source === source),
  );
  const sources = [
    ...new Map(
      contributions.map((item) => [item.data.source, { id: item.data.source, label: item.data.label }]),
    ).values(),
  ];
  const loadMore = useCallback(() => {
    const current = reader?.store.state;
    const offset = current?.snapshot?.nextOffset;
    if (current?.query === JSON.stringify([source, workspaceId]) && offset !== undefined && !current.loading)
      void reader?.refresh({ source, workspaceId, offset, limit: 50 }, true);
  }, [reader, source, workspaceId]);
  const visibleEntries = runtime && state.supported !== null ? Object.entries(byId) : [];
  const avatars = useSessionAvatars(
    visibleEntries.map(([id]) => id),
    byId,
  );
  return {
    state,
    overview,
    workspaces,
    sources,
    refresh,
    loadMore,
    reads: [hostRead(state, t('native.app.thisComputer', 'This computer'), contributions, hostId)],
    sessions: visibleEntries.map(([id, entry]): HomeSessionInput => ({
      id,
      entry,
      ...(avatars[id] === undefined ? {} : { avatarUrl: avatars[id] }),
    })),
  };
}

/**
 * Home over several paired computers: each computer's reader, sessions and package contributions
 * make its own overview, and the phone joins them. A computer never answers for another.
 */
export function useHomes(
  hosts: readonly { hostId: string; label: string; runtime?: LiveRuntime }[],
  attention = false,
) {
  const t = useT();
  // Callers rebuild the host array during render. Track connection identity, not array identity
  // or runtime presence, so replacement connections retire their subscriptions and requests.
  const previous = useRef(hosts);
  if (
    previous.current.length !== hosts.length ||
    hosts.some(
      (host, index) =>
        host.hostId !== previous.current[index]?.hostId || host.runtime !== previous.current[index]?.runtime,
    )
  )
    previous.current = hosts;
  const connections = previous.current;
  const readers = useMemo(
    () =>
      connections.map(({ hostId, runtime }) => ({
        hostId,
        reader: attention ? (runtime?.attentionHome ?? runtime?.home) : runtime?.home,
      })),
    [connections, attention],
  );
  const [, readersChanged] = useState(0);
  useEffect(() => {
    const subscriptions = readers.map(({ reader }) =>
      reader?.store.subscribe(() => readersChanged((version) => version + 1)),
    );
    return () => {
      for (const subscription of subscriptions) subscription?.unsubscribe();
    };
  }, [readers]);
  useRailEntries();
  const byId = sessionsStore.state.byId;
  const workspaces = useRailWorkspaces();
  const [, registryChanged] = useState(0);
  useEffect(() => subscribeWebPluginRegistry(() => registryChanged((version) => version + 1)), []);
  const refresh = useCallback(
    () =>
      Promise.allSettled(readers.map(({ reader }) => reader?.refresh({ limit: 50 }) ?? Promise.resolve())).then(
        (results) => {
          for (const result of results) {
            if (result.status === 'rejected') {
              recordNativeLog('warn', 'home.refresh.failed', undefined, {
                error: result.reason instanceof Error ? result.reason.message : String(result.reason),
              });
            }
          }
        },
      ),
    [readers],
  );
  useFocusEffect(
    useCallback(() => {
      const update = () => {
        if (AppState.currentState !== 'active') {
          for (const { reader } of readers) reader?.cancel();
          return;
        }
        void refresh();
      };
      update();
      const offs = readers.map(({ hostId, reader }) =>
        subscribeHubRevision(hostRevisionTopic('home', hostId), () => {
          if (AppState.currentState === 'active') void reader?.refresh({ limit: 50 });
        }),
      );
      const supportSubscriptions = readers.map(({ reader }) => {
        let supported = reader?.store.state.supported;
        let paused = reader?.store.state.paused;
        return reader?.store.subscribe(() => {
          const next = reader.store.state.supported;
          const nextPaused = reader.store.state.paused;
          const becameSupported = next === true && supported !== true;
          const resumed = paused === true && nextPaused !== true;
          supported = next;
          paused = nextPaused;
          if ((becameSupported || resumed) && AppState.currentState === 'active') void reader.refresh({ limit: 50 });
        });
      });
      const subscription = AppState.addEventListener('change', update);
      return () => {
        subscription.remove();
        for (const off of offs) off();
        for (const support of supportSubscriptions) support?.unsubscribe();
        for (const { reader } of readers) reader?.cancel();
      };
    }, [refresh, readers]),
  );
  const parts = hosts.map(({ hostId, label, runtime }) => {
    const reader = attention ? (runtime?.attentionHome ?? runtime?.home) : runtime?.home;
    const state = reader?.store.state ?? disconnected.state;
    const own = workspaces.filter((workspace) => splitHostId(workspace.id)?.hostId === hostId);
    const contributions = [
      ...new Map(
        [
          ...webPluginRegistryForHost(hostId).pluginHomeContributions({ scope: 'host' }),
          ...own.flatMap((workspace) => pluginHomeContributions({ scope: 'workspace', workspaceId: workspace.id })),
        ].map((item) => [JSON.stringify([item.pluginId, item.id, item.mount]), item]),
      ).values(),
    ].map((item) => ({ ...item, data: { ...item.data, label: item.data.translateLabel?.(t) ?? item.data.label } }));
    const entries =
      runtime && state.supported !== null
        ? Object.entries(byId).filter(([id]) => splitHostId(id)?.hostId === hostId)
        : [];
    return {
      hostId,
      label,
      online: runtime !== undefined,
      loading: state.loading,
      overview: homeOverview(
        state,
        entries.map(([, entry]) => entry.summary),
        runtime ? own : [],
        contributions,
      ),
      read: hostRead(state, label, contributions, hostId),
      sessions: entries.map(([id, entry]): HomeSessionInput => ({ id, entry })),
    };
  });

  const overview = mergeHomeOverviews(parts, (hostId, sessionId) =>
    splitHostId(sessionId)?.hostId === hostId ? sessionId : qualifyHostId(hostId, sessionId),
  );
  const loadMore = useCallback(
    (targetHostId?: string) => {
      for (const { hostId, reader } of readers) {
        if (targetHostId !== undefined && hostId !== targetHostId) continue;
        const state = reader?.store.state;
        const offset = state?.snapshot?.nextOffset;
        if (offset !== undefined && !state?.loading) void reader?.refresh({ offset, limit: 50 }, true);
      }
    },
    [readers],
  );
  const rawSessions = parts.flatMap((part) => part.sessions);
  const avatars = useSessionAvatars(
    rawSessions.map((session) => session.id),
    byId,
  );
  return {
    overview,
    loading: parts.some((part) => part.loading),
    refresh,
    workspaces,
    // Each computer pages its own list; one more page from every computer that has one.
    hasMore: readers.some(({ reader }) => reader?.store.state.snapshot?.nextOffset !== undefined),
    loadMore,
    reads: parts.map((part) => part.read),
    sessions: rawSessions.map((session) =>
      avatars[session.id] === undefined ? session : { ...session, avatarUrl: avatars[session.id] },
    ),
  };
}
