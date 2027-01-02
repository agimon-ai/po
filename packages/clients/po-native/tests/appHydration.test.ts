import * as SecureStore from 'expo-secure-store';
import { cloneElement, isValidElement, type ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/app/useNativeCollaboration', () => ({ useNativeCollaboration: () => undefined }));

const fake = vi.hoisted(() => ({
  settingsPanelSlot: vi.fn(),
  focused: true,
  cursor: 0,
  values: [] as unknown[],
  effects: [] as Array<{ run: () => void | (() => void); deps?: readonly unknown[]; cleanup?: () => void }>,
  pending: [] as number[],
  current: vi.fn(),
  load: vi.fn(),
  record: vi.fn(),
  connect: vi.fn(),
  pauseReconnects: vi.fn(),
  resumeReconnects: vi.fn(),
  retryDisconnectedComputers: vi.fn(),
  rescan: vi.fn(),
  link: undefined as undefined | ((event: { url: string }) => void),
  forget: vi.fn(),
  close: vi.fn(),
  open: vi.fn(),
  forSession: vi.fn(),
  presenter: vi.fn(),
  routing: vi.fn(),
  stopRouting: vi.fn(),
  navigate: vi.fn(),
  goBack: vi.fn(),
  renderRegion: vi.fn((_slot: string, inner: unknown) => inner),
  renderFilePreview: vi.fn(),
  renderMediaPreview: vi.fn(),
  nativeSaveFile: vi.fn(),
  renewGrants: vi.fn(async () => undefined),
  evictions: vi.fn(async (_manager: unknown) => undefined),
  template: vi.fn(() => 'templateSessions'),
  panels: new Map<string, Array<{ id: string; pluginId: string; label: string; detail: string; component?: string }>>(),
  workspaceTiles: new Map<
    string,
    Array<{ pluginId: string; id: string; component: string; data: { title: string } }>
  >(),
  pages: new Map<string, Array<{ id: string; pluginId: string; component: string }>>(),
  workspaces: {
    state: { byId: {} as Record<string, { id: string; name: string; root: string; available?: boolean }> },
  },
  layers: undefined as unknown[] | undefined,
  installed: new Map<string, Array<{ id: string; packageName?: string }>>(),
  sections: new Map<
    string,
    Array<{ id: string; pluginId: string; label: string; detail: string; pluginPage: string }>
  >(),
  market: {} as Record<string, unknown>,
  marketUsed: vi.fn(),
  panelRequest: vi.fn(async (_hostId: string, _input: unknown, _init?: unknown) => Response.json({ ok: true })),
  upsertWorkspace: vi.fn(),
  upsertSession: vi.fn(),
  setGroups: vi.fn(),
  createGeneral: vi.fn(),
  addCoordinator: vi.fn(),
  cloudHosts: [] as unknown[],
  previewCloud: vi.fn(),
  createCloud: vi.fn(),
  deleteCloud: vi.fn(),
  stopSession: vi.fn(),
  removed: vi.fn(),
  waitForSession: vi.fn(async () => true),
  admitWorkspace: vi.fn(),
  admitDeclaredWorkspaces: vi.fn(),
  discoverWorkspaces: vi.fn(),
  searchDirectories: vi.fn(async () => []),
  listDirectory: vi.fn(async () => ({ path: '/', directories: [] })),
  renameGroup: vi.fn(async (_from: string, _to: string, _hostId?: string) => undefined),
  deleteGroup: vi.fn(async (_name: string, _hostId?: string) => undefined),
  store: {
    subscribe: () => ({ unsubscribe: vi.fn() }),
    state: {
      activeId: null as string | null,
      byId: {} as Record<string, unknown>,
      order: [] as string[],
      updateRequired: false,
    },
  },
  evictStores: vi.fn(() => [] as string[]),
  foreground: undefined as ((state: string) => void) | undefined,
  removeForeground: vi.fn(),
  networkChanged: undefined as ((state: { isConnected: boolean }) => void) | undefined,
  removeNetworkListener: vi.fn(),
  options: undefined as unknown as {
    changed(states: unknown[]): void;
    activity(host: string, owner: string, state: unknown): void;
  },
  states: [] as unknown[],
  railEntries: new Map<string, Record<string, unknown>>(),
  railWorkspaces: [] as { sessions: Record<string, unknown>[] }[],
  transientTabs: new Map<string, Array<{ id: string; label: string; targetSessionId?: string; panel: unknown }>>(),
  holdSessionChannels: vi.fn(),
  releaseSessionChannels: vi.fn(),
  summaries: new Map(),
  homeResult: {
    workspaces: [] as unknown[],
    refresh: vi.fn(async () => undefined),
    reads: [] as unknown[],
    sessions: [] as unknown[],
  },
  focusEffects: [] as Array<() => void | (() => void)>,
}));

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => {
    const index = fake.cursor++;
    if (!(index in fake.values)) fake.values[index] = typeof initial === 'function' ? initial() : initial;
    return [
      fake.values[index],
      (next: unknown) => {
        fake.values[index] = typeof next === 'function' ? next(fake.values[index]) : next;
      },
    ];
  },
  useRef: (initial: unknown) => {
    const index = fake.cursor++;
    return fake.values[index] ?? (fake.values[index] = { current: initial });
  },
  useCallback: (callback: unknown) => callback,
  useContext: (context: { _currentValue: unknown }) => context._currentValue,
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
  useMemo: (fn: () => unknown) => fn(),
  useEffect: (run: () => void | (() => void), deps?: readonly unknown[]) => {
    const index = fake.cursor++;
    const previous = fake.effects[index];
    if (!previous || !deps || deps.some((value, i) => value !== previous.deps?.[i])) {
      previous?.cleanup?.();
      fake.effects[index] = { run, deps };
      fake.pending.push(index);
    }
  },
  useLayoutEffect: (run: () => void | (() => void)) => {
    run();
  },
}));
vi.mock('../src/app/AccountRoute', () => ({ AccountRoute: 'accountRoute' }));
vi.mock('../src/app/SessionSharingRoute', () => ({ SessionSharingRoute: 'sessionSharingRoute' }));
vi.mock('../src/app/GrantNotices', () => ({ GrantNotices: 'grantNotices', SignInAskWhenSignedOut: 'signInAsk' }));
vi.mock('../src/app/NotificationAskWhenOff', () => ({ NotificationAskWhenOff: 'notificationAsk' }));
vi.mock('../src/services/accountClient', () => ({
  accountGeneration: { state: 0, subscribe: () => ({ unsubscribe: vi.fn() }) },
  renewGrantsOnOpen: fake.renewGrants,
}));
vi.mock('../src/services/apiTransport', () => ({
  apiTransportForHost: (hostId: string) => (input: unknown, init?: unknown) => fake.panelRequest(hostId, input, init),
  transportForHost: (hostId: string) => (input: unknown, init?: unknown) => fake.panelRequest(hostId, input, init),
}));
vi.mock('../src/app/HostsRoutes', () => ({
  applyAccountEvictions: fake.evictions,
  computerStatus: (status: string) =>
    status === 'connected'
      ? 'Online'
      : status === 'connecting'
        ? 'Connecting'
        : status === 'update_required'
          ? 'Needs update'
          : 'Offline',
  HostsRoute: 'hostsRoute',
  AddHostRoute: 'addHostRoute',
  LinkHostsRoute: 'linkHostsRoute',
}));
vi.mock('../src/app/liveRuntime', () => ({ bindAppVoice: () => () => {} }));
vi.mock('../src/app/hostRuntimes', () => ({
  canRequest: (state: { status: string; httpReady?: true }) =>
    state.status === 'connected' || (state.status === 'connecting' && state.httpReady === true),
  createHostRuntimes: (options: typeof fake.options) => {
    fake.options = options;
    return {
      connect: fake.connect,
      retryDisconnectedComputers: fake.retryDisconnectedComputers,
      rescan: fake.rescan,
      forget: fake.forget,
      close: fake.close,
      open: fake.open,
      forSession: fake.forSession,
      snapshot: () => fake.states,
    };
  },
}));
vi.mock('../src/services/deviceTrust', () => ({
  loadHosts: fake.load,
  loadHost: fake.record,
  currentSession: fake.current,
  hostDisplayName: (host: { displayName?: string; origin: string }) =>
    host.displayName ?? new URL(host.origin).hostname,
}));
vi.mock('../src/services/cloudHosts', () => ({
  loadCloudHosts: async () => fake.cloudHosts,
  isCloudHost: (host: { kind?: string }) => host.kind === 'cloud',
}));
vi.mock('../src/app/cloudRuntime', () => ({
  previewCloudSession: fake.previewCloud,
  createCloudSession: fake.createCloud,
  deleteCloudSession: fake.deleteCloud,
}));
vi.mock('../src/services/nativePush', () => ({
  startNativePushRouting: fake.routing,
  setNativeForegroundBannerPresenter: fake.presenter,
  isNativeTargetVisible: () => false,
  setNativeVisibleTarget: vi.fn(),
}));
vi.mock('@react-navigation/native', () => ({
  NavigationContainer: 'navigation',
  useNavigation: () => ({ navigate: fake.navigate, push: fake.navigate, goBack: fake.goBack, setParams: vi.fn() }),
  useIsFocused: () => fake.focused,
  useFocusEffect: (effect: () => void | (() => void)) => {
    fake.focusEffects.push(effect);
  },
  createNavigationContainerRef: () => ({ navigate: fake.navigate }),
  DarkTheme: {},
  DefaultTheme: {},
}));
vi.mock('@react-navigation/native-stack', () => ({
  createNativeStackNavigator: () => ({ Navigator: 'stack', Screen: 'screen' }),
}));
vi.mock('@react-navigation/bottom-tabs', () => ({
  createBottomTabNavigator: () => ({ Navigator: 'tabs', Screen: 'tab' }),
}));
vi.mock('@react-navigation/elements', () => ({}));
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1,
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => undefined),
  deleteItemAsync: vi.fn(async () => undefined),
}));
vi.mock('expo-network', () => ({
  addNetworkStateListener(listener: (state: { isConnected: boolean }) => void) {
    fake.networkChanged = listener;
    return { remove: fake.removeNetworkListener };
  },
}));
vi.mock('@tanstack/react-store', async (original) => ({
  ...(await original<typeof import('@tanstack/react-store')>()),
  useStore: (store: { state: unknown }, select?: (state: unknown) => unknown) =>
    select ? select(store.state) : store.state,
}));
vi.mock('react-native', () => ({
  Image: { resolveAssetSource: (uri: string) => ({ uri }) },
  Alert: { alert: vi.fn() },
  Pressable: 'pressable',
  Text: 'text',
  View: 'view',
  Linking: {
    getInitialURL: vi.fn(async () => null),
    addEventListener: vi.fn((_type: string, listener: (event: { url: string }) => void) => {
      fake.link = listener;
      return { remove: vi.fn() };
    }),
  },
  AppState: {
    currentState: 'active',
    addEventListener: (_event: string, listener: (state: string) => void) => {
      fake.foreground = listener;
      return { remove: fake.removeForeground };
    },
  },
}));
vi.mock('react-native-unistyles', () => ({
  StyleSheet: { create: () => ({ headerStatus: () => ({}) }) },
  useUnistyles: () => ({ theme: { colors: {} }, rt: {} }),
}));
vi.mock('react-native-keyboard-controller', () => ({
  KeyboardAvoidingView: 'keyboard',
  KeyboardProvider: 'keyboardProvider',
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaProvider: 'safe' }));
vi.mock('react-native-quick-crypto', () => ({ randomBytes: vi.fn() }));
vi.mock('@agimon-ai/po-core/native', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agimon-ai/po-core/native')>();
  return { ...actual, useT: () => actual.t };
});
vi.mock('@agimon-ai/po-native-components', () => ({
  Badge: 'badge',
  LiveDuration: 'liveDuration',
  InfoStrip: 'infoStrip',
  Button: 'button',
  ComputerRow: 'computerRow',
  HomeIcon: 'homeIcon',
  GearIcon: 'gearIcon',
  MessageIcon: 'messageIcon',
  PoNativeProvider: 'provider',
  EmptyState: 'empty',
  Spinner: 'spinner',
  PlusIcon: 'plusIcon',
  Sheet: 'sheet',
  SheetContent: 'sheetContent',
  SheetHeader: 'sheetHeader',
  SheetTitle: 'sheetTitle',
  SheetBody: 'sheetBody',
}));
vi.mock('@agimon-ai/po-web-dashboard/core', async () => ({
  useHomeTabs: () => [],
  ...(await import('../../../core/po-web-dashboard/src/web/lib/homeTabs')),
  pauseReconnects: fake.pauseReconnects,
  resumeReconnects: fake.resumeReconnects,
  configureOfflineOutboxStorage: async () => undefined,
  purgeOutboxForAuthority: async () => undefined,
  resolveBackdrop: () => undefined,
  ...(await import('../../../core/po-web-dashboard/src/web/lib/assistantIdentity')),
  ...(await import('../../../core/po-web-dashboard/src/web/lib/homeApps')),
  ...(await import('../../../core/po-web-dashboard/src/web/lib/draftHandoff')),
  ...(await import('../../../core/po-web-dashboard/src/web/stores/inAppNoticeStore')),
  ...(await import('../../../core/po-web-dashboard/src/web/lib/catalogEntries')),
  ...(await import('../../../core/po-web-dashboard/src/web/lib/sessionAvatarController')),
  canonicalSettingsSection: (id: string) => id,
  isVaultEnvironmentId: (id: string) => id === 'work',
  settingsPanelSlot: fake.settingsPanelSlot,
  sessionsStore: fake.store,
  useHostRailSummaries: vi.fn(),
  railSummaries: { state: fake.summaries },
  workspacesStore: fake.workspaces,
  webPluginRegistryRevision: () => 0,
  ToolRendererBoundary: 'ToolRendererBoundary',
  HOST_SLOTS: { page: 'page', onboardingRegion: 'onboarding-region', accountRegion: 'account-region' },
  renderRegion: fake.renderRegion,
  applyWorkspaceUpsert: fake.upsertWorkspace,
  applySessionUpsert: fake.upsertSession,
  applySessionRemoved: fake.removed,
  waitForSession: fake.waitForSession,
  assistantCoordinatorBlocked: () => undefined,
  homeActivity: () => ({ attention: [], running: [], earlier: [] }),
  buildPinnedRailSessions: () => [],
  useNoSessions: () => false,
  STARTER_POS: [],
  sessionToolRenderer: vi.fn(),
  useFileLinks: () => () => undefined,
  useRailEntries: () => fake.store.state.byId,
  useRailEntry: (id: string) => fake.railEntries.get(id),
  railSessionStatus: (entry: { status?: string; clock?: { label: string; since: number } }) => ({
    status: entry.status ?? 'running',
    clock: entry.clock ?? { label: 'Running', since: 1_000 },
  }),
  holdSessionChannels: (id: string) => {
    fake.holdSessionChannels(id);
    return () => fake.releaseSessionChannels(id);
  },
  useTransientTabs: (id: string) => fake.transientTabs.get(id) ?? [],
  dropTransientTabs: vi.fn(),
  webTabs: () => [],
  useActivityBusy: () => 0,
  useActivityAttention: () => ({ waitingCount: 0, actionableGroups: [] }),
  crewPortrait: () => ({ name: 'Po' }),
  sessionStoreFor: () => ({ state: { entries: [], statuses: {}, editorTextRequest: null } }),
  sessionModes: { active: () => [], subscribe: () => () => undefined },
  setPendingNoticeFocus: vi.fn(),
  openTransientTab: vi.fn(),
  setTransientTabSession: vi.fn(),
  closeTransientTab: vi.fn(),
  splitHostId: (id: string) =>
    id.includes('/') ? { hostId: id.slice(0, id.indexOf('/')), localId: id.slice(id.indexOf('/') + 1) } : undefined,
  qualifyHostId: (host: string, local: string) => (local.startsWith(`${host}/`) ? local : `${host}/${local}`),
  setUiTraceSink: () => undefined,
  evictUnheldSessionStores: fake.evictStores,
  heldSessionChannels: { state: new Map() },
  heldVoiceSessions: { state: new Map() },
  heldThreads: () => [],
  transientTabsStore: { state: {} },
  traceStore: <S>(_name: string, store: S) => store,
  useRenderTrace: () => undefined,
  subscribeWebPluginRegistry: () => () => {},
  hostPluginProviders: () => [],
  pluginSettingsPanels: () => [],
  installedWebPlugins: () => [],
  webPluginRegistryForHost: (hostId: string) => ({
    installedWebPlugins: () => fake.installed.get(hostId) ?? [],
    pluginSettingsPanels: () => fake.panels.get(hostId) ?? [],
    hostSlotFills: (slot: string) => fake.pages.get(`${hostId}:${slot}`) ?? [],
    workspaceSlotFills: (workspaceId: string, slot: string) => fake.pages.get(`${hostId}:${workspaceId}:${slot}`) ?? [],
    dashboardTileFills: ({ workspaceId }: { workspaceId: string }) =>
      fake.workspaceTiles.get(`${hostId}:${workspaceId}`) ?? [],
  }),
}));
vi.mock('../src/components/ActivitySheet', () => ({ ActivitySheet: 'activitySheet', useActivityBusy: () => 0 }));
vi.mock('../src/components/richActivity/createRichActivityRenderers', () => ({
  createRichActivityRenderers: () => ({
    renderFilePreview: fake.renderFilePreview,
    renderMediaPreview: fake.renderMediaPreview,
  }),
  nativeSaveFile: fake.nativeSaveFile,
}));
vi.mock('../src/components/richActivity/McpAppView', () => ({ McpAppView: 'mcpApp' }));
// Hydration owns host routing, not the native media modules loaded by these host seams.
vi.mock('../src/components/richActivity/AuthorMediaHost', () => ({
  NativeAuthorPdfView: 'authorPdf',
  NativeAuthorVideoView: 'authorVideo',
  cropAuthorImage: vi.fn(),
}));
vi.mock('../src/components/richActivity/NativeAuthorCaptureSurface', () => ({
  NativeAuthorCaptureSurface: 'authorCapture',
}));
vi.mock('../src/components/richActivity/NativeAuthorHtmlView', () => ({ NativeAuthorHtmlView: 'authorHtml' }));
vi.mock('../src/components/SessionOptionsSheet', () => ({ SessionOptionsSheet: 'sessionOptionsSheet' }));
vi.mock('../src/components/SessionSheets', () => ({
  CoordinatorProfileSheet: 'coordinatorProfileSheet',
  NewSessionSheet: 'newSessionSheet',
  ResumeSheet: 'resumeSheet',
}));
vi.mock('@agimon-ai/po-native-dashboard', async () => ({
  ...(await import('../../../core/po-native-dashboard/src/screens/transcriptNavigation')),
  childDraftStore: { clear: vi.fn(), clearHost: vi.fn() },
  nativeSlotProps: (sessionId: string | null, _statuses: unknown, _open: unknown, append: unknown, host?: object) => ({
    ...host,
    appendComposerDraft: append,
    sessionId,
  }),
}));
vi.mock('../src/components/TabBar', () => ({}));
vi.mock('../src/components/tabHeader', () => ({}));
vi.mock('../src/screens/AppearanceScreen', () => ({ appearanceLabel: () => 'Match iPhone' }));
vi.mock('../src/screens/ContributedSettingsScreen', () => ({
  settingsContributionCopy: (copy: { label: string; detail: string }) => ({ label: copy.label, detail: copy.detail }),
  useSettingsSections: (scope: string, hostId?: string, workspaceId?: string) =>
    fake.sections.get(`${scope}:${hostId}:${workspaceId}`) ?? [],
  sectionSummary: () => undefined,
}));
vi.mock('../src/screens/GitRemoteScreen', () => ({}));
vi.mock('../src/screens/ImagesScreen', () => ({}));
vi.mock('../src/screens/MetricsScreen', () => ({}));
vi.mock('../src/screens/PluginCatalogScreen', () => ({
  ALL_CATEGORIES: 'All',
  EXTERNAL_CATEGORY: 'From Codex and Claude',
  PluginCatalogScreen: () => null,
}));
vi.mock('../src/screens/PluginDetailScreen', () => ({ PluginDetailScreen: () => null }));
vi.mock('../src/screens/PresetsScreen', () => ({ PresetsScreen: () => null }));
vi.mock('../src/screens/PluginOnboardingScreen', () => ({ PluginOnboardingScreen: () => null }));
vi.mock('../src/screens/usePluginMarketplace', () => ({
  usePluginMarketplace: (hostId: string, label: string | undefined, local: unknown, workspace: boolean) => {
    fake.marketUsed(hostId, label, local, workspace);
    return { builtIns: [], local, ...fake.market };
  },
  useSettingsCatalog: (_hostId: string | undefined, enabled = true) =>
    enabled && fake.layers !== undefined ? { layers: fake.layers } : undefined,
}));
vi.mock('../src/screens/HomeScreen', () => ({ HomeScreen: () => null, HomeMessages: () => null }));
vi.mock('../src/screens/McpServersScreen', () => ({}));
vi.mock('../src/screens/ProvidersScreen', () => ({}));
vi.mock('../src/screens/RemoteControlScreen', () => ({}));
vi.mock('../src/screens/SessionListScreen', () => ({ SessionListScreen: 'fallbackSessions' }));
vi.mock('../src/screens/SettingsScreen', () => ({
  Group: 'group',
  NavRow: 'navRow',
  SectionPage: 'sectionPage',
  SettingsScreen: 'settingsScreen',
  SettingsPanelPage: 'settingsPanelPage',
  sentenceCase: (text: string) => text,
}));
vi.mock('../src/screens/WorkspaceSettingsScreen', () => ({
  WorkspaceSettingsScreen: 'workspaceSettings',
  WorkspaceCoordinationSettings: 'workspaceCoordinationSettings',
}));
vi.mock('../src/screens/WorkspaceScreen', () => ({
  WorkspaceScreen: 'workspaceScreen',
  WorkspaceReportingTile: 'workspaceReportingTile',
}));
vi.mock('../src/services/hostModules', () => ({ hostOwnerKey: () => 'owner' }));
vi.mock('../src/services/hostSnapshots', () => ({
  expoSnapshotStorage: { read: () => undefined, write: () => undefined, remove: () => undefined },
  calendarSnapshots: {},
}));
vi.mock('../src/services/hostActions', () => ({
  createGeneralSession: fake.createGeneral,
  addCoordinator: fake.addCoordinator,
  stopSession: fake.stopSession,
  admitWorkspace: fake.admitWorkspace,
  admitDeclaredWorkspaces: fake.admitDeclaredWorkspaces,
  discoverWorkspaces: fake.discoverWorkspaces,
  searchDirectories: fake.searchDirectories,
  listDirectory: fake.listDirectory,
  renameSessionGroup: fake.renameGroup,
  deleteSessionGroup: fake.deleteGroup,
  setSessionGroups: fake.setGroups,
  uploadSessionAttachment: vi.fn(),
}));
vi.mock('../src/services/nativeRealtime', () => ({
  NativeRealtimeHost: class {
    runVoice = vi.fn();
    close = vi.fn();
  },
}));
vi.mock('../src/services/nativeVoice', () => ({
  createNativeAudioSession: () => ({ close: vi.fn().mockResolvedValue(undefined) }),
}));
vi.mock('../src/services/sessionRuntime', () => ({}));
vi.mock('../src/services/settingsApi', () => ({ readSettingsConfig: async () => ({ error: 'offline' }) }));
vi.mock('../src/app/appearance', () => ({
  loadAppearance: vi.fn(),
  appearanceStore: { state: 'system' },
}));
vi.mock('../src/app/appUpdates', () => ({
  loadAutoUpdates: vi.fn(async () => {}),
  autoUpdatesStore: { state: true },
  setAutoUpdates: vi.fn(),
}));
vi.mock('../src/screens/UpdatesScreen', () => ({ UpdatesScreen: 'updatesScreen' }));
vi.mock('../src/app/locale', () => ({
  loadLocale: vi.fn(),
  localeStore: { state: undefined },
  nativeLocales: () => [],
  setLocalePick: vi.fn(),
}));
vi.mock('../src/app/firstSteps', () => ({
  loadSentFromPhone: vi.fn(),
  loadFirstHomeAt: vi.fn(),
  loadFirstSessionWelcome: vi.fn(),
  firstSessionWelcomeStore: { state: null },
  firstHomeAtStore: { state: null },
  markFirstHomeAt: vi.fn(),
  sentFromPhoneStore: { state: false },
  markSentFromPhone: vi.fn(),
}));
vi.mock('../src/app/otherWorkspaces', () => ({
  loadOtherWorkspacesOpen: vi.fn(),
  otherWorkspacesOpenStore: { state: false },
  setOtherWorkspacesOpen: vi.fn(),
}));
vi.mock('../src/app/sessionView', () => ({
  loadSessionView: vi.fn(),
  sessionViewStore: { state: 'workspaces' },
  setSessionView: vi.fn(),
}));
vi.mock('../src/app/sessionPins', () => ({
  hydrateNativeSessionPins: vi.fn(async () => undefined),
  nativeSessionPinsStore: { state: { scopeKey: null, hydrated: false, scopes: {} } },
  pinnedIdsForNativeState: () => [],
  pruneDeletedNativeSessionPin: vi.fn(async () => undefined),
  resolveNativePinScope: vi.fn(async () => 'local'),
  setNativeSessionPin: vi.fn(async () => undefined),
}));
vi.mock('../src/app/nativeTemplate', () => ({
  resetNativeTemplateChoice: vi.fn(),
  bundledNativeTemplateScreen: () => 'bundledSessions',
  useNativeTemplateScreen: fake.template,
  useNativeTemplateHost: () => undefined,
  NativeTemplateBoundary: 'templateBoundary',
}));
vi.mock('../src/app/railWorkspaces', () => ({ useRailWorkspaces: () => fake.railWorkspaces }));
vi.mock('../src/app/useHome', () => ({
  useHome: () => fake.homeResult,
  useHomes: () => fake.homeResult,
}));

import { App } from '../src/app/App';
import { BootstrapBoundary } from '../src/app/boundaries/BootstrapBoundary';
import { GlobalOverlays } from '../src/app/boundaries/GlobalOverlays';
import { HostPluginProviders } from '../src/app/boundaries/HostPluginProviders';
import { IdentityProvider } from '../src/app/boundaries/IdentityProvider';
import { NavigationRoot } from '../src/app/boundaries/NavigationRoot';
import { PairingController } from '../src/app/boundaries/PairingController';
import { RuntimeProvider } from '../src/app/boundaries/RuntimeProvider';

const a = {
  id: '11111111-1111-4111-8111-111111111111',
  origin: 'https://a.example.com',
  label: 'A',
  signer: { publicKey: 'key-a' },
  trustedDeviceId: 'device-a',
};
const b = {
  id: '22222222-2222-4222-8222-222222222222',
  origin: 'https://b.example.com',
  label: 'B',
  signer: { publicKey: 'key-b' },
  trustedDeviceId: 'device-b',
};
type Component = (props: Record<string, unknown>) => unknown;
/** The app's own boundaries are rendered; every screen and native component stays an element. */
const boundaries = new Set<unknown>([
  IdentityProvider,
  PairingController,
  RuntimeProvider,
  BootstrapBoundary,
  NavigationRoot,
  HostPluginProviders,
  GlobalOverlays,
]);
/** As React does it: a context reaches what it wraps, and a child's effects run before its parent's. */
const expand = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(expand);
  if (!isValidElement<Record<string, unknown>>(node)) return node;
  const { type, props } = node as { type: unknown; props: Record<string, unknown> };
  if (boundaries.has(type)) {
    const before = fake.pending.length;
    const output = (type as Component)(props);
    const own = fake.pending.splice(before);
    const children = expand(output);
    fake.pending.push(...own);
    return cloneElement(node, { children });
  }
  if ((type as { $$typeof?: symbol }).$$typeof === Symbol.for('react.context')) {
    const context = type as { _currentValue: unknown };
    const outer = context._currentValue;
    context._currentValue = props.value;
    try {
      return cloneElement(node, { children: expand(props.children) });
    } finally {
      context._currentValue = outer;
    }
  }
  return props.children === undefined ? node : cloneElement(node, { children: expand(props.children) });
};
const render = () => {
  fake.cursor = 0;
  const tree = expand(App());
  for (const index of fake.pending.splice(0)) fake.effects[index].cleanup = fake.effects[index].run() || undefined;
  return tree;
};
const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};
const unmount = () => {
  for (const effect of fake.effects) effect?.cleanup?.();
};
function element(
  tree: unknown,
  match: (props: Record<string, unknown>) => boolean,
): ReactElement<Record<string, unknown>> {
  const visit = (node: unknown): ReactElement<Record<string, unknown>> | undefined => {
    if (Array.isArray(node)) return node.map(visit).find(Boolean);
    if (!node || typeof node !== 'object' || !('props' in node)) return;
    const candidate = node as ReactElement<Record<string, unknown>>;
    return match(candidate.props) ? candidate : visit(candidate.props.children);
  };
  const found = visit(tree);
  if (!found) throw new Error('Missing element');
  return found;
}
const screens = (tree: unknown) => {
  const tabs = element(tree, (props) => props.name === 'Tabs');
  return (tabs.props.children as () => ReactElement)();
};

beforeEach(() => {
  // The app's listeners are shared, so an app a test left mounted would still answer them.
  unmount();
  vi.clearAllMocks();
  fake.cursor = 0;
  fake.values = [];
  fake.effects = [];
  fake.pending = [];
  fake.states = [];
  fake.cloudHosts = [];
  fake.panels.clear();
  fake.layers = undefined;
  fake.installed.clear();
  fake.sections.clear();
  fake.market = {};
  fake.workspaceTiles.clear();
  fake.pages.clear();
  fake.workspaces.state.byId = {};
  fake.store.state.byId = {};
  fake.store.state.activeId = null;
  fake.store.state.order = [];
  fake.railWorkspaces = [];
  fake.summaries.clear();
  fake.railEntries.clear();
  fake.transientTabs.clear();
  fake.focusEffects = [];
  fake.homeResult = { workspaces: [], refresh: vi.fn(async () => undefined), reads: [], sessions: [] };
  fake.current.mockReturnValue({ hostId: a.id });
  fake.load.mockResolvedValue([a, b]);
  fake.connect.mockImplementation(async (host) => {
    fake.states.push({ host, status: 'connected', runtime: {} });
    fake.options.changed(fake.states.slice());
    return {};
  });
  fake.routing.mockReturnValue({ stop: fake.stopRouting });
});

/** Every component from the root to the first one of this type. React keeps it mounted while this stays the same. */
function pathTo(tree: unknown, type: unknown): { type: unknown; key: unknown; index: number }[] {
  const visit = (node: unknown, index: number): { type: unknown; key: unknown; index: number }[] | undefined => {
    if (Array.isArray(node)) {
      for (const [at, child] of node.entries()) {
        const found = visit(child, at);
        if (found) return found;
      }
      return;
    }
    if (!isValidElement<Record<string, unknown>>(node)) return;
    const step = { type: node.type as unknown, key: node.key, index };
    if (node.type === type) return [step];
    const below = visit(node.props.children, 0);
    return below && [step, ...below];
  };
  const path = visit(tree, 0);
  if (!path) throw new Error('Missing component');
  return path;
}

describe('App composition', () => {
  const nativeOrder = (tree: unknown, type: unknown) =>
    pathTo(tree, type)
      .map((step) => step.type)
      .filter((step) => typeof step === 'string');

  it('nests the navigators under the same native providers', async () => {
    render();
    await flush();
    const tree = render();
    expect(nativeOrder(tree, 'stack')).toEqual(['safe', 'keyboardProvider', 'navigation', 'provider', 'stack']);
    // The notice draws over the navigators, outside their container.
    expect(nativeOrder(tree, GlobalOverlays)).toEqual(['safe', 'keyboardProvider']);
    unmount();
  });

  it('keeps every navigator mounted through host, focus, drawer and notice updates', async () => {
    render();
    await flush();
    const first = render();
    const stack = pathTo(first, 'stack');
    const tabs = pathTo(screens(first), 'tabs');
    const unmoved = () => {
      const tree = render();
      expect(pathTo(tree, 'stack')).toEqual(stack);
      expect(pathTo(screens(tree), 'tabs')).toEqual(tabs);
      return tree;
    };
    (element(first, (props) => typeof props.onReady === 'function').props.onReady as () => void)();
    unmoved();

    const states = fake.states as { host: { id: string }; status: string }[];
    fake.options.changed(states.map((state) => ({ ...state, status: 'disconnected' })));
    unmoved();
    fake.options.changed(states);
    unmoved();

    const drawer = () => element(render(), (props) => typeof props.onScope === 'function').props;
    const home = element(screens(render()), (props) => props.name === 'Home');
    const route = (home.props.children as () => ReactElement<Record<string, unknown>>)();
    (route.props.hostMenu as ReactElement<{ onPress: () => void }>).props.onPress();
    expect(drawer().open).toBe(true);
    unmoved();
    (drawer().onScope as (id: string) => void)(b.id);
    (drawer().onClose as () => void)();
    expect(drawer().open).toBe(false);
    unmoved();

    fake.store.state.byId[a.id + '/same'] = { canInteract: true, summary: { name: 'Staging' } };
    const present = fake.presenter.mock.calls.at(-1)![0];
    expect(present({ hostRef: a.id, sessionId: 'same', title: 'Input needed', body: 'A' })).toBe(true);
    expect(element(unmoved(), (props) => props.dismissLabel === 'Dismiss').props.message).toContain('Input needed');

    const session = element(render(), (props) => props.name === 'Session').props.children as (
      props?: unknown,
    ) => ReactElement<Record<string, unknown>>;
    (session().props.onFocus as (id: string) => void)(a.id + '/same');
    expect(fake.open).toHaveBeenLastCalledWith(a.id + '/same');
    unmoved();

    // Forgetting the last computer changes what Home shows, not the navigators around it.
    fake.states = [];
    fake.options.changed([]);
    unmoved();
    unmount();
    // The saved choice is written in order, and a write left queued here would hold up the next launch.
    await new Promise((resolve) => setTimeout(resolve));
  });
});

describe('App host hydration integration', () => {
  it('commits inactive tab content before requesting native freeze and thaws before resuming', async () => {
    render();
    await flush();
    const tree = render();
    const { screenLayout } = screens(tree).props as { screenLayout: (props: unknown) => ReactElement };
    expect(element(tree, (props) => props.name === 'AddHost').props.layout).toBe(screenLayout);
    const navigation = { setOptions: vi.fn() };
    const start = fake.cursor;
    let frame: (() => void) | undefined;
    vi.stubGlobal('requestAnimationFrame', (run: () => void) => {
      frame = run;
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {
      frame = undefined;
    });
    const surface = (freezeOnBlur: boolean) => {
      fake.cursor = start;
      const page = screenLayout({ children: 'route', navigation, options: { freezeOnBlur } });
      const provider = (page.type as (props: unknown) => ReactElement<{ value: boolean }>)(page.props);
      for (const index of fake.pending.splice(0)) fake.effects[index].cleanup = fake.effects[index].run() || undefined;
      return provider.props.value;
    };
    try {
      expect(surface(false)).toBe(true);
      fake.focused = false;
      expect(surface(false)).toBe(false);
      expect(navigation.setOptions).not.toHaveBeenCalled();
      frame?.();
      expect(surface(false)).toBe(false);
      expect(navigation.setOptions).toHaveBeenCalledWith({ freezeOnBlur: true });
      fake.focused = true;
      expect(surface(true)).toBe(false);
      expect(navigation.setOptions).toHaveBeenLastCalledWith({ freezeOnBlur: false });
      expect(surface(false)).toBe(true);
    } finally {
      fake.focused = true;
      unmount();
      vi.unstubAllGlobals();
    }
  });

  it('carries a selected workspace and its review to the same host chart', async () => {
    render();
    await flush();
    const screen = element(render(), (props) => props.name === 'SettingsWorkspaces');
    const page = (screen.props.children as (props: unknown) => ReactElement<Record<string, unknown>>)({
      route: { params: { hostId: b.id } },
    });
    const settings = (page.type as (props: Record<string, unknown>) => ReactElement<Record<string, unknown>>)(
      page.props,
    );
    const extra = (settings.props.extra as (id: string) => ReactElement)('build');
    const coordination = element(
      extra,
      (props) => props.workspaceId === 'build' && typeof props.onReview === 'function',
    );
    expect(coordination.props.host).toMatchObject({ host: { id: b.id } });
    (coordination.props.onReview as (workspaceId: string, reviewId: string) => void)('build', 'platform');
    expect(fake.navigate).toHaveBeenLastCalledWith('OrgChart', { host: b.id, workspace: 'build', review: 'platform' });
  });

  it('opens workspace tiles from their owning host without focusing a session', async () => {
    render();
    await flush();
    const workspaceId = `${b.id}/same-local-id`;
    fake.workspaces.state.byId[workspaceId] = { id: workspaceId, name: 'Product B', root: '/repo' };
    fake.workspaceTiles.set(`${b.id}:${workspaceId}`, [
      {
        pluginId: 'product',
        id: 'summary',
        component: 'tileBody',
        data: { title: 'Product B' },
      },
    ]);
    const screen = element(render(), (props) => props.name === 'Workspace');
    const page = (screen.props.children as (props: unknown) => ReactElement<Record<string, unknown>>)({
      route: { params: { workspaceId } },
    });
    const view = (page.type as (props: Record<string, unknown>) => ReactElement<Record<string, unknown>>)(page.props);
    expect(view.props.state).toBe('ready');
    expect((view.props.reporting as ReactElement).props).toMatchObject({
      host: { host: { id: b.id } },
      workspaceId: 'same-local-id',
    });
    const boundary = (
      view.props.tiles as Array<{
        body: ReactElement<{ children: (failed: boolean) => ReactElement<Record<string, unknown>> | null }>;
      }>
    )[0]!.body;
    expect(boundary.type).toBe('ToolRendererBoundary');
    expect(boundary.props.children(true)).toBeNull();
    const tile = { body: boundary.props.children(false)! };
    expect(tile.body.props.workspaceId).toBe(workspaceId);
    expect(tile.body.props.host).toMatchObject({ hostId: b.id });
    fake.pages.set(`${b.id}:${workspaceId}:page`, [{ id: 'reports', pluginId: 'product', component: 'workspacePage' }]);
    (tile.body.props.openPage as (id: string) => void)('reports');
    expect(fake.navigate).toHaveBeenLastCalledWith('Page', {
      pageId: `${b.id}/reports`,
      title: 'Reports',
      workspaceId,
    });
    const pageScreen = element(render(), (props) => props.name === 'Page');
    const destination = (pageScreen.props.children as (props: unknown) => ReactElement<Record<string, unknown>>)({
      route: { params: fake.navigate.mock.lastCall![1] },
    });
    const renderPage = (route: ReactElement<Record<string, unknown>>) => {
      const boundary = (
        route.type as (
          props: Record<string, unknown>,
        ) => ReactElement<{ children: (failed: boolean) => ReactElement<Record<string, unknown>> }>
      )(route.props);
      expect(boundary.type).toBe('ToolRendererBoundary');
      expect(boundary.props.children(true).props.action).toMatchObject({ onAction: expect.any(Function) });
      return boundary.props.children(false);
    };
    const content = renderPage(destination);
    expect(content.type).toBe('workspacePage');
    const ref = {
      kind: 'approval',
      sessionId: 'same',
      id: 'req',
      expectedRevision: 3,
      canResolve: false,
      title: 'Ship?',
    };
    fake.store.state.byId[b.id + '/same'] = { canInteract: true, summary: { name: 'Mira', dormant: true } };
    (content.props.openActionTarget as (target: typeof ref) => void)(ref);
    const review = {
      sessionId: b.id + '/same',
      title: 'Mira',
      refKind: 'approval',
      refId: 'req',
      refRevision: 3,
      directReview: true,
    };
    expect(fake.navigate).toHaveBeenLastCalledWith('Session', review);
    const chartScreen = element(render(), (props) => props.name === 'OrgChart');
    const push = vi.fn();
    const chart = (chartScreen.props.children as (props: unknown) => ReactElement<Record<string, unknown>>)({
      route: { params: { host: b.id, session: 'same' } },
      navigation: { push },
    });
    (chart.props.openActionTarget as (host: string, target: typeof ref) => void)(b.id, ref);
    expect(push).toHaveBeenCalledWith('Session', review);
    expect(chart.props.selection).toEqual({ host: b.id, session: 'same' });
    expect(content.props.sessionId).toBeNull();
    expect(content.props.renderFilePreview).toBe(fake.renderFilePreview);
    expect(content.props.renderMediaPreview).toBe(fake.renderMediaPreview);
    expect(content.props.nativeSaveFile).toBe(fake.nativeSaveFile);
    expect(content.props.workspaceId).toBe(workspaceId);
    expect(content.props.host).toMatchObject({ hostId: b.id });
    // One computer is enough for a page to open its own items.
    (content.props.openPage as (id: string, itemId?: string) => void)('reports', 'item-1');
    expect(fake.navigate).toHaveBeenLastCalledWith('Page', {
      pageId: `${b.id}/reports`,
      title: 'Reports',
      workspaceId,
      pageItemId: 'item-1',
    });
    (content.props.onPushDetail as (id: string) => void)('event');
    expect(fake.navigate).toHaveBeenLastCalledWith('CalendarDetail', {
      pageId: `${b.id}/reports`,
      eventId: 'event',
      workspaceId,
    });
    const detailScreen = element(render(), (props) => props.name === 'CalendarDetail');
    const detail = (detailScreen.props.children as (props: unknown) => ReactElement<Record<string, unknown>>)({
      route: { params: fake.navigate.mock.lastCall![1] },
    });
    const detailContent = renderPage(detail);
    expect(detailContent.type).toBe('workspacePage');
    expect(detailContent.props.workspaceId).toBe(workspaceId);
    (tile.body.props.openWorkspace as (id: string) => void)('other');
    expect(fake.navigate).toHaveBeenLastCalledWith('Workspace', { workspaceId: `${b.id}/other`, title: 'Workspace' });
    expect(fake.open).not.toHaveBeenCalled();
    unmount();
  });

  it.each([
    [undefined, 'globalPage'],
    [`${b.id}/product`, 'workspacePage'],
    [`${b.id}/another`, 'globalPage'],
    [`${a.id}/product`, 'empty'],
    ['product', 'empty'],
  ])('resolves plugin pages only within their host and explicit workspace %s', async (workspaceId, expected) => {
    render();
    await flush();
    fake.pages.set(`${b.id}:page`, [
      { id: 'reports', pluginId: 'product', component: 'globalPage' },
      { id: 'reports', pluginId: 'other', component: 'otherPage' },
    ]);
    fake.pages.set(`${b.id}:${b.id}/product:page`, [
      { id: 'reports', pluginId: 'product', component: 'workspacePage' },
    ]);
    const screen = element(render(), (props) => props.name === 'Page');
    const page = (screen.props.children as (props: unknown) => ReactElement<Record<string, unknown>>)({
      route: { params: { pageId: `${b.id}/reports`, workspaceId } },
    });
    const result = (page.type as (props: Record<string, unknown>) => ReactElement<Record<string, unknown>>)(page.props);
    let view = result;
    if (expected !== 'empty') {
      expect(result.type).toBe('ToolRendererBoundary');
      const render = result.props.children as (failed: boolean) => ReactElement<Record<string, unknown>>;
      const fallback = render(true);
      expect(fallback.type).toBe('empty');
      fake.goBack.mockClear();
      (fallback.props.action as { onAction: () => void }).onAction();
      expect(fake.goBack).toHaveBeenCalledOnce();
      view = render(false);
    }
    expect(view.type).toBe(expected);
    if (expected !== 'empty') expect(view.props.workspaceId).toBe(workspaceId);
    unmount();
  });
  it('shows missing or offline workspace states instead of rendering live plugin controls', async () => {
    render();
    await flush();
    const workspaceId = `${b.id}/product`;
    fake.workspaces.state.byId[workspaceId] = { id: workspaceId, name: 'Product', root: '/repo' };
    const view = () => {
      const screen = element(render(), (props) => props.name === 'Workspace');
      const page = (screen.props.children as (props: unknown) => ReactElement<Record<string, unknown>>)({
        route: { params: { workspaceId } },
      });
      return (page.type as (props: Record<string, unknown>) => ReactElement<Record<string, unknown>>)(page.props);
    };
    fake.states = fake.states.map((state) => ({ ...(state as object), status: 'disconnected' }));
    fake.options.changed(fake.states);
    expect(view().props.state).toBe('offline');
    fake.states = [];
    fake.options.changed([]);
    expect(view().props.state).toBe('missing');
    expect(fake.open).not.toHaveBeenCalled();
    unmount();
  });

  it('attempts grant renewal on open and foreground without blocking host hydration', async () => {
    render();
    await flush();
    expect(fake.renewGrants).toHaveBeenCalledOnce();
    // Another phone's removal is followed after hydration and on every foreground, on any screen.
    expect(fake.evictions).toHaveBeenCalledOnce();
    expect(fake.evictions.mock.calls[0]![0]).toBeDefined();
    fake.foreground?.('background');
    expect(fake.renewGrants).toHaveBeenCalledOnce();
    expect(fake.evictions).toHaveBeenCalledOnce();
    fake.foreground?.('active');
    expect(fake.renewGrants).toHaveBeenCalledTimes(2);
    expect(fake.evictions).toHaveBeenCalledTimes(2);
    fake.evictions.mockRejectedValueOnce(new Error('roster unavailable'));
    fake.foreground?.('active');
    await flush();
    expect(fake.evictions).toHaveBeenCalledTimes(3);
    expect(fake.connect).toHaveBeenCalledTimes(2);
    unmount();
    expect(fake.removeForeground).toHaveBeenCalledOnce();
  });

  it('evicts unheld session stores on navigation and when Po leaves the foreground', async () => {
    render();
    await flush();
    const sessionId = `${a.id}/same`;
    fake.store.state.activeId = sessionId;
    const session = (
      element(render(), (props) => props.name === 'Session').props.children as () => ReactElement<
        Record<string, unknown>
      >
    )();
    (session.props.onFocus as (id: string | null) => void)(sessionId);
    expect(fake.open).toHaveBeenLastCalledWith(sessionId);
    expect(fake.evictStores).toHaveBeenCalledExactlyOnceWith(new Set([sessionId]));
    expect(fake.open.mock.invocationCallOrder[0]).toBeLessThan(fake.evictStores.mock.invocationCallOrder[0]!);
    fake.foreground?.('background');
    expect(fake.evictStores).toHaveBeenCalledTimes(2);
    fake.foreground?.('active');
    expect(fake.evictStores).toHaveBeenCalledTimes(2);
    unmount();
  });
  it('hydrates all hosts independently and routes attributed taps only after hydration and navigation readiness', async () => {
    fake.connect.mockImplementationOnce(async (host) => {
      fake.states.push({ host, status: 'disconnected', error: 'A is offline' });
      fake.options.changed(fake.states.slice());
      throw new Error('A is offline');
    });
    const first = render();
    expect(fake.routing).not.toHaveBeenCalled();
    // Navigation mounts once the installed plugins are back from disk, never before the saved hosts load.
    expect(() => element(first, (props) => typeof props.onReady === 'function')).toThrow('Missing element');
    await flush();
    expect(fake.connect.mock.calls.map(([host]) => host.id)).toEqual([a.id, b.id]);
    (element(render(), (props) => typeof props.onReady === 'function').props.onReady as () => void)();
    render();
    expect(fake.routing).toHaveBeenCalledOnce();
    const router = fake.routing.mock.calls[0][0];
    expect(router.hasHost(a.id)).toBe(true);
    expect(router.hasHost(b.id)).toBe(true);
    expect(router.hasHost('unknown')).toBe(false);
    fake.store.state.byId[b.id + '/same'] = { canInteract: true, summary: {} };
    router.openSession({ hostRef: b.id, sessionId: 'same' });
    expect(fake.navigate).toHaveBeenCalledWith('Session', { sessionId: `${b.id}/same`, title: 'Session' });
    const ref = { refKind: 'message', refId: 'm1' };
    router.openSession({ hostRef: b.id, sessionId: 'same', ...ref });
    expect(fake.navigate).toHaveBeenLastCalledWith('Session', { sessionId: b.id + '/same', title: 'Session', ...ref });
    unmount();
    expect(fake.close).toHaveBeenCalledOnce();
    expect(fake.stopRouting).toHaveBeenCalledOnce();
  });

  it('dismisses only the notice and reviews approvals in the originating session Activity', async () => {
    const { setPendingNoticeFocus } = await import('@agimon-ai/po-web-dashboard/core');
    render();
    await flush();
    (element(render(), (props) => typeof props.onReady === 'function').props.onReady as () => void)();
    render();
    const present = fake.presenter.mock.calls.at(-1)![0];
    for (const host of [a, b]) {
      const id = host.id + '/same';
      const entry = { canInteract: true, summary: { id, name: 'Staging', pendingApprovalCount: 1 } };
      fake.store.state.byId[id] = entry;
      fake.railEntries.set(id, entry);
      expect(
        present({
          hostRef: host.id,
          sessionId: 'same',
          refKind: 'approval',
          refId: 'req-42',
          title: 'Approval needed',
          body: 'Private action details',
        }),
      ).toBe(true);
    }
    const notice = () => element(render(), (props) => props.dismissLabel === 'Dismiss').props;
    const first = notice();
    expect(first.message).toBe('a.example.com · Staging · Approval needed');
    (first.onDismiss as () => void)();
    expect(fake.navigate).not.toHaveBeenCalled();
    expect(setPendingNoticeFocus).not.toHaveBeenCalled();
    const next = notice();
    expect(next.message).toBe('b.example.com · Staging · Approval needed');
    expect(next.actionLabel).toBe('Review');
    (next.onAction as () => void)();
    const sessionId = b.id + '/same';
    expect(fake.navigate).toHaveBeenCalledExactlyOnceWith('Session', {
      sessionId,
      title: 'Staging',
      activity: 'approval',
    });
    expect(notice).toThrow('Missing element');
    const { mountSession } = sessionHarness(sessionId, { activity: 'approval' });
    mountSession(200);
    expect(setPendingNoticeFocus).toHaveBeenCalledWith({ sessionId, destination: 'approval' });
    const sheet = element(mountSession(200).tree, (props) => props.initialFace === 'activity');
    expect(sheet.props).toMatchObject({ sessionId, open: true });
    unmount();
  });

  it('advances past a revoked host and forwards the next exact question', async () => {
    render();
    await flush();
    (element(render(), (props) => typeof props.onReady === 'function').props.onReady as () => void)();
    render();
    const present = fake.presenter.mock.calls.at(-1)![0];
    const question = { sessionId: 'same', refKind: 'question', refId: 'req-42', title: 'Input needed' };
    for (const host of [a, b]) {
      fake.store.state.byId[host.id + '/same'] = { canInteract: true, summary: {} };
      expect(present({ ...question, hostRef: host.id, body: host.label })).toBe(true);
    }
    expect(element(render(), (props) => props.actionLabel === 'Review question').props.message).toBe(
      'a.example.com · Input needed · A',
    );
    fake.states = fake.states.slice(1);
    fake.options.changed(fake.states);
    render();
    const card = element(render(), (props) => props.actionLabel === 'Review question');
    expect(card.props.message).toBe('b.example.com · Input needed · B');
    (card.props.onAction as () => void)();
    expect(fake.navigate).toHaveBeenLastCalledWith(
      'Session',
      expect.objectContaining({ sessionId: b.id + '/same', refKind: 'question', refId: 'req-42' }),
    );
    unmount();
    expect(fake.presenter).toHaveBeenLastCalledWith(undefined);
  });

  it('routes session actions by qualified identity and does not assign multi-host Home or Forget ownership', async () => {
    render();
    await flush();
    const tree = render();
    const session = (
      element(tree, (props) => props.name === 'Session').props.children as () => ReactElement<Record<string, unknown>>
    )();
    const runtime = { wake: vi.fn(), searchFiles: vi.fn(async () => ['file']), retryActivity: vi.fn() };
    fake.forSession.mockReturnValue(runtime);
    (session.props.onFocus as (id: string) => void)(`${b.id}/same`);
    await (session.props.onWake as (id: string) => Promise<void>)(`${a.id}/same`);
    await (session.props.searchFiles as (id: string, query: string) => Promise<string[]>)(`${b.id}/same`, 'f');
    expect(fake.open).toHaveBeenCalledWith(`${b.id}/same`);
    expect(runtime.wake).toHaveBeenCalledWith(`${a.id}/same`);
    await (session.props.onWake as (id: string, options: { silent: boolean }) => Promise<void>)(`${b.id}/same`, {
      silent: true,
    });
    expect(runtime.wake).toHaveBeenLastCalledWith(`${b.id}/same`, { silent: true });
    expect(runtime.searchFiles).toHaveBeenCalledWith(`${b.id}/same`, 'f');
    const home = element(screens(tree), (props) => props.name === 'Home');
    expect((home.props.children as () => ReactElement<Record<string, unknown>>)().props.runtime).toBeUndefined();
    const settings = element(screens(tree), (props) => props.name === 'Settings');
    const settingsPage = (settings.props.children as () => ReactElement<Record<string, unknown>>)();
    const settingsRoute = settingsPage.props.children as ReactElement<Record<string, unknown>>;
    (settingsRoute.props.onOpenComputer as () => void)();
    expect(fake.forget).not.toHaveBeenCalled();
    expect(fake.navigate).not.toHaveBeenCalledWith('ComputerDetail', expect.anything());
    expect(settingsRoute.props.allowGlobalActions).toBe(false);
    unmount();
  });

  it('offers no host plugin pages in Settings while All hosts is chosen', async () => {
    fake.panels.set(a.id, [{ id: 'tools', pluginId: 'po-tools', label: 'Tools A', detail: 'A tools' }]);
    fake.panels.set(b.id, [
      { id: 'tools', pluginId: 'po-tools', label: 'Tools B', detail: 'B tools', component: 'panelB' },
    ]);
    render();
    await flush();
    const settings = element(screens(render()), (props) => props.name === 'Settings');
    const page = (settings.props.children as () => ReactElement<Record<string, unknown>>)();
    const route = page.props.children as ReactElement<Record<string, unknown>>;
    const view = (route.type as (props: Record<string, unknown>) => ReactElement<Record<string, unknown>>)(route.props);
    expect(view.props.phoneOnly).toBe(true);
    expect(view.props).not.toHaveProperty('panelGroups');
    (view.props.onOpenPanel as (id: string) => void)('tools');
    expect(fake.navigate).not.toHaveBeenCalledWith('SettingsPanel', expect.anything());
    // The Account row is the host's account region, so a person's package may wrap or replace it.
    const entry = 'account-entry';
    expect((view.props.accountRegion as (entry: unknown) => unknown)(entry)).toBe(entry);
    expect(fake.renderRegion).toHaveBeenLastCalledWith(
      'account-region',
      entry,
      expect.objectContaining({ sessionId: null }),
      null,
    );
    const panelScreen = element(render(), (props) => props.name === 'SettingsPanel');
    const panelPage = (panelScreen.props.component as (props: unknown) => ReactElement<Record<string, unknown>>)({
      route: { params: { id: 'tools', title: 'Tools B', hostId: b.id } },
    });
    const panel = panelPage.props.children as ReactElement<Record<string, unknown>>;
    expect(panel.type).toBe('panelB');
    expect(fake.settingsPanelSlot).toHaveBeenLastCalledWith(expect.anything(), b.id, undefined);
    await (panel.props.request as (input: string, init: unknown) => Promise<Response>)('/api/tools', {
      method: 'POST',
    });
    expect(fake.panelRequest).toHaveBeenLastCalledWith(b.id, '/api/tools', { method: 'POST' });
    unmount();
  });

  describe('plugin pages on Plugins', () => {
    const notes = '@me/notes';
    const team = '@agimon-ai/po-team';
    const teamLayer = {
      id: 'team',
      name: 'Team',
      description: '',
      category: 'productivity',
      icon: 'users',
      publisher: 'Po',
      packages: [team],
      installed: true,
    };
    const pagesOf = (hostId: string) => [
      { id: 'notes-panel', pluginId: `${hostId}/notes`, label: 'Notes', detail: 'Your notes', pluginPage: 'Notes' },
      { id: 'notes-extra', pluginId: `${hostId}/notes`, label: 'Extra', detail: 'Not opted in' },
      { id: 'team-panel', pluginId: `${hostId}/team`, label: 'Team', detail: 'Team agents', pluginPage: 'Team' },
      { id: 'tools', pluginId: `${hostId}/tools`, label: 'Tools', detail: 'Other plugin' },
    ];
    const install = (hostId: string) => {
      fake.panels.set(hostId, pagesOf(hostId));
      fake.installed.set(hostId, [
        { id: `${hostId}/notes`, packageName: notes },
        { id: `${hostId}/team`, packageName: team },
        { id: `${hostId}/tools`, packageName: '@me/tools' },
      ]);
    };
    const settingsIds = async () => {
      render();
      await flush();
      const settings = element(screens(render()), (props) => props.name === 'Settings');
      const page = (settings.props.children as () => ReactElement<Record<string, unknown>>)();
      const route = page.props.children as ReactElement<Record<string, unknown>>;
      const view = (route.type as (props: Record<string, unknown>) => ReactElement<Record<string, unknown>>)(
        route.props,
      );
      return (view.props.panels as Array<{ id: string }>).map((panel) => panel.id);
    };
    const detailOf = async (
      id: string,
      hostId: string,
      entries: unknown[],
      localEntries: unknown[],
      workspace?: { workspaceId: string; repoRoot: string; name: string },
    ) => {
      fake.market = {
        entries,
        localEntries,
        layers: [teamLayer],
        scope: { kind: 'host', label: 'a', host: 'a' },
        summaries: [],
        status: 'ready',
        destination: '',
        installs: {},
        startErrors: {},
      };
      render();
      await flush();
      const pluginScreen = element(render(), (props) => props.name === 'SettingsPlugin');
      const page = (pluginScreen.props.component as (props: unknown) => ReactElement<Record<string, unknown>>)({
        navigation: { navigate: fake.navigate },
        route: { params: { id, title: id, hostId, workspace } },
      });
      return element(page, (props) => 'onInstall' in props);
    };
    const rowsOf = (detail: ReactElement<Record<string, unknown>>) => {
      const rows: Array<Record<string, unknown>> = [];
      const visit = (node: unknown): void => {
        if (Array.isArray(node)) return node.forEach(visit);
        if (!node || typeof node !== 'object' || !('props' in node)) return;
        const props = (node as ReactElement<Record<string, unknown>>).props;
        if (typeof props.onPress === 'function') rows.push(props);
        visit(props.children);
      };
      visit(detail.props.settings);
      return rows;
    };

    it('keeps opted-in pages in Settings until the catalog answers, then moves them to their plugin screens', async () => {
      fake.load.mockResolvedValue([a]);
      install(a.id);
      expect(await settingsIds()).toEqual(['notes-extra', 'notes-panel', 'team-panel', 'tools']);
      unmount();

      fake.layers = [teamLayer];
      expect(await settingsIds()).toEqual(['notes-extra', 'tools']);
      unmount();
    });

    it('keeps a moved page reachable by its old Settings route and in-app link', async () => {
      fake.load.mockResolvedValue([a]);
      install(a.id);
      fake.panels.set(a.id, [{ ...pagesOf(a.id)[0]!, component: 'notesPanel' }]);
      fake.layers = [teamLayer];
      expect(await settingsIds()).toEqual([]);
      const panelScreen = element(render(), (props) => props.name === 'SettingsPanel');
      const page = (panelScreen.props.component as (props: unknown) => ReactElement<Record<string, unknown>>)({
        route: { params: { id: 'notes-panel', title: 'Notes', hostId: a.id } },
      });
      expect((page.props.children as ReactElement).type).toBe('notesPanel');
      unmount();
    });

    it("opens a local plugin's pages on the computer that owns them, never another computer's", async () => {
      fake.load.mockResolvedValue([a, b]);
      install(a.id);
      // The same plugin on another computer never lends its page to this screen.
      fake.panels.set(b.id, [{ ...pagesOf(b.id)[0]!, id: 'notes-b' }]);
      const entry = { id: 'local:notes', localPluginId: `${a.id}/notes`, name: 'Notes', source: 'po' };
      const detail = await detailOf('local:notes', a.id, [], [entry]);
      expect(detail.props.plugin).toBe(entry);
      const [usedHost, , sources] = fake.marketUsed.mock.lastCall as [string, unknown, { panels: unknown[] }];
      expect(usedHost).toBe(a.id);
      expect(sources.panels).toHaveLength(4);
      const rows = rowsOf(detail);
      expect(rows.map((row) => row.title)).toEqual(['Notes']);
      expect(rows[0]!.value).toBe('Your notes');
      (rows[0]!.onPress as () => void)();
      expect(fake.navigate).toHaveBeenLastCalledWith('SettingsPanel', {
        id: 'notes-panel',
        title: 'Notes',
        hostId: a.id,
      });
      unmount();
    });

    it("opens an opted-in page of an installed curated plugin on that plugin's existing screen, with no duplicate", async () => {
      fake.load.mockResolvedValue([a]);
      install(a.id);
      const curated = { id: 'team', name: 'Team', source: 'po', install: 'installed' };
      const detail = await detailOf('team', a.id, [curated], []);
      expect(detail.props.plugin).toBe(curated);
      expect(rowsOf(detail).map((row) => row.title)).toEqual(['Team']);
      unmount();
    });
    it('opens only the selected repository preferences from a workspace Plugins screen', async () => {
      install(a.id);
      const workspace = { workspaceId: 'studio', repoRoot: '/studio', name: 'Studio' };
      const section = { ...pagesOf(a.id)[0]!, id: 'notes-folder', label: 'Notes folder', pluginPage: 'Notes' };
      fake.sections.set(`workspace:${a.id}:${workspace.workspaceId}`, [section]);
      fake.sections.set(`workspace:${b.id}:${workspace.workspaceId}`, [{ ...section, label: 'Other host folder' }]);
      const entry = { id: 'local:notes', localPluginId: `${a.id}/notes`, name: 'Notes', source: 'po' };
      const detail = await detailOf(entry.id, a.id, [], [entry], workspace);
      expect(detail.props.settingsOnly).toBe(true);
      const rows = rowsOf(detail);
      expect(rows.map((row) => row.title)).toEqual(['Notes folder']);
      (rows[0]!.onPress as () => void)();
      expect(fake.navigate).toHaveBeenLastCalledWith('SettingsSection', {
        id: section.id,
        title: section.label,
        hostId: a.id,
        workspace,
      });
      unmount();
    });
  });

  it('scopes plugin compatibility notices to their supplying host without disabling healthy hosts', async () => {
    render();
    await flush();
    fake.options.changed([
      {
        host: a,
        status: 'connected',
        pluginCompatibility: [{ hostId: a.id, pluginId: 'tools', module: 'react-native', export: 'newExport' }],
      },
      { host: b, status: 'connected' },
    ]);
    const settingsRoute = () => {
      const settings = element(screens(render()), (props) => props.name === 'Settings');
      const page = (settings.props.children as () => ReactElement<Record<string, unknown>>)();
      return (page.props.children as ReactElement<Record<string, unknown>>).props;
    };
    expect(settingsRoute().notices).toEqual([
      { id: a.id, message: 'Update Po to use all plugins from a.example.com. Other features still work.' },
    ]);
    const drawer = element(render(), (props) => typeof props.onScope === 'function');
    (drawer.props.onScope as (id: string) => void)(b.id);
    expect(settingsRoute().notices).toEqual([]);
    expect(settingsRoute().settingsHost).toBe(b.id);
    unmount();
  });

  it('restores the saved host and clears its preference on removal', async () => {
    vi.mocked(SecureStore.getItemAsync).mockResolvedValueOnce(
      JSON.stringify({ version: 1, scopeNamespace: 'paired', hostId: b.id }),
    );
    render();
    await flush();
    const drawer = () => element(render(), (props) => typeof props.onScope === 'function');
    expect(drawer().props.scope).toBe(b.id);
    fake.options.changed(fake.states.slice(0, 1));
    await flush();
    expect(drawer().props.scope).toBeUndefined();
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith('po.host-choice.v1', expect.anything());
    unmount();
  });

  it('scopes every tab to the host the drawer picks, and Settings built-ins to this phone under All hosts', async () => {
    render();
    await flush();
    const settingsRoute = () => {
      const settings = element(screens(render()), (props) => props.name === 'Settings');
      const page = (settings.props.children as () => ReactElement<Record<string, unknown>>)();
      return (page.props.children as ReactElement<Record<string, unknown>>).props;
    };
    const homeHosts = () => {
      const home = element(screens(render()), (props) => props.name === 'Home');
      const route = (home.props.children as () => ReactElement<Record<string, unknown>>)();
      return (route.props.hostStates as { host: { id: string } }[]).map(({ host }) => host.id);
    };
    expect(settingsRoute().computers).toEqual([
      { id: a.id, label: 'a.example.com', online: true, status: 'Online' },
      { id: b.id, label: 'b.example.com', online: true, status: 'Online' },
    ]);
    // All hosts: built-ins stay phone-wide; contributed pages are grouped by owner.
    expect(settingsRoute().settingsHost).toBeUndefined();
    expect(settingsRoute().phoneOnly).toBe(true);
    expect(homeHosts()).toEqual([a.id, b.id]);
    const drawer = element(render(), (props) => typeof props.onScope === 'function');
    (drawer.props.onScope as (id: string | undefined) => void)(b.id);
    expect(settingsRoute().settingsHost).toBe(b.id);
    expect(settingsRoute().phoneOnly).toBe(false);
    expect(homeHosts()).toEqual([b.id]);
    const sessions = element(screens(render()), (props) => props.name === 'Sessions');
    const sessionsTab = (sessions.props.children as () => ReactElement<Record<string, unknown>>)();
    const tabBody = (sessionsTab.type as (props: Record<string, unknown>) => ReactElement<Record<string, unknown>>)(
      sessionsTab.props,
    );
    const sessionsRoute = tabBody.props.children as ReactElement<Record<string, unknown>>;
    (sessionsRoute.type as (props: Record<string, unknown>) => ReactElement<Record<string, unknown>>)(
      sessionsRoute.props,
    );
    expect(fake.template).toHaveBeenLastCalledWith('sessions', false, b.id);
    // The implicit current session never chooses for Settings.
    fake.current.mockReturnValue({ hostId: a.id });
    expect(settingsRoute().settingsHost).toBe(b.id);
    unmount();
  });

  it('keeps remaining A readable but blocks implicit global actions after B is forgotten', async () => {
    fake.current.mockReturnValue({ hostId: b.id });
    render();
    await flush();
    // The manager has removed B. Trust clearing leaves no implicit current session,
    // while A retains its independent runtime and reader.
    const remaining = fake.states.slice(0, 1);
    fake.current.mockReturnValue(undefined);
    fake.states = remaining;
    fake.options.changed(remaining);
    const tree = render();
    const tabs = screens(tree);
    const home = element(tabs, (props) => props.name === 'Home');
    const homePage = (home.props.children as () => ReactElement<Record<string, unknown>>)();
    expect(homePage.props.runtime).toBe((remaining[0] as { runtime: unknown }).runtime);
    const settings = element(tabs, (props) => props.name === 'Settings');
    const page = (settings.props.children as () => ReactElement<Record<string, unknown>>)();
    expect((page.props.children as ReactElement<Record<string, unknown>>).props.allowGlobalActions).toBe(false);
    const session = (
      element(tree, (props) => props.name === 'Session').props.children as () => ReactElement<Record<string, unknown>>
    )();
    expect(session.props.allowGlobalActions).toBe(false);
    const sessions = element(tabs, (props) => props.name === 'Sessions');
    expect((sessions.props.children as () => ReactElement<Record<string, unknown>>)().props.allowGlobalActions).toBe(
      false,
    );
    expect(fake.connect).toHaveBeenCalledTimes(2);
    expect(fake.forget).not.toHaveBeenCalled();
    // Even a stale implicit B must not become the owner of A's global requests.
    fake.current.mockReturnValue({ hostId: b.id });
    const staleSettings = element(screens(render()), (props) => props.name === 'Settings');
    const stalePage = (staleSettings.props.children as () => ReactElement<Record<string, unknown>>)();
    expect((stalePage.props.children as ReactElement<Record<string, unknown>>).props.allowGlobalActions).toBe(false);
    unmount();
  });

  it('keeps migration errors visible and never treats them as an empty host list', async () => {
    fake.load.mockRejectedValueOnce(new Error('SecureStore migration failed'));
    render();
    await flush();
    const home = element(screens(render()), (props) => props.name === 'Home');
    const page = (home.props.children as () => ReactElement<Record<string, unknown>>)();
    expect(page.props.connect).toMatchObject({ error: 'SecureStore migration failed' });
    expect(fake.connect).not.toHaveBeenCalled();
    expect(fake.routing).not.toHaveBeenCalled();
    unmount();
  });
  it('offers pairing on Home instead of a full-screen wait while a saved host reconnects', async () => {
    fake.load.mockResolvedValueOnce([a]);
    fake.connect.mockImplementationOnce((host) => {
      fake.states.push({ host, status: 'connecting' });
      fake.options.changed(fake.states.slice());
      return new Promise(() => undefined);
    });
    render();
    await flush();
    const tree = render();
    expect(() => element(tree, (props) => props.name === 'Reconnecting')).toThrow('Missing element');
    const home = element(screens(tree), (props) => props.name === 'Home');
    const page = (home.props.children as () => ReactElement<Record<string, unknown>>)();
    expect(page.props.connect).toMatchObject({ onPair: expect.any(Function) });
    expect(page.props.restore).toMatchObject({ hostLabel: 'a.example.com', busy: true });
    unmount();
  });
  it('serializes scan settlement and still connects a canceled scan whose trust was already saved', async () => {
    fake.load.mockResolvedValueOnce([]);
    let finishOld!: (session: unknown) => void;
    fake.rescan.mockReturnValueOnce(
      new Promise((resolve) => {
        finishOld = resolve;
      }),
    );
    fake.rescan.mockResolvedValueOnce({ hostId: b.id, origin: b.origin });
    fake.record.mockImplementation(async (id: string) => (id === a.id ? a : b));
    render();
    await flush();
    const home = element(screens(render()), (props) => props.name === 'Home');
    const welcome = (home.props.children as () => ReactElement<Record<string, unknown>>)();
    expect(welcome.type).toBe('accountRoute');
    // First-run setup is the host's onboarding region, so a person's package may wrap or replace it.
    expect(fake.renderRegion).toHaveBeenLastCalledWith(
      'onboarding-region',
      welcome,
      expect.objectContaining({ sessionId: null }),
      null,
    );
    (welcome.props.onScan as () => void)();
    expect(fake.navigate).toHaveBeenCalledWith('AddHost');
    const addHost = element(render(), (props) => props.name === 'AddHost');
    const page = (addHost.props.children as () => ReactElement<Record<string, unknown>>)();
    const connect = page.props.connect as { onPair(url: string): void };
    connect.onPair('first invitation');
    await flush();
    const firstSignal = fake.rescan.mock.calls[0][1] as AbortSignal;
    connect.onPair('second invitation');
    expect(firstSignal.aborted).toBe(true);
    await flush();
    expect(fake.rescan).toHaveBeenCalledOnce();
    finishOld({ hostId: a.id, origin: a.origin });
    await flush();
    // A canceled pairing that already saved its trust is connected, never left without a runtime.
    expect(fake.record.mock.calls.map(([id]) => id)).toEqual([a.id, b.id]);
    expect(fake.connect.mock.calls).toEqual([
      [a, { hostId: a.id, origin: a.origin }, true],
      [b, { hostId: b.id, origin: b.origin }, true],
    ]);
    expect(fake.close).not.toHaveBeenCalled();
    unmount();
  });

  it('opens Computer detail from Settings for a sole paired host', async () => {
    fake.load.mockResolvedValueOnce([a]);
    render();
    await flush();
    const settingsProps = () => {
      const settings = element(screens(render()), (props) => props.name === 'Settings');
      const page = (settings.props.children as () => ReactElement<Record<string, unknown>>)();
      return (page.props.children as ReactElement<Record<string, unknown>>).props;
    };
    (settingsProps().onOpenComputer as () => void)();
    expect(fake.navigate).toHaveBeenLastCalledWith('ComputerDetail', { id: a.id });
    expect(fake.close).not.toHaveBeenCalled();
    unmount();
  });
});

it('hands Sessions every host including offline and update-required states with independent retries', async () => {
  render();
  await flush();
  fake.states = [
    { host: a, status: 'disconnected' },
    { host: b, status: 'update_required' },
  ];
  fake.options.changed(fake.states.slice());
  const sessions = element(screens(render()), (props) => props.name === 'Sessions');
  const props = (sessions.props.children as () => ReactElement<Record<string, unknown>>)().props;
  expect(props.hostStates).toEqual(fake.states);
  const connections = props.connections as { id: string; status: string; onRetry(): void }[];
  expect(connections.map(({ id, status }) => [id, status])).toEqual([
    [a.id, 'disconnected'],
    [b.id, 'update_required'],
  ]);
  connections[1]!.onRetry();
  await flush();
  expect(fake.connect).toHaveBeenLastCalledWith(b);
  unmount();
});

it('uses the grouped template for multiple hosts and refuses stale session mutations or implicit root writes', async () => {
  render();
  await flush();
  fake.states = [
    { host: a, status: 'connected' },
    { host: b, status: 'disconnected' },
  ];
  fake.options.changed(fake.states.slice());
  const screen = element(screens(render()), (props) => props.name === 'Sessions');
  const tab = (screen.props.children as () => ReactElement<Record<string, unknown>>)();
  const tabBody = (tab.type as (props: Record<string, unknown>) => ReactElement<Record<string, unknown>>)(tab.props);
  const route = tabBody.props.children as ReactElement<Record<string, unknown>>;
  const body = (route.type as (props: Record<string, unknown>) => ReactElement<Record<string, unknown>>)(route.props);
  const template = element(body, (props) => props.hostPresentation !== undefined);
  expect(template.type).toBe('templateSessions');
  expect(fake.template).toHaveBeenLastCalledWith('sessions', true, undefined);
  const actions = template.props.actions as import('@agimon-ai/po-core/native').NativeTemplateSessionsActions;
  // Adding an assistant opens the profile sheet; nothing is asked of the host until the person creates it.
  expect(await actions.addCoordinator?.(`${a.id}/workspace`)).toBeUndefined();
  expect(fake.addCoordinator).not.toHaveBeenCalled();
  expect(fake.waitForSession).not.toHaveBeenCalled();
  expect(await actions.removeSession(`${b.id}/same`)).toEqual({ error: expect.stringContaining('read-only') });
  expect(await actions.addWorkspace!({ name: 'Po' })).toEqual({ error: expect.any(String) });
  expect(fake.admitWorkspace).not.toHaveBeenCalled();
  const presentation = template.props.hostPresentation as NonNullable<
    import('@agimon-ai/po-core/native').NativeTemplateSessionsProps['hostPresentation']
  >;
  expect(presentation.hosts.map(({ label }) => label)).toEqual(['a.example.com', 'b.example.com']);
  expect(await presentation.hosts[1]!.addWorkspaceActions!.addWorkspace({ name: 'Po' })).toEqual({
    error: expect.stringContaining('read-only'),
  });
  await presentation.hosts[0]!.addWorkspaceActions!.searchDirectories('src');
  expect(fake.searchDirectories).toHaveBeenCalledWith('src', a.id);
  fake.discoverWorkspaces.mockResolvedValue({ root: '/repo', declarations: [{ name: 'Build' }] });
  await presentation.hosts[0]!.addWorkspaceActions!.discoverWorkspaces!('/repo');
  expect(fake.discoverWorkspaces).toHaveBeenCalledWith('/repo', a.id);
  expect(await presentation.hosts[1]!.addWorkspaceActions!.discoverWorkspaces!('/repo')).toEqual({
    error: expect.any(String),
  });
  expect(await actions.discoverWorkspaces!('/repo')).toEqual({ error: expect.any(String) });
  expect(await actions.addDeclaredWorkspaces!({ path: '/repo', names: ['Build'] })).toEqual({
    results: [{ name: 'Build', error: expect.any(String) }],
  });
  expect(
    await presentation.hosts[1]!.addWorkspaceActions!.addDeclaredWorkspaces!({ path: '/repo', names: ['Build'] }),
  ).toEqual({ results: [{ name: 'Build', error: expect.any(String) }] });
  fake.admitDeclaredWorkspaces.mockResolvedValue({ results: [{ name: 'Build', error: 'Invalid config.' }] });
  expect(
    await presentation.hosts[0]!.addWorkspaceActions!.addDeclaredWorkspaces!({ path: '/repo', names: ['Build'] }),
  ).toEqual({ results: [{ name: 'Build', error: 'Invalid config.' }] });
  expect(fake.admitDeclaredWorkspaces).toHaveBeenCalledWith({ path: '/repo', names: ['Build'] }, a.id);
  const workspace = { id: 'build', root: '/repo', name: 'Build' };
  fake.admitDeclaredWorkspaces.mockResolvedValue({
    results: [
      { name: 'Build', workspace },
      { name: 'Review', error: 'Try again.' },
    ],
  });
  expect(
    await presentation.hosts[0]!.addWorkspaceActions!.addDeclaredWorkspaces!({
      path: '/repo',
      names: ['Build', 'Review'],
    }),
  ).toEqual({
    results: [
      { name: 'Build', workspaceId: 'build' },
      { name: 'Review', error: 'Try again.' },
    ],
  });
  expect(fake.upsertWorkspace).toHaveBeenLastCalledWith({ workspace }, a.id);
  fake.admitWorkspace.mockResolvedValue(workspace);
  await presentation.hosts[0]!.addWorkspaceActions!.addWorkspace({
    name: 'Manual',
    path: '/repo',
    instructions: 'Keep small.',
  });
  expect(fake.admitWorkspace).toHaveBeenLastCalledWith(
    { name: 'Manual', root: '/repo', instructions: 'Keep small.' },
    a.id,
  );
  // The single-host adapter also captures its explicit host, never the last-connected transport.
  const singleBody = (route.type as (props: Record<string, unknown>) => ReactElement<Record<string, unknown>>)({
    ...route.props,
    allowGlobalActions: true,
  });
  const singleActions = element(singleBody, (props) => props.hostPresentation !== undefined).props
    .actions as import('@agimon-ai/po-core/native').NativeTemplateSessionsActions;
  fake.current.mockReturnValue({ hostId: b.id });
  await singleActions.discoverWorkspaces!('/repo');
  expect(fake.discoverWorkspaces).toHaveBeenLastCalledWith('/repo', a.id);
  await singleActions.addDeclaredWorkspaces!({ path: '/repo', names: ['Build', 'Review'] });
  expect(fake.admitDeclaredWorkspaces).toHaveBeenLastCalledWith({ path: '/repo', names: ['Build', 'Review'] }, a.id);
  expect(fake.upsertWorkspace).toHaveBeenLastCalledWith({ workspace }, a.id);
  await singleActions.addWorkspace!({ name: 'Manual', path: '/repo', instructions: 'Keep small.' });
  expect(fake.admitWorkspace).toHaveBeenLastCalledWith(
    { name: 'Manual', root: '/repo', instructions: 'Keep small.' },
    a.id,
  );

  unmount();
});

it('creates on the explicitly selected computer and retries visibility without another allocation', async () => {
  render();
  await flush();
  const screen = element(screens(render()), (props) => props.name === 'Sessions');
  const tab = (screen.props.children as () => ReactElement<Record<string, unknown>>)();
  const tabBody = (tab.type as (props: Record<string, unknown>) => ReactElement<Record<string, unknown>>)(tab.props);
  const route = tabBody.props.children as ReactElement<Record<string, unknown>>;
  const renderRoute = route.type as (props: Record<string, unknown>) => ReactElement<Record<string, unknown>>;
  const routeCursor = fake.cursor;
  let body = renderRoute(route.props);
  const presentation = element(body, (props) => props.hostPresentation !== undefined).props
    .hostPresentation as NonNullable<
    import('@agimon-ai/po-core/native').NativeTemplateSessionsProps['hostPresentation']
  >;
  presentation.hosts.find((host) => host.id === b.id)!.createGeneralSession!();
  fake.cursor = routeCursor;
  body = renderRoute(route.props);
  const sheet = element(body, (props) => props.context !== undefined);
  const target = sheet.props.target as { hostId: string };
  expect(target).toEqual({ hostId: b.id });
  const context = (
    sheet.props.context as (target: unknown) => import('@agimon-ai/po-core/web').WebPluginNewSessionContext
  )(target);
  const workspace = { id: 'internal', root: '/host/general', kind: 'session' };
  const session = { id: 'new', workspaceId: 'internal', cwd: '/host/general/one' };
  fake.createGeneral.mockResolvedValue({ sessionId: 'new', workspace, session });
  fake.waitForSession.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  expect(await context.createPlain('Weekend')).toContain('not appeared');
  expect(await context.createPlain('Weekend')).toBeUndefined();
  expect(fake.createGeneral).toHaveBeenCalledExactlyOnceWith(b.id, 'Weekend');
  expect(fake.upsertWorkspace).toHaveBeenCalledWith({ workspace }, b.id);
  expect(fake.upsertSession).toHaveBeenCalledWith({ session }, b.id);
  expect(fake.navigate).toHaveBeenLastCalledWith('Session', { sessionId: `${b.id}/new`, title: 'Session' });
  unmount();
});

it('renames or deletes a group only on the computer whose sessions carry it, never across computers', async () => {
  render();
  await flush();
  fake.states = [
    { host: a, status: 'connected' },
    { host: b, status: 'connected' },
  ];
  fake.options.changed(fake.states.slice());
  const summary = (groups: string[]) => ({ summary: { groups } });
  fake.store.state.byId = {
    [`${a.id}/one`]: summary(['notes']),
    [`${b.id}/two`]: summary(['notes', 'garden']),
  };
  const screen = element(screens(render()), (props) => props.name === 'Sessions');
  const tab = (screen.props.children as () => ReactElement<Record<string, unknown>>)();
  const tabBody = (tab.type as (props: Record<string, unknown>) => ReactElement<Record<string, unknown>>)(tab.props);
  const route = tabBody.props.children as ReactElement<Record<string, unknown>>;
  const body = (route.type as (props: Record<string, unknown>) => ReactElement<Record<string, unknown>>)(route.props);
  const actions = element(body, (props) => props.hostPresentation !== undefined).props
    .actions as import('@agimon-ai/po-core/native').NativeTemplateSessionsActions;
  expect(await actions.renameGroup!('garden', 'yard', b.id)).toBeUndefined();
  expect(fake.renameGroup).toHaveBeenCalledExactlyOnceWith('garden', 'yard', b.id);
  expect(await actions.renameGroup!('notes', 'journal', a.id)).toBeUndefined();
  expect(fake.renameGroup).toHaveBeenCalledWith('notes', 'journal', a.id);
  // Calling without explicit hostId in multi-host mode refuses rather than guessing by group name.
  expect(await actions.renameGroup!('notes', 'journal')).toHaveProperty('error');
  expect(await actions.deleteGroup!('notes')).toHaveProperty('error');
  expect(fake.renameGroup).toHaveBeenCalledTimes(2);
  expect(fake.deleteGroup).not.toHaveBeenCalled();
  unmount();
});

it('creates and deletes Po Cloud sessions over the cloud host, never the sealed hub routes', async () => {
  const cloud = {
    kind: 'cloud',
    id: '33333333-3333-4333-8333-333333333333',
    origin: 'https://cloud.example.com',
    label: 'Po Cloud',
    person: { issuer: 'https://cloud.example.com', subject: 'person' },
    networkId: 'org-1',
    workspaceId: 'ws-1',
  };
  fake.load.mockResolvedValue([a]);
  fake.cloudHosts = [cloud];
  render();
  await flush();
  const screen = element(screens(render()), (props) => props.name === 'Sessions');
  const tab = (screen.props.children as () => ReactElement<Record<string, unknown>>)();
  const tabBody = (tab.type as (props: Record<string, unknown>) => ReactElement<Record<string, unknown>>)(tab.props);
  const route = tabBody.props.children as ReactElement<Record<string, unknown>>;
  const renderRoute = route.type as (props: Record<string, unknown>) => ReactElement<Record<string, unknown>>;
  const routeCursor = fake.cursor;
  let body = renderRoute(route.props);
  const template = element(body, (props) => props.hostPresentation !== undefined);
  const presentation = template.props.hostPresentation as NonNullable<
    import('@agimon-ai/po-core/native').NativeTemplateSessionsProps['hostPresentation']
  >;
  presentation.hosts.find((host) => host.id === cloud.id)!.createGeneralSession!();
  fake.cursor = routeCursor;
  body = renderRoute(route.props);
  const sheet = element(body, (props) => props.context !== undefined);
  const target = sheet.props.target as { hostId: string };
  expect(target).toEqual({ hostId: cloud.id });
  const contextFor = sheet.props.context as import('../src/components/SessionSheets').NewSessionSheetProps['context'];
  expect(await contextFor(target).createPlain()).toBe('Review the profile and audience first.');
  expect(fake.createCloud).not.toHaveBeenCalled();
  fake.previewCloud.mockResolvedValueOnce({
    workspaceId: 'ws-1',
    choice: undefined,
    profiles: [],
    expectedAudience: 'org',
    expectedProfile: null,
  });
  const options = sheet.props.cloud as NonNullable<
    import('../src/components/SessionSheets').NewSessionSheetProps['cloud']
  >;
  const preview = await options.preview();
  expect(fake.previewCloud).toHaveBeenCalledWith(cloud, undefined, undefined);
  const context = contextFor(target, preview);
  fake.createCloud.mockResolvedValueOnce({ error: 'Po Cloud is busy.' });
  expect(await context.createPlain(' Review ')).toBe('Po Cloud is busy.');
  fake.createCloud.mockResolvedValueOnce({ sessionId: `${cloud.id}/s-1` });
  expect(await context.createPlain(' Review ')).toBeUndefined();
  expect(fake.createCloud).toHaveBeenLastCalledWith(cloud, { name: 'Review', preview });
  expect(fake.createGeneral).not.toHaveBeenCalled();
  expect(fake.navigate).toHaveBeenLastCalledWith('Session', { sessionId: `${cloud.id}/s-1`, title: 'Session' });
  // A cloud workspace's own new-session target starts in that workspace.
  const workspacePreview = { ...preview, workspaceId: 'ws-2' };
  const inWorkspace = contextFor({ workspaceId: cloud.id + '/ws-2', workspaceRoot: '/ws-2' }, workspacePreview);
  fake.createCloud.mockResolvedValueOnce({ sessionId: `${cloud.id}/s-2` });
  expect(await inWorkspace.createPlain()).toBeUndefined();
  expect(fake.createCloud).toHaveBeenLastCalledWith(cloud, {
    preview: workspacePreview,
    workspaceId: `${cloud.id}/ws-2`,
  });

  const actions = template.props.actions as import('@agimon-ai/po-core/native').NativeTemplateSessionsActions;
  // The card leaves at once and comes back when the computer refuses.
  const summary = { id: `${cloud.id}/s-1`, name: 'Review' };
  fake.store.state.byId[summary.id] = { summary };
  fake.removed.mockImplementationOnce(({ sessionId }: { sessionId: string }) => {
    delete fake.store.state.byId[sessionId];
  });
  // Like the real requests, it finds the session's workspace in the list, so it must start before the card leaves.
  fake.deleteCloud.mockImplementationOnce(async (_host: unknown, sessionId: string) =>
    fake.store.state.byId[sessionId] === undefined
      ? { error: 'This Po Cloud session has no workspace yet.' }
      : { error: 'No such session.' },
  );
  expect(await actions.removeSession(`${cloud.id}/s-1`)).toEqual({ error: 'No such session.' });
  expect(fake.removed).toHaveBeenCalledWith({ sessionId: summary.id });
  expect(fake.upsertSession).toHaveBeenLastCalledWith({ session: summary });
  fake.removed.mockClear();
  fake.deleteCloud.mockResolvedValueOnce(undefined);
  expect(await actions.removeSession(`${cloud.id}/s-1`)).toBeUndefined();
  expect(fake.deleteCloud).toHaveBeenLastCalledWith(cloud, `${cloud.id}/s-1`);
  expect(fake.removed).toHaveBeenCalledWith({ sessionId: `${cloud.id}/s-1` });
  expect(fake.stopSession).not.toHaveBeenCalled();
  // A request that throws is reported and the card comes back, instead of the sheet waiting forever.
  fake.store.state.byId[summary.id] = { summary };
  fake.removed.mockImplementationOnce(({ sessionId }: { sessionId: string }) => {
    delete fake.store.state.byId[sessionId];
  });
  fake.deleteCloud.mockRejectedValueOnce(new Error('Workspace is unavailable.'));
  expect(await actions.removeSession(`${cloud.id}/s-1`)).toEqual({ error: 'Workspace is unavailable.' });
  expect(fake.upsertSession).toHaveBeenLastCalledWith({ session: summary });

  // Groups show at once and return to the previous summary when the computer refuses them.
  fake.store.state.byId[summary.id] = { summary };
  fake.upsertSession.mockImplementation(({ session }: { session: { id: string } }) => {
    fake.store.state.byId[session.id] = { summary: session };
  });
  fake.setGroups.mockResolvedValueOnce({ error: 'Refused.' });
  const before = fake.upsertSession.mock.calls.length;
  expect(await actions.setSessionGroups!(summary.id, ['ops'])).toEqual({ error: 'Refused.' });
  expect(fake.upsertSession.mock.calls.slice(before)).toEqual([
    [{ session: { ...summary, groups: ['ops'] } }],
    [{ session: summary }],
  ]);
  fake.upsertSession.mockReset();
  unmount();
});

it('captures an assistant target for cancellation, explicit same-host retry and a plain Home assistant', async () => {
  render();
  await flush();
  fake.states = [
    { host: a, status: 'connected' },
    { host: b, status: 'connected' },
  ];
  fake.options.changed(fake.states.slice());
  const screen = element(screens(render()), (props) => props.name === 'Sessions');
  const tab = (screen.props.children as () => ReactElement<Record<string, unknown>>)();
  const tabBody = (tab.type as (props: Record<string, unknown>) => ReactElement<Record<string, unknown>>)(tab.props);
  const route = tabBody.props.children as ReactElement<Record<string, unknown>>;
  const renderRoute = route.type as (props: Record<string, unknown>) => ReactElement<Record<string, unknown>>;
  const routeCursor = fake.cursor;
  let body = renderRoute(route.props);
  const actions = element(body, (props) => props.hostPresentation !== undefined).props
    .actions as import('@agimon-ai/po-core/native').NativeTemplateSessionsActions;
  await actions.addCoordinator!(`${a.id}/work`);
  const sheet = () => {
    fake.cursor = routeCursor;
    body = renderRoute(route.props);
    return element(body, (props) => props.onCreate !== undefined && props.target !== undefined).props;
  };
  let recovery = sheet();
  expect(recovery.target).toEqual({ hostId: a.id, workspaceId: `${a.id}/work`, owner: `${a.id}/work` });
  (recovery.onClose as () => void)();
  expect(sheet().target).toBeNull();
  expect(fake.addCoordinator).not.toHaveBeenCalled();
  await actions.addCoordinator!(`${a.id}/work`);
  recovery = sheet();
  fake.current.mockReturnValue({ hostId: b.id });
  fake.addCoordinator.mockResolvedValueOnce({ error: 'Busy.' });
  const retry = recovery.onCreate as (
    target: unknown,
    profile: string,
    actAsCoordinator: boolean,
  ) => Promise<string | undefined>;
  expect(await retry(recovery.target, 'Careful', true)).toBe('Busy.');
  expect(sheet().target).toEqual(recovery.target);
  fake.addCoordinator.mockResolvedValueOnce({ sessionId: 'coord', created: true });
  expect(await retry(recovery.target, 'Careful', true)).toBeUndefined();
  expect(fake.addCoordinator).toHaveBeenLastCalledWith(`${a.id}/work`, a.id, 'Careful', true);
  expect(fake.navigate).toHaveBeenLastCalledWith('Session', { sessionId: `${a.id}/coord`, title: 'Session' });
  await actions.addCoordinator!(undefined, a.id);
  const home = sheet();
  expect(home.target).toEqual({ hostId: a.id, owner: `${a.id}/home` });
  fake.createGeneral.mockResolvedValueOnce({ sessionId: 'plain' });
  expect(await (home.onCreate as typeof retry)(home.target, 'Careful', false)).toBeUndefined();
  expect(fake.createGeneral).toHaveBeenLastCalledWith(a.id, undefined, 'Careful', true);
  expect(fake.addCoordinator).toHaveBeenCalledTimes(2);
  unmount();
});

it('sets Home loading true while a host is connecting and unanswered, and false once stalled or connected', async () => {
  fake.load.mockResolvedValue([a]);
  render();
  await flush();
  const homeView = () => {
    const home = element(screens(render()), (props) => props.name === 'Home');
    const route = (home.props.children as () => ReactElement<Record<string, unknown>>)();
    const cursor = fake.cursor;
    const screen = (route.type as (props: Record<string, unknown>) => ReactElement<Record<string, unknown>>)(
      route.props,
    );
    fake.cursor = cursor;
    return (screen.props.view as { state: { loading?: boolean } }).state;
  };
  fake.states = [{ host: a, status: 'connecting', httpReady: true, runtime: {} }];
  fake.options.changed(fake.states.slice());
  expect(homeView().loading).toBe(true);

  fake.states = [{ host: a, status: 'connecting', httpReady: true, feedStalled: true, runtime: {} }];
  fake.options.changed(fake.states.slice());
  expect(homeView().loading).toBe(false);

  fake.states = [{ host: a, status: 'connected', runtime: {} }];
  fake.options.changed(fake.states.slice());
  expect(homeView().loading).toBe(false);
  unmount();
});

function sessionHarness(
  sessionId: string,
  notice?: { refKind: string; refId: string; refRevision?: number; directReview?: true } | { activity: string },
) {
  const navigation = {
    navigate: fake.navigate,
    push: fake.navigate,
    goBack: vi.fn(),
    isFocused: vi.fn(() => true),
    popToTop: vi.fn(),
    setParams: vi.fn(),
    getState: () => ({ index: 0, routes: [{ name: 'Conversation' }] }),
  };
  const route = { params: { sessionId, title: 'Session', ...notice } };

  const mountSession = (routeCursor: number) => {
    fake.focusEffects = [];
    const screen = element(render(), (props) => props.name === 'Session');
    const sessionRouteEl = (screen.props.children as (props: unknown) => ReactElement<Record<string, unknown>>)({
      route,
      navigation,
    });
    const prevCursor = fake.cursor;
    fake.cursor = routeCursor;
    const tree = (sessionRouteEl.type as (props: Record<string, unknown>) => ReactElement<Record<string, unknown>>)(
      sessionRouteEl.props,
    );
    for (const index of fake.pending.splice(0)) fake.effects[index].cleanup = fake.effects[index].run() || undefined;
    const focusCleanup = fake.focusEffects.map((effect) => effect()).filter(Boolean) as Array<() => void>;
    fake.cursor = prevCursor;
    return { tree, sessionRouteEl, focusCleanup };
  };

  return { navigation, mountSession };
}

it('names an assistant by its own name and position in the header, beside the session title', async () => {
  fake.load.mockResolvedValue([a]);
  render();
  await flush();
  fake.states = [{ host: a, status: 'connected' }];
  fake.options.changed(fake.states.slice());
  const id = a.id + '/s1';
  const summary = {
    id,
    name: 'Pipeline review',
    profile: { name: 'mira-sales', displayName: 'Mira' },
    identity: { position: { id: 'sales', title: 'Director of Sales' } },
  };
  fake.railEntries.set(id, { summary, canInteract: true });
  const conversation = element(sessionHarness(id).mountSession(200).tree, (props) => props.name === 'Conversation');
  const header = JSON.stringify((conversation.props.options as { headerTitle: () => ReactElement }).headerTitle());
  for (const text of ['Mira', 'Director of Sales', 'Pipeline review']) expect(header).toContain(text);
  unmount();
});

it('names an assistant by its own name and position in the list without a template', async () => {
  render();
  await flush();
  fake.states = [
    { host: a, status: 'connected' },
    { host: b, status: 'disconnected' },
  ];
  fake.options.changed(fake.states.slice());
  const id = a.id + '/s1';
  const plain = a.id + '/s2';
  fake.store.state.byId = {
    [id]: { summary: { id, name: 'Pipeline review' } },
    [plain]: { summary: { id: plain, name: 'release' } },
  };
  fake.store.state.order = [id, plain];
  const identity = { name: 'Mira', role: 'Director of Sales', initials: 'M' };
  fake.railWorkspaces = [{ sessions: [{ id, assistant: true, identity }, { id: plain }] }];
  const screen = element(screens(render()), (props) => props.name === 'Sessions');
  const tab = (screen.props.children as () => ReactElement<Record<string, unknown>>)();
  const body = (tab.type as (props: Record<string, unknown>) => ReactElement<Record<string, unknown>>)(tab.props);
  expect((body.props.children as ReactElement<Record<string, unknown>>).props.sessions).toMatchObject([
    { id, title: 'Mira', role: 'Director of Sales', assistant: true },
    { id: plain, title: 'release', role: undefined },
  ]);
  unmount();
});

it.each(['revoked', 'resolved', 'pending'])('checks %s approval authority again on arrival', async (status) => {
  const { setPendingNoticeFocus } = await import('@agimon-ai/po-web-dashboard/core');
  vi.mocked(setPendingNoticeFocus).mockClear();
  fake.load.mockResolvedValue([a]);
  render();
  await flush();
  const sessionId = a.id + '/s1';
  const entry = {
    summary: { id: sessionId, name: 'Approval', pendingApprovalCount: status === 'resolved' ? 0 : 1 },
    canInteract: status !== 'revoked',
  };
  fake.railEntries.set(sessionId, entry);
  fake.store.state.byId[sessionId] = entry;
  fake.states = [{ host: a, status: 'connected' }];
  fake.options.changed(fake.states.slice());
  const { navigation, mountSession } = sessionHarness(sessionId, { refKind: 'approval', refId: 'req-42' });
  mountSession(200);
  expect(navigation.setParams).toHaveBeenCalledWith({ refKind: undefined, refId: undefined });
  if (status === 'pending') {
    expect(setPendingNoticeFocus).toHaveBeenCalledWith({ sessionId, ref: { kind: 'approval', id: 'req-42' } });
  } else expect(setPendingNoticeFocus).not.toHaveBeenCalled();
  unmount();
});

it.each(['approval', 'feedback'])(
  'opens one exact %s for a dormant session without searching the transcript or answering it',
  async (refKind) => {
    const { setPendingNoticeFocus } = await import('@agimon-ai/po-web-dashboard/core');
    vi.mocked(setPendingNoticeFocus).mockClear();
    fake.load.mockResolvedValue([a]);
    render();
    await flush();
    const sessionId = a.id + '/s1';
    // No live count: the review reads the saved request itself and reports when it is gone.
    const entry = {
      summary: { id: sessionId, name: 'Tuck', dormant: true, pendingApprovalCount: 0 },
      canInteract: true,
    };
    fake.railEntries.set(sessionId, entry);
    fake.store.state.byId[sessionId] = entry;
    fake.states = [{ host: a, status: 'connected' }];
    fake.options.changed(fake.states.slice());
    const { navigation, mountSession } = sessionHarness(sessionId, {
      refKind,
      refId: 'req-42',
      refRevision: 3,
      directReview: true,
    });
    mountSession(200);
    expect(navigation.setParams).toHaveBeenCalledWith({
      refKind: undefined,
      refId: undefined,
      refRevision: undefined,
      directReview: undefined,
    });
    expect(setPendingNoticeFocus).not.toHaveBeenCalled();
    const sheet = element(mountSession(200).tree, (props) => 'review' in props);
    expect(sheet.props).toMatchObject({ open: true, review: { kind: refKind, id: 'req-42', revision: 3 } });
    (sheet.props.onOpenChange as (open: boolean) => void)(false);
    const closed = element(mountSession(200).tree, (props) => 'review' in props);
    expect(closed.props).toMatchObject({ open: false, review: undefined });
    unmount();
  },
);

it('forwards review notice refs to pending focus and leaves them for ActivitySheet instead of App feedback/approval consumer', async () => {
  const { setPendingNoticeFocus } = await import('@agimon-ai/po-web-dashboard/core');
  const noticeStore = await vi.importActual<typeof import('@agimon-ai/po-web-dashboard/core')>(
    '@agimon-ai/po-web-dashboard/core',
  );
  vi.mocked(setPendingNoticeFocus).mockClear();
  fake.load.mockResolvedValue([a]);
  render();
  await flush();
  const sessionId = a.id + '/s1';
  const entry = {
    summary: { id: sessionId, name: 'Review', pendingApprovalCount: 0 },
    canInteract: true,
  };
  fake.railEntries.set(sessionId, entry);
  fake.store.state.byId[sessionId] = entry;
  fake.states = [{ host: a, status: 'connected' }];
  fake.options.changed(fake.states.slice());
  // Seed real inAppNoticeStore with a review pending focus and confirm App's feedback/approval consumer leaves it alone.
  noticeStore.setPendingNoticeFocus({ sessionId, ref: { kind: 'review', id: 'esc-7' } });
  const { navigation, mountSession } = sessionHarness(sessionId, { refKind: 'review', refId: 'esc-7' });
  mountSession(200);
  expect(navigation.setParams).toHaveBeenCalledWith({ refKind: undefined, refId: undefined });
  expect(setPendingNoticeFocus).toHaveBeenCalledWith({ sessionId, ref: { kind: 'review', id: 'esc-7' } });
  expect(noticeStore.peekPendingNoticeFocus(sessionId)).toMatchObject({ ref: { kind: 'review', id: 'esc-7' } });
  noticeStore.clearPendingNoticeFocus(sessionId);
  unmount();
});

it('writes a welcome example to the conversation draft and places the cursor after the inserted text', async () => {
  fake.load.mockResolvedValue([a]);
  render();
  await flush();
  const sessionId = `${a.id}/s1`;
  const entry = { summary: { id: sessionId, name: 'Fix build', workspaceId: `${a.id}/w1` }, canInteract: true };
  fake.railEntries.set(sessionId, entry);
  fake.store.state.byId[sessionId] = entry;
  fake.states = [{ host: a, status: 'connected' }];
  fake.options.changed(fake.states.slice());
  const { navigation, mountSession } = sessionHarness(sessionId);
  const { tree } = mountSession(200);
  const screen = element(tree, (p) => p.name === 'Conversation');
  const body = (screen.props.children as (props: { navigation: typeof navigation }) => ReactElement)({ navigation });
  const { welcome, composer, draftStore } = element(body, (p) => !!p.draftStore).props as {
    welcome: ReactElement<{ onInsert(text: string): void; readDraft(): string }>;
    composer: { inputRef: { current: { focus(): void; setSelection(start: number, end: number): void } | null } };
    draftStore: { state: Record<string, string> };
  };
  const input = { focus: vi.fn(), setSelection: vi.fn() };
  composer.inputRef.current = input;
  const frames: Array<() => void> = [];
  vi.stubGlobal('requestAnimationFrame', (frame: () => void) => frames.push(frame));
  try {
    const example = 'Help me plan dinner';
    expect(welcome.props.readDraft()).toBe('');
    welcome.props.onInsert(example);
    expect(draftStore.state[sessionId]).toBe(example);
    expect(welcome.props.readDraft()).toBe(example);
    frames.shift()!();
    expect(input.focus).toHaveBeenCalledTimes(1);
    expect(input.setSelection).toHaveBeenCalledWith(example.length, example.length);
  } finally {
    vi.unstubAllGlobals();
    unmount();
  }
});

it('appends one unsent task draft and waits for the native conversation transition before focus', async () => {
  fake.load.mockResolvedValue([a]);
  render();
  await flush();
  const sessionId = `${a.id}/s1`;
  const entry = { summary: { id: sessionId, name: 'Fix build', workspaceId: `${a.id}/w1` }, canInteract: true };
  fake.railEntries.set(sessionId, entry);
  fake.store.state.byId[sessionId] = entry;
  fake.states = [{ host: a, status: 'connected' }];
  fake.options.changed(fake.states.slice());
  const { navigation, mountSession } = sessionHarness(sessionId);
  const { tree } = mountSession(200);
  const listeners = element(tree, (p) => !!p.screenListeners).props.screenListeners as {
    transitionStart(): void;
    transitionEnd(): void;
  };
  const screen = element(tree, (p) => p.name === 'Conversation');
  const body = (screen.props.children as (props: { navigation: typeof navigation }) => ReactElement)({ navigation });
  const { slotProps, composer, draftStore } = element(body, (p) => !!p.draftStore).props as {
    slotProps: {
      handoffComposerDraft(text: string): void;
      appendComposerDraft(text: string): void;
      takeComposerDraft(): string;
    };
    composer: { inputRef: { current: { focus(): void } | null } };
    draftStore: { state: Record<string, string> };
  };
  const focus = vi.fn();
  composer.inputRef.current = { focus };
  slotProps.appendComposerDraft('Existing.');
  vi.useFakeTimers();
  try {
    navigation.isFocused.mockReturnValueOnce(false);
    slotProps.handoffComposerDraft('Stale');
    entry.canInteract = false;
    slotProps.handoffComposerDraft('Read only');
    entry.canInteract = true;
    expect(navigation.popToTop).not.toHaveBeenCalled();
    listeners.transitionStart();
    slotProps.handoffComposerDraft('Follow up.');
    slotProps.handoffComposerDraft('Follow up.');
    expect(navigation.popToTop).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(100);
    expect(focus).not.toHaveBeenCalled();
    listeners.transitionEnd();
    vi.advanceTimersByTime(100);
    expect(focus).toHaveBeenCalledTimes(1);
    expect(draftStore.state[sessionId]).toBe('Existing. Follow up.');
    expect(slotProps.takeComposerDraft()).toBe('Existing. Follow up.');
    slotProps.appendComposerDraft('> private excerpt');
    expect(slotProps.takeComposerDraft()).toBe('');
    slotProps.handoffComposerDraft('Overwrite');
    expect(draftStore.state[sessionId]).toBe('> private excerpt');
  } finally {
    vi.useRealTimers();
    unmount();
  }
});

it('hides Session header clock/status when unlisted, updates title from listing, and releases/restores focus and hold when missing', async () => {
  fake.load.mockResolvedValue([a]);
  render();
  await flush();
  const sessionId = `${a.id}/s1`;
  const childId = `${a.id}/child`;
  const { navigation, mountSession } = sessionHarness(sessionId);

  // 1. Connecting host (not listed): no clock and no status in either template or built-in header.
  fake.states = [{ host: a, status: 'connecting', httpReady: true }];
  fake.options.changed(fake.states.slice());
  fake.railEntries.set(sessionId, {
    summary: { id: sessionId, name: 'Fix build', workspaceId: `${a.id}/w1` },
    canInteract: true,
    status: 'running',
    clock: { label: 'Running', since: 1_000 },
  });
  const routeCursor = 200;
  let mounted = mountSession(routeCursor);
  const stackScreen = element(mounted.tree, (props) => props.name === 'Conversation');
  const convOptions = stackScreen.props.options as { headerTitle: () => ReactElement };
  const builtInHeader = JSON.stringify(convOptions.headerTitle());
  expect(builtInHeader).toContain('Fix build');
  expect(builtInHeader).not.toContain('Running');
  expect(builtInHeader).not.toContain('running');
  const convChild = (
    stackScreen.props.children as (props: { navigation: typeof navigation }) => ReactElement<Record<string, unknown>>
  )({ navigation });
  const liveScreen = element(convChild, (props) => props.header !== undefined);
  expect(liveScreen.props.header).toMatchObject({ title: 'Fix build', status: '' });
  expect((liveScreen.props.header as Record<string, unknown>).clock).toBeUndefined();
  expect(fake.holdSessionChannels).toHaveBeenCalledWith(sessionId);

  // 2. Listed host with session present: focus stays on sessionId, hold stays active without re-acquiring.
  fake.states = [{ host: a, status: 'connected' }];
  fake.options.changed(fake.states.slice());
  fake.open.mockClear();
  fake.holdSessionChannels.mockClear();
  fake.releaseSessionChannels.mockClear();
  mounted = mountSession(routeCursor);
  expect(fake.open).toHaveBeenLastCalledWith(sessionId);
  expect(fake.releaseSessionChannels).not.toHaveBeenCalled();

  const vault = { id: 'vault', pluginId: a.id + '/vault', label: 'Vault', detail: '', component: 'vaultPanel' };
  fake.panels.set(a.id, [vault]);
  const slot = element(mounted.tree, (props) => props.slotProps !== undefined).props.slotProps as {
    openSettings(section: string, options: object): void;
  };
  slot.openSettings('vault', { environmentId: 'work' });
  const origin = { sessionId, workspaceId: a.id + '/w1' };
  expect(fake.navigate).toHaveBeenLastCalledWith('SettingsPanel', {
    id: 'vault',
    title: 'Vault',
    hostId: a.id,
    environmentId: 'work',
    origin,
  });

  // 3. Session disappears while listed: EmptyState renders, focus and hold are released.
  fake.railEntries.delete(sessionId);
  fake.open.mockClear();
  mounted = mountSession(routeCursor);
  const missingScreen = element(mounted.tree, (props) => props.name === 'Conversation');
  const missingBody = (
    missingScreen.props.children as (props: { navigation: typeof navigation }) => ReactElement<Record<string, unknown>>
  )({ navigation });
  expect(missingBody.type).toBe('empty');
  expect(missingBody.props.title).toBe('No longer listed on a.example.com');
  expect(fake.open).toHaveBeenLastCalledWith(null);
  expect(fake.releaseSessionChannels).toHaveBeenCalledWith(sessionId);

  // 4. Session comes back: hold and focus are restored on parent.
  fake.railEntries.set(sessionId, {
    summary: { id: sessionId, name: 'Fix build', workspaceId: `${a.id}/w1` },
    canInteract: true,
  });
  fake.railEntries.set(childId, {
    summary: { id: childId, name: 'Child step', workspaceId: `${a.id}/w1` },
    canInteract: true,
  });
  fake.transientTabs.set(sessionId, [{ id: 'tab-child', label: 'Child', targetSessionId: childId, panel: 'panel' }]);
  fake.open.mockClear();
  fake.holdSessionChannels.mockClear();
  mounted = mountSession(routeCursor);
  expect(fake.holdSessionChannels).toHaveBeenCalledWith(sessionId);
  expect(fake.open).toHaveBeenLastCalledWith(sessionId);

  // 5. With a child tab selected: disappearing releases hold and focus; coming back restores hold on owner and focus on childId.
  const nav = element(
    mounted.tree,
    (props) => typeof (props.screenListeners as { state?: unknown } | undefined)?.state === 'function',
  );
  (nav.props.screenListeners as { state: (event: unknown) => void }).state({
    data: {
      state: {
        index: 1,
        routes: [{ name: 'Conversation' }, { name: 'ActivityDetail', params: { tabId: 'tab-child' } }],
      },
    },
  });
  fake.open.mockClear();
  mounted = mountSession(routeCursor);
  expect(fake.open).toHaveBeenLastCalledWith(childId);

  fake.railEntries.delete(sessionId);
  fake.open.mockClear();
  fake.releaseSessionChannels.mockClear();
  mounted = mountSession(routeCursor);
  const detailScreen = element(mounted.tree, (props) => props.name === 'ActivityDetail');
  const detailBody = (
    detailScreen.props.children as (props: {
      route: { params: { tabId: string } };
      navigation: typeof navigation;
    }) => ReactElement<Record<string, unknown>>
  )({ route: { params: { tabId: 'tab-child' } }, navigation });
  expect(detailBody.type).toBe('empty');
  expect(fake.open).toHaveBeenLastCalledWith(null);
  expect(fake.releaseSessionChannels).toHaveBeenCalledWith(sessionId);

  fake.railEntries.set(sessionId, {
    summary: { id: sessionId, name: 'Fix build', workspaceId: `${a.id}/w1` },
    canInteract: true,
  });
  fake.open.mockClear();
  fake.holdSessionChannels.mockClear();
  mounted = mountSession(routeCursor);
  expect(fake.holdSessionChannels).toHaveBeenCalledWith(sessionId);
  expect(fake.open).toHaveBeenLastCalledWith(childId);
  unmount();
});

it('passes owner authority and the renderer to both focused transcript surfaces, and resolves child rights at use time', async () => {
  fake.load.mockResolvedValue([a]);
  render();
  await flush();
  const owner = a.id + '/owner';
  const child = a.id + '/step';
  const entry = { summary: { id: owner, name: 'Review' }, attach: 'attached', canInteract: true };
  fake.store.state.byId[owner] = entry;
  fake.railEntries.set(owner, entry);
  fake.store.state.byId[child] = { summary: { id: child }, attach: 'attached', canInteract: false };
  fake.states = [{ host: a, status: 'connected' }];
  fake.options.changed(fake.states.slice());
  const { navigation, mountSession } = sessionHarness(owner);
  const { tree } = mountSession(200);
  const screen = element(tree, (p) => p.name === 'Conversation');
  const body = (screen.props.children as (props: { navigation: typeof navigation }) => ReactElement)({ navigation });
  const props = element(body, (p) => !!p.draftStore).props.slotProps as {
    ownerLiveStatus: { authorization: string };
    resolveSessionLiveStatus(id: string): { authorization: string };
    renderThread(id: string): ReactElement<Record<string, unknown>>;
    renderSessionTranscript(id: string): ReactElement<Record<string, unknown>>;
  };
  expect(props.ownerLiveStatus.authorization).toBe('interactive');
  expect(props.resolveSessionLiveStatus(child).authorization).toBe('read-only');
  for (const view of [props.renderThread('review'), props.renderSessionTranscript(child)]) {
    expect(view.props.slotProps).toBe(props);
    expect(view.props.sessionToolRenderer).toBeTypeOf('function');
  }
  fake.store.state.byId[child] = { summary: { id: child }, attach: 'refused' };
  expect(props.resolveSessionLiveStatus(child).authorization).toBe('denied');
});

it('opens a Cloud Home mention on its original host without opening another session', async () => {
  const cloud = { ...a, kind: 'cloud', person: { issuer: a.origin, subject: 'person' }, networkId: 'org' };
  fake.load.mockResolvedValue([]);
  fake.cloudHosts = [cloud];
  const id = a.id + '/s';
  const entry = { summary: { id, name: 'Design' } };
  fake.store.state.byId[id] = entry;
  fake.homeResult.sessions = [{ id, entry }];
  fake.summaries.set(id, {
    hostMode: 'cloud',
    attention: [{ mentionId: 'mention', messageId: 'opaque', kind: 'mention', createdAt: 1 }],
  });
  render();
  await flush();
  const home = element(screens(render()), (props) => props.name === 'Home');
  const route = (home.props.children as () => ReactElement<Record<string, unknown>>)();
  const screen = (route.type as (props: Record<string, unknown>) => ReactElement<Record<string, unknown>>)(route.props);
  const section = element(screen.props.attentionSlot, (props) => !!props.attention);
  expect(section.props.attention).toMatchObject({ mentions: 1, replies: 0, partial: false });
  const [row] = (section.props.attention as { rows: { sessionId: string; messageId: string }[] }).rows;
  (section.props.onOpen as (id: string, message: string) => void)(row!.sessionId, row!.messageId);
  expect(fake.navigate).toHaveBeenLastCalledWith('Session', {
    sessionId: id,
    title: 'Design',
    refKind: 'message',
    refId: 'opaque',
  });
  unmount();
});

it('does not reopen a cached linked computer on restart', async () => {
  const cloud = { ...a, kind: 'cloud', person: { issuer: a.origin, subject: 'person' }, networkId: 'org' };
  fake.load.mockResolvedValue([]);
  fake.cloudHosts = [
    cloud,
    {
      ...cloud,
      id: b.id,
      computer: { hostId: 'relay', generation: 3, protocolVersion: 1, state: 'online', grantEpoch: 'e1' },
    },
  ];
  render();
  await flush();
  expect(fake.connect).toHaveBeenCalledExactlyOnceWith(cloud);
  unmount();
});
