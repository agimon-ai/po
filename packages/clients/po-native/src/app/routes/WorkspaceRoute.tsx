import type { OpenSettingsOptions } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps, SlotDeclaration } from '@agimon-ai/po-core/web';
import type { IconProps } from '@agimon-ai/po-native-components';
import { nativeSlotProps } from '@agimon-ai/po-native-dashboard';
import {
  subscribeWebPluginRegistry,
  workspacesStore,
  splitHostId,
  qualifyHostId,
  webPluginRegistryForHost,
  HOST_SLOTS,
  webPluginRegistryRevision,
  ToolRendererBoundary,
} from '@agimon-ai/po-web-dashboard/core';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useStore } from '@tanstack/react-store';
import { type ComponentType, useMemo, useSyncExternalStore } from 'react';

import type { NativeDashboardTile } from '../../components/DashboardTiles';
import { homePageRoute } from '../../components/homeApps';
import { workspacePageState } from '../../screens/workspaceModel';
import { WorkspaceReportingTile, WorkspaceScreen } from '../../screens/WorkspaceScreen';
import { apiTransportForHost } from '../../services/apiTransport';
import { useActivityLoad } from '../activityLoads';
import type { HostRuntimeState } from '../hostRuntimes';
import { providerSettingsParams, useCalendarHostProps, useOpenSession, useOpenWorkspace } from './shared';
import type { Routes } from './types';

/** Workspace compositions mount eagerly in liveRuntime, independently of session focus. */
export function WorkspaceRoute({
  workspaceId,
  hostStates,
  onReconnect,
}: {
  workspaceId: string;
  hostStates: readonly HostRuntimeState[];
  /** Reconnects one computer, as Settings' Retry does; the Workspace page offers it when that computer is offline or failed. */
  onReconnect: (host: HostRuntimeState['host']) => void;
}) {
  const navigation = useNavigation<NativeStackNavigationProp<Routes>>();
  useSyncExternalStore(subscribeWebPluginRegistry, webPluginRegistryRevision);
  const workspace = useStore(workspacesStore, (state) => state.byId[workspaceId]);
  const owner = splitHostId(workspaceId);
  const host = hostStates.find((state) => state.host.id === owner?.hostId);
  const calendarHost = useCalendarHostProps(host ? [host] : [], owner?.hostId);
  const dashboardApi = useMemo(
    () =>
      owner ? { key: owner.hostId, workspaceId: owner.localId, request: apiTransportForHost(owner.hostId) } : undefined,
    [workspaceId],
  );
  const openWorkspace = useOpenWorkspace(owner?.hostId);
  const openSession = useOpenSession();
  const { loading, error } = useActivityLoad(owner?.hostId, ['catalog', 'host', `workspace:${workspaceId}`]);
  const state = workspacePageState({ hostStatus: host?.status, workspace, loading, error });
  if (!owner || state !== 'ready')
    return (
      <WorkspaceScreen
        state={owner ? state : 'missing'}
        error={error}
        {...(host ? { onRetry: () => onReconnect(host.host) } : {})}
      />
    );
  const registry = webPluginRegistryForHost(owner.hostId);
  const fills = (slot: string) =>
    [
      ...new Map(
        [...registry.hostSlotFills(slot), ...registry.workspaceSlotFills(workspaceId, slot)].map((fill) => [
          JSON.stringify([fill.pluginId, fill.id]),
          fill,
        ]),
      ).values(),
    ].sort(
      (left, right) =>
        left.order - right.order || left.pluginId.localeCompare(right.pluginId) || left.id.localeCompare(right.id),
    );
  const props: WebPluginSlotProps = {
    ...nativeSlotProps('', {}, () => undefined),
    sessionId: null,
    workspaceId,
    dashboardApi,
    ...calendarHost,
    openWorkspace,
    openSession: (id: string) => openSession(splitHostId(id) ? id : qualifyHostId(owner.hostId, id)),
    openPage: (pageId, itemId) =>
      navigation.navigate('Page', {
        ...homePageRoute(owner.hostId, pageId),
        workspaceId,
        ...(itemId === undefined ? {} : { pageItemId: itemId }),
      }),
    openSettings: (section: string, options?: OpenSettingsOptions) => {
      if (section === 'providers')
        navigation.navigate('SettingsProviders', providerSettingsParams(owner.hostId, options));
      else if (section === 'mcp') navigation.navigate('SettingsMcp', { hostId: owner.hostId });
      else if (section === 'workspaces') navigation.navigate('SettingsWorkspaces', { hostId: owner.hostId });
      else {
        const panel = registry.pluginSettingsPanels().find((candidate) => candidate.id === section);
        if (panel) navigation.navigate('SettingsPanel', { id: panel.id, title: panel.label, hostId: owner.hostId });
      }
    },
    renderSlot: (slot) =>
      fills(slot).map((fill) => {
        const Component = fill.component;
        return Component ? (
          <ToolRendererBoundary key={`${fill.pluginId}:${fill.id}`} toolName={fill.id}>
            {(failed) => (failed ? null : <Component {...props} />)}
          </ToolRendererBoundary>
        ) : null;
      }),
    slotData: <Data,>(declaration: SlotDeclaration<Data>) =>
      fills(declaration.slot).flatMap((fill) =>
        fill.data === undefined
          ? []
          : [
              {
                pluginId: fill.pluginId,
                id: fill.id,
                order: fill.order,
                data: fill.data as Data,
              },
            ],
      ),
  };
  const tiles = registry
    .dashboardTileFills({ scope: 'workspace', workspaceId })
    .flatMap<NativeDashboardTile>((fill) => {
      const Component = fill.component;
      if (!Component) return [];
      const data = fill.data;
      const target = data.open;
      const canOpen =
        target?.kind === 'page'
          ? fills(HOST_SLOTS.page).some((page) => page.id === target.id)
          : target?.kind === 'settings' &&
            (['providers', 'mcp', 'workspaces'].includes(target.id) ||
              registry.pluginSettingsPanels().some((panel) => panel.id === target.id));
      return [
        {
          key: JSON.stringify([workspaceId, fill.pluginId, fill.id]),
          title: data.title,
          size: data.size,
          Icon: data.icon as ComponentType<IconProps> | undefined,
          onOpen:
            canOpen && target
              ? () => (target.kind === 'page' ? props.openPage?.(target.id) : props.openSettings?.(target.id))
              : undefined,
          body: (
            <ToolRendererBoundary toolName={fill.id}>
              {(failed) => (failed ? null : <Component {...props} />)}
            </ToolRendererBoundary>
          ),
        },
      ];
    });
  return (
    <WorkspaceScreen
      state="ready"
      tiles={tiles}
      reporting={
        host && (
          <WorkspaceReportingTile
            host={host}
            workspaceId={owner.localId}
            onOpen={() => navigation.push('OrgChart', { host: owner.hostId, workspace: owner.localId })}
          />
        )
      }
    />
  );
}
