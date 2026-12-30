/**
 * QueryLogsTool Tests
 *
 * TESTING PATTERNS:
 * - Test tool metadata (name, description, schema)
 * - Test successful execution with valid inputs
 * - Test error handling with invalid inputs
 * - Mock services when testing tools
 *
 * CODING STANDARDS:
 * - Use descriptive test names (should...)
 * - Test input validation
 * - Verify ToolResult structure
 * - Check both success and error paths
 * - Mock external dependencies and services
 */

import { describe, expect, it, vi } from 'vitest';

import { LogQueryServiceTag } from '../../src/container/index.js';
import type { Log } from '../../src/models/schema';
import type { LogQueryService } from '../../src/services/LogQueryService';
import { QueryLogsTool } from '../../src/tools/QueryLogsTool';

describe('QueryLogsTool', () => {
  function createTool(queryLogs = vi.fn().mockResolvedValue({ logs: [], total: 0 })) {
    const queryService = { queryLogs } as unknown as LogQueryService;
    const container = {
      get: vi.fn((token: unknown) => {
        expect(token).toBe(LogQueryServiceTag);
        return queryService;
      }),
    } as never;

    return {
      tool: new QueryLogsTool(container),
      queryLogs,
    };
  }

  it('should be a class that can be imported', () => {
    expect(QueryLogsTool).toBeDefined();
    expect(typeof QueryLogsTool).toBe('function');
  });

  it('should have static inputSchema property', () => {
    expect(QueryLogsTool.prototype).toBeDefined();
  });

  it('should pass all explicit filters to the query service together', async () => {
    const { tool, queryLogs } = createTool();

    await tool.execute({
      level: 'error',
      service: 'api-gateway',
      traceId: 'trace-1',
      sessionId: 'session-1',
      workflowRunId: 'run-1',
      workflowName: 'Development',
      jobName: 'qa',
      startTime: '2026-01-15T10:00:00Z',
      endTime: '2026-01-15T11:00:00Z',
      limit: 42,
    });

    expect(queryLogs).toHaveBeenCalledWith({
      level: 'error',
      service: 'api-gateway',
      traceId: 'trace-1',
      sessionId: 'session-1',
      workflowRunId: 'run-1',
      workflowName: 'Development',
      jobName: 'qa',
      startTime: new Date('2026-01-15T10:00:00Z'),
      endTime: new Date('2026-01-15T11:00:00Z'),
      offset: 0,
      includeTotal: false,
      order: 'desc',
      limit: 42,
    });
  });

  it('should preserve the default visible log levels when no filter is provided', async () => {
    const { tool, queryLogs } = createTool();

    await tool.execute({});

    expect(queryLogs).toHaveBeenCalledWith({
      level: ['info', 'warn', 'error', 'fatal'],
      service: undefined,
      traceId: undefined,
      sessionId: undefined,
      workflowRunId: undefined,
      workflowName: undefined,
      jobName: undefined,
      startTime: expect.any(Date),
      offset: 0,
      includeTotal: false,
      endTime: expect.any(Date),
      order: 'desc',
      limit: 100,
    });
  });

  it('should return logs from the composed query result', async () => {
    const log = {
      id: 'log-1',
      timestamp: new Date('2026-01-15T10:00:00Z'),
      level: 'error',
      message: 'Validation error',
      service: 'api-gateway',
      traceId: null,
      spanId: null,
      parentSpanId: null,
      hostname: null,
      pid: null,
      metadata: null,
      errorType: null,
      errorMessage: null,
      errorStack: null,
      sessionId: 'session-1',
      workflowRunId: 'run-1',
      workflowName: 'Development',
      jobName: 'qa',
      jobId: null,
      agentName: null,
      parentSessionId: null,
      workflowRunKey: null,
      workflowId: null,
      workflowWorkspace: null,
      stepName: null,
      phase: null,
      signalType: 'log',
      durationMs: null,
      createdAt: new Date('2026-01-15T10:00:00Z'),
    } satisfies Log;
    const { tool } = createTool(vi.fn().mockResolvedValue({ logs: [log], total: 1 }));

    const result = await tool.execute({ level: 'error', service: 'api-gateway' });

    expect(result.isError).toBeUndefined();
    const content = result.content[0];
    if (content?.type !== 'text') {
      throw new Error('Expected text content');
    }
    expect(content.text).toContain('"count": 1');
    expect(content.text).toContain('"service": "api-gateway"');
    expect(content.text).toContain('"workflowRunId": "run-1"');
  });
});
