import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Non-blocking startup.
 *
 * Po must never wait on a downstream MCP server to launch. These tests pin the
 * two halves of that guarantee: `background` startup resolves while a server is still
 * hanging, and it never rejects even when every server fails.
 */

const mocks = vi.hoisted(() => ({
  mockConnectToServer: vi.fn(),
  mockRegisterServerConfigs: vi.fn(),
  mockCollectForCache: vi.fn().mockResolvedValue({ servers: {} }),
  mockWriteCacheFile: vi.fn().mockResolvedValue(undefined),
  mockInspectCache: vi.fn(),
  mockClientManagerConstructor: vi.fn(),
  mockDispose: vi.fn().mockResolvedValue(undefined),
  mockConfigFetcherConstructor: vi.fn(),
}));

vi.mock('../../src/services/ConfigFetcherService', () => ({
  ConfigFetcherService: class {
    constructor(options: unknown) {
      mocks.mockConfigFetcherConstructor(options);
    }
    async fetchConfiguration() {
      return {
        id: 'config-id',
        mcpServers: {
          slow: { name: 'slow', transport: 'stdio', config: { command: 'node', args: ['slow.js'] } },
          fast: { name: 'fast', transport: 'stdio', config: { command: 'node', args: ['fast.js'] } },
        },
      };
    }
  },
}));

vi.mock('../../src/services/McpClientManagerService', () => ({
  McpClientManagerService: class {
    constructor(...args: unknown[]) {
      mocks.mockClientManagerConstructor(...args);
    }
    registerServerConfigs = mocks.mockRegisterServerConfigs;
    connectToServer = mocks.mockConnectToServer;
    ensureConnected = vi.fn();
    getKnownServerNames = vi.fn(() => ['slow', 'fast']);
    getAllClients = vi.fn(() => []);
    getClient = vi.fn(() => undefined);
    getServerRequestTimeout = vi.fn(() => undefined);
    disconnectAll = vi.fn().mockResolvedValue(undefined);
    dispose = mocks.mockDispose;
    onServerStateChange = vi.fn(() => () => undefined);
  },
}));

vi.mock('../../src/services/DefinitionsCacheService', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const Original = actual.DefinitionsCacheService as new (...args: unknown[]) => Record<string, unknown>;
  class MockDefinitionsCacheService {
    collectForCache = mocks.mockCollectForCache;
    getServerDefinitions = vi.fn().mockResolvedValue([]);
    logCapabilitySummary = vi.fn();
    static generateConfigHash = (Original as unknown as { generateConfigHash: (c: unknown) => string })
      .generateConfigHash;
    static getDefaultCachePath = (
      Original as unknown as { getDefaultCachePath: (p: unknown, host?: unknown) => string }
    ).getDefaultCachePath;
    static inspectFile = mocks.mockInspectCache;
    static clearFile = vi.fn().mockResolvedValue(undefined);
    static writeToFile = mocks.mockWriteCacheFile;
  }
  return { ...actual, DefinitionsCacheService: MockDefinitionsCacheService };
});

vi.mock('../../src/services/logger', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createProxyLogger: vi.fn().mockResolvedValue({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    shutdown: vi.fn().mockResolvedValue(undefined),
  }),
}));

const { createProxyLogger } = await import('../../src/services/logger');
const { createNodeProxyHost } = await import('../../src/bin/nodeHost');
const { createProxyContainer } = await import('../../src/container');
const host = createNodeProxyHost();

/** Resolves to `'pending'` when the promise has not settled within one tick window. */
async function settledWithin(promise: Promise<unknown>, ms: number): Promise<'settled' | 'pending'> {
  return await Promise.race([
    promise.then(
      () => 'settled' as const,
      () => 'settled' as const,
    ),
    new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), ms)),
  ]);
}

describe('createProxyContainer startup modes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mockCollectForCache.mockResolvedValue({ servers: {} });
    mocks.mockWriteCacheFile.mockResolvedValue(undefined);
    mocks.mockInspectCache.mockImplementation(async (cachePath: string) => ({ state: 'absent' as const, cachePath }));
  });

  it('keeps lazy startup disconnected and does not persist an empty discovery cache', async () => {
    const services = await createProxyContainer({ host, configFilePath: '/tmp/mcp-config.json', startupMode: 'lazy' });
    await services.connectionsSettled;
    expect(mocks.mockRegisterServerConfigs).toHaveBeenCalledOnce();
    expect(mocks.mockConnectToServer).not.toHaveBeenCalled();
    expect(mocks.mockCollectForCache).not.toHaveBeenCalled();
    const owner = await vi.mocked(createProxyLogger).mock.results[0].value;
    expect(services.logger).toBe(owner);
    await Promise.all([services.dispose(), services.dispose()]);
    expect(createProxyLogger).toHaveBeenCalledOnce();
    expect(owner.shutdown).toHaveBeenCalledOnce();
    expect(mocks.mockDispose).toHaveBeenCalledOnce();
  });

  it('disposes the manager after a failed blocking startup', async () => {
    mocks.mockConnectToServer.mockRejectedValue(new Error('fixture connection failed'));
    await expect(createProxyContainer({ host, configFilePath: '/tmp/mcp-config.json' })).rejects.toThrow(
      'All MCP server connections failed',
    );
    expect(mocks.mockDispose).toHaveBeenCalledOnce();
  });

  it('continues bounded discovery after failure and persists the settled catalog', async () => {
    let fail!: () => void;
    mocks.mockConnectToServer
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            fail = () => reject(new Error('offline'));
          }),
      )
      .mockResolvedValueOnce(undefined);
    const services = await createProxyContainer({
      host,
      configFilePath: '/tmp/mcp-config.json',
      startupMode: 'background',
      backgroundConcurrency: 1,
    });
    expect(mocks.mockConnectToServer).toHaveBeenCalledOnce();
    expect(mocks.mockCollectForCache).not.toHaveBeenCalled();
    fail();
    await services.connectionsSettled;
    expect(mocks.mockConnectToServer.mock.calls.map(([name]) => name)).toEqual(['slow', 'fast']);
    await vi.waitFor(() => expect(mocks.mockWriteCacheFile).toHaveBeenCalledOnce());
    await services.dispose();
  });

  it('skips queued connections when disposed during bounded discovery', async () => {
    let finish!: () => void;
    mocks.mockConnectToServer.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const services = await createProxyContainer({
      host,
      configFilePath: '/tmp/mcp-config.json',
      startupMode: 'background',
      backgroundConcurrency: 1,
    });
    await services.dispose();
    finish();
    await services.connectionsSettled;
    expect(mocks.mockConnectToServer).toHaveBeenCalledOnce();
    expect(mocks.mockCollectForCache).not.toHaveBeenCalled();
  });

  it('does not write discovery results after disposal', async () => {
    let finish!: () => void;
    mocks.mockConnectToServer.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    // One deferred operation is enough; resolve the other connection immediately.
    mocks.mockConnectToServer.mockResolvedValueOnce(undefined);
    const services = await createProxyContainer({
      host,
      configFilePath: '/tmp/mcp-config.json',
      startupMode: 'background',
    });
    await services.dispose();
    finish();
    await services.connectionsSettled;
    await Promise.resolve();
    expect(mocks.mockCollectForCache).not.toHaveBeenCalled();
    expect(mocks.mockWriteCacheFile).not.toHaveBeenCalled();
  });

  it('resolves while a server is still connecting in background mode', async () => {
    let releaseSlow: (() => void) | undefined;
    mocks.mockConnectToServer.mockImplementation(async (serverName: string) => {
      if (serverName === 'slow') {
        await new Promise<void>((resolve) => {
          releaseSlow = resolve;
        });
      }
    });

    const services = await createProxyContainer({
      host,
      configFilePath: '/tmp/mcp-config.json',
      startupMode: 'background',
    });

    // Startup completed even though `slow` has not connected and never will unless released.
    expect(services.clientManager).toBeDefined();
    expect(mocks.mockConnectToServer).toHaveBeenCalledTimes(2);
    expect(releaseSlow).toBeTypeOf('function');
    releaseSlow?.();
  });

  it('blocks until every server settles in blocking mode', async () => {
    let releaseSlow: (() => void) | undefined;
    mocks.mockConnectToServer.mockImplementation(async (serverName: string) => {
      if (serverName === 'slow') {
        await new Promise<void>((resolve) => {
          releaseSlow = resolve;
        });
      }
    });

    const startup = createProxyContainer({
      host,
      configFilePath: '/tmp/mcp-config.json',
      startupMode: 'blocking',
    });

    expect(await settledWithin(startup, 50)).toBe('pending');
    releaseSlow?.();
    await expect(startup).resolves.toBeDefined();
  });

  it('connects in background mode when definitions came from a usable cache', async () => {
    mocks.mockInspectCache.mockResolvedValue({
      state: 'usable',
      cachePath: '/tmp/definitions-cache.json',
      cache: { servers: {} },
    });
    mocks.mockConnectToServer.mockResolvedValue(undefined);

    const services = await createProxyContainer({
      host,
      configFilePath: '/tmp/mcp-config.json',
      startupMode: 'background',
    });
    await services.connectionsSettled;

    expect(mocks.mockConnectToServer).toHaveBeenCalledTimes(2);
    expect(mocks.mockConnectToServer).toHaveBeenCalledWith('slow', expect.anything());
    expect(mocks.mockConnectToServer).toHaveBeenCalledWith('fast', expect.anything());
  });

  it('does not reject in background mode even when every server fails', async () => {
    mocks.mockConnectToServer.mockRejectedValue(new Error('spawn ENOENT'));

    await expect(
      createProxyContainer({ host, configFilePath: '/tmp/mcp-config.json', startupMode: 'background' }),
    ).resolves.toBeDefined();
  });

  it('still throws in blocking mode when every server fails', async () => {
    mocks.mockConnectToServer.mockRejectedValue(new Error('spawn ENOENT'));

    await expect(
      createProxyContainer({ host, configFilePath: '/tmp/mcp-config.json', startupMode: 'blocking' }),
    ).rejects.toThrow('All MCP server connections failed');
  });

  it('defaults to blocking so existing callers keep their semantics', async () => {
    mocks.mockConnectToServer.mockRejectedValue(new Error('spawn ENOENT'));

    await expect(createProxyContainer({ host, configFilePath: '/tmp/mcp-config.json' })).rejects.toThrow(
      'All MCP server connections failed',
    );
  });

  it('exposes a connectionsSettled signal that tracks the background pass', async () => {
    let releaseSlow: (() => void) | undefined;
    mocks.mockConnectToServer.mockImplementation(async (serverName: string) => {
      if (serverName === 'slow') {
        await new Promise<void>((resolve) => {
          releaseSlow = resolve;
        });
      }
    });

    const services = await createProxyContainer({
      host,
      configFilePath: '/tmp/mcp-config.json',
      startupMode: 'background',
    });

    // A host shows "connecting" until this settles, without reconciling state events
    // against the configured server list itself.
    expect(await settledWithin(services.connectionsSettled, 50)).toBe('pending');
    releaseSlow?.();
    await expect(services.connectionsSettled).resolves.toBeUndefined();
  });

  it('resolves connectionsSettled immediately in blocking mode', async () => {
    mocks.mockConnectToServer.mockResolvedValue(undefined);

    const services = await createProxyContainer({ host, configFilePath: '/tmp/mcp-config.json' });

    expect(await settledWithin(services.connectionsSettled, 50)).toBe('settled');
  });

  it('passes host auth collaborators through to the client manager', async () => {
    mocks.mockConnectToServer.mockResolvedValue(undefined);
    const onAuthorizationUrl = vi.fn();
    const resolveUrlCredentials = vi.fn(async () => ({ Authorization: 'Bearer test' }));

    await createProxyContainer({
      host,
      configFilePath: '/tmp/mcp-config.json',
      auth: { onAuthorizationUrl, resolveUrlCredentials },
    });

    // Fourth constructor argument: without this an embedding host cannot surface an
    // OAuth prompt in its own UI and the URL only ever reaches the log.
    expect(mocks.mockClientManagerConstructor).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      expect.anything(),
      { onAuthorizationUrl, resolveUrlCredentials },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      host,
    );
    expect(mocks.mockClientManagerConstructor.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.mockConnectToServer.mock.invocationCallOrder[0],
    );
  });

  it('passes opted-in downstream client capabilities to the manager', async () => {
    mocks.mockConnectToServer.mockResolvedValue(undefined);
    const clientCapabilities = {
      experimental: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } },
    };
    await createProxyContainer({ host, configFilePath: '/tmp/mcp-config.json', clientCapabilities });
    expect(mocks.mockClientManagerConstructor.mock.calls[0][8]).toEqual(clientCapabilities);
  });

  it('passes typed config sources through and gives them precedence over configFilePath', async () => {
    mocks.mockConnectToServer.mockResolvedValue(undefined);
    const configSources = [
      { path: '/tmp/claude.json', format: 'claude' as const },
      { path: '/tmp/plugin-mcp.json', format: 'internal' as const, optional: true },
    ];

    await createProxyContainer({
      host,
      configFilePath: '/tmp/ignored.json',
      configSources,
      definitionsCachePath: '/tmp/typed-sources-cache.json',
    });

    expect(mocks.mockConfigFetcherConstructor).toHaveBeenCalledWith({
      configSources,
      useCache: true,
      host,
    });
  });

  it('writes the definitions cache only after background connections settle', async () => {
    let releaseSlow: (() => void) | undefined;
    mocks.mockConnectToServer.mockImplementation(async (serverName: string) => {
      if (serverName === 'slow') {
        await new Promise<void>((resolve) => {
          releaseSlow = resolve;
        });
      }
    });

    await createProxyContainer({ host, configFilePath: '/tmp/mcp-config.json', startupMode: 'background' });

    // Collecting now would persist an empty catalog and leave the next start just as slow.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mocks.mockCollectForCache).not.toHaveBeenCalled();

    releaseSlow?.();
    await vi.waitFor(() => expect(mocks.mockCollectForCache).toHaveBeenCalledTimes(1));
  });
});
