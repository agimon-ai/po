import { NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import {
  applySessionsSnapshot,
  applyWorkspacesSnapshot,
  connectPairedHost,
  forgetPairedHost,
  pairedHosts,
  sessionsStore,
  workspacesStore,
} from '@agimon-ai/po-web-dashboard';
import { createHostHandshake } from '@agimon-ai/po-web-security/node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { startPairedHostRuntime } from '../../src/web/app/pairedHostRuntime';

interface Handlers {
  onOpen(): void;
  onClose(): void;
  onWorkspaces(workspaces: readonly unknown[]): void;
  onAssistantSettings(settings: Record<string, { botRevision: number }>): void;
  onSessions(sessions: readonly unknown[]): void;
  onNotice(sessionId: string, frame: Record<string, unknown>): void;
}
const state = vi.hoisted(() => ({
  protocols: [] as {
    hostId: string;
    focus: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    restore: (refresh: boolean) => Promise<boolean>;
  }[],
  sockets: [] as {
    hostId: string;
    handlers: Handlers;
    close: ReturnType<typeof vi.fn>;
    watchSessions: ReturnType<typeof vi.fn>;
  }[],
  unbindHttp: [] as ReturnType<typeof vi.fn>[],
  entries: [] as { hostKey: string; origin: string; label: string }[],
}));
vi.mock('@agimon-ai/po-web-dashboard', async (original) => {
  const actual = await original<typeof import('@agimon-ai/po-web-dashboard')>();
  return {
    ...actual,
    createProtocolLink: vi.fn(() => vi.fn()),
    createCloudHub: (options: { hostId: string }) => ({
      list: async () => ({
        workspaces: [{ id: `${options.hostId}/workspace`, name: 'Remote workspace', root: '/remote' }],
        sessions: [
          {
            id: `${options.hostId}/session`,
            name: 'Remote session',
            workspaceId: `${options.hostId}/workspace`,
            phase: 'idle',
            createdAt: '2026-11-15T00:00:00.000Z',
          },
        ],
      }),
    }),
    createProtocolHubSocket: (_client: unknown, handlers: Handlers, hostId: string) => {
      const socket = {
        hostId,
        handlers,
        close: vi.fn(),
        watchSessions: vi.fn(),
        send: vi.fn(),
        invokePlugin: vi.fn(),
        watchThread: vi.fn(),
        readHome: vi.fn(),
      };
      state.sockets.push(socket);
      return socket;
    },
    bindHostTransport: vi.fn(() => vi.fn()),
  };
});
vi.mock('@agimon-ai/po-web-security/browser', async (original) => {
  const actual = await original<typeof import('@agimon-ai/po-web-security/browser')>();
  return {
    ...actual,
    bindBrowserTransport: vi.fn(() => {
      const stop = vi.fn();
      state.unbindHttp.push(stop);
      return stop;
    }),
  };
});
vi.mock('../../src/web/lib/clientIdentity', () => ({ currentClientMetadata: vi.fn() }));
vi.mock('../../src/web/lib/pluginRuntime', () => ({
  readRemoteWebCompositions: vi.fn(async () => ({ workspace: {}, session: {} })),
}));
vi.mock('../../src/web/app/protocolRuntime', () => ({
  startProtocolRuntime: (
    _location: unknown,
    _frame: unknown,
    _tool: unknown,
    host: { hostId: string; restore: (refresh: boolean) => Promise<boolean> },
  ) => {
    const runtime = { hostId: host.hostId, restore: host.restore, focus: vi.fn(), stop: vi.fn(), client: {} };
    state.protocols.push(runtime);
    return runtime;
  },
}));
const first = { hostKey: 'studio', origin: 'https://studio.example', label: 'Studio' };
const second = { hostKey: 'travel', origin: 'https://travel.example', label: 'Travel' };
const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
let stop: (() => void) | undefined;
async function setup(onNotice = vi.fn(), onDisconnect = vi.fn(), onConnectivity = vi.fn()) {
  vi.stubGlobal('window', {
    location: { protocol: 'http:', host: '127.0.0.1:7534' },
    sessionStorage: { getItem: () => null, removeItem: vi.fn() },
  });
  state.entries = [first, second];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string) =>
      path === '/api/hosts' ? Response.json({ hosts: state.entries }) : Response.json({ ok: true }),
    ),
  );
  for (const [index, host] of [first, second].entries()) {
    await connectPairedHost(host, {
      hostId: ids[index]!,
      channelKey: createHostHandshake(NodeWebSecurityCryptoLive).publicKey,
      signingKey: createHostHandshake(NodeWebSecurityCryptoLive).publicKey,
      fingerprint: 'a'.repeat(64),
      revision: 1,
    });
  }
  applyWorkspacesSnapshot({ workspaces: [{ id: 'local-workspace', name: 'Laptop', root: '/local' }] });
  applySessionsSnapshot({
    sessions: [{ id: 'local-session', workspaceId: 'local-workspace', name: 'Laptop session', phase: 'idle' }],
  });
  const runtime = startPairedHostRuntime({
    onFrame: vi.fn(),
    onToolFrame: vi.fn(),
    onNotice,
    onDisconnect,
    onConnectivity,
    onChanged: vi.fn(),
  });
  stop = runtime.stop;
  return runtime;
}
afterEach(() => {
  stop?.();
  stop = undefined;
  for (const entry of pairedHosts()) forgetPairedHost(entry.host);
  state.protocols = [];
  state.sockets = [];
  state.unbindHttp = [];
  state.entries = [];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('named-host session composition', () => {
  it('opens each host session over its own runtime while preserving local and other host connections', async () => {
    const runtime = await setup();
    for (const [index, socket] of state.sockets.entries()) {
      socket.handlers.onOpen();
      socket.handlers.onWorkspaces([{ id: `${ids[index]}/workspace`, name: 'Repo', root: '/repo' }]);
      socket.handlers.onSessions([
        {
          id: `${ids[index]}/session`,
          name: 'Work',
          cwd: '/repo',
          workspaceId: `${ids[index]}/workspace`,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ]);
    }
    await vi.waitFor(() => expect(sessionsStore.state.byId[`${ids[0]}/session`]).toBeDefined());
    expect(sessionsStore.state.byId['local-session']).toBeDefined();
    expect(workspacesStore.state.byId[`${ids[1]}/workspace`]).toBeDefined();
    runtime.focus(`${ids[0]}/session`);
    expect(state.protocols[0]?.focus).toHaveBeenLastCalledWith(`${ids[0]}/session`);
    expect(state.protocols[1]?.focus).toHaveBeenLastCalledWith(null);
    runtime.focus(`${ids[1]}/session`);
    expect(state.protocols[1]?.focus).toHaveBeenLastCalledWith(`${ids[1]}/session`);
    expect(state.protocols.every((protocol) => protocol.stop.mock.calls.length === 0)).toBe(true);
    expect(sessionsStore.state.byId['local-session']).toBeDefined();
  });
  it('forwards exact idle invalidation and disconnect ownership for the selected paired host', async () => {
    const onNotice = vi.fn();
    const onDisconnect = vi.fn();
    await setup(onNotice, onDisconnect);
    const socket = state.sockets.find((item) => item.hostId === ids[0])!;
    const frame = { type: 'idle_notice_invalidated', ref: { kind: 'idle-feedback', id: 'epoch' } };
    socket.handlers.onNotice(`${ids[0]}/session`, frame);
    expect(onNotice).toHaveBeenCalledExactlyOnceWith(`${ids[0]}/session`, frame);
    socket.handlers.onClose();
    expect(onDisconnect).toHaveBeenCalledExactlyOnceWith(ids[0]);
    expect(state.sockets[1]?.close).not.toHaveBeenCalled();
  });

  it('removes only the selected host and keeps the laptop and another host alive', async () => {
    await setup();
    for (const [index, socket] of state.sockets.entries()) {
      socket.handlers.onOpen();
      socket.handlers.onWorkspaces([{ id: `${ids[index]}/workspace`, name: 'Repo', root: '/repo' }]);
      socket.handlers.onSessions([
        {
          id: `${ids[index]}/session`,
          name: 'Work',
          cwd: '/repo',
          workspaceId: `${ids[index]}/workspace`,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ]);
    }
    await vi.waitFor(() => expect(sessionsStore.state.byId[`${ids[1]}/session`]).toBeDefined());
    const left = ids[0] + '/session';
    const right = ids[1] + '/session';
    state.sockets[0]!.handlers.onAssistantSettings({ [left]: { botRevision: 1 } });
    state.sockets[1]!.handlers.onAssistantSettings({ [right]: { botRevision: 2 }, [left]: { botRevision: 3 } });
    expect(sessionsStore.state.byId[left]?.summary.botRevision).toBe(1);
    state.sockets[0]!.handlers.onAssistantSettings({});
    expect(sessionsStore.state.byId[left]?.summary.botRevision).toBeUndefined();
    expect(sessionsStore.state.byId[right]?.summary.botRevision).toBe(2);
    forgetPairedHost(first);
    expect(state.protocols[0]?.stop).toHaveBeenCalledOnce();
    expect(state.protocols[1]?.stop).not.toHaveBeenCalled();
    expect(sessionsStore.state.byId[`${ids[0]}/session`]).toBeUndefined();
    expect(sessionsStore.state.byId[`${ids[1]}/session`]).toBeDefined();
    expect(sessionsStore.state.byId['local-session']).toBeDefined();
  });
  it('keeps the established host channels on first connect', async () => {
    await setup();
    const request = vi.mocked(fetch);
    request.mockClear();
    await state.protocols[1]!.restore(false);
    expect(
      request.mock.calls.filter(([path]) =>
        (path instanceof Request ? path.url : String(path)).includes('/api/remote/channel'),
      ),
    ).toEqual([]);
    expect(state.protocols[0]?.stop).not.toHaveBeenCalled();
  });

  it('restores a selected host on reconnect without borrowing another host transport', async () => {
    await setup();
    const request = vi.mocked(fetch);
    request.mockClear();
    await state.protocols[1]!.restore(true);
    expect(request.mock.calls.slice(0, 3).map(([path]) => path)).toEqual(
      Array(3).fill('/hosts/travel/api/remote/channel'),
    );
    expect(state.protocols[0]?.stop).not.toHaveBeenCalled();
  });
});

it('publishes live connectivity for admitted hosts before they have any sessions', async () => {
  const connectivity = vi.fn();
  await setup(vi.fn(), vi.fn(), connectivity);
  const socket = state.sockets[0]!;
  socket.handlers.onSessions([]);
  socket.handlers.onOpen();
  expect(connectivity).toHaveBeenLastCalledWith(socket.hostId, 'connected');
  socket.handlers.onClose();
  expect(connectivity).toHaveBeenLastCalledWith(socket.hostId, 'reconnecting');
  forgetPairedHost(first);
  expect(connectivity).toHaveBeenLastCalledWith(socket.hostId, 'offline');
  socket.handlers.onOpen();
  expect(connectivity).toHaveBeenLastCalledWith(socket.hostId, 'offline');
});

it('aborts directory and inventory fetches when the owning runtime stops', async () => {
  const runtime = await setup();
  const inventories = vi.mocked(fetch).mock.calls.filter(([path]) => path === '/api/hosts');
  expect(inventories).toHaveLength(3);
  runtime.stop();
  expect(inventories.every(([, init]) => init?.signal?.aborted)).toBe(true);
});

it('polls a paired directory only while its socket is disconnected', async () => {
  vi.useFakeTimers();
  try {
    const runtime = await setup();
    const baseline = vi.getTimerCount();
    const socket = state.sockets[0]!;
    socket.handlers.onOpen();
    expect(vi.getTimerCount()).toBe(baseline - 1);
    socket.handlers.onClose();
    socket.handlers.onClose();
    expect(vi.getTimerCount()).toBe(baseline);
    runtime.stop();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
