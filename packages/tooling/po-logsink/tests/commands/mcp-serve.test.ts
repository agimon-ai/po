import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const containerGetMock = vi.hoisted(() => vi.fn());
const createProcessLeaseMock = vi.hoisted(() => vi.fn());
const releaseLeaseMock = vi.hoisted(() => vi.fn());
const handlerStartMock = vi.hoisted(() => vi.fn());
const handlerStopMock = vi.hoisted(() => vi.fn());

// Mock the composition root so createContainer() returns a controlled container.
vi.mock('../../src/container/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/container/index.js')>()),
  createContainer: () => ({ get: containerGetMock }),
}));

// Resolved against this file, so they must point at the modules mcp-serve.ts
// imports as '../server' and '../transports/stdio'.
vi.mock('../../src/server', () => ({
  createServer: vi.fn(() => ({})),
}));

vi.mock('../../src/transports/stdio', () => ({
  StdioTransportHandler: vi.fn().mockImplementation(function () {
    return { start: handlerStartMock, stop: handlerStopMock };
  }),
}));

vi.mock('@agimon-ai/po-registry-client/node', () => ({
  createNodeRegistryClient: () => ({
    request: (op: string, body: unknown) =>
      op === 'process/register' ? createProcessLeaseMock(body) : releaseLeaseMock(body),
  }),
}));
import { createNodeLogSinkConfigHost, createNodeLogSinkHost } from '../../src/bin/nodeHost.js';
import { createMcpServeCommand } from '../../src/commands/mcp-serve';
import { HttpServerManagerTag, LogRetentionServiceTag, LogStorageServiceTag } from '../../src/container/index.js';

const mcpServeCommand = createMcpServeCommand(createNodeLogSinkHost(), createNodeLogSinkConfigHost());

describe('mcpServeCommand', () => {
  let httpServerManager: {
    ensureRunning: ReturnType<typeof vi.fn>;
    startHealthMonitor: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
  };
  let disconnectMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('LOG_SINK_INSTANCE', 'local');

    disconnectMock = vi.fn().mockResolvedValue(undefined);
    httpServerManager = {
      ensureRunning: vi.fn().mockResolvedValue({ running: true, port: 3100, pid: 99 }),
      startHealthMonitor: vi.fn().mockReturnValue(() => {}),
      stop: vi.fn(),
    };

    containerGetMock.mockImplementation((token: unknown) => {
      if (token === LogStorageServiceTag) {
        return { initializeDatabase: vi.fn().mockResolvedValue(undefined), disconnect: disconnectMock };
      }
      if (token === LogRetentionServiceTag) {
        return { startSizeRetentionMonitor: vi.fn().mockReturnValue(() => {}) };
      }
      if (token === HttpServerManagerTag) {
        return httpServerManager;
      }
      return {};
    });

    createProcessLeaseMock.mockResolvedValue({ leaseId: 'stdio', generation: 1 });
    releaseLeaseMock.mockResolvedValue(undefined);
    handlerStartMock.mockResolvedValue(undefined);
    handlerStopMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    process.removeAllListeners('SIGINT');
    process.removeAllListeners('SIGTERM');
    process.stdin.removeAllListeners('end');
    process.stdin.removeAllListeners('close');
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('should have correct metadata', () => {
    expect(mcpServeCommand.name()).toBe('mcp-serve');
  });

  it('registers process with pid in the process registry', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await mcpServeCommand.parseAsync([], { from: 'user' });

    expect(createProcessLeaseMock).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceKey: expect.stringMatching(/^stdio:/),
        tool: 'po-logsink',
        leaseToken: expect.any(String),
        pid: process.pid,
      }),
    );

    exitSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  it('shuts down when stdin ends, without leaving the daemon to be respawned', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const stopHealthMonitor = vi.fn();
    httpServerManager.startHealthMonitor.mockReturnValue(stopHealthMonitor);

    await mcpServeCommand.parseAsync([], { from: 'user' });
    // Let the background ensureRunning settle so the monitor is actually running.
    await Promise.resolve();
    await Promise.resolve();

    process.stdin.emit('end');
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));

    expect(stopHealthMonitor).toHaveBeenCalled();
    expect(handlerStopMock).toHaveBeenCalled();
    expect(releaseLeaseMock).toHaveBeenCalledWith(expect.objectContaining({ leaseId: 'stdio', generation: 1 }));
    // The HTTP daemon is shared per repo root, so it outlives this stdio client.
    expect(httpServerManager.stop).not.toHaveBeenCalled();

    exitSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  it('does not start the health monitor when stdin ends before the daemon is up', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let resolveEnsureRunning: (status: { running: boolean }) => void = () => {};
    httpServerManager.ensureRunning.mockReturnValue(
      new Promise<{ running: boolean }>((resolve) => {
        resolveEnsureRunning = resolve;
      }),
    );

    await mcpServeCommand.parseAsync([], { from: 'user' });

    process.stdin.emit('end');
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));

    resolveEnsureRunning({ running: true });
    await Promise.resolve();
    await Promise.resolve();

    expect(httpServerManager.startHealthMonitor).not.toHaveBeenCalled();

    exitSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  it('shuts down only once when stdin end and close both fire', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await mcpServeCommand.parseAsync([], { from: 'user' });

    process.stdin.emit('end');
    process.stdin.emit('close');
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));

    expect(handlerStopMock).toHaveBeenCalledTimes(1);

    exitSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });
});
