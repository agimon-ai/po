import type { PoHeadlessPromptSnapshot } from '@agimon-ai/po-core/headless';
import type { PoSessionPeerGraph } from '@agimon-ai/po-core/hubChannel';
import type { PoApi } from '@agimon-ai/po-core/packageApi';
import {
  PO_SERVER_SCOPE_CONTRACT,
  PoServerScope,
  type BrainServicesSnapshot,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { mountPackageApi } from '@agimon-ai/po-core/testing';
import { Effect, Exit, Layer, Scope } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import workspaceRoot from '../../src/extensions/workspaces/(backend)/root.server';
import { createBrain, createBrainNamespace, sessionPeerGraph } from '../../src/services/brain';
import type { BrainRelated } from '../../src/services/brain/type';
import { brainApiForScope, createBrainApi, type BrainApiMount } from '../../src/services/brainApi';
import { createBrainSimulation, provideBrainSimulation } from '../../src/services/brainSimulation';
import type { BrainNodeView, BrainPeersGraph } from '../../src/types/brainGraph';

function source(id: string, level: 'host' | 'workspace' | 'session'): BrainServicesSnapshot {
  const scope = { id, level };
  return { scope, scopes: [scope], packages: [], services: [], consumers: [], edges: [], diagnostics: [] };
}

/** One plugin generation on a real scope: `dispose` runs what the mount registered with `own`. */
function generation(scope: PoServerScope) {
  const base = scope.service();
  const cleanups: Array<() => void | Promise<void>> = [];
  const service = new Proxy(base, {
    get(target, property) {
      if (property === 'own') return (cleanup: () => void | Promise<void>) => void cleanups.push(cleanup);
      const value: unknown = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as PoServerScopeService;
  return {
    service,
    async dispose() {
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    },
  };
}

function mountApi(scope: PoServerScope, extra: Partial<Omit<BrainApiMount, 'scope'>> = {}) {
  const mount = generation(scope);
  const api = brainApiForScope({
    scope: mount.service,
    host: { context: { scope: scope.level, onNotice() {} } },
    ...extra,
  });
  return { api, dispose: mount.dispose };
}

/** Runs a simulation build (the provider or a root layer) in its own Effect scope, as a plugin generation does. */
async function mountSimulation(
  scope: PoServerScope,
  build: Effect.Effect<unknown, unknown, PoServiceRequirementOf | Scope.Scope> = provideBrainSimulation('session'),
) {
  const closable = await Effect.runPromise(Scope.make());
  await Effect.runPromise(
    build.pipe(
      Effect.provideService(PO_SERVER_SCOPE_CONTRACT, scope.service()),
      Effect.provideService(Scope.Scope, closable),
    ) as Effect.Effect<unknown, unknown>,
  );
  return { dispose: () => Effect.runPromise(Scope.close(closable, Exit.void)) };
}
type PoServiceRequirementOf = Effect.Services<ReturnType<typeof provideBrainSimulation>>;

describe('Brain API', () => {
  it('shares a live peer graph with code mode and never exposes it at broader mounts', async () => {
    const capability = { kind: 'skill', source: '@a/review', name: 'review-code' } as const;
    const self = { sessionId: 's', name: 'Caller', self: true, capabilities: { configured: [] } } as const;
    const specialist = {
      sessionId: 'specialist',
      name: 'Reviewer',
      coordinated: true,
      profile: { id: 'opaque', label: 'Review' },
      capabilities: { configured: [capability], applied: [capability] },
    } as const;
    let current: PoSessionPeerGraph | undefined = { peers: [self, specialist] };
    const peers = vi.fn(() => current);
    const service = createBrain({ scope: { snapshot: () => source('s', 'session') } });
    const namespace = createBrainNamespace({ sessionId: 's', service, peers, assertActive() {} });
    const brain = namespace.bind({ sessionId: 's', signal: new AbortController().signal, onDispose() {} }) as {
      graph(input: { kind: 'peers' }): Promise<BrainPeersGraph>;
      node(input: { id: string }): Promise<BrainNodeView[]>;
      related(input: { id: string; depth: 1 }): Promise<BrainRelated>;
    };
    const api = createBrainApi(service, undefined, undefined, undefined, peers);
    const fetchPeers = (scope: 'host' | 'workspace' | 'session') => {
      const mounted = mountPackageApi(api, { scope, sessionId: 's', cwd: '/repo' });
      return mounted.fetch(`${mounted.mountPath}/peers?sessionId=forged`);
    };
    expect((await fetchPeers('host')).status).toBe(404);
    expect((await fetchPeers('workspace')).status).toBe(404);
    expect(peers).not.toHaveBeenCalled();
    const response = await fetchPeers('session');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const graph = await brain.graph({ kind: 'peers' });
    expect(await response.json()).toEqual(graph);
    const id = graph.nodes.find((node) => node.label === capability.name)!.id;
    expect(graph.links).toEqual(
      expect.arrayContaining([
        { source: 'peer:specialist', target: 'peer:s', kinds: ['reports-to'] },
        { source: id, target: 'profile:opaque', kinds: ['configured-for'] },
        { source: id, target: 'peer:specialist', kinds: ['applied-in'] },
      ]),
    );
    expect((await brain.related({ id, depth: 1 })).related).toContainEqual(
      expect.objectContaining({
        sessionId: 'specialist',
      }),
    );
    current = { peers: [self, { ...specialist, capabilities: { configured: [capability] } }] };
    expect((await brain.graph({ kind: 'peers' })).links.some((link) => link.kinds.includes('applied-in'))).toBe(false);
    current = { peers: [self] };
    expect(await brain.node({ id: 'peer:specialist' })).toEqual([]);
    expect(await brain.related({ id: 'profile:opaque', depth: 1 })).toMatchObject({
      start: null,
      notFound: true,
      suggestions: [],
    });
    expect((await brain.graph({ kind: 'peers' })).layerStatus.peers).toBe('included');
    current = undefined;
    expect(await (await fetchPeers('session')).json()).toMatchObject({ layerStatus: { peers: 'unavailable' } });
  });
  it('owns separate default-off state on scoped roots, not HTTP handlers or ancestor scopes', async () => {
    const global = await PoServerScope.open('host');
    try {
      const workspace = await PoServerScope.open('workspace', global);
      const siblingWorkspace = await PoServerScope.open('workspace', global);
      const one = await PoServerScope.open('session', workspace);
      const snapshots = vi.spyOn(one, 'snapshot');
      const two = await PoServerScope.open('session', workspace);
      const unbound = await PoServerScope.open('session', workspace);
      // The workspace root also runs as a fallback in a standalone session, where it binds nothing.
      const fallback = await mountSimulation(unbound, Layer.build(workspaceRoot.layer));
      const handlers: ReturnType<PoApi['start']>[] = [];
      const providers = [];
      for (const scope of [global, workspace, siblingWorkspace, one, two, unbound]) {
        if (scope !== global && scope !== unbound) {
          // The workspace level binds through its root; a session's root runs the same provider.
          providers.push(
            await mountSimulation(
              scope,
              scope.level === 'workspace' ? Layer.build(workspaceRoot.layer) : provideBrainSimulation('session'),
            ),
          );
        }
        handlers.push(mountApi(scope).api.start({ scope: scope.level, onNotice() {} }));
      }
      const get = (index: number) => handlers[index]!.fetch(new Request('http://host/simulation'));
      const put = (index: number, enabled: boolean) =>
        handlers[index]!.fetch(
          new Request('http://host/simulation', {
            method: 'PUT',
            body: JSON.stringify({ enabled }),
          }),
        );
      expect((await get(0)).status).toBe(409);
      expect((await get(5)).status).toBe(409);
      await fallback.dispose();
      for (const index of [1, 2, 3, 4]) expect(await (await get(index)).json()).toEqual({ enabled: false });
      await put(1, true);
      expect(await (await get(3)).json()).toEqual({ enabled: false });
      await put(3, true);
      expect(await (await get(4)).json()).toEqual({ enabled: false });
      expect(await (await get(2)).json()).toEqual({ enabled: false });
      handlers[3]!.close();
      const handler = mountApi(one).api.start({ scope: 'session', onNotice() {} });
      expect(await (await handler.fetch(new Request('http://host/simulation'))).json()).toEqual({ enabled: true });
      await providers[2]!.dispose();
      expect((await handler.fetch(new Request('http://host/simulation'))).status).toBe(409);
      await mountSimulation(one);
      expect(await (await handler.fetch(new Request('http://host/simulation'))).json()).toEqual({ enabled: false });
      expect(snapshots).not.toHaveBeenCalled();
    } finally {
      await global.dispose();
    }
  });

  it('validates JSON and boolean boundaries and never mutates on invalid input', async () => {
    const state = createBrainSimulation('one');
    const handler = createBrainApi(
      createBrain({ scope: { snapshot: () => source('one', 'session') } }),
      () => state,
    ).start({ scope: 'session', onNotice() {} });
    for (const body of [
      '{',
      'null',
      '[]',
      '{}',
      '{"enabled":"true"}',
      '{"enabled":1}',
      '{"enabled":null}',
      '{"enabled":true,"extra":1}',
    ]) {
      expect((await handler.fetch(new Request('http://host/simulation', { method: 'PUT', body }))).status).toBe(400);
      expect(state.simulation()).toEqual({ enabled: false });
    }
    for (const enabled of [true, false]) {
      expect(
        await (
          await handler.fetch(
            new Request('http://host/simulation', { method: 'PUT', body: JSON.stringify({ enabled }) }),
          )
        ).json(),
      ).toEqual({ enabled });
    }
    expect((await handler.fetch(new Request('http://host/simulation', { method: 'POST' }))).status).toBe(405);
    const detached = state.simulation();
    detached.enabled = true;
    expect(state.simulation()).toEqual({ enabled: false });
    state.dispose();
    expect(() => handler.fetch(new Request('http://host/simulation'))).toThrow('disposed');
  });

  it('cancels oversized streaming simulation input before mutating state', async () => {
    const state = createBrainSimulation('one');
    const handler = createBrainApi(
      createBrain({ scope: { snapshot: () => source('one', 'session') } }),
      () => state,
    ).start({ scope: 'session', onNotice() {} });
    const cancel = vi.fn();
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(stream) {
          if (++pulls === 1) stream.enqueue(new TextEncoder().encode(' '.repeat(4096) + '{"enabled":true}'));
          else stream.close();
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    const request = new Request('http://host/simulation', { method: 'PUT', body, duplex: 'half' } as RequestInit);
    expect((await handler.fetch(request)).status).toBe(413);
    expect(cancel).toHaveBeenCalledOnce();
    expect(pulls).toBe(1);
    expect(state.simulation()).toEqual({ enabled: false });
  });

  it('guards abort, API close and state disposal during asynchronous PUT body reading', async () => {
    for (const boundary of ['abort', 'close', 'dispose'] as const) {
      const state = createBrainSimulation('one');
      const handler = createBrainApi(
        createBrain({ scope: { snapshot: () => source('one', 'session') } }),
        () => state,
      ).start({ scope: 'session', onNotice() {} });
      const controller = new AbortController();
      let stream!: ReadableStreamDefaultController<Uint8Array>;
      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          stream = c;
        },
        cancel,
      });
      const request = new Request('http://host/simulation', {
        method: 'PUT',
        signal: controller.signal,
        body,
        duplex: 'half',
      } as RequestInit);
      const pending = handler.fetch(request);
      if (boundary === 'abort') controller.abort();
      if (boundary === 'close') handler.close();
      if (boundary === 'dispose') state.dispose();
      if (boundary === 'dispose') {
        stream.enqueue(new TextEncoder().encode('{"enabled":true}'));
        stream.close();
      }
      await expect(pending).rejects.toThrow();
      if (boundary !== 'dispose') expect(cancel).toHaveBeenCalledOnce();
      if (boundary !== 'dispose') expect(state.simulation()).toEqual({ enabled: false });
    }
  });

  it('reads real exact-scope ancestry, isolates siblings and withdraws on provider disposal', async () => {
    const global = await PoServerScope.open('host');
    try {
      const workspace = await PoServerScope.open('workspace', global);
      const one = await PoServerScope.open('session', workspace);
      const two = await PoServerScope.open('session', workspace);
      const lifecycle = 'http://host/lifecycle';
      for (const scope of [global, workspace, one, two]) {
        const inspectLifecycle = vi.fn(() => ({ revision: 4, ready: true, hooks: [], activities: [] }));
        const fiber = mountApi(
          scope,
          scope !== two ? { agent: { inspectLifecycle } as unknown as BrainApiMount['agent'] } : {},
        );
        const handler = fiber.api.start({ scope: scope.level, onNotice() {} });
        const result = await handler.fetch(new Request(lifecycle));
        expect(result.status).toBe(scope.level === 'session' ? 200 : 404);
        if (scope.level === 'session') {
          expect(result.headers.get('cache-control')).toBe('no-store');
          expect(await result.json()).toMatchObject({
            revision: scope === one ? 4 : null,
            ready: scope === one,
            graph: { nodes: [], links: [] },
          });
          expect((await handler.fetch(new Request(lifecycle, { method: 'POST' }))).status).toBe(405);
          expect(() => handler.fetch(new Request(lifecycle, { signal: AbortSignal.abort() }))).toThrow();
        }
        expect(inspectLifecycle).toHaveBeenCalledTimes(scope === one ? 1 : 0);
        const response = await handler.fetch(new Request('http://host/services'));
        const services = (await response.json()) as BrainServicesSnapshot;
        expect(services.scope).toEqual(scope.snapshot().scope);
        expect(services.scopes).toEqual(scope.snapshot().scopes);
        if (scope === one) {
          expect(services.scopes).not.toContainEqual(two.snapshot().scope);
          // The generation closing mid-read aborts the read in flight.
          let closing: Promise<void> | undefined;
          inspectLifecycle.mockImplementationOnce(() => {
            closing = fiber.dispose();
            return { revision: 4, ready: true, hooks: [], activities: [] };
          });
          expect(() => handler.fetch(new Request(lifecycle))).toThrow('aborted');
          await closing;
        }
        await fiber.dispose();
        expect(() => handler.fetch(new Request('http://host/slots'))).toThrow('disposed');
        if (scope.level === 'session') expect(() => handler.fetch(new Request(lifecycle))).toThrow('disposed');
        handler.close();
        expect(() => handler.fetch(new Request(lifecycle))).toThrow('closed');
      }
    } finally {
      await global.dispose();
    }
  });
  it('uses the same service as the namespace and stays within each exact mount', async () => {
    for (const level of ['host', 'workspace', 'session'] as const) {
      const snapshot = source(`opaque-${level}`, level);
      const service = createBrain({ scope: { snapshot: () => snapshot } });
      const mounted = mountPackageApi(createBrainApi(service), { scope: level, sessionId: 's', cwd: '/repo' });
      const namespace = createBrainNamespace({ sessionId: 's', service, assertActive() {} });
      const members = namespace.bind({ sessionId: 's', signal: new AbortController().signal, onDispose() {} }) as {
        services(): Promise<BrainServicesSnapshot>;
      };
      const response = await mounted.fetch(`${mounted.mountPath}/services`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(await members.services());
      expect((await mounted.fetch(`${mounted.mountPath}/slots`)).status).toBe(200);
      expect((await mounted.fetch(`${mounted.mountPath}/elsewhere`)).status).toBe(404);
      mounted.close();
    }
  });

  it('does not leak sibling scope results and refuses closed handlers and aborted requests', async () => {
    const api = (id: string) =>
      createBrainApi(createBrain({ scope: { snapshot: () => source(id, 'session') } })).start({
        scope: 'session',
        onNotice() {},
      });
    const one = api('one');
    const two = api('two');
    const request = () => new Request('http://host/services');
    expect(await (await one.fetch(request())).json()).toMatchObject({ scope: { id: 'one' } });
    expect(await (await two.fetch(request())).json()).toMatchObject({ scope: { id: 'two' } });
    one.close();
    expect(() => one.fetch(request())).toThrow('closed');
    const controller = new AbortController();
    controller.abort();
    expect(() => two.fetch(new Request('http://host/slots', { signal: controller.signal }))).toThrow();
  });

  it('reads one prompt section only on request, refusing stale revisions, bad queries and non-session mounts', async () => {
    const global = await PoServerScope.open('host');
    try {
      const workspace = await PoServerScope.open('workspace', global);
      const session = await PoServerScope.open('session', workspace);
      const snapshot: PoHeadlessPromptSnapshot = {
        revision: 7,
        stage: 'effective',
        estimator: 'test',
        totalTokens: 3,
        sections: [{ key: 'core', placement: 'committed', fingerprint: 'f', tokens: 3, changed: false }],
        removed: [],
        contributions: [],
      };
      const readPromptText = vi.fn(() => 'You are Po.');
      const agent = { inspectPrompt: () => snapshot, readPromptText };
      for (const scope of [workspace, session]) {
        const fiber = mountApi(scope, { agent: agent as unknown as BrainApiMount['agent'] });
        const handler = fiber.api.start({ scope: scope.level, onNotice() {} });
        const read = (query: string) => handler.fetch(new Request(`http://host/prompt/text${query}`));
        if (scope === workspace) {
          expect((await read('?revision=7&section=core')).status).toBe(404);
          continue;
        }
        const response = await read('?revision=7&section=core');
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(await response.json()).toEqual({
          revision: 7,
          section: 'core',
          contribution: null,
          text: 'You are Po.',
        });
        expect(readPromptText).toHaveBeenCalledWith({ revision: 7, section: 'core' });
        expect((await read('?revision=6&section=core')).status).toBe(409);
        expect((await read('?revision=7&section=missing')).status).toBe(409);
        // A host failure stays a failure, never a conflict that echoes its message.
        readPromptText.mockImplementationOnce(() => {
          throw new Error('provider detail');
        });
        await expect(Promise.resolve().then(() => read('?revision=7&section=core'))).rejects.toThrow('provider detail');
        expect((await read('?section=core')).status).toBe(400);
        expect(
          (await handler.fetch(new Request('http://host/prompt/text?revision=7&section=core', { method: 'POST' })))
            .status,
        ).toBe(405);
        // The ordinary graph read never carries text.
        expect(JSON.stringify(await (await handler.fetch(new Request('http://host/prompt'))).json())).not.toContain(
          'You are Po.',
        );
        expect(readPromptText).toHaveBeenCalledTimes(2);
        await fiber.dispose();
        expect(() => read('?revision=7&section=core')).toThrow('disposed');
      }
    } finally {
      await global.dispose();
    }
  });

  it('serves GET /peers on session mounts matching code mode with status, drops revoked peers, and hides /peers on host and workspace mounts', async () => {
    let reachable = true;
    const peers = (): PoSessionPeerGraph => ({
      peers: [
        { sessionId: 's', name: 'Self', self: true, phase: 'turn', capabilities: { configured: [] } },
        ...(reachable
          ? [
              {
                sessionId: 'worker',
                name: 'Worker',
                phase: 'idle' as const,
                status: {
                  busy: true as const,
                  text: 'Reviewing billing retries',
                  expiresAt: '2026-12-06T04:00:00.000Z',
                },
                capabilities: { configured: [] },
              },
            ]
          : []),
      ],
    });
    const service = createBrain({ scope: { snapshot: () => source('s', 'session') } });
    const api = createBrainApi(service, undefined, undefined, undefined, peers);
    const sessionMount = mountPackageApi(api, { scope: 'session', sessionId: 's', cwd: '/repo' });
    const workspaceMount = mountPackageApi(api, { scope: 'workspace', cwd: '/repo' });
    const hostMount = mountPackageApi(api, { scope: 'host', cwd: '/repo' });
    const namespace = createBrainNamespace({ sessionId: 's', service, peers, assertActive() {} });
    const members = namespace.bind({ sessionId: 's', signal: new AbortController().signal, onDispose() {} }) as {
      graph(input: { kind: string }): Promise<unknown>;
    };
    try {
      const response = await sessionMount.fetch(`${sessionMount.mountPath}/peers`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { nodes: { id: string; status?: { busy?: true; text?: string } }[] };
      expect(body).toEqual(await members.graph({ kind: 'peers' }));
      expect(body.nodes.find((n) => n.id === 'peer:worker')?.status).toEqual({
        busy: true,
        text: 'Reviewing billing retries',
        expiresAt: '2026-12-06T04:00:00.000Z',
      });

      // Revoking the peer removes it and its status on the next read.
      reachable = false;
      const next = (await (await sessionMount.fetch(`${sessionMount.mountPath}/peers`)).json()) as {
        nodes: { id: string }[];
      };
      expect(next.nodes.find((n) => n.id === 'peer:worker')).toBeUndefined();

      // Host and workspace mounts do not serve /peers.
      expect((await workspaceMount.fetch(`${workspaceMount.mountPath}/peers`)).status).toBe(404);
      expect((await hostMount.fetch(`${hostMount.mountPath}/peers`)).status).toBe(404);
    } finally {
      sessionMount.close();
      workspaceMount.close();
      hostMount.close();
    }
  });
});

it('projects fresh remote identities in peers without importing remote authority or stale grants', async () => {
  const self = { sessionId: 's', name: 'Self', self: true, capabilities: { configured: [] } } as const;
  const discover = vi.fn(async () => [
    { sessionId: 'recipient/token', name: 'Guest', coordinator: true, profile: { label: 'private' } },
  ]);
  const directory = { discover };
  const scope = { resolve: () => directory } as unknown as PoServerScopeService;
  const peers = (signal: AbortSignal) => sessionPeerGraph(scope, 's', () => ({ peers: [self] }), signal);
  const service = createBrain({ scope: { snapshot: () => source('s', 'session') } });
  const namespace = createBrainNamespace({ sessionId: 's', service, peers, assertActive() {} });
  const brain = namespace.bind({ sessionId: 's', signal: new AbortController().signal, onDispose() {} }) as {
    graph(input: { kind: 'peers' }): Promise<BrainPeersGraph>;
  };
  const graph = await brain.graph({ kind: 'peers' });
  expect(graph.nodes.map((node) => node.id)).toEqual(['peer:s', 'peer:recipient/token']);
  expect(graph.links).toEqual([]);
  expect(JSON.stringify(graph)).not.toContain('private');
  discover.mockRejectedValueOnce(new Error('offline'));
  expect((await brain.graph({ kind: 'peers' })).nodes.map((node) => node.id)).toEqual(['peer:s']);
});
