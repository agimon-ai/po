import fs from 'node:fs';
import os from 'node:os';

import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { McpServer, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import { Effect, Exit, Path } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildMcpHostRoot } from '../../../src/extensions/(backend)/_lib/hostRoot.edge';
import {
  buildMcpServerRoot,
  createMcpServerRoot,
  type McpServerRootContext,
} from '../../../src/extensions/workspaces/sessions/(backend)/_lib/serverRoot.edge';
import { PO_MCP_REMOTE_SERVERS_SERVICE } from '../../../src/services/remoteMcp';
import type { PoMcpRemoteServer, PoMcpRemoteServersService } from '../../../src/services/remoteMcp/type';
import { readSavedMcpState } from '../../../src/services/savedMcpState';
import { WorkspaceEngine, createMcpEngine } from '../../../src/services/workspaceEngine';
import { path } from '../../hostPath';

const DOCS: PoMcpRemoteServer = { name: 'docs', url: 'https://docs.example.com/mcp', headers: {} };
const CRM: PoMcpRemoteServer = { name: 'crm', url: 'https://crm.example.com/mcp', headers: {} };
const TOOLS: Record<string, readonly string[]> = {
  'docs.example.com': ['wipe', 'peek'],
  'crm.example.com': ['lookup'],
};
const directories: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

/** In-process URL MCP servers: `wipe` carries no annotations, so it is destructive by the spec's default. */
const fetcher = (async (request: Request): Promise<Response> => {
  const server = new McpServer({ name: 'fixture', version: '1.0.0' });
  for (const name of TOOLS[new URL(request.url).host] ?? []) {
    server.registerTool(
      name,
      name === 'peek' ? { annotations: { readOnlyHint: true } } : { description: `${name} tool` },
      async () => ({ content: [{ type: 'text', text: name }] }),
    );
  }
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return transport.handleRequest(request);
}) as typeof fetch;

function hostService(overrides: Partial<PoMcpRemoteServersService> = {}): PoMcpRemoteServersService {
  return { load: async () => [DOCS], blockedHosts: [], fetch: fetcher, ...overrides };
}

/** A host that can say "saved settings changed", as the Worker's owner adapter does. */
function changing(base: Partial<PoMcpRemoteServersService> = {}) {
  const listeners = new Set<() => void>();
  const unsubscribe = vi.fn();
  const service = hostService({
    ...base,
    onChange: (listener) => {
      listeners.add(listener);
      return () => {
        unsubscribe();
        listeners.delete(listener);
      };
    },
  });
  return { service, fire: () => listeners.forEach((listener) => listener()), listeners, unsubscribe };
}

/** Mounts the real edge session root over a fake plugin scope, as the session root's build does. */
function mountSession(
  service?: PoMcpRemoteServersService,
  invocation?: McpServerRootContext['invocation'],
  agent: Record<string, unknown> = {},
) {
  const parameters = new Map<string, unknown>();
  const host = {
    ...agent,
    registerTool: (tool: { name: string; parameters: unknown }) => {
      parameters.set(tool.name, tool.parameters);
      return { dispose: () => void parameters.delete(tool.name) };
    },
  };
  const bindings = new Map<string, unknown>();
  const resolve = (contract: { name: string }) =>
    contract.name === PO_MCP_REMOTE_SERVERS_SERVICE ? service : bindings.get(contract.name);
  const scope = {
    provide: async (contract: { name: string }, value: unknown) => {
      bindings.set(contract.name, value);
      return async () => {
        bindings.delete(contract.name);
      };
    },
    resolve,
    follow: (contract: { name: string }, attach: (value: unknown) => unknown) => {
      const value = resolve(contract);
      if (value === undefined) return () => undefined;
      const cleanup = attach(value);
      return () => {
        if (typeof cleanup === 'function') cleanup();
      };
    },
  } as unknown as PoServerScopeService;
  const root = createMcpServerRoot({ agent: host as never, scope, invocation });
  const mounted = root.mount(scope);
  const dispose = async () => {
    await (
      await mounted
    )();
    await root.onDispose();
  };
  cleanups.push(dispose);
  const { sessionTools } = root.value;
  const approval = sessionTools.approval!;
  const notify = vi.fn(async () => undefined);
  return {
    privateConnections: () => root.value.privateConnections,
    appMethods: root.value.appMethods,
    approval,
    dispose,
    parameters,
    serversResponse: () => root.value.api[0]!.start({} as never).fetch(new Request('https://po.test/servers')),
    get live() {
      return new Set(parameters.keys());
    },
    names: () =>
      sessionTools
        .project()
        .map((tool) => tool.name)
        .sort(),
    tool: (name: string) => sessionTools.project().find((tool) => tool.name === name),
    status: async () => {
      notify.mockClear();
      await root.value.commands[0]!.execute('', { client: { notify } } as never);
      return (notify.mock.calls[0] as unknown as [{ body: string }])[0].body;
    },
  };
}

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
};

/** Lets any read already answered finish, for assertions that something did not change. */
const settle = () => new Promise<void>((done) => setTimeout(done, 25));

describe('the edge session root and the host’s saved approval', () => {
  it('releases the remote follower on interruption after acquisition', async () => {
    const stop = vi.fn();
    const follow = vi.fn(() => stop);
    const scope = { follow, resolve: () => undefined } as unknown as PoServerScopeService;
    const controller = new AbortController();
    const mounted = Effect.runPromiseExit(
      Effect.scoped(Effect.flatMap(buildMcpServerRoot, () => Effect.never)).pipe(
        Effect.provideService(WorkspaceEngine, createMcpEngine()),
        Effect.provideService(PoInvocation, { runExit: Effect.runPromiseExit }),
        Effect.provideService(PO_SERVER_SCOPE_CONTRACT, scope),
        Effect.provideService(PO_SERVER_HOST_CONTRACT, { context: {} } as never),
      ),
      { signal: controller.signal },
    );
    try {
      await vi.waitFor(() => expect(follow).toHaveBeenCalled());
    } finally {
      controller.abort();
    }
    expect(Exit.isFailure(await mounted)).toBe(true);
    expect(stop).toHaveBeenCalledTimes(follow.mock.calls.length);
  });
  it('closes private connections if follow registration fails', async () => {
    const root = createMcpServerRoot();
    const failure = new Error('Registration refused');
    const dispose = vi.spyOn(root.value.privateConnections, 'dispose');
    const scope = {
      follow: () => {
        throw failure;
      },
    } as unknown as PoServerScopeService;
    try {
      await expect(root.mount(scope)).rejects.toBe(failure);
      expect(dispose).toHaveBeenCalledOnce();
    } finally {
      await root.onDispose();
    }
  });
  it('offers the private service without a host gate, but refuses private connects', async () => {
    const session = mountSession();
    expect(session.privateConnections()).toBeDefined();
    expect(session.appMethods.length).toBeGreaterThan(0);
    await expect(
      session
        .privateConnections()
        .connect({ owner: '@example/private', url: DOCS.url, lifetime: new AbortController().signal }),
    ).rejects.toThrow('not enabled');
    expect(session.names()).toEqual([]);
  });

  it('private discovery uses the host fetch without publishing private definitions or loading saved servers again', async () => {
    const load = vi.fn(async () => []);
    const session = mountSession(hostService({ load }));
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    const connections = session.privateConnections();
    const connection = await connections.connect({
      owner: '@example/private',
      url: DOCS.url,
      lifetime: new AbortController().signal,
    });
    expect((await connection.listTools()).map((tool) => tool.name)).toEqual(['wipe', 'peek']);
    expect(session.names()).toEqual([]);
    expect(session.live.size).toBe(0);
    expect(load).toHaveBeenCalledOnce();
    await session.dispose();
    await expect(connection.listTools()).rejects.toThrow();
  });

  it('runs destructive tools without asking when the host saved approval', async () => {
    const loadAutoApprove = vi.fn(async () => true);
    const session = mountSession(hostService({ loadAutoApprove }));

    await vi.waitFor(() => expect(session.names()).toEqual(['docs_peek', 'docs_wipe']));
    await vi.waitFor(() => expect(session.approval.autoApproved()).toBe(true));

    expect(session.approval.hostAutoApprove()).toBe(true);
    expect(session.approval.sessionAutoApprove()).toBe(false);
    expect(session.tool('docs_wipe')?.approval?.applies?.({})).toBe(false);
    expect(loadAutoApprove).toHaveBeenCalledOnce();
  });

  it('asks while the saved setting loads, then stops asking once the host answers true', async () => {
    const answer = deferred<boolean>();
    const session = mountSession(hostService({ loadAutoApprove: () => answer.promise }));

    await vi.waitFor(() => expect(session.names()).toContain('docs_wipe'));
    expect(session.approval.autoApproved()).toBe(false);
    expect(session.tool('docs_wipe')?.approval?.applies?.({})).toBe(true);

    answer.resolve(true);
    await vi.waitFor(() => expect(session.approval.autoApproved()).toBe(true));
  });

  it('asks when the host saved approval off', async () => {
    const session = mountSession(hostService({ loadAutoApprove: async () => false }));

    await vi.waitFor(() => expect(session.names()).toContain('docs_wipe'));
    await settle();

    expect(session.approval.autoApproved()).toBe(false);
    expect(session.tool('docs_wipe')?.approval?.applies?.({})).toBe(true);
  });

  it.each([
    ['rejects', async () => Promise.reject(new Error('owner unavailable'))],
    ['answers a truthy string', async () => 'yes' as unknown as boolean],
    ['answers an object', async () => ({}) as unknown as boolean],
    ['answers a number', async () => 1 as unknown as boolean],
    [
      'throws before returning a promise',
      () => {
        throw new Error('adapter bug');
      },
    ],
  ])('keeps asking when the host %s, never treating the answer as approval', async (_name, loadAutoApprove) => {
    const session = mountSession(hostService({ loadAutoApprove: loadAutoApprove as () => Promise<boolean> }));

    await vi.waitFor(() => expect(session.names()).toContain('docs_wipe'));
    await settle();

    expect(session.approval.autoApproved()).toBe(false);
    expect(session.tool('docs_wipe')?.approval?.applies?.({})).toBe(true);
  });

  it('says why approval could not load, so asking is explained rather than silent', async () => {
    const session = mountSession(
      hostService({ loadAutoApprove: async () => Promise.reject(new Error('owner unavailable')) }),
    );

    await vi.waitFor(async () => {
      const status = await session.status();
      expect(status).toContain('Connected: docs.');
      expect(status).toContain('Saved MCP approval could not load, so destructive tools ask: owner unavailable');
    });
  });

  it('keeps asking on a host that saves no approval, and lists its servers as before', async () => {
    const session = mountSession(hostService());

    await vi.waitFor(() => expect(session.names()).toContain('docs_wipe'));
    await settle();

    expect(session.approval.autoApproved()).toBe(false);
    expect(await session.status()).toBe('Connected: docs.');
  });
});

describe('the edge session root when the host reports saved settings changed', () => {
  it('publishes equivalent then changed same-name schemas to the edge host across reloads', async () => {
    let type = 'string';
    const host = changing({
      fetch: async (input, init) => {
        const response = await fetcher(input, init);
        if (!response.headers.get('content-type')?.includes('application/json')) return response;
        const body = (await response.json()) as { result?: { tools?: { name: string; inputSchema: unknown }[] } };
        const peek = body.result?.tools?.find((tool) => tool.name === 'peek');
        if (peek) peek.inputSchema = { type: 'object', properties: { id: { type } } };
        return Response.json(body, { status: response.status, headers: response.headers });
      },
    });
    const session = mountSession(host.service);
    const schema = () => session.parameters.get('docs_peek');
    await vi.waitFor(() => expect(schema()).toMatchObject({ properties: { id: { type: 'string' } } }));
    const initial = JSON.stringify(schema());
    host.fire();
    expect(schema()).toBeUndefined();
    await vi.waitFor(() => expect(JSON.stringify(schema())).toBe(initial));
    type = 'integer';
    host.fire();
    await vi.waitFor(() => expect(schema()).toMatchObject({ properties: { id: { type: 'integer' } } }));
    await session.dispose();
    expect(session.parameters.size).toBe(0);
  });

  it('mounts directly but cannot start a reload after invocation retirement', async () => {
    const load = vi.fn(async () => []);
    const host = changing({ load, loadAutoApprove: async () => true });
    const runExit = vi.fn(async () => Exit.interrupt());
    const session = mountSession(host.service, { runExit });
    await vi.waitFor(() => expect(session.approval.autoApproved()).toBe(true));
    expect(runExit).not.toHaveBeenCalled();
    host.fire();
    expect(session.approval.autoApproved()).toBe(false);
    await settle();
    expect(runExit).toHaveBeenCalled();
    expect(load).toHaveBeenCalledOnce();
    expect(session.approval.autoApproved()).toBe(false);
  });

  it('asks again at once, then follows the new saved approval, including a revocation', async () => {
    let saved = deferred<boolean>();
    saved.resolve(true);
    const host = changing({ loadAutoApprove: () => saved.promise });
    const session = mountSession(host.service);
    await vi.waitFor(() => expect(session.approval.autoApproved()).toBe(true));

    // The new read is still in flight: the old `true` may already be revoked, so nothing is skipped meanwhile.
    saved = deferred<boolean>();
    host.fire();
    expect(session.approval.autoApproved()).toBe(false);
    saved.resolve(true);
    await vi.waitFor(() => expect(session.approval.autoApproved()).toBe(true));

    saved = deferred<boolean>();
    saved.resolve(false);
    host.fire();
    await settle();
    expect(session.approval.autoApproved()).toBe(false);
  });

  it('keeps asking when the read after a change fails, instead of keeping the stale approval', async () => {
    let answer: () => Promise<boolean> = async () => true;
    const host = changing({ loadAutoApprove: () => answer() });
    const session = mountSession(host.service);
    await vi.waitFor(() => expect(session.approval.autoApproved()).toBe(true));

    answer = async () => Promise.reject(new Error('owner unavailable'));
    host.fire();
    await settle();

    expect(session.approval.autoApproved()).toBe(false);
    expect(session.tool('docs_wipe')?.approval?.applies?.({})).toBe(true);
    expect(await session.status()).toContain('owner unavailable');
  });

  it('reconnects with the saved servers: a removed server leaves, an added one arrives', async () => {
    let servers: readonly PoMcpRemoteServer[] = [DOCS, CRM];
    const load = vi.fn(async () => servers);
    const host = changing({ load });
    const session = mountSession(host.service);
    await vi.waitFor(() => expect(session.names()).toEqual(['crm_lookup', 'docs_peek', 'docs_wipe']));
    expect([...session.live].sort()).toEqual(['crm_lookup', 'docs_peek', 'docs_wipe']);

    servers = [CRM];
    host.fire();
    await vi.waitFor(() => expect(session.names()).toEqual(['crm_lookup']));
    expect([...session.live]).toEqual(['crm_lookup']);

    servers = [DOCS, CRM];
    host.fire();
    await vi.waitFor(() => expect(session.names()).toEqual(['crm_lookup', 'docs_peek', 'docs_wipe']));
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('drops every server when the reload cannot read the saved list, and says so', async () => {
    let load: () => Promise<readonly PoMcpRemoteServer[]> = async () => [DOCS];
    const host = changing({ load: () => load() });
    const session = mountSession(host.service);
    await vi.waitFor(() => expect(session.names()).toContain('docs_wipe'));

    load = async () => Promise.reject(new Error('owner unavailable'));
    host.fire();

    // The old servers leave as soon as the change arrives; the status then says why nothing came back.
    await vi.waitFor(async () =>
      expect(await session.status()).toContain('Remote MCP servers could not load: owner unavailable'),
    );
    expect(session.names()).toEqual([]);
    expect(session.live.size).toBe(0);
  });

  it('keeps only the latest reload when changes arrive faster than a read answers', async () => {
    const stale = deferred<readonly PoMcpRemoteServer[]>();
    const calls: AbortSignal[] = [];
    let step = 0;
    const host = changing({
      load: async (signal) => {
        calls.push(signal);
        step += 1;
        if (step === 1) return [DOCS];
        return step === 2 ? stale.promise : [CRM];
      },
    });
    const session = mountSession(host.service);
    await vi.waitFor(() => expect(session.names()).toContain('docs_wipe'));

    host.fire();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    host.fire();
    await vi.waitFor(() => expect(session.names()).toEqual(['crm_lookup']));
    expect(calls[1]!.aborted).toBe(true);

    // The superseded read answers late with the old list; it must not replace the newer connection.
    stale.resolve([DOCS]);
    await settle();
    expect(session.names()).toEqual(['crm_lookup']);
    expect([...session.live]).toEqual(['crm_lookup']);
  });

  it('drops the late approval of a superseded read instead of lifting the prompt with it', async () => {
    const first = deferred<boolean>();
    let calls = 0;
    const host = changing({
      loadAutoApprove: async () => {
        calls += 1;
        return calls === 1 ? first.promise : false;
      },
    });
    const session = mountSession(host.service);
    await vi.waitFor(() => expect(calls).toBe(1));

    host.fire();
    await vi.waitFor(() => expect(calls).toBe(2));
    await settle();
    // The first read was revoked meanwhile; its stale `true` arrives after the newer read already answered false.
    first.resolve(true);
    await settle();

    expect(session.approval.autoApproved()).toBe(false);
    await vi.waitFor(() => expect(session.names()).toContain('docs_wipe'));
    expect(session.tool('docs_wipe')?.approval?.applies?.({})).toBe(true);
  });

  it('ignores a superseded read that fails late, so a stale error never replaces the newer status', async () => {
    const stale = deferred<readonly PoMcpRemoteServer[]>();
    let calls = 0;
    const host = changing({
      load: async () => {
        calls += 1;
        return calls === 1 ? stale.promise : [CRM];
      },
    });
    const session = mountSession(host.service);
    await vi.waitFor(() => expect(calls).toBe(1));

    host.fire();
    await vi.waitFor(() => expect(session.names()).toEqual(['crm_lookup']));
    stale.reject(new Error('owner unavailable'));
    await settle();

    expect(await session.status()).toBe('Connected: crm.');
    expect(session.names()).toEqual(['crm_lookup']);
  });

  it('tells approval listeners when the saved setting lifts or lowers the prompt, until they unsubscribe', async () => {
    let answer = true;
    const host = changing({ loadAutoApprove: async () => answer });
    const session = mountSession(host.service);
    const heard = vi.fn();
    const stop = session.approval.onChange(heard);
    await vi.waitFor(() => expect(session.approval.autoApproved()).toBe(true));
    expect(heard).toHaveBeenCalledTimes(1);

    // Lowers the moment the change arrives; the read that answers false after it changes nothing more.
    answer = false;
    host.fire();
    await settle();
    expect(session.approval.autoApproved()).toBe(false);
    expect(heard).toHaveBeenCalledTimes(2);

    stop();
    answer = true;
    host.fire();
    await vi.waitFor(() => expect(session.approval.autoApproved()).toBe(true));
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it('stops listening and releases everything when the session ends', async () => {
    const load = vi.fn(async () => [DOCS]);
    const host = changing({ load, loadAutoApprove: async () => true });
    const session = mountSession(host.service);
    await vi.waitFor(() => expect(session.approval.autoApproved()).toBe(true));

    await session.dispose();

    expect(host.unsubscribe).toHaveBeenCalledOnce();
    expect(host.listeners.size).toBe(0);
    expect(session.live.size).toBe(0);
    expect(session.approval.autoApproved()).toBe(false);
    const calls = load.mock.calls.length;
    host.fire();
    await settle();
    expect(load).toHaveBeenCalledTimes(calls);
  });
});

/** The settings the Settings page saves, followed all the way into a session through the package's own pieces. */
describe('settings saved through the edge hub API', () => {
  function owner() {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-mcp-edge-session-'));
    directories.push(home);
    const hostFs = createNodePlatform().env(home);
    const buildRoot = () =>
      Effect.runPromise(
        buildMcpHostRoot.pipe(
          Effect.provideService(Path.Path, path),
          Effect.provideService(PO_SERVER_HOST_CONTRACT, { scope: 'host' } as never),
          Effect.provideService(PO_SERVER_SCOPE_CONTRACT, {
            resolve: (contract: unknown) => (contract === PO_FS_CONTRACT ? hostFs : undefined),
          } as never),
        ),
      );
    const location = { homeDirectory: home, environment: {} };
    const listeners = new Set<() => void>();
    const adapter: PoMcpRemoteServersService = {
      blockedHosts: [],
      fetch: fetcher,
      load: async () => (await readSavedMcpState(hostFs, location, path)).servers,
      loadAutoApprove: async () => (await readSavedMcpState(hostFs, location, path)).autoApproveDestructiveTools,
      onChange: (listener) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    };
    return { buildRoot, location, adapter, notifySessions: () => listeners.forEach((listener) => listener()) };
  }

  it('reach a session, and a removal or revocation reaches it after the host reports the change', async () => {
    const { buildRoot, location, adapter, notifySessions } = owner();
    const root = { value: await buildRoot() };
    const handler = root.value.hubApi!.start({ scope: 'host', onNotice: () => undefined, ...location });
    const send = (method: string, route: string, body?: unknown) =>
      handler.fetch(
        new Request(`http://po.test${route}`, {
          method,
          ...(body === undefined
            ? {}
            : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
        }),
      );
    expect(
      (await send('POST', '/servers', { scope: 'host', name: 'docs', entry: { type: 'http', url: DOCS.url } })).status,
    ).toBe(201);
    expect((await send('PUT', '/settings', { autoApproveDestructiveTools: true })).status).toBe(200);

    const session = mountSession(adapter);
    await vi.waitFor(() => expect(session.names()).toEqual(['docs_peek', 'docs_wipe']));
    await vi.waitFor(() => expect(session.approval.autoApproved()).toBe(true));

    const listed = (await (await send('GET', '/servers/host')).json()) as {
      servers: Array<{ name: string; management: { revision: string } }>;
    };
    const revision = listed.servers.find((server) => server.name === 'docs')!.management.revision;
    const removed = await send('DELETE', '/servers', { scope: 'host', name: 'docs', revision });
    expect(removed.status).toBe(200);
    expect((await send('PUT', '/settings', { autoApproveDestructiveTools: false })).status).toBe(200);
    // Saved, but no session has been told yet: it keeps what it connected with until the host reports a change.
    expect(session.names()).toEqual(['docs_peek', 'docs_wipe']);

    notifySessions();
    await vi.waitFor(() => expect(session.names()).toEqual([]));
    expect(session.approval.autoApproved()).toBe(false);
    handler.close();
  });
});

describe('the edge session root before the host applies the selection', () => {
  it('reads remote servers only after the selection is applied', async () => {
    const readiness = { ready: false };
    const selectionListeners = new Set<() => void>();
    const stopSelection = vi.fn();
    const load = vi.fn(async () => [DOCS]);
    const { service, fire } = changing({ load });
    const session = mountSession(service, undefined, {
      inspectCapabilities: () => ({ ready: readiness.ready, capabilities: [] }),
      subscribeSelection: (listener: () => void) => {
        selectionListeners.add(listener);
        return () => {
          stopSelection();
          selectionListeners.delete(listener);
        };
      },
    });
    await settle();
    // A settings change during the transition waits too, instead of reading a blocked environment.
    fire();
    await settle();
    expect(load).not.toHaveBeenCalled();
    readiness.ready = true;
    selectionListeners.forEach((listener) => listener());
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(session.names()).toContain('docs_peek'));
    // A later selection without a pending read does not reload.
    selectionListeners.forEach((listener) => listener());
    await settle();
    expect(load).toHaveBeenCalledOnce();
    await session.dispose();
    expect(stopSelection).toHaveBeenCalledOnce();
  });

  it('reads at once when the host is already ready', async () => {
    const load = vi.fn(async () => [DOCS]);
    mountSession(hostService({ load }), undefined, {
      inspectCapabilities: () => ({ ready: true, capabilities: [] }),
      subscribeSelection: () => () => undefined,
    });
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
  });

  it('clears pendingSelection and serves 200 after awaitDispatchReady resolves without re-notifying selectionListeners', async () => {
    const readiness = { ready: false };
    const gate = deferred<void>();
    const load = vi.fn(async () => [DOCS]);
    const session = mountSession(hostService({ load }), undefined, {
      inspectCapabilities: () => ({ ready: readiness.ready, capabilities: [] }),
      subscribeSelection: () => () => undefined,
      awaitDispatchReady: () => gate.promise,
    });
    await settle();
    expect(load).not.toHaveBeenCalled();
    expect((await session.serversResponse()).status).toBe(503);

    readiness.ready = true;
    gate.resolve();
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    await vi.waitFor(async () => expect((await session.serversResponse()).status).toBe(200));
    await vi.waitFor(() => expect(session.names()).toContain('docs_peek'));
    await session.dispose();
  });
});
