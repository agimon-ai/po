import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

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

// Paths match the exact specifiers used in start.ts imports
vi.mock('../../src/server/index.js', () => ({
  createServer: vi.fn(() => ({})),
}));

vi.mock('../../src/transports/stdio.js', () => ({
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
import { createStartCommand } from '../../src/commands/start';
import { HttpServerManagerTag, LogRetentionServiceTag, LogStorageServiceTag } from '../../src/container/index.js';

const startCommand = createStartCommand(createNodeLogSinkHost(), createNodeLogSinkConfigHost());

describe('startCommand', () => {
  let tempDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    tempDir = await mkdtemp(path.join(tmpdir(), 'logsink-start-'));
    const configPath = path.join(tempDir, '.logsink.yaml');
    await writeFile(configPath, 'global:\n  services: []\n');
    vi.stubEnv('HOME', tempDir);
    vi.stubEnv('LOG_SINK_CONFIG', configPath);
    vi.stubEnv('LOG_SINK_INSTANCE', 'local');
    for (const key of [
      'LOG_SINK_DB_MAX_BYTES',
      'LOG_SINK_DB_TARGET_BYTES',
      'LOG_SINK_DB_RETENTION_INTERVAL_MS',
      'LOG_SINK_DB_RETENTION_BATCH_SIZE',
    ]) {
      vi.stubEnv(key, undefined);
    }

    containerGetMock.mockImplementation((token: unknown) => {
      if (token === LogStorageServiceTag) {
        return { initializeDatabase: vi.fn().mockResolvedValue(undefined) };
      }
      if (token === LogRetentionServiceTag) {
        return { startSizeRetentionMonitor: vi.fn().mockReturnValue(() => {}) };
      }
      if (token === HttpServerManagerTag) {
        return {
          ensureRunning: vi.fn().mockResolvedValue({ running: true, port: 3100, pid: 99 }),
          stop: vi.fn().mockResolvedValue(undefined),
        };
      }
      return {};
    });

    createProcessLeaseMock.mockResolvedValue({ leaseId: 'stdio', generation: 1 });
    releaseLeaseMock.mockResolvedValue(undefined);
    handlerStartMock.mockResolvedValue(undefined);
    handlerStopMock.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    process.removeAllListeners('SIGINT');
    process.removeAllListeners('SIGTERM');
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('should have correct metadata', () => {
    expect(startCommand.name()).toBe('start');
  });

  it('attaches global MCP read-only after collector startup', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const initializeDatabase = vi.fn();
    const openReadOnlyDatabase = vi.fn();
    const ensureRunning = vi.fn(async () => ({ running: true }));
    containerGetMock.mockImplementation((token) =>
      token === LogStorageServiceTag ? { initializeDatabase, openReadOnlyDatabase } : { ensureRunning },
    );
    await createStartCommand(createNodeLogSinkHost(), createNodeLogSinkConfigHost()).parseAsync(['--global'], {
      from: 'user',
    });
    expect(initializeDatabase).not.toHaveBeenCalled();
    expect(ensureRunning).toHaveBeenCalledBefore(openReadOnlyDatabase);
    expect(openReadOnlyDatabase).toHaveBeenCalledWith(path.join(tempDir, '.po-logsink/global/session.db'));
  });

  it('writes MCP service status to stderr without corrupting stdout', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const stdoutSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const stderrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await startCommand.parseAsync(['--in-memory', '--db-path', path.join(tempDir, 'session.db')], { from: 'user' });

    expect(containerGetMock).not.toHaveBeenCalledWith(LogRetentionServiceTag);
    expect(handlerStartMock).toHaveBeenCalledOnce();
    expect(stderrSpy).toHaveBeenCalledWith('✓ MCP Server: Ready for connections');
    expect(stdoutSpy).not.toHaveBeenCalled();

    exitSpy.mockRestore();
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
  });

  it('passes retention settings to the collector environment without starting another monitor', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await startCommand.parseAsync(
      [
        '--in-memory',
        '--db-path',
        path.join(tempDir, 'session.db'),
        '--db-max-bytes',
        '10000',
        '--db-target-bytes',
        '5000',
        '--db-retention-interval-ms',
        '2000',
        '--db-retention-batch-size',
        '50',
      ],
      { from: 'user' },
    );

    expect(containerGetMock).not.toHaveBeenCalledWith(LogRetentionServiceTag);
    expect(process.env.LOG_SINK_DB_MAX_BYTES).toBe('10000');
    expect(process.env.LOG_SINK_DB_TARGET_BYTES).toBe('5000');
    expect(process.env.LOG_SINK_DB_RETENTION_INTERVAL_MS).toBe('2000');
    expect(process.env.LOG_SINK_DB_RETENTION_BATCH_SIZE).toBe('50');
  });

  it('registers process with pid in the process registry', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await startCommand.parseAsync(['--in-memory', '--db-path', path.join(tempDir, 'session.db')], { from: 'user' });

    expect(createProcessLeaseMock).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceKey: expect.stringMatching(/^stdio:/),
        tool: 'po-logsink',
        leaseToken: expect.any(String),
        pid: process.pid,
      }),
    );

    exitSpy.mockRestore();
    consoleSpy.mockRestore();
  });
  it('attaches HTTP-only without opening the caller database', async () => {
    const initializeDatabase = vi.fn().mockRejectedValue(new Error('synthetic slow or unavailable DB'));
    const ensureRunning = vi.fn().mockResolvedValue({ running: true, port: 3100, pid: 99 });
    containerGetMock.mockImplementation((token: unknown) => {
      if (token === LogStorageServiceTag) return { initializeDatabase };
      if (token === HttpServerManagerTag) return { ensureRunning };
      return {};
    });
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await startCommand.parseAsync(['--http-only', '--db-path', path.join(tempDir, 'synthetic.db')], { from: 'user' });

    expect(initializeDatabase).not.toHaveBeenCalled();
    expect(ensureRunning).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(0);
  });
});
