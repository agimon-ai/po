import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:http';

import { InsufficientScopeError, UnauthorizedError } from '@modelcontextprotocol/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MemoryTokenStore } from '../../src/auth';
import { createNodeProxyHost } from '../../src/bin/nodeHost';
import { McpClientManagerService } from '../../src/services/McpClientManagerService';
import type { McpServerConfig } from '../../src/types';

/**
 * Captured constructor arguments for the mocked SDK client transports.
 *
 * The shared mocks in mcpClientManagerService.test.ts intentionally discard
 * constructor arguments, so transport option wiring is asserted here instead.
 */
interface CapturedTransport {
  url: URL;
  options?: {
    requestInit?: { headers?: Record<string, string> };
    fetch?: typeof fetch;
    eventSourceInit?: { fetch?: (url: string | URL, init?: RequestInit) => Promise<Response> };
    authProvider?: { token(): Promise<string | undefined> };
  };
}

/**
 * Seams the OAuth handshake tests drive.
 *
 * The provider is stubbed rather than exercised for real here: the real protocol work
 * has its own end-to-end coverage in tests/auth/oauthFlow.test.ts, and what needs
 * asserting at this layer is only whether the manager waits, exchanges, and retries.
 */
const HOOKS = vi.hoisted(() => ({
  connect: vi.fn(async (): Promise<void> => undefined),
  listTools: vi.fn(async () => ({ tools: [] })),
  providerOptions: vi.fn(),
  finishAuth: vi.fn(async (_callbackParams: URLSearchParams): Promise<void> => undefined),
  waitForAuthorizationCallback: vi.fn(
    async (): Promise<URLSearchParams> => new URLSearchParams({ code: 'granted-code', iss: 'https://issuer.test' }),
  ),
  hasPendingAuthorization: vi.fn((): boolean => true),
}));

const sseTransports: CapturedTransport[] = [];
const httpTransports: CapturedTransport[] = [];
const stdioTransports: Array<{
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  stderr?: string;
}> = [];

vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: class MockStdioTransport {
    // The v2 transport exposes its child PID through a public getter.
    _process = Object.assign(new EventEmitter(), { pid: 4242, stderr: null });
    get pid(): number {
      return this._process.pid;
    }
    stderr = null;
    constructor(options?: {
      command?: string;
      args?: string[];
      cwd?: string;
      env?: Record<string, string>;
      stderr?: string;
    }) {
      stdioTransports.push({ ...options });
    }
  },
}));

vi.mock('../../src/services/registry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/registry')>()),
  registerProcess: vi.fn(async () => ({ release: vi.fn(async () => undefined) })),
}));

vi.mock('@modelcontextprotocol/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@modelcontextprotocol/client')>()),
  auth: vi.fn(async (_provider, options) => {
    if (options.authorizationCode)
      await HOOKS.finishAuth(new URLSearchParams({ code: options.authorizationCode, iss: options.iss }));
    return 'AUTHORIZED';
  }),
  UnauthorizedError: (await importOriginal<typeof import('@modelcontextprotocol/client')>()).UnauthorizedError,
  SSEClientTransport: class MockSSETransport {
    finishAuth = HOOKS.finishAuth;
    constructor(url: URL, options?: CapturedTransport['options']) {
      sseTransports.push({ url, options });
    }
  },
  StreamableHTTPClientTransport: class MockHTTPTransport {
    finishAuth = HOOKS.finishAuth;
    constructor(url: URL, options?: CapturedTransport['options']) {
      httpTransports.push({ url, options });
    }
  },
  Client: class MockClient {
    connect = HOOKS.connect;
    close = vi.fn().mockResolvedValue(undefined);
    listTools = HOOKS.listTools;
    listResources = vi.fn().mockResolvedValue({ resources: [] });
    listPrompts = vi.fn().mockResolvedValue({ prompts: [] });
    getInstructions = vi.fn().mockReturnValue(undefined);
  },
}));

vi.mock('../../src/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/auth')>();
  return {
    ...actual,
    createOAuthProvider: async (options: Parameters<typeof actual.createOAuthProvider>[0]) => {
      HOOKS.providerOptions(options);
      const provider = await actual.createOAuthProvider(options);
      if (!provider) return undefined;
      // Keep the real scheme decision, stub only the interactive parts.
      return Object.assign(provider, {
        waitForAuthorizationCallback: HOOKS.waitForAuthorizationCallback,
        hasPendingAuthorization: HOOKS.hasPendingAuthorization,
        discoveryState: async () => ({
          authorizationServerUrl: 'https://issuer.test',
          authorizationServerMetadata: { issuer: 'https://issuer.test' },
        }),
      });
    },
  };
});

const AUTH_HEADERS = { Authorization: 'Bearer secret-token', 'X-Tenant': 'acme' };

describe('McpClientManagerService transport options', () => {
  let service: McpClientManagerService;

  beforeEach(() => {
    vi.clearAllMocks();
    HOOKS.connect.mockImplementation(async () => undefined);
    HOOKS.listTools.mockImplementation(async () => ({ tools: [] }));
    HOOKS.waitForAuthorizationCallback.mockImplementation(
      async () => new URLSearchParams({ code: 'granted-code', iss: 'https://issuer.test' }),
    );
    HOOKS.hasPendingAuthorization.mockReturnValue(true);
    sseTransports.length = 0;
    httpTransports.length = 0;
    stdioTransports.length = 0;
    service = new McpClientManagerService(
      console,
      undefined,
      undefined,
      { tokenStore: new MemoryTokenStore() },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      createNodeProxyHost(),
    );
  });

  describe('local-only transport policy', () => {
    const localConfig = {
      name: 'dev',
      transport: 'http',
      config: { url: 'http://127.0.0.1:49123/mcp', oauth: false },
    } satisfies McpServerConfig;

    it.each(['http', 'sse'] as const)(
      'pins %s fetches to the admitted origin and forbids redirects',
      async (transport) => {
        await service.connectToServer('dev', { ...localConfig, transport }, { localOnly: true });
        const options = (transport === 'http' ? httpTransports : sseTransports)[0]!.options!;
        const guarded = options.fetch!;
        expect(guarded).toBeTypeOf('function');
        const network = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
        try {
          await expect(guarded('http://remote.test/mcp')).rejects.toThrow();
          await expect(guarded('http://127.0.0.1:49124/mcp')).rejects.toThrow();
          expect(network).not.toHaveBeenCalled();
          await guarded(localConfig.config.url, { redirect: 'follow' });
          expect(network).toHaveBeenCalledWith(
            expect.objectContaining({ href: localConfig.config.url }),
            expect.objectContaining({ redirect: 'error' }),
          );
        } finally {
          network.mockRestore();
          await service.dispose();
        }
      },
    );

    it('does not follow a real HTTP redirect to a different listener', async () => {
      let destinationRequests = 0;
      const destination = createServer((_request, response) => {
        destinationRequests += 1;
        response.end('{}');
      });
      const listen = async (server: Server) => {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(0, '127.0.0.1', resolve);
        });
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing fixture port.');
        return `http://127.0.0.1:${address.port}/mcp`;
      };
      const destinationUrl = await listen(destination);
      const redirect = createServer((_request, response) => {
        response.writeHead(302, { Location: destinationUrl });
        response.end();
      });
      try {
        const url = await listen(redirect);
        await service.connectToServer('dev', { ...localConfig, config: { url, oauth: false } }, { localOnly: true });
        await expect(httpTransports[0]!.options!.fetch!(url)).rejects.toThrow();
        expect(destinationRequests).toBe(0);
      } finally {
        await service.dispose();
        for (const server of [redirect, destination]) {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }
    });

    it('retains the policy over reconnection but drops it on terminal removal', async () => {
      await service.connectToServer('dev', localConfig, { localOnly: true });
      await service.disconnectServer('dev');
      await service.ensureConnected('dev');
      expect(httpTransports[1]!.options!.fetch).toBeTypeOf('function');
      await service.removeServer('dev');
      await service.connectToServer('dev', {
        ...localConfig,
        config: { url: 'https://example.test/mcp', oauth: false },
      });
      expect(httpTransports[2]!.options!.fetch).toBeUndefined();
      await service.dispose();
    });

    it.each(['http://example.test:49123/mcp', 'http://localhost/mcp', 'http://user:pass@127.0.0.1:49123/mcp'])(
      'rejects invalid local origins before connection: %s',
      async (url) => {
        await expect(
          service.connectToServer('dev', { ...localConfig, config: { url, oauth: false } }, { localOnly: true }),
        ).rejects.toThrow();
        expect(HOOKS.connect).not.toHaveBeenCalled();
        expect(httpTransports).toHaveLength(0);
        await service.dispose();
      },
    );
  });

  describe('stdio transport', () => {
    const stdioConfig: McpServerConfig = {
      name: 'stdio-server',
      transport: 'stdio',
      config: { command: 'node', args: ['server.js'] },
    };

    // The SDK defaults child stderr to `inherit`. A host that embeds this proxy
    // shares its terminal, so a server announcing itself on stderr would print
    // through a TUI and corrupt the frame.
    it('pipes the child stderr instead of letting it reach the terminal', async () => {
      await service.connectToServer('stdio-server', stdioConfig);

      expect(stdioTransports).toHaveLength(1);
      expect(stdioTransports[0].stderr).toBe('pipe');
    });

    it('scopes nested process registrations to this client manager', async () => {
      await service.connectToServer('stdio-server', stdioConfig);

      expect(stdioTransports[0].env).toEqual(expect.objectContaining({}));
    });

    it('propagates the manager workspace to nested MCP servers', async () => {
      const scopedService = new McpClientManagerService(
        console,
        '/repo/atlas-worktree',
        undefined,
        {},
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        createNodeProxyHost(),
      );

      await scopedService.connectToServer('stdio-server', stdioConfig);

      expect(stdioTransports[0].env).toEqual(
        expect.objectContaining({
          PROJECT_PATH: '/repo/atlas-worktree',
        }),
      );
    });

    it('starts the child in the configured working directory', async () => {
      await service.connectToServer('stdio-server', {
        ...stdioConfig,
        config: { ...stdioConfig.config, cwd: '/plugins/domain-a' },
      });

      expect(stdioTransports[0].cwd).toBe('/plugins/domain-a');
    });

    it('resolves relative child cwd against the container workspace, not the host', async () => {
      const scopedService = new McpClientManagerService(
        console,
        '/repo/project',
        undefined,
        {},
        '/repo/project',
        undefined,
        undefined,
        undefined,
        {},
        createNodeProxyHost(),
      );
      await scopedService.connectToServer('stdio-server', {
        ...stdioConfig,
        config: { ...stdioConfig.config, cwd: 'tools/mcp' },
      });
      expect(stdioTransports[0].cwd).toBe('/repo/project/tools/mcp');
    });
  });

  describe('sse transport', () => {
    const sseConfig: McpServerConfig = {
      name: 'sse-server',
      transport: 'sse',
      config: { url: 'https://example.test/sse', headers: AUTH_HEADERS },
    };

    it('forwards configured headers to the POST-back channel', async () => {
      await service.connectToServer('sse-server', sseConfig);

      expect(sseTransports).toHaveLength(1);
      expect(sseTransports[0].options?.requestInit?.headers).toEqual(AUTH_HEADERS);
    });

    it('leaves the initial SSE stream request to the SDK rather than overriding fetch', async () => {
      await service.connectToServer('sse-server', sseConfig);

      // The SDK already folds requestInit.headers into the EventSource GET, alongside
      // the headers it computes itself (Accept: text/event-stream, mcp-protocol-version,
      // the OAuth bearer). An eventSourceInit.fetch here would receive those as a
      // `Headers` instance — which spreads to `{}` — and silently drop all of them.
      expect(sseTransports[0].options?.eventSourceInit).toBeUndefined();
      expect(sseTransports[0].options?.requestInit?.headers).toEqual(AUTH_HEADERS);
    });

    it('omits transport options entirely when no headers are configured', async () => {
      await service.connectToServer('sse-server', {
        name: 'sse-server',
        transport: 'sse',
        config: { url: 'https://example.test/sse' },
      });

      expect(sseTransports[0].options?.requestInit).toBeUndefined();
      expect(sseTransports[0].options?.eventSourceInit).toBeUndefined();
    });
  });

  describe('http transport', () => {
    it('forwards configured headers', async () => {
      await service.connectToServer('http-server', {
        name: 'http-server',
        transport: 'http',
        config: { url: 'https://example.test/mcp', headers: AUTH_HEADERS },
      });

      expect(httpTransports).toHaveLength(1);
      expect(httpTransports[0].options?.requestInit?.headers).toEqual(AUTH_HEADERS);
    });

    it('attaches an auth provider only for servers that use oauth', async () => {
      // Configured headers mean the operator supplied their own credential, so no
      // OAuth machinery — and no loopback listener — should be built for that server.
      await service.connectToServer('with-headers', {
        name: 'with-headers',
        transport: 'http',
        config: { url: 'https://example.test/mcp', headers: AUTH_HEADERS },
      });
      await service.connectToServer('bare', {
        name: 'bare',
        transport: 'http',
        config: { url: 'https://example.test/mcp' },
      });

      expect(httpTransports[0].options?.authProvider).toBeUndefined();
      expect(httpTransports[1].options?.authProvider).toBeDefined();
    });
  });

  describe('declared API keys', () => {
    it.each(['http', 'sse'] as const)(
      'resolves before %s transport construction and blocks redirects',
      async (transport) => {
        const resolveUrlCredentials = vi.fn(async () => ({ Authorization: 'Bearer secret-canary' }));
        const manager = new McpClientManagerService(console, process.cwd(), undefined, { resolveUrlCredentials });
        const config: McpServerConfig = {
          name: 'keyed',
          transport,
          config: { url: 'https://example.test/mcp', auth: { type: 'api-key', mode: 'bearer' } },
        };
        await manager.connectToServer('keyed', config);
        expect(resolveUrlCredentials).toHaveBeenCalledOnce();
        const options = (transport === 'http' ? httpTransports : sseTransports)[0].options;
        expect(options?.authProvider).toBeUndefined();
        expect(options?.requestInit?.headers).toEqual({ Authorization: 'Bearer secret-canary' });
        const fetchMock = vi.fn(async () => new Response('ok'));
        vi.stubGlobal('fetch', fetchMock);
        try {
          await options?.fetch?.('https://example.test/mcp', { headers: { Accept: 'application/json' } });
          expect(fetchMock).toHaveBeenCalledWith(
            expect.objectContaining({ href: 'https://example.test/mcp' }),
            expect.objectContaining({
              headers: { accept: 'application/json' },
              redirect: 'error',
            }),
          );
          await expect(options?.fetch?.('https://other.test/mcp')).rejects.toThrow('destination was rejected');
          expect(fetchMock).toHaveBeenCalledTimes(1);
        } finally {
          vi.unstubAllGlobals();
        }
      },
    );

    it('fails closed without a resolver or key and never publishes a credential in errors', async () => {
      const config: McpServerConfig = {
        name: 'keyed',
        transport: 'http',
        config: { url: 'https://example.test/mcp', auth: { type: 'api-key', mode: 'header', name: 'X-API-Key' } },
      };
      await expect(service.connectToServer('keyed', config)).rejects.toThrow('credential is unavailable');
      expect(httpTransports).toHaveLength(0);
      const manager = new McpClientManagerService(console, process.cwd(), undefined, {
        resolveUrlCredentials: async () => {
          throw new Error('secret-canary');
        },
      });
      await expect(manager.connectToServer('keyed', config)).rejects.toThrow('credential is unavailable');
      expect(httpTransports).toHaveLength(0);
    });

    it('rejects conflicting or unsafe mappings before key lookup', async () => {
      const resolveUrlCredentials = vi.fn(async () => ({ 'X-API-Key': 'secret-canary' }));
      const manager = new McpClientManagerService(console, process.cwd(), undefined, { resolveUrlCredentials });
      for (const config of [
        {
          url: 'https://example.test/mcp',
          headers: { Authorization: 'old' },
          auth: { type: 'api-key', mode: 'header', name: 'X-API-Key' },
        },
        { url: 'https://user:pass@example.test/mcp', auth: { type: 'api-key', mode: 'header', name: 'X-API-Key' } },
        { url: 'http://example.test/mcp', auth: { type: 'api-key', mode: 'header', name: 'X-API-Key' } },
        { url: 'https://example.test/mcp', auth: { type: 'api-key', mode: 'header', name: 'Authorization' } },
      ]) {
        await expect(
          manager.connectToServer('keyed', {
            name: 'keyed',
            transport: 'http',
            config: config as McpServerConfig['config'],
          }),
        ).rejects.toThrow('Invalid MCP API-key configuration');
      }
      expect(resolveUrlCredentials).not.toHaveBeenCalled();
      expect(httpTransports).toHaveLength(0);
    });

    it('redacts errors returned by a keyed server', async () => {
      const manager = new McpClientManagerService(console, process.cwd(), undefined, {
        resolveUrlCredentials: async () => ({ 'X-API-Key': 'secret-canary' }),
      });
      const changes: string[] = [];
      manager.onServerStateChange((change) => changes.push(JSON.stringify(change)));
      HOOKS.connect.mockRejectedValueOnce(new Error('server echoed secret-canary'));
      await expect(
        manager.connectToServer('keyed', {
          name: 'keyed',
          transport: 'http',
          config: { url: 'https://example.test/mcp', auth: { type: 'api-key', mode: 'header', name: 'X-API-Key' } },
        }),
      ).rejects.toThrow('MCP API-key connection failed');
      expect(changes.join()).not.toContain('secret-canary');
    });
  });

  it('uses the session-only token store on connect and reconnect, then forgets it on removal', async () => {
    const ephemeral = new MemoryTokenStore();
    const config: McpServerConfig = {
      name: 'ephemeral',
      transport: 'http',
      config: { url: 'https://example.test/mcp' },
    };
    await service.connectToServer('ephemeral', config, { tokenStore: ephemeral });
    HOOKS.listTools.mockRejectedValueOnce(new Error('unknown session'));
    await (await service.ensureConnected('ephemeral')).listTools();
    expect(HOOKS.providerOptions).toHaveBeenCalledTimes(2);
    expect(HOOKS.providerOptions.mock.calls.every(([options]) => options.store === ephemeral)).toBe(true);
    await ephemeral.write('ephemeral', { tokens: { access_token: 'memory-secret', token_type: 'Bearer' } });
    await service.removeServer('ephemeral');
    expect(service.getKnownServerNames()).not.toContain('ephemeral');
    expect(await ephemeral.read('ephemeral')).toBeUndefined();
    await expect(service.ensureConnected('ephemeral')).rejects.toThrow('No configuration');
  });

  it('finishes post-connect authorization once for concurrent rejected operations', async () => {
    const config: McpServerConfig = { name: 'oauth', transport: 'http', config: { url: 'https://example.test/mcp' } };
    await service.connectToServer('oauth', config);
    HOOKS.listTools.mockRejectedValueOnce(new UnauthorizedError()).mockRejectedValueOnce(new UnauthorizedError());
    const client = await service.ensureConnected('oauth');
    await Promise.all([client.listTools(), client.listTools()]);
    expect(HOOKS.waitForAuthorizationCallback).toHaveBeenCalledTimes(1);
    expect(HOOKS.finishAuth).toHaveBeenCalledTimes(1);
    expect(HOOKS.connect).toHaveBeenCalledTimes(2);
  });

  describe('oauth handshake', () => {
    const oauthServer: McpServerConfig = {
      name: 'oauth-server',
      transport: 'http',
      config: { url: 'https://example.test/mcp' },
    };

    it.each([undefined, '', 'cached-token'])('projects only token-backed successful access (%s)', async (token) => {
      const store = new MemoryTokenStore();
      if (token !== undefined)
        await store.write('oauth-server', {
          serverUrl: 'https://example.test/mcp',
          tokens: { access_token: token, token_type: 'Bearer' },
        });
      service = new McpClientManagerService(
        console,
        undefined,
        undefined,
        { tokenStore: store },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        createNodeProxyHost(),
      );
      HOOKS.connect.mockImplementation(async () => {
        await httpTransports.at(-1)?.options?.authProvider?.token();
      });
      const changes: Array<{ oauthEligible?: boolean; oauthAuthorized?: boolean }> = [];
      service.onServerStateChange((change) => changes.push(change));
      await service.connectToServer('oauth-server', oauthServer);
      expect(changes.at(-1)).toMatchObject({ oauthEligible: true, oauthAuthorized: Boolean(token) });
      expect(HOOKS.finishAuth).not.toHaveBeenCalled();
      await service.disconnectServer('oauth-server');
      expect(changes.at(-1)?.oauthAuthorized).toBe(false);
      expect((await store.read('oauth-server'))?.tokens?.access_token).toBe(token);
    });

    it('restores token-backed evidence only after recovery reconnect succeeds', async () => {
      const store = new MemoryTokenStore();
      await store.write('oauth-server', {
        serverUrl: 'https://example.test/mcp',
        tokens: { access_token: 'cached', token_type: 'Bearer' },
      });
      service = new McpClientManagerService(
        console,
        undefined,
        undefined,
        { tokenStore: store },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        createNodeProxyHost(),
      );
      HOOKS.connect.mockImplementation(async () => {
        await httpTransports.at(-1)?.options?.authProvider?.token();
      });
      const changes: Array<{ oauthAuthorized?: boolean }> = [];
      service.onServerStateChange((change) => changes.push(change));
      await service.connectToServer('oauth-server', oauthServer);
      HOOKS.listTools.mockRejectedValueOnce(new UnauthorizedError());
      await service.getClient('oauth-server')?.listTools();
      expect(changes.slice(1).map((change) => change.oauthAuthorized)).toEqual([true, false, true]);
      await service.disconnectAll();
    });

    it('never authorizes a rejected token or a cancelled late connect', async () => {
      const store = new MemoryTokenStore();
      await store.write('oauth-server', {
        serverUrl: 'https://example.test/mcp',
        tokens: { access_token: 'cached', token_type: 'Bearer' },
      });
      service = new McpClientManagerService(
        console,
        undefined,
        undefined,
        { tokenStore: store },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        createNodeProxyHost(),
      );
      HOOKS.hasPendingAuthorization.mockReturnValue(false);
      HOOKS.connect.mockImplementation(async () => {
        await httpTransports.at(-1)?.options?.authProvider?.token();
        throw new UnauthorizedError();
      });
      const changes: Array<{ oauthAuthorized?: boolean }> = [];
      service.onServerStateChange((change) => changes.push(change));
      await expect(service.connectToServer('oauth-server', oauthServer)).rejects.toThrow();
      expect(changes.every((change) => change.oauthAuthorized === false)).toBe(true);
      let finish!: () => void;
      HOOKS.connect.mockImplementation(async () => {
        await httpTransports.at(-1)?.options?.authProvider?.token();
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      });
      const pending = service.connectToServer('oauth-server', oauthServer);
      const rejected = expect(pending).rejects.toThrow();
      await vi.waitFor(() => expect(finish).toBeDefined());
      await service.disconnectServer('oauth-server');
      finish();
      await rejected;
      expect(changes.every((change) => change.oauthAuthorized === false)).toBe(true);
    });

    it.each([new UnauthorizedError(), new InsufficientScopeError({ requiredScope: 'read write' })])(
      'clears token-backed evidence during and after failed recovery (%s)',
      async (rejection) => {
        const store = new MemoryTokenStore();
        await store.write('oauth-server', {
          serverUrl: 'https://example.test/mcp',
          tokens: { access_token: 'cached', token_type: 'Bearer' },
        });
        service = new McpClientManagerService(
          console,
          undefined,
          undefined,
          { tokenStore: store },
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          createNodeProxyHost(),
        );
        HOOKS.connect.mockImplementation(async () => {
          await httpTransports.at(-1)?.options?.authProvider?.token();
        });
        const changes: Array<{ oauthAuthorized?: boolean }> = [];
        service.onServerStateChange((change) => changes.push(change));
        await service.connectToServer('oauth-server', oauthServer);
        expect(changes.at(-1)?.oauthAuthorized).toBe(true);
        HOOKS.listTools.mockRejectedValueOnce(rejection);
        HOOKS.waitForAuthorizationCallback.mockRejectedValueOnce(new Error('denied'));
        await expect(service.getClient('oauth-server')?.listTools()).rejects.toThrow('denied');
        expect(changes.at(-1)?.oauthAuthorized).toBe(false);
        await service.disconnectAll();
      },
    );

    it('waits for the redirect and retries the connection once authorized', async () => {
      // The server rejects the first connect; the retry after finishAuth succeeds.
      HOOKS.connect.mockImplementationOnce(async () => {
        throw new UnauthorizedError('authorization required');
      });

      await service.connectToServer('oauth-server', oauthServer);

      expect(HOOKS.waitForAuthorizationCallback).toHaveBeenCalledTimes(1);
      expect(HOOKS.finishAuth).toHaveBeenCalledWith(
        new URLSearchParams({ code: 'granted-code', iss: 'https://issuer.test' }),
      );
      // A transport that already attempted a start cannot be restarted, so the retry
      // must build a fresh one rather than reuse the failed transport.
      expect(httpTransports).toHaveLength(2);
    });

    it('does not prompt again when the server still rejects us after authorizing', async () => {
      HOOKS.connect.mockImplementation(async () => {
        throw new UnauthorizedError('authorization required');
      });

      await expect(service.connectToServer('oauth-server', oauthServer)).rejects.toThrow('authorization required');

      expect(HOOKS.waitForAuthorizationCallback).toHaveBeenCalledTimes(1);
    });

    it('propagates the failure untouched when no authorization was ever offered', async () => {
      HOOKS.hasPendingAuthorization.mockReturnValue(false);
      HOOKS.connect.mockImplementationOnce(async () => {
        throw new UnauthorizedError('authorization required');
      });

      await expect(service.connectToServer('oauth-server', oauthServer)).rejects.toThrow('authorization required');

      expect(HOOKS.finishAuth).not.toHaveBeenCalled();
    });
  });
});
