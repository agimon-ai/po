import { bindBrowserTransport } from '@agimon-ai/po-web-security/browser';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SESSION_MCP_ORIGIN_UNAVAILABLE } from '../../src/constants/sessionMcp';
import {
  createSessionMcpClient,
  createSessionMcpServer,
  deleteSessionMcpServer,
  isSessionMcpActivity,
  listSessionMcpClients,
  listSessionMcpServers,
  moveSessionMcpServer,
  previewSessionMcpServerMove,
  readSessionMcpActivity,
  readSessionMcpConfig,
  revokeSessionMcpClient,
} from '../../src/extensions/(frontend)/_lib/sessionMcpApi';
import { sessionMcpRoute } from '../../src/extensions/(frontend)/_lib/sessionMcpWire';
import { sessionSetupAction } from '../../src/extensions/(frontend)/_lib/sessionSetupAction';

function respond(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const config = {
  mcpUrl: 'https://po.example/api/workspaces/w/mcp',
  mcpAppUrl: 'https://po.example/api/workspaces/w/mcp-app',
  audience: 'https://po.example/api/workspaces/w/mcp',
  authorizationEndpoint: 'https://po.example/oauth/authorize',
  tokenEndpoint: 'https://po.example/oauth/token',
  tools: [{ name: 'bash', label: 'Bash', description: 'Run a shell command.' }],
  skills: [{ name: 'review', description: 'Review changes.', uri: 'po://skills/review' }],
};
const client = {
  clientId: 'client-1',
  name: 'ChatGPT · po.example',
  redirectUri: 'https://chatgpt.com/callback',
  tokenEndpointAuthMethod: 'client_secret_post' as const,
  createdAt: 1,
  scope: 'session' as const,
  routing: 'conversation' as const,
  tools: [],
  skills: [],
  audience: config.audience,
};

afterEach(() => vi.unstubAllGlobals());

it('validates stable server and move responses before reporting a successful management action', async () => {
  const workspace = 'workspace/a';
  const session = 'session b';
  const route = '/api/workspaces/workspace%2Fa/mcp-servers';
  const server = {
    serverId: 'server-1',
    workspaceId: workspace,
    targetSessionId: session,
    bindingRevision: 1,
    createdAt: 1,
    updatedAt: 1,
    targetStatus: 'live',
    clients: [client],
  };
  const destination = { sessionId: 'next', name: 'Next', live: true, revision: 3 };
  const preview = {
    serverId: server.serverId,
    bindingRevision: 1,
    impactToken: 'fixture',
    source: { sessionId: session, name: 'Current', live: true },
    destination,
    affectedClients: [client],
    busy: false,
    changes: { access: 'same', workingContext: 'changed', approvals: 'same', oauthReauthRequired: false },
  };
  const moved = { ...server, targetSessionId: destination.sessionId, bindingRevision: 2 };
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(respond(200, { servers: [server] }))
    .mockResolvedValueOnce(respond(201, { server }))
    .mockResolvedValueOnce(respond(200, { preview }))
    .mockResolvedValueOnce(respond(200, { preview: { ...preview, destination: { ...destination, revision: '3' } } }))
    .mockResolvedValueOnce(respond(200, { server: moved, movedFrom: session, movedTo: destination.sessionId }))
    .mockResolvedValueOnce(respond(200, { ok: true }))
    .mockResolvedValueOnce(respond(200, { servers: [{ ...server, targetStatus: 'unknown' }] }));
  vi.stubGlobal('fetch', fetchMock);

  await expect(listSessionMcpServers(workspace, session)).resolves.toEqual({ servers: [server] });
  expect(fetchMock).toHaveBeenNthCalledWith(1, `${route}?sessionId=session%20b`, { cache: 'no-store' });
  await expect(createSessionMcpServer(workspace, session)).resolves.toEqual({ server });
  await expect(previewSessionMcpServerMove(workspace, server.serverId, destination.sessionId)).resolves.toEqual({
    preview,
  });
  await expect(previewSessionMcpServerMove(workspace, server.serverId, destination.sessionId)).resolves.toEqual({
    error: 'The hub answered 200.',
  });
  await expect(
    moveSessionMcpServer(workspace, server.serverId, {
      destinationSessionId: destination.sessionId,
      expectedBindingRevision: server.bindingRevision,
      expectedDestinationRevision: destination.revision,
      expectedImpactToken: preview.impactToken,
    }),
  ).resolves.toEqual({ server: moved, movedFrom: session, movedTo: destination.sessionId });
  await expect(
    deleteSessionMcpServer(workspace, server.serverId, {
      expectedBindingRevision: moved.bindingRevision,
      expectedClientIds: [client.clientId],
    }),
  ).resolves.toEqual({ ok: true });
  await expect(listSessionMcpServers(workspace)).resolves.toEqual({ error: 'The hub answered 200.' });
});
describe('session MCP management API', () => {
  it('routes management through the selected host and preserves its org-qualified public URLs', async () => {
    const host = '00000000-0000-4000-8000-0000000c10d0';
    const local = '/api/workspaces/w/sessions/s/mcp';
    expect(sessionMcpRoute('w', 's')).toBe(local);
    expect(sessionMcpRoute('w', 's', 'team a')).toBe('/api/orgs/team%20a/workspaces/w/sessions/s/mcp');
    const audience = 'https://po.example/api/orgs/team%20a/workspaces/w/sessions/s/mcp';
    const published = {
      ...config,
      audience,
      mcpUrl: audience,
      mcpAppUrl: audience + '-app',
      authorizationEndpoint: audience + '/oauth/authorize',
      tokenEndpoint: audience + '/oauth/token',
    };
    const send = vi
      .fn()
      .mockResolvedValueOnce(respond(200, published))
      .mockResolvedValueOnce(respond(200, { clients: [{ ...client, audience }] }))
      .mockResolvedValueOnce(respond(200, { ok: true }));
    const release = bindBrowserTransport({ active: () => false, fetch: send }, host);
    try {
      const workspace = host + '/w';
      const session = host + '/s';
      await expect(readSessionMcpConfig(workspace, session)).resolves.toEqual({ config: published });
      await expect(listSessionMcpClients(workspace, session)).resolves.toEqual({ clients: [{ ...client, audience }] });
      await expect(revokeSessionMcpClient(workspace, session, 'a/b')).resolves.toEqual({ ok: true });
      expect(send.mock.calls).toEqual([
        [local + '/config', { cache: 'no-store' }],
        [local + '/clients', { cache: 'no-store' }],
        [local + '/clients/a%2Fb', { method: 'DELETE', headers: { 'X-Po-Mcp-Csrf': '1' } }],
      ]);
    } finally {
      release();
    }
  });

  it('reads the final session surface and metadata-only client list', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(200, config))
      .mockResolvedValueOnce(respond(200, { clients: [{ ...client, clientSecret: 'must-not-enter-state' }] }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(readSessionMcpConfig('workspace/a', 'session b')).resolves.toEqual({ config });
    await expect(listSessionMcpClients('workspace/a', 'session b')).resolves.toEqual({ clients: [client] });
    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/workspaces/workspace%2Fa/sessions/session%20b/mcp/config', {
      cache: 'no-store',
    });
    expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/workspaces/workspace%2Fa/sessions/session%20b/mcp/clients', {
      cache: 'no-store',
    });
  });

  it('reads a refused config as Remote control being off, and any other refusal as an error', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(respond(503, { error: SESSION_MCP_ORIGIN_UNAVAILABLE }))
        .mockResolvedValueOnce(respond(503, { error: 'The hub is restarting.' })),
    );
    await expect(readSessionMcpConfig('workspace', 'session')).resolves.toEqual({ config: undefined });
    await expect(readSessionMcpConfig('workspace', 'session')).resolves.toEqual({ error: 'The hub is restarting.' });
  });

  it('creates a live session-scoped client and returns the one-time secret', async () => {
    const created = { ...client, clientSecret: 'one-time-secret' };
    const fetchMock = vi.fn().mockResolvedValue(respond(201, { client: created }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      createSessionMcpClient('workspace', 'session', {
        redirectUri: 'https://chatgpt.com/callback',
        scope: 'session',
        routing: 'conversation',
      }),
    ).resolves.toEqual({ client: { ...created, routing: 'conversation' } });
    expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/workspace/sessions/session/mcp/clients', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Po-Mcp-Csrf': '1' },
      body: JSON.stringify({
        redirectUri: 'https://chatgpt.com/callback',
        scope: 'session',
        routing: 'conversation',
      }),
    });
  });

  it('creates an API key without a callback and strips secrets from later lists', async () => {
    const apiKey = { ...client, redirectUri: '', tokenEndpointAuthMethod: 'api_key', clientSecret: 'once' };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(201, { client: apiKey }))
      .mockResolvedValueOnce(respond(200, { clients: [apiKey] }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      createSessionMcpClient('w', 's', { authMethod: 'api_key', scope: 'session', routing: 'conversation' }),
    ).resolves.toEqual({ client: apiKey });
    expect(JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)).toEqual({
      authMethod: 'api_key',
      scope: 'session',
      routing: 'conversation',
    });
    await expect(listSessionMcpClients('w', 's')).resolves.toEqual({
      clients: [{ ...client, redirectUri: '', tokenEndpointAuthMethod: 'api_key' }],
    });
  });
  it('creates a signed URL client and keeps the JWT out of later client lists', async () => {
    const connectionUrl = `${config.audience}/eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.signature`;
    const signed = {
      ...client,
      redirectUri: '',
      tokenEndpointAuthMethod: 'url_token' as const,
      connectionUrl,
      mcpAppConnectionUrl: `${config.mcpAppUrl}/eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.signature`,
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(201, { client: signed }))
      .mockResolvedValueOnce(respond(200, { clients: [signed] }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      createSessionMcpClient('w', 's', { authMethod: 'url_token', scope: 'session', routing: 'conversation' }),
    ).resolves.toEqual({ client: signed });
    expect(JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)).toEqual({
      authMethod: 'url_token',
      scope: 'session',
      routing: 'conversation',
    });
    await expect(listSessionMcpClients('w', 's')).resolves.toEqual({
      clients: [{ ...client, redirectUri: '', tokenEndpointAuthMethod: 'url_token' }],
    });
  });

  it('requires both endpoint fields in session config', async () => {
    for (const patch of [{ mcpUrl: undefined }, { mcpAppUrl: undefined }, { mcpUrl: 1 }, { mcpAppUrl: null }]) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respond(200, { ...config, ...patch })));
      await expect(readSessionMcpConfig('w', 's')).resolves.toEqual({ error: 'The hub answered 200.' });
    }
  });

  it('rejects incomplete or mixed one-time credentials', async () => {
    const signed = {
      ...client,
      tokenEndpointAuthMethod: 'url_token',
      connectionUrl: `${config.mcpUrl}/jwt`,
      mcpAppConnectionUrl: `${config.mcpAppUrl}/jwt`,
    };
    const invalid = [
      { ...signed, connectionUrl: undefined },
      { ...signed, connectionUrl: '' },
      { ...signed, mcpAppConnectionUrl: undefined },
      { ...signed, mcpAppConnectionUrl: '' },
      { ...signed, clientSecret: 'unexpected' },
      { ...client, clientSecret: 'once', connectionUrl: signed.connectionUrl },
      { ...client, clientSecret: 'once', mcpAppConnectionUrl: signed.mcpAppConnectionUrl },
    ];
    for (const created of invalid) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respond(201, { client: created })));
      await expect(
        createSessionMcpClient('w', 's', { authMethod: 'url_token', scope: 'session', routing: 'conversation' }),
      ).resolves.toEqual({ error: 'The hub answered 201.' });
    }
  });

  it('revokes an encoded client id and reports host errors', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(200, { ok: true }))
      .mockResolvedValueOnce(respond(403, { error: 'MCP clients can only be managed on the host.' }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(revokeSessionMcpClient('workspace', 'session', 'client/1')).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/workspaces/workspace/sessions/session/mcp/clients/client%2F1', {
      method: 'DELETE',
      headers: { 'X-Po-Mcp-Csrf': '1' },
    });
    await expect(listSessionMcpClients('workspace', 'session')).resolves.toEqual({
      error: 'MCP clients can only be managed on the host.',
    });
  });

  it('rejects malformed success bodies and reports an unreachable host', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respond(200, { ...config, tools: [{ name: 'bash' }] })));
    await expect(readSessionMcpConfig('workspace', 'session')).resolves.toEqual({ error: 'The hub answered 200.' });

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    await expect(listSessionMcpClients('workspace', 'session')).resolves.toEqual({
      error: 'The cockpit hub is unreachable.',
    });
  });
  it('normalizes legacy client metadata to automatic per-conversation routing and refuses unknown modes', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respond(200, { clients: [{ ...client, routing: undefined }] })));
    await expect(listSessionMcpClients('w', 's')).resolves.toEqual({
      clients: [client],
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(respond(200, { clients: [{ ...client, routing: 'last-active' }] })),
    );
    await expect(listSessionMcpClients('w', 's')).resolves.toEqual({ error: 'The hub answered 200.' });
  });

  it('sends mandatory automatic per-conversation routing', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(respond(201, { client: { ...client, routing: 'conversation', clientSecret: 'secret' } }));
    vi.stubGlobal('fetch', fetchMock);
    const input = {
      redirectUri: client.redirectUri,
      scope: 'session' as const,
      routing: 'conversation' as const,
    };
    await createSessionMcpClient('w', 's', input);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/workspaces/w/sessions/s/mcp/clients',
      expect.objectContaining({ body: JSON.stringify(input) }),
    );
  });

  it('fails closed when an older host does not return automatic per-conversation routing', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(respond(201, { client: { ...client, routing: undefined, clientSecret: 'not-returned' } })),
    );
    const result = await createSessionMcpClient('w', 's', {
      redirectUri: client.redirectUri,
      scope: 'session',
      routing: 'conversation',
    });
    expect(result).toEqual({ error: expect.stringContaining('did not enable automatic per-conversation worktrees') });
    expect(result).not.toHaveProperty('client');
  });
  it('keeps the assigned tool prefix on client metadata and sends an explicit prefix', async () => {
    const prefixed = { ...client, toolPrefix: 'my_repo' };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(201, { client: { ...prefixed, clientSecret: 'once' } }))
      .mockResolvedValueOnce(respond(200, { clients: [prefixed, client] }))
      .mockResolvedValueOnce(respond(200, { clients: [{ ...client, toolPrefix: 7 }] }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      createSessionMcpClient('w', 's', {
        authMethod: 'api_key',
        scope: 'session',
        routing: 'conversation',
        toolPrefix: 'my_repo',
      }),
    ).resolves.toEqual({ client: { ...prefixed, clientSecret: 'once' } });
    expect(JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)).toEqual({
      authMethod: 'api_key',
      scope: 'session',
      routing: 'conversation',
      toolPrefix: 'my_repo',
    });
    const listed = await listSessionMcpClients('w', 's');
    expect(listed).toEqual({ clients: [prefixed, client] });
    expect('clients' in listed && listed.clients[1]).not.toHaveProperty('toolPrefix');
    await expect(listSessionMcpClients('w', 's')).resolves.toEqual({ error: 'The hub answered 200.' });
  });

  it('surfaces the host error for an invalid explicit tool prefix', async () => {
    const message = 'Tool prefix must be 1 to 24 lowercase letters or digits, joined by single underscores.';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respond(400, { error: message })));
    await expect(
      createSessionMcpClient('w', 's', {
        authMethod: 'url_token',
        scope: 'session',
        routing: 'conversation',
        toolPrefix: 'Bad',
      }),
    ).resolves.toEqual({ error: message });
  });

  it('accepts a string activity tool prefix and rejects any other type', () => {
    const base = { enabled: true, available: true, total: 0, tools: [], calls: [] };
    expect(isSessionMcpActivity({ ...base, toolPrefix: 'my_repo' })).toBe(true);
    expect(isSessionMcpActivity(base)).toBe(true);
    expect(isSessionMcpActivity({ ...base, toolPrefix: 1 })).toBe(false);
    expect(isSessionMcpActivity({ ...base, toolPrefix: null })).toBe(false);
  });

  it('removes a failed automatic setup through the host transport, not the page default', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const request = vi.fn().mockResolvedValue(respond(200, { ok: true }));
    await expect(
      sessionSetupAction.remove({ workspaceId: 'w', sessionId: 'parent', setupId: 'child' }, request),
    ).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledWith(
      '/api/workspaces/w/sessions/parent/mcp/conversations/child',
      expect.objectContaining({ method: 'DELETE', headers: expect.objectContaining({ 'X-Po-Mcp-Csrf': '1' }) }),
    );
    request.mockResolvedValue(respond(409, { error: 'busy' }));
    await expect(
      sessionSetupAction.remove({ workspaceId: 'w', sessionId: 'parent', setupId: 'child' }, request),
    ).resolves.toEqual({ error: 'busy' });
  });

  it('reads child-scoped MCP activity with pagination and validates the durable payload', async () => {
    const activity = {
      enabled: true,
      available: true,
      total: 2,
      nextBefore: 17,
      tools: [
        {
          name: 'write',
          label: 'Write',
          description: 'Write a file.',
          inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
          connections: ['ChatGPT'],
        },
      ],
      calls: [
        {
          sequence: 18,
          id: 'call-1',
          toolName: 'write',
          clientName: 'ChatGPT',
          startedAt: 100,
          finishedAt: 125,
          status: 'succeeded',
          input: '{"path":"a.txt"}',
          output: '{"ok":true}',
        },
        {
          sequence: 17,
          id: 'call-2',
          toolName: 'read',
          clientName: 'ChatGPT',
          startedAt: 90,
          status: 'running',
          input: '{}',
        },
      ],
    };
    const fetchMock = vi.fn().mockResolvedValue(respond(200, activity));
    vi.stubGlobal('fetch', fetchMock);

    await expect(readSessionMcpActivity('workspace/a', 'child b', 19)).resolves.toEqual({ activity });
    expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/workspace%2Fa/sessions/child%20b/mcp/activity?before=19', {
      cache: 'no-store',
    });
    expect(isSessionMcpActivity(activity)).toBe(true);
  });

  it('rejects malformed MCP activity records instead of accepting partial history', async () => {
    const base = {
      enabled: true,
      available: false,
      total: 0,
      tools: [],
      calls: [],
    };
    const invalid = [
      null,
      { ...base, enabled: 'yes' },
      { ...base, available: 'yes' },
      { ...base, total: -1 },
      { ...base, total: 0.5 },
      { ...base, nextBefore: 0 },
      { ...base, nextBefore: 1.5 },
      { ...base, tools: 'bad' },
      { ...base, calls: 'bad' },
      {
        ...base,
        tools: [{ name: 'write', label: 'Write', description: 'x', inputSchema: null, connections: [] }],
      },
      {
        ...base,
        tools: [{ name: 'write', label: 'Write', description: 'x', inputSchema: {}, connections: [1] }],
      },
      {
        ...base,
        calls: [
          { sequence: 0, id: 'x', toolName: 'write', clientName: 'c', startedAt: 1, status: 'running', input: '{}' },
        ],
      },
      {
        ...base,
        calls: [
          { sequence: 1, id: 1, toolName: 'write', clientName: 'c', startedAt: 1, status: 'running', input: '{}' },
        ],
      },
      {
        ...base,
        calls: [
          {
            sequence: 1,
            id: 'x',
            toolName: 'write',
            clientName: 'c',
            startedAt: Number.NaN,
            status: 'running',
            input: '{}',
          },
        ],
      },
      {
        ...base,
        calls: [
          {
            sequence: 1,
            id: 'x',
            toolName: 'write',
            clientName: 'c',
            startedAt: 1,
            finishedAt: 'soon',
            status: 'running',
            input: '{}',
          },
        ],
      },
      {
        ...base,
        calls: [
          { sequence: 1, id: 'x', toolName: 'write', clientName: 'c', startedAt: 1, status: 'unknown', input: '{}' },
        ],
      },
      {
        ...base,
        calls: [
          { sequence: 1, id: 'x', toolName: 'write', clientName: 'c', startedAt: 1, status: 'running', input: 1 },
        ],
      },
      {
        ...base,
        calls: [
          {
            sequence: 1,
            id: 'x',
            toolName: 'write',
            clientName: 'c',
            startedAt: 1,
            status: 'running',
            input: '{}',
            output: 1,
          },
        ],
      },
    ];
    for (const value of invalid) expect(isSessionMcpActivity(value)).toBe(false);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respond(200, invalid.at(-1))));
    await expect(readSessionMcpActivity('w', 'child')).resolves.toEqual({ error: 'The hub answered 200.' });
  });
});
