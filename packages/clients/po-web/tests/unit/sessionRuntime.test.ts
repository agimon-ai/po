import { readFile } from 'node:fs/promises';

import { afterEach, describe, expect, it, vi } from 'vitest';

type Frame = Record<string, unknown>;

interface SocketHandlers {
  onCompositions(): void;
  onAccess(rights: Record<string, boolean>): void;
  onAssistantSettings(settings: Record<string, { botRevision: number }>): void;
  onSessions(sessions: Frame[]): void;
  onWorkspaces(workspaces: Frame[]): void;
  onNotice(sessionId: string, frame: Frame): void;
  onChannel(frame: Frame): void;
  onThreadFrame(sessionId: string, threadId: string, frame: Frame): void;
  onOpen(): void;
  onClose(): void;
}

const socketState = vi.hoisted(() => ({
  protocolReady: true,
  history: vi.fn(),
  handlers: undefined as SocketHandlers | undefined,
  sent: [] as Record<string, unknown>[],
  /** Every set of sessions whose channels the runtime asked the hub to hold, in order. */
  watched: [] as Set<string>[],
  /** The channel socket of each cloud focus, over that session's own connection. */
  cloud: [] as { hostId: string; watched: Set<string>[]; handlers: SocketHandlers; closed: boolean }[],
  presentation: undefined as
    | ((sessionId: string, frame: Record<string, unknown>, replay: boolean, source?: 'hub') => void)
    | undefined,
}));

/** Every protocol runtime the session runtime started: the local one first, then each cloud focus. */
const runtimeState = vi.hoisted(() => ({
  runtimes: [] as Array<{
    host?: { hostId: string; openLink: unknown };
    focused: Array<string | null>;
    stopped: boolean;
  }>,
}));

const bundleState = vi.hoisted(() => ({ refresh: vi.fn() }));

const telemetryState = vi.hoisted(() => ({ recorded: [] as { name: string }[] }));

const pluginState = vi.hoisted(() => ({
  dropped: vi.fn(),
  dispatched: [] as Record<string, unknown>[],
  focus: (_sessionId: string): Promise<void> => Promise.resolve(),
  focusedSessions: [] as string[],
  /** The compositions each focus passed: session first, then the remote workspace one. */
  focusedCompositions: [] as unknown[][],
  remotePluginIds: [] as string[][],
}));

const menuState = vi.hoisted(() => ({ claimed: [] as string[], cleared: 0 }));

/** What the HTTP session list answers. */
const listState = vi.hoisted(() => ({
  sessions: [] as Record<string, unknown>[],
  list: vi.fn<(signal?: AbortSignal, ids?: string[]) => Promise<{ sessions: Record<string, unknown>[] }>>(),
  workspaces: vi.fn<() => Promise<{ workspaces: Record<string, unknown>[] }>>(),
}));

vi.mock('../../../../core/po-web-dashboard/src/web/lib/pluginRegistry', () => ({
  dropPluginSessionData: pluginState.dropped,
  dispatchChannelFrame: (frame: Record<string, unknown>) => pluginState.dispatched.push(frame),
  sessionToolRenderer: () => undefined,
  sessionWebPluginsInstalled: () => false,
  subscribeWebPluginRegistry: () => () => undefined,
}));

vi.mock('../../src/web/lib/pluginRuntime', () => ({
  publishHostConnectivity: vi.fn(),
  beginHostInventoryRequest: vi.fn(),
  bindInventoryRefresh: () => () => undefined,
  focusSessionWebPlugins: (
    sessionId: string,
    composition: unknown,
    _workspaceId: unknown,
    workspace: unknown,
    sidebarOnly = false,
  ) => {
    pluginState.focusedSessions.push(sessionId);
    pluginState.focusedCompositions.push([composition, workspace, sidebarOnly]);
    return pluginState.focus(sessionId);
  },
  readRemoteWebCompositions: async (pluginIds: string[]) => {
    pluginState.remotePluginIds.push(pluginIds);
    return remoteCompositions;
  },
  evictUnheldSessionWebPlugins: () => [],
  removeSessionWebPluginRuntime: () => undefined,
}));
const remoteCompositions = vi.hoisted(() => ({
  workspace: { id: 'remote-workspace' },
  session: { id: 'remote-session' },
}));

vi.mock('../../src/web/app/protocolRuntime', () => ({
  startProtocolRuntime: (
    _location: unknown,
    presentation: NonNullable<typeof socketState.presentation>,
    _onTool: unknown,
    host?: { hostId: string; openLink: unknown },
  ) => {
    if (host === undefined) socketState.presentation = presentation;
    const runtime = { host, focused: [] as Array<string | null>, stopped: false };
    runtimeState.runtimes.push(runtime);
    return {
      client: {},
      focus: (sessionId: string | null) => runtime.focused.push(sessionId),
      stop: () => {
        runtime.stopped = true;
      },
    };
  },
}));

// ProtocolRuntime is stubbed above, so record its command boundary separately.
vi.mock('../../../../core/po-web-dashboard/src/web/lib/sessionProtocolCommands', () => ({
  hasSessionProtocol: () => socketState.protocolReady,
  sendSessionProtocolFrame: (sessionId: string, frame: Record<string, unknown>) => {
    socketState.sent.push({ type: 'session_command', sessionId, frame });
  },
}));

vi.mock('../../../../core/po-web-dashboard/src/web/lib/protocolHubSocket', () => ({
  createProtocolHubSocket: (_client: unknown, handlers: SocketHandlers, hostId?: string) => {
    if (hostId !== undefined) {
      const cloud = { hostId, watched: [] as Set<string>[], handlers, closed: false };
      socketState.cloud.push(cloud);
      return {
        watchSessions: (sessionIds: Iterable<string>) => cloud.watched.push(new Set(sessionIds)),
        close: () => {
          cloud.closed = true;
        },
      };
    }
    socketState.handlers = handlers;
    return {
      watchSessions: (sessionIds: Iterable<string>) => socketState.watched.push(new Set(sessionIds)),
      watchThread: () => () => undefined,
      send: () => undefined,
      invokePlugin: async () => undefined,
      readHome: async () => undefined,
      close: () => undefined,
    };
  },
  subscribeHubAccessOwnerChange: () => () => undefined,
}));

vi.mock('../../../../core/po-web-dashboard/src/web/lib/hubApi', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readDormantTranscriptItems: socketState.history,
  listWorkspaces: async () =>
    listState.workspaces.getMockImplementation() ? listState.workspaces() : { workspaces: [{ id: 'w1', root: '/w1' }] },
  listSessions: async (ids: string[], signal?: AbortSignal) =>
    listState.list.getMockImplementation() ? listState.list(signal, ids) : { sessions: listState.sessions },
}));

vi.mock('../../../../core/po-web-dashboard/src/web/lib/browserTelemetry', () => ({
  browserReadyDuration: () => 0,
  recordBrowserPerformance: (event: { name: string }) => telemetryState.recorded.push(event),
}));

vi.mock('../../../../core/po-web-dashboard/src/web/stores/menuStore', () => ({
  claimDialogMenu: (id: string) => menuState.claimed.push(id),
  clearPendingMenu: () => {
    menuState.cleared += 1;
  },
}));

vi.mock('../../src/pwa/workerClient', () => ({
  refreshVerifiedBundle: () => bundleState.refresh(),
}));

import { setHubRevisions } from '@agimon-ai/po-core/web';
import { onHubConnected, setDockOpen, uiStore } from '@agimon-ai/po-web-dashboard';
import { onCaptureStatus, pendingCaptureSessions, submitCapture } from '@agimon-ai/po-web-dashboard';
import {
  applySessionInteractions,
  applySessionUpsert,
  applyWorkspacesSnapshot,
  applySessionsSnapshot,
  resetSessions,
  resetWorkspaces,
  workspacesStore,
  sessionIsRunning,
  sessionsStore,
  setActiveSession,
} from '@agimon-ai/po-web-dashboard';
import {
  bindHistoryReader,
  observeTranscriptViewport,
  dropSessionStore,
  historyEdge,
  requestOlderHistory,
  requestLatestHistory,
  sessionStoreFor,
} from '@agimon-ai/po-web-dashboard';
import { browserTransport } from '@agimon-ai/po-web-security/browser';

import { CLOUD_HOST_ID } from '../../src/types/cloud';
import { startSessionRuntime } from '../../src/web/app/sessionRuntime';

afterEach(() => {
  bundleState.refresh.mockReset();
  setHubRevisions('bundle-test', {});
  socketState.protocolReady = true;
  socketState.handlers = undefined;
  socketState.presentation = undefined;
  vi.useRealTimers();
  socketState.sent = [];
  socketState.watched = [];
  pluginState.dispatched = [];
  pluginState.focus = (_sessionId: string) => Promise.resolve();
  pluginState.focusedSessions = [];
  menuState.claimed = [];
  menuState.cleared = 0;
  resetSessions();
  resetWorkspaces();
  listState.sessions = [];
  listState.list.mockReset();
  listState.workspaces.mockReset();
  runtimeState.runtimes = [];
  telemetryState.recorded = [];
});

/** Lets the HTTP session list settle; microtasks only, so fake timers do not stall it. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

/** A fresh hub connection: the socket opens, HTTP lists the sessions, then Chord publishes their status. */
async function connect(sessions: Frame[]): Promise<void> {
  listState.sessions = sessions;
  socketState.handlers?.onOpen();
  await flush();
  socketState.handlers?.onSessions(sessions);
}

function lastWatched(): Set<string> | undefined {
  return socketState.watched.at(-1);
}

function voiceOwner(sessionId: string, activeSessionId: string | null): void {
  socketState.handlers?.onChannel({ type: 'voice_ownership', sessionId, payload: { activeSessionId } });
}

/** The command types the page asked one session's agent for. */
function sentCommandTypes(sessionId: string): string[] {
  return socketState.sent
    .filter((frame) => frame.type === 'session_command' && frame.sessionId === sessionId)
    .map((frame) => (frame.frame as { type?: string } | undefined)?.type ?? '')
    .filter((type) => type.length > 0);
}

const pair = [
  { id: 's1', name: 'Voice owner', createdAt: '1' },
  { id: 's2', name: 'Visible', createdAt: '2' },
];

describe('session runtime presentation', () => {
  it('loads only the authorized open stopped sidebar and drops stale presets on refresh and revival', async () => {
    const open = uiStore.state.dockOpen;
    setDockOpen(false);
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    let resolveLate!: (value: Response) => void;
    const late = new Promise<Response>((resolve) => {
      resolveLate = resolve;
    });
    const fetch = vi
      .spyOn(browserTransport, 'fetch')
      .mockReturnValueOnce(late)
      .mockResolvedValueOnce(Response.json({ webComposition: { id: 'second' } }))
      .mockImplementation(async () => Response.json({ webComposition: { id: 'first' } }));
    const stop = startSessionRuntime();
    const row = { ...pair[0], workspaceId: 'w1', dormant: true, preset: 'first' };
    try {
      await connect([row]);
      setActiveSession('s1');
      socketState.handlers?.onAccess({ s1: true });
      expect(fetch).not.toHaveBeenCalled();
      setDockOpen(true);
      expect(fetch.mock.calls[0]?.[0]).toBe('/api/workspaces/test-workspace/sessions/s1/sidebar');
      applySessionUpsert({ session: { ...row, preset: 'second' } });
      expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
      await flush();
      resolveLate(Response.json({ webComposition: { id: 'stale' } }));
      await flush();
      expect(pluginState.focusedCompositions.at(-1)).toEqual([{ id: 'second' }, undefined, true]);
      applySessionUpsert({ session: row });
      await flush();
      expect(pluginState.focusedCompositions.at(-1)?.[0]).toEqual({ id: 'first' });
      socketState.handlers?.onCompositions();
      expect(fetch).toHaveBeenCalledTimes(4);
      socketState.handlers?.onAccess({ s1: false });
      await flush();
      expect(fetch.mock.calls[3]?.[1]?.signal?.aborted).toBe(true);
      expect(pluginState.focusedCompositions.at(-1)?.[0]).toBeNull();
      expect(runtimeState.runtimes[0].focused).not.toContain('s1');
      expect(sentCommandTypes('s1')).toEqual([]);
      socketState.handlers?.onAccess({ s1: true });
      await flush();
      setActiveSession(null);
      expect(fetch.mock.calls[4]?.[1]?.signal?.aborted).toBe(true);
      setActiveSession('s1');
      setDockOpen(false);
      expect(fetch.mock.calls[5]?.[1]?.signal?.aborted).toBe(true);
      setDockOpen(true);
      applySessionUpsert({ session: { ...row, dormant: false, webComposition: { id: 'live' } } });
      await flush();
      expect(fetch.mock.calls[6]?.[1]?.signal?.aborted).toBe(true);
      expect(pluginState.focusedCompositions.at(-1)).toEqual([{ id: 'live' }, undefined, false]);
    } finally {
      stop();
      fetch.mockRestore();
      setDockOpen(open);
    }
  });

  it('restores an open stopped sidebar when its workspace becomes available after restart', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    const fetch = vi
      .spyOn(browserTransport, 'fetch')
      .mockResolvedValue(Response.json({ webComposition: { id: 'saved' } }));
    const stop = startSessionRuntime();
    const workspace = (available: boolean) =>
      applyWorkspacesSnapshot({ workspaces: [{ id: 'w1', root: '/w1', available }] });
    try {
      await connect([{ ...pair[0], workspaceId: 'w1', dormant: true, attach: 'detached' }]);
      workspace(false);
      setActiveSession('s1');
      socketState.handlers?.onAccess({ s1: true });
      expect(fetch).not.toHaveBeenCalled();
      workspace(true);
      await flush();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(pluginState.focusedCompositions.at(-1)).toEqual([{ id: 'saved' }, undefined, true]);
      socketState.handlers?.onClose();
      expect(pluginState.focusedCompositions.at(-1)?.[0]).toEqual({ id: 'saved' });
      workspace(false);
      expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
      expect(pluginState.focusedCompositions.at(-1)?.[0]).toBeNull();
      expect(runtimeState.runtimes[0].focused).not.toContain('s1');
      expect(sentCommandTypes('s1')).toEqual([]);
    } finally {
      stop();
      fetch.mockRestore();
    }
  });

  it('keeps unavailable sidebars empty and never resolves a paired session against the local host', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    const fetch = vi.spyOn(browserTransport, 'fetch').mockResolvedValue(new Response(null, { status: 404 }));
    const stop = startSessionRuntime();
    const row = { ...pair[0], workspaceId: 'w1', dormant: true };
    try {
      await connect([row]);
      setActiveSession(row.id);
      expect(fetch).not.toHaveBeenCalled();
      socketState.handlers?.onAccess({ s1: true });
      await flush();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(pluginState.focusedCompositions.at(-1)?.[0]).toBeNull();
      const host = '01234567-1234-4567-8123-123456789abc';
      const remote = host + '/s1';
      applySessionUpsert({ session: row }, host);
      applySessionInteractions({ [remote]: true }, host);
      setActiveSession(remote);
      await flush();
      expect(sessionsStore.state.byId[remote].canInteract).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(pluginState.focusedCompositions.at(-1)?.[0]).toBeNull();
    } finally {
      stop();
      fetch.mockRestore();
    }
  });

  it('evicts the newest edge only after paging past 24 MiB of projected history', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    const id = 'web-budget';
    const stop = startSessionRuntime();
    const hide = observeTranscriptViewport(id, {} as Element);
    for (const seq of [4, 3, 2, 1]) {
      const entry = {
        type: 'message',
        id: String(seq),
        timestamp: seq,
        message: { role: 'user', content: '', timestamp: seq },
      };
      entry.message.content = seq > 1 ? 'a'.repeat(8 * 1024 * 1024 - JSON.stringify(entry).length) : 'older';
      socketState.history.mockResolvedValueOnce({
        entries: [entry],
        context: [],
        generation: 1,
        revision: 4,
        startCursor: entry.id,
        endCursor: entry.id,
        olderCursor: seq > 1 ? entry.id : null,
        newerCursor: seq < 4 ? entry.id : null,
      });
    }
    const ids = () => sessionStoreFor(id).state.entries.map((entry) => entry.id);
    try {
      await connect([{ ...pair[0], id, dormant: true }]);
      setActiveSession(id);
      await flush();
      for (const expected of [
        ['3', '4'],
        ['2', '3', '4'],
        ['1', '2', '3'],
      ]) {
        expect(requestOlderHistory(id)).toBe(true);
        await flush();
        expect(ids()).toEqual(expected);
      }
      expect(historyEdge(id, 'newer').hasMore).toBe(true);
      expect(socketState.history).toHaveBeenCalledTimes(4);
    } finally {
      hide();
      stop();
      dropSessionStore(id);
      socketState.history.mockReset();
    }
  });

  it('releases each dormant reader across 100 visible navigations', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    const rows = Array.from({ length: 100 }, (_, i) => ({ ...pair[0], id: 'saved-' + i, dormant: true }));
    const stop = startSessionRuntime();
    socketState.history.mockResolvedValue({
      entries: [{ type: 'message', id: '1', timestamp: 1, message: { role: 'user', content: 'Saved', timestamp: 1 } }],
      context: [],
      generation: 1,
      revision: 1,
      startCursor: '1',
      endCursor: '1',
      olderCursor: null,
      newerCursor: '2',
    });
    try {
      await connect(rows);
      for (const { id } of rows) {
        setActiveSession(id);
        const hide = observeTranscriptViewport(id, {} as Element);
        await flush();
        hide();
        expect(historyEdge(id, 'newer').hasMore).toBe(true);
      }
      setActiveSession(null);
      expect(socketState.history).toHaveBeenCalledTimes(rows.length);
      for (const { id } of rows) {
        expect(requestLatestHistory(id)).toBe(false);
        expect(sessionStoreFor(id).state.entries).toHaveLength(rows.slice(-8).some((row) => row.id === id) ? 1 : 0);
      }
      expect(telemetryState.recorded.filter((event) => event.name === 'web.browser.transcript_page')).toHaveLength(
        rows.length,
      );
      expect(socketState.watched.every((ids) => ids.size === 0)).toBe(true);
      for (const [, , signal] of socketState.history.mock.calls) expect(signal.aborted).toBe(true);
    } finally {
      stop();
      for (const { id } of rows) dropSessionStore(id);
      socketState.history.mockReset();
    }
  });

  it('waits for a visible transcript and resumes detached history without a second latest read', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    const stop = startSessionRuntime();
    const rows = [{ ...pair[0], dormant: true }];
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
    socketState.history.mockResolvedValueOnce(page);
    let intersect: (visible: boolean) => void;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
          intersect = (visible) => callback([{ isIntersecting: visible }]);
        }
        observe() {}
        disconnect() {}
      },
    );
    let hide: (() => void) | undefined;
    try {
      await connect(rows);
      setActiveSession('s1');
      await flush();
      expect(socketState.history).not.toHaveBeenCalled();
      const hideOther = observeTranscriptViewport('s2', {} as Element);
      intersect!(true);
      hideOther();
      expect(socketState.history).not.toHaveBeenCalled();
      hide = observeTranscriptViewport('s1', {} as Element);
      intersect!(false);
      expect(socketState.history).not.toHaveBeenCalled();
      intersect!(true);
      intersect!(false);
      intersect!(true);
      await flush();
      expect(historyEdge('s1', 'newer').hasMore).toBe(true);
      const anchor = sessionStoreFor('s1').state.entries;
      expect(anchor[0]?.id).toBe('124');
      socketState.handlers?.onClose();
      expect(socketState.history.mock.calls[0]?.[2].aborted).toBe(true);
      expect(requestLatestHistory('s1')).toBe(false);
      await connect(rows);
      expect(sessionStoreFor('s1').state.entries).toBe(anchor);
      expect(socketState.history).toHaveBeenCalledOnce();
      socketState.history.mockResolvedValueOnce({ ...page, newerCursor: null });
      expect(requestLatestHistory('s1')).toBe(true);
      await flush();
      expect(historyEdge('s1', 'newer').hasMore).toBe(false);
      expect(socketState.history.mock.calls[1]?.[2].aborted).toBe(false);
    } finally {
      hide?.();
      vi.unstubAllGlobals();
      stop();
      dropSessionStore('s1');
      socketState.history.mockReset();
    }
  });

  it.each([{ rows: [] }, { rows: pair }])(
    'waits for HTTP before resolving a session route on reload (%#)',
    async ({ rows }) => {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
      listState.sessions = pair;
      const stop = startSessionRuntime();
      try {
        socketState.handlers?.onOpen();
        socketState.handlers?.onSessions(rows);
        expect(sessionsStore.state.hydrated).toBe(false);
        await flush();
        expect(sessionsStore.state.hydrated).toBe(true);
        expect(sessionsStore.state.byId.s1).toBeDefined();
      } finally {
        stop();
      }
    },
  );

  it('aborts a stalled list at ten seconds, releases listing, and ignores an old connection answer', async () => {
    vi.useFakeTimers();
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    let answer: ((value: { sessions: Record<string, unknown>[] }) => void) | undefined;
    let signal: AbortSignal | undefined;
    listState.list.mockImplementationOnce((passedSignal) => {
      signal = passedSignal;
      return new Promise((resolve) => {
        answer = resolve;
      });
    });
    const stop = startSessionRuntime();
    try {
      await flush();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(signal?.aborted).toBe(true);
      socketState.handlers?.onClose();
      listState.sessions = [{ id: 'fresh', name: 'Fresh', createdAt: '1' }];
      socketState.handlers?.onOpen();
      await flush();
      expect(sessionsStore.state.byId.fresh).toBeDefined();
      answer?.({ sessions: [{ id: 'old', name: 'Old', createdAt: '0' }] });
      await flush();
      expect(sessionsStore.state.byId.old).toBeUndefined();
      expect(sessionsStore.state.byId.fresh).toBeDefined();
    } finally {
      stop();
    }
  });

  it('does not query session facts before the independent protocol attachment is ready', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    socketState.protocolReady = false;
    const stop = startSessionRuntime();
    try {
      await connect([{ id: 's1', name: 'test', createdAt: '1' }]);
      setActiveSession('s1');
      socketState.presentation?.('s1', { type: 'agent_settled' }, false);
      expect(sentCommandTypes('s1')).toEqual([]);
      socketState.protocolReady = true;
      socketState.presentation?.('s1', { type: 'agent_settled' }, false);
      expect(sentCommandTypes('s1')).toEqual(['get_state', 'get_session_stats', 'get_commands']);
    } finally {
      stop();
      dropSessionStore('s1');
    }
  });

  it('routes focused-session channel frames through replay and reconnect', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    const sessionId = 'remote-focused';
    const stop = startSessionRuntime();
    const replay = { type: 'runner_runs', payload: { runs: [{ id: 'replayed' }] } };
    const live = { type: 'runner_runs', payload: { runs: [{ id: 'live' }] } };
    try {
      await connect([{ id: sessionId, name: 'Remote', createdAt: '1' }]);
      setActiveSession(sessionId);
      socketState.handlers?.onClose();
      await connect([{ id: sessionId, name: 'Remote', createdAt: '1' }]);
      socketState.presentation?.(sessionId, replay, true);
      socketState.presentation?.(sessionId, live, false);

      expect(pluginState.dispatched).toEqual([
        { ...replay, sessionId },
        { ...live, sessionId },
      ]);
    } finally {
      stop();
      dropSessionStore(sessionId);
    }
  });

  it('coalesces streamed text per session and keeps transcript frames out of a hub copy', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    const frames: Array<() => void> = [];
    const stop = startSessionRuntime();
    const update = (delta: string) => ({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta },
    });
    const unbind = bindHistoryReader(
      's1',
      () => false,
      () => true,
    );
    let commits = 0;
    const subscription = sessionStoreFor('s1').subscribe(() => {
      commits++;
    });
    try {
      await connect(pair);
      vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));
      vi.stubGlobal('requestAnimationFrame', (run: () => void) => frames.push(run));
      vi.stubGlobal('cancelAnimationFrame', () => undefined);
      commits = 0;
      for (let i = 0; i < 50; i++) {
        socketState.presentation?.('s1', update(`${i} `), false);
        socketState.presentation?.('s2', update('x'), false);
      }
      expect(commits).toBe(0);
      expect(frames).toHaveLength(2);
      for (const run of frames.splice(0)) run();
      expect(commits).toBe(1);
      const text = Array.from({ length: 50 }, (_, i) => `${i} `).join('');
      expect(sessionStoreFor('s1').state.entries).toMatchObject([{ kind: 'assistant', text }]);
      expect(sessionStoreFor('s2').state.entries).toMatchObject([{ kind: 'assistant', text: 'x'.repeat(50) }]);

      // The paged reader owns the transcript, so a hub copy of the same text is neither staged nor folded.
      socketState.presentation?.('s1', update('copy'), false, 'hub');
      expect(frames).toHaveLength(0);
      expect(sessionStoreFor('s1').state.entries).toMatchObject([{ kind: 'assistant', text }]);
    } finally {
      vi.unstubAllGlobals();
      subscription.unsubscribe();
      unbind();
      stop();
      dropSessionStore('s1');
      dropSessionStore('s2');
    }
  });
});

describe('routed session startup', () => {
  const row = (id: string, workspaceId: string) => ({ id, name: id, createdAt: '1', workspaceId });
  const own = row('s1', 'w1');
  const other = row('s2', 'w2');
  const stalled = () => new Promise<never>(() => undefined);
  const bound = () => ({
    row: sessionsStore.state.byId.s1?.summary.name,
    hydrated: sessionsStore.state.hydrated,
    plugins: pluginState.focusedSessions.at(-1),
    transcript: runtimeState.runtimes[0]!.focused.at(-1),
  });
  const opened = { row: 's1', hydrated: false, plugins: 's1', transcript: 's1' };

  it.each(['before', 'after'])(
    'opens it from its own workspace while another list is stalled, when routed %s the answer',
    async (order) => {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
      listState.workspaces.mockResolvedValue({
        workspaces: [{ id: 'w2' }, { id: 'w1' }].map((w) => ({ ...w, root: '/' })),
      });
      let finish!: () => void;
      listState.list.mockImplementation((_signal, ids) =>
        ids?.[0] === 'w1'
          ? Promise.resolve({ sessions: [own] })
          : new Promise((resolve) => {
              finish = () => resolve({ sessions: [other] });
            }),
      );
      const stop = startSessionRuntime();
      try {
        if (order === 'before') setActiveSession('s1');
        await flush();
        if (order === 'after') setActiveSession('s1');
        expect(bound()).toEqual(opened);
        expect(workspacesStore.state.byId.w1).toBeDefined();
        // Only the routed session opens early: the rail and redirects still wait for the whole list.
        expect(Object.keys(sessionsStore.state.byId)).toEqual(['s1']);
        finish();
        await flush();
        expect(sessionsStore.state.hydrated).toBe(true);
        expect(Object.keys(sessionsStore.state.byId).sort()).toEqual(['s1', 's2']);
        expect(pluginState.focusedSessions.filter((id) => id === 's1')).toHaveLength(1);
      } finally {
        stop();
      }
    },
  );

  it('opens it from the hub while HTTP is stalled, and closes it when the hub withdraws it', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    const answers: Array<(value: { sessions: Record<string, unknown>[] }) => void> = [];
    listState.list.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    const stop = startSessionRuntime();
    try {
      setActiveSession('s1');
      socketState.handlers?.onOpen();
      socketState.handlers?.onSessions([own, other]);
      expect(bound()).toEqual(opened);
      expect(sessionsStore.state.byId.s2).toBeUndefined();
      socketState.handlers?.onSessions([{ ...own, name: 'renamed' }, other]);
      expect(bound().row).toBe('renamed');

      await flush();
      socketState.handlers?.onSessions([other]);
      expect(bound()).toEqual({ row: undefined, hydrated: false, plugins: null, transcript: null });
      // The answer requested before the withdrawal still lists it and must not bring it back.
      answers.shift()!({ sessions: [own, other] });
      await flush();
      expect(sessionsStore.state.byId.s1).toBeUndefined();
      await vi.waitFor(() => expect(answers).toHaveLength(1));
      answers.shift()!({ sessions: [other] });
      await flush();
      expect(sessionsStore.state.hydrated).toBe(true);
      expect(Object.keys(sessionsStore.state.byId)).toEqual(['s2']);
    } finally {
      stop();
    }
  });

  it('keeps a session HTTP lists when the hub has never named it', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    listState.workspaces.mockResolvedValue({ workspaces: ['w1', 'w2'].map((id) => ({ id, root: '/' })) });
    listState.list.mockImplementation((_signal, ids) =>
      ids?.[0] === 'w1' ? Promise.resolve({ sessions: [own] }) : stalled(),
    );
    const stop = startSessionRuntime();
    try {
      setActiveSession('s1');
      await flush();
      socketState.handlers?.onSessions([other]);
      expect(bound()).toEqual(opened);
    } finally {
      stop();
    }
  });

  it('lists the sessions of known workspaces beside the workspace list', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    const stop = startSessionRuntime();
    try {
      await connect([own]);
      let answer!: (value: { workspaces: Record<string, unknown>[] }) => void;
      listState.workspaces.mockImplementation(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      );
      listState.list.mockImplementation(async (_signal, ids) => ({ sessions: ids?.[0] === 'w1' ? [own] : [other] }));
      socketState.handlers?.onWorkspaces([]);
      expect(listState.list.mock.calls.map(([, ids]) => ids)).toEqual([['w1']]);
      await flush();
      // The host no longer lists w1, so its early answer is not used.
      answer({ workspaces: [{ id: 'w2', root: '/' }] });
      await flush();
      expect(listState.list.mock.calls.map(([, ids]) => ids)).toEqual([['w1'], ['w2']]);
      expect(Object.keys(sessionsStore.state.byId)).toEqual(['s2']);
    } finally {
      stop();
    }
  });
  it('cancels speculative session requests when their workspace disappears', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    const stop = startSessionRuntime();
    try {
      await connect([own]);
      listState.workspaces.mockResolvedValue({ workspaces: [] });
      listState.list.mockImplementation(
        (signal) =>
          new Promise((resolve) => {
            signal?.addEventListener('abort', () => resolve({ sessions: [] }), { once: true });
          }),
      );
      socketState.handlers?.onWorkspaces([]);
      await flush();
      expect(listState.list.mock.calls[0]?.[0]?.aborted).toBe(true);
    } finally {
      stop();
    }
  });
});

describe('session runtime voice subscription lifetime', () => {
  it('keeps the voice owner held while another session is visible', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    const stop = startSessionRuntime();
    await connect(pair);
    setActiveSession('s1');
    voiceOwner('s1', 's1');

    setActiveSession('s2');

    expect(lastWatched()).toEqual(new Set(['s1', 's2']));
    stop();
  });

  it('releases the previous owner after voice stops', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    const stop = startSessionRuntime();
    await connect(pair);
    setActiveSession('s1');
    voiceOwner('s1', 's1');
    setActiveSession('s2');

    voiceOwner('s1', null);

    expect(lastWatched()).toEqual(new Set(['s2']));
    stop();
  });

  it('keeps background owner dialogs away from the visible session menu', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    const stop = startSessionRuntime();
    await connect(pair);
    setActiveSession('s1');
    voiceOwner('s1', 's1');
    setActiveSession('s2');

    socketState.handlers?.onNotice('s1', { type: 'extension_ui_request', method: 'select', id: 'background-menu' });
    socketState.presentation?.('s2', { type: 'extension_ui_request', method: 'select', id: 'visible-menu' }, false);
    socketState.presentation?.('s2', { type: 'agent_settled' }, false);

    expect(menuState.claimed).toEqual(['visible-menu']);
    expect(menuState.cleared).toBe(1);
    stop();
  });

  it('restores both visible and owner holds when the socket opens again', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    const stop = startSessionRuntime();
    await connect(pair);
    setActiveSession('s1');
    voiceOwner('s1', 's1');
    setActiveSession('s2');
    socketState.handlers?.onClose();
    socketState.watched = [];

    socketState.handlers?.onOpen();

    expect(lastWatched()).toEqual(new Set(['s1', 's2']));
    stop();
  });
});

describe('session runtime hub connection lifecycle', () => {
  it('defers hold changes while disconnected until the socket opens again', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    const stop = startSessionRuntime();
    try {
      await connect(pair);
      setActiveSession('s1');
      socketState.handlers?.onClose();
      socketState.watched = [];

      expect(() => setActiveSession('s2')).not.toThrow();
      expect(socketState.watched).toEqual([]);

      socketState.handlers?.onOpen();
      expect(lastWatched()).toEqual(new Set(['s2']));
    } finally {
      stop();
    }
  });

  it('times each socket wait and the first list read after the socket opened', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    let now = 100;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const answers: Array<() => void> = [];
    listState.list.mockImplementation(async () => {
      await new Promise<void>((resolve) => answers.push(resolve));
      return { sessions: pair };
    });
    const timings = () =>
      telemetryState.recorded
        .splice(0)
        .filter(({ name }) => name === 'web.browser.session_socket_ready' || name === 'web.browser.backlog');
    const stop = startSessionRuntime();
    try {
      await flush();
      now = 140;
      socketState.handlers?.onOpen();
      expect(timings()).toEqual([
        { name: 'web.browser.session_socket_ready', duration_ms: 40, attributes: { kind: 'initial' } },
      ]);
      // The list requested before the socket opened answers first and settles nothing.
      now = 160;
      answers.shift()!();
      await vi.waitFor(() => expect(answers).toHaveLength(1));
      expect(timings()).toEqual([]);
      now = 200;
      answers.shift()!();
      await flush();
      expect(timings()).toEqual([{ name: 'web.browser.backlog', duration_ms: 60, count: 2 }]);

      now = 300;
      socketState.handlers?.onClose();
      now = 320;
      socketState.handlers?.onClose();
      now = 350;
      socketState.handlers?.onOpen();
      await vi.waitFor(() => expect(answers).toHaveLength(1));
      now = 375;
      answers.shift()!();
      await flush();
      expect(timings()).toEqual([
        { name: 'web.browser.session_socket_ready', duration_ms: 50, attributes: { kind: 'reconnect' } },
        { name: 'web.browser.backlog', duration_ms: 25, count: 2 },
      ]);
    } finally {
      stop();
      clock.mockRestore();
    }
  });

  it('keeps the first socket wait whole when the hub closes before it ever opened', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    let now = 100;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const stop = startSessionRuntime();
    try {
      now = 120;
      socketState.handlers?.onClose();
      now = 190;
      await connect(pair);
      expect(telemetryState.recorded).toContainEqual({
        name: 'web.browser.session_socket_ready',
        duration_ms: 90,
        attributes: { kind: 'initial' },
      });
    } finally {
      stop();
      clock.mockRestore();
    }
  });

  it('distinguishes a composition refresh from a new connection', async () => {
    const changed = vi.fn();
    const unsubscribe = onHubConnected(changed);
    const stop = startSessionRuntime();
    try {
      await connect([]);
      socketState.handlers?.onCompositions();
      expect(changed.mock.calls).toEqual([['connection'], ['composition']]);
    } finally {
      unsubscribe();
      stop();
    }
  });

  it('notifies subscribers each time the socket opens', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    const opened = vi.fn();
    const unsubscribe = onHubConnected(opened);
    const stop = startSessionRuntime();

    await connect([]);
    await connect([]);
    unsubscribe();
    await connect([]);
    stop();

    expect(opened).toHaveBeenCalledTimes(2);
  });

  it('settles a reconnected row even when a missing sibling forces a stalled HTTP reconciliation', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    const stop = startSessionRuntime();
    const row = {
      id: 's1',
      name: 'release',
      createdAt: '1',
      attach: 'attached',
      phase: 'turn',
      backgroundWorkActive: true,
    };
    try {
      await connect([row, { ...row, id: 'gone' }]);
      const running = () => sessionIsRunning(sessionsStore.state.byId.s1!.summary);
      expect(running()).toBe(true);
      // The 50 MiB of delegation text belongs to the session detail reader, not to the hub row.
      const prompt = 'x'.repeat(100 * 1024);
      const history = Array.from({ length: 512 }, (_, index) => ({ runId: String(index), task: prompt }));
      const replay = () =>
        socketState.handlers!.onChannel({
          type: 'subagent_runs',
          sessionId: row.id,
          payload: {
            next: 256,
            runs: history
              .slice(0, 256)
              .map(({ runId, task }) => ({ runId, task: task.slice(0, 159) + '…', hasDetail: true })),
          },
        });
      replay();
      socketState.handlers!.onClose();
      listState.list.mockImplementation(() => new Promise(() => {}));
      socketState.handlers!.onOpen();
      replay();
      expect(pluginState.dispatched).toHaveLength(2);
      for (const frame of pluginState.dispatched)
        expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThan(1024 * 1024);
      const idle = { ...row, phase: 'idle' };
      socketState.handlers!.onSessions([idle]);
      expect(sessionsStore.state.byId.s1!.summary.phase).toBe('idle');
      expect(running()).toBe(true);
      socketState.handlers!.onSessions([{ ...idle, backgroundWorkActive: false }]);
      expect(running()).toBe(false);
      expect(sessionsStore.state.byId.gone).toBeDefined();
    } finally {
      stop();
    }
  });

  it('joins settings before hydration and rejects stale list metadata after revocation', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    const stop = startSessionRuntime();
    try {
      socketState.handlers!.onAssistantSettings({ s1: { botRevision: 7 } });
      await connect(pair);
      expect(sessionsStore.state.byId.s1?.summary.botRevision).toBe(7);
      socketState.handlers!.onAssistantSettings({});
      socketState.handlers!.onSessions(pair.map((session) => ({ ...session, botRevision: 6 })));
      expect(sessionsStore.state.byId.s1?.summary.botRevision).toBeUndefined();
    } finally {
      stop();
    }
  });

  it('accepts local hub additions without listing and reconciles changed rights and removals', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    const stop = startSessionRuntime();
    try {
      await connect(pair);
      const added = { id: 'new', workspaceId: 'w1', createdAt: '3', name: 'New' };
      listState.list.mockResolvedValue({ sessions: [...pair, added] });
      socketState.handlers?.onSessions([...pair, added]);
      expect(sessionsStore.state.byId.new?.canInteract).toBe(false);
      socketState.handlers?.onAccess({ new: true });
      await flush();
      expect(sessionsStore.state.byId.new?.canInteract).toBe(true);
      expect(listState.list).not.toHaveBeenCalled();
      socketState.handlers?.onAccess({ new: false });
      expect(sessionsStore.state.byId.new?.canInteract).toBe(false);
      await flush();
      expect(listState.list).toHaveBeenCalledTimes(1);
      listState.list.mockResolvedValue({ sessions: pair });
      socketState.handlers?.onSessions(pair);
      await flush();
      expect(sessionsStore.state.byId.new).toBeUndefined();
    } finally {
      stop();
    }
  });

  it('keeps concurrent POST and hub additions across an older list but not a fresh reconciliation', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    const stop = startSessionRuntime();
    try {
      await connect(pair);
      let finish: (() => void) | undefined;
      listState.list.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve({ sessions: pair });
          }),
      );
      socketState.handlers?.onWorkspaces([]);
      await flush();
      const hub = { id: 'hub', workspaceId: 'w1', createdAt: '3', name: 'Hub' };
      socketState.handlers?.onAccess({ hub: true });
      socketState.handlers?.onSessions([...pair, hub]);
      applySessionUpsert({ session: { ...hub, id: 'post' } });
      finish?.();
      await flush();
      expect(sessionsStore.state.byId.hub?.canInteract).toBe(true);
      expect(sessionsStore.state.byId.post).toBeDefined();
      socketState.handlers?.onSessions(pair);
      await flush();
      expect(sessionsStore.state.byId.hub).toBeUndefined();
      expect(sessionsStore.state.byId.post).toBeUndefined();
    } finally {
      stop();
    }
  });

  it('keeps live hub status over an older HTTP list when the two lists disagree', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    const stop = startSessionRuntime();
    try {
      await connect([{ id: 's1', name: 'test', createdAt: '1', attach: 'connecting' }]);
      // The hub also lists a session HTTP never returns, so every update sends the list back to HTTP.
      socketState.handlers?.onSessions([
        { id: 's1', name: 'test', createdAt: '1', attach: 'attached' },
        { id: 'orphan', name: 'gone', createdAt: '2', attach: 'connecting' },
      ]);
      await flush();
      expect(sessionsStore.state.byId.s1?.attach).toBe('attached');
      expect(sessionsStore.state.byId.orphan).toBeUndefined();
    } finally {
      stop();
      dropSessionStore('s1');
    }
  });
  it('handles a rejected session plugin focus without an unhandled rejection', async () => {
    const error = new Error('composition unavailable');
    pluginState.focus = (sessionId) => (sessionId === 's1' ? Promise.reject(error) : Promise.resolve());
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    const stop = startSessionRuntime();
    try {
      await connect([{ id: 's1', name: 'Focused', createdAt: '1' }]);
      setActiveSession('s1');
      await vi.waitFor(() => expect(report).toHaveBeenCalledWith(error));
    } finally {
      report.mockRestore();
      stop();
    }
  });

  it('re-reads the command list when a reload rebuilt the resource catalog', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    const stop = startSessionRuntime();
    await connect([{ id: 's1', name: 'Focused', createdAt: '1' }]);
    setActiveSession('s1');
    socketState.sent = [];

    // Pi reports a reload no other way, so this journalled entry is the only
    // notice that `$` is completing from the previous selection's skills.
    socketState.presentation?.(
      's1',
      {
        type: 'entry_appended',
        entry: { type: 'custom', customType: 'po-resource-catalog', data: { version: 1, revision: 7 } },
      },
      false,
    );
    stop();

    expect(sentCommandTypes('s1')).toContain('get_commands');
  });

  it('leaves the command list alone for an unrelated custom entry', async () => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
    const stop = startSessionRuntime();
    await connect([{ id: 's1', name: 'Focused', createdAt: '1' }]);
    setActiveSession('s1');
    socketState.sent = [];

    socketState.presentation?.(
      's1',
      {
        type: 'entry_appended',
        entry: { type: 'custom', customType: 'po-modes', data: { version: 1, revision: 1, modes: [] } },
      },
      false,
    );
    stop();

    expect(sentCommandTypes('s1')).not.toContain('get_commands');
  });

  it('delivers staged ownership to media without navigating on rebinding or rollback', async () => {
    const pushState = vi.fn();
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { location: {}, history: { pushState }, dispatchEvent: vi.fn() },
    });
    const stop = startSessionRuntime();
    await connect(pair);
    setActiveSession('s1');
    voiceOwner('s1', 's1');
    const stage = (phase: string, activeSessionId: string) => {
      const handoff = { id: 'move', phase, sourceSessionId: 's1', targetSessionId: 's2' };
      const payload = { activeSessionId, handoff };
      socketState.handlers?.onChannel({ type: 'voice_ownership', sessionId: 's1', payload });
      expect(pluginState.dispatched.at(-1)).toMatchObject({ payload });
    };
    stage('preparing', 's1');
    stage('rebinding', 's2');
    stage('failed', 's2');
    stage('failed', 's1');
    expect(pushState).not.toHaveBeenCalled();
    expect(sessionsStore.state.activeId).toBe('s1');
    expect(sessionsStore.state.transferringToId).toBeNull();
    stage('rebinding', 's2');
    expect(pushState).not.toHaveBeenCalled();
    voiceOwner('s1', 's2');
    await Promise.resolve();
    expect(pushState).toHaveBeenCalledExactlyOnceWith(null, '', '/session/s2');
    stop();
  });

  it('moves route focus before applying transferred voice ownership and shows the transition', async () => {
    const pushState = vi.fn();
    const dispatchEvent = vi.fn();
    let releaseTargetFocus: (() => void) | undefined;
    let targetFocusStarted = false;
    pluginState.focus = (sessionId) => {
      if (sessionId !== 'target' || targetFocusStarted) return Promise.resolve();
      targetFocusStarted = true;
      return new Promise<void>((resolve) => {
        releaseTargetFocus = resolve;
      });
    };
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { location: {}, history: { pushState }, dispatchEvent },
    });
    const stop = startSessionRuntime();
    const sessions = [
      { id: 'source', name: 'Source', createdAt: '1' },
      { id: 'target', name: 'Target', createdAt: '2' },
    ];
    await connect(sessions);
    setActiveSession('source');
    voiceOwner('source', 'source');
    voiceOwner('source', 'target');

    expect(pushState).toHaveBeenCalledWith(null, '', '/session/target');
    expect(dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'popstate' }));
    expect(sessionsStore.state.activeId).toBe('target');
    expect(sessionsStore.state.transferringToId).toBe('target');
    expect(pluginState.focusedSessions).toContain('target');
    expect(pluginState.dispatched.at(-1)).toMatchObject({ payload: { activeSessionId: 'source' } });

    socketState.handlers?.onSessions(sessions);
    await Promise.resolve();
    expect(pluginState.dispatched.at(-1)).toMatchObject({ payload: { activeSessionId: 'source' } });
    releaseTargetFocus?.();
    await Promise.resolve();
    expect(pluginState.dispatched.at(-1)).toMatchObject({ payload: { activeSessionId: 'target' } });
    expect(sessionsStore.state.transferringToId).toBeNull();
    stop();

    // Desktop draws the focused conversation inside its session window. Each template wraps its copy in the
    // shared TransferNotice, which owns the transition's test id.
    for (const [template, file] of [
      ['advanced', 'AdvancedConversation'],
      ['elegant', 'ElegantConversation'],
      ['desktop', 'DesktopSessionWindow'],
    ]) {
      const source = await readFile(
        new URL(
          `./src/extensions/(frontend)/template/_components/${file}.tsx`,
          import.meta.resolve(`@agimon-ai/po-template-${template}/package.json`),
        ),
        'utf8',
      );
      expect(source).toContain('<TransferNotice>');
      expect(source).toContain('Transferring voice to {name}...');
    }
    const notice = await readFile(
      new URL(
        './src/web/features/session/TransferNotice.tsx',
        import.meta.resolve('@agimon-ai/po-web-dashboard/package.json'),
      ),
      'utf8',
    );
    expect(notice).toContain('data-testid="voice-transfer-transition"');
  });
});

describe('pending capture lifetime', () => {
  // ponytail: only the focused session's binding carries presentation frames, so a capture whose
  // session loses focus before it settles can no longer see its outcome. Holding a binding per
  // pending capture is the upgrade if that case matters.
  it.each(['completed', 'rejected', 'timeout', 'removed', 'close'] as const)(
    'holds a focused capture until %s, without claiming replay as execution',
    async (outcome) => {
      vi.useFakeTimers();
      Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
      const stop = startSessionRuntime();
      const events: string[] = [];
      const stopStatus = onCaptureStatus(({ status }) => events.push(status));
      const owner = 'capture-owner';
      try {
        await connect([
          { id: owner, name: 'Capture', createdAt: '1', attach: 'attached' },
          { id: 'visible', name: 'Visible', createdAt: '2', attach: 'attached' },
        ]);
        setActiveSession(owner);
        const bytes = new Uint8Array(33);
        bytes.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
        new DataView(bytes.buffer).setUint32(16, 1);
        new DataView(bytes.buffer).setUint32(20, 1);
        const delivery = submitCapture(owner, {
          data: Buffer.from(bytes).toString('base64'),
          mimeType: 'image/png',
          context: { id: 'capture1', kind: 'capture', source: 'test', label: 'Capture', content: 'Fix this' },
        });
        const result = delivery.then(
          () => 'accepted',
          (error: unknown) => String(error),
        );
        const sent = socketState.sent.find((frame) => frame.type === 'session_command');
        const command = sent?.frame as { id: string; message: string };
        expect(command).toMatchObject({ id: expect.stringContaining('capture-') });
        expect(pendingCaptureSessions.state.has(owner)).toBe(true);
        expect(lastWatched()?.has(owner)).toBe(true);
        const consume = { type: 'message_start', message: { role: 'user', content: command.message } };
        const present = (frame: Frame, replay = false) => socketState.presentation?.(owner, frame, replay);
        // A transcript reload replays history; it is not evidence this capture ran.
        present(consume, true);
        present({ type: 'agent_settled' }, true);
        expect(events).toEqual([]);
        if (outcome === 'completed') {
          present({ type: 'response', id: command.id, success: true });
          expect(await result).toBe('accepted');
          present(consume);
          present({ type: 'agent_settled' });
          expect(events).toEqual(['queued', 'working', 'completed']);
        } else if (outcome === 'rejected') {
          present({ type: 'response', id: command.id, success: false, error: 'refused' });
          expect(await result).toContain('refused');
        } else if (outcome === 'timeout') {
          await vi.advanceTimersByTimeAsync(30_000);
          expect(await result).toContain('not confirmed');
        } else {
          if (outcome === 'removed') {
            const visible = [{ id: 'visible', name: 'Visible', createdAt: '2', attach: 'attached' }];
            listState.sessions = visible;
            socketState.handlers?.onSessions(visible);
          } else socketState.handlers?.onClose();
          expect(await result).toContain('lost its connection');
        }
        expect(pendingCaptureSessions.state.size).toBe(0);
      } finally {
        stopStatus();
        stop();
        dropSessionStore(owner);
        dropSessionStore('visible');
      }
    },
  );
});

describe('bundle refresh watcher', () => {
  it('refreshes on pushed bundle revisions, visibility and reconnect, never on a timer, and stops on disposal', async () => {
    vi.useFakeTimers();
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
    const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const worker = new EventTarget();
    const documentTarget = new EventTarget();
    const reload = vi.fn();
    let visibilityState: DocumentVisibilityState = 'visible';
    Object.defineProperty(documentTarget, 'visibilityState', {
      configurable: true,
      get: () => visibilityState,
    });
    const windowTarget = Object.assign(new EventTarget(), {
      location: { reload, replace: vi.fn() },
      sessionStorage: { getItem: () => null, removeItem: vi.fn(), setItem: vi.fn() },
      setInterval,
      clearInterval,
    });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: windowTarget });
    Object.defineProperty(globalThis, 'document', { configurable: true, value: documentTarget });
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { serviceWorker: worker } });

    let resolveFirst: ((value: { ok: true }) => void) | undefined;
    bundleState.refresh
      .mockImplementationOnce(
        () =>
          new Promise<{ ok: true }>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValue({ ok: true });
    const stop = startSessionRuntime();
    try {
      expect(bundleState.refresh).toHaveBeenCalledTimes(1);

      visibilityState = 'hidden';
      documentTarget.dispatchEvent(new Event('visibilitychange'));
      windowTarget.dispatchEvent(new Event('online'));
      vi.advanceTimersByTime(60_000);
      expect(bundleState.refresh).toHaveBeenCalledTimes(1);

      visibilityState = 'visible';
      documentTarget.dispatchEvent(new Event('visibilitychange'));
      expect(bundleState.refresh).toHaveBeenCalledTimes(1);

      resolveFirst?.({ ok: true });
      await Promise.resolve();
      await Promise.resolve();
      windowTarget.dispatchEvent(new Event('online'));
      expect(bundleState.refresh).toHaveBeenCalledTimes(2);
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(bundleState.refresh).toHaveBeenCalledTimes(2);
      setHubRevisions('bundle-test', { 'host:web-bundle': 1 });
      expect(bundleState.refresh).toHaveBeenCalledTimes(3);
      await flush();
      setHubRevisions('bundle-test', { 'host:web-bundle': 1, 'host:unrelated': 1 });
      expect(bundleState.refresh).toHaveBeenCalledTimes(3);
      socketState.handlers?.onOpen();
      expect(bundleState.refresh).toHaveBeenCalledTimes(4);
      await flush();

      worker.dispatchEvent(new MessageEvent('message', { data: { type: 'po:bundle-updated', revision: 2 } }));
      expect(reload).toHaveBeenCalledTimes(1);
      stop();
      windowTarget.dispatchEvent(new Event('online'));
      setHubRevisions('bundle-test', { 'host:web-bundle': 2 });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(bundleState.refresh).toHaveBeenCalledTimes(4);
    } finally {
      stop();
      if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
      else Reflect.deleteProperty(globalThis, 'window');
      if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
      else Reflect.deleteProperty(globalThis, 'document');
      if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator);
      else Reflect.deleteProperty(globalThis, 'navigator');
    }
  });
});

describe('session runtime Po Cloud focus', () => {
  const cloudId = `${CLOUD_HOST_ID}/c1`;
  const cloudSessions = (ids: string[]) =>
    applySessionsSnapshot(
      { sessions: ids.map((id, index) => ({ id, name: `Cloud ${id}`, createdAt: String(index), workspaceId: 'cw' })) },
      CLOUD_HOST_ID,
    );

  it('routes a cloud session to its own host runtime and back to the local runtime on refocus', async () => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { location: { protocol: 'http:', host: '127.0.0.1:7000' } },
    });
    const cloudList = vi.fn(async () =>
      Response.json({ session: { plugins: ['approval.7b808f53', 'workflows.c322c1ad'] } }),
    );
    vi.stubGlobal('fetch', cloudList);
    const stop = startSessionRuntime();
    try {
      await connect(pair);
      cloudSessions(['c1', 'c2']);
      const [local] = runtimeState.runtimes;

      setActiveSession(cloudId);
      expect(runtimeState.runtimes).toHaveLength(2);
      const first = runtimeState.runtimes[1]!;
      expect(first.host?.hostId).toBe(CLOUD_HOST_ID);
      expect(typeof first.host?.openLink).toBe('function');
      expect(first.focused).toEqual([cloudId]);
      expect(local!.focused.at(-1)).toBeNull();
      // The local hub never hears of a cloud session.
      expect(lastWatched()).toEqual(new Set());
      expect(pluginState.focusedSessions.at(-1)).toBe(cloudId);
      // Until the cloud's plugin list is read, the session mounts nothing; then it gets the hub's own copies.
      expect(pluginState.focusedCompositions.at(-1)).toEqual([null, undefined, false]);
      await vi.waitFor(() =>
        expect(pluginState.focusedCompositions.at(-1)).toEqual([
          remoteCompositions.session,
          remoteCompositions.workspace,
          false,
        ]),
      );
      expect(cloudList).toHaveBeenCalledWith('/hosts/cloud/plugins/compositions.json', expect.anything());
      expect(pluginState.remotePluginIds.at(-1)).toEqual(['approval', 'workflows']);
      // Its extension channels, such as the Agents tab's runs, come over its own connection instead.
      const channels = socketState.cloud.at(-1)!;
      expect(channels.hostId).toBe(CLOUD_HOST_ID);
      expect(channels.watched).toEqual([new Set([cloudId])]);
      const runs = { type: 'subagent_runs', sessionId: cloudId, payload: { runs: [] } };
      channels.handlers.onChannel(runs);
      expect(pluginState.dispatched.at(-1)).toBe(runs);

      // Another cloud session gets a fresh runtime; the previous one is disposed.
      setActiveSession(`${CLOUD_HOST_ID}/c2`);
      expect(first.stopped).toBe(true);
      expect(channels.closed).toBe(true);
      expect(runtimeState.runtimes).toHaveLength(3);
      const second = runtimeState.runtimes[2]!;

      setActiveSession('s1');
      expect(second.stopped).toBe(true);
      expect(local!.focused.at(-1)).toBe('s1');
      expect(lastWatched()).toEqual(new Set(['s1']));
      expect(runtimeState.runtimes).toHaveLength(3);
    } finally {
      stop();
      vi.unstubAllGlobals();
    }
  });

  it('keeps cloud sessions when the local list refreshes, and stops the cloud runtime with the page', async () => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { location: { protocol: 'http:', host: '127.0.0.1:7000' } },
    });
    vi.stubGlobal('fetch', async () => Response.json({ session: { plugins: [] } }));
    const stop = startSessionRuntime();
    await connect(pair);
    cloudSessions(['c1']);
    setActiveSession(cloudId);
    socketState.handlers?.onSessions(pair);
    await connect(pair);
    expect(sessionsStore.state.byId[cloudId]).toBeDefined();
    expect(runtimeState.runtimes).toHaveLength(2);
    stop();
    expect(runtimeState.runtimes[1]!.stopped).toBe(true);
    vi.unstubAllGlobals();
  });

  it('clears stale hubSessions on close so reconnect does not overlay outdated status', async () => {
    const stop = startSessionRuntime();
    try {
      await connect([{ id: 's1', name: 'test', createdAt: '1', attach: 'connecting' }]);
      socketState.handlers?.onSessions([{ id: 's1', name: 'test', createdAt: '1', attach: 'attached' }]);
      await flush();
      expect(sessionsStore.state.byId.s1?.attach).toBe('attached');

      socketState.handlers?.onClose();
      listState.sessions = [{ id: 's1', name: 'test', createdAt: '1', attach: 'connecting' }];
      socketState.handlers?.onOpen();
      await flush();
      expect(sessionsStore.state.byId.s1?.attach).toBe('connecting');
    } finally {
      stop();
    }
  });
});
