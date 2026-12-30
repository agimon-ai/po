import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { RegistryClientError } from '@agimon-ai/po-registry-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNodeProxyHost } from '../../src/bin/nodeHost';
import { createMcpServeCommand } from '../../src/commands';

const request = vi.fn();
const count = vi.fn();
const mcpServeCommand = createMcpServeCommand({ ...createNodeProxyHost(), registry: { request } });

interface MockRegistry {
  mockCreateServer: ReturnType<typeof vi.fn>;
  mockCreateSessionServer: ReturnType<typeof vi.fn>;
  mockInitializeSharedServices: ReturnType<typeof vi.fn>;
  mockFetchConfiguration: ReturnType<typeof vi.fn>;
  mockGenerateServerId: ReturnType<typeof vi.fn>;
  mockRuntimeStateWrite: ReturnType<typeof vi.fn>;
  mockRuntimeStateRemove: ReturnType<typeof vi.fn>;
  mockStdioConstructor: ReturnType<typeof vi.fn>;
  mockHttpConstructor: ReturnType<typeof vi.fn>;
  mockSseConstructor: ReturnType<typeof vi.fn>;
  mockStdioHttpConstructor: ReturnType<typeof vi.fn>;
  mockStdioStart: ReturnType<typeof vi.fn>;
  mockHttpStart: ReturnType<typeof vi.fn>;
  mockSseStart: ReturnType<typeof vi.fn>;
  mockStdioHttpStart: ReturnType<typeof vi.fn>;
  mockStdioStop: ReturnType<typeof vi.fn>;
  mockHttpStop: ReturnType<typeof vi.fn>;
  mockSseStop: ReturnType<typeof vi.fn>;
  mockStdioHttpStop: ReturnType<typeof vi.fn>;
  mockPrestartHttpRuntime: ReturnType<typeof vi.fn>;
  mockFindHealthyExistingRuntime: ReturnType<typeof vi.fn>;
  mockStopServerStop: ReturnType<typeof vi.fn>;
}

interface EndpointLike {
  toString: () => string;
}

interface StdioHttpHandlerArgs {
  endpoint: EndpointLike;
  resolveEndpoint?: () => Promise<EndpointLike>;
}

interface MockTransportHandler {
  start: () => Promise<void>;
  stop: () => Promise<void>;
}

interface MockConfigFetcherService {
  fetchConfiguration: ReturnType<typeof vi.fn>;
}

interface MockRuntimeStateService {
  write: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
}

function isStdioHttpHandlerArgs(value: unknown): value is StdioHttpHandlerArgs {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  if (!('endpoint' in value)) {
    return false;
  }

  const endpointValue = value.endpoint;
  if (typeof endpointValue !== 'object' || endpointValue === null) {
    return false;
  }

  if (!('toString' in endpointValue)) {
    return false;
  }

  return typeof endpointValue.toString === 'function';
}

const MOCKS = vi.hoisted((): MockRegistry => {
  const mockStdioStart = vi.fn().mockResolvedValue(undefined);
  const mockHttpStart = vi.fn().mockResolvedValue(undefined);
  const mockSseStart = vi.fn().mockResolvedValue(undefined);
  const mockStdioHttpStart = vi.fn().mockResolvedValue(undefined);
  const mockStdioStop = vi.fn().mockResolvedValue(undefined);
  const mockHttpStop = vi.fn().mockResolvedValue(undefined);
  const mockSseStop = vi.fn().mockResolvedValue(undefined);
  const mockStdioHttpStop = vi.fn().mockResolvedValue(undefined);
  const mockPrestartHttpRuntime = vi.fn().mockResolvedValue({
    host: 'localhost',
    port: 3012,
    serverId: 'prestarted-server-id',
    workspaceRoot: process.cwd(),
    reusedExistingRuntime: false,
    runtimeLifecycle: 'stdio-http-managed',
  });
  const mockFindHealthyExistingRuntime = vi.fn().mockResolvedValue(null);
  const mockStopServerStop = vi.fn().mockResolvedValue({
    ok: true,
    serverId: 'prestarted-server-id',
    host: 'localhost',
    port: 3012,
    message: 'Shutdown request accepted. Stopping server gracefully.',
  });
  const mockStdioConstructor = vi.fn().mockImplementation(function (): MockTransportHandler {
    return {
      start: mockStdioStart,
      stop: mockStdioStop,
    };
  });

  const mockHttpConstructor = vi.fn().mockImplementation(function (): MockTransportHandler {
    return {
      start: mockHttpStart,
      stop: mockHttpStop,
    };
  });

  const mockSseConstructor = vi.fn().mockImplementation(function (): MockTransportHandler {
    return {
      start: mockSseStart,
      stop: mockSseStop,
    };
  });

  const mockStdioHttpConstructor = vi.fn().mockImplementation(function (): MockTransportHandler {
    return {
      start: mockStdioHttpStart,
      stop: mockStdioHttpStop,
    };
  });

  return {
    mockCreateServer: vi.fn(),
    mockCreateSessionServer: vi.fn(),
    mockInitializeSharedServices: vi.fn().mockResolvedValue({
      clientManager: {},
      definitionsCacheService: {},
      describeTools: {},
      useTool: {},
      searchListTools: {},
      serverId: 'generated-server-id',
      proxyMode: 'meta',
      dispose: vi.fn().mockResolvedValue(undefined),
    }),
    mockFetchConfiguration: vi.fn().mockResolvedValue({}),
    mockGenerateServerId: vi.fn((): string => 'generated-server-id'),
    mockRuntimeStateWrite: vi.fn().mockResolvedValue(undefined),
    mockRuntimeStateRemove: vi.fn().mockResolvedValue(undefined),
    mockStdioConstructor,
    mockHttpConstructor,
    mockSseConstructor,
    mockStdioHttpConstructor,
    mockStdioStart,
    mockHttpStart,
    mockSseStart,
    mockStdioHttpStart,
    mockStdioStop,
    mockHttpStop,
    mockSseStop,
    mockStdioHttpStop,
    mockPrestartHttpRuntime,
    mockFindHealthyExistingRuntime,
    mockStopServerStop,
  };
});

vi.mock('../../src', (): Record<string, unknown> => ({
  createServer: MOCKS.mockCreateServer,
  createSessionServer: MOCKS.mockCreateSessionServer,
  initializeSharedServices: MOCKS.mockInitializeSharedServices,
  ConfigFetcherService: vi.fn().mockImplementation(function (): MockConfigFetcherService {
    return {
      fetchConfiguration: MOCKS.mockFetchConfiguration,
    };
  }),
  generateServerId: MOCKS.mockGenerateServerId,
  RuntimeStateService: vi.fn().mockImplementation(function (): MockRuntimeStateService {
    return {
      write: MOCKS.mockRuntimeStateWrite,
      remove: MOCKS.mockRuntimeStateRemove,
    };
  }),
  StopServerService: vi.fn().mockImplementation(function (): Record<string, unknown> {
    return {
      stop: MOCKS.mockStopServerStop,
    };
  }),
  TRANSPORT_MODE: {
    STDIO: 'stdio',
    HTTP: 'http',
    SSE: 'sse',
  },
  StdioTransportHandler: MOCKS.mockStdioConstructor,
  HttpTransportHandler: MOCKS.mockHttpConstructor,
  SseTransportHandler: MOCKS.mockSseConstructor,
  StdioHttpTransportHandler: MOCKS.mockStdioHttpConstructor,
}));

vi.mock('../../src/container', (): Record<string, unknown> => ({
  createProxyIoCContainer: vi.fn((): Record<string, unknown> => ({
    createConfigFetcherService: vi.fn((): Record<string, unknown> => ({
      fetchConfiguration: MOCKS.mockFetchConfiguration,
    })),
  })),
}));

vi.mock('../../src/commands/http-runtime', (): Record<string, unknown> => ({
  DEFAULT_HTTP_RUNTIME_TIMEOUT_MS: 120_000,
  prestartHttpRuntime: MOCKS.mockPrestartHttpRuntime,
  findHealthyExistingRuntime: MOCKS.mockFindHealthyExistingRuntime,
  isDetachedRuntime: vi.fn((): boolean => false),
  resolveWorkspaceRoot: vi.fn((): string => process.cwd()),
  writePrestartHttpResult: vi.fn(),
}));

function createExitSpy(): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(process, 'exit').mockImplementation((_code?: string | number | null): never => {
    throw new Error('process.exit called');
  });
}

function createErrorSpy(): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(console, 'error').mockImplementation((): void => {});
}

describe('mcp-serve command', (): void => {
  let tempDir: string;

  beforeEach((): void => {
    tempDir = mkdtempSync(join(process.cwd(), 'tmp-mcp-serve-test-'));
    vi.clearAllMocks();
    MOCKS.mockCreateServer.mockResolvedValue({ server: true });
    MOCKS.mockFetchConfiguration.mockResolvedValue({});
    MOCKS.mockGenerateServerId.mockReturnValue('generated-server-id');
    MOCKS.mockRuntimeStateWrite.mockResolvedValue(undefined);
    MOCKS.mockRuntimeStateRemove.mockResolvedValue(undefined);
    count.mockReset().mockResolvedValue({ alive: false });
    request.mockReset().mockImplementation(async (op: string, body: { port?: number }) => {
      if (op === 'lease/lookup') return { lease: null };
      if (op === 'lock/acquire') return { fencingToken: 4, expiresAt: Date.now() + 45000 };
      if (op === 'port/claim')
        return { leaseId: 'port', generation: 3, port: body.port, expiresAt: Date.now() + 45000 };
      if (op === 'process/register') return { leaseId: 'process', generation: 2 };
      if (op === 'process/status') return count();
      if (op.endsWith('/confirm')) return { confirmed: true };
      if (op.endsWith('/release')) return { released: true };
      throw new Error(op);
    });
    MOCKS.mockStdioStart.mockResolvedValue(undefined);
    MOCKS.mockHttpStart.mockResolvedValue(undefined);
    MOCKS.mockSseStart.mockResolvedValue(undefined);
    MOCKS.mockStdioHttpStart.mockResolvedValue(undefined);
    MOCKS.mockStdioStop.mockResolvedValue(undefined);
    MOCKS.mockHttpStop.mockResolvedValue(undefined);
    MOCKS.mockSseStop.mockResolvedValue(undefined);
    MOCKS.mockStdioHttpStop.mockResolvedValue(undefined);
    MOCKS.mockPrestartHttpRuntime.mockResolvedValue({
      host: 'localhost',
      port: 3012,
      serverId: 'prestarted-server-id',
      workspaceRoot: process.cwd(),
      reusedExistingRuntime: false,
      runtimeLifecycle: 'stdio-http-managed',
    });
    MOCKS.mockFindHealthyExistingRuntime.mockReset();
    MOCKS.mockFindHealthyExistingRuntime.mockResolvedValue(null);
    MOCKS.mockStopServerStop.mockResolvedValue({
      ok: true,
      serverId: 'prestarted-server-id',
      host: 'localhost',
      port: 3012,
      message: 'Shutdown request accepted. Stopping server gracefully.',
    });
  });

  afterEach((): void => {
    rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
    process.removeAllListeners('SIGINT');
    process.removeAllListeners('SIGTERM');
    process.stdin.removeAllListeners('end');
    process.stdin.removeAllListeners('close');
  });

  it('should default proxy mode to meta', async (): Promise<void> => {
    await mcpServeCommand.parseAsync(['node', 'cli']);

    expect(MOCKS.mockCreateServer).toHaveBeenCalledWith(
      expect.objectContaining({
        proxyMode: 'meta',
      }),
    );
  });

  it('should hand every repeated --config layer to the server, in order', async (): Promise<void> => {
    await mcpServeCommand.parseAsync(['node', 'cli', '--config', './global.yaml', '--config', './project.yaml']);

    // Collapsing to the first layer here is what previously made later layers unreachable.
    expect(MOCKS.mockCreateServer).toHaveBeenCalledWith(
      expect.objectContaining({
        configFilePath: ['./global.yaml', './project.yaml'],
      }),
    );
  });

  it('should merge proxy defaults per field across config layers', async (): Promise<void> => {
    const globalPath = join(tempDir, 'global.yaml');
    const projectPath = join(tempDir, 'project.yaml');
    // Only the *later* layer names the transport, so reading just the first layer
    // (the old behaviour) would silently fall back to stdio.
    writeFileSync(globalPath, ['proxy:', '  keepAlive: true', 'mcpServers: {}'].join('\n'), 'utf8');
    writeFileSync(projectPath, ['proxy:', '  type: stdio-http', 'mcpServers: {}'].join('\n'), 'utf8');

    await mcpServeCommand.parseAsync(['node', 'cli', '--config', globalPath, '--config', projectPath]);

    // stdio-http survived the project layer, so the bridge started rather than plain stdio.
    expect(MOCKS.mockStdioHttpConstructor).toHaveBeenCalled();
    expect(MOCKS.mockStdioConstructor).not.toHaveBeenCalled();
  });

  it('should pass explicit search proxy mode to createServer', async (): Promise<void> => {
    await mcpServeCommand.parseAsync(['node', 'cli', '--proxy-mode', 'search']);

    expect(MOCKS.mockCreateServer).toHaveBeenCalledWith(
      expect.objectContaining({
        proxyMode: 'search',
      }),
    );
  });

  it('should pass explicit group proxy mode to createServer', async (): Promise<void> => {
    await mcpServeCommand.parseAsync(['node', 'cli', '--proxy-mode', 'group']);

    expect(MOCKS.mockCreateServer).toHaveBeenCalledWith(
      expect.objectContaining({
        proxyMode: 'group',
      }),
    );
  });

  it('should reject invalid proxy modes', async (): Promise<void> => {
    const exitSpy = createExitSpy();
    const errorSpy = createErrorSpy();

    await expect(mcpServeCommand.parseAsync(['node', 'cli', '--proxy-mode', 'invalid'])).rejects.toThrow(
      'process.exit called',
    );

    expect(errorSpy).toHaveBeenCalledWith(
      "Failed to start MCP server with transport 'stdio': Unknown proxy mode: 'invalid'. Valid options: meta, flat, search, group",
    );
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(MOCKS.mockCreateServer).not.toHaveBeenCalled();
  });

  it('should reject invalid transport modes', async (): Promise<void> => {
    const exitSpy = createExitSpy();
    const errorSpy = createErrorSpy();

    await expect(mcpServeCommand.parseAsync(['node', 'cli', '--type', 'invalid'])).rejects.toThrow(
      'process.exit called',
    );

    expect(errorSpy).toHaveBeenCalledWith(
      "Failed to start MCP server with transport 'stdio': Unknown transport type: 'invalid'. Valid options: stdio, http, stdio-http",
    );
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(MOCKS.mockCreateServer).not.toHaveBeenCalled();
  });

  it('should restart the http runtime when requested', async (): Promise<void> => {
    await mcpServeCommand.parseAsync([
      'node',
      'cli',
      '--prestart-http',
      '--config',
      './mcp-config.yaml',
      '--port',
      '3123',
      '--timeout-ms',
      '5000',
    ]);

    expect(MOCKS.mockPrestartHttpRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        host: 'localhost',
        port: 3123,
        config: ['./mcp-config.yaml'],
        cache: true,
        proxyMode: 'meta',
        timeoutMs: '5000',
      }),
    );
    expect(MOCKS.mockCreateServer).not.toHaveBeenCalled();
    expect(MOCKS.mockHttpStart).not.toHaveBeenCalled();
  });

  it('should reuse existing http endpoint for stdio-http without starting internal http', async (): Promise<void> => {
    await mcpServeCommand.parseAsync(['node', 'cli', '--type', 'stdio-http', '--port', '3123']);

    expect(MOCKS.mockCreateServer).not.toHaveBeenCalled();

    const firstStdioHttpArg: unknown = MOCKS.mockStdioHttpConstructor.mock.calls[0]?.[0];
    if (!isStdioHttpHandlerArgs(firstStdioHttpArg)) {
      throw new Error('Expected stdio-http constructor to receive endpoint argument');
    }

    expect(firstStdioHttpArg.endpoint.toString()).toBe('http://localhost:3123/mcp');
    expect(MOCKS.mockStdioHttpStart).toHaveBeenCalledTimes(1);
    expect(MOCKS.mockHttpStart).not.toHaveBeenCalled();
  });

  it('should resolve stdio-http backend from a healthy existing runtime when no port is provided', async (): Promise<void> => {
    MOCKS.mockFindHealthyExistingRuntime.mockResolvedValueOnce({
      host: 'localhost',
      port: 3010,
      serverId: 'existing-server-id',
      runtimeLifecycle: 'stdio-http-managed',
    });

    await mcpServeCommand.parseAsync(['node', 'cli', '--type', 'stdio-http']);

    expect(MOCKS.mockFindHealthyExistingRuntime).toHaveBeenCalledWith(
      process.cwd(),
      expect.objectContaining({ process: expect.any(Object) }),
    );

    const firstStdioHttpArg: unknown = MOCKS.mockStdioHttpConstructor.mock.calls[0]?.[0];
    if (!isStdioHttpHandlerArgs(firstStdioHttpArg)) {
      throw new Error('Expected stdio-http constructor to receive endpoint argument');
    }

    expect(firstStdioHttpArg.endpoint.toString()).toBe('http://localhost:3010/mcp');
    expect(MOCKS.mockPrestartHttpRuntime).not.toHaveBeenCalled();
  });

  it('should run the discover-or-start decision inside a per-folder runtime lock', async (): Promise<void> => {
    await mcpServeCommand.parseAsync(['node', 'cli', '--type', 'stdio-http', '--config', './mcp-config.yaml']);

    expect(request).toHaveBeenCalledWith(
      'lock/confirm',
      expect.objectContaining({ resourceKey: expect.stringMatching(/^coordination:/), fencingToken: 4 }),
    );
    expect(request).toHaveBeenCalledWith('lock/release', expect.objectContaining({ fencingToken: 4 }));
    // Default: no healthy runtime exists, so the locked section prestarts exactly one.
    expect(MOCKS.mockPrestartHttpRuntime).toHaveBeenCalledTimes(1);
  });

  it('should prestart stdio-http backend when no registry allocation exists', async (): Promise<void> => {
    MOCKS.mockFindHealthyExistingRuntime.mockResolvedValueOnce(null);

    await mcpServeCommand.parseAsync(['node', 'cli', '--type', 'stdio-http', '--config', './mcp-config.yaml']);

    expect(MOCKS.mockPrestartHttpRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        host: 'localhost',
        config: ['./mcp-config.yaml'],
        cache: true,
        proxyMode: 'meta',
      }),
    );

    const firstStdioHttpArg: unknown = MOCKS.mockStdioHttpConstructor.mock.calls[0]?.[0];
    if (!isStdioHttpHandlerArgs(firstStdioHttpArg)) {
      throw new Error('Expected stdio-http constructor to receive endpoint argument');
    }

    expect(firstStdioHttpArg.endpoint.toString()).toBe('http://localhost:3012/mcp');
    expect(firstStdioHttpArg.resolveEndpoint).toEqual(expect.any(Function));
    // The transport supplies its own stderr-safe default logger, so the command passes none.
    expect(MOCKS.mockStdioHttpConstructor.mock.calls[0]).toHaveLength(1);
  });

  it('should rediscover stdio-http endpoint through the constructor without restarting the runtime', async (): Promise<void> => {
    // First resolve: no healthy runtime → prestart. Rediscover: the just-started runtime is healthy → reuse.
    MOCKS.mockFindHealthyExistingRuntime.mockResolvedValueOnce(null).mockResolvedValueOnce({
      host: 'localhost',
      port: 3012,
      serverId: 'prestarted-server-id',
      runtimeLifecycle: 'stdio-http-managed',
    });

    await mcpServeCommand.parseAsync(['node', 'cli', '--type', 'stdio-http', '--config', './mcp-config.yaml']);

    const firstStdioHttpArg: unknown = MOCKS.mockStdioHttpConstructor.mock.calls[0]?.[0];
    if (!isStdioHttpHandlerArgs(firstStdioHttpArg) || !firstStdioHttpArg.resolveEndpoint) {
      throw new Error('Expected stdio-http constructor to receive resolveEndpoint');
    }

    const rediscoveredEndpoint = await firstStdioHttpArg.resolveEndpoint();

    expect(rediscoveredEndpoint.toString()).toBe('http://localhost:3012/mcp');
    expect(MOCKS.mockPrestartHttpRuntime).toHaveBeenCalledTimes(1);
  });

  it('should register a bridge lease when stdio-http prestarts a managed runtime', async (): Promise<void> => {
    await mcpServeCommand.parseAsync(['node', 'cli', '--type', 'stdio-http', '--config', './mcp-config.yaml']);

    expect(MOCKS.mockPrestartHttpRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeLifecycle: 'stdio-http-managed',
      }),
    );
    expect(request).toHaveBeenCalledWith(
      'process/register',
      expect.objectContaining({ resourceKey: expect.stringMatching(/^bridge:/), pid: process.pid }),
    );
  });

  it('should stop a managed http runtime when the last stdio-http bridge shuts down', async (): Promise<void> => {
    vi.useFakeTimers();

    const exitSpy = createExitSpy();
    const priorHandlers = new Set(process.listeners('SIGTERM'));

    await mcpServeCommand.parseAsync([
      'node',
      'cli',
      '--type',
      'stdio-http',
      '--config',
      './mcp-config.yaml',
      '--auto-disconnect',
    ]);

    const sigtermHandler = process.listeners('SIGTERM').find((listener) => !priorHandlers.has(listener));
    if (!sigtermHandler) {
      throw new Error('Expected SIGTERM handler to be registered');
    }

    const shutdownPromise = expect(sigtermHandler('SIGTERM')).rejects.toThrow('process.exit called');
    await vi.advanceTimersByTimeAsync(500);
    await shutdownPromise;

    expect(request).toHaveBeenCalledWith(
      'process/release',
      expect.objectContaining({ resourceKey: expect.stringMatching(/^bridge:/), generation: 2 }),
    );
    expect(request).toHaveBeenCalledWith(
      'process/status',
      expect.objectContaining({ resourceKey: expect.stringMatching(/^bridge:/) }),
    );
    expect(MOCKS.mockStopServerStop).toHaveBeenCalledWith({
      serverId: 'prestarted-server-id',
      force: true,
    });
    expect(exitSpy).toHaveBeenCalledWith(0);
    vi.useRealTimers();
  });

  it('should keep a managed http runtime alive when another bridge lease exists', async (): Promise<void> => {
    count.mockResolvedValueOnce({ alive: true });

    const exitSpy = createExitSpy();
    const priorHandlers = new Set(process.listeners('SIGTERM'));

    await mcpServeCommand.parseAsync([
      'node',
      'cli',
      '--type',
      'stdio-http',
      '--config',
      './mcp-config.yaml',
      '--auto-disconnect',
    ]);

    const sigtermHandler = process.listeners('SIGTERM').find((listener) => !priorHandlers.has(listener));
    if (!sigtermHandler) {
      throw new Error('Expected SIGTERM handler to be registered');
    }

    await expect(sigtermHandler('SIGTERM')).rejects.toThrow('process.exit called');

    expect(MOCKS.mockStopServerStop).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('should not auto-stop a reused manual http runtime on stdio-http shutdown', async (): Promise<void> => {
    MOCKS.mockFindHealthyExistingRuntime.mockResolvedValueOnce({
      host: 'localhost',
      port: 3010,
      serverId: 'manual-server-id',
      runtimeLifecycle: 'manual',
    });

    const exitSpy = createExitSpy();
    const priorHandlers = new Set(process.listeners('SIGTERM'));

    await mcpServeCommand.parseAsync(['node', 'cli', '--type', 'stdio-http', '--auto-disconnect']);

    const sigtermHandler = process.listeners('SIGTERM').find((listener) => !priorHandlers.has(listener));
    if (!sigtermHandler) {
      throw new Error('Expected SIGTERM handler to be registered');
    }

    await expect(sigtermHandler('SIGTERM')).rejects.toThrow('process.exit called');

    expect(request).not.toHaveBeenCalledWith(
      'process/register',
      expect.objectContaining({ resourceKey: expect.stringMatching(/^bridge:/) }),
    );
    expect(MOCKS.mockStopServerStop).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('should keep a managed http runtime alive when a bridge appears during shutdown grace', async (): Promise<void> => {
    vi.useFakeTimers();

    count.mockResolvedValueOnce({ alive: false });
    count.mockResolvedValueOnce({ alive: true });

    const exitSpy = createExitSpy();
    const priorHandlers = new Set(process.listeners('SIGTERM'));

    await mcpServeCommand.parseAsync([
      'node',
      'cli',
      '--type',
      'stdio-http',
      '--config',
      './mcp-config.yaml',
      '--auto-disconnect',
    ]);

    const sigtermHandler = process.listeners('SIGTERM').find((listener) => !priorHandlers.has(listener));
    if (!sigtermHandler) {
      throw new Error('Expected SIGTERM handler to be registered');
    }

    const shutdownPromise = expect(sigtermHandler('SIGTERM')).rejects.toThrow('process.exit called');
    await vi.advanceTimersByTimeAsync(500);
    await shutdownPromise;

    expect(count).toHaveBeenCalledTimes(2);
    expect(MOCKS.mockStopServerStop).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(0);
    vi.useRealTimers();
  });

  it('should stop a managed http runtime when stdin closes and no bridge leases remain', async (): Promise<void> => {
    vi.useFakeTimers();

    const exitSpy = createExitSpy();
    const stdinOnSpy = vi.spyOn(process.stdin, 'on');

    await mcpServeCommand.parseAsync([
      'node',
      'cli',
      '--type',
      'stdio-http',
      '--config',
      './mcp-config.yaml',
      '--auto-disconnect',
    ]);

    const stdinCloseHandler = stdinOnSpy.mock.calls.find((args): boolean => args[0] === 'close')?.[1];
    if (!stdinCloseHandler) {
      throw new Error('Expected stdin close handler to be registered');
    }

    const shutdownPromise = expect(stdinCloseHandler()).rejects.toThrow('process.exit called');
    await vi.advanceTimersByTimeAsync(500);
    await shutdownPromise;

    expect(MOCKS.mockStopServerStop).toHaveBeenCalledWith({
      serverId: 'prestarted-server-id',
      force: true,
    });
    expect(exitSpy).toHaveBeenCalledWith(0);
    vi.useRealTimers();
  });

  it('should keep an owned prestarted http runtime alive on stdio-http shutdown when proxy.keepAlive is true', async (): Promise<void> => {
    const configPath = join(tempDir, 'mcp-config.yaml');
    writeFileSync(
      configPath,
      [
        'proxy:',
        '  keepAlive: true',
        'mcpServers:',
        '  demo:',
        '    command: node',
        '    args:',
        '      - server.js',
      ].join('\n'),
      'utf8',
    );

    const exitSpy = createExitSpy();
    const priorHandlers = new Set(process.listeners('SIGTERM'));

    await mcpServeCommand.parseAsync(['node', 'cli', '--type', 'stdio-http', '--config', configPath]);

    const sigtermHandler = process.listeners('SIGTERM').find((listener) => !priorHandlers.has(listener));
    if (!sigtermHandler) {
      throw new Error('Expected SIGTERM handler to be registered');
    }

    await expect(sigtermHandler('SIGTERM')).rejects.toThrow('process.exit called');

    expect(MOCKS.mockStopServerStop).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('should keep a managed http runtime alive by default (no --auto-disconnect flag)', async (): Promise<void> => {
    const exitSpy = createExitSpy();
    const priorHandlers = new Set(process.listeners('SIGTERM'));

    await mcpServeCommand.parseAsync(['node', 'cli', '--type', 'stdio-http', '--config', './mcp-config.yaml']);

    const sigtermHandler = process.listeners('SIGTERM').find((listener) => !priorHandlers.has(listener));
    if (!sigtermHandler) {
      throw new Error('Expected SIGTERM handler to be registered');
    }

    await expect(sigtermHandler('SIGTERM')).rejects.toThrow('process.exit called');

    expect(MOCKS.mockStopServerStop).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('should stop a managed http runtime when proxy.keepAlive is explicitly false', async (): Promise<void> => {
    vi.useFakeTimers();
    const configPath = join(tempDir, 'mcp-config-no-keepalive.yaml');
    writeFileSync(
      configPath,
      [
        'proxy:',
        '  keepAlive: false',
        'mcpServers:',
        '  demo:',
        '    command: node',
        '    args:',
        '      - server.js',
      ].join('\n'),
      'utf8',
    );

    const exitSpy = createExitSpy();
    const priorHandlers = new Set(process.listeners('SIGTERM'));

    await mcpServeCommand.parseAsync(['node', 'cli', '--type', 'stdio-http', '--config', configPath]);

    const sigtermHandler = process.listeners('SIGTERM').find((listener) => !priorHandlers.has(listener));
    if (!sigtermHandler) {
      throw new Error('Expected SIGTERM handler to be registered');
    }

    const shutdownPromise = expect(sigtermHandler('SIGTERM')).rejects.toThrow('process.exit called');
    await vi.advanceTimersByTimeAsync(500);
    await shutdownPromise;

    expect(MOCKS.mockStopServerStop).toHaveBeenCalledWith({
      serverId: 'prestarted-server-id',
      force: true,
    });
    expect(exitSpy).toHaveBeenCalledWith(0);
    vi.useRealTimers();
  });

  it('should stop a managed http runtime when --auto-disconnect overrides proxy.keepAlive: true', async (): Promise<void> => {
    vi.useFakeTimers();
    const configPath = join(tempDir, 'mcp-config-keepalive-true.yaml');
    writeFileSync(
      configPath,
      [
        'proxy:',
        '  keepAlive: true',
        'mcpServers:',
        '  demo:',
        '    command: node',
        '    args:',
        '      - server.js',
      ].join('\n'),
      'utf8',
    );

    const exitSpy = createExitSpy();
    const priorHandlers = new Set(process.listeners('SIGTERM'));

    await mcpServeCommand.parseAsync([
      'node',
      'cli',
      '--type',
      'stdio-http',
      '--config',
      configPath,
      '--auto-disconnect',
    ]);

    const sigtermHandler = process.listeners('SIGTERM').find((listener) => !priorHandlers.has(listener));
    if (!sigtermHandler) {
      throw new Error('Expected SIGTERM handler to be registered');
    }

    const shutdownPromise = expect(sigtermHandler('SIGTERM')).rejects.toThrow('process.exit called');
    await vi.advanceTimersByTimeAsync(500);
    await shutdownPromise;

    expect(MOCKS.mockStopServerStop).toHaveBeenCalledWith({
      serverId: 'prestarted-server-id',
      force: true,
    });
    expect(exitSpy).toHaveBeenCalledWith(0);
    vi.useRealTimers();
  });

  it('should release bridge lease without stopping runtime when stdio-http startup fails', async (): Promise<void> => {
    const exitSpy = createExitSpy();
    const errorSpy = createErrorSpy();

    MOCKS.mockStdioHttpStart.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

    await expect(
      mcpServeCommand.parseAsync(['node', 'cli', '--type', 'stdio-http', '--config', './mcp-config.yaml']),
    ).rejects.toThrow('process.exit called');

    expect(request).toHaveBeenCalledWith(
      'process/release',
      expect.objectContaining({ resourceKey: expect.stringMatching(/^bridge:/), generation: 2 }),
    );
    expect(MOCKS.mockStopServerStop).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to start MCP server with transport 'stdio-http'"),
    );
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('should reserve http port from registry when no port is provided', async (): Promise<void> => {
    const stdinOnSpy = vi.spyOn(process.stdin, 'on');

    await mcpServeCommand.parseAsync(['node', 'cli', '--type', 'http']);
    expect(request.mock.calls.map(([op]) => op)).toEqual([
      'lock/acquire',
      'port/claim',
      'process/register',
      'lock/confirm',
      'port/confirm',
    ]);
    const claim = request.mock.calls[1][1];
    expect(claim.port).toBeGreaterThanOrEqual(3000);
    expect(claim.port).toBeLessThan(4000);
    expect(request).toHaveBeenCalledWith(
      'process/register',
      expect.objectContaining({ resourceKey: claim.resourceKey, pid: process.pid }),
    );
    expect(request).toHaveBeenCalledWith(
      'port/confirm',
      expect.objectContaining({ claimToken: claim.claimToken, generation: 3, pid: process.pid }),
    );
    expect(MOCKS.mockRuntimeStateWrite).toHaveBeenCalledWith(
      expect.objectContaining({ processLeaseId: 'process', port: claim.port }),
    );
    expect(stdinOnSpy.mock.calls.some((args): boolean => args[0] === 'end' || args[0] === 'close')).toBe(false);
  });

  it('fails closed without writing protocol output when the Po server is unavailable', async () => {
    const exit = createExitSpy();
    const error = createErrorSpy();
    const stdout = vi.spyOn(process.stdout, 'write');
    request.mockRejectedValueOnce(new RegistryClientError('PO_SERVER_UNAVAILABLE'));
    await expect(mcpServeCommand.parseAsync(['node', 'cli', '--type', 'stdio-http'])).rejects.toThrow(
      'process.exit called',
    );
    expect(error).toHaveBeenCalledWith(expect.stringContaining('PO_SERVER_UNAVAILABLE'));
    expect(stdout).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
    expect(MOCKS.mockPrestartHttpRuntime).not.toHaveBeenCalled();
  });

  it('retries a bind race with a fresh claim before publishing', async () => {
    MOCKS.mockHttpStart.mockRejectedValueOnce(new Error('EADDRINUSE'));
    await mcpServeCommand.parseAsync(['node', 'cli', '--type', 'http']);
    const claims = request.mock.calls.filter(([op]) => op === 'port/claim');
    expect(claims).toHaveLength(2);
    expect(claims[0][1].claimToken).not.toEqual(claims[1][1].claimToken);
    expect(MOCKS.mockRuntimeStateWrite).toHaveBeenCalledTimes(1);
  });

  it('releases fenced resources without publishing on bind failure', async () => {
    createExitSpy();
    createErrorSpy();
    MOCKS.mockHttpStart.mockRejectedValueOnce(new Error('bind failed'));
    await expect(mcpServeCommand.parseAsync(['node', 'cli', '--type', 'http'])).rejects.toThrow('process.exit called');
    expect(request.mock.calls.slice(-3).map(([op]) => op)).toEqual(['port/release', 'lock/release', 'process/release']);
    expect(request).toHaveBeenCalledWith(
      'lock/release',
      expect.objectContaining({ fencingToken: 4, lockToken: request.mock.calls[0][1].lockToken }),
    );
    expect(MOCKS.mockRuntimeStateWrite).not.toHaveBeenCalled();
  });

  it('should leave http runtime idle shutdown disabled by default', async (): Promise<void> => {
    await mcpServeCommand.parseAsync(['node', 'cli', '--type', 'http']);

    expect(MOCKS.mockHttpConstructor.mock.calls[0]?.[2]).toMatchObject({ idleShutdownMs: 0 });
  });

  it('should pass the http runtime idle shutdown TTL from the CLI flag', async (): Promise<void> => {
    await mcpServeCommand.parseAsync(['node', 'cli', '--type', 'http', '--idle-shutdown-minutes', '2.5']);

    expect(MOCKS.mockHttpConstructor.mock.calls[0]?.[2]).toMatchObject({ idleShutdownMs: 150_000 });
  });

  it('should fail when stdio-http backend cannot connect', async (): Promise<void> => {
    const exitSpy = createExitSpy();
    const errorSpy = createErrorSpy();
    MOCKS.mockStdioHttpStart.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

    await expect(mcpServeCommand.parseAsync(['node', 'cli', '--type', 'stdio-http', '--port', '3123'])).rejects.toThrow(
      'process.exit called',
    );

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to start MCP server with transport 'stdio-http'"),
    );
    expect(MOCKS.mockHttpConstructor).not.toHaveBeenCalled();
    expect(MOCKS.mockHttpStart).not.toHaveBeenCalled();
    expect(MOCKS.mockStdioHttpStart).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('should stop only stdio proxy on shutdown when reusing existing http', async (): Promise<void> => {
    const exitSpy = createExitSpy();
    const priorHandlers = new Set(process.listeners('SIGTERM'));

    await mcpServeCommand.parseAsync(['node', 'cli', '--type', 'stdio-http', '--port', '3123']);

    const sigtermHandler = process.listeners('SIGTERM').find((listener) => !priorHandlers.has(listener));
    if (!sigtermHandler) {
      throw new Error('Expected SIGTERM handler to be registered');
    }

    await expect(sigtermHandler('SIGTERM')).rejects.toThrow('process.exit called');

    expect(request).not.toHaveBeenCalledWith('port/release', expect.anything());
    expect(MOCKS.mockStdioHttpStop).toHaveBeenCalledTimes(1);
    expect(MOCKS.mockHttpStop).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(0);
  });
});
