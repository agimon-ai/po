import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Layer } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNodeLogSinkConfigHost, createNodeLogSinkHost } from '../../src/bin/nodeHost.js';
import { createLogsCommand, executeToolCommand } from '../../src/commands/logs.js';
import { type Container, createContainer, LogSinkHostTag, LogStorageServiceTag } from '../../src/container/index.js';

const testHost = createNodeLogSinkHost();
const testConfigHost = createNodeLogSinkConfigHost();

describe('LogsCommand', () => {
  let tempDir: string;
  let dbPath: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    tempDir = await mkdtemp(join(tmpdir(), 'log-sink-cli-'));
    dbPath = join(tempDir, 'session.db');
    await seedLogs(dbPath);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('registers CLI subcommands for log analysis capabilities', () => {
    const command = createLogsCommand();

    expect(command.name()).toBe('logs');
    expect(command.description()).toBe('Run log analysis commands that mirror MCP tool capabilities');
    expect(command.commands.map((subcommand) => subcommand.name())).toEqual([
      'query',
      'search',
      'trace',
      'analyze-errors',
      'agent-issues',
      'stats',
      'metrics',
      'services',
      'clear',
    ]);
  });

  it('executes the query subcommand against the configured database', async () => {
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createLogsCommand(testHost, testConfigHost).parseAsync([
      'node',
      'logs',
      'query',
      '--db-path',
      dbPath,
      '--end-time',
      '2026-01-15T11:00:00Z',
      '--level',
      'error',
    ]);

    const output = stdout.mock.calls.map(([message]) => String(message)).join('\n');
    expect(output).toContain('Database connection failed');
    expect(output).toContain('"count": 1');
  });

  it('executes the search subcommand as a filter-only query', async () => {
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createLogsCommand(testHost, testConfigHost).parseAsync([
      'node',
      'logs',
      'search',
      '--db-path',
      dbPath,
      '--end-time',
      '2026-01-15T11:00:00Z',
      '--level',
      'error',
    ]);

    const output = stdout.mock.calls.map(([message]) => String(message)).join('\n');
    expect(output).toContain('Database connection failed');
    expect(output).toContain('"mode": "filter"');
    expect(output).toContain('"count": 1');
  });

  it('pages FTS by default and prints continuation in table mode', async () => {
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const args = [
      'node',
      'logs',
      'search',
      'model_proxy',
      '--db-path',
      dbPath,
      '--end-time',
      '2026-01-15T11:00:00Z',
      '--limit',
      '1',
      '--order',
      'asc',
    ];
    await createLogsCommand(testHost, testConfigHost).parseAsync(args);
    const page = JSON.parse(String(stdout.mock.lastCall?.[0]));
    expect(page).toMatchObject({
      mode: 'fts',
      count: 1,
      pagination: { hasMore: true, nextOffset: 1 },
      window: { startTime: '2026-01-14T11:00:00.000Z' },
      truncated: true,
    });
    expect(page).not.toHaveProperty('total');
    await createLogsCommand(testHost, testConfigHost).parseAsync([
      ...args,
      '--offset',
      '1',
      '--include-total',
      '--format',
      'table',
    ]);
    const text = String(stdout.mock.lastCall?.[0]);
    expect(text).toContain('count: 1 total: 2');
    expect(text).toContain('hasMore: false nextOffset: none');
    expect(text).toContain(page.window.startTime);
  });
  it('executes the services subcommand against the configured database', async () => {
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createLogsCommand(testHost, testConfigHost).parseAsync(['node', 'logs', 'services', '--db-path', dbPath]);

    const output = stdout.mock.calls.map(([message]) => String(message)).join('\n');
    expect(output).toContain('"api-gateway"');
    expect(output).toContain('"user-service"');
  });

  it('executes the metrics subcommand against the configured database', async () => {
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await createLogsCommand(testHost, testConfigHost).parseAsync([
      'node',
      'logs',
      'metrics',
      '--db-path',
      dbPath,
      '--model',
      'gpt-5.3-codex',
      '--provider',
      'openai',
    ]);

    const output = stdout.mock.calls.map(([message]) => String(message)).join('\n');
    expect(JSON.parse(output)).toMatchObject({
      groupBy: 'workflow-run',
      totals: {
        totalTokens: 15,
        totalPromptTokens: 10,
        requestCache: { cachedInputTokenPercent: 80, requestsWithCacheHitPercent: 100 },
      },
      tools: { rows: [{ toolName: 'Read' }] },
    });
  });

  it('reports null cache rates when there is no measured cache usage', async () => {
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await createLogsCommand(testHost, testConfigHost).parseAsync([
      'node',
      'logs',
      'metrics',
      '--db-path',
      dbPath,
      '--provider',
      'absent',
    ]);

    expect(JSON.parse(String(stdout.mock.lastCall?.[0])).totals.requestCache).toMatchObject({
      measuredRequests: 0,
      cachedInputTokenPercent: null,
      requestsWithCacheHitPercent: null,
    });
  });

  it('returns a non-zero result when a wrapped tool reports an error', async () => {
    const stdout = vi.fn();
    const stderr = vi.fn();

    const exitCode = await executeToolCommand(
      { dbPath, inMemory: false },
      () =>
        ({
          execute: async () => ({
            content: [{ type: 'text' as const, text: 'synthetic failure' }],
            isError: true,
          }),
          getDefinition: () => ({
            name: 'synthetic_tool',
            description: 'Synthetic tool',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          }),
        }) as never,
      {},
      { stdout, stderr },
      testHost,
      testConfigHost,
    );

    expect(exitCode).toBe(1);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith('synthetic failure');
  });
});

async function seedLogs(dbPath: string): Promise<void> {
  const container: Container = createContainer(Layer.succeed(LogSinkHostTag, testHost));
  const logStorageService = container.get(LogStorageServiceTag);

  await logStorageService.initializeDatabase(dbPath, false);
  logStorageService.setEmbeddingWriter(async () => undefined);
  await logStorageService.insertBatch([
    {
      timestamp: new Date('2026-01-15T10:00:00Z'),
      level: 'info',
      message: 'Request received',
      service: 'api-gateway',
      traceId: 'a1b2c3d4e5f6789012345678901234ab',
      spanId: '1234567890abcdef',
    },
    {
      timestamp: new Date('2026-01-15T10:00:02Z'),
      level: 'error',
      message: 'Database connection failed',
      service: 'user-service',
      traceId: 'a1b2c3d4e5f6789012345678901234ab',
      spanId: 'fedcba0987654321',
      errorType: 'DatabaseError',
      errorMessage: 'Connection timeout',
    },
    {
      timestamp: new Date('2026-01-15T10:00:03Z'),
      level: 'info',
      message: 'model_proxy.llm_usage',
      service: '@agimon-ai/model-proxy-mcp',
      workflowRunKey: 'run-cli',
      workflowName: 'Development',
      metadata: {
        'model_proxy.provider': 'openai',
        'model_proxy.model': 'gpt-5.3-codex',
        'gen_ai.usage.input_tokens': 10,
        'gen_ai.usage.output_tokens': 5,
        'gen_ai.usage.cache_read.input_tokens': 8,
      },
    },
    {
      timestamp: new Date('2026-01-15T10:00:04Z'),
      level: 'info',
      message: 'model_proxy.tool_token_sample',
      service: '@agimon-ai/model-proxy-mcp',
      workflowRunKey: 'run-cli',
      workflowName: 'Development',
      metadata: {
        'model_proxy.provider': 'openai',
        'model_proxy.model': 'gpt-5.3-codex',
        'model_proxy.tool.name': 'Read',
        'model_proxy.token_attribution': 'toolOutputImpact',
        'gen_ai.usage.input_tokens': 20,
      },
    },
  ]);
  await logStorageService.disconnect();
}
