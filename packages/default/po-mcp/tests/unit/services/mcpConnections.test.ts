import type { PoMcpAuthorizationRequest } from '@agimon-ai/po-session/mcpOutbound';
import type { Tool } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';

import { createMcpConnectionsService } from '../../../src/services/mcpConnections';
import { createMcpSelection } from '../../../src/services/mcpSession/selection';
import { createMcpVault } from '../../mcpVault';

const FIXTURE_TEXT = 'x';
const INITIALIZE_METHOD = 'initialize';
const LIST_TOOLS_METHOD = 'tools/list';
const READ_RESOURCE_METHOD = 'resources/read';
const CALL_TOOL_METHOD = 'tools/call';
const AUDIO_DATA = 'YQ==';
const AUDIO_MIME_TYPE = 'audio/wav';
const RESOURCE_URI = 'data:text/plain,hello';
const RESOURCE_TEXT = 'hello';
const PRIVATE_PAYLOAD = 'payload';
const MUTATED_VALUE = 'mutated';
const OVERSIZED_LENGTH = 513;

const PLUGIN_OWNER = '@test/plugin';
const OTHER_CALL_SITE = 'other-site';
const VAULT_FAILURE = 'locked';

const OWNER_NAME = 'test';
const REVOCATION_DETAIL = 'revoked secret';

const TOOL_RESPONSE = 'pong';
const OTHER_SERVER_URL = 'https://other.example/mcp';
const MISSING_CREDENTIAL_ID = 'saved';

const WRAPPER_TOOL_NAME = 'wrapper';
const CALL_ID = 'call';
const CREDENTIAL_SECRET = 'secret';
const CREDENTIAL_ID = 'key';

const TOOL_NAME = 'echo';
const APP_RESOURCE_URI = 'ui://echo';
const SERVER_URL = 'https://mcp.example/mcp';

const definition: Tool = {
  name: TOOL_NAME,
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  outputSchema: { type: 'object' },
  annotations: { readOnlyHint: true },
  _meta: { ui: { resourceUri: APP_RESOURCE_URI } },
};
function fixture(
  settings: {
    count?: number;
    repeat?: boolean;
    oversize?: boolean;
    fail?: boolean;
    rich?: boolean;
    emptyPages?: boolean;
  } = {},
) {
  const seen: Request[] = [];
  let page = 0;
  const fetcher = vi.fn(async (request: Request) => {
    seen.push(request);
    if (settings.fail) return new Response(null, { status: 403 });
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const body = (await request.json()) as { id?: number; method: string };
    if (body.id === undefined) return new Response(null, { status: 202 });
    let result: unknown;
    if (body.method === INITIALIZE_METHOD)
      result = {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'fixture', version: '1' },
      };
    else if (body.method === LIST_TOOLS_METHOD)
      result = {
        tools: Array.from({ length: settings.emptyPages ? 0 : (settings.count ?? 1) }, (_, index) => ({
          ...definition,
          name: index ? `echo${index}` : TOOL_NAME,
        })),
        ...(settings.repeat ? { nextCursor: 'same' } : settings.emptyPages ? { nextCursor: `page${++page}` } : {}),
      };
    else if (body.method === READ_RESOURCE_METHOD)
      result = { contents: [{ uri: APP_RESOURCE_URI, mimeType: 'text/html;profile=mcp-app', text: '<p>hello</p>' }] };
    else if (settings.rich)
      result = {
        content: [
          { type: 'audio', data: AUDIO_DATA, mimeType: AUDIO_MIME_TYPE },
          { type: 'resource', resource: { uri: RESOURCE_URI, text: RESOURCE_TEXT } },
        ],
        structuredContent: { ok: true },
        _meta: { private: PRIVATE_PAYLOAD },
      };
    else
      result = {
        content: [{ type: 'text', text: settings.oversize ? FIXTURE_TEXT.repeat(1024 * 1024) : TOOL_RESPONSE }],
        structuredContent: {},
      };
    return Response.json({ jsonrpc: '2.0', id: body.id, result });
  }) as unknown as typeof fetch;
  return { fetcher, seen };
}
function setup(settings = {}) {
  const remote = fixture(settings);
  const vault = createMcpVault();
  const service = createMcpConnectionsService({
    vault: () => vault,
    policy: () => ({ blockedHosts: ['blocked.example'], fetch: remote.fetcher }),
  });
  const lifetime = new AbortController();
  const input = { owner: PLUGIN_OWNER, url: SERVER_URL, lifetime: lifetime.signal };
  return { ...remote, service, vault, lifetime, input };
}

describe('private MCP connections', () => {
  it('retains exact raw App callback results privately, including audio and resources', async () => {
    const { service, input } = setup({ rich: true });
    const connection = await service.connect(input);
    const result = await connection.callTool(TOOL_NAME, { text: FIXTURE_TEXT });
    const raw = service.appResult(result)!;
    expect(raw).toEqual({
      content: [
        { type: 'audio', data: AUDIO_DATA, mimeType: AUDIO_MIME_TYPE },
        { type: 'resource', resource: { uri: RESOURCE_URI, text: RESOURCE_TEXT } },
      ],
      structuredContent: { ok: true },
      _meta: { private: PRIVATE_PAYLOAD },
    });
    raw.content.length = 0;
    expect(service.appResult(result)!.content).toHaveLength(2);
    expect(service.appResult({ ...result })).toBeUndefined();
    expect((result.details as Record<string, unknown>).app).toBeUndefined();
    await service.dispose();
  });
  it('retains full definitions, validates arguments, calls and reads only declared Apps', async () => {
    const { service, input, seen } = setup();
    const connection = await service.connect({
      ...input,
      auth: { credential: { kind: 'bearer', token: 'private-token' } },
      appTools: [TOOL_NAME],
    });
    expect(await connection.listTools()).toEqual([definition]);
    await expect(connection.callTool(TOOL_NAME, {})).rejects.toThrow('Invalid');
    await expect(connection.callTool('unknown', {})).rejects.toThrow('Unknown');
    const result = await connection.callTool(
      TOOL_NAME,
      { text: RESOURCE_TEXT },
      { invocation: { toolCallId: CALL_ID, toolName: WRAPPER_TOOL_NAME } },
    );
    expect(result.content).toEqual([{ type: 'text', text: TOOL_RESPONSE }]);
    const details = result.details as { privateMcp: { invocationId: string } };
    expect(service.invocation(details.privateMcp.invocationId)).toMatchObject({
      owner: input.owner,
      toolCallId: CALL_ID,
      toolName: WRAPPER_TOOL_NAME,
      appTools: [TOOL_NAME],
    });
    expect((await connection.readAppResource(TOOL_NAME)).contents).toHaveLength(1);
    expect(seen.every((request) => request.headers.get('authorization') === 'Bearer private-token')).toBe(true);
    await connection.dispose();
    expect(service.invocation(details.privateMcp.invocationId)).toBeUndefined();
    expect(service.isLive(connection)).toBe(false);
    await expect(connection.listTools()).rejects.toThrow();
  });
  it.each([{ count: OVERSIZED_LENGTH }, { repeat: true }, { emptyPages: true }])(
    'refuses unbounded listings %j',
    async (settings) => {
      const { service, input } = setup(settings);
      await expect(service.connect(input)).rejects.toThrow();
    },
  );
  it.each([
    'http://mcp.example/mcp',
    'https://localhost/mcp',
    'https://127.0.0.1/mcp',
    'https://blocked.example/mcp',
    'https://user:pass@mcp.example/mcp',
  ])('refuses unsafe URL %s before fetch', async (url) => {
    const { service, input, fetcher } = setup();
    await expect(service.connect({ ...input, url })).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each([
    'host',
    'content-length',
    'Content-Type',
    'accept',
    'connection',
    'transfer-encoding',
    'cookie',
    'mcp-session-id',
    'mcp-protocol-version',
    'bad header',
  ])('refuses credential header %s', async (name) => {
    const { service, input, fetcher } = setup();
    await expect(
      service.connect({ ...input, auth: { credential: { kind: 'header', name, value: CREDENTIAL_SECRET } } }),
    ).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('saves only successful credentials, scopes by owner and origin, keeps on dispose and forgets explicitly', async () => {
    const { service, input, seen } = setup();
    const first = await service.connect({
      ...input,
      auth: { credential: { kind: 'header', name: 'X-Key', value: CREDENTIAL_SECRET }, saveAs: CREDENTIAL_ID },
    });
    await first.dispose();
    const second = await service.connect({ ...input, auth: { credentialId: CREDENTIAL_ID } });
    expect(seen.every((request) => request.headers.get('x-key') === CREDENTIAL_SECRET)).toBe(true);
    await expect(
      service.connect({ ...input, url: OTHER_SERVER_URL, auth: { credentialId: CREDENTIAL_ID } }),
    ).rejects.toThrow('origin');
    await expect(
      service.connect({ ...input, owner: 'another', auth: { credentialId: CREDENTIAL_ID } }),
    ).rejects.toThrow();
    await second.dispose();
    await service.forgetCredential(input.owner, CREDENTIAL_ID);
    await expect(service.connect({ ...input, auth: { credentialId: CREDENTIAL_ID } })).rejects.toThrow();
  });
  it('does not save after a failed connect and sanitizes authentication failures', async () => {
    const { service, input, vault } = setup({ fail: true });
    await expect(
      service.connect({
        ...input,
        auth: { credential: { kind: 'bearer', token: 'never-echo-this' }, saveAs: CREDENTIAL_ID },
      }),
    ).rejects.toThrow('credentials rejected');
    expect(await vault.privateConnections.get(`${encodeURIComponent(input.owner)}/${CREDENTIAL_ID}`)).toBeUndefined();
  });
  it('bounds results, retires on lifetime abort and service withdrawal', async () => {
    const { service, input, lifetime } = setup({ oversize: true });
    const connection = await service.connect(input);
    await expect(connection.callTool(TOOL_NAME, { text: FIXTURE_TEXT })).rejects.toThrow('size limit');
    lifetime.abort();
    expect(service.isLive(connection)).toBe(false);
    await service.dispose();
    await expect(service.connect(input)).rejects.toThrow('retired');
  });
  it('bounds App records per connection and returns detached definitions', async () => {
    const { service, input } = setup();
    const connection = await service.connect(input);
    const definitions = await connection.listTools();
    definitions[0]!.name = MUTATED_VALUE;
    let first = '';
    let last = '';
    for (let index = 0; index < 257; index++) {
      const result = await connection.callTool(
        TOOL_NAME,
        { text: FIXTURE_TEXT },
        { invocation: { toolName: WRAPPER_TOOL_NAME, toolCallId: `call${index}` } },
      );
      last = (result.details as { privateMcp: { invocationId: string } }).privateMcp.invocationId;
      if (!index) first = last;
    }
    expect(service.invocation(first)).toBeUndefined();
    expect(service.invocation(last)).toBeDefined();
    const unbound = await connection.callTool(TOOL_NAME, { text: FIXTURE_TEXT });
    expect(unbound.details).not.toHaveProperty('privateMcp');
    expect((unbound.details as Record<string, unknown>).app).toBeUndefined();
    await service.dispose();
  });
  it('refuses redirects without sending credentials to another origin', async () => {
    const requests: Request[] = [];
    const fetcher = vi.fn(async (request: Request) => {
      requests.push(request);
      return new Response(null, { status: 307, headers: { location: OTHER_SERVER_URL } });
    }) as unknown as typeof fetch;
    const service = createMcpConnectionsService({
      vault: () => undefined,
      policy: () => ({ blockedHosts: [], fetch: fetcher }),
    });
    await expect(
      service.connect({
        owner: OWNER_NAME,
        url: SERVER_URL,
        lifetime: new AbortController().signal,
        auth: { credential: { kind: 'bearer', token: CREDENTIAL_SECRET } },
      }),
    ).rejects.toThrow();
    expect(requests.every((request) => new URL(request.url).origin === 'https://mcp.example')).toBe(true);
  });
  it('refuses raw responses over 4 MiB', async () => {
    const fetcher = vi.fn(
      async () => new Response(FIXTURE_TEXT.repeat(4 * 1024 * 1024 + 1)),
    ) as unknown as typeof fetch;
    const service = createMcpConnectionsService({
      vault: () => undefined,
      policy: () => ({ blockedHosts: [], fetch: fetcher }),
    });
    await expect(
      service.connect({ owner: OWNER_NAME, url: SERVER_URL, lifetime: new AbortController().signal }),
    ).rejects.toThrow();
  });
  it('direct credentials work without a vault, saved operations do not', async () => {
    const { fetcher } = fixture();
    const service = createMcpConnectionsService({
      vault: () => undefined,
      policy: () => ({ blockedHosts: [], fetch: fetcher }),
    });
    const input = { owner: OWNER_NAME, url: SERVER_URL, lifetime: new AbortController().signal };
    const connection = await service.connect({
      ...input,
      auth: { credential: { kind: 'bearer', token: CREDENTIAL_SECRET } },
    });
    await expect(service.connect({ ...input, auth: { credentialId: MISSING_CREDENTIAL_ID } })).rejects.toThrow('vault');
    await expect(
      service.connect({
        ...input,
        auth: { credential: { kind: 'bearer', token: CREDENTIAL_SECRET }, saveAs: MISSING_CREDENTIAL_ID },
      }),
    ).rejects.toThrow('vault');
    await expect(service.forgetCredential(OWNER_NAME, MISSING_CREDENTIAL_ID)).rejects.toThrow('vault');
    await connection.dispose();
  });
  it.each([
    { toolCallId: '', toolName: WRAPPER_TOOL_NAME },
    { toolCallId: 7, toolName: WRAPPER_TOOL_NAME },
    { toolCallId: CALL_ID, toolName: FIXTURE_TEXT.repeat(OVERSIZED_LENGTH) },
  ])('validates invocation before an upstream side effect', async (invocation) => {
    const { service, input, fetcher } = setup();
    const connection = await service.connect(input);
    const before = vi.mocked(fetcher).mock.calls.length;
    await expect(
      connection.callTool(
        TOOL_NAME,
        { text: FIXTURE_TEXT },
        { invocation: invocation as { toolCallId: string; toolName: string } },
      ),
    ).rejects.toThrow('Invalid App invocation');
    expect(vi.mocked(fetcher).mock.calls).toHaveLength(before);
    await service.dispose();
  });
  it('snapshots caller-owned identity and lifetime', async () => {
    const { service, input, lifetime } = setup();
    const connection = await service.connect(input);
    input.owner = MUTATED_VALUE;
    input.lifetime = new AbortController().signal;
    const result = await connection.callTool(
      TOOL_NAME,
      { text: FIXTURE_TEXT },
      { invocation: { toolName: WRAPPER_TOOL_NAME, toolCallId: CALL_ID } },
    );
    expect(result.details).toMatchObject({ server: PLUGIN_OWNER, tool: WRAPPER_TOOL_NAME });
    lifetime.abort();
    expect(service.isLive(connection)).toBe(false);
    await service.dispose();
  });
  it('closes a connection when saving to the vault fails', async () => {
    const { service, input, vault } = setup();
    const save = vi.spyOn(vault.privateConnections, 'put').mockRejectedValueOnce(new Error(VAULT_FAILURE));
    await expect(
      service.connect({
        ...input,
        auth: { credential: { kind: 'bearer', token: CREDENTIAL_SECRET }, saveAs: CREDENTIAL_ID },
      }),
    ).rejects.toThrow(VAULT_FAILURE);
    expect(save).toHaveBeenCalledOnce();
    await service.dispose();
    expect(await vault.privateConnections.get(`${encodeURIComponent(input.owner)}/${CREDENTIAL_ID}`)).toBeUndefined();
  });
  it.each([undefined, '', 'Bad Owner', '@test/plugin!'])('rejects invalid owners %s', async (owner) => {
    const { service, input, fetcher } = setup();
    await expect(service.connect({ ...input, owner: owner as string })).rejects.toThrow('owner');
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each(['', 'line\r\nbreak', '${vault:secret}', FIXTURE_TEXT.repeat(4097)])(
    'rejects unsafe secret values',
    async (token) => {
      const { service, input, fetcher } = setup();
      await expect(service.connect({ ...input, auth: { credential: { kind: 'bearer', token } } })).rejects.toThrow(
        'credential',
      );
      expect(fetcher).not.toHaveBeenCalled();
    },
  );
  it('refuses oversized App allowlists before opening a transport', async () => {
    const { service, input, fetcher } = setup();
    await expect(service.connect({ ...input, appTools: Array(OVERSIZED_LENGTH).fill(TOOL_NAME) })).rejects.toThrow(
      'allowlist',
    );
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('preserves caller cancellation', async () => {
    const { service, input } = setup();
    const controller = new AbortController();
    controller.abort();
    await expect(service.connect(input, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    const connection = await service.connect(input);
    await expect(
      connection.callTool(TOOL_NAME, { text: FIXTURE_TEXT }, { signal: controller.signal }),
    ).rejects.toMatchObject({
      name: 'AbortError',
    });
    await service.dispose();
  });
  it('requires the edge policy gate without calling load', async () => {
    const remote = fixture();
    const load = vi.fn();
    let enabled = false;
    const service = createMcpConnectionsService({
      vault: () => undefined,
      policy: () => (enabled ? { blockedHosts: [], fetch: remote.fetcher, load } : undefined),
    });
    const input = { owner: OWNER_NAME, url: SERVER_URL, lifetime: new AbortController().signal };
    await expect(service.connect(input)).rejects.toThrow('not enabled');
    enabled = true;
    const connection = await service.connect(input);
    expect(load).not.toHaveBeenCalled();
    await connection.dispose();
  });
});

const REFUSED = 'Private MCP authorization failed.';
const requests = (fetcher: typeof fetch) => vi.mocked(fetcher).mock.calls.length;
const RPC_METHODS = ['listTools', 'callTool', 'readAppResource'] as const;

describe('private MCP authorization guard', () => {
  it.each(['selection change', 'abort', 'authorization refusal'] as const)(
    'reports a sanitized close failure after %s',
    async (reason) => {
      const warn = vi.fn();
      const { fetcher } = fixture({});
      const selection = createMcpSelection();
      const service = createMcpConnectionsService({
        logger: { warn },
        vault: () => undefined,
        policy: () => ({ blockedHosts: [], fetch: fetcher }),
        selection,
      });
      const lifetime = new AbortController();
      const authorize = vi.fn(async () => undefined);
      const connection = await service.connect({
        owner: PLUGIN_OWNER,
        url: SERVER_URL,
        lifetime: lifetime.signal,
        authorize,
      });
      const dispose = connection.dispose.bind(connection);
      vi.spyOn(connection, 'dispose').mockImplementationOnce(async () => {
        await dispose();
        throw new Error('sensitive transport detail');
      });
      if (reason === 'selection change') selection.invalidate();
      else if (reason === 'abort') lifetime.abort();
      else {
        authorize.mockRejectedValueOnce(new Error('sensitive denial'));
        await expect(connection.listTools()).rejects.toMatchObject({
          message: REFUSED,
          cause: { message: 'Connection cleanup failed.' },
        });
      }
      expect(service.isLive(connection)).toBe(false);
      if (reason !== 'authorization refusal')
        await vi.waitFor(() =>
          expect(warn).toHaveBeenCalledExactlyOnceWith(
            `Private MCP connection cleanup failed after ${reason} (Error).`,
          ),
        );
      await service.dispose();
    },
  );
  it('preserves safe error code metadata on cleanup failure without leaking the raw message', async () => {
    const warn = vi.fn();
    const { fetcher } = fixture({});
    const selection = createMcpSelection();
    const service = createMcpConnectionsService({
      logger: { warn },
      vault: () => undefined,
      policy: () => ({ blockedHosts: [], fetch: fetcher }),
      selection,
    });
    const lifetime = new AbortController();
    const connection = await service.connect({
      owner: PLUGIN_OWNER,
      url: SERVER_URL,
      lifetime: lifetime.signal,
    });
    const dispose = connection.dispose.bind(connection);
    vi.spyOn(connection, 'dispose').mockImplementationOnce(async () => {
      await dispose();
      throw Object.assign(new Error('Bearer top-secret-token'), { code: 'ECONNRESET' });
    });
    selection.invalidate();
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        'Private MCP connection cleanup failed after selection change (Error (ECONNRESET)).',
      ),
    );
    expect(warn.mock.calls[0]?.[0]).not.toContain('top-secret-token');
    await service.dispose();
  });
  it('advertises the fail-closed capability', () => {
    expect(setup().service.supportsAuthorization).toBe(true);
  });
  it('passes a detached phase-tagged descriptor before and after every RPC including connect', async () => {
    const { service, input } = setup();
    const seen: PoMcpAuthorizationRequest[] = [];
    const authorize = vi.fn((_signal: AbortSignal, request: PoMcpAuthorizationRequest) => {
      seen.push(structuredClone(request));
      if (request.arguments) (request.arguments as Record<string, unknown>).text = 'tampered';
    });
    const connection = await service.connect({ ...input, authorize, appTools: [TOOL_NAME] });
    expect(seen.splice(0)).toEqual([
      { phase: 'before', method: INITIALIZE_METHOD },
      { phase: 'after', method: INITIALIZE_METHOD },
      { phase: 'before', method: LIST_TOOLS_METHOD },
      { phase: 'after', method: LIST_TOOLS_METHOD },
    ]);
    await connection.listTools();
    expect(seen.splice(0)).toEqual([
      { phase: 'before', method: LIST_TOOLS_METHOD },
      { phase: 'after', method: LIST_TOOLS_METHOD },
    ]);
    const args = { text: FIXTURE_TEXT };
    const result = await connection.callTool(TOOL_NAME, args, {
      invocation: { toolCallId: CALL_ID, toolName: WRAPPER_TOOL_NAME },
    });
    const call = { method: CALL_TOOL_METHOD, name: TOOL_NAME, arguments: { text: FIXTURE_TEXT } };
    expect(seen.splice(0)).toEqual([
      { phase: 'before', ...call },
      { phase: 'after', ...call },
    ]);
    expect(args).toEqual({ text: FIXTURE_TEXT });
    const id = (result.details as { privateMcp: { invocationId: string } }).privateMcp.invocationId;
    expect(service.invocation(id)?.args).toEqual({ text: FIXTURE_TEXT });
    await connection.readAppResource(TOOL_NAME);
    expect(seen.splice(0)).toEqual([
      { phase: 'before', method: READ_RESOURCE_METHOD, name: TOOL_NAME },
      { phase: 'after', method: READ_RESOURCE_METHOD, name: TOOL_NAME },
    ]);
    await service.dispose();
  });
  it('rechecks authorization before every tool-list page', async () => {
    const { service, input, fetcher } = setup({ repeat: true });
    let pages = 0;
    let sentAfterFirstPage = 0;
    const authorize = vi.fn((_signal: AbortSignal, request: PoMcpAuthorizationRequest) => {
      if (request.method !== LIST_TOOLS_METHOD) return;
      if (request.phase === 'after') sentAfterFirstPage = requests(fetcher);
      else if (++pages > 1) throw new Error('revoked');
    });
    try {
      await expect(service.connect({ ...input, authorize })).rejects.toMatchObject({ message: REFUSED });
      expect(pages).toBe(2);
      expect(requests(fetcher)).toBe(sentAfterFirstPage);
    } finally {
      await service.dispose();
    }
  });
  it('lets the guard refuse App-supplied arguments before dispatch and retires the connection', async () => {
    const { service, input, fetcher } = setup();
    const authorize = vi.fn((_signal: AbortSignal, request: PoMcpAuthorizationRequest) => {
      if (
        request.phase === 'before' &&
        request.method === CALL_TOOL_METHOD &&
        request.arguments?.text === OTHER_CALL_SITE
      )
        throw new Error('scope');
    });
    const connection = await service.connect({ ...input, authorize });
    const sent = requests(fetcher);
    await expect(connection.callTool(TOOL_NAME, { text: OTHER_CALL_SITE })).rejects.toMatchObject({ message: REFUSED });
    expect(requests(fetcher)).toBe(sent);
    expect(service.isLive(connection)).toBe(false);
  });
  it('refuses a connection whose guard fails before any network and hides the reason', async () => {
    const { service, input, fetcher } = setup();
    const authorize = vi.fn(() => {
      throw new Error('upstream secret detail');
    });
    await expect(service.connect({ ...input, authorize })).rejects.toMatchObject({ message: REFUSED });
    expect(authorize).toHaveBeenCalledOnce();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('refuses a non-function guard before any network', async () => {
    const { service, input, fetcher } = setup();
    await expect(service.connect({ ...input, authorize: 'nope' as unknown as () => void })).rejects.toThrow(
      'Invalid MCP authorization guard',
    );
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each(RPC_METHODS)('refuses %s before dispatch, retires the connection and never retries', async (method) => {
    const { service, input, fetcher } = setup();
    let allowed = true;
    const authorize = vi.fn(() => {
      if (!allowed) throw new Error(REVOCATION_DETAIL);
    });
    const connection = await service.connect({ ...input, authorize });
    const run = () =>
      method === 'listTools'
        ? connection.listTools()
        : method === 'callTool'
          ? connection.callTool(TOOL_NAME, { text: FIXTURE_TEXT })
          : connection.readAppResource(TOOL_NAME);
    const sent = requests(fetcher);
    const guards = authorize.mock.calls.length;
    allowed = false;
    await expect(run()).rejects.toMatchObject({ message: REFUSED });
    expect(requests(fetcher)).toBe(sent);
    expect(authorize).toHaveBeenCalledTimes(guards + 1);
    expect(service.isLive(connection)).toBe(false);
    await expect(run()).rejects.toThrow();
    expect(requests(fetcher)).toBe(sent);
    expect(authorize).toHaveBeenCalledTimes(guards + 1);
  });
  it.each(RPC_METHODS)(
    'discards the %s result, revokes retained App records and retires when the guard fails after dispatch',
    async (method) => {
      const { service, input, fetcher } = setup();
      let armedAt: number | undefined;
      const authorize = vi.fn(() => {
        if (armedAt !== undefined && requests(fetcher) > armedAt) throw new Error(REVOCATION_DETAIL);
      });
      const connection = await service.connect({ ...input, authorize, appTools: [TOOL_NAME] });
      const earlier = await connection.callTool(
        TOOL_NAME,
        { text: FIXTURE_TEXT },
        { invocation: { toolCallId: CALL_ID, toolName: WRAPPER_TOOL_NAME } },
      );
      const id = (earlier.details as { privateMcp: { invocationId: string } }).privateMcp.invocationId;
      expect(service.invocation(id)).toBeDefined();
      armedAt = requests(fetcher);
      const run = () =>
        method === 'listTools'
          ? connection.listTools()
          : method === 'callTool'
            ? connection.callTool(
                TOOL_NAME,
                { text: FIXTURE_TEXT },
                { invocation: { toolCallId: 'next', toolName: WRAPPER_TOOL_NAME } },
              )
            : connection.readAppResource(TOOL_NAME);
      await expect(run()).rejects.toMatchObject({ message: REFUSED });
      expect(requests(fetcher)).toBe(armedAt + 1);
      expect(service.invocation(id)).toBeUndefined();
      expect(service.isLive(connection)).toBe(false);
      await expect(run()).rejects.toThrow();
      expect(requests(fetcher)).toBe(armedAt + 1);
    },
  );
  it('cancels queued private calls before authorization without blocking discovery', async () => {
    const { service, input } = setup();
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = 0;
    const connection = await service.connect({
      ...input,
      authorize: async (_, request) => {
        if (request.phase === 'before' && request.method === CALL_TOOL_METHOD) {
          started++;
          await stalled;
        }
      },
    });
    const runs = Array.from({ length: 16 }, () => connection.callTool(TOOL_NAME, { text: FIXTURE_TEXT }));
    await vi.waitFor(() => expect(started).toBe(16));
    const controller = new AbortController();
    const queued = connection.callTool(TOOL_NAME, { text: FIXTURE_TEXT }, { signal: controller.signal });
    controller.abort();
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
    expect(await connection.listTools()).toHaveLength(1);
    release();
    await Promise.all(runs);
    expect(started).toBe(16);
    await Promise.all([service.dispose(), service.dispose()]);
  });
  it('preserves caller cancellation while the guard is pending without retiring', async () => {
    const { service, input, fetcher } = setup();
    let hold = false;
    const authorize = vi.fn((signal: AbortSignal) =>
      hold
        ? new Promise<void>((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          })
        : undefined,
    );
    const connection = await service.connect({ ...input, authorize });
    const sent = requests(fetcher);
    const controller = new AbortController();
    hold = true;
    const call = connection.callTool(TOOL_NAME, { text: FIXTURE_TEXT }, { signal: controller.signal });
    controller.abort();
    await expect(call).rejects.toMatchObject({ name: 'AbortError' });
    expect(requests(fetcher)).toBe(sent);
    expect(service.isLive(connection)).toBe(true);
    hold = false;
    expect((await connection.callTool(TOOL_NAME, { text: FIXTURE_TEXT })).content).toEqual([
      { type: 'text', text: TOOL_RESPONSE },
    ]);
    await service.dispose();
  });
  it.each(['connection', 'service', 'lifetime'] as const)(
    'never dispatches when the %s is retired while the guard is pending',
    async (target) => {
      const { service, input, fetcher, lifetime } = setup();
      let hold = false;
      let release = () => {};
      const authorize = vi.fn(() =>
        hold
          ? new Promise<void>((resolve) => {
              release = resolve;
            })
          : undefined,
      );
      const connection = await service.connect({ ...input, authorize });
      const sent = requests(fetcher);
      hold = true;
      const call = connection.callTool(TOOL_NAME, { text: FIXTURE_TEXT });
      if (target === 'connection') await connection.dispose();
      else if (target === 'service') await service.dispose();
      else lifetime.abort();
      release();
      await expect(call).rejects.toThrow();
      expect(requests(fetcher)).toBe(sent);
      expect(service.isLive(connection)).toBe(false);
    },
  );
  it('reads the guard once when connecting', async () => {
    const { service, input } = setup();
    const authorize = vi.fn();
    let reads = 0;
    const guarded = { ...input };
    Object.defineProperty(guarded, 'authorize', {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1
          ? authorize
          : () => {
              throw new Error('swapped');
            };
      },
    });
    const connection = await service.connect(guarded);
    await connection.listTools();
    await connection.callTool(TOOL_NAME, { text: FIXTURE_TEXT });
    expect(reads).toBe(1);
    expect(authorize).toHaveBeenCalled();
    expect(service.isLive(connection)).toBe(true);
    await service.dispose();
  });
});
