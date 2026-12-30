import type { NodeTelemetryHandle, NodeTelemetryLogOptions } from '@agimon-ai/po-logsink/telemetry/node';
import { describe, expect, test, vi } from 'vitest';

import { createBridgeLogger } from '../debug.js';
import { nodeHost } from './node-host.js';

function fakeTelemetry(backend: NodeTelemetryHandle['backend'] = 'logsink') {
  const records: Array<{ level: string; message: string; options?: NodeTelemetryLogOptions }> = [];
  const flushedCounts: number[] = [];
  const shutdown = vi.fn(async () => undefined);
  const handle = {
    backend,
    logger: {
      debug(message: string, options?: NodeTelemetryLogOptions) {
        records.push({ level: 'debug', message, options });
      },
      info(message: string, options?: NodeTelemetryLogOptions) {
        records.push({ level: 'info', message, options });
      },
      warn(message: string, options?: NodeTelemetryLogOptions) {
        records.push({ level: 'warn', message, options });
      },
      error(message: string, options?: NodeTelemetryLogOptions) {
        records.push({ level: 'error', message, options });
      },
    },
    flush: vi.fn(async () => {
      flushedCounts.push(records.length);
    }),
    shutdown,
  } as unknown as NodeTelemetryHandle;
  return { handle, records, flushedCounts, shutdown };
}

describe('bridge LogSink logging', () => {
  test('routes redacted diagnostics and SDK stderr through one global transport before flushing', async () => {
    const sink = fakeTelemetry();
    const factory = vi.fn(async () => sink.handle);
    const logger = createBridgeLogger({ CLAUDE_BRIDGE_DEBUG: '1' }, factory, {
      cwd: nodeHost.cwd,
      emitWarning: nodeHost.emitWarning,
    });
    logger.debug('secret prompt', { content: 'private content' });
    logger.diagDump('handoff', {
      prompt: 'secret prompt',
      sessionId: 'private session',
      contextLength: 2,
      isReentrant: true,
      nonFinite: Infinity,
      nested: { password: 'secret' },
    });
    const sdk = logger.makeCliDebugOptions('provider');
    expect(sdk).not.toHaveProperty('debugFile');
    expect(sdk.debug).toBe(false);
    sdk.stderr?.('private SDK stderr\n');
    await logger.flush();

    expect(factory).toHaveBeenCalledTimes(1);
    expect(factory).toHaveBeenCalledWith(
      expect.objectContaining({
        serviceName: 'po-claude-bridge',
        enableTraces: false,
        discoverEndpoint: true,
        env: expect.objectContaining({ LOG_SINK_INSTANCE: 'global' }),
      }),
    );
    expect(sink.records).toHaveLength(3);
    expect(sink.records[1]).toMatchObject({
      message: 'claude_bridge.handoff',
      options: { attributes: { contextLength: 2, isReentrant: true } },
    });
    expect(JSON.stringify(sink.records)).not.toMatch(/secret|private|Infinity/);
    expect(sink.flushedCounts).toEqual([3]);
    await logger.shutdown();
    expect(sink.shutdown).toHaveBeenCalledTimes(1);
    logger.diagDump('after_shutdown', {});
    await logger.flush();
    expect(sink.records).toHaveLength(3);
  });

  test('verbose content requires the privacy opt-in and handles circular values', async () => {
    const sink = fakeTelemetry();
    const logger = createBridgeLogger({ CLAUDE_BRIDGE_DEBUG: '1', AGENT_OTEL_REDACT: '0' }, async () => sink.handle, {
      cwd: nodeHost.cwd,
      emitWarning: nodeHost.emitWarning,
    });
    const circular: Record<string, unknown> = { prompt: 'explicit detail' };
    circular.self = circular;
    logger.debug('verbose message', circular);
    logger.diagDump('handoff', circular);
    const sdk = logger.makeCliDebugOptions('provider');
    expect(sdk.debug).toBe(true);
    sdk.stderr?.('SDK line one\nSDK line two\n');
    await logger.flush();
    expect(sink.records).toHaveLength(4);
    expect(sink.records[0].message).toContain('verbose message');
    expect(sink.records[0].message).toContain('explicit detail');
    expect(sink.records[1].options?.attributes?.['bridge.details']).toContain('explicit detail');
    expect(sink.records[2].message).toContain('[cli-stderr provider] SDK line one');
    await logger.shutdown();
  });

  test('drops debug and diagDump at default info level while emitting warn', async () => {
    const sink = fakeTelemetry();
    const logger = createBridgeLogger({}, async () => sink.handle, {
      cwd: nodeHost.cwd,
      emitWarning: nodeHost.emitWarning,
    });
    logger.debug('not enabled');
    expect(logger.makeCliDebugOptions('provider')).toEqual({});
    logger.diagDump('empty_prompt', { contextLength: 0 });
    logger.warn('operational warning');
    await logger.flush();
    expect(sink.records).toHaveLength(1);
    expect(sink.records[0].level).toBe('warn');
    expect(sink.records[0].message).toBe('operational warning');
    await logger.shutdown();
  });

  test('cache diagnostics retain only validated fingerprints, query ids and fixed sync paths', async () => {
    const sink = fakeTelemetry();
    const logger = createBridgeLogger({ PO_LOG_LEVEL: 'debug' }, async () => sink.handle, {
      cwd: nodeHost.cwd,
      emitWarning: nodeHost.emitWarning,
    });
    const queryId = '12345678-abcd-1234-abcd-123456789012';
    logger.diagDump('cache_query', {
      queryId,
      hostPromptHash: 'a'.repeat(64),
      toolsHash: 'b'.repeat(64),
      syncPath: 'reuse',
      requestedTtlSeconds: 3600,
      hostPromptChanged: true,
      prompt: 'secret prompt',
      cwd: '/private/path',
      model: 'secret model',
    });
    logger.diagDump('cache_query', {
      queryId: 'secret id',
      hostPromptHash: 'secret prompt',
      toolsHash: 'secret schema',
      syncPath: 'secret reason',
    });
    logger.diagDump('cache_usage', {
      queryId,
      'gen_ai.usage.input_tokens': 2,
      'gen_ai.usage.cache_read_tokens': 1000,
      'gen_ai.usage.cache_write_tokens': 20,
    });
    logger.diagDump('handoff', { hostPromptHash: 'a'.repeat(64), queryId });
    await logger.flush();
    expect(sink.records[0].options?.attributes).toEqual({
      queryId,
      hostPromptHash: 'a'.repeat(64),
      toolsHash: 'b'.repeat(64),
      syncPath: 'reuse',
      requestedTtlSeconds: 3600,
      hostPromptChanged: true,
    });
    expect(sink.records[1].options?.attributes).toEqual({});
    expect(sink.records[2].options?.attributes).toEqual({
      queryId,
      'gen_ai.usage.input_tokens': 2,
      'gen_ai.usage.cache_read_tokens': 1000,
      'gen_ai.usage.cache_write_tokens': 20,
    });
    expect(sink.records[3].options?.attributes).toEqual({});
    expect(JSON.stringify(sink.records)).not.toMatch(/secret|private/);
    await logger.shutdown();
  });

  test('query_release diagnostics retain only known source enums', async () => {
    const sink = fakeTelemetry();
    const logger = createBridgeLogger({ PO_LOG_LEVEL: 'debug' }, async () => sink.handle, {
      cwd: nodeHost.cwd,
      emitWarning: nodeHost.emitWarning,
    });
    logger.diagDump('query_release', {
      source: 'context',
      reason: 'secret error message',
      queryModel: 'claude-sonnet',
      hasStream: false,
    });
    logger.diagDump('query_release', {
      source: 'secret source',
    });
    logger.diagDump('handoff', {
      source: 'context',
    });
    await logger.flush();
    expect(sink.records[0].options?.attributes).toEqual({
      source: 'context',
      hasStream: false,
    });
    expect(sink.records[1].options?.attributes).toEqual({});
    expect(sink.records[2].options?.attributes).toEqual({});
    expect(JSON.stringify(sink.records)).not.toMatch(/secret|claude-sonnet/);
    await logger.shutdown();
  });

  test.each([{ AGENT_TELEMETRY_DISABLED: '1' }, { OTEL_SDK_DISABLED: 'true' }])(
    'honors telemetry disable controls: %j',
    async (environment) => {
      const sink = fakeTelemetry();
      const factory = vi.fn(async () => sink.handle);
      const logger = createBridgeLogger({ ...environment, CLAUDE_BRIDGE_DEBUG: '1' }, factory, {
        cwd: nodeHost.cwd,
        emitWarning: nodeHost.emitWarning,
      });
      logger.debug('disabled');
      logger.diagDump('handoff', {});
      await logger.flush();
      await logger.shutdown();
      expect(factory).not.toHaveBeenCalled();
      expect(sink.records).toEqual([]);
    },
  );

  test('standalone Pi skips file fallback and can discover a collector later', async () => {
    const file = fakeTelemetry('file');
    const sink = fakeTelemetry();
    let attempts = 0;
    const logger = createBridgeLogger(
      { PO_LOG_LEVEL: 'debug' },
      async () => (attempts++ === 0 ? file.handle : sink.handle),
      {
        cwd: nodeHost.cwd,
        emitWarning: nodeHost.emitWarning,
      },
    );
    logger.diagDump('no_collector', {});
    await logger.flush();
    expect(file.records).toEqual([]);
    expect(file.shutdown).toHaveBeenCalledTimes(1);
    logger.diagDump('collector_available', {});
    await logger.flush();
    expect(sink.records[0].message).toBe('claude_bridge.collector_available');
    await logger.shutdown();
  });

  test('transport failures warn without failing bridge operations', async () => {
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    try {
      const logger = createBridgeLogger(
        { PO_LOG_LEVEL: 'debug' },
        async () => {
          throw new Error('collector unavailable');
        },
        { cwd: nodeHost.cwd, emitWarning: nodeHost.emitWarning },
      );
      expect(() => logger.diagDump('handoff', {})).not.toThrow();
      await logger.flush();
      await logger.shutdown();
      expect(warning).toHaveBeenCalledWith('Claude bridge telemetry failed: collector unavailable');
    } finally {
      warning.mockRestore();
    }
  });
});
