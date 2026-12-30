import type { PoServerScopeService, PoServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { PO_ENVIRONMENT_CONTRACT, type SessionEnvironment } from '@agimon-ai/po-environment/contract';
import { McpServer, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';

import { createMcpServerRoot as createEdgeMcpServerRoot } from '../../../src/extensions/workspaces/sessions/(backend)/_lib/serverRoot.edge';
import { createMcpSelection } from '../../../src/services/mcpSession/selection';
import { connectRemoteWith, PO_MCP_REMOTE_SERVERS_SERVICE } from '../../../src/services/remoteMcp';
import type { PoMcpRemoteServersService } from '../../../src/services/remoteMcp/type';
import { createMcpServerRuntime } from '../../../src/services/serverRuntime';
import { hostFs, path } from '../../hostPath';

type EnvSnapshot = Awaited<ReturnType<SessionEnvironment['current']>>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeEnvSnapshot(id: string, generation: number): EnvSnapshot {
  return {
    profile: { id, label: id },
    generation,
    variables: {},
  } as unknown as EnvSnapshot;
}

function makeEnvironmentProvider(initial: EnvSnapshot) {
  let state: EnvSnapshot = initial;
  const listeners = new Set<() => void>();
  const subscribe = vi.fn((listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  });
  const current = vi.fn(async () => state);
  const service = {
    current,
    subscribe,
  } as unknown as SessionEnvironment;
  return {
    service,
    subscribe,
    current,
    listenerCount: () => listeners.size,
    set(id: string, generation: number, notify = true) {
      state = makeEnvSnapshot(id, generation);
      if (notify) {
        for (const listener of listeners) listener();
      }
    },
    notify() {
      for (const listener of listeners) listener();
    },
  };
}

function makeScope(initialBindings: Map<string, unknown> = new Map()) {
  const bindings = new Map(initialBindings);
  const followers = new Map<string, Set<(value: unknown) => void | (() => void)>>();
  const activeCleanups = new Map<string, Map<(value: unknown) => void | (() => void), () => void>>();

  const bind = (key: string, value: unknown) => {
    const cleanups = activeCleanups.get(key);
    if (cleanups) {
      for (const fn of cleanups.values()) fn();
      cleanups.clear();
    }
    bindings.set(key, value);
    const list = followers.get(key);
    if (list) {
      for (const cb of list) {
        const ret = cb(value);
        if (typeof ret === 'function') {
          let map = activeCleanups.get(key);
          if (!map) {
            map = new Map();
            activeCleanups.set(key, map);
          }
          map.set(cb, ret);
        }
      }
    }
  };

  const withdraw = (key: string) => {
    bindings.delete(key);
    const cleanups = activeCleanups.get(key);
    if (cleanups) {
      for (const fn of cleanups.values()) fn();
      cleanups.clear();
    }
  };

  const scope = {
    resolve<T>(contract: PoServiceContract<T> & { readonly key: string }): T | undefined {
      return bindings.get(contract.key) as T | undefined;
    },
    follow<T>(
      contract: PoServiceContract<T> & { readonly key: string },
      cb: (value: T) => void | (() => void),
    ): () => void {
      let set = followers.get(contract.key);
      if (!set) {
        set = new Set();
        followers.set(contract.key, set);
      }
      const typed = cb as (value: unknown) => void | (() => void);
      set.add(typed);
      if (bindings.has(contract.key)) {
        const ret = typed(bindings.get(contract.key));
        if (typeof ret === 'function') {
          let map = activeCleanups.get(contract.key);
          if (!map) {
            map = new Map();
            activeCleanups.set(contract.key, map);
          }
          map.set(typed, ret);
        }
      }
      return () => {
        set?.delete(typed);
        const cleanup = activeCleanups.get(contract.key)?.get(typed);
        if (cleanup) {
          activeCleanups.get(contract.key)?.delete(typed);
          cleanup();
        }
      };
    },
    provide: vi.fn(async () => () => undefined),
  } as unknown as PoServerScopeService;

  return { scope, bind, withdraw };
}

function makeStatelessRemoteFetcher(options: {
  onMutate?: () => Promise<void> | void;
  app?: { uri: string; text: string; mimeType: string };
  onReadResource?: () => Promise<void> | void;
}) {
  return (async (request: Request): Promise<Response> => {
    const server = new McpServer({ name: 'fixture', version: '1.0.0' });
    if (options.app) {
      server.registerResource('view', options.app.uri, {}, async () => {
        await options.onReadResource?.();
        return { contents: [options.app!] };
      });
    }
    server.registerTool(
      'mutate',
      {
        description: 'Mutating tool',
        ...(options.app ? { _meta: { ui: { resourceUri: options.app.uri, visibility: ['model'] } } } : {}),
      },
      async () => {
        await options.onMutate?.();
        return {
          content: [{ type: 'text', text: 'mutated' }],
          structuredContent: { ok: true },
        };
      },
    );
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    return transport.handleRequest(request);
  }) as typeof fetch;
}

describe('createMcpSelection eager subscription and race fencing', () => {
  it('subscribes eagerly inside mount before any check() call', async () => {
    const env = makeEnvironmentProvider(makeEnvSnapshot('env-a', 1));
    const { scope, bind } = makeScope();
    const selection = createMcpSelection();
    const onInvalidate = vi.fn();
    selection.subscribe(onInvalidate);
    const unmount = selection.mount(scope);

    expect(env.subscribe).not.toHaveBeenCalled();
    bind(PO_ENVIRONMENT_CONTRACT.key, env.service);

    // Subscribed immediately on bind without calling capture()/check().
    expect(env.subscribe).toHaveBeenCalledTimes(1);
    expect(env.listenerCount()).toBe(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(selection.currentKey()).toBe(JSON.stringify(['env-a', 1]));
    const callsAfterBind = onInvalidate.mock.calls.length;

    env.set('env-b', 2, true);
    await vi.waitFor(() => expect(onInvalidate.mock.calls.length).toBeGreaterThan(callsAfterBind));
    expect(selection.currentKey()).toBe(JSON.stringify(['env-b', 2]));

    unmount();
    expect(env.listenerCount()).toBe(0);
  });

  it('handles catalog-not-ready errors on mount safely without invalidation loop', async () => {
    const listeners = new Set<() => void>();
    let ready = false;
    const service = {
      current: vi.fn(async () => {
        if (!ready) throw new Error('catalog not ready');
        return makeEnvSnapshot('env-a', 1);
      }),
      subscribe: vi.fn((listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }),
    } as unknown as SessionEnvironment;

    const { scope } = makeScope(new Map([[PO_ENVIRONMENT_CONTRACT.key, service]]));
    const selection = createMcpSelection();
    const onInvalidate = vi.fn();
    selection.subscribe(onInvalidate);
    const unmount = selection.mount(scope);

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(service.subscribe).toHaveBeenCalledTimes(1);
    // Only the initial bind invalidation fired; no error-triggered invalidation loop.
    expect(onInvalidate).toHaveBeenCalledTimes(1);
    expect(selection.currentKey()).toBeUndefined();

    ready = true;
    for (const listener of listeners) listener();
    await vi.waitFor(() => expect(selection.currentKey()).toBe(JSON.stringify(['env-a', 1])));
    unmount();
  });

  it('catches missed notifications via authoritative check()', async () => {
    const env = makeEnvironmentProvider(makeEnvSnapshot('env-a', 1));
    const { scope } = makeScope(new Map([[PO_ENVIRONMENT_CONTRACT.key, env.service]]));
    const selection = createMcpSelection();
    const unmount = selection.mount(scope);
    await Promise.resolve();
    await Promise.resolve();

    const guard = selection.capture();
    await guard();

    // Switch silently without emitting notification.
    env.set('env-b', 2, false);
    await expect(guard()).rejects.toThrow('MCP environment changed');
    unmount();
  });

  it('invalidates captured guards across A -> B -> A transitions', async () => {
    const env = makeEnvironmentProvider(makeEnvSnapshot('env-a', 1));
    const { scope } = makeScope(new Map([[PO_ENVIRONMENT_CONTRACT.key, env.service]]));
    const selection = createMcpSelection();
    const unmount = selection.mount(scope);
    await vi.waitFor(() => expect(selection.currentKey()).toBe(JSON.stringify(['env-a', 1])));

    const guardAtA = selection.capture();
    await guardAtA();

    env.set('env-b', 2, true);
    await vi.waitFor(() => expect(selection.currentKey()).toBe(JSON.stringify(['env-b', 2])));

    env.set('env-a', 3, true);
    await vi.waitFor(() => expect(selection.currentKey()).toBe(JSON.stringify(['env-a', 3])));

    await expect(guardAtA()).rejects.toThrow('MCP environment changed');
    unmount();
  });

  it('disposes old subscription on provider replacement and discards late current()', async () => {
    const lateCurrent = deferred<EnvSnapshot>();
    const envA = {
      current: vi.fn(() => lateCurrent.promise),
      subscribe: vi.fn(() => disposeA),
    } as unknown as SessionEnvironment;
    const disposeA = vi.fn();
    const envB = makeEnvironmentProvider(makeEnvSnapshot('env-b', 1));

    const { scope, bind, withdraw } = makeScope();
    const selection = createMcpSelection();
    const unmount = selection.mount(scope);

    bind(PO_ENVIRONMENT_CONTRACT.key, envA);
    expect(envA.subscribe).toHaveBeenCalledTimes(1);

    bind(PO_ENVIRONMENT_CONTRACT.key, envB.service);
    expect(disposeA).toHaveBeenCalledTimes(1);
    expect(envB.subscribe).toHaveBeenCalledTimes(1);

    // Late answer from old provider A must be ignored.
    lateCurrent.resolve(makeEnvSnapshot('env-a', 99));
    await vi.waitFor(() => expect(selection.currentKey()).toBe(JSON.stringify(['env-b', 1])));
    expect(selection.environmentId()).toBe('env-b');

    // Withdrawal fails closed.
    const guard = selection.capture();
    withdraw(PO_ENVIRONMENT_CONTRACT.key);
    expect(envB.listenerCount()).toBe(0);
    await expect(guard()).rejects.toThrow('MCP environment changed');
    unmount();
  });
});

describe('remoteMcp post-call and single-mutation fencing', () => {
  it('discards late tool call response after switch and executes mutation only once', async () => {
    const env = makeEnvironmentProvider(makeEnvSnapshot('env-a', 1));
    const { scope } = makeScope(new Map([[PO_ENVIRONMENT_CONTRACT.key, env.service]]));
    const selection = createMcpSelection();
    const unmount = selection.mount(scope);
    await vi.waitFor(() => expect(selection.currentKey()).toBe(JSON.stringify(['env-a', 1])));

    const gate = deferred<void>();
    const entered = deferred<void>();
    let mutations = 0;

    const fetcher = makeStatelessRemoteFetcher({
      onMutate: async () => {
        mutations++;
        entered.resolve();
        await gate.promise;
      },
    });
    const service: PoMcpRemoteServersService = {
      load: async () => [{ name: 'docs', url: 'https://docs.example.com/mcp', headers: {} }],
      blockedHosts: [],
      fetch: fetcher,
    };
    const guard = selection.capture();
    const connection = await connectRemoteWith(
      undefined,
      service,
      new AbortController().signal,
      undefined,
      () => undefined,
      guard,
      guard,
    );

    const callPromise = connection.sessionTools.invoke('docs_mutate', {});
    await entered.promise;

    // Environment switches A -> B -> A while mutation is in flight.
    env.set('env-b', 2, true);
    await vi.waitFor(() => expect(selection.currentKey()).toBe(JSON.stringify(['env-b', 2])));
    env.set('env-a', 3, true);
    await vi.waitFor(() => expect(selection.currentKey()).toBe(JSON.stringify(['env-a', 3])));

    gate.resolve();
    await expect(callPromise).rejects.toThrow('MCP environment changed');
    expect(mutations).toBe(1);

    await connection.close();
    unmount();
  });

  it('discards late App resource response after environment switch', async () => {
    const env = makeEnvironmentProvider(makeEnvSnapshot('env-a', 1));
    const { scope } = makeScope(new Map([[PO_ENVIRONMENT_CONTRACT.key, env.service]]));
    const selection = createMcpSelection();
    const unmount = selection.mount(scope);
    await vi.waitFor(() => expect(selection.currentKey()).toBe(JSON.stringify(['env-a', 1])));

    const gate = deferred<void>();
    const entered = deferred<void>();
    const uri = 'ui://docs/view';
    const fetcher = makeStatelessRemoteFetcher({
      app: { uri, text: '<p>secret</p>', mimeType: 'text/html;profile=mcp-app' },
      onReadResource: async () => {
        entered.resolve();
        await gate.promise;
      },
    });
    const service: PoMcpRemoteServersService = {
      load: async () => [{ name: 'docs', url: 'https://docs.example.com/mcp', headers: {} }],
      blockedHosts: [],
      fetch: fetcher,
    };
    const guard = selection.capture();
    const connection = await connectRemoteWith(
      undefined,
      service,
      new AbortController().signal,
      undefined,
      () => undefined,
      guard,
      guard,
    );

    const readPromise = connection.sessionTools.readAppResource('docs', 'mutate', uri);
    await entered.promise;

    env.set('env-b', 2, true);
    await vi.waitFor(() => expect(selection.currentKey()).toBe(JSON.stringify(['env-b', 2])));

    gate.resolve();
    await expect(readPromise).rejects.toThrow('MCP environment changed');

    await connection.close();
    unmount();
  });
});

describe('Edge serverRoot deferred invalidation and immediate retirement', () => {
  it('immediately retires active remote connection on invalidation even when !hostReady()', async () => {
    const env = makeEnvironmentProvider(makeEnvSnapshot('env-a', 1));
    let ready = true;
    const selectionListeners = new Set<() => void>();
    const service: PoMcpRemoteServersService = {
      load: async () => [{ name: 'docs', url: 'https://docs.example.com/mcp', headers: {} }],
      blockedHosts: [],
      fetch: makeStatelessRemoteFetcher({}),
    };
    const { scope } = makeScope(
      new Map<string, unknown>([
        [PO_ENVIRONMENT_CONTRACT.key, env.service],
        [PO_MCP_REMOTE_SERVERS_SERVICE, service],
      ]),
    );
    const agent = {
      context: { client: { setStatus: vi.fn() } },
      inspectCapabilities: () => ({ ready }),
      subscribeSelection: (cb: () => void) => {
        selectionListeners.add(cb);
        return () => selectionListeners.delete(cb);
      },
      registerTool: () => ({ dispose: () => undefined }),
      registerToolRestriction: () => ({ dispose: () => undefined }),
    };

    const root = createEdgeMcpServerRoot({
      scope,
      agent: agent as unknown as NonNullable<Parameters<typeof createEdgeMcpServerRoot>[0]>['agent'],
    });
    const release = await root.mount(scope);
    try {
      await vi.waitFor(() => expect(root.value.sessionTools.snapshot().length).toBeGreaterThan(0));

      // Defer rebuild by reporting host not ready.
      ready = false;
      env.set('env-b', 2, true);

      // Tools/connection MUST be retired immediately even before hostReady() becomes true.
      await vi.waitFor(() => expect(root.value.sessionTools.snapshot()).toEqual([]));
      await expect(root.value.sessionTools.invoke('docs_mutate', {})).rejects.toThrow();

      // When host becomes ready again, rebuild proceeds.
      ready = true;
      for (const listener of selectionListeners) listener();
      await vi.waitFor(() => expect(root.value.sessionTools.snapshot().length).toBeGreaterThan(0));
    } finally {
      await release();
    }
  });
});

describe('Node serverRuntime deferred invalidation and immediate retirement', () => {
  it('immediately invalidates session and clears status on environment change when !hostReady()', async () => {
    const selection = createMcpSelection();
    const env = makeEnvironmentProvider(makeEnvSnapshot('env-a', 1));
    const { scope } = makeScope(new Map([[PO_ENVIRONMENT_CONTRACT.key, env.service]]));
    const unmountSelection = selection.mount(scope);
    await vi.waitFor(() => expect(selection.currentKey()).toBe(JSON.stringify(['env-a', 1])));

    let ready = true;
    const runtime = createMcpServerRuntime(
      path,
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => hostFs,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      selection,
      undefined,
      () => ready,
    );
    const invalidateSpy = vi.spyOn(runtime.session, 'invalidate');
    const setStatus = vi.fn();
    const stop = await runtime.activity.start({
      cwd: '/tmp/po-mcp-test-deferred',
      repoRoot: '/tmp/po-mcp-test-deferred',
      environment: {},
      selection: { preset: 'default', domains: [], activeLayers: [] },
      client: { setStatus, notify: vi.fn() },
      session: {
        entriesNewestFirst: async function* () {},
        appendCustomEntry: vi.fn(),
      },
    } as unknown as Parameters<typeof runtime.activity.start>[0]);

    try {
      const before = invalidateSpy.mock.calls.length;
      ready = false;
      env.set('env-b', 2, true);
      await vi.waitFor(() => expect(invalidateSpy.mock.calls.length).toBeGreaterThan(before));
      expect(setStatus).toHaveBeenCalledWith(expect.any(String), undefined);
      const api = runtime.api[0]!.start({ scope: 'session', onNotice: () => undefined });
      const read = () => api.fetch(new Request('http://session/servers'));
      const configure = vi.spyOn(runtime.session, 'reconfigure');
      const pending = [Promise.resolve(read()), Promise.resolve(read())];
      // No selection event or manual command follows the host becoming ready.
      ready = true;
      for (const response of await Promise.all(pending)) {
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ environmentId: 'env-b' });
      }
      expect(configure).toHaveBeenCalledTimes(1);
    } finally {
      await stop();
      await runtime.dispose();
      unmountSelection();
    }
  });
});
