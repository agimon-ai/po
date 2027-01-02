import { t } from '@agimon-ai/po-core/native';
import { Button } from '@agimon-ai/po-native-components';
import { nativeSlotProps, type NativeSlotHost } from '@agimon-ai/po-native-dashboard';
import { withAlpha } from '@agimon-ai/po-theme';
import {
  canonicalSettingsSection,
  sessionsStore,
  workspacesStore,
  splitHostId,
  webPluginRegistryForHost,
  HOST_SLOTS,
  renderRegion,
  useRenderTrace,
} from '@agimon-ai/po-web-dashboard/core';
import { type BottomTabBarProps, createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { DarkTheme, DefaultTheme, NavigationContainer } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { useStore } from '@tanstack/react-store';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Keyboard, Linking } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';

import { settingsContributionCopy } from '../../screens/ContributedSettingsScreen';
import { HostMenuButton } from '../../screens/HostDrawer';
import { OrgChartScreen } from '../../screens/OrgChartScreen';
import { ConnectionEnded } from '../../screens/ScopedAccess';
import { WorkspaceProvidersSection } from '../../screens/WorkspaceProvidersSection';
import { accountGeneration, hostedInvitation } from '../../services/accountClient';
import { isCloudHost } from '../../services/cloudHosts';
import { currentSession, hostDisplayName } from '../../services/deviceTrust';
import { nativeLogger } from '../../services/nativeLogger';
import { clearCached } from '../../services/requestCache';
import { AccountRoute } from '../AccountRoute';
import { probeCloudComputer } from '../cloudRuntime';
import { pushAssistantAction } from '../controllers/sessionTaps';
import { useBackdropFills } from '../HostBackdrop';
import { canRequest } from '../hostRuntimes';
import { AddHostRoute, computerStatus, HostsRoute, LinkHostsRoute } from '../HostsRoutes';
import { classifyIncomingLink, createInitialUrlGuard, startIncomingLinks } from '../incomingLinks';
import { localeStore } from '../locale';
import { messageOf } from '../messageOf';
import { HomeAttentionRoute } from '../routes/HomeAttentionRoute';
import { HomeBlockerRoute, HomeRoute } from '../routes/HomeRoute';
import { HostDrawerRoute } from '../routes/HostDrawerRoute';
import { PluginPageRoute } from '../routes/PluginPageRoute';
import { SessionRoute } from '../routes/SessionRoute';
import { SettingsRoute } from '../routes/SettingsRoute';
import {
  SettingsPanelRoute,
  DevicesRoute,
  ProvidersRoute,
  McpServersRoute,
  WorkspaceSettingsRoute,
  WorkspaceDefaultsRoute,
  WorkspaceGitRoute,
  WorkspaceMcpRoute,
  ImagesRoute,
  MetricsRoute,
  PluginsRoute,
  PluginRoute,
  PresetsRoute,
  ContributedSectionRoute,
  LanguageRoute,
  NotificationsRoute,
  UpdatesRoute,
  AppearanceRoute,
  RemoteControlRoute,
} from '../routes/SettingsSectionRoutes';
import { HOSTED_TEAM_KEY, pluginCompatibilityNotices, surfaceLayout } from '../routes/shared';
import { PoTabBar, TabPage, SessionsTab, ConnectFirst } from '../routes/TabPages';
import type { AppNavigation, Routes, TabRoutes } from '../routes/types';
import { WorkspaceRoute } from '../routes/WorkspaceRoute';
import { SHARED_ACCESS_ENABLED } from '../sharedAccess';
import { HostPicker, SelectedSessions } from '../SharedAccessRoutes';
import { TeamRoute } from '../TeamRoute';
import { HostPluginProviders } from './HostPluginProviders';
import { useIdentity } from './IdentityProvider';
import { usePairing } from './PairingController';
import { useRuntime } from './RuntimeProvider';

const initialUrlGuard = createInitialUrlGuard();
/** How much of the theme background a screen keeps over a plugin backdrop; the web uses the same 70%. */
const BACKDROP_SCENE_PERCENT = 70;
const Stack = createNativeStackNavigator<Routes>();
const Tab = createBottomTabNavigator<TabRoutes>();

const settingsBack = () => t('native.app.tab.settings', 'Settings');
const workspacesBack = () => t('native.settings.workspaces', 'Workspaces');

/**
 * The navigation container and every screen registration. The navigators are module constants at a fixed place in this
 * tree, so host, pairing and drawer updates re-render them without remounting.
 */
export function NavigationRoot({
  navigation,
  nativeHost,
}: {
  navigation: AppNavigation;
  nativeHost?: (sessionId: string) => NativeSlotHost;
}) {
  useRenderTrace('NavigationRoot');
  const { connection, composer, connectCloud, forgetCloud } = useIdentity();
  const pairing = usePairing();
  const { boot, taps, overlays, nativeAudio, nativeRealtime, runNativeVoice, focusSession, searchFiles, wakeSession } =
    useRuntime();
  const {
    states: hostStates,
    phase,
    choice: hostChoice,
    restoreReason,
    restoring,
    settingsError,
  } = useStore(connection.store);
  const setHostChoice = connection.choose;
  const {
    busy: pairingBusy,
    committing: commitLocked,
    error: pairingError,
    needsCloud: pairingNeedsCloud,
    progress,
  } = useStore(pairing.store);
  const { trustLoaded, hydrated } = useStore(boot.store);
  // Invitation destinations stay in memory, never in navigation history or persisted state.
  const [invitation, setInvitation] = useState<string>();
  const { theme, rt } = useUnistyles();
  // Global surfaces retain their single-host meaning only while ownership is unambiguous.
  const soleHost = hostStates.length === 1 ? hostStates[0] : undefined;
  const scope = hostStates.find(({ host }) => host.id === hostChoice);
  const scopedStates = useMemo(() => (scope ? [scope] : hostStates), [scope, hostStates]);
  const multi = hostStates.length > 1;
  const drawerOpen = useStore(overlays.store, (state) => state.drawerOpen);
  // Settings names a computer once any is paired, so its calls never ride the implicit session.
  // With several and All hosts chosen, no host is selected: Settings shows only this phone and the account.
  const settingsHost = multi ? scope?.host.id : hostStates[0]?.host.id;
  const settingsComputers =
    hostStates.length > 1
      ? hostStates.map(({ host, status }) => ({
          id: host.id,
          label: hostDisplayName(host),
          online: status === 'connected' || status === 'update_required',
          status: computerStatus(status),
        }))
      : undefined;
  const savedHost = soleHost?.host;
  // Legacy global APIs use the implicit sealed session. Remaining alone does not
  // prove ownership after forgetting a sibling host.
  const allowGlobalActions = savedHost !== undefined && currentSession()?.hostId === savedHost.id;
  const homeRuntime = soleHost?.runtime;
  const [navigationReady, setNavigationReady] = useState(false);
  // Titles and labels read the language at render; a new pick redraws them.
  useStore(localeStore, (pick) => pick);

  useEffect(() => {
    if (!trustLoaded || !navigationReady) return;
    return taps.start().stop;
  }, [trustLoaded, navigationReady, taps]);

  // One dispatcher handles pairing, invitation, and Live Activity links and consumes the launch URL once.
  useEffect(() => {
    if (!trustLoaded || !navigationReady) return;
    let stopped = false;
    let pendingLink = 0;
    const links = startIncomingLinks({
      source: Linking,
      guard: initialUrlGuard,
      dispatch(url) {
        const link = classifyIncomingLink(url, {
          sharedAccessEnabled: SHARED_ACCESS_ENABLED,
          hasHost: connection.hasHost,
        });
        if (!link) return;
        pendingLink += 1;
        if (link.kind === 'pairing') {
          pairing.openLink(link.url);
          return;
        }
        if (link.kind === 'invitation') {
          const request = pendingLink;
          void hostedInvitation(link.url)
            .then((found) => {
              if (!stopped && request === pendingLink && found) {
                setInvitation(link.url);
                navigation.navigate('Invitation');
              }
            })
            .catch(() => undefined);
          return;
        }
        taps.open(link.target);
      },
      onInitialUrlError(error) {
        nativeLogger.warn('Initial app link unavailable:', messageOf(error, 'unreadable'));
      },
    });
    return () => {
      stopped = true;
      links.stop();
    };
  }, [trustLoaded, navigationReady, navigation, connection, pairing, taps]);

  const restore = useCallback(() => {
    if (savedHost) connection.restore(savedHost);
  }, [connection, savedHost]);

  const navigationTheme = useMemo(
    () => ({
      ...(rt.themeName === 'dark' ? DarkTheme : DefaultTheme),
      colors: {
        primary: theme.colors.selected,
        background: theme.colors.bg,
        card: theme.colors.rail,
        text: theme.colors.hi,
        border: theme.colors['border-soft'],
        notification: theme.colors.magenta,
      },
    }),
    [rt.themeName, theme.colors],
  );
  // Saved hosts reconnect behind Home rather than a full-screen wait, so pairing a new code stays one tap away.
  const offline = phase !== 'ready';
  const hostMenuLabel =
    hostStates.length > 0 ? (scope ? hostDisplayName(scope.host) : t('native.app.allHosts', 'All hosts')) : undefined;
  const hostMenu = useMemo(
    () =>
      hostMenuLabel === undefined ? undefined : <HostMenuButton label={hostMenuLabel} onPress={overlays.openDrawer} />,
    [hostMenuLabel],
  );
  const backdropFills = useBackdropFills(hostStates);
  // Over a plugin backdrop the screens let it show through, as the web's content regions do.
  const sceneColor = backdropFills.length > 0 ? withAlpha(theme.colors.bg, BACKDROP_SCENE_PERCENT) : theme.colors.bg;
  const tabRuntime = phase === 'ready' ? homeRuntime : undefined;
  const tabBar = useCallback((props: BottomTabBarProps) => <PoTabBar {...props} runtime={tabRuntime} />, [tabRuntime]);
  const stackOptions = useMemo(
    () => ({
      headerTintColor: theme.colors.green,
      contentStyle: { backgroundColor: sceneColor },
      headerBackButtonDisplayMode: 'minimal' as const,
    }),
    [theme.colors.green, sceneColor],
  );
  const tabOptions = useMemo(() => ({ headerShown: false, sceneStyle: { backgroundColor: sceneColor } }), [sceneColor]);
  const onNavigationReady = useCallback(() => setNavigationReady(true), []);
  return (
    <NavigationContainer
      ref={navigation}
      theme={navigationTheme}
      onReady={onNavigationReady}
      // A pushed or switched screen has no field for the keyboard left open on the one behind.
      onStateChange={() => Keyboard.dismiss()}
    >
      <HostPluginProviders>
        <Stack.Navigator screenOptions={stackOptions}>
          <Stack.Screen name="Tabs" options={{ headerShown: false }}>
            {() => (
              <Tab.Navigator screenLayout={surfaceLayout} screenOptions={tabOptions} tabBar={tabBar}>
                <Tab.Screen name="Home">
                  {() =>
                    hydrated && hostStates.length === 0 ? (
                      renderRegion(
                        HOST_SLOTS.onboardingRegion,
                        <AccountRoute
                          firstRun
                          sharedAccess={SHARED_ACCESS_ENABLED}
                          onChooseHost={(host, team) => navigation.navigate('CloudHosts', { id: host.id, team })}
                          onScan={() => navigation.navigate('AddHost')}
                          onUseCloud={connectCloud}
                          onForgetCloud={forgetCloud}
                        />,
                        nativeSlotProps(null, {}, () => undefined),
                        null,
                      )
                    ) : (
                      <HomeRoute
                        hostStates={scopedStates}
                        multi={multi}
                        hostMenu={hostMenu}
                        runtime={phase === 'ready' ? homeRuntime : undefined}
                        hostId={savedHost?.id}
                        {...(offline
                          ? {
                              connect: {
                                onPair: pairing.pair,
                                busy: pairingBusy,
                                ...(pairingBusy && progress ? { progress } : {}),
                                onCancel: pairing.cancel,
                                onUseCloud: () => navigation.navigate('SettingsAccount'),
                                errorNeedsCloud: pairingNeedsCloud,
                                ...(pairingError === undefined ? {} : { error: pairingError }),
                              },
                              ...(savedHost
                                ? {
                                    restore: {
                                      // The stored label names this phone, not the computer, so show the host address.
                                      hostLabel: new URL(savedHost.origin).host,
                                      onRestore: restore,
                                      busy: restoring || phase === 'reconnecting',
                                      ...(restoreReason === undefined ? {} : { reason: restoreReason }),
                                    },
                                  }
                                : {}),
                            }
                          : {})}
                      />
                    )
                  }
                </Tab.Screen>
                <Tab.Screen name="Sessions">
                  {() => (
                    <SessionsTab
                      hostStates={scopedStates}
                      multi={multi}
                      hostMenu={hostMenu}
                      hosts={
                        scopedStates.length > 1
                          ? {
                              count: scopedStates.length,
                              onOpen: () => navigation.navigate('Hosts'),
                              onAdd: () => navigation.navigate('AddHost'),
                            }
                          : undefined
                      }
                      connections={scopedStates.map((entry) => ({
                        id: entry.host.id,
                        label: new URL(entry.host.origin).host,
                        status: entry.status,
                        ready: canRequest(entry),
                        stalled: entry.feedStalled === true,
                        error: entry.error,
                        onRetry: () => {
                          connection.retry(entry.host);
                        },
                      }))}
                      allowGlobalActions={allowGlobalActions}
                      pairing={
                        phase === 'pairing' ? (
                          <ConnectFirst {...(savedHost ? { restore: { onRestore: restore, busy: restoring } } : {})} />
                        ) : undefined
                      }
                    />
                  )}
                </Tab.Screen>
                <Tab.Screen name="Settings">
                  {() => (
                    <TabPage title={t('native.app.tab.settings', 'Settings')} hostMenu={hostMenu}>
                      {offline ? (
                        <>
                          <Button variant="outline" onPress={() => navigation.navigate('SettingsAccount')}>
                            {t('native.settings.account', 'Account')}
                          </Button>
                          <ConnectFirst
                            {...(savedHost
                              ? { restore: { onRestore: restore, busy: restoring || phase === 'reconnecting' } }
                              : {})}
                          />
                        </>
                      ) : (
                        <SettingsRoute
                          allowGlobalActions={allowGlobalActions}
                          notices={pluginCompatibilityNotices(scopedStates)}
                          {...(settingsHost === undefined ? {} : { settingsHost, computer: settingsHost })}
                          {...(settingsComputers ? { computers: settingsComputers } : {})}
                          phoneOnly={multi && scope === undefined}
                          onChooseComputer={setHostChoice}
                          cloud={
                            (multi ? scope : soleHost) !== undefined && isCloudHost((multi ? scope : soleHost)!.host)
                          }
                          hostAddress={savedHost ? hostDisplayName(savedHost) : ''}
                          {...(settingsError === undefined ? {} : { error: settingsError })}
                          onOpenComputer={() => {
                            if (savedHost) navigation.navigate('ComputerDetail', { id: savedHost.id });
                          }}
                        />
                      )}
                    </TabPage>
                  )}
                </Tab.Screen>
              </Tab.Navigator>
            )}
          </Stack.Screen>
          <Stack.Screen name="HomeBlocker" options={{ title: t('native.orgChart.reviewRequest', 'Review request') }}>
            {({ route }) => <HomeBlockerRoute {...route.params} hostStates={hostStates} />}
          </Stack.Screen>
          <Stack.Screen
            name="OrgChart"
            options={{ title: t('native.orgChart.title', 'Organization chart'), headerTitle: '' }}
          >
            {({ route, navigation: stack }) => (
              <OrgChartScreen
                hosts={hostStates}
                openActionTarget={(hostId, ref) => pushAssistantAction(stack, hostStates, hostId, ref)}
                selection={route.params ?? {}}
                openWorkspace={(workspaceId) =>
                  stack.navigate('Workspace', {
                    workspaceId,
                    title: workspacesStore.state.byId[workspaceId]?.name || t('native.app.workspace', 'Workspace'),
                  })
                }
                openSession={(sessionId) =>
                  stack.navigate('Session', {
                    sessionId,
                    title: sessionsStore.state.byId[sessionId]?.summary.name || t('native.app.session', 'Session'),
                  })
                }
                retryHost={async (host) => {
                  await connection.current()?.connect(host);
                }}
                wakeSession={wakeSession}
              />
            )}
          </Stack.Screen>
          <Stack.Screen name="Hosts" options={{ title: t('native.app.screen.hosts', 'Hosts') }}>
            {() => (
              <HostsRoute
                states={hostStates}
                manager={connection.current}
                onAdd={() => navigation.navigate('AddHost')}
                onLink={() => navigation.navigate('LinkHosts')}
                onComputerDetail={(id) => navigation.navigate('ComputerDetail', { id })}
              />
            )}
          </Stack.Screen>
          <Stack.Screen name="ComputerDetail" options={{ title: t('native.app.screen.computer', 'Computer') }}>
            {({ route }) => (
              <HostsRoute
                states={hostStates}
                manager={connection.current}
                onAdd={() => navigation.navigate('AddHost')}
                onLink={() => navigation.navigate('LinkHosts')}
                initialDetail={route.params.id}
                onDone={() => navigation.goBack()}
              />
            )}
          </Stack.Screen>
          <Stack.Screen
            name="AddHost"
            layout={surfaceLayout}
            options={{ title: t('native.app.screen.addHost', 'Add host') }}
          >
            {() => (
              <AddHostRoute
                finishing={commitLocked}
                connect={{
                  onPair: pairing.pair,
                  busy: pairingBusy,
                  ...(pairingBusy && progress ? { progress } : {}),
                  error: pairingError,
                  errorNeedsCloud: pairingNeedsCloud,
                  onUseCloud: () => navigation.navigate('SettingsAccount'),
                  onCancel: pairing.cancel,
                }}
                onLeave={pairing.cancel}
              />
            )}
          </Stack.Screen>
          <Stack.Screen name="LinkHosts" options={{ title: t('native.app.screen.linkHosts', 'Link hosts') }}>
            {() => <LinkHostsRoute states={hostStates} onDone={() => navigation.goBack()} />}
          </Stack.Screen>
          <Stack.Screen name="HomeAttention" options={{ headerShown: false }}>
            {() => (
              <HomeAttentionRoute
                runtime={phase === 'ready' ? homeRuntime : undefined}
                hostId={savedHost?.id}
                hostStates={scopedStates}
                multi={multi}
              />
            )}
          </Stack.Screen>
          <Stack.Screen
            name="Page"
            options={({ route }) => ({
              title: route.params.title,
              headerBackTitle:
                route.params.pageItemId === undefined
                  ? t('native.app.tab.home', 'Home')
                  : t('native.app.back.conversation', 'Conversation'),
            })}
          >
            {({ route }) => (
              <PluginPageRoute
                pageId={route.params.pageId}
                workspaceId={route.params.workspaceId}
                pageItemId={route.params.pageItemId}
                pageTab={route.params.pageTab}
                combinedHostIds={route.params.combinedHostIds}
                hostStates={hostStates}
              />
            )}
          </Stack.Screen>
          <Stack.Screen
            name="Workspace"
            getId={({ params }) => params.workspaceId}
            options={({ route }) => ({ title: route.params.title })}
          >
            {({ route }) => (
              <WorkspaceRoute
                workspaceId={route.params.workspaceId}
                hostStates={hostStates}
                onReconnect={(saved) =>
                  void connection
                    .current()
                    ?.connect(saved)
                    .catch((error: unknown) =>
                      nativeLogger.warn('Workspace host did not reconnect:', messageOf(error, 'unreachable')),
                    )
                }
              />
            )}
          </Stack.Screen>
          <Stack.Screen name="CalendarDetail" options={{ title: t('native.app.screen.eventDetails', 'Event details') }}>
            {({ route }) => (
              <PluginPageRoute
                pageId={route.params.pageId}
                hostStates={hostStates}
                workspaceId={route.params.workspaceId}
                detailEventId={route.params.eventId}
              />
            )}
          </Stack.Screen>
          <Stack.Screen
            name="ProviderApproval"
            options={{ title: t('native.app.screen.approveProvider', 'Approve provider') }}
          >
            {({ route }) => (
              <WorkspaceProvidersSection
                workspaceId={route.params.workspaceId}
                approvalCandidate={route.params.candidate}
              />
            )}
          </Stack.Screen>
          <Stack.Screen
            name="Session"
            getId={({ params }) => params.sessionId}
            // The whole-screen back swipe would pop the session mid-drag on an Author canvas; the edge swipe stays.
            options={{ headerShown: false, fullScreenGestureEnabled: false }}
          >
            {(props) => {
              const sessionId = props?.route?.params?.sessionId;
              const ownerId = sessionId ? splitHostId(sessionId)?.hostId : undefined;
              const owner = ownerId === undefined ? soleHost : hostStates.find(({ host }) => host.id === ownerId);
              const listed = owner?.status === 'connected';
              const sessionOffline =
                phase === 'pairing' && savedHost
                  ? { onRestore: restore, restoring }
                  : owner !== undefined && (owner.feedStalled === true || owner.status === 'disconnected')
                    ? {
                        onRestore: () => {
                          connection.retry(owner.host);
                        },
                      }
                    : undefined;
              return (
                <SessionRoute
                  associated={Boolean(owner?.host.person)}
                  draftPartition={
                    owner && !owner.admissionLost && owner.via !== 'cloud'
                      ? isCloudHost(owner.host)
                        ? JSON.stringify([
                            owner.host.computer ? 'relay' : 'cloud',
                            owner.host.person.issuer,
                            owner.host.person.subject,
                            owner.host.networkId,
                            owner.host.computer?.hostId,
                            owner.host.computer?.generation,
                          ])
                        : JSON.stringify([
                            'paired',
                            owner.host.person?.issuer,
                            owner.host.person?.subject,
                            owner.host.signer.publicKey,
                            owner.host.trustedDeviceId,
                          ])
                      : undefined
                  }
                  orgId={owner && isCloudHost(owner.host) ? owner.host.networkId : undefined}
                  runtime={owner?.runtime}
                  {...props}
                  nativeHost={nativeHost}
                  nativeAudio={nativeAudio}
                  composer={composer}
                  // The same rule as the Sessions tab: a list across several computers is the phone's own.
                  phoneTemplate={multi && scopedStates.length !== 1}
                  listed={listed}
                  noticeRevoked={!owner || owner.admissionLost}
                  hostLabel={owner ? hostDisplayName(owner.host) : undefined}
                  nativeRealtime={nativeRealtime}
                  runNativeVoice={runNativeVoice}
                  allowGlobalActions={allowGlobalActions}
                  onFocus={focusSession}
                  onOpenHome={(options) => {
                    const targetHostId = options?.hostId ?? ownerId;
                    if (
                      multi &&
                      targetHostId !== undefined &&
                      hostStates.some(({ host }) => host.id === targetHostId)
                    ) {
                      setHostChoice(targetHostId);
                    }
                  }}
                  onWake={wakeSession}
                  searchFiles={searchFiles}
                  onRetryActivity={(target) => connection.current()?.forSession(target)?.retryActivity(target)}
                  {...(sessionOffline ? { offline: sessionOffline } : {})}
                />
              );
            }}
          </Stack.Screen>
          <Stack.Screen
            name="SettingsTeam"
            options={{ title: t('native.settings.team', 'Team'), headerBackTitle: settingsBack() }}
          >
            {({ navigation: screen }) => (
              <TeamRoute
                hostStates={hostStates}
                onOpenSession={(sessionId, title) => screen.navigate('Session', { sessionId, title })}
                onLeft={(issuer) => {
                  // The team is gone from this phone: forget its Po Cloud host, then ask for another team.
                  clearCached(HOSTED_TEAM_KEY);
                  void forgetCloud(issuer).finally(() => screen.replace('SettingsAccount'));
                }}
              />
            )}
          </Stack.Screen>
          {SHARED_ACCESS_ENABLED ? (
            <>
              <Stack.Screen name="Invitation" options={{ title: t('native.shared.invite', 'Team invitation') }}>
                {({ navigation: screen }) => (
                  <AccountRoute
                    key={invitation}
                    stack={screen}
                    sharedAccess
                    invitation={invitation}
                    onScan={() => navigation.navigate('AddHost')}
                    onUseCloud={connectCloud}
                    onForgetCloud={forgetCloud}
                    onChooseHost={(host, team) => screen.replace('CloudHosts', { id: host.id, team })}
                  />
                )}
              </Stack.Screen>
              <Stack.Screen name="ConnectionEnded" options={{ title: '', gestureEnabled: false }}>
                {() => (
                  <ConnectionEnded
                    onChoose={() =>
                      navigation.resetRoot({ index: 1, routes: [{ name: 'Tabs' }, { name: 'SettingsAccount' }] })
                    }
                  />
                )}
              </Stack.Screen>
              <Stack.Screen name="CloudHosts" options={{ title: t('native.settings.account', 'Account') }}>
                {({ route, navigation: screen }) => {
                  const cloud = hostStates.find((row) => row.host.id === route.params.id)?.host;
                  if (!cloud || !isCloudHost(cloud) || cloud.computer)
                    return <ConnectionEnded onChoose={() => screen.replace('SettingsAccount')} />;
                  return (
                    <HostPicker
                      cloud={cloud}
                      team={route.params.team}
                      onSelect={async (host) => {
                        const manager = connection.current();
                        if (!manager) return;
                        if (!host.computer) {
                          setHostChoice(cloud.id);
                          navigation.navigate('Tabs', { screen: 'Sessions' });
                          return;
                        }
                        const generation = accountGeneration.state;
                        const valid = await probeCloudComputer(host);
                        if (
                          !valid ||
                          generation !== accountGeneration.state ||
                          !screen.isFocused() ||
                          manager !== connection.current() ||
                          !manager.snapshot().some((row) => row.host.id === cloud.id && !row.sessionExpired)
                        )
                          throw new Error('Stale admission');
                        const existing = manager.snapshot().find((row) => row.host.id === host.id);
                        if (existing) {
                          const previous = isCloudHost(existing.host) && existing.host.computer;
                          if (
                            !previous ||
                            previous.generation !== host.computer.generation ||
                            previous.grantEpoch !== host.computer.grantEpoch
                          )
                            throw new Error('Admission changed');
                        } else if (!(await manager.connect(host))) throw new Error('Access unavailable');
                        if (!screen.isFocused() || generation !== accountGeneration.state) return;
                        setHostChoice(host.id);
                        screen.push('SelectedSessions', { id: host.id });
                      }}
                    />
                  );
                }}
              </Stack.Screen>
              <Stack.Screen name="SelectedSessions" options={{ title: '' }}>
                {({ route, navigation: screen }) => {
                  const entry = hostStates.find((row) => row.host.id === route.params.id);
                  const host = entry?.host;
                  if (!host || !isCloudHost(host) || !host.computer)
                    return <ConnectionEnded onChoose={() => screen.replace('SettingsAccount')} />;
                  return (
                    <SelectedSessions
                      host={host}
                      connected={entry?.status === 'connected'}
                      permissions={!!route.params.permissions}
                      onPermissions={() => screen.push('SelectedSessions', { id: host.id, permissions: true })}
                      onDisconnect={() => connection.current()?.disconnectPhone(host) ?? Promise.resolve(false)}
                      onOpen={(sessionId) => {
                        const session = sessionsStore.state.byId[sessionId];
                        if (session && splitHostId(sessionId)?.hostId === host.id)
                          screen.push('Session', {
                            sessionId,
                            title: session.summary.name || t('native.app.session', 'Session'),
                          });
                      }}
                    />
                  );
                }}
              </Stack.Screen>
            </>
          ) : null}
          <Stack.Screen
            name="SettingsAccount"
            options={{ title: t('native.settings.account', 'Account'), headerBackTitle: settingsBack() }}
          >
            {({ navigation: screen }) => (
              <AccountRoute
                stack={screen}
                sharedAccess={SHARED_ACCESS_ENABLED}
                onChooseHost={(host, team) => navigation.navigate('CloudHosts', { id: host.id, team })}
                onScan={() => navigation.navigate('AddHost')}
                onUseCloud={connectCloud}
                onForgetCloud={forgetCloud}
              />
            )}
          </Stack.Screen>
          {/* Settings sections push over the tabs with a native back button named for the list they came from. */}
          <Stack.Screen
            name="SettingsDevices"
            component={DevicesRoute}
            options={{
              title: t('native.settings.deviceNames', 'Connected devices'),
              headerBackTitle: settingsBack(),
            }}
          />
          <Stack.Screen
            name="SettingsProviders"
            component={ProvidersRoute}
            options={{
              title: t('native.settings.providers', 'Providers'),
              headerBackTitle: settingsBack(),
              headerBackButtonDisplayMode: 'default',
            }}
          />
          <Stack.Screen
            name="SettingsMcp"
            component={McpServersRoute}
            options={{
              title: t('native.settings.mcpServers', 'MCP servers'),
              headerBackTitle: settingsBack(),
              headerBackButtonDisplayMode: 'default',
            }}
          />
          <Stack.Screen
            name="SettingsRemote"
            component={RemoteControlRoute}
            options={{
              title: t('native.settings.remoteControl', 'Remote control'),
              headerBackTitle: settingsBack(),
              headerBackButtonDisplayMode: 'default',
            }}
          />
          <Stack.Screen
            name="SettingsWorkspaces"
            options={{
              title: t('native.settings.workspaces', 'Workspaces'),
              headerBackTitle: settingsBack(),
              headerBackButtonDisplayMode: 'default',
            }}
          >
            {(props) => <WorkspaceSettingsRoute {...props} hostStates={hostStates} />}
          </Stack.Screen>
          <Stack.Screen
            name="SettingsNotifications"
            options={{
              title: t('native.settings.notifications', 'Notifications'),
              headerBackTitle: settingsBack(),
              headerBackButtonDisplayMode: 'default',
            }}
          >
            {() => <NotificationsRoute states={hostStates} />}
          </Stack.Screen>
          <Stack.Screen
            name="SettingsUpdates"
            options={{
              title: t('native.settings.updates', 'App updates'),
              headerBackTitle: settingsBack(),
              headerBackButtonDisplayMode: 'default',
            }}
          >
            {() => <UpdatesRoute states={hostStates} />}
          </Stack.Screen>
          <Stack.Screen
            name="SettingsAppearance"
            component={AppearanceRoute}
            options={{
              title: t('native.settings.appearance', 'Appearance'),
              headerBackTitle: settingsBack(),
              headerBackButtonDisplayMode: 'default',
            }}
          />
          <Stack.Screen
            name="SettingsLanguage"
            component={LanguageRoute}
            options={{
              title: t('native.settings.language', 'Language'),
              headerBackTitle: settingsBack(),
              headerBackButtonDisplayMode: 'default',
            }}
          />
          <Stack.Screen
            name="SettingsPanel"
            component={SettingsPanelRoute}
            options={({ route }) => ({
              title: (() => {
                const panel = webPluginRegistryForHost(route.params.hostId)
                  .pluginSettingsPanels()
                  .find((entry) => entry.id === canonicalSettingsSection(route.params.id));
                return panel ? settingsContributionCopy(panel, 'settingsPanels').label : route.params.title;
              })(),
              headerBackTitle: settingsBack(),
              headerBackButtonDisplayMode: 'default',
            })}
          />
          <Stack.Screen
            name="SettingsImages"
            component={ImagesRoute}
            options={{
              title: t('native.settings.images', 'Images'),
              headerBackTitle: settingsBack(),
              headerBackButtonDisplayMode: 'default',
            }}
          />
          <Stack.Screen
            name="SettingsPlugins"
            component={PluginsRoute}
            getId={({ params }) => JSON.stringify([params?.hostId, params?.workspace?.workspaceId])}
            options={{
              title: t('native.settings.plugins', 'Plugins'),
              headerBackTitle: settingsBack(),
              headerBackButtonDisplayMode: 'default',
            }}
          />
          <Stack.Screen
            name="SettingsPlugin"
            component={PluginRoute}
            options={({ route }) => ({
              title: route.params.title,
              headerBackTitle: t('native.settings.plugins', 'Plugins'),
              headerBackButtonDisplayMode: 'default',
            })}
          />
          <Stack.Screen
            name="SettingsPresets"
            component={PresetsRoute}
            getId={({ params }) => params?.hostId ?? 'current'}
            options={{
              title: t('native.app.screen.presets', 'Presets'),
              headerBackTitle: t('native.common.back', 'Back'),
              headerBackButtonDisplayMode: 'default',
            }}
          />
          <Stack.Screen
            name="SettingsMetrics"
            component={MetricsRoute}
            options={{
              title: t('native.settings.metrics', 'Metrics'),
              headerBackTitle: settingsBack(),
              headerBackButtonDisplayMode: 'default',
            }}
          />
          <Stack.Screen
            name="SettingsSection"
            component={ContributedSectionRoute}
            options={({ route }) => ({
              title: route.params.title,
              headerBackTitle: route.params.workspace ? workspacesBack() : settingsBack(),
              headerBackButtonDisplayMode: 'default',
            })}
          />
          {/* A workspace's pages push over the Workspaces list, so their back button names it. */}
          <Stack.Screen
            name="SettingsWorkspaceDefaults"
            component={WorkspaceDefaultsRoute}
            options={({ route }) => ({
              title: route.params.title,
              headerBackTitle: workspacesBack(),
              headerBackButtonDisplayMode: 'default',
            })}
          />
          <Stack.Screen
            name="SettingsWorkspaceGit"
            component={WorkspaceGitRoute}
            options={({ route }) => ({
              title: route.params.title,
              headerBackTitle: workspacesBack(),
              headerBackButtonDisplayMode: 'default',
            })}
          />
          <Stack.Screen
            name="SettingsWorkspaceMcp"
            component={WorkspaceMcpRoute}
            options={({ route }) => ({
              title: route.params.title,
              headerBackTitle: workspacesBack(),
              headerBackButtonDisplayMode: 'default',
            })}
          />
        </Stack.Navigator>
        <HostDrawerRoute
          open={drawerOpen}
          onClose={overlays.closeDrawer}
          hostStates={hostStates}
          {...(scope ? { scope: scope.host.id } : {})}
          onScope={setHostChoice}
          onAdd={() => navigation.navigate('AddHost')}
          onManage={() => navigation.navigate('Hosts')}
          onOpenPage={(route) => navigation.navigate('Page', route)}
          onOpenTeam={() => navigation.navigate('SettingsTeam')}
        />
      </HostPluginProviders>
    </NavigationContainer>
  );
}
