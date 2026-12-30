import { describe, expect, it, vi } from 'vitest';

import { createNodeLogStorageHost } from '../../src/bin/nodeHost';
import { LogMetricsService, metricDeltas } from '../../src/services/LogMetricsService';
import { LogQueryService } from '../../src/services/LogQueryService';
import { LogStorageService } from '../../src/services/LogStorageService';
import { queryFunctions } from '../../src/services/queryCancellation';

const storageHost = createNodeLogStorageHost();

describe('LogMetricsService', () => {
  it('separates measured empty output from older events and excludes duplicate child spans', async () => {
    const storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    try {
      await storage.insertBatch(
        [undefined, 0, 24, 24].map((size, index) => ({
          level: 'info' as const,
          service: 'pi',
          message: 'po.child.tool_result',
          signalType: index === 3 ? ('span' as const) : ('log' as const),
          metadata: { 'tool.name': 'exec', 'tool.result.text_units': size },
        })),
      );
      const { totals } = await new LogMetricsService(storage).getMetrics();
      expect(totals.codeMode?.exec).toEqual({
        calls: 3,
        measuredResults: 2,
        textUnits: 24,
        maxTextUnits: 24,
        bodyUnits: 0,
        maxBodyUnits: 0,
        originalUnits: 0,
        spilledSavedCalls: 0,
        spilledUnavailableCalls: 0,
      });
      expect(totals.cacheEfficiency).toEqual({
        misses: 0,
        requestHitPercent: null,
        promptReusePercent: null,
        uncachedPromptTokens: 0,
      });
    } finally {
      await storage.disconnect();
    }
  });
  it('aggregates exec, run_script, and discover body units, original units, and spill counters while keeping maxBodyUnits within 16_384', async () => {
    const storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    try {
      await storage.insertBatch([
        {
          level: 'info' as const,
          service: 'pi',
          message: 'po.tool_result',
          signalType: 'log' as const,
          metadata: {
            'tool.name': 'exec',
            'tool.result.text_units': 16_950,
            'tool.result.body_units': 16_384,
            'tool.result.original_units': 200_000,
            'tool.result.spill': 'saved',
          },
        },
        {
          level: 'info' as const,
          service: 'pi',
          message: 'po.child.tool_result',
          signalType: 'log' as const,
          metadata: {
            'tool.name': 'exec',
            'tool.result.text_units': 16_460,
            'tool.result.body_units': 16_300,
            'tool.result.original_units': 80_000,
            'tool.result.spill': 'unavailable',
          },
        },
        {
          level: 'info' as const,
          service: 'pi',
          message: 'po.tool_result',
          signalType: 'log' as const,
          metadata: {
            'tool.name': 'run_script',
            'tool.result.text_units': 120,
            'tool.result.body_units': 90,
            'tool.result.original_units': 90,
            'tool.result.spill': 'none',
          },
        },
        {
          level: 'info' as const,
          service: 'pi',
          message: 'po.tool_result',
          signalType: 'log' as const,
          metadata: {
            'tool.name': 'discover',
            'tool.result.text_units': 420,
            'tool.result.body_units': 420,
            'tool.result.original_units': 420,
            'tool.result.spill': 'none',
          },
        },
        {
          level: 'info' as const,
          service: 'pi',
          message: 'po.child.tool_result',
          signalType: 'span' as const,
          metadata: {
            'tool.name': 'exec',
            'tool.result.text_units': 99_999,
            'tool.result.body_units': 99_999,
            'tool.result.original_units': 99_999,
            'tool.result.spill': 'saved',
          },
        },
      ]);
      const { totals } = await new LogMetricsService(storage).getMetrics();
      expect(totals.codeMode?.exec).toEqual({
        calls: 2,
        measuredResults: 2,
        textUnits: 33_410,
        maxTextUnits: 16_950,
        bodyUnits: 32_684,
        maxBodyUnits: 16_384,
        originalUnits: 280_000,
        spilledSavedCalls: 1,
        spilledUnavailableCalls: 1,
      });
      expect(totals.codeMode?.exec.maxBodyUnits).toBeLessThanOrEqual(16_384);
      expect((totals.codeMode?.exec.measuredResults ?? 0) / totals.codeMode!.exec.calls).toBeGreaterThanOrEqual(0.9);
      expect(totals.codeMode?.run_script).toEqual({
        calls: 1,
        measuredResults: 1,
        textUnits: 120,
        maxTextUnits: 120,
        bodyUnits: 90,
        maxBodyUnits: 90,
        originalUnits: 90,
        spilledSavedCalls: 0,
        spilledUnavailableCalls: 0,
      });
      expect(totals.codeMode?.discover).toEqual({
        calls: 1,
        measuredResults: 1,
        textUnits: 420,
        maxTextUnits: 420,
        bodyUnits: 420,
        maxBodyUnits: 420,
        originalUnits: 420,
        spilledSavedCalls: 0,
        spilledUnavailableCalls: 0,
      });
    } finally {
      await storage.disconnect();
    }
  });
  it('aggregates workflow token usage, agent issues, and tool percentiles with model/provider filters', async () => {
    const storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    await storage.insertBatch([
      {
        timestamp: new Date('2026-01-01T00:00:00Z'),
        level: 'info',
        message: 'model_proxy.llm_usage',
        service: '@agimon-ai/model-proxy-mcp',
        workflowRunKey: 'run-a',
        workflowRunId: 'run-id-a',
        workflowName: 'Development',
        jobName: 'dev',
        agentName: 'codex',
        metadata: {
          'model_proxy.provider': 'openai',
          'model_proxy.model': 'gpt-5.3-codex',
          'gen_ai.usage.input_tokens': 100,
          'gen_ai.usage.output_tokens': 25,
          'gen_ai.usage.reasoning.output_tokens': 5,
        },
      },
      {
        timestamp: new Date('2026-01-01T00:00:01Z'),
        level: 'info',
        message: 'model_proxy.tool_token_sample',
        service: '@agimon-ai/model-proxy-mcp',
        workflowRunKey: 'run-a',
        workflowName: 'Development',
        metadata: {
          'model_proxy.provider': 'openai',
          'model_proxy.model': 'gpt-5.3-codex',
          'model_proxy.tool.name': 'Read',
          'model_proxy.token_attribution': 'toolCallTurn',
          'gen_ai.usage.input_tokens': 20,
          'gen_ai.usage.output_tokens': 4,
        },
      },
      {
        timestamp: new Date('2026-01-01T00:00:02Z'),
        level: 'info',
        message: 'model_proxy.tool_token_sample',
        service: '@agimon-ai/model-proxy-mcp',
        workflowRunKey: 'run-a',
        workflowName: 'Development',
        metadata: {
          'model_proxy.provider': 'openai',
          'model_proxy.model': 'gpt-5.3-codex',
          'model_proxy.tool.name': 'Read',
          'model_proxy.token_attribution': 'toolOutputImpact',
          'gen_ai.usage.input_tokens': 60,
        },
      },
      {
        timestamp: new Date('2026-01-01T00:00:03Z'),
        level: 'info',
        message: 'model_proxy.tool_token_sample',
        service: '@agimon-ai/model-proxy-mcp',
        workflowRunKey: 'run-a',
        workflowName: 'Development',
        metadata: {
          'model_proxy.provider': 'openai',
          'model_proxy.model': 'gpt-5.3-codex',
          'model_proxy.tool.name': 'Read',
          'model_proxy.token_attribution': 'toolOutputImpact',
          'gen_ai.usage.input_tokens': 120,
        },
      },
      {
        timestamp: new Date('2026-01-01T00:00:04Z'),
        level: 'info',
        message: 'claude_code.tool_result',
        service: 'claude-code',
        workflowRunKey: 'run-a',
        workflowName: 'Development',
        metadata: { success: false, tool_name: 'Read' },
      },
      {
        timestamp: new Date('2026-01-01T00:00:05Z'),
        level: 'info',
        message: 'model_proxy.llm_usage',
        service: '@agimon-ai/model-proxy-mcp',
        workflowRunKey: 'run-b',
        workflowName: 'Development',
        metadata: {
          'model_proxy.provider': 'gemini',
          'model_proxy.model': 'gemini-2.5-flash',
          'gen_ai.usage.input_tokens': 200,
          'gen_ai.usage.output_tokens': 20,
        },
      },
    ]);

    const service = new LogMetricsService(storage);
    const all = await service.getMetrics({}, { groupBy: 'workflow-run', sort: 'total-tokens' });

    expect(all.totals.groupCount).toBe(2);
    expect(all.totals.totalTokens).toBe(345);
    expect(all.groups[0].key).toBe('run-b');
    expect(all.groups.find((row) => row.key === 'run-id-a')?.issueCount).toBe(1);
    expect(all.tools.rows[0]).toMatchObject({
      toolName: 'Read',
      invocationCount: 2,
      toolOutputImpact: { samples: 2, avgTotalTokens: 90, p50TotalTokens: 60, p90TotalTokens: 120 },
    });

    const filtered = await service.getMetrics({ model: 'gpt-5.3-codex', provider: 'openai' });
    expect(filtered.totals.groupCount).toBe(1);
    expect(filtered.totals.totalTokens).toBe(125);
    expect(filtered.tools.rows).toHaveLength(1);

    await storage.disconnect();
  });

  it('separates repeated run keys, uses terminal outcomes, and canonicalizes workflow names', async () => {
    const storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    await storage.insertBatch([
      {
        timestamp: new Date('2026-01-01T00:00:00Z'),
        level: 'info',
        message: 'workflow.run.started',
        service: 'workflow-mcp',
        workflowRunKey: 'axx2-338',
        workflowRunId: 'run-id-1',
        workflowName: 'Native Development',
        metadata: { 'workflow.name': 'Native Development' },
      },
      {
        timestamp: new Date('2026-01-01T00:00:01Z'),
        level: 'error',
        message: 'recoverable tool error',
        service: 'vibe-lint',
        workflowRunKey: 'axx2-338',
        workflowRunId: 'run-id-1',
        workflowName: 'Native-Development',
        metadata: {},
      },
      {
        timestamp: new Date('2026-01-01T00:00:02Z'),
        level: 'info',
        message: 'workflow.run.finished',
        service: 'workflow-mcp',
        workflowRunKey: 'axx2-338',
        workflowRunId: 'run-id-1',
        workflowName: 'Native Development',
        metadata: { 'workflow.outcome': 'success' },
      },
      {
        timestamp: new Date('2026-01-01T00:00:03Z'),
        level: 'info',
        message: 'workflow.run.started',
        service: 'workflow-mcp',
        workflowRunKey: 'axx2-338',
        workflowRunId: 'run-id-2',
        workflowName: 'Native Development',
        metadata: { 'workflow.name': 'Native Development' },
      },
      {
        timestamp: new Date('2026-01-01T00:00:04Z'),
        level: 'info',
        message: 'workflow.run.finished',
        service: 'workflow-mcp',
        workflowRunKey: 'axx2-338',
        workflowRunId: 'run-id-2',
        workflowName: 'Native Development',
        metadata: { 'workflow.outcome': 'failed' },
      },
    ]);

    const service = new LogMetricsService(storage);
    const runs = await service.getMetrics({}, { groupBy: 'workflow-run' });

    expect(runs.totals.groupCount).toBe(2);
    expect(runs.totals.failedGroups).toBe(1);
    expect(runs.groups.find((row) => row.key === 'run-id-1')).toMatchObject({
      workflowRunKey: 'axx2-338',
      workflowName: 'Native Development',
      issueCount: 1,
      failed: false,
    });
    expect(runs.groups.find((row) => row.key === 'run-id-2')?.failed).toBe(true);

    const workflows = await service.getMetrics({ workflowName: 'Native Development' }, { groupBy: 'workflow-name' });
    expect(workflows.groups).toHaveLength(1);
    expect(workflows.groups[0]).toMatchObject({
      key: 'Native Development',
      totalRecords: 5,
      failed: true,
      workflowRunId: null,
      workflowRunKey: null,
    });

    await storage.disconnect();
  });

  it('counts bare error spans including AbortError once while excluding classified browse-tool spans', async () => {
    const storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    await storage.insertBatch([
      {
        level: 'error',
        message: '[SPAN] browse-tool.execute',
        service: 'browse-tool-http',
        sessionId: 'issues-session',
        signalType: 'span',
        metadata: { 'browse_tool.error.category': 'infrastructure_failure', 'tool.name': 'browser_snapshot' },
      },
      {
        level: 'warn',
        message: 'browse-tool HTTP execute returned tool error',
        service: 'browse-tool-http',
        sessionId: 'issues-session',
        signalType: 'log',
        metadata: { 'browse_tool.error.category': 'infrastructure_failure', 'tool.name': 'browser_snapshot' },
      },
      {
        level: 'error',
        message: '[SPAN] agent.turn',
        service: 'po',
        sessionId: 'issues-session',
        signalType: 'span',
        errorType: 'AbortError',
        errorMessage: 'request aborted',
      },
      {
        level: 'error',
        message: '[SPAN] agent.request',
        service: 'po',
        sessionId: 'issues-session',
        signalType: 'span',
      },
      {
        level: 'info',
        message: '[SPAN] agent.healthy',
        service: 'po',
        sessionId: 'issues-session',
        signalType: 'span',
      },
      {
        level: 'info',
        message: 'po.tool_result',
        service: 'pi',
        sessionId: 'issues-session',
        signalType: 'log',
        metadata: { 'tool.result.error': true, 'tool.name': 'edit', 'failure.kind': 'validation' },
      },
    ]);

    try {
      const filters = { sessionId: 'issues-session' };
      const issues = await new LogQueryService(storage).analyzeAgentIssues(filters);
      const metrics = await new LogMetricsService(storage).getMetrics(filters, { groupBy: 'session' });

      expect(issues.totalIssues).toBe(4);
      expect(issues.byCategory).toEqual({ caller_error: 1, infrastructure_failure: 1, log_error: 2 });
      expect(issues.byErrorType).toEqual({ AbortError: 1 });
      expect(issues.matchingLogs).toBe(6);
      expect(issues.scanned).toBe(6);
      expect(metrics.totals.issueCount).toBe(issues.totalIssues);
      expect(metrics.groups[0].byCategory).toEqual(issues.byCategory);
      expect(metrics.timeline.reduce((total, bucket) => total + bucket.issueCount, 0)).toBe(issues.totalIssues);
    } finally {
      await storage.disconnect();
    }
  });

  it('counts and filters gen_ai.provider.name after model_proxy.provider and before legacy provider keys', async () => {
    const storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    await storage.insertBatch([
      {
        level: 'info',
        message: 'po.turn.finished',
        service: 'pi',
        metadata: { 'gen_ai.provider.name': 'anthropic', 'gen_ai.system': 'legacy', 'gen_ai.usage.total_tokens': 10 },
      },
      {
        level: 'info',
        message: 'po.turn.finished',
        service: 'pi',
        metadata: { gen_ai: { provider: { name: 'anthropic' } }, 'gen_ai.usage.total_tokens': 20 },
      },
      {
        level: 'info',
        message: 'model_proxy.llm_usage',
        service: 'model-proxy',
        metadata: {
          'model_proxy.provider': 'openai',
          'gen_ai.provider.name': 'anthropic',
          'gen_ai.usage.total_tokens': 30,
        },
      },
    ]);

    try {
      const service = new LogMetricsService(storage);
      const all = await service.getMetrics({}, { groupBy: 'provider' });
      expect(all.totals.providers).toEqual({ anthropic: 2, openai: 1 });
      expect(all.groups.find((group) => group.key === 'anthropic')).toMatchObject({
        provider: 'anthropic',
        totalRecords: 2,
        totalTokens: 30,
      });

      const filtered = await service.getMetrics({ provider: 'anthropic' }, { groupBy: 'provider' });
      expect(filtered.totals.providers).toEqual({ anthropic: 2 });
      expect(filtered.totals.totalRecords).toBe(2);
      expect(filtered.totals.totalTokens).toBe(30);
      expect(filtered.groups).toHaveLength(1);
    } finally {
      await storage.disconnect();
    }
  });

  it('extracts the requested model and provider from provider-selection telemetry', async () => {
    const storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    await storage.insertLog({
      timestamp: new Date('2026-01-01T00:00:00Z'),
      level: 'info',
      message: 'Selected LLM provider',
      service: 'vibe-lint',
      workflowRunId: 'run-id',
      metadata: {
        tool: 'codex',
        requestedModel: 'gpt-5.6-luna',
        status: 'selected',
      },
    });

    const metrics = await new LogMetricsService(storage).getMetrics({}, { groupBy: 'provider' });

    expect(metrics.groups[0]).toMatchObject({
      key: 'codex',
      model: null,
      provider: 'codex',
    });
    expect(metrics.totals.models).toEqual({ 'gpt-5.6-luna': 1 });
    expect(metrics.totals.providers).toEqual({ codex: 1 });

    await storage.disconnect();
  });

  it('reads Codex transcript usage samples and reports group-level token coverage', async () => {
    const storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    await storage.insertBatch([
      {
        timestamp: new Date('2026-01-01T00:00:00Z'),
        level: 'info',
        message: 'codex.llm_usage',
        service: 'codex',
        workflowRunId: 'run-with-usage',
        metadata: {
          provider: 'codex',
          model: 'gpt-5.6-luna',
          'gen_ai.usage.input_tokens': 100,
          'gen_ai.usage.output_tokens': 20,
        },
      },
      {
        timestamp: new Date('2026-01-01T00:00:01Z'),
        level: 'info',
        message: 'codex.tool_token_sample',
        service: 'codex',
        workflowRunId: 'run-with-usage',
        metadata: {
          'codex.tool.name': 'exec',
          'codex.token_attribution': 'toolCallTurn',
          'gen_ai.usage.input_tokens': 40,
          'gen_ai.usage.output_tokens': 5,
        },
      },
      {
        timestamp: new Date('2026-01-01T00:00:02Z'),
        level: 'info',
        message: 'workflow.run.started',
        service: 'workflow-mcp',
        workflowRunId: 'run-without-usage',
        metadata: {},
      },
    ]);

    const metrics = await new LogMetricsService(storage).getMetrics({}, { groupBy: 'workflow-run' });

    expect(metrics.totals.tokenCoveragePercent).toBe(50);
    expect(metrics.groups.find((group) => group.key === 'run-with-usage')?.tokenCoveragePercent).toBe(100);
    expect(metrics.groups.find((group) => group.key === 'run-without-usage')?.tokenCoveragePercent).toBe(0);
    expect(metrics.tools.rows[0]).toMatchObject({
      toolName: 'exec',
      invocationCount: 1,
      toolCallTurn: { samples: 1, avgTotalTokens: 45 },
    });

    await storage.disconnect();
  });

  // The Pi extension writes the flat `cache_read_tokens` spelling rather than
  // Codex's dotted `cache_read.input_tokens`. Reading only one of them reported
  // zero cached and zero reasoning tokens for every Pi session ever recorded.
  it('normalizes split Pi input and inclusive OpenAI input without counting writes or diagnostics as hits', async () => {
    const storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    await storage.insertBatch([
      {
        timestamp: new Date('2026-01-01T00:00:00Z'),
        level: 'info',
        message: 'po.turn.finished',
        service: 'pi',
        agentName: 'pi',
        metadata: {
          'gen_ai.request.model': 'gpt-5.6-sol',
          'gen_ai.usage.input_tokens': 5677,
          'gen_ai.usage.output_tokens': 260,
          'gen_ai.usage.cache_read_tokens': 14848,
          'gen_ai.usage.cache_write_tokens': 0,
          'gen_ai.usage.total_tokens': 20785,
          'gen_ai.usage.reasoning_tokens': 74,
        },
      },
      {
        timestamp: new Date('2026-01-01T00:00:00Z'),
        level: 'info',
        message: 'model_proxy.llm_usage',
        service: 'model-proxy',
        metadata: { usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 80 } } },
      },
      ...[
        ['po.turn.finished', 0, 20, 'stop'],
        ['po.turn.finished', undefined, 20, 'stop'],
        ['po.turn.finished', 50, 0, 'aborted'],
        ['cache_usage', 50, 0, 'stop'],
      ].map(([message, read, write, reason]) => ({
        timestamp: new Date('2026-01-01T00:00:00Z'),
        level: 'info' as const,
        message: String(message),
        service: 'pi',
        agentName: 'pi',
        metadata: {
          'gen_ai.response.finish_reasons': reason,
          'gen_ai.usage.input_tokens': 10,
          ...(read === undefined ? {} : { 'gen_ai.usage.cache_read_tokens': read }),
          'gen_ai.usage.cache_write_tokens': write,
        },
      })),
      {
        timestamp: new Date('2026-01-01T00:00:01Z'),
        level: 'debug',
        message: 'po.tool_token_sample',
        service: 'pi',
        agentName: 'pi',
        metadata: {
          'gen_ai.request.model': 'gpt-5.6-sol',
          'tool.name': 'read',
          token_attribution: 'toolCallTurn',
          'gen_ai.usage.input_tokens': 5677,
          'gen_ai.usage.output_tokens': 260,
          'gen_ai.usage.total_tokens': 20785,
        },
      },
    ]);

    const metrics = await new LogMetricsService(storage).getMetrics({}, { groupBy: 'agent' });

    const requestCache = { measuredRequests: 3, hitRequests: 2, cachedInputTokens: 14928, totalPromptTokens: 20655 };
    expect(metrics.totals).toMatchObject({
      inputTokens: 5817,
      totalPromptTokens: 20805,
      cachedInputTokens: 15028,
      requestCache,
    });
    expect(metrics.timeline[0]?.requestCache).toEqual(requestCache);
    expect(metrics.groups.find(({ key }) => key === 'pi')?.requestCache).toEqual({
      measuredRequests: 2,
      hitRequests: 1,
      cachedInputTokens: 14848,
      totalPromptTokens: 20555,
    });
    expect(metrics.totals.reasoningOutputTokens).toBe(74);
    expect(metrics.tools.rows[0]).toMatchObject({
      toolName: 'read',
      invocationCount: 1,
      toolCallTurn: { samples: 1, avgTotalTokens: 20785 },
    });

    await storage.disconnect();
  });
});

describe('LogMetricsService session and period reporting', () => {
  const usage = (input: number, output: number) => ({
    'gen_ai.usage.input_tokens': input,
    'gen_ai.usage.output_tokens': output,
  });

  async function seedSessions() {
    const storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    await storage.insertBatch([
      {
        timestamp: new Date(),
        level: 'info',
        message: 'po.turn.finished',
        service: 'pi',
        sessionId: 'session-a',
        agentName: 'pi',
        metadata: usage(100, 10),
      },
      {
        timestamp: new Date(),
        level: 'info',
        message: 'po.turn.finished',
        service: 'pi',
        sessionId: 'session-a',
        agentName: 'pi',
        metadata: usage(50, 5),
      },
      {
        timestamp: new Date(),
        level: 'info',
        message: 'po.turn.finished',
        service: 'claude-code',
        sessionId: 'session-b',
        agentName: 'claude-code',
        metadata: usage(7, 3),
      },
    ]);
    return storage;
  }

  it('groups tokens per agent session and keeps the owning agent', async () => {
    const storage = await seedSessions();

    const metrics = await new LogMetricsService(storage).getMetrics({}, { groupBy: 'session', sort: 'total-tokens' });

    expect(metrics.groups).toHaveLength(2);
    expect(metrics.groups[0]).toMatchObject({
      key: 'session-a',
      sessionId: 'session-a',
      agentName: 'pi',
      inputTokens: 150,
      outputTokens: 15,
      totalTokens: 165,
      usageEventCount: 2,
    });
    // A session spans no single workflow, so that context is cleared rather than guessed.
    expect(metrics.groups[0]?.workflowRunId).toBeNull();
    expect(metrics.groups[1]).toMatchObject({ key: 'session-b', totalTokens: 10 });

    await storage.disconnect();
  });

  it('scopes by a single session id', async () => {
    const storage = await seedSessions();

    const metrics = await new LogMetricsService(storage).getMetrics({ sessionId: 'session-b' }, { groupBy: 'session' });

    expect(metrics.groups).toHaveLength(1);
    expect(metrics.groups[0]?.key).toBe('session-b');
    expect(metrics.filters.sessionId).toBe('session-b');

    await storage.disconnect();
  });

  it('does not file bare sessions under workflow-run', async () => {
    const storage = await seedSessions();

    const metrics = await new LogMetricsService(storage).getMetrics({}, { groupBy: 'workflow-run' });

    expect(metrics.groups).toHaveLength(1);
    expect(metrics.groups[0]?.key).toBe('unknown');
    expect(metrics.groups.map((group) => group.key)).not.toContain('session-a');

    await storage.disconnect();
  });

  it('applies a rolling period window and buckets the timeline in local time', async () => {
    const storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    const now = new Date();
    const longAgo = new Date(now.getTime() - 45 * 24 * 60 * 60 * 1000);
    await storage.insertBatch([
      {
        timestamp: longAgo,
        level: 'info',
        message: 'po.turn.finished',
        service: 'pi',
        sessionId: 'stale',
        agentName: 'pi',
        metadata: usage(999, 999),
      },
      {
        timestamp: now,
        level: 'info',
        message: 'po.turn.finished',
        service: 'pi',
        sessionId: 'fresh',
        agentName: 'pi',
        metadata: usage(20, 2),
      },
    ]);

    const service = new LogMetricsService(storage);
    const month = await service.getMetrics({}, { groupBy: 'session', period: 'month' });

    expect(month.period).toBe('month');
    expect(month.bucket).toBe('day');
    expect(month.filters.startTime).toBeDefined();
    expect(month.totals.totalTokens).toBe(22);
    expect(month.groups.map((group) => group.key)).toEqual(['fresh']);

    const expectedLabel = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
      now.getDate(),
    ).padStart(2, '0')}`;
    expect(month.timeline.at(-1)).toMatchObject({ label: expectedLabel, totalTokens: 22, totalRecords: 1 });

    const all = await service.getMetrics({}, { groupBy: 'session', period: 'all' });
    expect(all.totals.totalTokens).toBe(2020);

    await storage.disconnect();
  });
});

describe('metricDeltas', () => {
  function fold(message: string, metadata: Record<string, unknown>, signalType = 'log') {
    return metricDeltas({
      message,
      metadata,
      signalType,
      service: 'pi',
      level: 'info',
      sessionId: 's',
      workflowRunKey: 'run',
      workflowName: 'Workflow',
      workflowId: 'w',
      jobId: 'j',
      phase: 'phase',
    } as Parameters<typeof metricDeltas>[0]);
  }
  it('keeps missing sample fields distinct from zero and excludes samples from captured usage', () => {
    const message = 'codex.tool_token_sample';
    const [metric, sample] = fold(message, {
      'codex.tool.name': 'read',
      'codex.token_attribution': 'toolOutputImpact',
      input_tokens: 0,
      'wake.usage.output_tokens': 23,
      model: 'm',
      provider: 'p',
      private: 'secret',
    });
    expect(metric?.counters).toMatchObject({ records: 1, total_tokens: 0, usage_event_count: 0 });
    expect(sample).toEqual({
      table: 'log_tool_samples_15m',
      keys: {
        session_id: 's',
        service: 'pi',
        tool_name: 'read',
        dims_key: expect.any(String),
        has_input: 1,
        input_tokens: 0,
        has_output: 0,
        output_tokens: 0,
        has_total: 0,
        total_tokens: 0,
      },
      counters: { samples: 1 },
    });
    expect(JSON.parse(String(sample?.keys.dims_key))).toEqual({
      workflowRunKey: 'run',
      workflowName: 'Workflow',
      workflowId: 'w',
      jobId: 'j',
      phase: 'phase',
      model: 'm',
      provider: 'p',
      attribution: 'toolOutputImpact',
    });
    expect(fold(message, { usage: { output_tokens: 5 } })[1]?.keys).toMatchObject({
      has_input: 0,
      has_output: 1,
      has_total: 0,
      total_tokens: 5,
    });
    expect(fold(message, { total_tokens: 0 })[1]?.keys).toMatchObject({ has_total: 1, total_tokens: 0 });
    expect(fold(message, {})).toHaveLength(1);
  });
  it('preserves explicit cache denominators, workflow identity markers and separate terminal flags', () => {
    expect(
      fold('po.turn.finished', {
        input_tokens: 8,
        output_tokens: 3,
        'gen_ai.usage.cache_read_tokens': 4,
        'gen_ai.usage.cache_write_tokens': 2,
      })[0]?.counters,
    ).toMatchObject({
      input_tokens: 8,
      total_tokens: 11,
      total_prompt_tokens: 14,
      cache_write_tokens: 2,
      usage_event_count: 1,
      measured_requests: 1,
      hit_requests: 1,
      measured_prompt_tokens: 14,
      measured_cached_tokens: 4,
    });
    const [run] = fold('workflow.run.finished', { 'workflow.outcome': 'failed' });
    expect(JSON.parse(String(run?.keys.dims_key))).toMatchObject({ canonical: true });
    expect(run?.counters.failure_flags).toBe(1);
    expect(fold('workflow.job.finished', { 'workflow.job.outcome': 'failed' })[0]?.counters.failure_flags).toBe(2);
  });
  it('classifies code mode results and ignores duplicate spans', () => {
    const metadata = {
      'tool.name': 'exec',
      'tool.result.text_units': 0,
      'tool.result.body_units': 8,
      'tool.result.spill': 'saved',
      success: false,
      'failure.origin': 'script',
    };
    const [metric] = fold('po.child.tool_result', metadata);
    expect(JSON.parse(String(metric?.keys.dims_key))).toMatchObject({ issue: 'caller_error', codeMode: 'exec' });
    expect(metric?.counters).toMatchObject({
      issues: 1,
      calls: 1,
      measured_results: 1,
      text_units: 0,
      max_body_units: 8,
      spilled_saved_calls: 1,
    });
    expect(fold('po.child.tool_result', metadata, 'span')[0]?.counters).toMatchObject({
      issues: 0,
      calls: 0,
      measured_results: 0,
    });
  });
});

describe('compact metrics', () => {
  it('streams dimensionless rows without JSON extraction or an agent identity pass', async () => {
    const rollups = { read: false };
    const storage = new LogStorageService({ ...storageHost, rollups });
    await storage.initializeDatabase(':memory:', true);
    try {
      const base = { level: 'info' as const, service: 'pi', message: 'event', timestamp: new Date(1800000) };
      await storage.insertBatch([
        base,
        { ...base, timestamp: new Date(1800001) },
        { ...base, sessionId: '' },
        { ...base, sessionId: 's', metadata: { input_tokens: 7 } },
      ]);
      const metrics = new LogMetricsService(storage);
      const report = async () => ({
        ...(await metrics.getMetrics({}, { groupBy: 'agent' })),
        generatedAt: undefined,
      });
      const raw = await report();
      rollups.read = true;
      const prepare = vi.spyOn(storage.getSqliteClient(), 'prepare');
      expect(await report()).toEqual(raw);
      const queries = prepare.mock.calls.map(([sql]) => sql).filter((sql) => sql.includes('FROM log_metrics_15m'));
      expect(queries).toHaveLength(1);
      expect(queries[0]).not.toMatch(/json_extract|SELECT \*/i);
      prepare.mockRestore();
    } finally {
      await storage.disconnect();
    }
  });

  it('compacts across sessions but uses indexed raw rows for exact session reports', async () => {
    const rollups = { read: false };
    const storage = new LogStorageService({ ...storageHost, rollups });
    await storage.initializeDatabase(':memory:', true);
    try {
      const base = { level: 'info' as const, service: 'pi', message: 'event', timestamp: new Date(1800001) };
      await storage.insertBatch([
        { ...base, timestamp: new Date(1800000) },
        { ...base, sessionId: 'later', timestamp: new Date(1800002) },
        { ...base, sessionId: 'first' },
        { ...base, sessionId: 'tie' },
        { ...base, sessionId: '' },
      ]);
      const db = storage.getSqliteClient();
      const metrics = new LogMetricsService(storage);
      const filters = { startTime: new Date(1800000), endTime: new Date(2699999) };
      const reports = async () => [
        { ...(await metrics.getMetrics(filters, { groupBy: 'session' })), generatedAt: undefined },
        { ...(await metrics.getMetrics({ ...filters, sessionId: 'later' })), generatedAt: undefined },
      ];
      const expected = await reports();
      expect(expected[0]?.totals.groupCount).toBe(5);
      expect(expected[1]?.totals.totalRecords).toBe(1);
      rollups.read = true;
      const prepare = vi.spyOn(db, 'prepare');
      expect(await reports()).toEqual(expected);
      const queries = prepare.mock.calls.map(([sql]) => sql);
      expect(queries.join(' ')).not.toMatch(/FROM log_(metrics|tool_samples)_15m/);
      expect(queries[0]).toContain('FROM logs INDEXED BY logs_timestamp_idx');
      prepare.mockRestore();
      for (const sql of queries.slice(1)) {
        const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all('later', 1800000, 2699999);
        expect(plan).toContainEqual(
          expect.objectContaining({ detail: expect.stringContaining('logs_session_time_idx') }),
        );
      }
      expect(db.prepare('SELECT session_id, records FROM log_metrics_15m ORDER BY records').all()).toEqual([
        { session_id: '', records: 1 },
        { session_id: '', records: 1 },
        { session_id: 'first', records: 3 },
      ]);
    } finally {
      await storage.disconnect();
    }
  });

  it('matches raw identity tie order, counters and weighted distributions across clean and dirty buckets', async () => {
    const rollups = { read: false };
    const storage = new LogStorageService({ ...storageHost, rollups });
    await storage.initializeDatabase(':memory:', true);
    try {
      const width = 900000,
        start = Date.parse('2026-11-01T05:45:00Z');
      const base = {
        level: 'info' as const,
        service: 'pi',
        sessionId: 's',
        workflowRunKey: 'key',
        jobName: 'job',
        timestamp: new Date(start + 1),
      };
      const later = { ...base, timestamp: new Date(start + width), workflowRunId: 'id' };
      await storage.insertBatch([
        ...['Z', 'A'].map((agentName) => ({
          ...base,
          message: 'po.turn.finished',
          agentName,
          metadata: { input_tokens: 8, 'gen_ai.usage.cache_read_tokens': 4 },
        })),
        ...[1, 1, 1, 1, 1, 1, 3, 4, 7, 20].map((total_tokens, index) => ({
          ...base,
          timestamp: index < 8 ? base.timestamp : later.timestamp,
          message: 'codex.tool_token_sample',
          metadata: { total_tokens, 'tool.name': 'exec', model: 'm' },
        })),
        ...[2, 4].map((size) => ({
          ...base,
          message: 'po.tool_result',
          metadata: { success: false, 'tool.name': 'exec', 'tool.result.text_units': size },
        })),
        ...['Z', 'A', 'Z'].map((workflowName) => ({
          ...later,
          workflowName,
          message: 'workflow.run.finished',
          metadata: { 'workflow.outcome': 'failed' },
        })),
      ]);
      const db = storage.getSqliteClient(),
        metrics = new LogMetricsService(storage);
      const filters = {
        startTime: new Date(start),
        endTime: new Date(start + 2 * width - 1),
        workflowName: 'Z',
        jobName: 'job',
      };
      const reports = async () =>
        Promise.all(
          (['workflow-run', 'workflow-name', 'agent', 'model', 'provider', 'job', 'step'] as const).map(
            async (groupBy) => {
              const report = await metrics.getMetrics(filters, { groupBy, bucket: 'hour' });
              return { ...report, generatedAt: undefined };
            },
          ),
        );
      const expected = await reports();
      const sessions = async () => ({
        ...(await metrics.getMetrics(filters, { groupBy: 'session', bucket: 'hour' })),
        generatedAt: undefined,
      });
      const expectedSessions = await sessions();
      expect(expectedSessions.groups[0]?.agentName).toBe('Z');
      expect(expected[0]?.tools.rows[0]?.toolCallTurn).toMatchObject({
        samples: 10,
        p50TotalTokens: 1,
        p90TotalTokens: 7,
      });
      rollups.read = true;
      const prepare = vi.spyOn(db, 'prepare');
      expect(await reports()).toEqual(expected);
      const sql = prepare.mock.calls.map(([query]) => query).join(' ');
      expect(sql).toContain('FROM log_tool_samples_15m');
      expect(sql).not.toMatch(/FROM logs\b|report_samples/i);
      expect(await sessions()).toEqual(expectedSessions);
      prepare.mockClear();
      db.prepare('UPDATE log_rollup_coverage SET dirty=1 WHERE bucket_start=?').run(start + width);
      expect(await reports()).toEqual(expected);
      expect(prepare.mock.calls.some(([query]) => query.includes('FROM logs INDEXED'))).toBe(true);
      prepare.mockRestore();
      expect(await sessions()).toEqual(expectedSessions);
      let checks = 0;
      queryFunctions(db, () => {
        if (++checks === 5) throw new Error('cancel metrics');
      });
      await expect(metrics.getMetrics(filters)).rejects.toThrow('cancel metrics');
      db.exec('BEGIN;ROLLBACK');
    } finally {
      await storage.disconnect();
    }
  });
});
