import type { ModelContext, ModelContextTool, WebPluginRuntime } from '@agimon-ai/po-core/web';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  applyAuthorHubMessage,
  authorBridgeView,
  authorCanvasRejection,
  dropAuthorViewportSession,
  focusAuthorViewport,
  openAuthorCanvas,
  startAuthorBrowserBridge,
  updateAuthorCanvasProfiles,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorBrowserBridge';
import type { AuthorBrowserMessage, AuthorHubMessage } from '../../src/types/webAuthor';

const releases: Array<() => void> = [];

afterEach(() => {
  while (releases.length > 0) releases.pop()?.();
  vi.useRealTimers();
});

function fixture(sessionId = 'session') {
  const tools = new Map<string, ModelContextTool>();
  const sent: AuthorBrowserMessage[] = [];
  const sentSessionIds: string[] = [];
  let connected: Parameters<WebPluginRuntime['onHubConnected']>[0] | undefined;
  const modelContext: ModelContext = {
    registerTool(tool, options) {
      tools.set(tool.name, tool);
      options.signal.addEventListener('abort', () => {
        if (tools.get(tool.name) === tool) tools.delete(tool.name);
      });
    },
    async getTools() {
      return [...tools.values()];
    },
    async executeTool(name, input, options) {
      const tool = tools.get(name);
      if (tool === undefined) throw new Error('missing tool');
      return tool.execute(input, options);
    },
    addEventListener() {},
    removeEventListener() {},
  };
  const runtime: WebPluginRuntime = {
    mount: { scope: 'session', workspaceId: 'work-1', sessionId },
    sendSessionFrame() {},
    sendHubFrame() {},
    async invokeServerMethod(call) {
      const input = call.input as { sessionId: string; message: AuthorBrowserMessage };
      sent.push(input.message);
      sentSessionIds.push(input.sessionId);
      return {};
    },
    onHubConnected(listener) {
      connected = listener;
      return () => {
        connected = undefined;
      };
    },
    acquireModelContext: async () => ({ kind: 'simulator', modelContext }),
  };
  return {
    connected: (reason?: 'connection' | 'composition') => connected?.(reason),
    runtime,
    sent,
    sentSessionIds,
    tools,
  };
}

const accepted = (generation: number, catalogToken?: string, alias = 'default'): AuthorHubMessage => ({
  kind: 'accepted',
  alias,
  generation,
  ownerToken: 'owner',
  leaseMs: 2_000,
  ...(catalogToken === undefined ? {} : { catalogToken }),
});

describe('Author browser bridge', () => {
  const focusProfiles = [
    {
      id: 'profile',
      tools: ['author_read', 'author_write', 'author_list', 'author_describe_grid', 'author_resolve_grid_cell'].map(
        (name) => ({
          name,
          description: name,
          inputSchema: {},
          execute: async () => 'ok',
        }),
      ),
    },
  ];

  it('remembers why another device holds a canvas and asks again until it is accepted', async () => {
    const h = fixture();
    releases.push(startAuthorBrowserBridge(h.runtime));
    await openAuthorCanvas('session', 'default', focusProfiles);
    vi.useFakeTimers();
    const generation = h.sent.at(-1)!.generation;
    const before = h.sent.length;
    applyAuthorHubMessage('session', {
      kind: 'rejected',
      alias: 'default',
      reason: 'Another Author viewport owns the lease.',
    });
    expect(authorCanvasRejection('session', 'default')).toBe('Another Author viewport owns the lease.');
    expect(h.sent.length).toBe(before);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent.length).toBeGreaterThan(before);
    applyAuthorHubMessage('session', accepted(h.sent.at(-1)!.generation ?? generation));
    expect(authorCanvasRejection('session', 'default')).toBeUndefined();
    dropAuthorViewportSession('session');
    expect(authorCanvasRejection('session', 'default')).toBeUndefined();
  });
  it('sends the local session id when the host qualifies it', async () => {
    const qualified = '6e797a27-2c3e-44c3-9cf9-b2ee22cfc05c/session';
    const h = fixture(qualified);
    releases.push(startAuthorBrowserBridge(h.runtime));
    await openAuthorCanvas(qualified, 'default', focusProfiles);
    expect(h.sentSessionIds.at(-1)).toBe('session');
  });
  it('registers a canvas on open and releases it on close', async () => {
    const h = fixture();
    releases.push(startAuthorBrowserBridge(h.runtime));
    await openAuthorCanvas('session', 'default', [
      {
        id: 'profile',
        tools: [{ name: 'author_test', description: 'test', inputSchema: {}, execute: async () => 'ok' }],
      },
    ]);
    expect(h.sent.at(-1)).toMatchObject({ kind: 'register', alias: 'default' });
    expect(h.tools.size).toBe(1);
    const generation = h.sent.at(-1)!.generation;

    dropAuthorViewportSession('session', 'default');

    expect(h.sent.at(-1)).toEqual({ kind: 'release', alias: 'default', generation });
    expect(h.tools.size).toBe(0);
    expect(authorBridgeView('session')).toEqual({ activation: 'inactive', capabilityCount: 0 });
  });

  it('restores document profiles when mounted focus is released and fences superseded focus owners', async () => {
    const h = fixture();
    releases.push(startAuthorBrowserBridge(h.runtime));
    const originalRelease = await focusAuthorViewport('session', focusProfiles);
    expect(h.tools.size).toBe(5);
    originalRelease();
    await vi.waitFor(() => expect(h.tools.size).toBe(3));
    const nextRelease = await focusAuthorViewport('session', focusProfiles);
    originalRelease();
    expect(h.tools.size).toBe(5);
    nextRelease();
    await vi.waitFor(() => expect(h.tools.size).toBe(3));
  });

  it('gives an open canvas tools published after it opened, and keeps them once focus lets go', async () => {
    const h = fixture();
    releases.push(startAuthorBrowserBridge(h.runtime));
    const tool = (name: string) => ({ name, description: name, inputSchema: {}, execute: async () => 'ok' });
    const builtIn = { id: 'author.viewport.media', tools: [tool('author_read')] };
    await openAuthorCanvas('session', 'sheet', [builtIn]);
    expect(h.tools.size).toBe(1);

    const withPlugin = [builtIn, { id: 'author.canvas-type.spreadsheet', tools: [tool('spreadsheet_read')] }];
    await updateAuthorCanvasProfiles('session', 'sheet', withPlugin);
    expect(h.tools.size).toBe(2);
    expect(h.sent.at(-1)).toMatchObject({ kind: 'register', alias: 'sheet' });

    const release = await focusAuthorViewport('session', [builtIn], 'sheet');
    expect(h.tools.size).toBe(1);
    release();
    await vi.waitFor(() => expect(h.tools.size).toBe(2));
  });

  it('registers, confirms, renews, executes, and fences a viewport catalog', async () => {
    vi.useFakeTimers();
    const h = fixture();
    releases.push(startAuthorBrowserBridge(h.runtime));
    const execute = vi.fn(async (input: unknown) => ({ input }));
    releases.push(
      await focusAuthorViewport('session', [
        {
          id: 'profile',
          tools: [{ name: 'author_test', description: 'test', inputSchema: {}, execute }],
        },
      ]),
    );

    expect(h.sent.at(-1)).toMatchObject({ kind: 'register', alias: 'default' });
    const generation = h.sent.at(-1)!.generation;
    applyAuthorHubMessage('session', accepted(generation));
    expect(h.sent.at(-1)).toMatchObject({ kind: 'catalog', generation, ownerToken: 'owner' });
    applyAuthorHubMessage('session', accepted(generation, 'catalog'));
    expect(authorBridgeView('session')).toEqual({ activation: 'active', capabilityCount: 1 });

    applyAuthorHubMessage('session', {
      kind: 'request',
      alias: 'default',
      generation,
      ownerToken: 'wrong-owner',
      catalogToken: 'catalog',
      requestId: 'fenced',
      name: 'author_test',
      arguments: {},
    });
    expect(execute).not.toHaveBeenCalled();

    applyAuthorHubMessage('session', {
      kind: 'request',
      alias: 'default',
      generation,
      ownerToken: 'owner',
      catalogToken: 'catalog',
      requestId: 'request',
      name: 'author_test',
      arguments: { value: 1 },
    });
    await vi.waitFor(() => expect(h.sent.at(-1)).toMatchObject({ kind: 'result', requestId: 'request' }));
    expect(execute).toHaveBeenCalledWith({ value: 1 }, expect.any(AbortSignal));

    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.sent.at(-1)).toEqual({ kind: 'register', alias: 'default', generation });
    h.connected();
    expect(h.sent.at(-1)).toEqual({ kind: 'register', alias: 'default', generation });
  });

  it('uses the host channel owner on a session page, including snapshot replay and release', async () => {
    const h = fixture('local-session');
    const invoke = vi.spyOn(h.runtime, 'invokeServerMethod');
    applyAuthorHubMessage('local-session', {
      kind: 'canvases',
      bridgeScope: 'host',
      canvases: [{ alias: 'default', path: 'a.md', type: 'markdown' }],
    });
    releases.push(startAuthorBrowserBridge(h.runtime));
    await openAuthorCanvas('local-session', 'default', []);
    dropAuthorViewportSession('local-session');
    expect(invoke.mock.calls.map(([call]) => call.mount)).toEqual([{ scope: 'host' }, { scope: 'host' }]);
  });
  it.each(['session', 'workspace', 'host'] as const)(
    'registers through its %s owner after reconnect',
    async (scope) => {
      const h = fixture('remote/s1');
      const runtime = {
        ...h.runtime,
        mount:
          scope === 'session'
            ? h.runtime.mount
            : scope === 'workspace'
              ? { scope, workspaceId: 'remote/work-1' }
              : { scope },
      };
      const invoke = vi.spyOn(runtime, 'invokeServerMethod');
      releases.push(startAuthorBrowserBridge(runtime));
      await openAuthorCanvas('remote/s1', 'default', []);
      invoke.mockClear();
      h.connected();
      expect(invoke).not.toHaveBeenCalled();
      applyAuthorHubMessage('remote/s1', {
        kind: 'canvases',
        canvases: [{ alias: 'default', path: 'a.md', type: 'markdown' }],
      });
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(invoke.mock.calls[0]![0]).toMatchObject({
        mount:
          scope === 'host'
            ? { scope: 'host' }
            : { scope: 'workspace', workspaceId: scope === 'session' ? 'work-1' : 'remote/work-1' },
        input: { sessionId: 's1', message: { kind: 'register' } },
      });
      dropAuthorViewportSession('remote/s1');
    },
  );

  it('waits for the matching session snapshot on reconnect without replaying stale leases', async () => {
    vi.useFakeTimers();
    const h = fixture('rejoining');
    releases.push(startAuthorBrowserBridge(h.runtime));
    await openAuthorCanvas('rejoining', 'default', []);
    await openAuthorCanvas('rejoining', 'gone', []);
    applyAuthorHubMessage('rejoining', accepted(1, 'catalog'));
    h.sent.length = 0;
    h.connected('composition');
    expect(h.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.sent).toEqual([{ kind: 'register', alias: 'default', generation: 1 }]);
    applyAuthorHubMessage('rejoining', accepted(1, 'catalog'));
    h.sent.length = 0;
    h.connected();
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.sent).toEqual([]);
    const canvases = [{ alias: 'default', path: 'a.md', type: 'markdown' }];
    applyAuthorHubMessage('rejoining', { kind: 'canvases', canvases });
    applyAuthorHubMessage('rejoining', { kind: 'canvases', canvases });
    expect(h.sent).toEqual([{ kind: 'register', alias: 'default', generation: 3 }]);
    const updating = updateAuthorCanvasProfiles('rejoining', 'default', []);
    h.sent.length = 0;
    h.connected();
    applyAuthorHubMessage('rejoining', { kind: 'canvases', canvases });
    expect(h.sent).toEqual([]);
    await updating;
    expect(h.sent).toEqual([{ kind: 'register', alias: 'default', generation: expect.any(Number) }]);
    dropAuthorViewportSession('rejoining');
  });

  it('returns structured tool failures instead of reporting cancellation', async () => {
    const h = fixture();
    releases.push(startAuthorBrowserBridge(h.runtime));
    await focusAuthorViewport('session', [
      {
        id: 'profile',
        tools: [
          {
            name: 'author_fail',
            description: 'fail',
            inputSchema: {},
            execute: async () => {
              throw new Error('STALE_GRID: Describe the grid again.');
            },
          },
        ],
      },
    ]);
    const generation = h.sent.at(-1)!.generation;
    applyAuthorHubMessage('session', accepted(generation));
    applyAuthorHubMessage('session', accepted(generation, 'catalog'));
    applyAuthorHubMessage('session', {
      kind: 'request',
      alias: 'default',
      generation,
      ownerToken: 'owner',
      catalogToken: 'catalog',
      requestId: 'failed',
      name: 'author_fail',
      arguments: {},
    });

    await vi.waitFor(() =>
      expect(h.sent.at(-1)).toMatchObject({
        kind: 'result',
        requestId: 'failed',
        result: { error: { code: 'STALE_GRID', message: 'STALE_GRID: Describe the grid again.' } },
      }),
    );
  });
  it('keeps two named catalogs registered while their viewport is hidden and isolates close', async () => {
    const h = fixture();
    releases.push(startAuthorBrowserBridge(h.runtime));
    const executeA = vi.fn(async () => 'a');
    const executeB = vi.fn(async () => 'b');
    const profile = (execute: typeof executeA) => [
      {
        id: 'profile',
        tools: [
          { name: 'author_test', description: 'test', inputSchema: {}, execute },
          { name: 'author_describe_grid', description: 'grid', inputSchema: {}, execute },
        ],
      },
    ];
    await openAuthorCanvas('session', 'a', profile(executeA));
    await openAuthorCanvas('session', 'b', profile(executeB));
    expect(h.tools.size).toBe(2);
    expect([...h.tools.keys()].every((name) => name !== 'author_test')).toBe(true);
    const registrations = h.sent.filter((message) => message.kind === 'register');
    expect(registrations.map((message) => message.alias)).toEqual(['a', 'b']);
    for (const registration of registrations) {
      const alias = registration.alias;
      applyAuthorHubMessage('session', accepted(registration.generation, undefined, alias));
      applyAuthorHubMessage('session', accepted(registration.generation, `token-${alias}`, alias));
    }
    const first = registrations[0]!;
    applyAuthorHubMessage('session', {
      kind: 'request',
      alias: 'a',
      generation: first.generation,
      ownerToken: 'owner',
      catalogToken: 'token-b',
      requestId: 'cross',
      name: 'author_test',
      arguments: {},
    });
    expect(executeA).not.toHaveBeenCalled();
    applyAuthorHubMessage('session', {
      kind: 'request',
      alias: 'a',
      generation: first.generation,
      ownerToken: 'owner',
      catalogToken: 'token-a',
      requestId: 'a-request',
      name: 'author_test',
      arguments: {},
    });
    await vi.waitFor(() => expect(executeA).toHaveBeenCalledOnce());
    dropAuthorViewportSession('session', 'a');
    expect(h.tools.size).toBe(1);
    const second = registrations[1]!;
    applyAuthorHubMessage('session', {
      kind: 'request',
      alias: 'b',
      generation: second.generation,
      ownerToken: 'owner',
      catalogToken: 'token-b',
      requestId: 'b-request',
      name: 'author_test',
      arguments: {},
    });
    await vi.waitFor(() => expect(executeB).toHaveBeenCalledOnce());
  });
  it('starting another session mount does not discard a conversation catalog', async () => {
    const first = fixture('session');
    releases.push(startAuthorBrowserBridge(first.runtime));
    await openAuthorCanvas('session', 'alpha', [
      {
        id: 'profile',
        tools: [{ name: 'author_test', description: 'test', inputSchema: {}, execute: async () => 'a' }],
      },
    ]);
    const second = fixture('other');
    releases.push(startAuthorBrowserBridge(second.runtime));
    await openAuthorCanvas('other', 'beta', [
      {
        id: 'profile',
        tools: [{ name: 'author_test', description: 'test', inputSchema: {}, execute: async () => 'b' }],
      },
    ]);
    expect(first.tools.size).toBe(1);
    expect(second.tools.size).toBe(1);
    dropAuthorViewportSession('other');
    expect(first.tools.size).toBe(1);
    expect(second.tools.size).toBe(0);
  });
  it('follows the server canvases snapshot: reconciles tabs and drops canvases it no longer has', async () => {
    const h = fixture('session');
    const reconcile = vi.fn();
    releases.push(startAuthorBrowserBridge(h.runtime, reconcile));
    const profile = (name: string) => [
      { id: 'profile', tools: [{ name, description: 'test', inputSchema: {}, execute: async () => name }] },
    ];
    await openAuthorCanvas('session', 'kept', profile('author_kept'));
    await openAuthorCanvas('session', 'evicted', profile('author_evicted'));
    const canvases = [{ alias: 'kept', path: 'kept.md', type: 'markdown' }];
    applyAuthorHubMessage('session', { kind: 'canvases', canvases });
    expect(reconcile).toHaveBeenCalledWith(h.runtime, 'session', canvases);
    expect(h.sent).toContainEqual(expect.objectContaining({ kind: 'release', alias: 'evicted' }));
    expect(h.sent).not.toContainEqual(expect.objectContaining({ kind: 'release', alias: 'kept' }));
  });
  it('reconciles canvases carried on an accepted frame before applying it', async () => {
    const h = fixture('session');
    const reconcile = vi.fn();
    releases.push(startAuthorBrowserBridge(h.runtime, reconcile));
    const profile = (name: string) => [
      { id: 'profile', tools: [{ name, description: 'test', inputSchema: {}, execute: async () => name }] },
    ];
    await openAuthorCanvas('session', 'kept', profile('author_kept'));
    const keptGeneration = h.sent.at(-1)!.generation;
    await openAuthorCanvas('session', 'evicted', profile('author_evicted'));
    const canvases = [{ alias: 'kept', path: 'kept.md', type: 'markdown' }];
    applyAuthorHubMessage('session', { ...accepted(keptGeneration, undefined, 'kept'), canvases });
    expect(reconcile).toHaveBeenCalledWith(h.runtime, 'session', canvases);
    expect(h.sent).toContainEqual(expect.objectContaining({ kind: 'release', alias: 'evicted' }));
    expect(h.sent).toContainEqual(expect.objectContaining({ kind: 'catalog', alias: 'kept' }));
  });
  it('replays a canvases snapshot that arrived before the bridge started, until the session drops', () => {
    const canvases = [{ alias: 'restored', path: 'restored.md', type: 'markdown' }];
    applyAuthorHubMessage('early', { kind: 'canvases', canvases });
    const reconcile = vi.fn();
    releases.push(startAuthorBrowserBridge(fixture('early').runtime, reconcile));
    expect(reconcile).toHaveBeenCalledWith(expect.anything(), 'early', canvases);
    dropAuthorViewportSession('early');
    const later = vi.fn();
    releases.push(startAuthorBrowserBridge(fixture('early').runtime, later));
    expect(later).not.toHaveBeenCalled();
  });
  it('cancels pending work and drops the active session cleanly', async () => {
    const h = fixture();
    releases.push(startAuthorBrowserBridge(h.runtime));
    const execute = vi.fn(
      (_input: unknown, signal: AbortSignal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        ),
    );
    await focusAuthorViewport('session', [
      { id: 'profile', tools: [{ name: 'author_wait', description: 'wait', inputSchema: {}, execute }] },
    ]);
    const generation = h.sent.at(-1)!.generation;
    applyAuthorHubMessage('session', accepted(generation));
    applyAuthorHubMessage('session', accepted(generation, 'catalog'));
    applyAuthorHubMessage('session', {
      kind: 'request',
      alias: 'default',
      generation,
      ownerToken: 'owner',
      catalogToken: 'catalog',
      requestId: 'request',
      name: 'author_wait',
      arguments: {},
    });
    applyAuthorHubMessage('session', {
      kind: 'cancel',
      alias: 'default',
      generation,
      ownerToken: 'owner',
      catalogToken: 'catalog',
      requestId: 'request',
    });
    await vi.waitFor(() => expect(h.sent.at(-1)).toMatchObject({ kind: 'cancelled', requestId: 'request' }));

    dropAuthorViewportSession('session');
    expect(h.sent.at(-1)).toEqual({ kind: 'release', alias: 'default', generation });
    expect(authorBridgeView('session')).toEqual({ activation: 'inactive', capabilityCount: 0 });
    expect(h.tools.size).toBe(0);
  });
});
