import { VaultError } from '@agimon-ai/po-vault';
import { McpServer, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';

import { createMcpApprovalState } from '../src/services/mcpApproval';
import { storeSecret } from '../src/services/mcpSecrets';
import { connectRemoteMcpServers, REMOTE_MCP_SECRET_ERROR, resolveRemoteMcpHeaders } from '../src/services/remoteMcp';
import type { PoMcpRemoteServer, PoMcpRemoteServersService } from '../src/services/remoteMcp/type';
import { createMcpVault } from './mcpVault';

/** A stateless in-process URL MCP server reached through the injected fetch, so no socket opens. */
function remoteServer(seen: string[], app?: { uri: string; text: string; mimeType: string }) {
  return async (request: Request): Promise<Response> => {
    seen.push(`${new URL(request.url).host} ${request.headers.get('authorization') ?? ''}`);
    const server = new McpServer({ name: 'remote-fixture', version: '1.0.0' });
    if (app) server.registerResource('view', 'ui://docs/view', {}, async () => ({ contents: [app] }));
    server.registerTool(
      'echo',
      {
        ...(app ? { _meta: { ui: { resourceUri: 'ui://docs/view', visibility: ['model'] } } } : {}),
        description: 'Echo a fixed reply.',
      },
      async () => ({
        content: [{ type: 'text', text: 'pong' }],
        structuredContent: { ok: true },
      }),
    );
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    return transport.handleRequest(request);
  };
}

function service(servers: PoMcpRemoteServer[], fetcher: typeof fetch): PoMcpRemoteServersService {
  return { load: async () => servers, blockedHosts: ['cloud.test'], fetch: fetcher };
}

describe('connectRemoteMcpServers', () => {
  it('retains declared Apps and only reads bounded HTML from the live declaring server', async () => {
    const seen: string[] = [];
    const uri = 'ui://docs/view';
    const app = { uri, text: '<p>view</p>', mimeType: 'text/html;profile=mcp-app' };
    const connection = await connectRemoteMcpServers(
      service(
        [{ name: 'docs', url: 'https://mcp.example.com/mcp', headers: {} }],
        remoteServer(seen, app) as typeof fetch,
      ),
      new AbortController().signal,
    );
    const tools = connection.sessionTools;
    expect(tools.project()[0]?._meta?.ui).toMatchObject({ visibility: ['model'] });
    expect((await tools.invoke('docs_echo', {})).details).toMatchObject({
      server: 'docs',
      tool: 'echo',
      app: { protocol: 'mcp', resourceUri: uri },
    });
    const count = seen.length;
    await expect(tools.readAppResource('other', 'echo', uri)).rejects.toThrow('not available');
    await expect(tools.readAppResource('docs', 'other', uri)).rejects.toThrow('not available');
    await expect(tools.readAppResource('docs', 'echo', 'ui://other')).rejects.toThrow('not available');
    expect(seen).toHaveLength(count);
    const read = () => tools.readAppResource('docs', 'echo', uri);
    expect((await read()).contents).toEqual([app]);
    app.uri = 'ui://other';
    await expect(read()).rejects.toThrow('HTML');
    app.uri = uri;
    app.text = 'é'.repeat(1024 * 1024 + 1);
    await expect(read()).rejects.toThrow('size limit');
    await connection.close();
    await expect(read()).rejects.toThrow('not available');
  });

  it('lists and calls tools on an https server with its header credentials', async () => {
    const seen: string[] = [];
    const connection = await connectRemoteMcpServers(
      service(
        [{ name: 'docs', url: 'https://mcp.example.com/mcp', headers: { authorization: 'Bearer secret' } }],
        remoteServer(seen) as typeof fetch,
      ),
      new AbortController().signal,
    );
    expect(connection.failures).toEqual([]);
    const tools = connection.sessionTools.project();
    expect(tools.map((tool) => tool.name)).toEqual(['docs_echo']);
    expect(connection.sessionTools.resolveSelectors(['docs'])).toEqual(['docs_echo']);
    const result = await connection.sessionTools.invoke('docs_echo', {});
    expect(result).toMatchObject({ content: [{ type: 'text', text: 'pong' }], structuredContent: { ok: true } });
    expect(seen.every((entry) => entry === 'mcp.example.com Bearer secret')).toBe(true);
    await connection.close();
    expect(connection.sessionTools.project()).toEqual([]);
    await expect(connection.sessionTools.invoke('docs_echo', {})).rejects.toThrow(/not available/u);
  });

  it('drops a server whose credentials stop working, and tells listeners', async () => {
    const seen: string[] = [];
    const healthy = remoteServer(seen);
    let revoked = false;
    const fetcher = async (request: Request): Promise<Response> =>
      revoked ? new Response('unauthorized', { status: 401 }) : healthy(request);
    const connection = await connectRemoteMcpServers(
      service([{ name: 'docs', url: 'https://mcp.example.com/mcp', headers: {} }], fetcher as typeof fetch),
      new AbortController().signal,
    );
    const changed = vi.fn();
    connection.sessionTools.onChange(changed);
    expect(connection.sessionTools.project().map((tool) => tool.name)).toEqual(['docs_echo']);
    revoked = true;
    await expect(connection.sessionTools.invoke('docs_echo', {})).rejects.toThrow();
    expect(connection.sessionTools.project()).toEqual([]);
    expect(connection.sessionTools.snapshot()).toEqual([]);
    expect(connection.sessionTools.runtimeRevision()).toBe(1);
    expect(changed).toHaveBeenCalledOnce();
    expect(connection.failures).toEqual([{ name: 'docs', message: 'The server no longer accepts its credentials.' }]);
    await connection.close();
  });
  it('asks before destructive remote tools and leaves read-only ones alone', async () => {
    const fetcher = async (request: Request): Promise<Response> => {
      const server = new McpServer({ name: 'remote-fixture', version: '1.0.0' });
      server.registerTool('wipe', { description: 'Delete everything.' }, async () => ({ content: [] }));
      server.registerTool('peek', { annotations: { readOnlyHint: true } }, async () => ({ content: [] }));
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await server.connect(transport);
      return transport.handleRequest(request);
    };
    const approval = createMcpApprovalState({ hostAutoApprove: () => false });
    const connection = await connectRemoteMcpServers(
      service([{ name: 'docs', url: 'https://mcp.example.com/mcp', headers: {} }], fetcher as typeof fetch),
      new AbortController().signal,
      approval,
    );
    const byName = new Map(connection.sessionTools.project().map((tool) => [tool.name, tool]));
    expect(byName.get('docs_wipe')?.approval).toMatchObject({ requirement: 'ask' });
    expect(byName.get('docs_peek')?.approval).toBeUndefined();
    expect(connection.sessionTools.approval).toBe(approval);
    await connection.close();
  });
  it('refuses private, metadata, own-zone and plain-http servers before any request, keeping the others', async () => {
    const seen: string[] = [];
    const refused = [
      'https://169.254.169.254/mcp',
      'https://localhost/mcp',
      'https://metadata.google.internal/mcp',
      'https://api.cloud.test/mcp',
      'https://tenant.workers.dev/mcp',
      'http://mcp.example.com/mcp',
    ];
    const connection = await connectRemoteMcpServers(
      service(
        [
          ...refused.map((url, index) => ({ name: `bad${index}`, url, headers: {} })),
          { name: 'good', url: 'https://mcp.example.com/mcp', headers: {} },
        ],
        remoteServer(seen) as typeof fetch,
      ),
      new AbortController().signal,
    );
    expect(connection.failures.map((failure) => failure.name).sort()).toEqual(refused.map((_, i) => `bad${i}`).sort());
    expect(new Set(seen.map((entry) => entry.split(' ')[0]))).toEqual(new Set(['mcp.example.com']));
    expect(connection.sessionTools.snapshot().map((tool) => tool.serverName)).toEqual(['good']);
    await connection.close();
  });

  it('reports a server that redirects instead of following it', async () => {
    const connection = await connectRemoteMcpServers(
      service(
        [{ name: 'moved', url: 'https://mcp.example.com/mcp', headers: {} }],
        (async () =>
          new Response(null, { status: 307, headers: { location: 'https://169.254.169.254/' } })) as typeof fetch,
      ),
      new AbortController().signal,
    );
    expect(connection.failures).toEqual([{ name: 'moved', message: expect.stringMatching(/Redirects are refused/u) }]);
    expect(connection.sessionTools.project()).toEqual([]);
    await connection.close();
  });

  it('resolves ${vault:NAME} headers from the user-scope mcp.secret entry bound to the server origin', async () => {
    const vault = createMcpVault();
    await storeSecret(vault, 'user', {
      name: 'docs-token',
      value: 'vault-secret',
      boundTo: { origin: 'https://mcp.example.com' },
    });
    await storeSecret(vault, 'user', {
      name: 'elsewhere',
      value: 'x',
      boundTo: { origin: 'https://other.example.com' },
    });
    const server = (headers: Record<string, string>) => ({ name: 'docs', url: 'https://mcp.example.com/mcp', headers });
    expect(
      await resolveRemoteMcpHeaders(
        server({
          authorization: 'Bearer ${vault:docs-token}',
          other: 'plain',
          both: '${vault:docs-token}:${vault:docs-token}',
        }),
        () => vault,
      ),
    ).toEqual({ authorization: 'Bearer vault-secret', other: 'plain', both: 'vault-secret:vault-secret' });
    // A miss, another origin's secret, a malformed reference, no vault and an unavailable vault all fail generically.
    const unavailable = {
      ...vault,
      secrets: { ...vault.secrets, get: async () => Promise.reject(new VaultError({ code: 'unavailable' })) },
    };
    for (const [headers, source] of [
      [{ authorization: '${vault:missing}' }, () => vault],
      [{ authorization: '${vault:elsewhere}' }, () => vault],
      [{ authorization: '${vault:bad name}' }, () => vault],
      [{ authorization: '${vault:docs-token}' }, () => undefined],
      [{ authorization: '${vault:docs-token}' }, () => unavailable],
    ] as const)
      await expect(resolveRemoteMcpHeaders(server(headers), source)).rejects.toThrow(REMOTE_MCP_SECRET_ERROR);
    await expect(
      resolveRemoteMcpHeaders(server({ authorization: '${vault:docs-token}' }), () => unavailable),
    ).rejects.toMatchObject({
      message: REMOTE_MCP_SECRET_ERROR,
      cause: expect.objectContaining({ _tag: 'VaultError', code: 'unavailable' }),
    });
    const leaky = {
      ...vault,
      secrets: {
        ...vault.secrets,
        get: async () => Promise.reject(Object.assign(new Error('Bearer secret-token'), { code: 'ECONNRESET' })),
      },
    };
    const failure = await resolveRemoteMcpHeaders(server({ authorization: '${vault:docs-token}' }), () => leaky).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(REMOTE_MCP_SECRET_ERROR);
    expect(((failure as Error).cause as Error)?.message).toBe('Vault secret lookup failed (Error (ECONNRESET)).');
    expect(((failure as Error).cause as Error)?.message).not.toContain('secret-token');

    const seen: string[] = [];
    const connection = await connectRemoteMcpServers(
      service(
        [
          server({ authorization: 'Bearer ${vault:docs-token}' }),
          { name: 'gone', url: 'https://mcp.example.com/mcp', headers: { authorization: '${vault:missing}' } },
        ],
        remoteServer(seen) as typeof fetch,
      ),
      new AbortController().signal,
      undefined,
      () => vault,
    );
    expect(connection.failures).toEqual([{ name: 'gone', message: REMOTE_MCP_SECRET_ERROR }]);
    expect(connection.sessionTools.snapshot().map((tool) => tool.serverName)).toEqual(['docs']);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((entry) => entry === 'mcp.example.com Bearer vault-secret')).toBe(true);
    const calls = seen.length;
    await storeSecret(vault, 'user', {
      name: 'docs-token',
      value: 'rotated',
      boundTo: { origin: 'https://mcp.example.com' },
    });
    await expect(connection.sessionTools.invoke('docs_echo', {})).rejects.toThrow();
    expect(seen).toHaveLength(calls);
    expect(connection.sessionTools.project()).toEqual([]);
    await connection.close();
  });
});

it('bounds remote discovery and calls', async () => {
  let active = 0,
    peak = 0;
  const seen: string[] = [];
  const serve = remoteServer(seen);
  const fetcher = async (request: Request) => {
    peak = Math.max(peak, ++active);
    try {
      return await serve(request);
    } finally {
      active--;
    }
  };
  const servers = Array.from({ length: 24 }, (_, i) => ({
    name: 's' + i,
    url: 'https://mcp.example.com/mcp',
    headers: {},
  }));
  const controller = new AbortController();
  const connection = await connectRemoteMcpServers(service(servers, fetcher as typeof fetch), controller.signal);
  const discovery = peak;
  expect(connection.sessionTools.snapshot().map((tool) => tool.serverName)).toEqual(
    servers.map((server) => server.name),
  );
  peak = 0;
  await Promise.all(servers.map((server) => connection.sessionTools.invoke(server.name + '_echo', {})));
  expect({ discovery, peak, active }).toEqual({ discovery: 8, peak: 16, active: 0 });
  controller.abort();
  expect(connection.sessionTools.snapshot()).toEqual([]);
  expect(connection.close()).toBe(connection.close());
  await connection.close();
});

it('joins interrupted discovery and closes late clients without starting queued servers', async () => {
  const { Client } = await import('@modelcontextprotocol/client');
  const controller = new AbortController();
  let release!: () => void;
  const listing = new Promise<void>((resolve) => {
    release = resolve;
  });
  const list = vi.spyOn(Client.prototype, 'listTools').mockImplementation(async () => {
    await listing;
    return { tools: [] };
  });
  const close = vi.spyOn(Client.prototype, 'close');
  try {
    const servers = Array.from({ length: 24 }, (_, i) => ({
      name: 's' + i,
      url: 'https://mcp.example.com/mcp',
      headers: {},
    }));
    const pending = connectRemoteMcpServers(service(servers, remoteServer([]) as typeof fetch), controller.signal);
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(8));
    const cancelled = expect(pending).rejects.toThrow('superseded');
    controller.abort(new Error('superseded'));
    release();
    await cancelled;
    expect(list).toHaveBeenCalledTimes(8);
    expect(close).toHaveBeenCalledTimes(8);
  } finally {
    release();
    list.mockRestore();
    close.mockRestore();
  }
});
