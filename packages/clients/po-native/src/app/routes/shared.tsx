import {
  t,
  type SessionLiveStatus,
  type SessionTransientTabRequest,
  type OpenSettingsOptions,
} from '@agimon-ai/po-core/native';
import { SurfaceActivityContext, useSurfaceFreeze } from '@agimon-ai/po-native-components/surfaceActivity';
import {
  isVaultEnvironmentId,
  subscribeWebPluginRegistry,
  sessionsStore,
  workspacesStore,
  qualifyHostId,
  splitHostId,
  webPluginRegistryForHost,
  providerTarget,
} from '@agimon-ai/po-web-dashboard/core';
import { useIsFocused, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { shallow, useStore } from '@tanstack/react-store';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { Alert, AppState } from 'react-native';

import { settingsContributionCopy, useSettingsSections } from '../../screens/ContributedSettingsScreen';
import type { HomeAttentionRow } from '../../screens/homeModel';
import { accountGeneration } from '../../services/accountClient';
import { hostDisplayName } from '../../services/deviceTrust';
import { calendarSnapshots } from '../../services/hostSnapshots';
import { createAppLifecycle } from '../controllers/appLifecycle';
import { createSessionStoreRetention } from '../controllers/sessionStoreRetention';
import type { HostRuntimeState } from '../hostRuntimes';
import { useRailWorkspaces } from '../railWorkspaces';
import type { PluginSettingsWorkspace, Routes } from './types';

/** Every screen here shares one set of native app state listeners. */
export const appLifecycle = createAppLifecycle(AppState);
export const sessionStores = createSessionStoreRetention();
export const hostOwnershipPending = () =>
  t('native.app.hostOwnershipPending', 'Host-scoped Home and settings actions are not available yet.');
/** The phone's hosted Po Cloud team name, which Settings shows as its Team row. */
export const HOSTED_TEAM_KEY = 'hosted-team';

export function useOpenSession(): (
  sessionId: string,
  options?: { destination?: string; dockFace?: string; transientTab?: SessionTransientTabRequest },
) => void {
  const navigation = useNavigation<NativeStackNavigationProp<Routes>>();
  return useCallback(
    (
      sessionId: string,
      options?: { destination?: string; dockFace?: string; transientTab?: SessionTransientTabRequest },
    ) =>
      navigation.navigate('Session', {
        sessionId,
        title: sessionsStore.state.byId[sessionId]?.summary.name || t('native.app.session', 'Session'),
        transientTab: options?.transientTab,
        ...(options?.destination ? { activity: options.destination } : {}),
        ...(options?.dockFace ? { dockFace: options.dockFace } : {}),
      }),
    [navigation],
  );
}

export function useOpenWorkspace(hostId?: string): (workspaceId: string) => void {
  const navigation = useNavigation<NativeStackNavigationProp<Routes>>();
  return useCallback(
    (id: string) => {
      const workspaceId = splitHostId(id) || hostId === undefined ? id : qualifyHostId(hostId, id);
      navigation.navigate('Workspace', {
        workspaceId,
        title: workspacesStore.state.byId[workspaceId]?.name || t('native.app.workspace', 'Workspace'),
      });
    },
    [navigation, hostId],
  );
}

export function useAppActive(): boolean {
  const [active, setActive] = useState(appLifecycle.active);
  useEffect(() => appLifecycle.onChange(setActive), []);
  return active;
}

// Activity details stay mounted underneath other routes. Read focus inside the rendering stack.
export function useVisible(foreground: boolean) {
  const focused = useIsFocused();
  // Android can lose window focus without changing AppState (for example, the notification shade).
  const [windowFocused, setWindowFocused] = useState(true);
  useEffect(() => appLifecycle.onWindowFocus(setWindowFocused), []);
  return focused && foreground && windowFocused;
}

/** Navigation owns the native freeze boundary. Only enable it after this route
 * has committed its inactive provider and released its timers. React Navigation
 * thaws focused routes independently of freezeOnBlur. */
function NavigationSurface({
  children,
  navigation,
  options,
}: {
  children: ReactNode;
  navigation: { setOptions: (options: { freezeOnBlur: boolean }) => void };
  options: { freezeOnBlur?: boolean };
}) {
  const foreground = useAppActive();
  const visible = useVisible(foreground);
  const { freeze, isSurfaceActive } = useSurfaceFreeze(visible);
  const enabled = options.freezeOnBlur === true;
  useEffect(() => {
    if (freeze !== enabled) navigation.setOptions({ freezeOnBlur: freeze });
  }, [navigation, freeze, enabled]);
  return <SurfaceActivityContext.Provider value={isSurfaceActive}>{children}</SurfaceActivityContext.Provider>;
}

export function surfaceLayout(props: React.ComponentProps<typeof NavigationSurface>) {
  return <NavigationSurface {...props} />;
}
export function nativeStatus(id: string): SessionLiveStatus {
  const state = sessionsStore.state;
  const entry = state.byId[id];
  const host = splitHostId(id)?.hostId ?? 'default';
  const connected = entry?.attach === 'attached' && !entry.summary.dormant;
  return {
    authGeneration: [accountGeneration.state, host, state.hostAuthOwnerEpochs?.[host] ?? 0].join(':'),
    connection: connected
      ? 'connected'
      : entry?.attach === 'connecting'
        ? 'reconnecting'
        : entry
          ? 'offline'
          : 'unknown',
    freshness: connected ? 'live' : entry ? 'stale' : 'unknown',
    authorization:
      entry?.attach === 'refused' || (!entry && state.hydrated)
        ? 'denied'
        : !entry
          ? 'unknown'
          : !connected
            ? 'cached-authorized'
            : entry.canInteract
              ? 'interactive'
              : 'read-only',
  };
}

/**
 * The settings pages packages draw themselves, sorted as the web menu sorts them; re-read on each install.
 * A named computer reads that computer's packages, never whichever computer's registry is active.
 */
export function useSettingsPanels(hostId?: string) {
  const [, setVersion] = useState(0);
  useEffect(() => subscribeWebPluginRegistry(() => setVersion((value) => value + 1)), []);
  const installed = webPluginRegistryForHost(hostId).pluginSettingsPanels();
  return [...installed]
    .sort((left, right) => (left.order ?? 0) - (right.order ?? 0) || left.id.localeCompare(right.id))
    .map((panel) => ({ ...panel, ...settingsContributionCopy(panel, 'settingsPanels') }));
}

/** What one computer's registry offers the Plugins screen as private plugins; never another computer's. */
export function useLocalPluginSources(hostId?: string, workspace?: PluginSettingsWorkspace) {
  const hostPanels = useSettingsPanels(hostId);
  const hostSections = useSettingsSections('host', hostId);
  const workspaceSections = useSettingsSections('workspace', hostId, workspace?.workspaceId);
  const registry = webPluginRegistryForHost(hostId);
  const installed = [
    ...(workspace === undefined
      ? []
      : registry.installedWebPlugins(
          'workspace',
          hostId === undefined ? workspace.workspaceId : qualifyHostId(hostId, workspace.workspaceId),
        )),
    ...registry.installedWebPlugins('host'),
  ];
  return { hostPanels, hostSections, workspaceSections, installed };
}

export function openVaultPanel(
  navigation: NativeStackNavigationProp<Routes>,
  hostId?: string,
  environmentId?: string,
  origin?: Routes['SettingsPanel']['origin'],
) {
  if (environmentId !== undefined && !isVaultEnvironmentId(environmentId)) return;
  const panel = webPluginRegistryForHost(hostId)
    .pluginSettingsPanels()
    .find((item) => item.id === 'vault');
  if (panel) navigation.push('SettingsPanel', { id: panel.id, title: panel.label, hostId, environmentId, origin });
}

export function providerSettingsParams(hostId?: string, options?: OpenSettingsOptions): Routes['SettingsProviders'] {
  const anchor = options?.anchor === 'po-features' ? 'openai-codex' : options?.anchor;
  return {
    ...(hostId ? { hostId } : {}),
    ...(anchor ? { anchor } : {}),
    ...(options?.providerId ? { providerId: providerTarget(options.providerId) } : {}),
  };
}

/** The selected `native.template` session list, or the built-in one when none is chosen, installed, or healthy. */
export const notYetVisible = () =>
  t('native.app.notYetVisible', 'The session was created but has not appeared yet; it will show up in the list.');
export function pluginCompatibilityNotices(hostStates: readonly HostRuntimeState[]) {
  return hostStates.flatMap(({ host, pluginCompatibility }) => {
    if (!pluginCompatibility?.length) return [];
    const name = hostDisplayName(host);
    const outdatedPlugins = [
      ...new Set(
        pluginCompatibility.filter((issue) => issue.reason === 'plugin-too-old').map((issue) => issue.pluginId),
      ),
    ];
    const needsAppUpdate = pluginCompatibility.some((issue) => issue.reason !== 'plugin-too-old');
    const notices: { id: string; message: string }[] = [];
    if (needsAppUpdate) {
      notices.push({
        id: host.id,
        message: t(
          'native.app.updateForPlugins',
          'Update Po to use all plugins from {name}. Other features still work.',
          {
            name,
          },
        ),
      });
    }
    if (outdatedPlugins.length > 0) {
      notices.push({
        id: `${host.id}:plugin-too-old`,
        message: t(
          'native.app.updatePluginsOnComputer',
          'Update {plugins} on {name} to use with this version of Po. Other features still work.',
          { plugins: outdatedPlugins.join(', '), name },
        ),
      });
    }
    return notices;
  });
}

/** Each paired computer for the joined Home; connecting hosts keep their reader while retrying. */
export function homeHosts(hostStates: readonly HostRuntimeState[]) {
  return hostStates.map(({ host, status, runtime }) => ({
    hostId: host.id,
    label: hostDisplayName(host),
    ...((status === 'connected' || status === 'connecting') && runtime ? { runtime } : {}),
  }));
}

export function useOpenAttention() {
  const navigation = useNavigation<NativeStackNavigationProp<Routes>>();
  return useCallback(
    (row: Pick<HomeAttentionRow, 'sessionId' | 'destination'>) => {
      if (!row.sessionId || 'requestId' in row) return;
      const session = sessionsStore.state.byId[row.sessionId]?.summary;
      if (!session) {
        Alert.alert(
          t('native.app.workGone', 'This work is no longer available'),
          t('native.app.workGone.message', 'Refresh Home to see the latest work.'),
        );
        return;
      }
      navigation.navigate('Session', {
        sessionId: session.id,
        title: session.name || t('native.app.session', 'Session'),
        ...(row.destination ? { activity: row.destination } : {}),
      });
    },
    [navigation],
  );
}

/**
 * The computers a combined plugin page or Home card may read, keyed by pairing id. A linked computer
 * carries its federation identity; an unlinked one offers its workspaces under its pairing id.
 */
export function useCalendarHostProps(hostStates: readonly HostRuntimeState[], hostId: string | undefined) {
  const railWorkspaces = useRailWorkspaces(hostStates);
  const workspaces = useStore(workspacesStore, (state) => state.byId);
  const firstSession = useStore(
    sessionsStore,
    (state) => {
      const result: Record<string, string> = {};
      for (const { summary } of Object.values(state.byId)) {
        if (summary.workspaceId && result[summary.workspaceId] === undefined) result[summary.workspaceId] = summary.id;
      }
      return result;
    },
    shallow,
  );
  const host = {
    hostId,
    connectedHosts: hostStates.map(({ host: saved, status }) => ({
      hostId: saved.id,
      label: hostDisplayName(saved),
      person: saved.person,
      connected: status === 'connected',
      workspaces: Object.values(workspaces).flatMap((workspace) => {
        if (
          workspace.kind === 'session' ||
          splitHostId(workspace.id)?.hostId !== saved.id ||
          workspace.available === false
        )
          return [];
        const sessionId = firstSession[workspace.id];
        return sessionId ? [{ id: workspace.id, name: workspace.name || workspace.root, sessionId }] : [];
      }),
    })),
  };
  const hostIdentity = Object.fromEntries(
    hostStates.flatMap(({ host: saved }) =>
      saved.federationHostId
        ? [[saved.id, { federationHostId: saved.federationHostId, label: hostDisplayName(saved) }]]
        : [],
    ),
  );
  const hostById = new Map(hostStates.map((entry) => [entry.host.id, entry.host]));
  const workspaceScopes = railWorkspaces.flatMap((workspace) => {
    const owner = splitHostId(workspace.id);
    const saved = owner ? hostById.get(owner.hostId) : undefined;
    const federationHostId = owner
      ? (hostIdentity[owner.hostId]?.federationHostId ?? (saved && !saved.person ? owner.hostId : undefined))
      : undefined;
    return owner && federationHostId
      ? [{ id: workspace.id, name: workspace.name, federationHostId, workspaceId: owner.localId }]
      : [];
  });
  const scopeByWorkspaceId = new Map(workspaceScopes.map((scope) => [scope.id, scope]));
  const availableWorkspaces = workspaceScopes.filter((scope) => workspaces[scope.id]?.kind !== 'session');
  const availableSessions = railWorkspaces.flatMap((workspace) => {
    const scope = scopeByWorkspaceId.get(workspace.id);
    if (!scope) return [];
    return workspace.sessions.flatMap((session) => {
      const owner = splitHostId(session.id);
      return owner ? [{ ...scope, id: session.id, name: session.name, sessionId: owner.localId }] : [];
    });
  });
  return {
    host,
    hostIdentity,
    availableWorkspaces,
    availableSessions,
    // The calendar's port stores event arrays, not strings; this keeps them as JSON beside session summaries.
    snapshotStorage: calendarSnapshots,
  };
}
