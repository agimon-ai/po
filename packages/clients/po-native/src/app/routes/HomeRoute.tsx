import {
  HOME_GRID_SLOT,
  HOME_TAB_SLOT,
  parseHomeGridContribution,
  t,
  type DashboardTileData,
  type OpenSettingsOptions,
} from '@agimon-ai/po-core/native';
import { Button, type IconProps, InfoStrip } from '@agimon-ai/po-native-components';
import { nativeSlotProps } from '@agimon-ai/po-native-dashboard';
import {
  railSummaries,
  transportForHost as hubTransportForHost,
  subscribeWebPluginRegistry,
  sessionsStore,
  useRailEntries,
  qualifyHostId,
  splitHostId,
  webPluginRegistryForHost,
  parseDashboardTileData,
  HOST_SLOTS,
  webPluginRegistryRevision,
  useRenderTrace,
  useNoSessions,
  ToolRendererBoundary,
  homeActivity,
  homeRequestFocus,
  homeTabEntries,
  homeGridTab,
  homePluginTabs,
  HOME_TODAY_TAB,
  isConnectedModel,
  useHomeTabs,
} from '@agimon-ai/po-web-dashboard/core';
import { useFocusEffect, useIsFocused, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useStore } from '@tanstack/react-store';
import { Store } from '@tanstack/store';
import {
  memo,
  type ComponentType,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { ScrollView } from 'react-native';

import type { NativeDashboardTile } from '../../components/DashboardTiles';
import { homeAppEntries, homePageRoute } from '../../components/homeApps';
import { createRichActivityRenderers, nativeSaveFile } from '../../components/richActivity/createRichActivityRenderers';
import { healthSnapshot, keepEqual, messageAttention } from '../../screens/homeModel';
import { HomeMessages, HomeAppsSection, HomeScreen, type HomeView } from '../../screens/HomeScreen';
import { CoordinationAttention } from '../../screens/OrgChartScreen';
import { apiTransportForHost, transportForHost } from '../../services/apiTransport';
import { isCloudHost } from '../../services/cloudHosts';
import { hostDisplayName } from '../../services/deviceTrust';
import { hostOwnerKey } from '../../services/hostModules';
import { listProviders } from '../../services/settingsApi';
import { firstHomeAtStore, markFirstHomeAt, sentFromPhoneStore } from '../firstSteps';
import { GrantNotices, SignInAskWhenSignedOut } from '../GrantNotices';
import type { HostRuntimeState } from '../hostRuntimes';
import type { LiveRuntime } from '../liveRuntime';
import { NotificationAskWhenOff } from '../NotificationAskWhenOff';
import { OnboardingRoute } from '../OnboardingRoute';
import { resolveNativeSpaceTransport } from '../spaceTransport';
import { useHome, useHomes } from '../useHome';
import {
  homeHosts,
  providerSettingsParams,
  useCalendarHostProps,
  useOpenAttention,
  useOpenSession,
  useOpenWorkspace,
} from './shared';
import type { Routes } from './types';

const StableHomeScreen = memo(HomeScreen);

/**
 * Whether the computer has a model connected, read on focus so it follows the Providers screen. Undefined while
 * unpaired, reading, or unreadable, so Home neither asks nor ticks what it cannot see.
 * ponytail: the selected computer only; with several paired, each would need its own read.
 */
function useModelConnected(hostId: string | undefined, paired: boolean): boolean | undefined {
  // Kept with the computer it was read from, so switching computers never shows the last one's answer.
  const [read, setRead] = useState<{ hostId: string | undefined; connected: boolean }>();
  useFocusEffect(
    useCallback(() => {
      if (!paired) return undefined;
      let active = true;
      void listProviders(hostId).then((result) => {
        if (active && 'providers' in result) setRead({ hostId, connected: result.providers.some(isConnectedModel) });
      });
      return () => {
        active = false;
      };
    }, [hostId, paired]),
  );
  return paired && read !== undefined && read.hostId === hostId ? read.connected : undefined;
}

export function HomeRoute({
  connect,
  restore,
  runtime,
  hostId,
  hostStates,
  multi,
  hostMenu,
}: Pick<React.ComponentProps<typeof HomeScreen>, 'connect' | 'restore' | 'hostMenu'> & {
  runtime?: LiveRuntime;
  hostId?: string;
  /** The hosts in the drawer's scope. */
  hostStates: readonly HostRuntimeState[];
  /** More than one host is paired, whatever the scope. */
  multi: boolean;
}) {
  useRenderTrace('HomeRoute');
  const focused = useIsFocused();
  const hosts = useMemo(() => (multi ? homeHosts(hostStates) : []), [multi, hostStates]);
  const single = useHome(multi ? undefined : runtime, {}, hostId);
  const homes = useHomes(hosts);
  const { workspaces, refresh, reads, sessions } = multi ? homes : single;
  const [showEarlier, setShowEarlier] = useState(false);
  const signedOut = connect !== undefined || restore !== undefined;
  const tabSnapshots = useHomeTabs(signedOut ? [] : hostStates.map(({ host }) => host.id));
  const tabs = useMemo(
    () =>
      homeTabEntries(
        hostStates.map(({ host }) => ({ id: host.id, name: hostDisplayName(host) })),
        tabSnapshots,
      ),
    [hostStates, tabSnapshots],
  );
  const cloud = hostStates.some(({ host }) => host.id === hostId && isCloudHost(host));
  const modelConnected = useModelConnected(hostId, !signedOut && !cloud);
  const summaries = useStore(railSummaries, (state) => state);
  const messages = messageAttention(sessions, summaries);
  const firstHomeAt = useStore(firstHomeAtStore, (value) => value);
  // The getting-started clock starts the first time this phone shows Home paired.
  useEffect(() => {
    if (connect === undefined && firstHomeAt === null) markFirstHomeAt(Date.now());
  }, [connect, firstHomeAt]);
  // ponytail: clocks such as "Running · 8m" age when Home re-renders on a store change, not every minute.
  const pluginRevision = useSyncExternalStore(subscribeWebPluginRegistry, webPluginRegistryRevision);
  const pluginTabs = useMemo(
    () =>
      filledPluginTabs(hostStates).map((tab) => ({
        key: tab.key,
        label: t(`plugin.${tab.pluginId}.homeTabs.${tab.id}.label`, tab.title),
        content: <HomeTiles hostStates={hostStates} tab={tab.key} />,
      })),
    // The registry is read by its revision, which the linter cannot see.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hostStates, pluginRevision],
  );
  const sections: Record<'decisions' | 'blockers' | 'health', ReactNode[]> = {
    decisions: [],
    blockers: [],
    health: [],
  };
  let operations = false;
  const hostsForActivity = reads.map((read) => {
    const state = hostStates.find(({ host }) => host.id === read.hostId);
    if (!state) return { ...read, snapshot: undefined };
    const { host } = state;
    const registry = webPluginRegistryForHost(host.id);
    const cloudHost = isCloudHost(host);
    const available = !signedOut && state.status === 'connected' && !cloudHost && !read.error;
    const fills = [
      ...registry.hostSlotFills(HOST_SLOTS.homeAttention),
      ...registry.dashboardTileFills({ scope: 'host' }),
    ];
    for (const fill of fills) {
      const section = operationalSection(fill.data);
      if (!section) continue;
      operations = true;
      if (!available || !read.snapshot || !fill.component) continue;
      const props = {
        ...nativeSlotProps(null, {}, () => undefined),
        dashboardApi: { key: host.id, request: apiTransportForHost(host.id) },
        homeInvoke: hubTransportForHost(host.id).invokeServerMethod,
        homeSnapshot: section === 'health' ? healthSnapshot(read, fill.pluginId) : undefined,
        homeRevision: Date.parse(read.snapshot.observedAt),
      };
      const Card = fill.component as ComponentType<typeof props>;
      sections[section].push(
        <ToolRendererBoundary
          key={JSON.stringify([host.id, hostOwnerKey(host.id), fill.pluginId, fill.id])}
          toolName={fill.id}
        >
          {(failed) => (failed ? null : <Card {...props} />)}
        </ToolRendererBoundary>,
      );
    }
    if (cloudHost) operations = true;
    return { ...read, label: hostDisplayName(host), ...(!available ? { snapshot: undefined } : {}) };
  });
  const activity = homeActivity({
    now: Date.now(),
    sessions,
    hosts: hostsForActivity,
    operations: operations || undefined,
    showEarlier,
    place: 'on this computer',
  });
  if (!activity.operations && messages.rows.length)
    activity.summary = t('native.home.attention.messages', 'Your attention');
  const loading =
    sessions.length === 0 &&
    (reads.some((read) => read.loading && read.snapshot === undefined) ||
      hostStates.some(
        (host) =>
          host.status === 'connecting' &&
          !host.feedStalled &&
          reads.find((read) => read.hostId === host.host.id)?.snapshot === undefined,
      ));
  const [view] = useState(
    () =>
      new Store<HomeView>({
        ...(signedOut ? {} : { activity, loading }),
        workspaces: connect ? [] : workspaces,
      }),
  );
  useLayoutEffect(() => {
    const next = keepEqual(view.state, {
      ...(signedOut ? {} : { activity, loading }),
      ...(modelConnected === undefined ? {} : { modelConnected }),
      ...(typeof firstHomeAt === 'number' ? { firstHomeAt } : {}),
      workspaces: connect ? [] : workspaces,
    });
    if (next !== view.state) view.setState(() => next);
  }, [view, activity, loading, workspaces, connect, signedOut, modelConnected, firstHomeAt]);
  // Only a pull the person made shows the spinner. Background reads after every revision would
  // otherwise flash the iOS refresh indicator and push the whole Home down and back.
  const [refreshing, setRefreshing] = useState(false);
  const sentFromPhone = useStore(sentFromPhoneStore, (value) => value);
  const onOpenSession = useOpenSession();
  const noSessions = useNoSessions();
  // First run stays up until it opens its session, so the new session's listing cannot flash Home first.
  const firstRun = useRef(false);
  const navigation = useNavigation<NativeStackNavigationProp<Routes>>();
  const onConnectProvider = useCallback(
    () => navigation.navigate('SettingsProviders', hostId === undefined ? undefined : { hostId }),
    [navigation, hostId],
  );
  const onOpenTarget = useOpenAttention();
  const onRefresh = useCallback(() => {
    setRefreshing(true);
    void refresh().finally(() => setRefreshing(false));
  }, [refresh]);
  const onShowEarlier = useCallback(() => setShowEarlier(true), []);
  const onAskPo = useCallback(() => navigation.navigate('Tabs', { screen: 'Sessions' }), [navigation]);
  const onOpenOrgChart = useCallback(
    () => navigation.push('OrgChart', multi || hostId === undefined ? undefined : { host: hostId }),
    [navigation, multi, hostId],
  );
  const appsSlot = useMemo(() => <HomeTiles hostStates={hostStates} />, [hostStates]);
  const attentionSlot = useMemo(
    () => (
      <>
        {hostStates.map((host) => (
          <CoordinationAttention
            key={host.host.id}
            host={host}
            onReview={(selection) => navigation.push('OrgChart', selection)}
          />
        ))}
        {!signedOut ? (
          <HomeMessages
            attention={messages}
            offline={hostStates.some((host) => host.status !== 'connected')}
            onOpen={(sessionId, refId) => {
              const session = sessionsStore.state.byId[sessionId]?.summary;
              if (session)
                navigation.navigate('Session', {
                  sessionId,
                  title: session.name || t('native.app.session', 'Session'),
                  refKind: 'message',
                  refId,
                });
            }}
          />
        ) : null}
        <HomeAttentionFills hostStates={hostStates} />
      </>
    ),
    [hostStates, navigation, messages, signedOut],
  );
  const sessionExpired = hostStates.some(({ host, sessionExpired }) => isCloudHost(host) && sessionExpired);
  const signInAgain = useCallback(() => navigation.navigate('SettingsAccount'), [navigation]);
  const grantNotices = useMemo(
    () => (
      <>
        {signedOut ? null : <NotificationAskWhenOff />}
        {signedOut ? null : <SignInAskWhenSignedOut />}
        <GrantNotices />
      </>
    ),
    [signedOut],
  );
  const connection = useMemo(
    () => (connect ? { ...connect, cameraEnabled: focused && connect.cameraEnabled !== false } : undefined),
    [connect, focused],
  );
  // A computer with no sessions yet starts with first run, as the web does: choose a Po, then meet it.
  // ponytail: one computer only; with several paired, Home stays as it is until one is chosen.
  if (!cloud && noSessions && !multi && hostStates.length === 1 && hostStates[0]?.status === 'connected')
    firstRun.current = true;
  if (!cloud && firstRun.current && !signedOut && !multi && runtime !== undefined && hostId !== undefined)
    return (
      <OnboardingRoute
        hostId={hostId}
        onOpenSession={(sessionId) => {
          firstRun.current = false;
          onOpenSession(sessionId);
        }}
        onConnectProvider={onConnectProvider}
      />
    );
  return (
    <StableHomeScreen
      view={view}
      hostMenu={hostMenu}
      decisions={sections.decisions}
      blockers={sections.blockers}
      health={sections.health}
      appsSlot={appsSlot}
      attentionSlot={attentionSlot}
      grantNotices={grantNotices}
      {...(sessionExpired ? { onSignInAgain: signInAgain } : {})}
      sentFromPhone={sentFromPhone}
      onConnectProvider={onConnectProvider}
      onOpenSession={onOpenSession}
      refreshing={refreshing}
      onRefresh={onRefresh}
      onOpenTarget={onOpenTarget}
      onShowEarlier={onShowEarlier}
      onOpenOrgChart={onOpenOrgChart}
      {...(tabs === undefined ? {} : { tabs })}
      pluginTabs={pluginTabs}
      onAskPo={onAskPo}
      connect={connection}
      restore={restore}
    />
  );
}

/** A pushed instance of the Home blockers tile, independent of the active Home tab. */
export function HomeBlockerRoute({
  hostId,
  requestIntent,
  hostStates,
}: Routes['HomeBlocker'] & { hostStates: readonly HostRuntimeState[] }) {
  useSyncExternalStore(subscribeWebPluginRegistry, webPluginRegistryRevision);
  const [consumed, setConsumed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const state = hostStates.find(({ host }) => host.id === hostId);
  const fill =
    state?.status === 'connected' && !state.admissionLost && !isCloudHost(state.host)
      ? webPluginRegistryForHost(hostId)
          .dashboardTileFills({ scope: 'host' })
          .find((item) => item.id === 'blockers' && operationalSection(item.data) === 'blockers')
      : undefined;
  const unavailable = (
    <>
      <InfoStrip message={t('native.orgChart.requestUnavailable', 'This request is unavailable.')} />
      <Button size="card" onPress={() => setAttempt(attempt + 1)}>
        {t('native.orgChart.retry', 'Try again')}
      </Button>
    </>
  );
  if (!fill?.component) return unavailable;
  const props = {
    ...nativeSlotProps(null, {}, () => undefined),
    dashboardApi: { key: hostId, request: apiTransportForHost(hostId) },
    homeInvoke: hubTransportForHost(hostId).invokeServerMethod,
    requestIntent: consumed ? undefined : requestIntent,
    onRequestConsumed: () => setConsumed(true),
  };
  const Card = fill.component as ComponentType<typeof props>;
  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic">
      <ToolRendererBoundary key={attempt} toolName={fill.id}>
        {(failed) => (failed ? unavailable : <Card {...props} />)}
      </ToolRendererBoundary>
    </ScrollView>
  );
}

function operationalSection(data: unknown) {
  const section = (data as { homeSection?: unknown } | undefined)?.homeSection;
  return section === 'decisions' || section === 'blockers' || section === 'health' ? section : undefined;
}

function installedPluginTabs(hostStates: readonly HostRuntimeState[]) {
  return homePluginTabs(
    hostStates.flatMap(({ host }) => webPluginRegistryForHost(host.id).hostSlotFills(HOME_TAB_SLOT)),
  );
}

/** A plugin tab shows only while a tile fills it. */
function filledPluginTabs(hostStates: readonly HostRuntimeState[]) {
  const tabs = installedPluginTabs(hostStates);
  const filled = new Set(
    hostStates.flatMap(({ host }) =>
      webPluginRegistryForHost(host.id)
        .hostSlotFills(HOME_GRID_SLOT)
        .filter((fill) => fill.component !== undefined)
        .map((fill) => homeGridTab(fill.data, tabs)),
    ),
  );
  return tabs.filter(({ key }) => filled.has(key));
}

const HomeTiles = memo(function HomeTiles({
  hostStates,
  tab = HOME_TODAY_TAB,
}: {
  hostStates: readonly HostRuntimeState[];
  tab?: string;
}) {
  const navigation = useNavigation<NativeStackNavigationProp<Routes>>();
  const openPage = useCallback(
    (pageId: string, title: string) => navigation.navigate('Page', { pageId, title }),
    [navigation],
  );
  const tiles = useHomeApps(hostStates, openPage, tab);
  return <HomeAppsSection tiles={tiles} />;
});

/**
 * Plugin `home-attention` fills, drawn once per plugin for each owner's computers rather than once per
 * computer: a fill gathers its owner's computers itself (approvals read every one into one queue), and
 * another person's linked computer keeps its own.
 */
const HomeAttentionFills = memo(function HomeAttentionFills({
  hostStates,
  workspaceId,
}: {
  hostStates: readonly HostRuntimeState[];
  workspaceId?: string;
}) {
  useSyncExternalStore(subscribeWebPluginRegistry, webPluginRegistryRevision);
  const openSession = useOpenSession();
  const sessions = useRailEntries();
  const richRenderers = useMemo(createRichActivityRenderers, []);
  const seen = new Set<string>();
  const fills = hostStates.flatMap(({ host }) =>
    webPluginRegistryForHost(host.id)
      .hostSlotFills(HOST_SLOTS.homeAttention)
      .filter((fill) => {
        const key = JSON.stringify([
          splitHostId(fill.pluginId)?.localId ?? fill.pluginId,
          fill.id,
          host.id === undefined ? '' : hostOwnerKey(host.id),
        ]);
        if (operationalSection(fill.data) || fill.component === undefined || seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map((fill) => ({ fill, key: `${fill.pluginId}:${fill.id}` })),
  );
  if (fills.length === 0) return null;
  const props = {
    ...nativeSlotProps(null, {}, () => undefined, undefined, { ...richRenderers, nativeSaveFile }),
    openSession,
    resolveHomeRequest: homeRequestFocus(sessions),
    ...(workspaceId ? { workspaceId } : {}),
  };
  return (
    <>
      {fills.map(({ fill, key }) => {
        const Card = fill.component as ComponentType<typeof props>;
        return (
          <ToolRendererBoundary key={key} toolName={fill.id}>
            {(failed) => (failed ? null : <Card {...props} />)}
          </ToolRendererBoundary>
        );
      })}
    </>
  );
});

/** Tiles retain the supplying computer for navigation, including combined-person Home tiles. */
function useHomeApps(
  hostStates: readonly HostRuntimeState[],
  openPage: (pageId: string, title: string) => void,
  tab: string,
): NativeDashboardTile[] {
  const navigation = useNavigation<NativeStackNavigationProp<Routes>>();
  useSyncExternalStore(subscribeWebPluginRegistry, webPluginRegistryRevision);
  const calendarHost = useCalendarHostProps(hostStates, undefined);
  const openWorkspace = useOpenWorkspace();
  const openSession = useOpenSession();
  const dashboardApis = useMemo(
    () => new Map(hostStates.map(({ host }) => [host.id, { key: host.id, request: apiTransportForHost(host.id) }])),
    [hostStates],
  );
  const spaceTransports = useMemo(
    () =>
      new Map(
        hostStates.flatMap(({ host }) => {
          const bound = resolveNativeSpaceTransport({
            hostId: host.id,
            hostStates,
            transportForHost,
            hostDisplayName,
          });
          return bound ? [[host.id, bound] as const] : [];
        }),
      ),
    [hostStates],
  );
  const tabs = installedPluginTabs(hostStates);
  return homeAppEntries(
    hostStates.map(({ host, status }) => ({ ...host, connected: status === 'connected' })),
    (hostId) => {
      const registry = webPluginRegistryForHost(hostId);
      return [
        ...registry.dashboardTileFills({ scope: 'host' }),
        ...registry.hostSlotFills(HOME_GRID_SLOT),
        ...registry.legacyHomeAppFills(),
      ]
        .filter((fill) => (fill.slot === HOME_GRID_SLOT ? homeGridTab(fill.data, tabs) : HOME_TODAY_TAB) === tab)
        .sort(
          (left, right) =>
            (left.order ?? 1000) - (right.order ?? 1000) ||
            left.pluginId.localeCompare(right.pluginId) ||
            left.id.localeCompare(right.id),
        );
    },
  ).flatMap<NativeDashboardTile>(({ hostId, fill, key, global }) => {
    const Card = fill.component;
    if (!Card || operationalSection(fill.data)) return [];
    const registry = webPluginRegistryForHost(hostId);
    const grid = fill.slot === HOME_GRID_SLOT;
    const data: DashboardTileData | null | undefined = grid
      ? parseHomeGridContribution(fill.data)
      : fill.slot === HOST_SLOTS.dashboardTiles
        ? parseDashboardTileData(fill.data)
        : undefined;
    const openSettings = (section: string, options?: OpenSettingsOptions) => {
      if (section === 'providers') navigation.navigate('SettingsProviders', providerSettingsParams(hostId, options));
      else if (section === 'mcp') navigation.navigate('SettingsMcp', { hostId });
      else if (section === 'workspaces') navigation.navigate('SettingsWorkspaces', { hostId });
      else {
        const panel = registry.pluginSettingsPanels().find((candidate) => candidate.id === section);
        if (panel) navigation.navigate('SettingsPanel', { id: panel.id, title: panel.label, hostId });
      }
    };
    const props = {
      ...nativeSlotProps('', {}, () => undefined),
      sessionId: null,
      dashboardApi: dashboardApis.get(hostId),
      spaceTransport: spaceTransports.get(hostId),
      // The card reads the same computers as the page it opens.
      ...calendarHost,
      // A global tile reads a shared backend: give it only its serving computer so it calls once.
      host: {
        ...calendarHost.host,
        hostId,
        ...(global
          ? { connectedHosts: calendarHost.host.connectedHosts.filter((entry) => entry.hostId === hostId) }
          : {}),
      },
      openWorkspace: (id: string) => openWorkspace(splitHostId(id) ? id : qualifyHostId(hostId, id)),
      openSession: (id: string) => openSession(splitHostId(id) ? id : qualifyHostId(hostId, id)),
      openSettings,
      openPage: (pageId: string, itemId?: string) => {
        const route = homePageRoute(hostId, pageId);
        if (itemId === undefined && data?.combinesComputers && !global && hostStates.length > 1)
          navigation.push('Page', { ...route, combinedHostIds: hostStates.map(({ host }) => host.id) });
        else if (itemId === undefined) openPage(route.pageId, route.title);
        else navigation.navigate('Page', { ...route, pageItemId: itemId });
      },
    };
    const body = (
      <ToolRendererBoundary key={key} toolName={fill.id}>
        {(failed) => (failed ? null : <Card {...props} />)}
      </ToolRendererBoundary>
    );
    if (!data)
      return [
        {
          key,
          legacy: true,
          size:
            (fill.data as { column?: string } | undefined)?.column === 'side' ? ('small' as const) : ('wide' as const),
          body,
        },
      ];
    const target = data.open;
    const canOpen =
      target?.kind === 'page'
        ? registry.hostSlotFills(HOST_SLOTS.page).some((candidate) => candidate.id === target.id)
        : target?.kind === 'settings' &&
          (['providers', 'mcp', 'workspaces'].includes(target.id) ||
            registry.pluginSettingsPanels().some((candidate) => candidate.id === target.id));
    const hostEntry = hostStates.find(({ host }) => host.id === hostId)?.host;
    const hostLabel =
      hostStates.length > 1 && !global && !data.combinesComputers && hostEntry ? hostDisplayName(hostEntry) : undefined;
    return [
      {
        key,
        title: t(
          `plugin.${splitHostId(fill.pluginId)?.localId ?? fill.pluginId}.${grid ? 'homeGrid' : 'dashboardTiles'}.${fill.id}.label`,
          data.title,
        ),
        ...(hostLabel === undefined ? {} : { hostLabel }),
        size: data.size,
        Icon: data.icon as ComponentType<IconProps> | undefined,
        onOpen:
          canOpen && target
            ? () => (target.kind === 'page' ? props.openPage(target.id) : props.openSettings(target.id))
            : undefined,
        body,
      },
    ];
  });
}
