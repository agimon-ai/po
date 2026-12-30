import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { McpServer, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMcpServerRoot } from '../../../src/extensions/workspaces/sessions/(backend)/_lib/serverRoot.edge';
import { buildEdgeMcpSessionServerList, createEdgeMcpSessionApi } from '../../../src/services/edgeSessionInventory';
import { connectRemoteMcpServers, PO_MCP_REMOTE_SERVERS_SERVICE } from '../../../src/services/remoteMcp';
import type { PoMcpRemoteServer, PoMcpRemoteServersService } from '../../../src/services/remoteMcp/type';

const DOCS: PoMcpRemoteServer = { name: 'docs', url: 'https://docs.example.com/mcp', headers: {} };
const EMPTY: PoMcpRemoteServer = { name: 'empty', url: 'https://empty.example.com/mcp', headers: {} };
const BLOCKED: PoMcpRemoteServer = { name: 'blocked', url: 'http://blocked.example.com/mcp', headers: {} };

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const fetcher = (async (request: Request): Promise<Response> => {
  const server = new McpServer({ name: 'fixture', version: '1.0.0' });
  if (new URL(request.url).host === 'docs.example.com') {
    server.registerTool('peek', { annotations: { readOnlyHint: true } }, async () => ({
      content: [{ type: 'text', text: 'ok' }],
    }));
  }
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return transport.handleRequest(request);
}) as typeof fetch;

function mountEdgeSession(service?: PoMcpRemoteServersService, agent: Record<string, unknown> = {}) {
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
  const host = {
    ...agent,
    registerTool: () => ({ dispose: () => undefined }),
  };
  const root = createMcpServerRoot({ agent: host as never, scope });
  const mounted = root.mount(scope);
  const dispose = async () => {
    await (
      await mounted
    )();
    await root.onDispose();
  };
  cleanups.push(dispose);
  return { root, mounted, dispose };
}

describe('edge session inventory', () => {
  it('builds a deduplicated inventory including connected zero-tool and failed servers', () => {
    expect(buildEdgeMcpSessionServerList({ disposed: true })).toBeUndefined();
    expect(buildEdgeMcpSessionServerList({ disposed: false, pendingSelection: true })).toBeUndefined();
    expect(buildEdgeMcpSessionServerList({ disposed: false })).toEqual({ servers: [] });
    expect(
      buildEdgeMcpSessionServerList({
        disposed: false,
        connection: {
          connectedServers: ['empty', 'docs', 'empty'],
          failures: [
            { name: 'docs', message: 'duplicate ignored' },
            { name: 'blocked', message: 'refused' },
          ],
        },
      }),
    ).toEqual({
      servers: [
        { name: 'empty', state: 'connected' },
        { name: 'docs', state: 'connected' },
        { name: 'blocked', state: 'failed' },
      ],
    });
  });

  it('serves GET /servers with no-store, strips extra fields, and rejects unavailable or unknown requests', async () => {
    let snapshot:
      | { servers: Array<{ name: string; state: 'connected'; headers?: Record<string, string> }> }
      | undefined = {
      servers: [{ name: 'docs', state: 'connected', headers: { Authorization: 'secret' } }],
    };
    const api = createEdgeMcpSessionApi(() => snapshot);
    expect(api.basePath).toBe('mcp-session');
    const handler = api.start({ scope: 'session', onNotice: () => undefined });

    const ok = await handler.fetch(new Request('http://session/servers'));
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');
    expect(await ok.json()).toEqual({ servers: [{ name: 'docs', state: 'connected' }] });

    snapshot = undefined;
    const unavailable = await handler.fetch(new Request('http://session/servers'));
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ error: 'Session unavailable.' });

    const missing = await handler.fetch(new Request('http://session/tool?server=docs&tool=peek'));
    expect(missing.status).toBe(404);
    const wrongMethod = await handler.fetch(new Request('http://session/servers', { method: 'POST' }));
    expect(wrongMethod.status).toBe(404);
  });

  it('tracks zero-tool servers in remoteMcp connectedServers', async () => {
    const controller = new AbortController();
    cleanups.push(async () => controller.abort());
    const connection = await connectRemoteMcpServers(
      { load: async () => [DOCS, EMPTY, BLOCKED], blockedHosts: [], fetch: fetcher },
      controller.signal,
    );
    cleanups.push(() => connection.close());
    expect([...connection.connectedServers].sort()).toEqual(['docs', 'empty']);
    expect(connection.sessionTools.snapshot().map((tool) => tool.serverName)).toEqual(['docs']);
    expect(connection.failures.map((failure) => failure.name)).toEqual(['blocked']);
    await connection.close();
    expect(connection.connectedServers).toEqual([]);
  });

  it('exposes GET /servers on edge serverRoot including zero-tool servers without re-loading', async () => {
    const load = vi.fn(async () => [DOCS, EMPTY, BLOCKED]);
    const { root, mounted, dispose } = mountEdgeSession({ load, blockedHosts: [], fetch: fetcher });
    await mounted;
    expect(root.value.api).toHaveLength(1);
    const api = root.value.api[0]!;
    expect(api.basePath).toBe('mcp-session');
    const handler = api.start({ scope: 'session', onNotice: () => undefined });

    await vi.waitFor(async () => {
      const response = await handler.fetch(new Request('http://session/servers'));
      expect(response.status).toBe(200);
      const body = (await response.json()) as { servers: Array<{ name: string; state: string }> };
      expect([...body.servers].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
        { name: 'blocked', state: 'failed' },
        { name: 'docs', state: 'connected' },
        { name: 'empty', state: 'connected' },
      ]);
    });
    expect(load).toHaveBeenCalledTimes(1);

    const again = await handler.fetch(new Request('http://session/servers'));
    expect(again.headers.get('cache-control')).toBe('no-store');
    expect(load).toHaveBeenCalledTimes(1);

    await dispose();
    const afterDispose = await handler.fetch(new Request('http://session/servers'));
    expect(afterDispose.status).toBe(503);
  });

  it('returns empty servers without binding and 503 while host selection is pending', async () => {
    const bare = mountEdgeSession(undefined);
    await bare.mounted;
    const bareHandler = bare.root.value.api[0]!.start({ scope: 'session', onNotice: () => undefined });
    const bareResponse = await bareHandler.fetch(new Request('http://session/servers'));
    expect(bareResponse.status).toBe(200);
    expect(await bareResponse.json()).toEqual({ servers: [] });

    const pending = mountEdgeSession(
      { load: async () => [DOCS], blockedHosts: [], fetch: fetcher },
      { inspectCapabilities: () => ({ ready: false }), subscribeSelection: () => () => undefined },
    );
    await pending.mounted;
    const pendingHandler = pending.root.value.api[0]!.start({ scope: 'session', onNotice: () => undefined });
    const pendingResponse = await pendingHandler.fetch(new Request('http://session/servers'));
    expect(pendingResponse.status).toBe(503);
  });
});
