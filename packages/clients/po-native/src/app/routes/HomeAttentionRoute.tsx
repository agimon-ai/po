import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useMemo, useState } from 'react';

import { HomeAttentionScreen } from '../../screens/HomeScreen';
import type { HostRuntimeState } from '../hostRuntimes';
import type { LiveRuntime } from '../liveRuntime';
import { useHome, useHomes } from '../useHome';
import { homeHosts, useOpenAttention } from './shared';
import type { Routes } from './types';

export function HomeAttentionRoute({
  runtime,
  hostId,
  hostStates,
  multi,
}: {
  runtime?: LiveRuntime;
  hostId?: string;
  /** The hosts in the drawer's scope. */
  hostStates: readonly HostRuntimeState[];
  multi: boolean;
}) {
  const [filter, setFilter] = useState<{ workspaceId?: string; source?: string }>({});
  const hosts = useMemo(() => (multi ? homeHosts(hostStates) : []), [multi, hostStates]);
  const { state, overview, workspaces, sources, refresh, loadMore } = useHome(
    multi ? undefined : runtime,
    filter,
    hostId,
    true,
  );
  const homes = useHomes(hosts, true);
  const [refreshing, setRefreshing] = useState(false);
  const onOpenAttention = useOpenAttention();
  const navigation = useNavigation<NativeStackNavigationProp<Routes>>();
  return (
    <HomeAttentionScreen
      rows={multi ? homes.overview.rows : overview.rows}
      loading={multi ? homes.loading : state.loading}
      refreshing={refreshing}
      // Each computer's error is named in the coverage line of the joined view.
      error={multi ? undefined : state.error}
      coverage={multi ? homes.overview.coverage : overview.coverage}
      complete={multi ? homes.overview.complete : overview.complete}
      hasMore={multi ? homes.hasMore : state.snapshot?.nextOffset !== undefined}
      onLoadMore={multi ? homes.loadMore : loadMore}
      onRefresh={() => {
        setRefreshing(true);
        void (multi ? homes.refresh() : refresh()).finally(() => setRefreshing(false));
      }}
      // ponytail: the joined view has no workspace or source filter yet; filter on one computer's own Home.
      workspaces={
        multi
          ? []
          : workspaces
              .filter((workspace) => workspace.kind !== 'session')
              .map((workspace) => ({ id: workspace.id, label: workspace.name }))
      }
      sources={multi ? [] : sources}
      filter={filter}
      onFilter={setFilter}
      onOpenAttention={onOpenAttention}
      onBack={() => navigation.goBack()}
    />
  );
}
