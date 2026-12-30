import { PO_AUTHOR_CONTRACT, type PoAuthorService } from '@agimon-ai/po-author';
import {
  PO_CODEMODE_CONTRACT,
  type PoCodemodeNamespace,
  type PoCodemodeRun,
  type PoCodemodeService,
} from '@agimon-ai/po-core/codemode';
import {
  PoHeadlessHost,
  type PoHeadlessActivity,
  type PoHeadlessCommand,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessResource,
} from '@agimon-ai/po-core/headless';
import type { PoHubChannelHost, PoHubSessionScope } from '@agimon-ai/po-core/hubChannel';
import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Logger, References, Tracer } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../../generated/server';
import { createCanvasChangedChannel } from '../../../src/extensions/workspaces/sessions/(backend)/channel/_lib/canvasChangedChannel';
import { PO_INFINITE_CANVAS_CONTRACT } from '../../../src/services/canvasService/type';
import { SESSION_ID, board, canvasFixture } from '../../helpers/canvasFixture';

/** A host scope with a session below it, with fake hosts that record every registration. */
async function openSession(): Promise<{ hostScope: PoServerScope; scope: PoServerScope }> {
  const hostScope = await PoServerScope.open('host');
  return { hostScope, scope: await PoServerScope.open('session', hostScope) };
}

async function fixture() {
  const { hostScope, scope } = await openSession();
  const apis: PoApi[] = [];
  const commands: PoHeadlessCommand[] = [];
  const resources: PoHeadlessResource[] = [];
  const dispose = vi.fn();
  const count = { registered: 0 };
  // API, channel and method features register through the server host; tools, hooks and the rest through the agent host.
  const registration = () => (count.registered++, { mounted: true, dispose });
  await scope.serve({
    host: {
      scope: 'session',
      context: { scope: 'session', onNotice: vi.fn() },
      registerApi: (api: PoApi) => (apis.push(api), registration()),
      registerChannel: registration,
      registerMethod: registration,
      mounted: () => [],
      mountedChannels: () => [],
    } as unknown as PoServerHostService,
    platform: createNodePlatform(),
  });
  const headless = {
    context: { sessionId: 'session', environment: {} },
    assertActive: vi.fn(),
    forOwner: () => headless,
    registerCommand: (command: PoHeadlessCommand) => (commands.push(command), registration()),
    registerResource: (resource: PoHeadlessResource) => (resources.push(resource), registration()),
    registerTool: registration,
    registerToolRestriction: registration,
    registerHook: registration,
    registerActivity: (activity: PoHeadlessActivity) => {
      const stopped = Promise.resolve(activity.start(headless.context));
      return { dispose: () => void stopped.then((stop) => stop()) };
    },
  } as unknown as PoHeadlessHostService;
  await scope.bind(PoHeadlessHost, headless);
  const stop = async () => {
    await scope.uninstall([serverPlugin.name]);
  };
  const close = async () => {
    await scope.dispose();
    await hostScope.dispose();
  };
  return { scope, stop, close, commands, resources, dispose, count, apis };
}

it('composes the routed contributions and releases every registration once', async () => {
  const { scope, stop, close, commands, resources, dispose, count, apis } = await fixture();
  try {
    await scope.install([serverPlugin]);
    expect(commands).toEqual([]);
    expect(apis.map((api) => api.basePath)).toEqual(['infinite-canvas']);
    expect(() => apis[0]!.start({ scope: 'session' } as never)).toThrow('Infinite canvas');
    const execution = { cwd: '/repo', client: { notify: vi.fn() } } as unknown as PoHeadlessExecutionContext;
    const guide = resources.find((resource) => resource.name === 'help-how-to-infinite-canvas');
    expect(guide).toMatchObject({
      kind: 'skill',
      path: expect.stringContaining('src/prompts/help-how-to-infinite-canvas/SKILL.md'),
    });
    expect(await guide!.read!(execution)).toContain('@agimon-ai/po-infinite-canvas');
    await stop();
    await stop();
    expect(dispose).toHaveBeenCalledTimes(count.registered);
  } finally {
    await close();
  }
});

describe('the session root, route, channel and namespace', () => {
  let canvas: Awaited<ReturnType<typeof canvasFixture>>;
  beforeEach(async () => {
    canvas = await canvasFixture();
  });
  afterEach(async () => {
    await canvas.dispose();
  });

  async function mount() {
    const { hostScope, scope } = await openSession();
    const logs = vi.fn();
    const apis: PoApi[] = [];
    const channels: unknown[] = [];
    const resources: PoHeadlessResource[] = [];
    const published: unknown[][] = [];
    const namespaces: PoCodemodeNamespace[] = [];
    const canvasTypes: { type: string; match(path: string): boolean }[] = [];
    const registration = () => ({ mounted: true, dispose() {} });
    await scope.serve({
      host: {
        scope: 'session',
        context: {
          scope: 'session',
          cwd: canvas.workspace,
          sessionId: SESSION_ID,
          environment: canvas.files.environment,
          onNotice: vi.fn(),
          directEvents: { publish: (...args: unknown[]) => void published.push(args) },
        },
        registerApi: (api: PoApi) => (apis.push(api), registration()),
        registerChannel: (channel: unknown) => (channels.push(channel), registration()),
        registerMethod: registration,
        mounted: () => [],
        mountedChannels: () => [],
      } as unknown as PoServerHostService,
      // Served at the canvas workspace, so its po/fs is the fixture's files.
      platform: {
        ...createNodePlatform(),
        telemetry: {
          logger: Logger.make(({ message, fiber }) => logs(message, fiber.getRef(References.CurrentLogAnnotations))),
          tracer: Tracer.nativeTracer,
          minimumLogLevel: 'debug' as const,
          endpointSource: 'none' as const,
          flush: async () => undefined,
        },
      },
    });
    const headless = {
      context: { sessionId: SESSION_ID, environment: canvas.files.environment },
      assertActive: vi.fn(),
      forOwner: () => headless,
      registerResource: (resource: PoHeadlessResource) => (resources.push(resource), registration()),
      registerCommand: registration,
      registerTool: registration,
      registerToolRestriction: registration,
      registerHook: registration,
      // An active session starts each activity at once, which mounts the session API.
      registerActivity: (activity: PoHeadlessActivity) => {
        const stopped = Promise.resolve(activity.start(headless.context as unknown as PoHeadlessExecutionContext));
        return { dispose: () => void stopped.then((stop) => stop()) };
      },
    } as unknown as PoHeadlessHostService;
    await scope.bind(PoHeadlessHost, headless);
    await scope.bind(PO_CODEMODE_CONTRACT, {
      register: (_source: string, namespace: PoCodemodeNamespace) => (namespaces.push(namespace), registration()),
    } as unknown as PoCodemodeService);
    await scope.bind(PO_AUTHOR_CONTRACT, {
      registerCanvasType: (type: (typeof canvasTypes)[number]) => (canvasTypes.push(type), registration()),
      renderPreview: async () => ({ kind: 'text', text: 'rendered', truncated: false }),
    } as unknown as PoAuthorService);
    await scope.install([serverPlugin]);
    const stop = async () => {
      await scope.uninstall([serverPlugin.name]);
    };
    const close = async () => {
      await scope.dispose();
      await hostScope.dispose();
    };
    return { scope, stop, close, apis, channels, resources, published, namespaces, canvasTypes, logs };
  }

  it('serves the API with the service statuses and announces saves', async () => {
    const mounted = await mount();
    try {
      expect(mounted.apis.map((api) => api.basePath)).toEqual(['infinite-canvas']);
      expect(mounted.canvasTypes.map((type) => type.type)).toEqual(['infinite-canvas']);
      expect(mounted.canvasTypes[0]!.match('a/B.Canvas.JSON')).toBe(true);
      expect(mounted.canvasTypes[0]!.match('a.json')).toBe(false);
      const guide = mounted.resources.find((resource) => resource.name === 'codemode-how-to-infinite-canvas');
      expect(guide).toMatchObject({ kind: 'skill', pinned: true });
      expect(guide?.when).toBeUndefined();
      expect(await guide!.read!({} as never)).toContain('name: codemode-how-to-infinite-canvas');
      const service = mounted.scope.resolve(PO_INFINITE_CANVAS_CONTRACT);
      expect(service).toBeDefined();
      const handler = mounted.apis[0]!.start({ scope: 'session' } as never);
      const call = async (method: string, route: string, body?: unknown) => {
        const response = await handler.fetch(
          new Request(`http://po.test${route}`, {
            method,
            ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
          }),
        );
        // Consume the leased response before stopping the generation, even for status-only assertions.
        return new Response(await response.arrayBuffer(), { status: response.status, headers: response.headers });
      };
      const path = 'artifact:boards/a.canvas.json';
      const query = `/document?path=${encodeURIComponent(path)}`;
      expect((await call('GET', query)).status).toBe(404);
      expect((await call('GET', '/document')).status).toBe(400);
      expect((await call('GET', '/document?path=a.json')).status).toBe(400);
      expect((await call('GET', '/document?path=..%2Fa.canvas.json')).status).toBe(403);
      const created = await call('POST', '/document/create', { path, document: board() });
      expect(created.status).toBe(200);
      expect(mounted.logs.mock.calls).toEqual(
        Array.from({ length: 5 }, () => [['po_infinite_canvas.request_finished'], {}]),
      );
      const { sha256 } = (await created.json()) as { sha256: string };
      expect(mounted.published).toEqual([['infinite_canvas_changed', SESSION_ID, { path, sha256 }]]);
      expect((await call('POST', '/document/create', { path, document: board() })).status).toBe(409);
      expect((await call('POST', '/document/create', '{nope')).status).toBe(400);
      expect((await call('POST', '/document/create', '[]')).status).toBe(400);
      expect((await call('POST', '/document/create', 'x'.repeat(2 * 1024 * 1024 + 1))).status).toBe(413);
      const read = await call('GET', query);
      expect(await read.json()).toMatchObject({ path, sha256, writable: true, document: board() });
      const written = await call('PUT', '/document', { path, document: board('B'), expectedSha256: sha256 });
      expect(written.status).toBe(200);
      expect((await call('PUT', '/document', { path, document: board('C'), expectedSha256: sha256 })).status).toBe(409);
      expect((await call('PUT', '/document', { path, document: board('C') })).status).toBe(400);
      const previews = await call('POST', '/previews', { path, nodeIds: ['a', 'n'] });
      expect(await previews.json()).toEqual({
        previews: {
          a: { kind: 'text', text: 'rendered', truncated: false },
          n: { kind: 'text', text: 'Hi', truncated: false },
        },
      });
      const tooMany = Array.from({ length: 51 }, (_, index) => `n${index}`);
      expect((await call('POST', '/previews', { path, nodeIds: tooMany })).status).toBe(400);
      expect((await call('POST', '/previews', { path, nodeIds: 'a' })).status).toBe(400);

      const [namespace] = mounted.namespaces;
      expect(namespace?.name).toBe('canvas');
      const members = namespace!.bind({
        sessionId: SESSION_ID,
        signal: new AbortController().signal,
        onDispose() {},
      } as PoCodemodeRun) as Record<string, (input: unknown) => Promise<{ nodes: unknown[] }>>;
      expect((await members.outline!({ path })).nodes).toHaveLength(2);
      const abort = AbortSignal.abort(new DOMException('Fixture cancelled', 'AbortError'));
      // The host admission gate rejects an already cancelled request before the route runs.
      expect((await handler.fetch(new Request(`http://po.test${query}`, { signal: abort }))).status).toBe(499);
      const recorded = mounted.logs.mock.calls.length;
      await mounted.stop();
      // A stopped generation's handler answers a typed, retryable RELOADING instead of failing the request.
      const stopped = await call('GET', query);
      expect(stopped.status).toBe(503);
      expect(await stopped.json()).toMatchObject({ code: 'reloading' });
      expect(mounted.logs).toHaveBeenCalledTimes(recorded);
      handler.close();
      await expect(members.outline!({ path })).rejects.toThrow();
    } finally {
      await mounted.close();
    }
  });

  it('forwards direct events to session clients through the channel', () => {
    const channel = createCanvasChangedChannel();
    const listeners = new Map<string, (payload: unknown) => void>();
    const sent: unknown[][] = [];
    const unsubscribe = vi.fn();
    const source = channel.start({
      directEvents: {
        subscribe: (frame: string, sessionId: string, listener: (payload: unknown) => void) => {
          listeners.set(`${frame}:${sessionId}`, listener);
          return unsubscribe;
        },
      },
      publish: (...args: unknown[]) => void sent.push(args),
    } as unknown as PoHubChannelHost);
    expect(channel.frameType).toBe('infinite_canvas_changed');
    source.sessionAdded?.({ sessionId: 's1' } as PoHubSessionScope);
    source.sessionAdded?.({ sessionId: 's1' } as PoHubSessionScope);
    listeners.get('infinite_canvas_changed:s1')!({ path: 'a.canvas.json', sha256: 'f' });
    expect(sent).toEqual([['s1', { path: 'a.canvas.json', sha256: 'f' }]]);
    expect(source.payloadFor({ sessionId: 's1' } as PoHubSessionScope)).toBeUndefined();
    source.sessionRemoved?.('s1');
    source.sessionAdded?.({ sessionId: 's2' } as PoHubSessionScope);
    source.close?.();
    expect(unsubscribe).toHaveBeenCalledTimes(2);
  });
});
