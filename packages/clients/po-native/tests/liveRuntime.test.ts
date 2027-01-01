vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'device-only',
  getItem: vi.fn(() => null),
  setItem: vi.fn(),
}));
vi.mock('../src/services/nativePush', () => ({
  presentNativeForegroundNotice: vi.fn(() => 'suppressed'),
}));
vi.mock('expo-file-system', () => ({
  File: class {
    exists = false;
    writeSync = vi.fn();
  },
  Directory: class {
    exists = false;
    create = vi.fn();
  },
  Paths: { document: '/documents' },
}));
import type { SessionServiceState, TranscriptPage } from '@agimon-ai/po-core/sessionProtocol';
import type { BeforeComposerSubmit, FileLinkSource, TransientTab } from '@agimon-ai/po-core/web';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchWithStepUp } from '../src/services/deviceTrust';
import type { PluginRuntimeOptions } from '../src/services/pluginRuntime';

// The registry, connection, plugin and session runtimes are boundaries: these tests pin which scope the
// phone's plugin registry exposes as the user navigates, not how each of those services behaves.
const core = vi.hoisted(() => {
  const statuses = new Map<string, Record<string, string>>();
  return {
    statuses,
    traceStore: <S>(_name: string, store: S) => store,
    sessionStoreFor: vi.fn((sessionId: string) => ({ state: { statuses: statuses.get(sessionId) ?? {} } })),
    openTransientTab: vi.fn(),
    sessionsStore: {
      state: {
        activeId: null as string | null,
        byId: {} as Record<string, { summary: object; canInteract?: boolean }>,
      },
    },
    activateWebPluginSession: vi.fn(),
    activateWebPluginWorkspace: vi.fn(),
    bindSessionWebWorkspace: vi.fn(),
    removeSessionWebPlugins: vi.fn(),
    setActiveSession: vi.fn(),
    applySessionsSnapshot: vi.fn(),
    applySessionUpsert: vi.fn(),
    applySessionRemoved: vi.fn(),
    applyCaptureFrame: vi.fn(),
    disconnectCaptures: vi.fn(),
    dropSessionStore: vi.fn(),
    applyWorkspaceRemoved: vi.fn(),
    sendHubFrame: vi.fn(),
    composerActorId: vi.fn(),
    composerSubmitBinding: vi.fn(),
    onBeforeComposerSubmit: vi.fn((_listener: BeforeComposerSubmit) => vi.fn()),
    onComposerSubmitted: vi.fn(() => vi.fn()),
    onCaptureStatus: vi.fn(() => vi.fn()),
    sessionModes: { active: vi.fn((): string[] => []), subscribe: vi.fn(() => vi.fn()) },
    heldVoiceSessions: {
      state: new Map<string, number>(),
      listeners: new Set<() => void>(),
      subscribe(listener: () => void) {
        this.listeners.add(listener);
        return { unsubscribe: () => this.listeners.delete(listener) };
      },
    },

    heldSessionChannelTypes: {
      state: new Map<string, Map<string, number>>(),
      subscribe: () => ({ unsubscribe: () => undefined }),
    },
    transientTabsStore: {
      state: {} as Record<string, TransientTab[]>,
      listeners: new Set<() => void>(),
      subscribe(listener: () => void) {
        this.listeners.add(listener);
        return { unsubscribe: () => this.listeners.delete(listener) };
      },
    },
  };
});

const tabRegistry = vi.hoisted(() => ({
  installed: true,
  sessionToolRenderer: vi.fn(),
  pluginFileLinks: vi.fn((): FileLinkSource[] => []),
  listeners: new Set<() => void>(),
}));
vi.mock('../../../core/po-web-dashboard/src/web/lib/pluginRegistry', () => ({
  sessionToolRenderer: tabRegistry.sessionToolRenderer,
  sessionWebPluginsInstalled: () => tabRegistry.installed,
  pluginFileLinks: tabRegistry.pluginFileLinks,
  pluginModes: () => [],
  pluginActivityGroups: () => [],
  pluginDockFaces: () => [],
  pluginSelectionAxes: () => [],
  isDesktopClient: () => false,
  webPluginRegistryRevision: () => 0,
  subscribeWebPluginRegistry: (listener: () => void) => {
    tabRegistry.listeners.add(listener);
    return () => tabRegistry.listeners.delete(listener);
  },
}));

const boundaries = vi.hoisted(() => ({
  grantPause: vi.fn(async () => undefined),
  appState: vi.fn((_event: string, _listener: (state: string) => void) => ({ remove: vi.fn() })),
  updates: {
    startup: vi.fn(),
    check: vi.fn(),
    selectSession: vi.fn(),
    selectSessionOutcome: vi.fn(),
    incomplete: vi.fn(),
    generationKey: vi.fn(),
    publicationRoute: vi.fn(),
    routeGeneration: vi.fn(),
    catalog: vi.fn(),
    close: vi.fn(),
    versions: vi.fn(),
    installPending: vi.fn(),
    swapPrevious: vi.fn(),
  },
  frames: [] as ((sessionId: string, frame: Record<string, unknown>, replay: boolean) => void)[],
  hub: undefined as
    | {
        onChannel(frame: Record<string, unknown>): void;
        onSessions(sessions: object[]): void;
        onWorkspaces(workspaces: { id: string; root?: string }[]): void;
        onNotice(sessionId: string, frame: Record<string, unknown>): void;
        onThreadFrame(sessionId: string, threadId: string, frame: Record<string, unknown>): void;
        onReconnectNeeded(): void;
        onUpdateRequired?(): void;
        onCompositions?(): void;
      }
    | undefined,
  runtimes: [] as PluginRuntimeOptions['runtime'][],
  pluginOptions: [] as PluginRuntimeOptions[],
  updatesOnError: undefined as ((error: unknown) => void) | undefined,
  plugins: {
    mount: vi.fn(),
    mounted: vi.fn(() => false),
    unmount: vi.fn(),
    dispatch: vi.fn(),
    stop: vi.fn(),
    fence: vi.fn(),
    fenceAll: vi.fn(),
    narrow: vi.fn(),
    activeUiRevision: vi.fn(() => undefined as number | undefined),
  },
  session: { watchChildSessionTranscript: vi.fn(() => vi.fn()), focus: vi.fn(), stop: vi.fn() },
  connection: { client: {}, request: vi.fn(), close: vi.fn(), hub: { readHome: vi.fn(), watchSessions: vi.fn() } },
}));

vi.mock('@agimon-ai/po-web-dashboard/core', async () => ({
  configureOfflineOutboxStorage: async () => undefined,
  purgeOutboxForAuthority: async () => undefined,
  ...core,
  heldSessionChannels: (await import('../../../core/po-web-dashboard/src/web/stores/sessionChannelHoldsStore'))
    .heldSessionChannels,
  holdSessionChannels: (await import('../../../core/po-web-dashboard/src/web/stores/sessionChannelHoldsStore'))
    .holdSessionChannels,
  dispatchHeldSessionChannel: (await import('../../../core/po-web-dashboard/src/web/stores/sessionChannelHoldsStore'))
    .dispatchHeldSessionChannel,
  ...(await import('../../../core/po-web-dashboard/src/web/lib/hostIdentity')),
  ...(await import('../../../core/po-web-dashboard/src/web/lib/homeReadState')),
  activateWebPluginHost: vi.fn(),
  webPluginRegistryForHost: () => ({
    isEphemeralChannel: (_id: string, type: string) => type === 'pulse',
    activateWebPluginSession: core.activateWebPluginSession,
    activateWebPluginWorkspace: core.activateWebPluginWorkspace,
  }),
  createToolCompletionTabs: vi.fn(
    (await import('../../../core/po-web-dashboard/src/web/lib/toolCompletionTabs')).createToolCompletionTabs,
  ),
  bindSessionFileLinkModes: vi.fn(() => {
    const stop = bindFileLinkModes(core.sessionModes);
    return vi.fn(stop);
  }),
  createWebMcpSimulator: vi.fn(
    (await import('../../../core/po-web-dashboard/src/web/lib/webmcpSimulator')).createWebMcpSimulator,
  ),
  dropThreads: vi.fn(),
  dropTransientTabs: vi.fn(),
  applyThreadTranscriptFrame: vi.fn(() => false),
  resubscribeThreads: vi.fn(),
  threadStoreKey: (sessionId: string, threadId: string) => `thread:${sessionId}:${threadId}`,
  applySessionBacklog: vi.fn(),
  applySessionFrame: vi.fn(),
  applyWorkspacesSnapshot: vi.fn(),
  applyWorkspaceUpsert: vi.fn(),
  beginSessionReplay: vi.fn(),
  claimDialogMenu: vi.fn(),
  clearPendingMenu: vi.fn(),
  createPagedTranscript: vi.fn(() => ({
    initialize: vi.fn(async () => {}),
    attachReader: vi.fn(),
    detachReader: vi.fn(),
    dispose: vi.fn(),
  })),
  NATIVE_TRANSCRIPT_BYTE_BUDGET: 8 * 1024 * 1024,
  bindSessionProtocol: vi.fn(() => vi.fn()),
  bindThreadReader: vi.fn(() => vi.fn()),
  releaseProtocolTranscript: vi.fn(),
  dispatchChannelFrame: vi.fn(),
  endSessionReplay: vi.fn(),
  invokeServerMethod: vi.fn(),
  markSocketClosed: vi.fn(),
  markUpdateRequired: vi.fn(),
  onHubConnected: vi.fn(),
  refreshSessionFacts: vi.fn(),
  refreshSessionStats: vi.fn(),
  resetSessionStore: vi.fn(),
  sendFrame: vi.fn(),
}));

vi.mock('@agimon-ai/po-web-dashboard/types', () => ({
  SESSION_BACKLOG_TYPE: 'session_backlog',
  THREAD_BACKLOG_TYPE: 'thread_backlog',
  THREAD_FRAME_TYPE: 'thread_frame',
  SESSION_FRAME_TYPE: 'session_frame',
  SESSION_REMOVED_TYPE: 'session_removed',
  SESSION_UPSERT_TYPE: 'session_upsert',
  SESSIONS_SNAPSHOT_TYPE: 'sessions_snapshot',
  WORKSPACE_REMOVED_TYPE: 'workspace_removed',
  WORKSPACE_UPSERT_TYPE: 'workspace_upsert',
  WORKSPACES_SNAPSHOT_TYPE: 'workspaces_snapshot',
  subscribeFrame: (sessionId: string) => ({ type: 'subscribe', sessionId }),
  unsubscribeFrame: (sessionId: string) => ({ type: 'unsubscribe', sessionId }),
}));

vi.mock('@agimon-ai/po-core/web', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-core/web')>()),
  sessionApiPath: (sessionId: string) => `/api/workspaces/workspace/sessions/${encodeURIComponent(sessionId)}`,
}));
vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: boundaries.appState },
}));
vi.mock('../src/services/bundleUpdates', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/bundleUpdates')>()),
  createNativeBundleUpdates: (options: { onError: (error: unknown) => void }) => {
    boundaries.updatesOnError = options.onError;
    return { cache: {}, ...boundaries.updates };
  },
}));
vi.mock('../src/services/hostModules', () => ({
  hostModules: {},
  hostModulesForHost: () => ({}),
  noteHostOwner: () => undefined,
}));
vi.mock('../src/services/deviceTrust', () => ({
  fetchWithStepUp: vi.fn(),
  hostDisplayName: (host: { displayName?: string; origin: string }) => host.displayName ?? host.origin,
}));
vi.mock('../src/app/nativeTemplate', () => ({ setNativeTemplateChoice: vi.fn() }));
vi.mock('../src/services/pluginRuntime', () => ({
  createPluginRuntime: (options: PluginRuntimeOptions) => {
    boundaries.runtimes.push(options.runtime);
    boundaries.pluginOptions.push(options);
    return boundaries.plugins;
  },
}));
vi.mock('../src/services/sessionRuntime', () => ({
  startSessionRuntime: vi.fn(
    (
      _client: unknown,
      onFrame: (typeof boundaries.frames)[number],
      _hostId?: string,
      onToolFrame?: (typeof boundaries.frames)[number],
    ) => {
      boundaries.frames.push((sessionId, frame, replay) => {
        onFrame(sessionId, frame, replay);
        onToolFrame?.(sessionId, frame, replay);
      });
      return boundaries.session;
    },
  ),
  whenConnected: vi.fn(() => false),
}));
vi.mock('../src/services/accountClient', async () => ({
  receiveGrantPause: boundaries.grantPause,
  accountGeneration: new (await import('@tanstack/store')).Store(0),
  loadLocalAccount: async () => ({ issuer: 'issuer', subject: 'owner' }),
  selectedIdentityIssuer: async () => 'issuer',
}));
vi.mock('../src/services/homeCacheStorage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/homeCacheStorage')>();
  const { Effect, Layer } = await import('effect');
  const nativeHomeCache = { read: vi.fn(), write: vi.fn() };
  return {
    ...actual,
    nativeHomeCache,
    HomeCacheStorageLive: Layer.succeed(actual.HomeCacheStorageTag, {
      read: (key) => Effect.promise(() => Promise.resolve(nativeHomeCache.read(key))),
      write: (key, entry) =>
        Effect.promise(() => Promise.resolve(nativeHomeCache.write(key, entry)).then(() => undefined)),
      purgeHost: () => Effect.void,
      purgeAll: () => Effect.void,
    }),
  };
});
vi.mock('../src/services/connection', () => ({
  createConnection: (options: NonNullable<typeof boundaries.hub>) => {
    boundaries.hub = options;
    return boundaries.connection;
  },
}));

import {
  applySessionFrame,
  bindSessionFileLinkModes,
  createToolCompletionTabs,
  createPagedTranscript,
  createWebMcpSimulator,
  dispatchChannelFrame,
  heldSessionChannels,
  markSocketClosed,
  markUpdateRequired,
  resubscribeThreads,
} from '@agimon-ai/po-web-dashboard/core';

import { bindFileLinkModes, fileTabForPath } from '../../../core/po-web-dashboard/src/web/lib/composition';
import { createAppLifecycle } from '../src/app/controllers/appLifecycle';
import { bindAppVoice, startLiveRuntime, type LiveRuntime } from '../src/app/liveRuntime';
import { accountGeneration } from '../src/services/accountClient';
import type { HostRecord, TrustedSession } from '../src/services/deviceTrust';
import { nativeHomeCache } from '../src/services/homeCacheStorage';
import { hostSnapshots } from '../src/services/hostSnapshots';
import { startSessionRuntime } from '../src/services/sessionRuntime';

const composition = (id: string) => ({
  id,
  revision: 1,
  manifestUrl: `/compositions/${id}/manifest`,
  rawAssetBaseUrl: `/compositions/${id}`,
  pluginEntries: [['p', '/p.js']],
  plugins: ['p'],
});

function summarize(sessionId: string, summary: Record<string, unknown>) {
  core.sessionsStore.state.byId[sessionId] = { summary };
}

const snapshotFields = { name: 'Session', cwd: '/work', createdAt: '2026-01-01', updatedAt: '2026-01-02' };

/** The hub's session rows: every summarized session except `removed`. */
function sessions(removed?: string) {
  boundaries.hub?.onSessions(
    Object.entries(core.sessionsStore.state.byId).flatMap(([id, { summary }]) =>
      id === removed ? [] : [{ ...snapshotFields, id, ...summary }],
    ),
  );
}

function lastCall(mock: ReturnType<typeof vi.fn>) {
  return mock.mock.calls.at(-1);
}

const started: LiveRuntime[] = [];
afterEach(() => {
  for (const runtime of started.splice(0)) runtime.close();
});

async function start(hostId?: string) {
  const runtime = startLiveRuntime(
    { http: {}, channels: {} } as unknown as TrustedSession,
    { id: hostId, signer: { publicKey: 'key' } } as unknown as HostRecord,
    vi.fn(),
  );
  started.push(runtime);
  // Lets the startup composition request settle so it cannot interleave with a test's navigation.
  await vi.waitFor(() => expect(boundaries.connection.request).toHaveBeenCalled());
  await vi.waitFor(() => expect(boundaries.updates.check).toHaveBeenCalled());
  await Promise.resolve();
  await Promise.resolve();
  return runtime;
}

beforeEach(() => {
  vi.clearAllMocks();
  boundaries.updates.startup.mockResolvedValue(undefined);
  boundaries.updates.check.mockImplementation(async (body) => ({
    catalog: { ...body, workspaces: body.workspaces ?? [] },
  }));
  boundaries.updates.selectSession.mockImplementation(async (descriptor) => descriptor);
  boundaries.updates.selectSessionOutcome.mockImplementation(async (descriptor) => ({
    status: 'admitted',
    descriptor,
  }));
  boundaries.updates.incomplete.mockResolvedValue(false);
  boundaries.updates.generationKey.mockReturnValue('1');
  boundaries.updates.publicationRoute.mockReturnValue(undefined);
  boundaries.updates.routeGeneration.mockReturnValue(0);
  boundaries.updates.versions.mockResolvedValue({ pending: false, held: false });
  vi.mocked(dispatchChannelFrame).mockReset();
  boundaries.plugins.unmount.mockReset();
  boundaries.plugins.fence.mockReset();
  boundaries.plugins.fenceAll.mockReset();
  boundaries.plugins.narrow.mockReset();
  boundaries.plugins.activeUiRevision.mockReturnValue(undefined);
  core.sessionsStore.state = { activeId: null, byId: {} };
  core.statuses.clear();
  core.heldVoiceSessions.state.clear();
  core.transientTabsStore.state = {};
  core.sessionModes.active.mockReturnValue([]);
  tabRegistry.installed = true;
  tabRegistry.listeners.clear();
  tabRegistry.sessionToolRenderer.mockReset();
  tabRegistry.pluginFileLinks.mockReturnValue([]);
  boundaries.frames = [];
  boundaries.runtimes = [];
  boundaries.pluginOptions = [];
  boundaries.plugins.mount.mockResolvedValue({ complete: true, errors: [] });
  boundaries.connection.request.mockImplementation(async () => Response.json({}));
});

it('silently wakes through the qualified host without prompting, preserving manual step-up', async () => {
  const hostId = '11111111-1111-4111-8111-111111111111';
  const runtime = await start(hostId);
  boundaries.connection.request.mockResolvedValueOnce(Response.json({ action: 'session.revive' }, { status: 401 }));
  await expect(runtime.wake(`${hostId}/session`, { silent: true })).resolves.toBeUndefined();
  expect(boundaries.connection.request).toHaveBeenLastCalledWith({
    method: 'POST',
    target: '/api/workspaces/workspace/sessions/session/revive',
  });
  expect(fetchWithStepUp).not.toHaveBeenCalled();
  vi.mocked(fetchWithStepUp).mockResolvedValueOnce(Response.json({}));
  await runtime.wake(`${hostId}/session`);
  expect(fetchWithStepUp).toHaveBeenCalledWith(
    { method: 'POST', target: '/api/workspaces/workspace/sessions/session/revive' },
    undefined,
    undefined,
    hostId,
  );
});

it('allows manual step-up while a silent wake is still pending and keeps denial local', async () => {
  const runtime = await start();
  let finish!: (response: Response) => void;
  boundaries.connection.request.mockReturnValueOnce(
    new Promise<Response>((resolve) => {
      finish = resolve;
    }),
  );
  const pending = runtime.wake('session', { silent: true });
  vi.mocked(fetchWithStepUp).mockResolvedValueOnce(Response.json({}));
  await runtime.wake('session');
  expect(fetchWithStepUp).toHaveBeenCalledOnce();
  finish(Response.json({ error: 'Access denied' }, { status: 403 }));
  await expect(pending).rejects.toThrow('Access denied');
  expect(fetchWithStepUp).toHaveBeenCalledOnce();
});

it('uses the Cloud computer admission rather than paired step-up for a manual wake', async () => {
  const hostId = '11111111-1111-4111-8111-111111111111';
  const runtime = startLiveRuntime(
    { hostId, origin: 'https://example.test', sealed: {} as TrustedSession['sealed'], openLink: vi.fn() },
    { id: hostId, signer: { publicKey: 'key' } } as unknown as HostRecord,
    vi.fn(),
  );
  started.push(runtime);
  await vi.waitFor(() => expect(boundaries.updates.check).toHaveBeenCalled());
  boundaries.connection.request.mockResolvedValueOnce(Response.json({ error: 'Denied' }, { status: 401 }));
  await expect(runtime.wake(hostId + '/session')).rejects.toThrow('Denied');
  expect(fetchWithStepUp).not.toHaveBeenCalled();
});

it('reports silent wake failures, suppressing 404 only after a live session update', async () => {
  const hostId = '11111111-1111-4111-8111-111111111111';
  const runtime = await start(hostId);
  boundaries.connection.request.mockResolvedValueOnce(Response.json({ error: 'Session missing' }, { status: 404 }));
  await expect(runtime.wake(`${hostId}/session`, { silent: true })).rejects.toThrow('Session missing');
  const id = hostId + '/session';
  core.sessionsStore.state.byId[id] = {
    summary: { id, workspaceId: hostId + '/workspace', dormant: false },
    canInteract: true,
  };
  boundaries.connection.request.mockResolvedValueOnce(Response.json({ error: 'Session missing' }, { status: 404 }));
  await expect(runtime.wake(`${hostId}/session`, { silent: true })).resolves.toBeUndefined();
  boundaries.connection.request.mockResolvedValueOnce(Response.json({ error: 'Sign in' }, { status: 401 }));
  await expect(runtime.wake(`${hostId}/session`, { silent: true })).rejects.toThrow('Sign in');
  expect(fetchWithStepUp).not.toHaveBeenCalled();
});

it.each(['live', 'dormant', 'missing', 'denied', 'workspace', 'account', 'closed', '401', '403'])(
  'checks current authorization and identity after a manual wake failure (%s)',
  async (scenario) => {
    const hostId = '11111111-1111-4111-8111-111111111111';
    const runtime = await start(hostId);
    const id = hostId + '/session';
    const workspaceId = hostId + '/workspace';
    const byId = core.sessionsStore.state.byId;
    byId[id] = { summary: { id, workspaceId, dormant: true }, canInteract: true };
    const status = scenario === '401' || scenario === '403' ? Number(scenario) : 404;
    vi.mocked(fetchWithStepUp).mockResolvedValueOnce(Response.json({ error: 'Wake failed' }, { status }));
    const wake = runtime.wake(id);
    byId[id] = {
      summary: {
        id,
        workspaceId: scenario === 'workspace' ? workspaceId + '2' : workspaceId,
        dormant: scenario === 'dormant',
      },
      canInteract: scenario !== 'denied',
    };
    if (scenario === 'missing') delete byId[id];
    if (scenario === 'account') accountGeneration.setState((generation) => generation + 1);
    if (scenario === 'closed') runtime.close();
    if (scenario === 'live') await expect(wake).resolves.toBeUndefined();
    else await expect(wake).rejects.toThrow('Wake failed');
  },
);

it.each(['', 'po-edit', 'src/a b&c'])(
  'searches native files through the real host API boundary (%s)',
  async (query) => {
    const hostId = '11111111-1111-4111-8111-111111111111';
    const runtime = await start(hostId);
    const files = ['packages/default/po-edit/', 'packages/default/po-edit/src/index.ts'];
    boundaries.connection.request.mockResolvedValueOnce(Response.json({ files }));

    expect(await runtime.searchFiles(`${hostId}/session`, query)).toEqual(files);
    expect(boundaries.connection.request).toHaveBeenLastCalledWith({
      method: 'GET',
      target: `/api/workspaces/workspace/sessions/session/plugins/files?q=${encodeURIComponent(query)}`,
    });
  },
);

it('retains the signed host UI entry and forwards scoped compatibility without closing the runtime', async () => {
  const owner = '11111111-1111-4111-8111-111111111111';
  const nativeHost = { ...composition('global'), uiEntry: '/ui.js' };
  boundaries.connection.request.mockImplementation(async () => Response.json({ nativeHost }));
  const receive = vi.fn();
  const compatibility = vi.fn();
  const runtime = startLiveRuntime(
    { http: {}, channels: {} } as unknown as TrustedSession,
    { id: owner, signer: { publicKey: 'key' } } as unknown as HostRecord,
    vi.fn(),
    receive,
    { onPluginCompatibility: compatibility },
  );
  started.push(runtime);
  await vi.waitFor(() =>
    expect(boundaries.plugins.mount).toHaveBeenCalledWith(
      { scope: 'host' },
      expect.objectContaining({ uiEntry: '/ui.js' }),
    ),
  );
  const issues = [{ hostId: owner, pluginId: 'alpha', module: 'native-sdk', export: 'newExport' }];
  boundaries.pluginOptions[0]!.onCompatibility?.(issues);
  expect(compatibility).toHaveBeenLastCalledWith(issues);
  expect(receive).toHaveBeenLastCalledWith('compatibility', {
    loading: false,
    error: 'Update Po: alpha needs native-sdk.newExport',
    compatibility: issues,
  });
  const outdated = [
    {
      hostId: owner,
      pluginId: 'beta',
      module: '@agimon-ai/po-core/native',
      export: 'NATIVE_HOST_API_VERSION',
      reason: 'plugin-too-old' as const,
      requiredRange: '>=1.0.0 <2.0.0',
      hostVersion: '2.0.0',
    },
  ];
  boundaries.pluginOptions[0]!.onCompatibility?.(outdated);
  expect(receive).toHaveBeenLastCalledWith('compatibility', {
    loading: false,
    error: 'Update beta on your computer (>=1.0.0 <2.0.0)',
    compatibility: outdated,
  });
  expect(boundaries.connection.close).not.toHaveBeenCalled();
  runtime.close();
  boundaries.pluginOptions[0]!.onCompatibility?.([]);
  expect(compatibility).toHaveBeenCalledTimes(2);
});

it('binds plugin session identities to their owning host without relying on focus', async () => {
  const a = '11111111-1111-4111-8111-111111111111';
  const b = '22222222-2222-4222-8222-222222222222';
  await start(a);
  await start(b);
  const [first, second] = boundaries.runtimes;
  expect(first.qualifySessionId?.('same')).toBe(`${a}/same`);
  expect(second.qualifySessionId?.('same')).toBe(`${b}/same`);
  expect(first.qualifySessionId?.(`${a}/same`)).toBe(`${a}/same`);
  expect(first.localSessionId?.(`${a}/same`)).toBe('same');
  const binding = { actorId: 'actor' };
  core.composerSubmitBinding.mockReturnValueOnce(binding);
  expect(first.composerSubmitBinding?.(b + '/same')).toBeUndefined();
  expect(first.composerSubmitBinding?.(a + '/same')).toBe(binding);
  core.composerActorId.mockReturnValueOnce('actor');
  expect(first.composerActorId?.(b + '/same')).toBeUndefined();
  expect(first.composerActorId?.(a + '/same')).toBe('actor');
  const capture = vi.fn(() => vi.fn());
  first.onBeforeComposerSubmit?.(capture);
  const [listen] = core.onBeforeComposerSubmit.mock.calls.at(-1)!;
  const input = { actorId: 'actor', clientRequestId: 'id', submissionKind: 'ordinary_submit' as const };
  listen({ ...input, sessionId: b + '/same' });
  expect(capture).not.toHaveBeenCalled();
  listen({ ...input, sessionId: a + '/same' });
  expect(capture).toHaveBeenCalledOnce();
  expect(() => first.localSessionId?.(`${b}/same`)).toThrow('another host');
  expect(() => first.qualifySessionId?.(`${b}/same`)).toThrow('another host');
  await start();
  expect(boundaries.runtimes[2].qualifySessionId?.('same')).toBe('same');
  expect(boundaries.runtimes[2].localSessionId?.('same')).toBe('same');
});

it('forwards a paused work notice with the authenticated network host id, not the local pairing id', async () => {
  const runtime = startLiveRuntime(
    { http: {}, channels: {} } as unknown as TrustedSession,
    { id: 'phone-local-record', signer: { publicKey: 'key' } } as unknown as HostRecord,
    vi.fn(),
    undefined,
    { federationHostId: 'network-host' },
  );
  started.push(runtime);
  const event = { type: 'po/federation/work-paused', workId: 'job', grantId: 'grant', reason: 'refresh-refused' };
  boundaries.hub?.onNotice('session', event);
  expect(boundaries.grantPause).toHaveBeenCalledWith(event, 'network-host');
  boundaries.hub?.onNotice('session', { ...event, reason: 'unknown' });
  expect(boundaries.grantPause).toHaveBeenCalledOnce();
});

it('acquires one simulator per runtime and disposes only its own context once on close', async () => {
  const first = await start();
  const second = await start();
  const [firstApi, secondApi] = boundaries.runtimes;
  expect(createWebMcpSimulator).toHaveBeenCalledTimes(2);
  const firstContext = vi.mocked(createWebMcpSimulator).mock.results[0].value;
  const secondContext = vi.mocked(createWebMcpSimulator).mock.results[1].value;
  const disposeFirst = vi.spyOn(firstContext, 'dispose');
  const disposeSecond = vi.spyOn(secondContext, 'dispose');
  expect(firstContext).not.toBe(secondContext);
  expect(await firstApi.acquireModelContext?.()).toEqual({ kind: 'simulator', modelContext: firstContext });
  expect(await firstApi.acquireModelContext?.()).toEqual({ kind: 'simulator', modelContext: firstContext });
  expect(await secondApi.acquireModelContext?.()).toEqual({ kind: 'simulator', modelContext: secondContext });
  expect(firstApi.modes).toBe(core.sessionModes);
  expect(firstApi.onComposerSubmitted).toBe(core.onComposerSubmitted);
  expect(firstApi.onCaptureStatus).toBe(core.onCaptureStatus);

  const tool = {
    name: 'author',
    description: 'Author canvas',
    inputSchema: { type: 'object' as const },
    execute: vi.fn(),
  };
  firstContext.registerTool(tool, { signal: new AbortController().signal });
  secondContext.registerTool(tool, { signal: new AbortController().signal });
  first.open('s1');
  first.open(null);
  expect(disposeFirst).not.toHaveBeenCalled();
  first.close();
  first.close();
  expect(disposeFirst).toHaveBeenCalledOnce();
  expect(await firstContext.getTools()).toEqual([]);
  expect(disposeSecond).not.toHaveBeenCalled();
  expect(await secondContext.getTools()).toEqual([expect.objectContaining({ name: 'author' })]);
  second.close();
  expect(disposeSecond).toHaveBeenCalledOnce();
  expect(await secondContext.getTools()).toEqual([]);
});

describe('native plugin registry scope follows navigation', () => {
  it('fences Home persistence on verified account and rejects late cache results after sign-out', async () => {
    const launch = (subject?: string) => {
      const live = startLiveRuntime(
        { http: {}, channels: {} } as unknown as TrustedSession,
        {
          id: 'paired',
          trustedDeviceId: 'device',
          signer: { publicKey: 'key', revision: 1 },
          origin: 'https://host.test',
          label: 'Host',
          ...(subject ? { person: { issuer: 'issuer', subject } } : {}),
        },
        vi.fn(),
      );
      started.push(live);
      return live;
    };
    launch().close();
    const other = launch('other');
    await Promise.resolve();
    await Promise.resolve();
    expect(nativeHomeCache.read).not.toHaveBeenCalled();
    other.close();
    const snapshot = {
      version: 1 as const,
      observedAt: '2026-01-01T00:00:00Z',
      items: [],
      sources: [],
      total: 0,
      counts: { decision: 0, failure: 0, blocked: 0, running: 0, queued: 0, paused: 0, completed: 0 },
    };
    const warm = launch('owner');
    boundaries.hub?.onSessions([]);
    boundaries.connection.hub.readHome.mockResolvedValue(snapshot);
    await warm.home.refresh();
    await vi.waitFor(() => expect(nativeHomeCache.write).toHaveBeenCalledOnce());
    const [key, entry] = vi.mocked(nativeHomeCache.write).mock.calls[0];
    expect(entry).toMatchObject({ query: key, snapshot });
    warm.close();
    vi.mocked(nativeHomeCache.read).mockClear();
    vi.mocked(nativeHomeCache.write).mockClear();
    const pending = Promise.withResolvers<void>();
    vi.mocked(nativeHomeCache.read).mockImplementation(async (query) => {
      await pending.promise;
      return { snapshot, savedAt: Date.now(), query };
    });
    const live = launch('owner');
    await vi.waitFor(() => expect(nativeHomeCache.read).toHaveBeenCalled());
    accountGeneration.setState((generation) => generation + 1);
    pending.resolve();
    boundaries.hub?.onSessions([]);
    boundaries.connection.hub.readHome.mockResolvedValue(snapshot);
    await live.home.refresh();
    expect(live.attentionHome?.store.state.snapshot).toBeUndefined();
    expect(live.home.store.state.stale).toBe(false);
    expect(nativeHomeCache.write).not.toHaveBeenCalled();
  });

  it('reads a 500-session Home without attaching any transcript or mounting session compositions', async () => {
    const runtime = await start();
    const sessions = Array.from({ length: 500 }, (_, index) => ({
      ...snapshotFields,
      id: `s${index}`,
      workspaceId: 'w1',
    }));
    for (const session of sessions) summarize(session.id, session);
    boundaries.connection.hub.readHome.mockResolvedValue({
      version: 1,
      observedAt: '2026-01-01T00:00:00Z',
      items: [],
      sources: [],
      total: 0,
      counts: { decision: 0, failure: 0, blocked: 0, running: 0, queued: 0, paused: 0, completed: 0 },
    });
    boundaries.hub?.onSessions(sessions);
    await runtime.home.refresh();
    expect(boundaries.connection.hub.readHome).toHaveBeenCalledOnce();
    expect(boundaries.session.focus.mock.calls.every(([id]) => id === null)).toBe(true);
    expect(boundaries.plugins.mount).not.toHaveBeenCalled();
    expect(boundaries.connection.hub.watchSessions.mock.calls.every(([ids]) => ids.size === 0)).toBe(true);
    runtime.close();
    expect(runtime.home.store.state.snapshot).toBeUndefined();
  });

  it('isolates overview and attention reads and mirrors reader lifecycle', async () => {
    const runtime = await start();
    const attention = runtime.attentionHome!;
    const finishes: ((value: unknown) => void)[] = [];
    const signals: AbortSignal[] = [];
    boundaries.connection.hub.readHome.mockImplementation((_request, signal: AbortSignal) => {
      signals.push(signal);
      return new Promise((resolve) => finishes.push(resolve));
    });
    const snapshot = (total: number) => ({
      version: 1,
      observedAt: '2026-01-01T00:00:00Z',
      items: [],
      sources: [],
      total,
      counts: { decision: 0, failure: total, blocked: 0, running: 0, queued: 0, paused: 0, completed: 0 },
    });
    expect(attention).not.toBe(runtime.home);
    expect(attention.store.state.supported).toBeNull();
    boundaries.hub?.onSessions([]);
    const overview = runtime.home.refresh();
    const filtered = attention.refresh({ workspaceId: 'w1' });
    await Promise.resolve();
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);
    attention.cancel();
    expect(signals[0].aborted).toBe(false);
    finishes[0](snapshot(1));
    finishes[1](snapshot(2));
    await Promise.all([overview, filtered]);
    expect(runtime.home.store.state.snapshot?.total).toBe(1);
    expect(attention.store.state.snapshot).toBeUndefined();

    boundaries.connection.hub.readHome.mockResolvedValue(snapshot(2));
    await attention.refresh({ workspaceId: 'w1' });
    boundaries.hub?.onWorkspaces([{ id: 'w1', root: '/work' }]);
    boundaries.hub?.onWorkspaces([]);
    expect(runtime.home.store.state.snapshot).toBeUndefined();
    expect(attention.store.state.snapshot).toBeUndefined();
    boundaries.hub?.onReconnectNeeded();
    expect(runtime.home.store.state.paused).toBe(true);
    expect(attention.store.state.paused).toBe(true);
    boundaries.hub?.onSessions([]);
    expect(runtime.home.store.state.paused).toBeUndefined();
    expect(attention.store.state.paused).toBeUndefined();
    expect(attention.store.state.supported).toBe(true);
    boundaries.hub?.onUpdateRequired?.();
    expect(runtime.home.store.state.supported).toBeNull();
    expect(attention.store.state.supported).toBeNull();
    boundaries.hub?.onSessions([]);
    runtime.close();
    const calls = boundaries.connection.hub.readHome.mock.calls.length;
    await Promise.all([runtime.home.refresh(), attention.refresh()]);
    expect(attention.store.state.supported).toBeNull();
    expect(boundaries.connection.hub.readHome).toHaveBeenCalledTimes(calls);
  });

  it('activates the focused session and its workspace, then mounts the session composition there', async () => {
    summarize('s1', { workspaceId: 'w1', nativeComposition: composition('c1') });
    const runtime = await start();

    runtime.open('s1');
    await Promise.resolve();

    expect(core.bindSessionWebWorkspace).toHaveBeenCalledWith('s1', 'w1');
    expect(lastCall(core.activateWebPluginWorkspace)).toEqual(['w1']);
    expect(lastCall(core.activateWebPluginSession)).toEqual(['s1']);
    expect(boundaries.plugins.mount).toHaveBeenCalledWith(
      { scope: 'session', sessionId: 's1', workspaceId: 'w1' },
      { id: 'c1', revision: 1, plugins: ['p'], pluginEntries: [['p', '/p.js']] },
    );
    expect(lastCall(boundaries.session.focus)).toEqual(['s1']);
  });

  it('activates the workspace even when the session ships no composition of its own', async () => {
    summarize('s1', { workspaceId: 'w1' });
    const runtime = await start();

    runtime.open('s1');
    await Promise.resolve();

    expect(core.bindSessionWebWorkspace).toHaveBeenCalledWith('s1', 'w1');
    expect(lastCall(core.activateWebPluginWorkspace)).toEqual(['w1']);
    expect(lastCall(core.activateWebPluginSession)).toEqual(['s1']);
    expect(boundaries.plugins.mount).not.toHaveBeenCalled();
  });

  it('switches scope between sessions in different workspaces and unmounts the previous session', async () => {
    summarize('s1', { workspaceId: 'w1', nativeComposition: composition('c1') });
    summarize('s2', { workspaceId: 'w2', nativeComposition: composition('c2') });
    const runtime = await start();

    runtime.open('s1');
    await Promise.resolve();
    runtime.open('s2');
    await Promise.resolve();

    expect(boundaries.plugins.unmount).toHaveBeenCalledWith({ scope: 'session', sessionId: 's1', workspaceId: 'w1' });
    expect(lastCall(core.activateWebPluginWorkspace)).toEqual(['w2']);
    expect(lastCall(core.activateWebPluginSession)).toEqual(['s2']);
    expect(lastCall(boundaries.plugins.mount)?.[0]).toEqual({ scope: 'session', sessionId: 's2', workspaceId: 'w2' });
  });

  it('clears both scopes when no session is open', async () => {
    summarize('s1', { workspaceId: 'w1', nativeComposition: composition('c1') });
    const runtime = await start();

    runtime.open('s1');
    await Promise.resolve();
    runtime.open(null);
    await Promise.resolve();

    expect(boundaries.plugins.unmount).toHaveBeenCalledWith({ scope: 'session', sessionId: 's1', workspaceId: 'w1' });
    expect(lastCall(core.activateWebPluginWorkspace)).toEqual([null]);
    expect(lastCall(core.activateWebPluginSession)).toEqual([null]);
    expect(lastCall(boundaries.session.focus)).toEqual([null]);
  });

  it('keeps the newer session active when an older composition finishes loading late', async () => {
    let finishFirst: () => void = () => {};
    boundaries.plugins.mount.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishFirst = resolve;
        }),
    );
    summarize('s1', { workspaceId: 'w1', nativeComposition: composition('c1') });
    summarize('s2', { workspaceId: 'w2', nativeComposition: composition('c2') });
    const runtime = await start();

    runtime.open('s1');
    await Promise.resolve();
    runtime.open('s2');
    await Promise.resolve();
    finishFirst();
    await Promise.resolve();

    expect(lastCall(core.activateWebPluginWorkspace)).toEqual(['w2']);
    expect(lastCall(core.activateWebPluginSession)).toEqual(['s2']);
    expect(lastCall(boundaries.session.focus)).toEqual(['s2']);
  });
});

describe('late session metadata', () => {
  it('activates and mounts once an upsert names the focused session’s workspace and composition', async () => {
    const runtime = await start();

    runtime.open('s1');
    await Promise.resolve();
    expect(lastCall(core.activateWebPluginWorkspace)).toEqual([null]);
    expect(lastCall(core.activateWebPluginSession)).toEqual(['s1']);
    expect(boundaries.plugins.mount).not.toHaveBeenCalled();

    summarize('s1', { workspaceId: 'w1', nativeComposition: composition('c1') });
    sessions();
    await Promise.resolve();

    expect(core.bindSessionWebWorkspace).toHaveBeenCalledWith('s1', 'w1');
    expect(lastCall(core.activateWebPluginWorkspace)).toEqual(['w1']);
    expect(lastCall(core.activateWebPluginSession)).toEqual(['s1']);
    expect(boundaries.plugins.mount).toHaveBeenCalledWith(
      { scope: 'session', sessionId: 's1', workspaceId: 'w1' },
      expect.objectContaining({ id: 'c1' }),
    );
  });

  it('applies the focus a deep link chose before the first sessions snapshot arrived', async () => {
    const runtime = await start();
    runtime.open('s1');
    await Promise.resolve();

    summarize('s1', { workspaceId: 'w1', nativeComposition: composition('c1') });
    sessions();
    await Promise.resolve();

    expect(lastCall(core.activateWebPluginWorkspace)).toEqual(['w1']);
    expect(lastCall(core.activateWebPluginSession)).toEqual(['s1']);
    expect(boundaries.plugins.mount).toHaveBeenCalledWith(
      { scope: 'session', sessionId: 's1', workspaceId: 'w1' },
      expect.objectContaining({ id: 'c1' }),
    );
    expect(lastCall(boundaries.connection.hub.watchSessions)?.[0]).toEqual(new Set(['s1']));
  });

  it('does not move scope away from the focused session when another session changes', async () => {
    summarize('s1', { workspaceId: 'w1' });
    summarize('s2', { workspaceId: 'w2' });
    const runtime = await start();
    runtime.open('s1');
    await Promise.resolve();

    sessions();
    await Promise.resolve();

    expect(lastCall(core.activateWebPluginWorkspace)).toEqual(['w1']);
    expect(lastCall(core.activateWebPluginSession)).toEqual(['s1']);
    expect(core.bindSessionWebWorkspace).not.toHaveBeenCalledWith('s2', expect.anything());
  });
});

describe('removal and teardown', () => {
  it('drops focus and the session registry when the focused session is removed', async () => {
    summarize('s1', { workspaceId: 'w1', nativeComposition: composition('c1') });
    const runtime = await start();
    runtime.open('s1');
    await Promise.resolve();

    sessions('s1');

    expect(boundaries.plugins.unmount).toHaveBeenCalledWith({ scope: 'session', sessionId: 's1', workspaceId: 'w1' });
    expect(lastCall(core.activateWebPluginSession)).toEqual([null]);
    expect(lastCall(core.activateWebPluginWorkspace)).toEqual([null]);
    expect(core.removeSessionWebPlugins).toHaveBeenCalledWith('s1');

    // The same session can be opened again once it reappears, because focus really moved off it.
    summarize('s1', { workspaceId: 'w1', nativeComposition: composition('c1') });
    runtime.open('s1');
    await Promise.resolve();
    expect(lastCall(core.activateWebPluginSession)).toEqual(['s1']);
  });

  it('removes another session’s registry without disturbing the focused session', async () => {
    summarize('s1', { workspaceId: 'w1' });
    summarize('s2', { workspaceId: 'w2' });
    const runtime = await start();
    runtime.open('s1');
    await Promise.resolve();

    boundaries.plugins.unmount.mockClear();
    sessions('s2');

    expect(core.removeSessionWebPlugins).toHaveBeenCalledWith('s2');
    expect(lastCall(core.activateWebPluginSession)).toEqual(['s1']);
    expect(boundaries.plugins.unmount).not.toHaveBeenCalled();
  });

  it('clears both scopes on close and ignores navigation afterwards', async () => {
    summarize('s1', { workspaceId: 'w1' });
    const runtime = await start();
    runtime.open('s1');
    await Promise.resolve();

    runtime.close();
    expect(lastCall(core.activateWebPluginSession)).toEqual([null]);
    expect(lastCall(core.activateWebPluginWorkspace)).toEqual([null]);
    expect(boundaries.plugins.stop).toHaveBeenCalled();

    core.activateWebPluginSession.mockClear();
    runtime.open('s1');
    await Promise.resolve();
    expect(core.activateWebPluginSession).not.toHaveBeenCalled();
  });
});

it.each(['refused', 'failed'])('reports %s Activity selection and retries mounting', async (outcome) => {
  const receive = vi.fn();
  summarize('source', { workspaceId: 'workspace', nativeComposition: composition('native') });
  if (outcome === 'refused')
    boundaries.updates.selectSessionOutcome.mockResolvedValueOnce({ status: 'uncovered', uncoveredPlugins: ['p'] });
  else boundaries.updates.selectSessionOutcome.mockRejectedValueOnce(new Error('Cannot verify Activity'));
  const runtime = startLiveRuntime(
    { http: {}, channels: {} } as unknown as TrustedSession,
    { signer: { publicKey: 'key' } } as unknown as HostRecord,
    vi.fn(),
    receive,
  );
  started.push(runtime);
  await vi.waitFor(() => expect(boundaries.updates.check).toHaveBeenCalled());
  runtime.open('source');
  await vi.waitFor(() =>
    expect(receive).toHaveBeenCalledWith('session:source', { loading: false, error: expect.any(String) }),
  );
  runtime.retryActivity('source');
  await vi.waitFor(() => expect(receive).toHaveBeenCalledWith('session:source', { loading: false }));
});

it('reports source-owned loading and failure, then retries without dropping the focused runtime', async () => {
  const updates = vi.fn();
  summarize('source', { workspaceId: 'workspace', nativeComposition: composition('native') });
  boundaries.plugins.mount.mockRejectedValueOnce(new Error('Cannot load extension'));
  const runtime = startLiveRuntime(
    { http: {}, channels: {} } as unknown as TrustedSession,
    { signer: { publicKey: 'key' } } as unknown as HostRecord,
    vi.fn(),
    updates,
  );
  runtime.open('source');
  await Promise.resolve();
  expect(updates).toHaveBeenCalledWith('session:source', { loading: true });
  await vi.waitFor(() =>
    expect(updates).toHaveBeenCalledWith('session:source', { loading: false, error: 'Cannot load extension' }),
  );
  boundaries.session.focus.mockClear();
  runtime.retryActivity('source');
  await vi.waitFor(() => expect(updates).toHaveBeenCalledWith('session:source', { loading: false }));
  expect(boundaries.session.focus).not.toHaveBeenCalledWith(null);
  const calls = boundaries.plugins.mount.mock.calls.length;
  runtime.retryActivity('another');
  expect(boundaries.plugins.mount).toHaveBeenCalledTimes(calls);
  runtime.close();
});

it('does not publish activity state when a session upsert repeats an already mounted composition', async () => {
  const updates = vi.fn();
  summarize('source', { workspaceId: 'workspace', nativeComposition: composition('native') });
  const runtime = startLiveRuntime(
    { http: {}, channels: {} } as unknown as TrustedSession,
    { signer: { publicKey: 'key' } } as unknown as HostRecord,
    vi.fn(),
    updates,
  );
  runtime.open('source');
  await Promise.resolve();
  await vi.waitFor(() => expect(updates).toHaveBeenCalledWith('session:source', { loading: false }));
  updates.mockClear();
  boundaries.plugins.mounted.mockReturnValue(true);
  sessions();
  // Flush both the mount continuation and any metadata-triggered continuation.
  await Promise.resolve();
  await Promise.resolve();
  expect(updates.mock.calls.filter(([owner]) => owner === 'session:source')).toEqual([]);
  boundaries.plugins.mounted.mockReturnValue(false);
  runtime.close();
});
it('routes native child-thread frames to the child fold, not the active conversation', async () => {
  await start();
  boundaries.hub?.onThreadFrame('source', 'child', { type: 'notice', text: 'live' });
  expect(applySessionFrame).toHaveBeenCalledWith('thread:source:child', { type: 'notice', text: 'live' });
});

it('keeps cached Activity usable during a held check and coalesces foreground events', async () => {
  const receive = vi.fn();
  const catalog = { nativeHost: composition('cached'), workspaces: [] };
  boundaries.updates.startup.mockResolvedValue(catalog);
  boundaries.updates.check.mockResolvedValue({});
  const runtime = startLiveRuntime(
    { http: {}, channels: {} } as unknown as TrustedSession,
    { signer: { publicKey: 'key' } } as unknown as HostRecord,
    vi.fn(),
    receive,
  );
  started.push(runtime);
  await vi.waitFor(() => expect(boundaries.updates.check).toHaveBeenCalledOnce());
  const change = boundaries.appState.mock.calls[0][1];
  let signal!: AbortSignal;
  boundaries.connection.request.mockImplementationOnce(({ signal: deadline }) => {
    signal = deadline;
    return new Promise((_resolve, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
    );
  });
  change('background');
  expect(boundaries.connection.request).toHaveBeenCalledOnce();
  for (let i = 0; i < 5; i++) change('active');
  await vi.waitFor(() => expect(boundaries.connection.request).toHaveBeenCalledTimes(2));
  expect(receive).not.toHaveBeenCalledWith('catalog', { loading: true });
  expect(boundaries.plugins.mount).toHaveBeenCalledWith({ scope: 'host' }, expect.objectContaining({ id: 'cached' }));
  expect(signal.aborted).toBe(false);
  runtime.close();
  expect(signal.aborted).toBe(true);
});

it('offers a republished global composition and only mounts it after consent', async () => {
  const offer = vi.fn();
  const runtime = startLiveRuntime(
    { http: {}, channels: {} } as unknown as TrustedSession,
    { signer: { publicKey: 'key' } } as unknown as HostRecord,
    vi.fn(),
    undefined,
    { onBundleUpdate: offer },
  );
  started.push(runtime);
  await vi.waitFor(() => expect(boundaries.updates.check).toHaveBeenCalled());
  await Promise.resolve();
  const changed = { nativeHost: composition('g'), workspaces: [] };
  boundaries.updates.check.mockResolvedValueOnce({
    update: {
      installNow: vi.fn(async () => {}),
      installOnNextStart: vi.fn(async () => {}),
      installLater: vi.fn(async () => {}),
    },
  });
  boundaries.updates.catalog.mockResolvedValue(changed);
  boundaries.connection.request.mockResolvedValue(
    Response.json({
      nativeHost: {
        id: 'g',
        revision: 2,
        pluginEntries: [
          ['p', '/p.js'],
          ['bad', 1],
        ],
      },
    }),
  );
  boundaries.hub?.onCompositions?.();
  await vi.waitFor(() => expect(offer).toHaveBeenCalledOnce());
  expect(boundaries.plugins.mount).not.toHaveBeenCalledWith({ scope: 'host' }, expect.objectContaining({ id: 'g' }));
  await offer.mock.calls[0][0].installNow();
  expect(boundaries.plugins.mount).toHaveBeenCalledWith({ scope: 'host' }, expect.objectContaining({ id: 'g' }));
  runtime.close();
});

it('queues an update for the next start without remounting, and publishes it as pending', async () => {
  const offer = vi.fn();
  const runtime = startLiveRuntime(
    { http: {}, channels: {} } as unknown as TrustedSession,
    { signer: { publicKey: 'key' } } as unknown as HostRecord,
    vi.fn(),
    undefined,
    { onBundleUpdate: offer },
  );
  started.push(runtime);
  await vi.waitFor(() => expect(boundaries.updates.check).toHaveBeenCalled());
  const installOnNextStart = vi.fn(async () => {});
  boundaries.updates.check.mockResolvedValueOnce({
    update: { installNow: vi.fn(async () => {}), installOnNextStart, installLater: vi.fn(async () => {}) },
  });
  boundaries.hub?.onCompositions?.();
  await vi.waitFor(() => expect(offer).toHaveBeenCalledOnce());
  const checks = boundaries.updates.check.mock.calls.length;
  boundaries.updates.versions.mockResolvedValue({ pending: true, held: false });
  await offer.mock.calls[0][0].installOnNextStart();
  expect(installOnNextStart).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(runtime.bundle?.versions.state).toEqual({ pending: true, held: false }));
  expect(boundaries.updates.catalog).not.toHaveBeenCalled();
  expect(boundaries.updates.check).toHaveBeenCalledTimes(checks);
  runtime.close();
});

it('remounts the kept version on a swap and publishes the new versions', async () => {
  const runtime = await start();
  const kept = { nativeHost: composition('kept'), workspaces: [] };
  boundaries.updates.catalog.mockResolvedValue(kept);
  boundaries.updates.swapPrevious.mockResolvedValue(undefined);
  boundaries.updates.versions.mockResolvedValue({ pending: false, held: false, previous: 'newer' });
  await runtime.bundle!.swapPrevious();
  expect(boundaries.updates.swapPrevious).toHaveBeenCalledOnce();
  expect(boundaries.plugins.mount).toHaveBeenCalledWith({ scope: 'host' }, expect.objectContaining({ id: 'kept' }));
  await vi.waitFor(() =>
    expect(runtime.bundle?.versions.state).toEqual({ pending: false, held: false, previous: 'newer' }),
  );
  runtime.close();
});

it('shows one update notice and never re-authenticates when the server needs a newer app', async () => {
  const onReconnectNeeded = vi.fn();
  summarize('s1', { workspaceId: 'w1' });
  const runtime = startLiveRuntime(
    { http: {}, channels: {} } as unknown as TrustedSession,
    { signer: { publicKey: 'key' } } as unknown as HostRecord,
    onReconnectNeeded,
  );
  sessions();
  runtime.open('s1');
  await vi.waitFor(() => expect(boundaries.connection.request).toHaveBeenCalled());

  // The connection hears it once and, by contract, does not also report a reconnect.
  boundaries.hub?.onUpdateRequired?.();

  expect(markUpdateRequired).toHaveBeenCalledOnce();
  expect(markSocketClosed).not.toHaveBeenCalled();
  expect(onReconnectNeeded).not.toHaveBeenCalled();
  expect(core.disconnectCaptures).toHaveBeenCalled();
  runtime.close();
});

it('focuses parent, step A, step B and parent while retaining the parent channel lease', async () => {
  for (const id of ['parent', 'step-a', 'step-b']) summarize(id, { workspaceId: 'workspace' });
  const runtime = await start();
  sessions();
  (heldSessionChannels.state as Map<string, number>).set('parent', 1);
  for (const id of ['parent', 'step-a', 'step-b', 'parent']) {
    runtime.open(id);
    await Promise.resolve();
    expect(lastCall(boundaries.session.focus)).toEqual([id]);
    expect(lastCall(boundaries.connection.hub.watchSessions)?.[0]).toEqual(new Set(['parent', id]));
  }
  (heldSessionChannels.state as Map<string, number>).clear();
  runtime.close();
});

it('keeps loaded tab owners through null and child focus until the last cross-session tab closes', async () => {
  const { createWebPluginRegistry } = await vi.importActual<
    typeof import('../../../core/po-web-dashboard/src/web/lib/pluginRegistry')
  >('../../../core/po-web-dashboard/src/web/lib/pluginRegistry');
  const { defineSessionStore } = await import('@agimon-ai/po-core/web');
  const registry = createWebPluginRegistry();
  const store = defineSessionStore('');
  registry.installSessionWebPlugins('parent', [
    {
      id: 'workflow',
      channels: [
        store.channel({
          channel: 'workflow_runs',
          parse: (input) => (typeof input === 'string' ? input : null),
          reduce: (_current, payload: string) => payload,
        }),
      ],
    },
  ]);
  vi.mocked(dispatchChannelFrame).mockImplementation(registry.dispatchChannelFrame);
  boundaries.plugins.unmount.mockImplementation((target: { sessionId: string }) =>
    registry.removeSessionWebPlugins(target.sessionId),
  );
  const runtime = await start();
  for (const id of ['parent', 'child', 'unopened'])
    summarize(id, { workspaceId: 'w', nativeComposition: composition(id) });
  sessions();
  runtime.open('parent');
  await Promise.resolve();
  core.transientTabsStore.state = {
    parent: ['first', 'second'].map((id) => ({ id, label: id, panel: () => null, targetSessionId: 'child' })),
    unopened: [{ id: 'unseen', label: 'Unseen', panel: () => null, targetSessionId: 'child' }],
  };
  const update = { type: 'workflow_runs', payload: 'running' };
  boundaries.hub?.onNotice('parent', update);
  runtime.open(null);
  await Promise.resolve();
  runtime.open('child');
  await Promise.resolve();
  expect(dispatchChannelFrame).toHaveBeenCalledWith({ ...update, sessionId: 'parent' });
  expect(store.select(store.store.state, 'parent')).toBe('running');
  boundaries.hub?.onNotice('parent', { ...update, payload: 'completed' });
  expect(store.select(store.store.state, 'parent')).toBe('completed');
  expect(boundaries.plugins.unmount).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'parent' }));
  expect(boundaries.plugins.mount).not.toHaveBeenCalledWith(
    expect.objectContaining({ sessionId: 'unopened' }),
    expect.anything(),
  );
  core.heldVoiceSessions.state.set('parent', 1);
  core.heldVoiceSessions.state.delete('parent');
  for (const notify of core.heldVoiceSessions.listeners) notify();
  expect(boundaries.plugins.unmount).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'parent' }));
  core.transientTabsStore.state.parent.pop();
  for (const notify of core.transientTabsStore.listeners) notify();
  expect(boundaries.plugins.unmount).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'parent' }));
  core.transientTabsStore.state.parent = [];
  for (const notify of core.transientTabsStore.listeners) notify();
  expect(boundaries.plugins.unmount).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'parent' }));
  expect(store.select(store.store.state, 'parent')).toBe('');
  runtime.close();
  expect(core.transientTabsStore.listeners.size).toBe(0);
});

it('opens a released step as saved history without attaching or reviving it', async () => {
  summarize('finished-step', { workspaceId: 'workspace', dormant: true });
  const runtime = await start();
  boundaries.session.focus.mockClear();
  runtime.open('finished-step');
  await Promise.resolve();
  expect(lastCall(boundaries.session.focus)).toEqual([null]);
  expect(boundaries.connection.request.mock.calls.some(([request]) => request.method === 'POST')).toBe(false);
  runtime.close();
});

it('evicts the newest saved page only after paging past the native 8 MiB window', async () => {
  const { createPagedTranscript: paged, NATIVE_TRANSCRIPT_BYTE_BUDGET } =
    await import('../../../core/po-web-dashboard/src/web/stores/pagedTranscriptStore');
  const { requestOlderHistory, sessionStoreFor, dropSessionStore, historyEdge } =
    await import('../../../core/po-web-dashboard/src/web/stores/sessionStore');
  expect(NATIVE_TRANSCRIPT_BYTE_BUDGET).toBe(8 * 1024 * 1024);
  vi.mocked(createPagedTranscript).mockImplementationOnce(paged);
  const id = 'native-budget';
  summarize(id, { dormant: true });
  const runtime = await start();
  for (const seq of [3, 2, 1]) {
    const entry = {
      type: 'message',
      id: String(seq),
      timestamp: seq,
      message: { role: 'user', content: '', timestamp: seq },
    };
    entry.message.content = seq > 1 ? 'a'.repeat(4 * 1024 * 1024 - JSON.stringify(entry).length) : 'older';
    boundaries.connection.request.mockResolvedValueOnce(
      Response.json({
        entries: [entry],
        context: [],
        generation: 1,
        revision: 3,
        startCursor: entry.id,
        endCursor: entry.id,
        olderCursor: seq > 1 ? entry.id : null,
        newerCursor: seq < 3 ? entry.id : null,
      }),
    );
  }
  const ids = () => sessionStoreFor(id).state.entries.map((entry) => entry.id);
  try {
    runtime.open(id);
    await vi.waitFor(() => expect(ids()).toEqual(['3']));
    for (const expected of [
      ['2', '3'],
      ['1', '2'],
    ]) {
      expect(requestOlderHistory(id)).toBe(true);
      await vi.waitFor(() => expect(ids()).toEqual(expected));
    }
    expect(historyEdge(id, 'newer').hasMore).toBe(true);
  } finally {
    runtime.close();
    dropSessionStore(id);
  }
});

it('keeps only the focused saved window across 100 dormant navigations', async () => {
  const runtime = await start();
  const windows = vi.mocked(startSessionRuntime).mock.calls.at(-1)?.[6]?.windows;
  for (let index = 0; index < 100; index++) {
    const id = 'saved-' + index;
    summarize(id, { dormant: true });
    runtime.open(id);
    runtime.open(id);
    expect([...windows!.keys()]).toEqual([id]);
    expect(vi.mocked(createPagedTranscript).mock.calls.at(-1)?.[6]?.byteBudget).toBe(8 * 1024 * 1024);
  }
  runtime.open(null);
  expect(windows?.size).toBe(0);
  expect(createPagedTranscript).toHaveBeenCalledTimes(100);
  for (const { value } of vi.mocked(createPagedTranscript).mock.results) {
    expect(value.initialize).toHaveBeenCalledOnce();
    expect(value.detachReader).toHaveBeenCalledOnce();
    expect(value.dispose).toHaveBeenCalledOnce();
  }
});

it('preserves detached HTTP history through disconnect, wake and return to disk', async () => {
  const actual = await vi.importActual<typeof import('../src/services/sessionRuntime')>(
    '../src/services/sessionRuntime',
  );
  const { createPagedTranscript: paged } =
    await import('../../../core/po-web-dashboard/src/web/stores/pagedTranscriptStore');
  const { historyEdge, requestLatestHistory, sessionStoreFor, dropSessionStore } =
    await import('../../../core/po-web-dashboard/src/web/stores/sessionStore');
  vi.mocked(startSessionRuntime).mockImplementationOnce(actual.startSessionRuntime);
  vi.mocked(createPagedTranscript).mockImplementationOnce(paged);
  const read = vi.fn();
  const release = vi.fn();
  Object.assign(boundaries.connection.client, {
    hold: () => ({
      ready: Promise.resolve(),
      readTranscriptPage: read,
      release,
      onStatus: () => vi.fn(),
      alive: { subscribe: () => vi.fn() },
      state: { subscribe: () => vi.fn() },
    }),
    connect: async () => {},
    dispose: vi.fn(),
    onConnectionStateChange: () => vi.fn(),
  });
  const id = 'saved-window';
  summarize(id, { dormant: true });
  const runtime = await start();
  const page = {
    entries: [
      { type: 'message', id: '124', timestamp: 124, message: { role: 'user', content: 'Anchor', timestamp: 124 } },
    ],
    context: [],
    generation: 1,
    revision: 1,
    startCursor: '124',
    endCursor: '124',
    olderCursor: '123',
    newerCursor: '125',
  };
  boundaries.connection.request.mockResolvedValueOnce(Response.json(page));
  runtime.open(id);
  try {
    await vi.waitFor(() => expect(historyEdge(id, 'newer').hasMore).toBe(true));
    const anchor = sessionStoreFor(id).state.entries;
    expect(anchor[0]?.id).toBe('124');
    boundaries.hub?.onReconnectNeeded();
    expect(requestLatestHistory(id)).toBe(false);
    sessions();
    expect(historyEdge(id, 'newer').offline).toBe(false);
    summarize(id, { dormant: false });
    sessions();
    await Promise.resolve();
    expect(read).not.toHaveBeenCalled();
    summarize(id, { dormant: true });
    sessions();
    expect(release).toHaveBeenCalledOnce();
    expect(sessionStoreFor(id).state.entries).toBe(anchor);
    expect(createPagedTranscript).toHaveBeenCalledOnce();
    expect(
      boundaries.connection.request.mock.calls.filter(([request]) => request.target.includes('/transcript')),
    ).toHaveLength(1);
    boundaries.connection.request.mockResolvedValueOnce(Response.json({ ...page, newerCursor: null }));
    expect(requestLatestHistory(id)).toBe(true);
    await vi.waitFor(() => expect(historyEdge(id, 'newer').hasMore).toBe(false));
  } finally {
    runtime.close();
    dropSessionStore(id);
  }
});

it('reads a saved activity run middle over the host route and keeps unsupported without it', async () => {
  summarize('finished-step', { workspaceId: 'workspace', dormant: true });
  const runtime = await start();
  vi.mocked(createPagedTranscript).mockClear();
  boundaries.connection.request.mockResolvedValueOnce(Response.json({ nativeComposition: composition('saved') }));
  runtime.open('finished-step');
  await vi.waitFor(() =>
    expect(boundaries.plugins.mount).toHaveBeenCalledWith(
      { scope: 'session', workspaceId: 'workspace', sessionId: 'finished-step' },
      expect.objectContaining({ sidebarOnly: true }),
    ),
  );
  expect(boundaries.connection.request).toHaveBeenCalledWith(
    expect.objectContaining({
      target: expect.stringMatching(/\/sidebar\?client=native$/u),
    }),
  );
  const readers = vi.mocked(createPagedTranscript).mock.calls.at(-1)?.[1] as unknown as {
    readActivityRun: (request: { groupCursor: string; limit?: number }) => Promise<unknown>;
  };
  const page = { records: [], calls: [], olderCursor: null, newerCursor: null };
  boundaries.connection.request.mockResolvedValueOnce(Response.json(page));
  await expect(readers.readActivityRun({ groupCursor: 'gap', limit: 3 })).resolves.toEqual(page);
  expect(boundaries.connection.request.mock.calls.at(-1)?.[0]).toMatchObject({
    method: 'GET',
    target: expect.stringMatching(/\/transcript\?format=activity-run-v1&cursor=gap&limit=3$/u),
  });
  boundaries.connection.request.mockResolvedValueOnce(Response.json({ error: 'Not found.' }, { status: 404 }));
  await expect(readers.readActivityRun({ groupCursor: 'gap' })).rejects.toMatchObject({ code: 'unsupported' });
  runtime.close();
});

it('opens a successful live completion once in its source session, never a replay or closed runtime', async () => {
  const runtime = await start();
  const frame = boundaries.frames[0];
  const tab: TransientTab = { id: 'author:a.md', label: 'a.md', panel: () => null };
  const completionTab = vi.fn(() => tab);
  tabRegistry.sessionToolRenderer.mockReturnValue({ completionTab });
  const statuses = { 'author-mode': 'on' };
  core.statuses.set('source', statuses);
  const begin = {
    type: 'tool_execution_start',
    toolCallId: 'live',
    toolName: 'open_authoring_file',
    args: { path: 'a.md' },
  };
  const end = { type: 'tool_execution_end', toolCallId: 'live', result: { content: [], details: { path: 'a.md' } } };
  frame('source', begin, false);
  frame('source', end, false);
  frame('source', end, false);
  expect(core.openTransientTab).toHaveBeenCalledExactlyOnceWith('source', tab);
  expect(tabRegistry.sessionToolRenderer).toHaveBeenCalledWith('source', 'open_authoring_file', statuses, {
    path: 'a.md',
  });
  expect(completionTab).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'source', args: { path: 'a.md' } }));
  frame('source', { ...begin, toolCallId: 'replayed' }, true);
  frame('source', { ...end, toolCallId: 'replayed' }, true);
  frame('source', { ...end, toolCallId: 'replayed' }, false);
  frame('source', { ...begin, toolCallId: 'failed' }, false);
  frame('source', { ...end, toolCallId: 'failed', isError: true }, false);
  expect(core.openTransientTab).toHaveBeenCalledOnce();
  const completion = vi.mocked(createToolCompletionTabs).mock.results[0].value;
  const dispose = vi.spyOn(completion, 'dispose');
  runtime.close();
  runtime.close();
  expect(dispose).toHaveBeenCalledOnce();
  expect(tabRegistry.listeners.size).toBe(0);
  frame('source', { ...begin, toolCallId: 'closed' }, false);
  frame('source', { ...end, toolCallId: 'closed' }, false);
  expect(core.openTransientTab).toHaveBeenCalledOnce();
});

it('refuses another host before folding or opening its completion', async () => {
  const host = '11111111-1111-4111-8111-111111111111';
  await start(host);
  const frame = boundaries.frames[0];
  const tab: TransientTab = { id: 'author:a.md', label: 'a.md', panel: () => null };
  tabRegistry.sessionToolRenderer.mockReturnValue({ completionTab: () => tab });
  const begin = { type: 'tool_execution_start', toolCallId: 'owned', toolName: 'open_authoring_file' };
  const end = { type: 'tool_execution_end', toolCallId: 'owned', result: { content: [] } };
  frame('22222222-2222-4222-8222-222222222222/source', begin, false);
  frame('22222222-2222-4222-8222-222222222222/source', end, false);
  expect(applySessionFrame).not.toHaveBeenCalled();
  expect(core.openTransientTab).not.toHaveBeenCalled();
  frame(`${host}/source`, begin, false);
  frame(`${host}/source`, end, false);
  expect(core.openTransientTab).toHaveBeenCalledExactlyOnceWith(`${host}/source`, tab);
});

it('waits for the source composition before opening an early live completion', async () => {
  await start();
  tabRegistry.installed = false;
  const tab: TransientTab = { id: 'author:b.md', label: 'b.md', panel: () => null };
  tabRegistry.sessionToolRenderer.mockReturnValue({ completionTab: () => tab });
  const frame = boundaries.frames[0];
  frame('source', { type: 'tool_execution_start', toolCallId: 'early', toolName: 'open_authoring_file' }, false);
  frame('source', { type: 'tool_execution_end', toolCallId: 'early', result: { content: [] } }, false);
  expect(core.openTransientTab).not.toHaveBeenCalled();
  tabRegistry.installed = true;
  for (const notify of tabRegistry.listeners) notify();
  expect(core.openTransientTab).toHaveBeenCalledExactlyOnceWith('source', tab);
});

it('keeps real mode-gated file routing bound until the last native host closes', async () => {
  const tab: TransientTab = { id: 'author:note.md', label: 'note.md', panel: () => null };
  tabRegistry.pluginFileLinks.mockReturnValue([
    { requiredMode: 'author', subscribe: () => () => {}, fingerprint: () => 'same', resolve: () => tab },
  ]);
  const first = await start();
  const second = await start();
  expect(bindSessionFileLinkModes).toHaveBeenCalledOnce();
  expect(fileTabForPath('s1', 'note.md')).toBeUndefined();
  core.sessionModes.active.mockReturnValue(['author']);
  expect(fileTabForPath('s1', 'note.md')).toBe(tab);
  const unbind = vi.mocked(bindSessionFileLinkModes).mock.results[0].value;
  first.close();
  first.close();
  expect(unbind).not.toHaveBeenCalled();
  expect(fileTabForPath('s1', 'note.md')).toBe(tab);
  second.close();
  expect(unbind).toHaveBeenCalledOnce();
  expect(fileTabForPath('s1', 'note.md')).toBeUndefined();
});

it.each(['refresh', 'history'] as const)(
  'routes native protocol completions independently of transcript page revisions (%s)',
  async (mode) => {
    const actual = await vi.importActual<typeof import('../src/services/sessionRuntime')>(
      '../src/services/sessionRuntime',
    );
    const { createPagedTranscript: pagedTranscript } =
      await import('../../../core/po-web-dashboard/src/web/stores/pagedTranscriptStore');
    vi.mocked(startSessionRuntime).mockImplementationOnce(actual.startSessionRuntime);
    vi.mocked(createPagedTranscript).mockImplementationOnce(pagedTranscript);
    let publish!: (state: SessionServiceState) => void;
    let finish!: (page: TranscriptPage) => void;
    const read = vi.fn(
      () =>
        new Promise<TranscriptPage>((resolve) => {
          finish = resolve;
        }),
    );
    const ref = {
      ready: Promise.resolve(),
      readTranscriptPage: read,
      release: vi.fn(),
      onStatus: () => vi.fn(),
      alive: { subscribe: () => vi.fn() },
      state: {
        subscribe: (listener: typeof publish) => {
          publish = listener;
          return vi.fn();
        },
      },
    };
    Object.assign(boundaries.connection.client, {
      hold: () => ref,
      connect: async () => {},
      dispose: vi.fn(),
      onConnectionStateChange: () => vi.fn(),
    });
    const host = '11111111-1111-4111-8111-111111111111';
    const sessionId = `${host}/source`;
    const tab: TransientTab = { id: 'author:notes.md', label: 'notes.md', panel: () => null };
    tabRegistry.sessionToolRenderer.mockReturnValue({ completionTab: () => tab });
    const runtime = await start(host);
    runtime.open(sessionId);
    await Promise.resolve();
    const begin = {
      type: 'tool_execution_start',
      toolCallId: 'notes',
      toolName: 'open_authoring_file',
      args: { path: 'notes.md' },
    };
    const end = {
      type: 'tool_execution_end',
      toolCallId: 'notes',
      result: { content: [], details: { path: 'notes.md' } },
    };
    const state = (revision: number, frames: Record<string, unknown>[]) =>
      ({
        snapshot: {},
        live: { phase: 'turn', tools: {} },
        presentation: {
          revision,
          events: frames.map((frame, index) => ({ sequence: revision - frames.length + index + 1, frame })),
          projections: [],
          dropped: 0,
        },
      }) as unknown as SessionServiceState;
    publish(mode === 'history' ? state(2, [begin, end]) : state(0, []));
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    const page = (revision: number): TranscriptPage => ({
      entries: [],
      context: [],
      generation: 0,
      revision,
      startCursor: null,
      endCursor: null,
      olderCursor: null,
      newerCursor: null,
    });
    finish(page(mode === 'history' ? 2 : 0));
    await Promise.resolve();
    if (mode === 'refresh') {
      publish(state(1, [{ type: 'message_end' }]));
      expect(read).toHaveBeenCalledTimes(2);
      // Completion arrives while message_end's latest-page read is in flight. The page already
      // includes its revision, so the transcript will discard the buffered start/end frames.
      publish(state(3, [begin, end]));
      finish(page(3));
      await Promise.resolve();
      publish(state(3, [begin, end]));
    }
    expect(core.openTransientTab).toHaveBeenCalledTimes(mode === 'history' ? 0 : 1);
    if (mode === 'refresh') expect(core.openTransientTab).toHaveBeenCalledWith(sessionId, tab);
    runtime.close();
  },
);

it('retains only marked loaded compositions and unmounts after the last voice release', async () => {
  const runtime = await start();
  summarize('a', { workspaceId: 'w', nativeComposition: composition('a') });
  summarize('b', { workspaceId: 'w', nativeComposition: composition('b') });
  summarize('unopened', { workspaceId: 'w', nativeComposition: composition('unopened') });
  sessions();
  runtime.open('a');
  await Promise.resolve();
  core.heldVoiceSessions.state.set('a', 2);
  core.heldVoiceSessions.state.set('unopened', 1);
  runtime.open('b');
  await Promise.resolve();
  expect(boundaries.plugins.unmount).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'a' }));
  expect(runtime.hasVoiceSession).toBe(true);
  expect(boundaries.plugins.mount).not.toHaveBeenCalledWith(
    expect.objectContaining({ sessionId: 'unopened' }),
    expect.anything(),
  );
  (heldSessionChannels.state as Map<string, number>).set('b', 1);
  runtime.open(null);
  await Promise.resolve();
  expect(boundaries.plugins.unmount).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'b' }));
  core.heldVoiceSessions.state.set('a', 1);
  for (const listener of core.heldVoiceSessions.listeners) listener();
  expect(boundaries.plugins.unmount).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'a' }));
  core.heldVoiceSessions.state.delete('a');
  for (const listener of core.heldVoiceSessions.listeners) listener();
  expect(boundaries.plugins.unmount).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'a' }));
  (heldSessionChannels.state as Map<string, number>).clear();
});

describe('voice in-place recovery', () => {
  afterEach(() => vi.useRealTimers());

  const source = {
    currentState: 'active',
    listeners: new Set<(state?: string) => void>(),
    addEventListener(_type: string, listener: (state?: string) => void) {
      this.listeners.add(listener);
      return { remove: () => void this.listeners.delete(listener) };
    },
  };
  function appState(state: string) {
    source.currentState = state;
    for (const listener of Array.from(source.listeners)) listener(state);
  }
  beforeEach(() => {
    source.currentState = 'active';
    source.listeners.clear();
  });

  async function recovery(voice: boolean, hostId?: string) {
    // Use the real shell callback contract: replacement closes the old runtime.
    const replace = vi.fn();
    const live = startLiveRuntime(
      { http: {}, channels: {} } as unknown as TrustedSession,
      { id: hostId, signer: { publicKey: 'key' } } as unknown as HostRecord,
      () => {
        replace();
        live.close();
      },
      undefined,
      { lifecycle: createAppLifecycle(source) },
    );
    started.push(live);
    const id = hostId ? `${hostId}/voice` : 'voice';
    summarize(id, { workspaceId: 'w' });
    if (voice) core.heldVoiceSessions.state.set(id, 1);
    sessions();
    await Promise.resolve();
    live.open(id);
    vi.useFakeTimers();
    return { live, replace, id };
  }

  it('keeps plugins and captures on hub close, then restores home and session watching', async () => {
    const { live, replace, id } = await recovery(true);
    boundaries.hub?.onReconnectNeeded();
    expect(markSocketClosed).toHaveBeenCalledOnce();
    expect(live.home.store.state.paused).toBe(true);
    expect(replace).not.toHaveBeenCalled();
    expect(boundaries.plugins.stop).not.toHaveBeenCalled();
    expect(core.disconnectCaptures).not.toHaveBeenCalled();
    boundaries.connection.hub.watchSessions.mockClear();
    vi.mocked(resubscribeThreads).mockClear();
    sessions();
    await Promise.resolve();
    expect(resubscribeThreads).toHaveBeenCalledOnce();
    expect(live.home.store.state.paused).toBeUndefined();
    expect(live.home.store.state.supported).toBe(true);
    expect(boundaries.connection.hub.watchSessions).toHaveBeenCalledWith(new Set([id]));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(replace).not.toHaveBeenCalled();
  });

  it('runs full replacement after the 15-second voice lease expires', async () => {
    const { replace } = await recovery(true);
    boundaries.hub?.onReconnectNeeded();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(replace).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(replace).toHaveBeenCalledOnce();
    expect(boundaries.plugins.stop).toHaveBeenCalledOnce();
    expect(core.disconnectCaptures).toHaveBeenCalled();
  });

  it('holds a replacement due in the background until Po returns, and drops it when the feed recovers first', async () => {
    const { replace } = await recovery(false);
    boundaries.hub?.onReconnectNeeded();
    appState('background');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(replace).not.toHaveBeenCalled();
    sessions();
    appState('active');
    expect(replace).not.toHaveBeenCalled();

    boundaries.hub?.onReconnectNeeded();
    appState('background');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(replace).not.toHaveBeenCalled();
    appState('active');
    expect(replace).toHaveBeenCalledOnce();
    expect(source.listeners.size).toBe(0);
  });

  it('still replaces a connection in the background during a call', async () => {
    const { replace } = await recovery(true);
    boundaries.hub?.onReconnectNeeded();
    appState('background');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(replace).toHaveBeenCalledOnce();
  });

  it('retries in place for 15 s without voice before running full replacement', async () => {
    const { replace } = await recovery(false);
    boundaries.hub?.onReconnectNeeded();
    expect(replace).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(replace).toHaveBeenCalledOnce();
    expect(core.disconnectCaptures).toHaveBeenCalled();
    expect(boundaries.plugins.stop).toHaveBeenCalledOnce();
  });

  it.each(['403 Forbidden', '401 Unauthorized', 'A paired sealed protocol channel is required.'])(
    'falls back immediately on an authentication failure: %s',
    async (message) => {
      const { replace } = await recovery(true);
      boundaries.hub?.onReconnectNeeded();
      const onError = vi.mocked(startSessionRuntime).mock.calls.at(-1)?.[5];
      onError?.(new Error(message));
      expect(replace).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(replace).toHaveBeenCalledOnce();
    },
  );

  it("does not grant another host's voice hold background access", async () => {
    const host = '11111111-1111-4111-8111-111111111111';
    const { replace } = await recovery(false, host);
    core.heldVoiceSessions.state.set('22222222-2222-4222-8222-222222222222/voice', 1);
    expect(started.at(-1)?.hasVoiceSession).toBe(false);
    boundaries.hub?.onReconnectNeeded();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(replace).toHaveBeenCalledOnce();
  });

  it('cancels the recovery ceiling on explicit close', async () => {
    const { live, replace } = await recovery(true);
    boundaries.hub?.onReconnectNeeded();
    live.close();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(replace).not.toHaveBeenCalled();
    expect(boundaries.plugins.stop).toHaveBeenCalledOnce();
  });
});

it('mounts cached scopes while authentication is pending, then attaches without replacing plugins', async () => {
  let authenticate!: (trusted: TrustedSession) => void;
  const trusted = new Promise<TrustedSession>((resolve) => {
    authenticate = resolve;
  });
  boundaries.updates.startup.mockResolvedValue({
    nativeHost: composition('cached'),
    workspaces: [{ id: 'w', nativeComposition: composition('workspace') }],
  });
  const runtime = startLiveRuntime(trusted, { signer: { publicKey: 'key' } } as unknown as HostRecord, vi.fn());
  started.push(runtime);
  await vi.waitFor(() => expect(boundaries.plugins.mount).toHaveBeenCalledTimes(2));
  expect(boundaries.connection.request).not.toHaveBeenCalled();
  expect(startSessionRuntime).not.toHaveBeenCalled();
  expect(boundaries.pluginOptions).toHaveLength(1);
  authenticate({ http: {}, channels: {} } as unknown as TrustedSession);
  await vi.waitFor(() => expect(startSessionRuntime).toHaveBeenCalledOnce());
  expect(boundaries.pluginOptions).toHaveLength(1);
});

it('is ready for the first screen once host UI is mounted, while a stalled workspace keeps loading', async () => {
  let finishHost!: () => void;
  let finishWorkspace!: () => void;
  boundaries.plugins.mount.mockImplementation(
    (mount: { scope: string; workspaceId?: string }) =>
      new Promise((resolve) => {
        const finish = () => resolve({ complete: true, errors: [] });
        if (mount.scope === 'host') finishHost = finish;
        else if (mount.workspaceId === 'stalled') finishWorkspace = finish;
        else finish();
      }),
  );
  boundaries.updates.startup.mockResolvedValue({
    nativeHost: composition('cached'),
    workspaces: [
      { id: 'stalled', nativeComposition: composition('stalled') },
      { id: 'next', nativeComposition: composition('next') },
    ],
  });
  const runtime = startLiveRuntime(
    new Promise<TrustedSession>(() => undefined),
    { signer: { publicKey: 'key' } } as unknown as HostRecord,
    vi.fn(),
  );
  started.push(runtime);
  const ready = vi.fn();
  void runtime.cached?.then(ready);
  await vi.waitFor(() => expect(finishHost).toBeTypeOf('function'));
  expect(ready).not.toHaveBeenCalled();
  finishHost();
  await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(finishWorkspace).toBeTypeOf('function'));
  const mounted = () => boundaries.plugins.mount.mock.calls.map(([mount]) => mount.workspaceId ?? mount.scope);
  expect(mounted()).toEqual(['host', 'stalled']);
  finishWorkspace();
  await vi.waitFor(() => expect(mounted()).toEqual(['host', 'stalled', 'next']));
});

it.each([
  ['nothing is installed', () => boundaries.updates.startup.mockResolvedValue(undefined)],
  ['the installed copy cannot be read', () => boundaries.updates.startup.mockRejectedValue(new Error('disk'))],
])('is ready for the first screen when %s', async (_name, arrange) => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  arrange();
  const runtime = startLiveRuntime(
    new Promise<TrustedSession>(() => undefined),
    { signer: { publicKey: 'key' } } as unknown as HostRecord,
    vi.fn(),
  );
  started.push(runtime);
  await expect(runtime.cached).resolves.toBeUndefined();
  warn.mockRestore();
});

it('does not create a connection or session runtime when closed before authentication', async () => {
  let authenticate!: (trusted: TrustedSession) => void;
  const trusted = new Promise<TrustedSession>((resolve) => {
    authenticate = resolve;
  });
  boundaries.hub = undefined;
  const runtime = startLiveRuntime(trusted, { signer: { publicKey: 'key' } } as unknown as HostRecord, vi.fn());
  runtime.close();
  authenticate({ http: {}, channels: {} } as unknown as TrustedSession);
  await Promise.resolve();
  await Promise.resolve();
  expect(boundaries.hub).toBeUndefined();
  expect(startSessionRuntime).not.toHaveBeenCalled();
  expect(boundaries.connection.request).not.toHaveBeenCalled();
});

it("keeps a computer's plugins mounted across a reconnect and stops them once it closes for good", async () => {
  const hostId = '22222222-2222-4222-8222-222222222222';
  const first = await start(hostId);
  const created = boundaries.pluginOptions.length;
  first.close({ preserveHost: true });
  expect(boundaries.plugins.stop).not.toHaveBeenCalled();

  const second = await start(hostId);
  expect(boundaries.pluginOptions.length).toBe(created);
  second.close();
  expect(boundaries.plugins.stop).toHaveBeenCalledExactlyOnceWith(false);
});

describe('Activity load owner settlement', () => {
  it('clears loading when a deferred session mount is pruned and ignores its late resolution after focusing back', async () => {
    const loads = new Map<string, { loading: boolean; error?: string }>();
    let resolveFirst!: (value: unknown) => void;
    let resolveSecond!: (value: unknown) => void;
    boundaries.updates.selectSessionOutcome
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );
    const live = startLiveRuntime(
      { http: {}, channels: {} } as unknown as TrustedSession,
      { signer: { publicKey: 'key' } } as unknown as HostRecord,
      vi.fn(),
      (owner, state) => loads.set(owner, state),
    );
    started.push(live);
    const sessionComp = composition('sess-1');
    core.sessionsStore.state.byId = {
      s1: { summary: { id: 's1', workspaceId: 'w1', nativeComposition: sessionComp } },
      s2: { summary: { id: 's2', workspaceId: 'w1' } },
    };

    live.open('s1');
    expect(loads.get('session:s1')).toEqual({ loading: true });

    // Focus away: pruneSessionMounts clears session:s1 loading immediately.
    live.open('s2');
    expect(loads.get('session:s1')).toEqual({ loading: false });

    // Focus back: starts a new epoch; late resolution of the first attempt must not clear the second load.
    live.open('s1');
    expect(loads.get('session:s1')).toEqual({ loading: true });
    resolveFirst({ status: 'admitted', descriptor: sessionComp });
    await Promise.resolve();
    await Promise.resolve();
    expect(loads.get('session:s1')).toEqual({ loading: true });

    // Second attempt settles cleanly.
    resolveSecond({ status: 'admitted', descriptor: sessionComp });
    await vi.waitFor(() => expect(loads.get('session:s1')).toEqual({ loading: false }));
  });

  it('clears loading when an in-flight session is dropped or its workspace is removed', async () => {
    const loads = new Map<string, { loading: boolean; error?: string }>();
    boundaries.updates.selectSessionOutcome.mockImplementation(() => new Promise(() => undefined));
    const live = startLiveRuntime(
      { http: {}, channels: {} } as unknown as TrustedSession,
      { signer: { publicKey: 'key' } } as unknown as HostRecord,
      vi.fn(),
      (owner, state) => loads.set(owner, state),
    );
    started.push(live);
    core.sessionsStore.state.byId = {
      s1: { summary: { id: 's1', workspaceId: 'w1', nativeComposition: composition('sess-drop') } },
    };
    live.open('s1');
    expect(loads.get('session:s1')).toEqual({ loading: true });

    boundaries.hub?.onSessions([]);
    expect(loads.get('session:s1')).toEqual({ loading: false });

    // Workspace removal clears workspace load state.
    boundaries.plugins.mount.mockImplementationOnce(() => new Promise(() => undefined));
    boundaries.hub?.onWorkspaces([{ id: 'w1', root: '/work' }]);
    boundaries.updates.check.mockResolvedValueOnce({
      catalog: { nativeHost: null, workspaces: [{ id: 'w1', nativeComposition: composition('ws-1') }] },
    });
    boundaries.connection.request.mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }));
    boundaries.hub?.onCompositions?.();
    await vi.waitFor(() => expect(loads.get('workspace:w1')).toEqual({ loading: true }));
    boundaries.hub?.onWorkspaces([]);
    expect(loads.get('workspace:w1')).toEqual({ loading: false });
  });

  it.each(['cold', 'cached', 'foreground', 'rejected', 'revoked', 'closed', 'replaced', 'update'] as const)(
    'shares one catalog check after late authentication only for a current session: %s',
    async (scenario) => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const receive = vi.fn();
        const auth = Promise.withResolvers<TrustedSession>();
        if (scenario === 'cached') {
          boundaries.updates.startup.mockResolvedValue({ nativeHost: composition('cached'), workspaces: [] });
          boundaries.updates.check.mockResolvedValue({});
        }
        const live = startLiveRuntime(
          auth.promise,
          { signer: { publicKey: 'key' } } as unknown as HostRecord,
          vi.fn(),
          receive,
        );
        started.push(live);
        await vi.advanceTimersByTimeAsync(8_000);
        expect(warn).toHaveBeenCalledWith('Native composition refused:', expect.any(String), {
          owner: 'catalog',
          target: '/api/compositions?client=native',
          phase: 'waiting-for-connection',
        });
        expect(boundaries.connection.request).not.toHaveBeenCalled();
        const foreground = boundaries.appState.mock.calls[0][1];
        if (scenario === 'foreground') for (let i = 0; i < 3; i++) foreground('active');
        if (scenario === 'closed' || scenario === 'replaced') live.close({ preserveHost: scenario === 'replaced' });
        if (scenario === 'rejected' || scenario === 'revoked') auth.reject(new Error(scenario));
        else auth.resolve({ http: {}, channels: {} } as unknown as TrustedSession);
        if (scenario === 'update') {
          await Promise.resolve();
          boundaries.hub?.onUpdateRequired?.();
        }
        await vi.advanceTimersByTimeAsync(0);
        if (scenario === 'cold' || scenario === 'cached' || scenario === 'foreground') {
          expect(boundaries.connection.request).toHaveBeenCalledOnce();
          expect(boundaries.connection.request).toHaveBeenCalledWith(
            expect.objectContaining({
              target: '/api/compositions?client=native',
              queueWaitMs: 24_000,
              timeoutMs: 60_000,
            }),
          );
          expect(boundaries.updates.check).toHaveBeenCalledOnce();
          expect(receive).toHaveBeenCalledWith('catalog', { loading: false });
          if (scenario === 'cached') {
            expect(receive.mock.calls.filter(([owner]) => owner === 'catalog')).toEqual([
              ['catalog', { loading: false }],
            ]);
            expect(boundaries.plugins.mount).toHaveBeenCalledWith(
              { scope: 'host' },
              expect.objectContaining({ id: 'cached' }),
            );
          }
        } else expect(boundaries.connection.request).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it('bounds the connectionReady wait with the bundle timeout and settles on onUpdateRequired', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const loads = new Map<string, { loading: boolean; error?: string }>();
      const pendingSession = new Promise<TrustedSession>(() => undefined);
      boundaries.updates.startup.mockResolvedValue(null);
      const live = startLiveRuntime(
        pendingSession,
        { signer: { publicKey: 'key' } } as unknown as HostRecord,
        vi.fn(),
        (owner, state) => loads.set(owner, state),
      );
      started.push(live);
      await vi.advanceTimersByTimeAsync(0);
      expect(loads.get('catalog')).toEqual({ loading: true });

      await vi.advanceTimersByTimeAsync(8_000);
      expect(loads.get('catalog')?.loading).toBe(false);
      expect(loads.get('catalog')?.error).toBeTruthy();
      expect(boundaries.connection.request).not.toHaveBeenCalled();

      // Terminal protocol update clears any in-flight loading state.
      const updateLoads = new Map<string, { loading: boolean; error?: string }>();
      boundaries.connection.request.mockImplementationOnce(() => new Promise(() => undefined));
      const live2 = startLiveRuntime(
        { http: {}, channels: {} } as unknown as TrustedSession,
        { signer: { publicKey: 'key2' } } as unknown as HostRecord,
        vi.fn(),
        (owner, state) => updateLoads.set(owner, state),
      );
      started.push(live2);
      await vi.advanceTimersByTimeAsync(0);
      expect(updateLoads.get('catalog')).toEqual({ loading: true });
      boundaries.hub?.onUpdateRequired?.();
      expect(updateLoads.get('catalog')).toEqual({ loading: false });
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('settles unavailable catalogs into a retryable state when uninstalled, and preserves cached cards when installed', async () => {
    const loads = new Map<string, { loading: boolean; error?: string }>();
    boundaries.updates.startup.mockResolvedValueOnce(null);
    boundaries.connection.request.mockResolvedValueOnce(
      new Response(JSON.stringify({ workspaces: [] }), { status: 200 }),
    );
    boundaries.updates.check.mockResolvedValueOnce({ unavailable: true });
    const live = startLiveRuntime(
      { http: {}, channels: {} } as unknown as TrustedSession,
      { signer: { publicKey: 'key-unavail' } } as unknown as HostRecord,
      vi.fn(),
      (owner, state) => loads.set(owner, state),
    );
    started.push(live);
    await vi.waitFor(() => expect(loads.get('catalog')?.loading).toBe(false));
    expect(loads.get('catalog')?.error).toBeTruthy();

    // When cached cards are already installed, an unavailable response keeps them without error.
    const cachedLoads = new Map<string, { loading: boolean; error?: string }>();
    boundaries.updates.startup.mockResolvedValueOnce({ nativeHost: composition('cached-host'), workspaces: [] });
    boundaries.connection.request.mockResolvedValueOnce(
      new Response(JSON.stringify({ workspaces: [] }), { status: 200 }),
    );
    boundaries.updates.check.mockResolvedValueOnce({ unavailable: true });
    const liveCached = startLiveRuntime(
      { http: {}, channels: {} } as unknown as TrustedSession,
      { signer: { publicKey: 'key-cached' } } as unknown as HostRecord,
      vi.fn(),
      (owner, state) => cachedLoads.set(owner, state),
    );
    started.push(liveCached);
    await vi.waitFor(() => expect(boundaries.updates.check).toHaveBeenCalledTimes(2));
    expect(cachedLoads.get('catalog')).toEqual({ loading: false });
  });

  it('retries non-voice drops in place for 15 s, replaces immediately on auth error, and pauses/resumes Home', async () => {
    vi.useFakeTimers();
    try {
      const onReconnectNeeded = vi.fn();
      const onFeedLost = vi.fn();
      const onFeedStalled = vi.fn();
      boundaries.connection.hub.readHome.mockResolvedValue({
        version: 1,
        observedAt: '2026-01-01T00:00:00Z',
        sources: [],
        items: [],
        total: 0,
        counts: { decision: 0, failure: 0, blocked: 0, running: 0, queued: 0, paused: 0, completed: 0 },
      });
      const live = startLiveRuntime(
        { http: {}, channels: {} } as unknown as TrustedSession,
        { id: 'host-retry', signer: { publicKey: 'key-retry' } } as unknown as HostRecord,
        onReconnectNeeded,
        undefined,
        { onFeedLost, onFeedStalled },
      );
      started.push(live);
      boundaries.hub?.onSessions([{ ...snapshotFields, id: 's1' }]);
      await live.home.refresh();
      expect(live.home.store.state.snapshot?.total).toBe(0);

      // Non-voice drop pauses Home, keeps snapshot, calls onFeedLost, and waits 15 s.
      boundaries.hub?.onReconnectNeeded();
      expect(onFeedLost).toHaveBeenCalledTimes(1);
      expect(onReconnectNeeded).not.toHaveBeenCalled();
      expect(live.home.store.state.paused).toBe(true);
      expect(live.home.store.state.snapshot?.total).toBe(0);

      // Recovery before 15 s resumes Home and cancels the ceiling timer.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onReconnectNeeded).not.toHaveBeenCalled();
      boundaries.hub?.onSessions([{ ...snapshotFields, id: 's1' }]);
      expect(live.home.store.state.paused).toBeUndefined();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onReconnectNeeded).not.toHaveBeenCalled();

      // Another drop that never recovers hits the 15 s ceiling.
      boundaries.hub?.onReconnectNeeded();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(onReconnectNeeded).toHaveBeenCalledTimes(1);

      // Auth error replaces immediately without waiting.
      const onAuthReconnect = vi.fn();
      const liveAuth = startLiveRuntime(
        { http: {}, channels: {} } as unknown as TrustedSession,
        { id: 'host-auth', signer: { publicKey: 'key-auth' } } as unknown as HostRecord,
        onAuthReconnect,
        undefined,
        { onFeedLost },
      );
      started.push(liveAuth);
      boundaries.hub?.onReconnectNeeded();
      const onError = vi.mocked(startSessionRuntime).mock.calls.at(-1)?.[5];
      onError?.(new Error('401 Unauthorized'));
      expect(onAuthReconnect).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('calls onFeedStalled when no sessions frame arrives within 15 s, and keeps saved sessions across workspaces-only frames', async () => {
    vi.useFakeTimers();
    const host = { id: 'host-stall', signer: { publicKey: 'key-stall' } } as unknown as HostRecord;
    const savedSession = { id: 's-saved' };
    const savedWorkspace = { id: 'w-saved' };
    const write = vi.fn();
    const openSpy = vi.spyOn(hostSnapshots, 'open').mockReturnValue({
      read: () => ({ sessions: [savedSession], workspaces: [savedWorkspace] }),
      write,
      close: vi.fn(),
    } as unknown as ReturnType<typeof hostSnapshots.open>);
    try {
      const onFeedStalled = vi.fn();
      const live = startLiveRuntime({ http: {}, channels: {} } as unknown as TrustedSession, host, vi.fn(), undefined, {
        onFeedStalled,
      });
      started.push(live);

      // Workspaces-only frame keeps the saved sessions seeded from snapshotLease.
      boundaries.hub?.onWorkspaces([{ id: 'w-new' }]);
      await vi.advanceTimersByTimeAsync(250);
      expect(write).toHaveBeenLastCalledWith({
        sessions: [savedSession],
        workspaces: [{ id: 'w-new' }],
      });

      // No sessions frame within 15 s triggers onFeedStalled.
      await vi.advanceTimersByTimeAsync(15_000);
      expect(onFeedStalled).toHaveBeenCalledTimes(1);

      // An explicit empty sessions frame clears saved sessions.
      boundaries.hub?.onSessions([]);
      await vi.advanceTimersByTimeAsync(250);
      expect(write).toHaveBeenLastCalledWith({
        sessions: [],
        workspaces: [{ id: 'w-new' }],
      });
    } finally {
      openSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('mounts partial session coverage with inline error, then completes on catalog update without refocusing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const loads = new Map<string, { loading: boolean; error?: string }>();
    let genKey = '1';
    boundaries.updates.generationKey.mockImplementation(() => genKey);
    const fullComp = {
      id: 'sess-pub',
      revision: 2,
      manifestUrl: '/compositions/sess-pub/manifest',
      rawAssetBaseUrl: '/compositions/sess-pub',
      pluginEntries: [
        ['covered', '/covered.js'],
        ['missing', '/missing.js'],
      ],
      plugins: ['covered', 'missing'],
    };
    const partialDescriptor = {
      id: 'host-pub',
      revision: 1,
      pluginEntries: [['covered', '/covered.js']],
      plugins: ['covered'],
    };
    boundaries.updates.selectSessionOutcome.mockResolvedValueOnce({
      status: 'admitted',
      descriptor: partialDescriptor,
      uncoveredPlugins: ['missing'],
    });
    const live = startLiveRuntime(
      { http: {}, channels: {} } as unknown as TrustedSession,
      { signer: { publicKey: 'key' } } as unknown as HostRecord,
      vi.fn(),
      (owner, state) => loads.set(owner, state),
    );
    started.push(live);
    await vi.waitFor(() => expect(boundaries.updates.check).toHaveBeenCalled());
    core.sessionsStore.state.byId = {
      s1: { summary: { id: 's1', workspaceId: 'w1', nativeComposition: fullComp } },
    };

    live.open('s1');
    await vi.waitFor(() =>
      expect(loads.get('session:s1')).toEqual({
        loading: false,
        error: 'The installed Activity bundle does not cover this session.',
      }),
    );
    expect(boundaries.plugins.mount).toHaveBeenCalledWith(
      { scope: 'session', sessionId: 's1', workspaceId: 'w1' },
      partialDescriptor,
    );

    // Catalog update bumps generationKey and covers both plugins -> remounts without refocusing and clears error.
    genKey = '2';
    boundaries.updates.selectSessionOutcome.mockResolvedValueOnce({
      status: 'admitted',
      descriptor: {
        id: 'sess-pub',
        revision: 2,
        pluginEntries: fullComp.pluginEntries,
        plugins: fullComp.plugins,
      },
    });
    boundaries.updates.check.mockResolvedValueOnce({
      catalog: { nativeHost: composition('host-pub'), workspaces: [] },
    });
    boundaries.hub?.onCompositions?.();
    await vi.waitFor(() => expect(loads.get('session:s1')).toEqual({ loading: false }));
    expect(boundaries.plugins.mount).toHaveBeenLastCalledWith(
      { scope: 'session', sessionId: 's1', workspaceId: 'w1' },
      expect.objectContaining({ plugins: ['covered', 'missing'] }),
    );
    warn.mockRestore();
  });

  it('routes partial host/workspace mount errors to *-partial owners and settles waitingForCatalog cleanly', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const loads = new Map<string, { loading: boolean; error?: string }>();
    let resolveCheck!: (value: unknown) => void;
    boundaries.updates.check.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCheck = resolve;
        }),
    );
    boundaries.updates.selectSessionOutcome.mockResolvedValueOnce({ status: 'no-generation' });
    const live = startLiveRuntime(
      { http: {}, channels: {} } as unknown as TrustedSession,
      { signer: { publicKey: 'key' } } as unknown as HostRecord,
      vi.fn(),
      (owner, state) => loads.set(owner, state),
    );
    started.push(live);
    await vi.waitFor(() => expect(resolveCheck).toBeDefined());

    core.sessionsStore.state.byId = {
      s1: { summary: { id: 's1', workspaceId: 'w1', nativeComposition: composition('s1') } },
    };
    live.open('s1');
    await vi.waitFor(() => expect(loads.get('session:s1')).toEqual({ loading: true }));

    // Unavailable catalog settles waitingForCatalog to loading: false.
    resolveCheck({ unavailable: true });
    await vi.waitFor(() => expect(loads.get('session:s1')).toEqual({ loading: false }));

    // Partial workspace mount keeps workspace:w1 error-free and routes the error to workspace-partial:w1.
    boundaries.plugins.mount.mockImplementation(async (mount) =>
      mount.scope === 'workspace'
        ? { complete: false, errors: [new Error('one sibling failed')] }
        : { complete: true, errors: [] },
    );
    boundaries.updates.check.mockResolvedValueOnce({
      catalog: {
        nativeHost: composition('host-ok'),
        workspaces: [{ id: 'w1', nativeComposition: composition('ws-partial') }],
      },
    });
    boundaries.hub?.onCompositions?.();
    await vi.waitFor(() =>
      expect(loads.get('workspace-partial:w1')).toEqual({ loading: false, error: 'one sibling failed' }),
    );
    expect(loads.get('workspace:w1')).toEqual({ loading: false });
    warn.mockRestore();
  });

  it('clears boundSessions without calling unmount on snapshots and routes post-install updates.onError to catalog-partial', async () => {
    const loads = new Map<string, { loading: boolean; error?: string }>();
    const live = startLiveRuntime(
      { http: {}, channels: {} } as unknown as TrustedSession,
      { signer: { publicKey: 'key' } } as unknown as HostRecord,
      vi.fn(),
      (owner, state) => loads.set(owner, state),
    );
    started.push(live);
    await vi.waitFor(() => expect(boundaries.updates.check).toHaveBeenCalled());

    // Never-locally-mounted session (no nativeComposition) gets bound on focus, then cleaned up on focus away.
    core.sessionsStore.state.byId = {
      s1: { summary: { id: 's1', workspaceId: 'w1' } },
      s2: { summary: { id: 's2', workspaceId: 'w1' } },
    };
    core.removeSessionWebPlugins.mockClear();
    boundaries.plugins.unmount.mockClear();
    live.open('s1');
    live.open('s2');
    expect(core.removeSessionWebPlugins).toHaveBeenCalledWith('s1');
    expect(boundaries.plugins.unmount).not.toHaveBeenCalled();

    // Post-install updates.onError routes to catalog-partial leaving catalog error-free.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    boundaries.updatesOnError?.(new Error('cleanup failed'));
    expect(loads.get('catalog-partial')).toEqual({ loading: false, error: 'cleanup failed' });
    expect(loads.get('catalog')).toEqual({ loading: false });
    warn.mockRestore();
  });

  it('uses asset-first 1 GET, handles 404 retirement vs missing asset, reconciles retries on route advance, and retries failed host/workspace on unchanged catalog', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const loads = new Map<string, { loading: boolean; error?: string }>();
    let routeGen = 0;
    boundaries.updates.routeGeneration.mockImplementation(() => routeGen);
    boundaries.updates.publicationRoute.mockImplementation((id: string) =>
      id === 'pub-1' ? { manifestUrl: '/m/pub-1', rawAssetBaseUrl: '/a/pub-1' } : undefined,
    );
    const catalogObj = {
      nativeHost: composition('pub-1'),
      workspaces: [{ id: 'w1', nativeComposition: composition('ws-1') }],
    };
    boundaries.updates.catalog.mockResolvedValue(catalogObj);
    boundaries.updates.check.mockResolvedValueOnce({ catalog: catalogObj });
    const live = startLiveRuntime(
      { http: {}, channels: {} } as unknown as TrustedSession,
      { signer: { publicKey: 'key' } } as unknown as HostRecord,
      vi.fn(),
      (owner, state) => loads.set(owner, state),
    );
    started.push(live);
    await vi.waitFor(() => expect(boundaries.updates.check).toHaveBeenCalled());
    await vi.waitFor(() => expect(boundaries.pluginOptions.length).toBeGreaterThan(0));
    const fetchComp = boundaries.pluginOptions.at(-1)!.fetchComposition;

    // 1. Asset-first happy path: 1 GET to rawAssetBaseUrl + entryPath, zero manifest GET.
    boundaries.connection.request.mockClear();
    boundaries.connection.request.mockResolvedValueOnce(new Response('asset-bytes', { status: 200 }));
    const fetched = await fetchComp(
      { id: 'pub-1', revision: 1, pluginEntries: [['p', '/p.js']], plugins: ['p'] },
      '/p.js',
    );
    expect(new TextDecoder().decode(fetched.source)).toBe('asset-bytes');
    expect(boundaries.connection.request).toHaveBeenCalledTimes(1);
    expect(boundaries.connection.request).toHaveBeenCalledWith(expect.objectContaining({ target: '/a/pub-1/p.js' }));

    // 2. 404 'Plugin asset not found.' throws with zero refresh.
    boundaries.updates.check.mockClear();
    boundaries.connection.request.mockResolvedValueOnce(
      Response.json({ error: 'Plugin asset not found.' }, { status: 404 }),
    );
    await expect(
      fetchComp({ id: 'pub-1', revision: 1, pluginEntries: [['p', '/missing.js']], plugins: ['p'] }, '/missing.js'),
    ).rejects.toThrow('unavailable');
    expect(boundaries.updates.check).not.toHaveBeenCalled();

    // 3. 404 'Plugin generation not found.' triggers one coalesced refresh.
    boundaries.connection.request
      .mockResolvedValueOnce(Response.json({ error: 'Plugin generation not found.' }, { status: 404 }))
      .mockResolvedValueOnce(Response.json({}));
    boundaries.updates.check.mockImplementationOnce(async () => {
      routeGen += 1;
      return {};
    });
    await expect(
      fetchComp({ id: 'pub-1', revision: 1, pluginEntries: [['p', '/p.js']], plugins: ['p'] }, '/p.js'),
    ).rejects.toThrow('unavailable');
    await vi.waitFor(() => expect(boundaries.updates.check).toHaveBeenCalledTimes(1));

    // 4. Manual retryActivity on unchanged catalog retries failed host/workspace owners.
    boundaries.plugins.mount.mockRejectedValueOnce(new Error('transient host failure'));
    boundaries.updates.check.mockResolvedValueOnce({ catalog: catalogObj });
    boundaries.connection.request.mockResolvedValueOnce(Response.json({}));
    boundaries.hub?.onCompositions?.();
    await vi.waitFor(() => expect(loads.get('host')).toEqual({ loading: false, error: 'transient host failure' }));

    core.sessionsStore.state.byId = { s1: { summary: { id: 's1', workspaceId: 'w1' } } };
    live.open('s1');
    boundaries.plugins.mount.mockResolvedValue({ complete: true, errors: [] });
    boundaries.updates.check.mockResolvedValueOnce({});
    boundaries.connection.request.mockResolvedValueOnce(Response.json({}));
    live.retryActivity('s1');
    await vi.waitFor(() => expect(loads.get('host')).toEqual({ loading: false }));
    warn.mockRestore();
  });

  it('automatically schedules one trailing follow-up on progressing partial cold start and clears catalog-partial once complete', async () => {
    const loads = new Map<string, { loading: boolean; error?: string }>();
    let incomplete = true;
    boundaries.updates.incomplete.mockImplementation(async () => incomplete);
    boundaries.updates.check
      .mockResolvedValueOnce({ catalog: { nativeHost: composition('host-1'), workspaces: [] }, madeProgress: true })
      .mockImplementationOnce(async () => {
        incomplete = false;
        return { catalog: { nativeHost: composition('host-1'), workspaces: [] }, madeProgress: true };
      });
    const live = startLiveRuntime(
      { http: {}, channels: {} } as unknown as TrustedSession,
      { signer: { publicKey: 'key' } } as unknown as HostRecord,
      vi.fn(),
      (owner, state) => loads.set(owner, state),
    );
    started.push(live);

    // Automatically runs pass 2 via trailing without manual retry, then clears catalog-partial and stops.
    await vi.waitFor(() => expect(boundaries.updates.check).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(loads.get('catalog-partial')).toEqual({ loading: false }));
    expect(loads.get('catalog')).toEqual({ loading: false });
  });

  it('handles overlapping swaps with paused-swap focus switch and isolates throwing disposers on workspace removal and close', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const live = await start();
    core.sessionsStore.state.byId = {
      s1: { summary: { id: 's1', workspaceId: 'w1', nativeComposition: composition('s1') } },
      s2: { summary: { id: 's2', workspaceId: 'w1', nativeComposition: composition('s2') } },
    };
    boundaries.hub?.onSessions([
      { ...snapshotFields, id: 's1', workspaceId: 'w1', nativeComposition: composition('s1') },
      { ...snapshotFields, id: 's2', workspaceId: 'w1', nativeComposition: composition('s2') },
    ]);
    live.open('s1');
    await vi.waitFor(() => expect(boundaries.plugins.mount).toHaveBeenCalled());

    // Pause Swap B during host mount, switch focus to s2 while paused, then trigger Swap C.
    let releaseSwapB!: () => void;
    boundaries.plugins.mount.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseSwapB = () => resolve({ complete: true, errors: [] });
        }),
    );
    boundaries.updates.catalog
      .mockResolvedValueOnce({ nativeHost: composition('swap-b'), workspaces: [] })
      .mockResolvedValueOnce({ nativeHost: composition('swap-c'), workspaces: [] });
    boundaries.updates.swapPrevious.mockResolvedValue(undefined);
    boundaries.connection.hub.watchSessions.mockClear();

    const swapB = live.bundle!.swapPrevious();
    await vi.waitFor(() => expect(releaseSwapB).toBeTypeOf('function'));
    // Focusing s2 while swapB is paused defers mounting s2 and suppresses watchSessions.
    live.open('s2');
    expect(boundaries.plugins.mount).not.toHaveBeenCalledWith(
      { scope: 'session', sessionId: 's2', workspaceId: 'w1' },
      expect.anything(),
    );

    const swapC = live.bundle!.swapPrevious();
    releaseSwapB();
    await Promise.all([swapB, swapC]);
    expect(boundaries.plugins.mount).toHaveBeenCalledWith({ scope: 'host' }, expect.objectContaining({ id: 'swap-c' }));
    expect(boundaries.plugins.mount).toHaveBeenCalledWith(
      { scope: 'session', sessionId: 's2', workspaceId: 'w1' },
      expect.objectContaining({ id: 's2' }),
    );

    // Throwing disposer in onWorkspaces still cleans remaining workspaces.
    boundaries.hub?.onWorkspaces([
      { id: 'w-a', root: '/a' },
      { id: 'w-b', root: '/b' },
    ]);
    boundaries.plugins.unmount
      .mockImplementationOnce(() => {
        throw new Error('w-a disposer exploded');
      })
      .mockImplementationOnce(() => undefined);
    boundaries.hub?.onWorkspaces([]);
    expect(boundaries.plugins.unmount).toHaveBeenCalledWith({ scope: 'workspace', workspaceId: 'w-b' });

    // Throwing disposer in final close() still closes updates and connection.
    boundaries.plugins.stop.mockImplementationOnce(() => {
      throw new Error('stop exploded');
    });
    live.close();
    expect(boundaries.updates.close).toHaveBeenCalled();
    expect(boundaries.connection.close).toHaveBeenCalled();
    warn.mockRestore();
  });
});

it('delivers ephemeral and removal frames live without replaying either to later holds', async () => {
  const host = '11111111-1111-4111-8111-111111111111';
  const id = host + '/step';
  summarize(id, {});
  const runtime = await start(host);
  sessions();
  const receive = vi.fn();
  const release = runtime.holdSessionChannels!(id, receive);
  const pulse = { type: 'pulse', sessionId: id, payload: 1 };
  boundaries.hub?.onChannel(pulse);
  boundaries.hub?.onChannel({ ...pulse, type: 'workflow' });
  boundaries.hub?.onChannel({ ...pulse, type: 'workflow', payload: undefined });
  expect(receive).toHaveBeenCalledWith(pulse);
  expect(receive).toHaveBeenCalledTimes(3);
  const replay = vi.fn();
  const close = runtime.holdSessionChannels!(id, replay);
  expect(replay).not.toHaveBeenCalled();
  release();
  close();
  runtime.close();
});

it('delivers the unvisited step snapshot to held native observers, replays it, and releases on blur', async () => {
  const host = '11111111-1111-4111-8111-111111111111';
  const id = host + '/step';
  summarize(id, {});
  const runtime = await start(host);
  sessions();
  const receive = vi.fn();
  const release = runtime.holdSessionChannels!(id, receive);
  expect(lastCall(boundaries.connection.hub.watchSessions)?.[0]).toEqual(new Set([id]));
  const frame = { type: 'workflow', sessionId: id, payload: { sessionId: 'step', unlinkedAgents: [{ id: 'a' }] } };
  boundaries.hub?.onChannel(frame);
  boundaries.hub?.onChannel(frame);
  const expected = { ...frame, payload: { ...frame.payload, sessionId: id } };
  expect(receive).toHaveBeenCalledWith(expected);
  expect(boundaries.plugins.dispatch).toHaveBeenCalledWith(expected);
  const replay = vi.fn();
  const close = runtime.holdSessionChannels!(id, replay);
  expect(replay).toHaveBeenCalledWith(expected);
  boundaries.hub?.onChannel({ ...frame, payload: { sessionId: 'another/step' } });
  expect(receive).toHaveBeenCalledOnce();
  release();
  close();
  expect(lastCall(boundaries.connection.hub.watchSessions)?.[0]).toEqual(new Set());
  boundaries.hub?.onChannel({ ...frame, payload: { sessionId: id } });
  expect(receive).toHaveBeenCalledOnce();
  expect(replay).toHaveBeenCalledOnce();
  (heldSessionChannels.state as Map<string, number>).clear();
});

it('shares a live child lease and transitions to saved paging without redirecting owner focus', async () => {
  summarize('owner', {});
  summarize('child', {});
  const runtime = await start();
  sessions();
  runtime.open('owner');
  const first = runtime.watchChildSessionTranscript!('child');
  const last = runtime.watchChildSessionTranscript!('child');
  expect(boundaries.session.watchChildSessionTranscript).toHaveBeenCalledOnce();
  const release = boundaries.session.watchChildSessionTranscript.mock.results[0].value;
  first();
  expect(release).not.toHaveBeenCalled();
  summarize('child', { dormant: true });
  sessions();
  expect(release).toHaveBeenCalledOnce();
  const paged = vi.mocked(createPagedTranscript);
  expect(paged.mock.calls.at(-1)?.[0]).toBe('child');
  expect(paged.mock.calls.at(-1)?.[1].readTranscriptPage).toBeTypeOf('function');
  expect(lastCall(boundaries.session.focus)).toEqual(['owner']);
  delete core.sessionsStore.state.byId.child;
  sessions();
  expect(paged.mock.results.at(-1)?.value.dispose).toHaveBeenCalledOnce();
  last();
  expect(paged.mock.results.at(-1)?.value.dispose).toHaveBeenCalledOnce();
});

it('forwards the exact message reference from an attention entry to foreground delivery', async () => {
  const { presentNativeForegroundNotice } = await import('../src/services/nativePush');
  const hostRef = '10000000-0000-0000-0000-000000000000';
  await start(hostRef);
  boundaries.hub?.onNotice(hostRef + '/source', {
    type: 'entry_appended',
    entry: {
      id: 'notice-1',
      customType: 'po-notification',
      data: {
        version: 1,
        title: 'Mention',
        subtitle: '',
        body: 'New message',
        level: 'info',
        attention: true,
        ref: { kind: 'message', id: 'm1' },
      },
    },
  });
  expect(presentNativeForegroundNotice).toHaveBeenCalledWith(
    expect.objectContaining({ refKind: 'message', refId: 'm1', sessionId: 'source', hostRef }),
  );
});

it('preserves a live question and its server delivery key through trusted taps', async () => {
  const { presentNativeForegroundNotice } = await import('../src/services/nativePush');
  const { trustedSessionTap } = await import('../src/services/sessionTap');
  const hostRef = '10000000-0000-0000-0000-000000000000';
  await start(hostRef);
  const session = hostRef + '/source';
  core.sessionsStore.state.byId[session] = { summary: { phase: 'turn' } };
  boundaries.hub?.onNotice(session, { type: 'extension_ui_request', id: 'req-42', title: 'Question' });
  const payload = vi.mocked(presentNativeForegroundNotice).mock.calls.at(-1)?.[0];
  expect(trustedSessionTap(payload, (id) => id === hostRef)).toEqual({
    hostRef,
    sessionId: 'source',
    refKind: 'question',
    refId: 'req-42',
    eventKey: 'dialog:source:req-42',
  });
});

it('shares one display tick across live tails and drains pending updates on close', async () => {
  const runtime = await start();
  const request = vi.fn(() => 42);
  const cancel = vi.fn();
  vi.stubGlobal('requestAnimationFrame', request);
  vi.stubGlobal('cancelAnimationFrame', cancel);
  const flush = vi.fn();
  try {
    const frame = boundaries.frames[0];
    for (const sessionId of ['source', 'other']) {
      frame(sessionId, { type: 'message_update' }, false);
      const options = vi.mocked(applySessionFrame).mock.lastCall?.[2];
      expect(options).toMatchObject({ scheduleTail: expect.any(Function) });
      if (options && 'scheduleTail' in options && typeof options.scheduleTail === 'function')
        options.scheduleTail(() => flush(sessionId));
    }
    frame('source', { type: 'message_update' }, true);
    expect(applySessionFrame).toHaveBeenLastCalledWith('source', { type: 'message_update' }, { replay: true });
    expect(request).toHaveBeenCalledOnce();
    expect(flush).not.toHaveBeenCalled();
    runtime.close();
    expect(cancel).toHaveBeenCalledWith(42);
    expect(flush.mock.calls).toEqual([['source'], ['other']]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('shares the app voice owner across computers and ignores stale app cleanup', async () => {
  const stale = bindAppVoice({ runNativeVoice: vi.fn() });
  const voice = { runNativeVoice: vi.fn(), nativeRealtime: vi.fn() };
  const unbind = bindAppVoice(voice);
  try {
    stale();
    await start('voice-one');
    await start('voice-two');
    expect(boundaries.runtimes[0]).toMatchObject(voice);
    expect(boundaries.runtimes[1]).toMatchObject(voice);
  } finally {
    unbind();
  }
  await start('voice-three');
  expect(boundaries.runtimes[2].runNativeVoice).toBeUndefined();
});

it('routes warnings through options.warn when provided instead of console.warn', async () => {
  const warn = vi.fn();
  const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const live = startLiveRuntime(
    { http: {}, channels: {} } as unknown as TrustedSession,
    { id: 'warn-host', signer: { publicKey: 'key' } } as unknown as HostRecord,
    vi.fn(),
    undefined,
    { warn },
  );
  try {
    const runtime = boundaries.runtimes.at(-1);
    if (!runtime) throw new Error('Expected a mounted native runtime.');
    runtime.sendSessionFrame('s1', { type: 'ping' });
    expect(warn).toHaveBeenCalledWith('Dropped a plugin frame: the session protocol is not connected.');
    expect(consoleWarn).not.toHaveBeenCalled();
  } finally {
    consoleWarn.mockRestore();
    live.close();
  }
});
