import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { MemoryTokenStore } from '@agimon-ai/po-mcp-proxy';
import { describe, expect, it, vi } from 'vitest';

import type { McpTestServerInput } from '../src/schemas/mcpTestServer';
import type { McpSession } from '../src/services/mcpSession';
import { createSessionServers } from '../src/services/sessionServers';
import type { SessionServerEntry, SessionServerResult } from '../src/services/sessionServers/type';
import type { McpSessionServerRegistration } from '../src/types/sessionServers';
function fixture(environment: Readonly<Record<string, string | undefined>> = {}) {
  const entries = new Map<string, SessionServerEntry>();
  const controller = new AbortController();
  let help = true;
  const connect = vi.fn().mockResolvedValue(undefined);
  const remove = vi.fn().mockResolvedValue(undefined);
  const invoke = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'pong' }] });
  const session = {
    hasConfiguredServer: (name: string) => name === 'configured',
    getServers: () => [...entries.keys()].map((name) => ({ name, state: 'connected', tools: [{ toolName: 'ping' }] })),
    connectSessionServer: connect,
    removeSessionServer: remove,
  } as unknown as McpSession;
  const service = createSessionServers({
    session,
    entries,
    environment,
    invoke,
    assertLocalAdmitted(signal) {
      const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      combined.throwIfAborted();
      return combined;
    },
    assertAdmitted(sessionId, signal) {
      if (sessionId !== 'owner') throw new Error('Another session.');
      if (!help) throw new Error('Help mode is not active.');
      const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      combined.throwIfAborted();
      return combined;
    },
  });
  const run: PoCodemodeRun = { sessionId: 'owner', caller: 'main', signal: controller.signal, onDispose: vi.fn() };
  const members = service.namespace.bind(run) as {
    add(server: unknown): Promise<SessionServerResult>;
    remove(name: unknown): Promise<SessionServerResult>;
    list(): Promise<SessionServerResult[]>;
  };
  const execution = { sessionId: 'owner' } as PoHeadlessExecutionContext;
  return {
    ...service,
    entries,
    connect,
    remove,
    invoke,
    controller,
    run,
    members,
    execution,
    helpOff: () => {
      help = false;
    },
  };
}

const server: McpTestServerInput = { name: 'trial', url: 'https://example.test/mcp' };

describe('portable identity-owned registrations', () => {
  const input = { name: 'dev', url: 'http://localhost:49123/mcp' };

  it.each(['http', 'sse'] as const)(
    'connects no-auth %s without OAuth and survives establishment signal completion',
    async (type) => {
      const current = fixture();
      const signal = new AbortController();
      const handle = await current.mcp.register({ ...input, type }, signal.signal);
      signal.abort();
      expect(handle.snapshot()).toEqual({ name: 'dev', status: 'connected', tools: ['ping'] });
      expect(current.entries.get('dev')).toMatchObject({
        localOnly: true,
        config: { transport: type, config: { oauth: false } },
      });
      await expect(current.localServers.detach('dev')).rejects.toThrow('Unknown');
      await expect(current.sessionServers.deregister('dev')).rejects.toThrow('Unknown');
      expect(await handle.invoke('ping', { value: 1 })).toEqual({ content: [{ type: 'text', text: 'pong' }] });
      expect(current.invoke).toHaveBeenCalledWith('dev', 'ping', { value: 1 }, expect.any(AbortSignal));
      const snapshot = handle.snapshot();
      snapshot.tools.push('fake');
      expect(handle.snapshot().tools).toEqual(['ping']);
      await Promise.all([handle.dispose(), handle.dispose()]);
      expect(current.remove).toHaveBeenCalledOnce();
      expect(handle.snapshot()).toEqual({ name: 'dev', status: 'removed', tools: [] });
      await expect(handle.invoke('ping')).rejects.toThrow('retired');
    },
  );

  it('never invokes, observes, or removes a replacement through a stale handle', async () => {
    const current = fixture();
    const first = await current.mcp.register(input);
    await current.members.remove(input.name);
    const replacement = await current.mcp.register(input);
    await first.dispose();
    expect(first.snapshot().status).toBe('removed');
    await expect(first.invoke('ping')).rejects.toThrow('retired');
    expect(current.invoke).not.toHaveBeenCalled();
    expect(replacement.snapshot().status).toBe('connected');
    expect(current.remove).toHaveBeenCalledOnce();
    await replacement.dispose();
  });

  it('reserves teardown names, awaits shared disposal, and scrubs credentials and tokens', async () => {
    const current = fixture();
    const handle = await current.mcp.register({ ...input, apiKey: { mode: 'bearer', value: 'private' } });
    const entry = current.entries.get(input.name)!;
    await entry.tokenStore.write(input.name, {
      serverUrl: input.url,
      tokens: { access_token: 'secret', token_type: 'Bearer' },
    });
    let finish!: () => void;
    current.remove.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const external = current.members.remove(input.name);
    const disposal = handle.dispose();
    let disposed = false;
    void disposal.then(() => {
      disposed = true;
    });
    await expect(current.mcp.register(input)).rejects.toThrow('already in use');
    expect(entry.apiKey).toBeUndefined();
    expect(disposed).toBe(false);
    finish();
    await Promise.all([external, disposal]);
    expect(await entry.tokenStore.read(input.name)).toBeUndefined();
  });

  it('cancels registration during cold proxy loading before dialing', async () => {
    const current = fixture();
    const pending = current.mcp.register(input);
    current.retire();
    await expect(pending).rejects.toThrow();
    expect(current.connect).not.toHaveBeenCalled();
    expect(current.entries.size).toBe(0);
  });

  it('retirement cancels pending establishment, scrubs entries, and refuses future work', async () => {
    const current = fixture();
    let finish!: () => void;
    current.connect.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const pending = current.mcp.register({ ...input, apiKey: { mode: 'bearer', value: 'private' } });
    await vi.waitFor(() => expect(current.connect).toHaveBeenCalledOnce());
    const entry = current.entries.get(input.name)!;
    current.retire();
    expect(entry.apiKey).toBeUndefined();
    expect(current.entries.size).toBe(0);
    expect(current.connect.mock.calls[0][2].aborted).toBe(true);
    finish();
    await expect(pending).rejects.toThrow();
    await expect(current.mcp.register(input)).rejects.toThrow('retired');
  });

  it('permits cleanup after cancellation and keeps failed disposal observable', async () => {
    const current = fixture();
    const handle = await current.mcp.register(input);
    current.controller.abort();
    current.remove.mockRejectedValueOnce(new Error('Cannot close.'));
    await expect(handle.dispose()).rejects.toThrow('Cannot close');
    await expect(handle.dispose()).rejects.toThrow('Cannot close');
    expect(current.remove).toHaveBeenCalledOnce();
  });

  it.each(['https://example.test/mcp', 'http://example.test:49123/mcp', 'http://localhost/mcp'])(
    'refuses unsafe no-auth destinations: %s',
    async (url) => {
      const current = fixture();
      await expect(current.mcp.register({ ...input, url })).rejects.toThrow();
      expect(current.connect).not.toHaveBeenCalled();
    },
  );
});

describe('local package attachments', () => {
  it('attaches without Help and returns the normal MCP tool projection', async () => {
    const current = fixture();
    current.helpOff();
    expect(await current.localServers.attach({ name: 'dev', url: 'http://127.0.0.1:49123/mcp' })).toEqual({
      name: 'dev',
      status: 'connected',
      tools: ['ping'],
    });
    expect(current.entries.get('dev')!.tokenStore).toBeInstanceOf(MemoryTokenStore);
    expect(current.entries.get('dev')!.config).toMatchObject({ config: { oauth: false } });
    await current.localServers.detach('dev');
    expect(current.remove).toHaveBeenCalledWith('dev');
    expect(current.entries.size).toBe(0);
  });

  it('cannot remove a name reused by Help after the session overlay is retired', async () => {
    const current = fixture();
    await current.localServers.attach({ name: 'dev', url: 'http://127.0.0.1:49123/mcp' });
    current.entries.clear();
    await current.members.add({ ...server, name: 'dev' });
    await expect(current.localServers.detach('dev')).rejects.toThrow('Unknown local');
    expect(current.remove).not.toHaveBeenCalled();
  });

  it.each([
    'https://example.test:49123/mcp',
    'http://example.test:49123/mcp',
    'http://127.0.0.1/mcp',
    'http://user:pass@localhost:49123/mcp',
    'file:///tmp/mcp',
    'http://localhost.evil.test:49123/mcp',
    'http://0.0.0.0:49123/mcp',
    'http://${HOST}:49123/mcp',
  ])('refuses nonlocal or implicit-port attachment %s', async (url) => {
    const current = fixture();
    await expect(current.localServers.attach({ name: 'dev', url })).rejects.toThrow();
    expect(current.connect).not.toHaveBeenCalled();
    expect(current.entries.size).toBe(0);
  });

  it('rejects credentials and cannot detach a Help-owned server', async () => {
    const current = fixture();
    await current.members.add(server);
    await expect(current.localServers.detach('trial')).rejects.toThrow();
    await expect(
      current.localServers.attach({
        name: 'dev',
        url: 'http://localhost:49123/mcp',
        headers: { Authorization: 'secret' },
      } as unknown as Parameters<typeof current.localServers.attach>[0]),
    ).rejects.toThrow();
    expect(current.remove).not.toHaveBeenCalled();
    current.controller.abort();
    await expect(current.localServers.attach({ name: 'dev', url: 'http://localhost:49123/mcp' })).rejects.toThrow();
  });
});

describe('API-key package registrations', () => {
  const registration: McpSessionServerRegistration = {
    name: 'dev',
    url: 'https://example.test/mcp',
    apiKey: { mode: 'bearer', environmentVariable: 'DEV_KEY' },
  };

  it('connects outside Help using only the admitted environment and keeps credentials out of config/results', async () => {
    const current = fixture({ DEV_KEY: 'session-key' });
    current.helpOff();
    const result = await current.sessionServers.register(registration);
    expect(result).toEqual({ name: 'dev', status: 'connected', tools: ['ping'] });
    const entry = current.entries.get('dev')!;
    expect(entry.apiKey).toEqual({ auth: { type: 'api-key', mode: 'bearer' }, value: 'session-key' });
    expect(entry.config).toMatchObject({ config: { auth: { type: 'api-key', mode: 'bearer' } } });
    expect(JSON.stringify([entry.config, result])).not.toContain('session-key');
    expect(entry.tokenStore).toBeInstanceOf(MemoryTokenStore);
    expect(entry.localOnly).toBeUndefined();
    current.controller.abort();
    await current.sessionServers.deregister('dev');
    expect(current.entries.size).toBe(0);
    expect(current.remove).toHaveBeenCalledWith('dev');
  });

  it('accepts a raw custom-header key without interpolating its literal value', async () => {
    const current = fixture({ KEY: 'do-not-substitute' });
    await current.sessionServers.register({
      ...registration,
      url: 'http://localhost:49123/mcp',
      type: 'sse',
      apiKey: { mode: 'header', name: 'X-Api-Key', value: '${KEY}' },
    });
    expect(current.entries.get('dev')!.apiKey).toEqual({
      auth: { type: 'api-key', mode: 'header', name: 'X-Api-Key' },
      value: '${KEY}',
    });
    expect(current.entries.get('dev')!.config.transport).toBe('sse');
  });

  it.each([
    { url: 'http://remote.test/mcp' },
    { url: 'http://localhost/mcp' },
    { url: 'https://user:secret@example.test/mcp' },
    { url: 'https://example.test/mcp#fragment' },
    { url: 'https://${HOST}/mcp' },
    { apiKey: { mode: 'bearer', value: 'a\r\nb' } },
    { apiKey: { mode: 'bearer', value: 'a', environmentVariable: 'DEV_KEY' } },
    { apiKey: { mode: 'bearer', environmentVariable: 'MISSING' } },
    { apiKey: { mode: 'header', name: 'Authorization', value: 'a' } },
    { apiKey: { mode: 'header', name: 'Cookie', value: 'a' } },
    { apiKey: { mode: 'header', name: 'bad header', value: 'a' } },
    { oauth: {} },
    { headers: { Authorization: 'do-not-use' } },
    { name: 'configured' },
    { name: '__proto__' },
  ])('rejects invalid or unsafe registration before connection: %j', async (overrides) => {
    const current = fixture({ DEV_KEY: 'session-key' });
    await expect(
      current.sessionServers.register({ ...registration, ...overrides } as McpSessionServerRegistration),
    ).rejects.toThrow();
    expect(current.connect).not.toHaveBeenCalled();
    expect(current.entries.size).toBe(0);
  });

  it('rejects unavailable or inherited environment values without exposing them', async () => {
    for (const environment of [{ DEV_KEY: 'bad\nsecret' }, Object.create({ DEV_KEY: 'inherited' })]) {
      const current = fixture(environment);
      await expect(current.sessionServers.register(registration)).rejects.toThrow('credential is unavailable');
      expect(current.connect).not.toHaveBeenCalled();
    }
  });

  it('never replaces another registration or removes Help/local/reused entries', async () => {
    const current = fixture({ DEV_KEY: 'session-key' });
    await current.sessionServers.register(registration);
    const first = current.entries.get('dev');
    await expect(current.sessionServers.register(registration)).rejects.toThrow('already in use');
    expect(current.entries.get('dev')).toBe(first);
    current.entries.clear();
    await current.members.add({ ...server, name: 'dev' });
    await expect(current.sessionServers.deregister('dev')).rejects.toThrow('Unknown');
    await current.localServers.attach({ name: 'local', url: 'http://localhost:49123/mcp' });
    await expect(current.sessionServers.deregister('local')).rejects.toThrow('Unknown');
    expect(current.remove).not.toHaveBeenCalled();
  });

  it('rolls back failed or cancelled connections and refuses registration after session shutdown', async () => {
    const failed = fixture({ DEV_KEY: 'session-key' });
    failed.connect.mockRejectedValue(new Error('Connection failed.'));
    await expect(failed.sessionServers.register(registration)).rejects.toThrow('Connection failed');
    expect(failed.entries.size).toBe(0);
    expect(failed.remove).toHaveBeenCalledWith('dev');
    const current = fixture({ DEV_KEY: 'session-key' });
    let finish!: () => void;
    current.connect.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const signal = new AbortController();
    const pending = current.sessionServers.register(registration, signal.signal);
    await vi.waitFor(() => expect(current.connect).toHaveBeenCalledOnce());
    signal.abort();
    finish();
    await expect(pending).rejects.toThrow();
    expect(current.entries.size).toBe(0);
    current.controller.abort();
    await expect(current.sessionServers.register(registration)).rejects.toThrow();
  });
});

describe('registration ownership while connecting', () => {
  it('can deregister a pending API-key connection without claiming its same-name replacement', async () => {
    const current = fixture();
    let finish!: () => void;
    current.connect.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const pending = current.sessionServers.register({
      name: 'dev',
      url: 'https://example.test/mcp',
      apiKey: { mode: 'bearer', value: 'test-key' },
    });
    await vi.waitFor(() => expect(current.connect).toHaveBeenCalledOnce());
    await current.sessionServers.deregister('dev');
    await current.members.add({ ...server, name: 'dev' });
    const replacement = current.entries.get('dev');
    finish();
    await expect(pending).rejects.toThrow('retired');
    await expect(current.sessionServers.deregister('dev')).rejects.toThrow('Unknown');
    expect(current.entries.get('dev')).toBe(replacement);
    expect(current.remove).toHaveBeenCalledOnce();
  });

  it('drops ownership references when the runtime ends', async () => {
    const current = fixture();
    await current.sessionServers.register({
      name: 'dev',
      url: 'https://example.test/mcp',
      apiKey: { mode: 'bearer', value: 'test-key' },
    });
    current.entries.clear();
    current.clear();
    await expect(current.sessionServers.deregister('dev')).rejects.toThrow('Unknown');
  });

  it('re-admits after connecting while the host still applies the tools that connect registered', async () => {
    const entries = new Map<string, SessionServerEntry>();
    let settling = false;
    const admissions: (boolean | undefined)[] = [];
    const service = createSessionServers({
      session: {
        hasConfiguredServer: () => false,
        getServers: () =>
          [...entries.keys()].map((name) => ({ name, state: 'connected', tools: [{ toolName: 'ping' }] })),
        connectSessionServer: vi.fn(async () => {
          settling = true;
        }),
        removeSessionServer: vi.fn().mockResolvedValue(undefined),
      } as unknown as McpSession,
      entries,
      environment: {},
      assertAdmitted: () => new AbortController().signal,
      assertLocalAdmitted(signal, afterConnect) {
        admissions.push(afterConnect);
        if (settling && !afterConnect)
          throw new Error('Headless dispatch is blocked until selection is coherently applied');
        return signal ?? new AbortController().signal;
      },
    });
    const handle = await service.mcp.register({ name: 'dev', url: 'http://localhost:49123/mcp' });
    expect(handle.snapshot()).toEqual({ name: 'dev', status: 'connected', tools: ['ping'] });
    expect(admissions).toContain(true);
  });
});

it('checks the Help-only mcpTest contract', () => {
  const { namespace, run } = fixture();
  assertCodemodeContract({
    namespace,
    run,
    examples: `(await mcpTest.add({name:'demo',url:'https://example.org'})).tools[0].toUpperCase();
(await mcpTest.list())[0].status;
const removed: 'removed' = (await mcpTest.remove('demo')).status;
// @ts-expect-error removal takes the name directly
mcpTest.remove({name:'demo'});`,
  });
});
describe('session-only MCP management', () => {
  const secured: McpTestServerInput = {
    name: 'trial',
    url: 'https://example.test/mcp?tenant=a',
    headers: { 'X-Api-Key': '${API_KEY}' },
    oauth: { clientSecret: '${CLIENT_SECRET}', clientName: 'Po', scope: 'read' },
  };
  const env = { API_KEY: 'k', CLIENT_SECRET: 's' };

  it('gates mcpTest.add and mcp_test_server add with one human policy and env-only secrets', async () => {
    const current = fixture(env);
    const policy = current.namespace.approval!.add!;
    expect(policy.requirement).toBe('human');
    expect(current.tool.approval.requirement).toBe('human');
    expect(await current.tool.approval.applies!({ action: 'add', server: secured })).toBe(true);
    expect(await current.tool.approval.applies!({ action: 'list' })).toBe(false);
    expect(await policy.resolve!([secured])).toEqual([secured]);
    const card = await policy.describe(secured);
    expect(card.summary).toBe('Session-only; removable via mcpTest.remove');
    expect(card.details).toEqual(
      expect.arrayContaining([
        { label: 'URL', value: 'https://example.test/mcp?tenant=a' },
        { label: 'Transport', value: 'http' },
        { label: 'Secret', value: 'Header X-Api-Key <- API_KEY' },
        { label: 'Secret', value: 'oauth.clientSecret <- CLIENT_SECRET' },
        { label: 'OAuth client name', value: 'Po' },
        { label: 'OAuth scope', value: 'read' },
      ]),
    );
    expect(JSON.stringify(card)).not.toMatch(/"k"|"s"/);
    expect(await current.tool.approval.describe({ action: 'add', server: secured })).toEqual(card);
  });

  it.each([
    ['inline header', { ...server, headers: { Authorization: 'Bearer raw' } }],
    ['wrapped header reference', { ...server, headers: { Authorization: 'Bearer ${API_KEY}' } }],
    ['inline client secret', { ...server, oauth: { clientSecret: 'raw' } }],
    ['URL reference', { ...server, url: 'https://example.test/mcp?key=${API_KEY}' }],
    ['missing env', { ...server, headers: { 'X-Api-Key': '${MISSING}' } }],
  ])('refuses %s in resolve and replay', async (_reason, value) => {
    const current = fixture(env);
    expect(() => current.namespace.approval!.add!.resolve!([value])).toThrow();
    await expect(current.members.add(value)).rejects.toBeInstanceOf(Error);
    await expect(
      current.tool.execute('add', { action: 'add', server: value }, undefined, undefined, current.execution),
    ).rejects.toBeInstanceOf(Error);
    expect(current.connect).not.toHaveBeenCalled();
  });

  it('replays with resolved env references and fails closed when env vanished after restart', async () => {
    const current = fixture(env);
    await current.members.add(secured);
    expect(current.entries.get('trial')!.config).toMatchObject({ config: { headers: { 'X-Api-Key': 'k' } } });
    const restarted = fixture({ API_KEY: 'k' });
    await expect(restarted.members.add(secured)).rejects.toThrow('CLIENT_SECRET is not set');
    expect(restarted.connect).not.toHaveBeenCalled();
  });

  it('refuses child callers', async () => {
    const current = fixture(env);
    const child = current.namespace.bind({ ...current.run, caller: 'child' }) as typeof current.members;
    await expect(child.add(secured)).rejects.toThrow('main agent');
    await expect(child.list()).rejects.toThrow('main agent');
    expect(current.connect).not.toHaveBeenCalled();
  });

  it('shares normalized add/list/remove results between direct tool and namespace, with memory-only credentials', async () => {
    const current = fixture();
    const added = await current.members.add(server);
    expect(added).toEqual({ name: 'trial', status: 'connected', tools: ['ping'] });
    expect(current.tool.mainAgentOnly).toBe(true);
    expect(current.tool.when).toEqual({
      state: { mode: 'help' },
      attribution: { kind: 'mode', name: 'help' },
    });
    const entry = current.entries.get('trial')!;
    expect(entry.tokenStore).toBeInstanceOf(MemoryTokenStore);
    expect(entry.config).toMatchObject({ transport: 'http', config: { url: server.url } });
    expect(current.connect).toHaveBeenCalledWith('trial', entry, expect.any(AbortSignal));
    const listed = await current.tool.execute('list', { action: 'list' }, undefined, undefined, current.execution);
    expect(listed.content).toEqual([{ type: 'text', text: JSON.stringify([added]) }]);
    expect(await current.members.remove('trial')).toEqual({ name: 'trial', status: 'removed', tools: [] });
    expect(current.entries.size).toBe(0);
    expect(current.remove).toHaveBeenCalledWith('trial');
    const direct = await current.tool.execute(
      'add',
      { action: 'add', server },
      undefined,
      undefined,
      current.execution,
    );
    expect(direct.content).toEqual([{ type: 'text', text: JSON.stringify(added) }]);
  });

  it('preserves SSE and OAuth options through runtime validation', async () => {
    const current = fixture({ FIXTURE: 'value', SECRET: 'shh' });
    await current.members.add({
      ...server,
      type: 'sse',
      headers: { 'X-Fixture': '${FIXTURE}' },
      oauth: { clientId: 'client', clientSecret: '${SECRET}', scope: 'read' },
    });
    expect(current.entries.get('trial')!.config).toMatchObject({
      transport: 'sse',
      config: {
        headers: { 'X-Fixture': 'value' },
        oauth: { clientId: 'client', clientSecret: 'shh', scope: 'read' },
      },
    });
  });

  it.each([
    ['non-HTTP URL', { ...server, url: 'file:///tmp/mcp' }],
    ['malformed URL', { ...server, url: 'not a url' }],
    ['URL userinfo', { ...server, url: 'https://name:secret@example.test/mcp' }],
    ['stdio', { ...server, type: 'stdio', command: 'do-not-run' }],
    ['unknown command field', { ...server, command: 'do-not-run' }],
    ['unknown OAuth field', { ...server, oauth: { redirectUri: 'http://localhost/callback' } }],
    ['bad name', { ...server, name: 'bad/name' }],
    ['prototype name', { ...server, name: '__proto__' }],
    ['configured collision', { ...server, name: 'configured' }],
  ])('rejects %s before connection or insertion', async (_reason, value) => {
    const current = fixture();
    await expect(current.members.add(value)).rejects.toBeInstanceOf(Error);
    expect(current.connect).not.toHaveBeenCalled();
    expect(current.entries.size).toBe(0);
  });

  it('refuses ${...} references in the URL so secrets cannot ride in the query string', async () => {
    const current = fixture({ HOST: 'name:secret@example.test' });
    await expect(current.members.add({ ...server, url: 'https://${HOST}/mcp' })).rejects.toThrow('URLs cannot contain');
    expect(current.connect).not.toHaveBeenCalled();
    expect(current.entries.size).toBe(0);
  });

  it('rejects a duplicate session name without replacing the first memory store', async () => {
    const current = fixture();
    await current.members.add(server);
    const first = current.entries.get('trial');
    await expect(current.members.add({ ...server, url: 'https://other.test/mcp' })).rejects.toThrow('already in use');
    expect(current.entries.get('trial')).toBe(first);
    expect(current.connect).toHaveBeenCalledOnce();
  });

  it('reserves a removed name until teardown finishes, without leaving it eligible for reload replay', async () => {
    const current = fixture();
    await current.members.add(server);
    let finish!: () => void;
    current.remove.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const first = current.members.remove('trial');
    const second = current.members.remove('trial');
    expect(current.entries.has('trial')).toBe(false);
    await expect(current.members.add(server)).rejects.toThrow('already in use');
    expect(current.remove).toHaveBeenCalledOnce();
    finish();
    await Promise.all([first, second]);
    await expect(current.members.add(server)).resolves.toMatchObject({ name: 'trial' });
  });

  it('binds without throwing and rejects foreign-session management calls rather than breaking exec binding', async () => {
    const current = fixture();
    let members: Record<string, unknown> = {};
    expect(() => {
      members = current.namespace.bind({ ...current.run, sessionId: 'foreign' });
    }).not.toThrow();
    await expect((members.add as typeof current.members.add)(server)).rejects.toThrow('Another session');
    await expect((members.list as typeof current.members.list)()).rejects.toThrow('Another session');
    expect(current.connect).not.toHaveBeenCalled();
  });

  it('rechecks Help at invocation, even on methods captured while Help was active', async () => {
    const current = fixture();
    current.helpOff();
    expect(() => current.namespace.bind(current.run)).not.toThrow();
    await expect(current.members.add(server)).rejects.toThrow('Help mode');
    await expect(current.members.remove('trial')).rejects.toThrow('Help mode');
    await expect(current.members.list()).rejects.toThrow('Help mode');
    await expect(
      current.tool.execute('list', { action: 'list' }, undefined, undefined, current.execution),
    ).rejects.toThrow('Help mode');
    expect(current.connect).not.toHaveBeenCalled();
  });

  it('does not add for an aborted run and removes an entry whose connection fails', async () => {
    const aborted = fixture();
    aborted.controller.abort();
    await expect(aborted.members.add(server)).rejects.toThrow();
    expect(aborted.connect).not.toHaveBeenCalled();
    expect(aborted.entries.size).toBe(0);
    const failed = fixture();
    failed.connect.mockRejectedValue(new Error('Could not connect.'));
    await expect(failed.members.add(server)).rejects.toThrow('Could not connect');
    expect(failed.entries.size).toBe(0);
    expect(failed.remove).toHaveBeenCalledWith('trial');
  });

  it('cleans up a pending add when its run is cancelled before connection completes', async () => {
    const current = fixture();
    let connected!: () => void;
    current.connect.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          connected = resolve;
        }),
    );
    const pending = current.members.add(server);
    await vi.waitFor(() => expect(current.connect).toHaveBeenCalledOnce());
    expect(current.entries.has('trial')).toBe(true);
    current.controller.abort();
    connected();
    await expect(pending).rejects.toThrow();
    expect(current.entries.size).toBe(0);
    expect(current.remove).toHaveBeenCalledWith('trial');
  });

  it('keeps entries and credentials private to each owning session', async () => {
    const first = fixture();
    const second = fixture();
    await first.members.add(server);
    await first.entries.get('trial')!.tokenStore.write('trial', {
      serverUrl: server.url,
      tokens: { access_token: 'only-first', token_type: 'Bearer' },
    });
    await expect(second.members.list()).resolves.toEqual([]);
    await second.members.add(server);
    expect(await second.entries.get('trial')!.tokenStore.read('trial')).toBeUndefined();
    expect(first.entries.get('trial')!.tokenStore).not.toBe(second.entries.get('trial')!.tokenStore);
  });

  it('requires a known session-only name for removal and validates direct-tool operations', async () => {
    const current = fixture();
    await expect(current.members.remove('configured')).rejects.toThrow('Unknown session-only');
    await expect(current.members.remove(42)).rejects.toThrow('Unknown session-only');
    await expect(
      current.tool.execute('bad', { action: 'list', extra: true } as never, undefined, undefined, current.execution),
    ).rejects.toThrow('Invalid MCP test-server operation');
    expect(current.remove).not.toHaveBeenCalled();
  });
});
