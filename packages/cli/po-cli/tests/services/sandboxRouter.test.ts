import {
  createHeadlessHub,
  type HeadlessHub,
  type HeadlessHubEvent,
  type HeadlessHubSession,
} from '@agimon-ai/po-core/headlessHub';
import { createHeadlessProtocol } from '@agimon-ai/po-core/headlessProtocol';
import type { HeadlessSessionHost } from '@agimon-ai/po-core/headlessSessionHost';
import type { OpenSessionRecord, WorkspaceRecord } from '@agimon-ai/po-core/history';
import type { PoHubChannelHost, PoHubSessionCreateRequest } from '@agimon-ai/po-core/hubChannel';
import { MODEL_GATEWAY_FRAME_TYPE } from '@agimon-ai/po-core/modelGateway';
import { definePoPluginMethod } from '@agimon-ai/po-core/pluginProtocol';
import { poProtocol } from '@agimon-ai/po-core/protocolTransport';
import { createProtocolClient, createTextLink, PoSessionContract } from '@agimon-ai/po-core/sessionProtocol';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  containedAdoptSessionMethod,
  containedCreateInput,
  containedCreateSessionMethod,
  containedSessionRequest,
  registerContainedSessionMethods,
} from '../../src/builders/server/containedSessions';
import { createSandboxRouter, SANDBOX_UNREACHABLE } from '../../src/builders/server/sandboxRouter';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

const Json = Type.Unsafe<unknown>({});

function hub(
  closeSession: (sessionId: string, options?: { keepDormant?: boolean }) => Promise<void> = async () => undefined,
): HeadlessHub {
  const created = createHeadlessHub({
    platform: createNodePlatform(),
    manager: { closeSession } as never,
    readGitStatus: async () => undefined,
  });
  cleanups.push(() => created.close());
  return created;
}

/** A container session: a fake runtime the stock `po.session` projection serves, with presentation frames. */
function sessionHost(sessionId: string) {
  let exit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => {
    exit = resolve;
  });
  const listeners = new Set<(frame: Record<string, unknown>) => void>();
  const direct = {
    sessionId,
    laneName: 'main',
    exited,
    onPresentationFrame: () => () => undefined,
    readEntries: async () => ({ entries: [], leafId: null }),
    readState: async () => ({ sessionId, thinkingLevel: 'off', isStreaming: false, fastMode: false }),
    readLifecycle: async () => ({ operation: null, paused: false, revision: 0, queue: [] }),
    listCommands: () => [],
    availableModels: async () => [],
    availableThinkingLevels: async () => [],
    setName: vi.fn(async () => undefined),
    getSessionStats: async () => ({}),
    session: { snapshot: async () => ({}) },
  } as unknown as HeadlessSessionHost['runtime'];
  const host: HeadlessSessionHost = {
    runtime: direct,
    host: undefined,
    toolSurface: {} as HeadlessSessionHost['toolSurface'],
    mcpSurface: {} as HeadlessSessionHost['mcpSurface'],
    preparePackages: async () => undefined,
    activatePackages: async () => undefined,
    canDispatch: () => true,
    onPresentationFrame: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    respondToExtensionUi: () => false,
    dispose: async () => undefined,
  };
  return {
    host,
    direct: direct as unknown as Record<string, ReturnType<typeof vi.fn>>,
    exit,
    emit: (frame: Record<string, unknown>) => {
      for (const listener of listeners) listener(frame);
    },
  };
}

/**
 * The container: its own hub and protocol, the contained session methods, and dormant records. With `appear` off,
 * `open` answers but never registers the session, so its mirror never reaches the host.
 */
function container(workspaceId = 'w1', hostAccess = true, appear = true) {
  const containerHub = hub();
  containerHub.registerWorkspace({ id: workspaceId, root: '/w1' });
  const dormant: OpenSessionRecord[] = [];
  const protocol = createHeadlessProtocol({
    protocol: poProtocol,
    hub: containerHub,
    dormantSessions: () => dormant,
  });
  cleanups.push(() => protocol.close());
  const sessions = new Map<string, ReturnType<typeof sessionHost>>();
  let next = 0;
  const requests: Array<{ request: PoHubSessionCreateRequest; sessionId?: string }> = [];
  const closes: Array<{ sessionId: string; keepDormant: boolean }> = [];
  const adopted: OpenSessionRecord[] = [];
  const start = (sessionId: string, name: string): string => {
    const created = sessionHost(sessionId);
    sessions.set(sessionId, created);
    containerHub.register({ id: sessionId, workspaceId, name, cwd: '/w1', createdAt: 'now', host: created.host });
    return sessionId;
  };
  registerContainedSessionMethods(containerHub.pluginRegistry, {
    open: async (request, sessionId) => {
      requests.push({ request, ...(sessionId === undefined ? {} : { sessionId }) });
      const id = sessionId ?? `c${String(++next)}`;
      if (appear) start(id, request.name);
      return { sessionId: id, cwd: '/w1', workspaceId };
    },
    close: async (sessionId, keepDormant) => {
      closes.push({ sessionId, keepDormant });
      await containerHub.closeSession(sessionId);
    },
    adopt: async (record) => {
      adopted.push(record);
      dormant.push(record);
      containerHub.notifyDormantChanged(record.sessionId);
    },
  });
  let drop = (): void => undefined;
  const openLink = vi.fn(async () => {
    const client = createTextLink({
      send: (text) => queueMicrotask(() => server.deliver(text)),
      close: () => server.ended('closed'),
    });
    const server = createTextLink({
      send: (text) => queueMicrotask(() => client.deliver(text)),
      close: () => client.ended('closed'),
    });
    protocol.accept(server.link, { authorizeHost: () => hostAccess });
    drop = () => {
      server.ended('crashed');
      client.ended('crashed');
    };
    return client.link;
  });
  return { hub: containerHub, sessions, requests, closes, adopted, dormant, start, openLink, drop: () => drop() };
}

function hostFor(
  box: ReturnType<typeof container>,
  overrides: {
    endpoint?: boolean;
    fetch?: typeof fetch;
    onLinked?: (workspaceId: string) => void;
    onAssistantDirectoryReady?: (workspaceId: string) => void;
    onDormantDiscovery?: (sessionId: string) => void;
    sessionCompositions?: (sessionId: string) => Pick<HeadlessHubSession, 'webComposition' | 'nativeComposition'>;
  } = {},
) {
  // The host's manager wrapper: closing a mirror on the hub closes it through the router.
  const host = hub((sessionId, closeOptions) =>
    router.closeSession(sessionId, { keepDormant: closeOptions?.keepDormant === true }),
  );
  const records: WorkspaceRecord[] = [{ id: 'w1', root: '/w1', sandbox: 'container' }];
  host.registerWorkspace({ id: 'w1', root: '/w1', sandbox: 'container', available: false });
  const announce = vi.fn((workspaceId: string, available: boolean) =>
    host.registerWorkspace({ id: workspaceId, root: '/w1', sandbox: 'container', available }),
  );
  const forget = vi.fn();
  const fetchDouble = overrides.fetch ?? vi.fn(async () => Response.json({ ok: true }));
  const router = createSandboxRouter({
    hub: host,
    sandboxes: {
      get: (id) =>
        id === 'container'
          ? {
              id,
              ...(overrides.endpoint === false
                ? {}
                : { endpoint: async () => ({ origin: 'http://127.0.0.1:4100', token: 'box-token' }) }),
            }
          : undefined,
    },
    workspaces: () => records,
    announceWorkspace: announce,
    sessionCompositions: overrides.sessionCompositions ?? (() => ({})),
    forgetCompositions: forget,
    openLink: box.openLink,
    fetch: fetchDouble,
    reconnectMs: 20,
    startWaitMs: 0,
    ...(overrides.onLinked === undefined ? {} : { onLinked: overrides.onLinked }),
    ...(overrides.onDormantDiscovery && { onDormantDiscovery: overrides.onDormantDiscovery }),
    ...(overrides.onAssistantDirectoryReady === undefined
      ? {}
      : { onAssistantDirectoryReady: overrides.onAssistantDirectoryReady }),
    onNotice: () => undefined,
  });
  cleanups.push(() => router.dispose());
  return { host, router, announce, forget, fetch: fetchDouble };
}

describe('the sandbox router', () => {
  it.each([undefined, null, 'mailbox'] as const)(
    'preserves launch profile intent %s across the container boundary',
    (profile) => {
      const request: PoHubSessionCreateRequest = {
        cwd: '/w1',
        name: 'Launch',
        ...(profile === undefined ? {} : { selection: { profile } }),
      };
      const input = containedCreateInput(request, undefined);
      expect(Value.Check(containedCreateSessionMethod.input, input)).toBe(true);
      expect(containedSessionRequest(input)).toEqual(request);
    },
  );
  it.each([undefined, 'interactive', 'unattended'] as const)(
    'carries trusted interaction %s without inventing a legacy value',
    async (interaction) => {
      const request: PoHubSessionCreateRequest = {
        cwd: '/w1',
        name: 'Trusted',
        sessionProvenance: 'opaque',
        ...(interaction === undefined ? {} : { interaction }),
      };
      const input = containedCreateInput(request, 'saved');
      expect(containedSessionRequest(input)).toEqual(request);
      expect(Value.Check(containedCreateSessionMethod.input, input)).toBe(true);
      const box = container();
      const t = hostFor(box);
      await t.router.openSession('w1', request, 'saved');
      expect(box.requests[0]).toEqual({ request: { ...request, signal: expect.any(AbortSignal) }, sessionId: 'saved' });
      expect(Object.hasOwn(box.requests[0]!.request, 'interaction')).toBe(interaction !== undefined);
    },
  );
  it('carries the host-recorded starter across the container boundary, and only a well-formed one', () => {
    const request: PoHubSessionCreateRequest = {
      cwd: '/w1',
      name: 'Started',
      startedBy: { issuer: 'https://issuer.example', subject: 'person', org: 'org' },
    };
    const input = containedCreateInput(request, undefined);
    expect(Value.Check(containedCreateSessionMethod.input, input)).toBe(true);
    expect(containedSessionRequest(input)).toEqual(request);
    for (const startedBy of [
      { issuer: '', subject: 's' },
      { issuer: 'i', subject: 's', extra: 1 },
    ])
      expect(Value.Check(containedCreateSessionMethod.input, { ...input, startedBy })).toBe(false);
  });

  it('rejects invalid interaction values on authenticated create and adoption transport', () => {
    for (const interaction of ['invalid', '', null, true, {}]) {
      expect(Value.Check(containedCreateSessionMethod.input, { cwd: '/w1', name: 'x', interaction })).toBe(false);
      expect(
        Value.Check(containedAdoptSessionMethod.input, {
          sessionId: 's',
          record: {
            sessionId: 's',
            workspaceId: 'w1',
            cwd: '/w1',
            name: 'x',
            createdAt: 'then',
            interaction,
          },
        }),
      ).toBe(false);
    }
  });

  it.each(['live', 'dormant'] as const)('does not elevate an unattended %s parent', async (state) => {
    const box = container();
    const t = hostFor(box);
    if (state === 'live') {
      t.host.register({
        id: 'parent',
        workspaceId: 'w1',
        cwd: '/w1',
        name: 'Parent',
        createdAt: 'then',
        interaction: 'unattended',
        host: sessionHost('parent').host,
      });
    } else {
      box.dormant.push({
        sessionId: 'parent',
        workspaceId: 'w1',
        cwd: '/w1',
        name: 'Parent',
        createdAt: 'then',
        interaction: 'unattended',
      });
      t.router.start();
      await vi.waitFor(() => expect(t.router.dormant()[0]?.interaction).toBe('unattended'));
    }
    await t.router.openSession('w1', {
      cwd: '/w1',
      name: 'Child',
      parentSessionId: 'parent',
      interaction: 'interactive',
    });
    expect(box.requests[0]?.request.interaction).toBe('unattended');
  });

  it('preserves trusted live interaction and provenance on the host mirror', async () => {
    const box = container();
    const t = hostFor(box);
    box.hub.register({
      id: 'trusted',
      workspaceId: 'w1',
      cwd: '/w1',
      name: 'Trusted',
      createdAt: 'then',
      interaction: 'unattended',
      sessionProvenance: 'opaque',
      host: sessionHost('trusted').host,
    });
    t.router.start();
    await vi.waitFor(() =>
      expect(t.host.session('trusted')).toMatchObject({
        interaction: 'unattended',
        sessionProvenance: 'opaque',
      }),
    );
  });

  it('republishes an existing mirror when the host refreshes session compositions after a new build', async () => {
    const box = container();
    let build = 'b1';
    const t = hostFor(box, { sessionCompositions: () => ({ webComposition: { plugins: [build] } as never }) });
    await t.router.openSession('w1', { cwd: '/w1', name: 'Boxed' });
    expect(t.host.session('c1')?.webComposition).toEqual({ plugins: ['b1'] });
    build = 'b2';
    t.host.refreshSessionCompositions?.();
    expect(t.host.session('c1')?.webComposition).toEqual({ plugins: ['b2'] });
    expect(box.requests).toHaveLength(1);
  });

  it('opens a contained session in the container and mirrors it on the host under the container id', async () => {
    const box = container();
    const t = hostFor(box);
    const opened = await t.router.openSession('w1', {
      cwd: '/w1',
      name: 'Boxed',
      model: 'test/m1',
      selection: { preset: 'minimal' },
      tools: ['read'],
      environment: { SECRET: 'never sent' },
    });
    expect(opened).toEqual({ sessionId: 'c1', cwd: '/w1', workspaceId: 'w1' });
    expect(box.requests[0]?.request).toEqual({
      cwd: '/w1',
      name: 'Boxed',
      model: 'test/m1',
      selection: { preset: 'minimal' },
      tools: ['read'],
      signal: expect.any(AbortSignal),
    });
    const mirrored = t.host.session('c1');
    expect(mirrored).toMatchObject({ id: 'c1', workspaceId: 'w1', name: 'Boxed' });
    expect(mirrored?.host.agentSession).toBeDefined();
    expect(t.router.mirror('c1')).toBe(mirrored?.host);
    expect(t.router.owns('c1')).toBe(true);
    expect(t.router.connected('w1')).toBe(true);
    expect(t.announce).toHaveBeenCalledWith('w1', true);
  });

  it('closes a session it created dormant when the caller stops waiting for its mirror, and names it', async () => {
    const box = container('w1', true, false);
    const t = hostFor(box);
    const controller = new AbortController();
    const opening = t.router
      .openSession('w1', { cwd: '/w1', name: 'Unseen', signal: controller.signal })
      .catch((error: unknown) => error);
    await vi.waitFor(() => expect(box.requests).toHaveLength(1));
    controller.abort(new Error('caller left'));
    expect(await opening).toMatchObject({ message: 'caller left', sessionId: 'c1' });
    await vi.waitFor(() => expect(box.closes).toEqual([{ sessionId: 'c1', keepDormant: true }]));
    expect(t.router.mirror('c1')).toBeUndefined();
  });
  it('refuses at once without a running sandbox, and refuses workflow steps and reservations', async () => {
    const box = container();
    const t = hostFor(box, { endpoint: false });
    await expect(t.router.openSession('w1', { cwd: '/w1', name: 'x' })).rejects.toThrow(SANDBOX_UNREACHABLE);
    const linked = hostFor(container());
    await expect(
      linked.router.openSession('w1', { cwd: '/w1', name: 'x', reservationId: 'r1', parentSessionId: 'p' }),
    ).rejects.toThrow('cannot run in a sandboxed workspace');
    await expect(
      linked.router.openSession('w1', { cwd: '/w1', name: 'x', workflowContext: {} as never }),
    ).rejects.toThrow('cannot run in a sandboxed workspace');
  });

  it('closes the container session when the host closes the mirror, and only lets go at shutdown', async () => {
    const box = container();
    const t = hostFor(box);
    await t.router.openSession('w1', { cwd: '/w1', name: 'one' });
    await t.router.openSession('w1', { cwd: '/w1', name: 'two' });
    await t.router.closeSession('c1', { keepDormant: true });
    expect(box.closes).toEqual([{ sessionId: 'c1', keepDormant: true }]);
    expect(t.router.mirror('c1')).toBeUndefined();
    expect(t.forget).toHaveBeenCalledWith('c1');

    await t.router.closeSession('c2', { disposeOnly: true });
    expect(box.closes).toHaveLength(1);
    expect(box.hub.session('c2')).toBeDefined();
  });

  it('ends the mirror when the container drops the session, and the host hub lets it go', async () => {
    const box = container();
    const t = hostFor(box);
    await t.router.openSession('w1', { cwd: '/w1', name: 'one' });
    await box.hub.closeSession('c1');
    await vi.waitFor(() => expect(t.host.session('c1')).toBeUndefined());
  });

  it('keeps the base session link when the optional assistant settings feed is refused', async () => {
    const box = container('w1', false);
    box.start('s1', 'Existing session');
    const assistantDirectoryReady = vi.fn();
    const t = hostFor(box, { onAssistantDirectoryReady: assistantDirectoryReady });
    t.router.start();
    await vi.waitFor(() => expect(t.host.session('s1')?.name).toBe('Existing session'));
    expect(assistantDirectoryReady).not.toHaveBeenCalled();
    expect(t.router.connected('w1')).toBe(true);
    expect(t.host.session('s1')).not.toHaveProperty('bot');
  });

  it('announces an assistant directory only after both snapshots include assistant settings', async () => {
    const box = container();
    box.dormant.push({
      sessionId: 'bot',
      workspaceId: 'w1',
      cwd: '/w1',
      name: 'Bot',
      createdAt: 'then',
      bot: {},
      botRevision: 2,
    });
    const snapshots: unknown[] = [];
    const discovered: string[] = [];
    const t = hostFor(box, {
      onDormantDiscovery: (id) => discovered.push(id),
      onAssistantDirectoryReady: () => snapshots.push(t.router.dormant()),
    });
    t.router.start();
    await vi.waitFor(() => expect(snapshots.length).toBeGreaterThan(0));
    expect(discovered).toEqual([box.dormant[0]!.sessionId]);
    for (const snapshot of snapshots)
      expect(snapshot).toEqual([expect.objectContaining({ sessionId: 'bot', bot: {}, botRevision: 2 })]);
  });

  it('forwards automatic revival without bypassing a container pause, while manual Wake still works', async () => {
    const box = container();
    box.dormant.push({ sessionId: 'bot', workspaceId: 'w1', cwd: '/w1', name: 'Bot', createdAt: 'then', bot: {} });
    const fetchDouble = vi.fn(async (_url: unknown, init?: RequestInit) => {
      if (init?.body === JSON.stringify({ automatic: true }))
        return Response.json({ error: 'Automatic revival is paused. Use Wake to retry.' }, { status: 409 });
      box.dormant.splice(0);
      box.start('bot', 'Bot');
      return Response.json({ ok: true });
    });
    const t = hostFor(box, { fetch: fetchDouble });
    t.router.start();
    await vi.waitFor(() => expect(t.router.dormant()).toHaveLength(1));
    await expect(t.router.revive('bot', { automatic: true })).resolves.toBe('paused');
    expect(t.host.session('bot')).toBeUndefined();
    await t.router.revive('bot');
    expect(t.host.session('bot')).toBeDefined();
    expect(fetchDouble.mock.calls[0]?.[1]?.body).toBe('{"automatic":true}');
    expect(fetchDouble.mock.calls[1]?.[1]?.body).toBeUndefined();
  });

  it('lists the container dormant sessions and revives one through the container', async () => {
    const box = container();
    const fetchDouble = vi.fn(async (url: URL | string, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('x-po-token')).toBe('box-token');
      if (String(url).endsWith('/api/workspaces/w1/sessions/d1/revive')) {
        box.dormant.splice(0);
        box.start('d1', 'Dormant');
      }
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;
    const t = hostFor(box, { fetch: fetchDouble });
    const events: HeadlessHubEvent[] = [];
    t.host.onEvent((event) => events.push(event));
    t.router.start();
    await vi.waitFor(() => expect(t.router.connected('w1')).toBe(true));
    box.dormant.push({ sessionId: 'd1', workspaceId: 'w1', cwd: '/w1', name: 'Dormant', createdAt: 'then' });
    box.hub.notifyDormantChanged('d1');
    await vi.waitFor(() =>
      expect(t.router.dormant()).toEqual([
        { sessionId: 'd1', workspaceId: 'w1', cwd: '/w1', name: 'Dormant', createdAt: 'then' },
      ]),
    );
    expect(events).toContainEqual({ kind: 'dormant_changed', sessionId: 'd1' });
    expect(t.router.owns('d1')).toBe(true);
    await t.router.revive('d1');
    expect(t.host.session('d1')).toMatchObject({ name: 'Dormant' });
    expect(t.router.dormant()).toEqual([]);
  });

  it('forwards only the allowlisted session methods, under the host mount', async () => {
    const box = container();
    const t = hostFor(box);
    await t.router.openSession('w1', { cwd: '/w1', name: 'one' });
    const frame = vi.fn(async (input: unknown) => ({ state: 'ok', src: 'data:', echo: input }));
    const method = (service: string, name: string) =>
      definePoPluginMethod({
        service,
        method: name,
        scope: 'session',
        direction: 'client-to-server',
        input: Json,
        output: Json,
      });
    box.hub.pluginRegistry.register({ scope: 'session', sessionId: 'c1' }, method('browse', 'frame'), frame);
    box.hub.pluginRegistry.register(
      { scope: 'session', sessionId: 'c1' },
      method('voice', 'control'),
      async () => 'no',
    );
    const call = (service: string, name: string) =>
      t.host.invokePlugin(
        { mount: { scope: 'session', sessionId: 'c1' }, service, method: name, input: { tabId: 'tab' } },
        'client-to-server',
        { connectionId: 'browser' },
      );
    await expect(call('browse', 'frame')).resolves.toEqual({ state: 'ok', src: 'data:', echo: { tabId: 'tab' } });
    expect(frame).toHaveBeenCalledOnce();
    await expect(call('voice', 'control')).rejects.toThrow('not mounted');
    await expect(call('mcp', 'apps')).rejects.toThrow('not mounted');

    // Closing the mirror removes its forwards.
    await t.router.closeSession('c1');
    await expect(call('browse', 'frame')).rejects.toThrow('not mounted');
  });

  it('merges the container session channels, without the model gateway, and answers the requester alone', async () => {
    const box = container();
    let channelHost!: PoHubChannelHost;
    const received: unknown[] = [];
    box.hub.registerChannel(
      {
        frameType: 'browse_activity',
        start(host) {
          channelHost = host;
          return { payloadFor: () => ({ tabs: 0 }), close: () => undefined };
        },
        receive(_scope, payload, connection) {
          received.push(payload);
          channelHost.publishToConnection?.(connection.connectionId, 'c1', { reply: payload });
        },
      },
      { scope: 'host' },
    );
    box.hub.registerChannel(
      {
        frameType: MODEL_GATEWAY_FRAME_TYPE,
        start: () => ({ payloadFor: () => ({ pending: [] }), close: () => undefined }),
      },
      { scope: 'host' },
    );
    const t = hostFor(box);
    await t.router.openSession('w1', { cwd: '/w1', name: 'one' });
    await vi.waitFor(() =>
      expect(t.host.channelFrames('c1')).toEqual([{ type: 'browse_activity', sessionId: 'c1', payload: { tabs: 0 } }]),
    );
    const events: HeadlessHubEvent[] = [];
    t.host.onEvent((event) => events.push(event));
    channelHost.publish('c1', { tabs: 2 });
    await vi.waitFor(() =>
      expect(events).toContainEqual({
        kind: 'channel',
        frameType: 'browse_activity',
        sessionId: 'c1',
        payload: { tabs: 2 },
      }),
    );
    const subscribed = vi.fn((sessionId: string, type: string) => sessionId === 'c1' && type === 'browse_activity');
    t.host.bindChannelConnection?.('viewer-1', { connection: () => ({ connectionId: 'viewer-1' }), subscribed });
    t.host.receiveChannel('c1', 'browse_activity', { cmd: 'refresh' }, 'viewer-1');
    await vi.waitFor(() => expect(received).toEqual([{ cmd: 'refresh' }]));
    await vi.waitFor(() =>
      expect(events).toContainEqual({
        kind: 'channel',
        frameType: 'browse_activity',
        sessionId: 'c1',
        payload: { reply: { cmd: 'refresh' } },
        connectionId: 'viewer-1',
      }),
    );
    expect(t.host.channelFrames('c1')).toEqual([{ type: 'browse_activity', sessionId: 'c1', payload: { tabs: 2 } }]);
    subscribed.mockReturnValue(false);
    subscribed.mockClear();
    t.host.receiveChannel('c1', 'browse_activity', { cmd: 'private' }, 'viewer-1');
    await vi.waitFor(() => expect(subscribed).toHaveBeenCalled());
    channelHost.publish('c1', { tabs: 3 });
    await vi.waitFor(() =>
      expect(events).toContainEqual({
        kind: 'channel',
        frameType: 'browse_activity',
        sessionId: 'c1',
        payload: { tabs: 3 },
      }),
    );
    expect(events.filter((event) => event.kind === 'channel')).toHaveLength(3);
    expect(events.some((event) => event.kind === 'channel' && event.frameType === MODEL_GATEWAY_FRAME_TYPE)).toBe(
      false,
    );
  });

  it('mirrors a container session beside a host global channel that needs an admitted environment, showing the container graph', async () => {
    const box = container();
    box.hub.registerChannel(
      { frameType: 'tasks', start: () => ({ payloadFor: () => ({ graph: 'container' }), close: () => undefined }) },
      { scope: 'host' },
    );
    const t = hostFor(box);
    // The host's own task channel, which throws for a session without an admitted environment.
    t.host.registerChannel(
      {
        frameType: 'tasks',
        start: (channelHost) => ({
          payloadFor: () => ({ graph: 'host' }),
          sessionAdded: (scope) => {
            if (scope.environment === undefined)
              throw new Error(`Task channel requires an admitted environment for session '${scope.sessionId}'.`);
          },
          close: () => channelHost.sessions().length,
        }),
      },
      { scope: 'host' },
    );
    await t.router.openSession('w1', { cwd: '/w1', name: 'one' });
    expect(t.host.session('c1')?.host.agentSession).toBeDefined();
    await vi.waitFor(() =>
      expect(t.host.channelFrames('c1')).toEqual([{ type: 'tasks', sessionId: 'c1', payload: { graph: 'container' } }]),
    );
  });

  it('replays turns, names and dialogs as host frames, and acknowledges container notices', async () => {
    const box = container();
    const t = hostFor(box);
    await t.router.openSession('w1', { cwd: '/w1', name: 'one' });
    const events: HeadlessHubEvent[] = [];
    t.host.onEvent((event) => events.push(event));
    const inner = box.sessions.get('c1')!;
    inner.emit({ type: 'agent_start' });
    await vi.waitFor(() => expect(t.host.session('c1')?.phase).toBe('turn'));
    inner.emit({ type: 'extension_ui_request', method: 'confirm', id: 'q1', title: 'Proceed?' });
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({ kind: 'frame', sessionId: 'c1', frame: expect.objectContaining({ id: 'q1' }) }),
      ),
    );
    await vi.waitFor(() => expect(t.host.session('c1')?.awaitingInput).toBe(true));
    inner.emit({ type: 'extension_ui_answered', id: 'q1' });
    inner.emit({ type: 'session_info_changed', name: 'renamed' });
    inner.emit({ type: 'agent_settled' });
    await vi.waitFor(() =>
      expect(t.host.session('c1')).toMatchObject({ phase: 'idle', name: 'renamed', awaitingInput: false }),
    );
  });

  it('fails a mirror call at once while the link is down, then reconnects by itself', async () => {
    const box = container();
    const t = hostFor(box);
    await t.router.openSession('w1', { cwd: '/w1', name: 'one' });
    // The container stays unreachable while the link is down, so no reconnect can win the call.
    const reachable = box.openLink.getMockImplementation()!;
    box.openLink.mockRejectedValue(new Error('unreachable'));
    box.drop();
    await vi.waitFor(() => expect(t.router.connected('w1')).toBe(false));
    expect(t.announce).toHaveBeenCalledWith('w1', false);
    await expect(t.router.openSession('w1', { cwd: '/w1', name: 'two' })).rejects.toThrow();
    box.openLink.mockImplementation(reachable);
    await vi.waitFor(() => expect(t.router.connected('w1')).toBe(true));
    const forward = t.router.mirror('c1')?.agentSession;
    await vi.waitFor(() => expect(forward?.connected()).toBe(true));
    expect(t.host.session('c1')).toBeDefined();
  });

  it('delegates session API requests of a mirror to the container HTTP API with its token', async () => {
    const box = container();
    const fetchDouble = vi.fn(async () => Response.json({ from: 'container' })) as unknown as typeof fetch;
    const t = hostFor(box, { fetch: fetchDouble });
    await t.router.openSession('w1', { cwd: '/w1', name: 'one' });
    const response = await t.router.requestSessionApi(
      { sessionId: 'c1', workspaceId: 'w1', cwd: '/w1' },
      { basePath: 'context', path: '/items?x=1', method: 'GET', headers: new Headers({ 'x-po-token': 'host-token' }) },
    );
    expect(await response.json()).toEqual({ from: 'container' });
    const [url, init] = vi.mocked(fetchDouble).mock.calls[0]!;
    expect((url as URL).href).toBe('http://127.0.0.1:4100/api/workspaces/w1/sessions/c1/plugins/context/items?x=1');
    expect(new Headers(init?.headers).get('x-po-token')).toBe('box-token');
    expect(
      (
        await t.router.requestSessionApi(
          { sessionId: 'c1', cwd: '/w1' },
          { basePath: '../x', path: '/', method: 'GET', headers: new Headers() },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await t.router.requestSessionApi(
          { sessionId: 'nope', cwd: '/w1' },
          { basePath: 'x', path: '/', method: 'GET', headers: new Headers() },
        )
      ).status,
    ).toBe(404);
  });

  it('routes restart, resume, history and removal to the container', async () => {
    const box = container();
    const calls: string[] = [];
    const fetchDouble = vi.fn(async (url: URL | string, init?: RequestInit) => {
      const pathname = new URL(String(url)).pathname;
      calls.push(`${init?.method ?? 'GET'} ${pathname}`);
      if (pathname.endsWith('/restart')) {
        box.sessions.get('c1')!.exit(0);
        await box.hub.closeSession('c1');
        box.start('c1', 'one');
      }
      if (pathname.endsWith('/resume')) {
        box.start('r1', 'resumed');
        return Response.json({ sessionId: 'r1' });
      }
      if (pathname.endsWith('/history')) return Response.json({ sessions: [{ id: 'h1' }] });
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;
    const t = hostFor(box, { fetch: fetchDouble });
    await t.router.openSession('w1', { cwd: '/w1', name: 'one' });
    const before = t.router.mirror('c1');
    await t.router.restart('c1');
    expect(t.router.mirror('c1')).not.toBe(before);
    expect(t.host.session('c1')?.host).toBe(t.router.mirror('c1'));
    await expect(t.router.resume('c1', 'r1')).resolves.toBe('r1');
    await expect(t.router.history('w1')).resolves.toEqual([{ id: 'h1' }]);
    await t.router.removeSession('r1');
    expect(calls).toEqual([
      'POST /api/workspaces/w1/sessions/c1/restart',
      'POST /api/workspaces/w1/sessions/c1/resume',
      'GET /api/workspaces/w1/history',
      'DELETE /api/workspaces/w1/sessions/r1',
    ]);
    expect(t.router.contains('w1')).toBe(true);
    expect(t.router.contains('other')).toBe(false);
  });

  it('reads a dormant session transcript and a live session history from the container HTTP API', async () => {
    const box = container();
    const calls: string[] = [];
    const fetchDouble = vi.fn(async (url: URL | string, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('x-po-token')).toBe('box-token');
      const parsed = new URL(String(url));
      calls.push(`${parsed.pathname}${parsed.search}`);
      if (parsed.pathname.endsWith('/d1/transcript') || parsed.pathname.endsWith('/c1/transcript'))
        return parsed.searchParams.get('cursor') === 'stale'
          ? Response.json({ error: 'STALE_TRANSCRIPT_CURSOR' }, { status: 409 })
          : Response.json({ entries: [{ text: 'saved' }], startCursor: null, endCursor: null });
      if (parsed.pathname.endsWith('/c1/history')) return Response.json({ sessions: [{ id: 'older' }] });
      return Response.json({ error: 'Not found.' }, { status: 404 });
    }) as unknown as typeof fetch;
    const t = hostFor(box, { fetch: fetchDouble });
    t.router.start();
    await vi.waitFor(() => expect(t.router.connected('w1')).toBe(true));
    box.dormant.push({ sessionId: 'd1', workspaceId: 'w1', cwd: '/w1', name: 'Dormant', createdAt: 'then' });
    box.hub.notifyDormantChanged('d1');
    await vi.waitFor(() => expect(t.router.owns('d1')).toBe(true));

    await expect(
      t.router.readTranscript('d1', { cursor: 'c-1', direction: 'older', limit: 20 }, 'w1'),
    ).resolves.toEqual({
      entries: [{ text: 'saved' }],
      startCursor: null,
      endCursor: null,
    });
    // The container's stale-cursor answer stays recognisable, so the host answers 409 as for a host session.
    await expect(t.router.readTranscript('d1', { cursor: 'stale' }, 'w1')).rejects.toThrow('STALE_TRANSCRIPT_CURSOR');
    await expect(t.router.readTranscript('unknown', {}, 'w1')).rejects.toThrow('Session not found.');

    await t.router.openSession('w1', { cwd: '/w1', name: 'one' });
    await expect(t.router.readTranscript('c1', {}, 'other')).rejects.toThrow('Session not found.');
    await expect(t.router.readTranscript('c1', { limit: 3 }, 'w1')).resolves.toMatchObject({
      entries: [{ text: 'saved' }],
    });
    await expect(t.router.sessionHistory('c1')).resolves.toEqual([{ id: 'older' }]);
    expect(calls).toEqual([
      '/api/workspaces/w1/sessions/d1/transcript?cursor=c-1&direction=older&limit=20',
      '/api/workspaces/w1/sessions/d1/transcript?cursor=stale',
      '/api/workspaces/w1/sessions/c1/transcript?limit=3',
      '/api/workspaces/w1/sessions/c1/history',
    ]);
  });

  it('hands a closed host session to the container, and removes it there before the container lists it', async () => {
    const box = container();
    const calls: string[] = [];
    const fetchDouble = vi.fn(async (url: URL | string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${new URL(String(url)).pathname}`);
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;
    const linked = vi.fn();
    const t = hostFor(box, { fetch: fetchDouble, onLinked: linked });
    const record: OpenSessionRecord = {
      sessionId: 'h1',
      workspaceId: 'w1',
      cwd: '/w1',
      name: 'Host',
      createdAt: 'then',
      interaction: 'unattended',
      sessionProvenance: 'opaque-host-provenance',
    };

    t.router.start();
    await vi.waitFor(() => expect(t.router.connected('w1')).toBe(true));
    expect(linked).toHaveBeenCalledWith('w1');
    await t.router.adoptSession('w1', record);
    expect(box.adopted).toEqual([record]);
    await vi.waitFor(() => expect(t.router.dormant()).toEqual([record]));

    // A session the host handed over but the container does not list yet: the workspace names the container.
    await t.router.removeSession('h2', 'w1');
    expect(calls).toEqual(['DELETE /api/workspaces/w1/sessions/h2']);
  });

  it('refuses an adoption while the link is down, and reports each new link', async () => {
    const box = container();
    const linked = vi.fn();
    const t = hostFor(box, { onLinked: linked });
    await t.router.openSession('w1', { cwd: '/w1', name: 'one' });
    box.drop();
    await vi.waitFor(() => expect(t.router.connected('w1')).toBe(false));
    linked.mockClear();
    await expect(
      t.router.adoptSession('w1', { sessionId: 'h1', workspaceId: 'w1', cwd: '/w1', name: 'Host', createdAt: 'then' }),
    ).rejects.toThrow(SANDBOX_UNREACHABLE);
    await vi.waitFor(() => expect(linked).toHaveBeenCalledWith('w1'));
  });

  it('releases a switched-off workspace: its mirrors end and its dormant sessions leave the host', async () => {
    const box = container();
    const t = hostFor(box);
    await t.router.openSession('w1', { cwd: '/w1', name: 'one' });
    box.dormant.push({ sessionId: 'd1', workspaceId: 'w1', cwd: '/w1', name: 'Dormant', createdAt: 'then' });
    box.hub.notifyDormantChanged('d1');
    await vi.waitFor(() => expect(t.router.dormant()).toHaveLength(1));
    await t.router.release('w1');
    await vi.waitFor(() => expect(t.host.session('c1')).toBeUndefined());
    expect(t.router.dormant()).toEqual([]);
    expect(t.router.owns('d1')).toBe(false);
    // Ending the mirror never closed the container session: the container is stopped, not asked.
    expect(box.closes).toEqual([]);
  });

  it.each(['browser', 'internal'] as const)(
    'only forwards container writes from explicit internal links: %s',
    async (kind) => {
      const box = container();
      const t = hostFor(box);
      await t.router.openSession('w1', { cwd: '/w1', name: 'one' });
      const protocol = createHeadlessProtocol({ protocol: poProtocol, hub: t.host });
      cleanups.push(() => protocol.close());
      const client = createTextLink({
        send: (text) => queueMicrotask(() => server.deliver(text)),
        close: () => server.ended('closed'),
      });
      const server = createTextLink({
        send: (text) => queueMicrotask(() => client.deliver(text)),
        close: () => client.ended('closed'),
      });
      protocol.accept(server.link, kind === 'internal' ? { internalContainerBridge: true } : {});
      const browser = createProtocolClient({ name: kind, openLink: async () => client.link });
      await browser.connect();
      cleanups.push(() => browser.dispose());
      const session = await browser.get(PoSessionContract, { sessionId: 'c1' });
      if (kind === 'browser') {
        await expect(session.setName('from the host')).rejects.toThrow(/unsupported_on_mirrored_route/u);
        expect(box.sessions.get('c1')?.direct.setName).not.toHaveBeenCalled();
        return;
      }
      await session.setName('from the host');
      expect(box.sessions.get('c1')?.direct.setName).toHaveBeenCalledWith('from the host');
    },
  );
  it('rejects unsafe API paths and strips host credentials before forwarding a body and cancellation', async () => {
    const box = container();
    const fetchDouble = vi.fn(async () => new Response('accepted'));
    const t = hostFor(box, { fetch: fetchDouble });
    await t.router.openSession('w1', { cwd: '/w1', name: 'one' });
    const scope = { sessionId: 'c1', cwd: '/w1' };
    for (const path of ['relative', '//foreign.example', '/items#fragment']) {
      expect(
        (await t.router.requestSessionApi(scope, { basePath: 'context', path, method: 'GET', headers: new Headers() }))
          .status,
      ).toBe(400);
    }
    expect(fetchDouble).not.toHaveBeenCalled();
    const signal = new AbortController().signal;
    const headers = new Headers({
      host: 'foreign',
      authorization: 'Bearer host-secret',
      'x-po-token': 'host-token',
      'content-length': '99',
      'content-type': 'application/json',
    });
    const response = await t.router.requestSessionApi(scope, {
      basePath: 'context',
      path: '/items',
      method: 'POST',
      headers,
      body: '{"item":1}',
      signal,
    });
    expect(await response.text()).toBe('accepted');
    const init = vi.mocked(t.fetch).mock.calls[0]![1]!;
    expect(init).toMatchObject({ method: 'POST', body: '{"item":1}', signal });
    expect(Object.fromEntries(new Headers(init.headers))).toEqual({
      'content-type': 'application/json',
      'x-po-token': 'box-token',
    });
    expect(headers.get('authorization')).toBe('Bearer host-secret');
    fetchDouble.mockRejectedValueOnce(new Error('Container offline'));
    const failed = await t.router.requestSessionApi(scope, {
      basePath: 'context',
      path: '/',
      method: 'GET',
      headers: new Headers(),
    });
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({ error: 'Container offline' });
  });

  it('forwards dormant groups and workspace resume and tolerates empty history without inventing records', async () => {
    const box = container();
    const fetchDouble = vi.fn(async (input: string | URL | Request) => {
      if ((input instanceof Request ? input.url : String(input)).endsWith('/resume')) {
        box.start('saved', 'Saved');
        return Response.json({ sessionId: 'saved' });
      }
      return Response.json({});
    });
    const t = hostFor(box, { fetch: fetchDouble });
    await t.router.openSession('w1', { cwd: '/w1', name: 'one' });
    await expect(t.router.history('w1')).resolves.toEqual([]);
    await expect(t.router.sessionHistory('c1')).resolves.toEqual([]);
    await t.router.setDormantGroups('c1', ['Inbox']);
    expect(vi.mocked(t.fetch).mock.calls.at(-1)?.[1]).toMatchObject({ method: 'PUT', body: '{"groups":["Inbox"]}' });
    await expect(t.router.resumeWorkspace('w1', 'saved')).resolves.toBe('saved');
    expect(t.router.mirrors()).toHaveLength(2);
    await t.router.revive('saved');
    expect(fetchDouble).toHaveBeenCalledTimes(4);
  });

  it('saves a dormant assistant period through the container and refuses a stale revision without local fallback', async () => {
    const box = container();
    let status = 200;
    const fetchDouble = vi.fn(async () =>
      status === 200 ? Response.json({ revision: 3 }) : Response.json({ revision: 5, error: 'stale' }, { status }),
    );
    const t = hostFor(box, { fetch: fetchDouble });
    await t.router.openSession('w1', { cwd: '/w1', name: 'one' });
    await t.router.setDormantAssistant('c1', { wakePeriodMs: 900_000 }, 3);
    expect(vi.mocked(t.fetch).mock.calls.at(-1)?.[1]).toMatchObject({
      method: 'PUT',
      body: '{"wakePeriodMs":900000,"revision":2}',
    });
    await t.router.setDormantAssistant('c1', { wakeMinPeriodMs: 900_000, wakeMaxPeriodMs: 3_600_000 }, 4);
    expect(vi.mocked(t.fetch).mock.calls.at(-1)?.[1]).toMatchObject({
      method: 'PUT',
      body: '{"wakeMinPeriodMs":900000,"wakeMaxPeriodMs":3600000,"revision":3}',
    });
    await t.router.setDormantAssistant(
      'c1',
      { wakePeriodMs: 1_800_000, wakeMinPeriodMs: 900_000, wakeMaxPeriodMs: 3_600_000 },
      5,
    );
    expect(vi.mocked(t.fetch).mock.calls.at(-1)?.[1]).toMatchObject({
      method: 'PUT',
      body: '{"wakePeriodMs":1800000,"wakeMinPeriodMs":900000,"wakeMaxPeriodMs":3600000,"revision":4}',
    });
    status = 409;
    await expect(t.router.setDormantAssistant('c1', null, 3)).rejects.toThrow('The assistant settings changed');
    await expect(t.router.setDormantAssistant('missing', {}, 1)).rejects.toThrow();
    expect(fetchDouble).toHaveBeenCalledTimes(4);
  });

  it('surfaces malformed container errors and refuses missing sessions without forwarding', async () => {
    const box = container();
    const fetchDouble = vi.fn(async () => new Response('not JSON', { status: 502 }));
    const t = hostFor(box, { fetch: fetchDouble });
    await t.router.openSession('w1', { cwd: '/w1', name: 'one' });
    await expect(t.router.removeSession('c1')).rejects.toThrow('The sandbox answered 502.');
    for (const operation of [
      () => t.router.restart('missing'),
      () => t.router.resume('missing', 'saved'),
      () => t.router.removeSession('missing'),
    ]) {
      await expect(operation()).rejects.toThrow('Session not found.');
    }
    await t.router.closeSession('missing');
    await t.router.release('missing');
    expect(fetchDouble).toHaveBeenCalledOnce();
    await t.router.dispose();
    await expect(t.router.openSession('w1', { cwd: '/w1', name: 'closed' })).rejects.toThrow(SANDBOX_UNREACHABLE);
    await expect(
      t.router.adoptSession('w1', {
        sessionId: 'saved',
        workspaceId: 'w1',
        cwd: '/w1',
        name: 'Saved',
        createdAt: 'then',
      }),
    ).rejects.toThrow(SANDBOX_UNREACHABLE);
  });
  it('preserves live and dormant session metadata, updates groups and excludes another workspace', async () => {
    const box = container();
    const t = hostFor(box);
    const inner = sessionHost('metadata');
    box.hub.register({
      id: 'metadata',
      workspaceId: 'w1',
      cwd: '/w1',
      name: 'Metadata',
      createdAt: 'then',
      parentSessionId: 'parent',
      groups: ['Inbox'],
      bot: {},
      botRevision: 1,
      phase: 'turn',
      lastSettledAt: 'earlier',
      host: inner.host,
    });
    box.hub.register({
      id: 'foreign',
      workspaceId: 'other',
      cwd: '/other',
      name: 'Foreign',
      createdAt: 'then',
      host: sessionHost('foreign').host,
    });
    const dormant = {
      sessionId: 'saved',
      workspaceId: 'w1',
      cwd: '/w1',
      name: 'Saved',
      createdAt: 'then',
      parentSessionId: 'parent',
      groups: ['Later'],
      bot: { wakePeriodMs: 900_000 },
      botRevision: 2,
    };
    box.dormant.push(dormant);
    t.router.start();
    await vi.waitFor(() =>
      expect(t.host.session('metadata')).toMatchObject({
        parentSessionId: 'parent',
        groups: ['Inbox'],
        bot: {},
        botRevision: 1,
        phase: 'turn',
        lastSettledAt: 'earlier',
      }),
    );
    await vi.waitFor(() => expect(t.router.dormant()).toEqual([dormant]));
    expect(t.router.mirror('foreign')).toBeUndefined();
    expect(t.router.contains(undefined)).toBe(false);
    inner.emit({ type: 'session_groups_changed', groups: ['Done'] });
    await vi.waitFor(() => expect(t.host.session('metadata')?.groups).toEqual(['Done']));
    inner.emit({ type: 'session_bot_changed', bot: { wakePeriodMs: 3_600_000 }, revision: 2 });
    await vi.waitFor(() =>
      expect(t.host.session('metadata')).toMatchObject({
        bot: { wakePeriodMs: 3_600_000 },
        botRevision: 2,
      }),
    );
  });
});
