import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Attributes } from '@opentelemetry/api';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createPiTelemetryExtension } from '../../src/extensions/piTelemetry.js';
import type {
  NodeTelemetryHandle,
  NodeTelemetryLogger,
  NodeTelemetryLogOptions,
  NodeTelemetryOptions,
} from '../../src/telemetry/node.js';

type Handler = (event: Record<string, unknown>, context: ExtensionContext) => Promise<void>;

function createHarness() {
  const handlers = new Map<string, Handler>();
  const pi = {
    on: vi.fn((event: string, handler: Handler) => handlers.set(event, handler)),
  } as unknown as ExtensionAPI;
  return { handlers, pi };
}

function createContext(): ExtensionContext {
  return {
    cwd: '/workspace',
    mode: 'json',
    thinkingLevel: 'medium',
    model: { provider: 'openai-codex', id: 'gpt-5.6' },
    sessionManager: {
      getSessionId: () => 'pi-session',
      getSessionFile: () => '/workspace/session.jsonl',
    },
  } as unknown as ExtensionContext;
}

function createTelemetryDouble(backend: NodeTelemetryHandle['backend'] = 'logsink') {
  const records: Array<{ level: string; message: string; attributes?: Attributes }> = [];
  const record = (level: string) => (message: string, options?: NodeTelemetryLogOptions) => {
    records.push({ level, message, attributes: options?.attributes });
  };
  const logger: NodeTelemetryLogger = {
    trace: record('trace'),
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    fatal: record('fatal'),
    getTraceContext: () => ({}),
    flush: vi.fn(async () => undefined),
    shutdown: vi.fn(async () => undefined),
  };
  const telemetry = {
    backend,
    enabled: true,
    logger,
    flush: vi.fn(async () => undefined),
    shutdown: vi.fn(async () => undefined),
  } as unknown as NodeTelemetryHandle;
  const factory = vi.fn(async (_options: NodeTelemetryOptions) => telemetry);
  return { factory, logger, records, telemetry };
}

async function emit(handlers: Map<string, Handler>, name: string, event: Record<string, unknown>) {
  const handler = handlers.get(name);
  if (!handler) throw new Error(`Missing handler: ${name}`);
  await handler({ type: name, ...event }, createContext());
}

describe('Pi telemetry extension', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('only exports safe Bash expected exit counts on success and error', async () => {
    const { handlers, pi } = createHarness();
    const { factory, records } = createTelemetryDouble();
    createPiTelemetryExtension({ telemetryFactory: factory })(pi);
    await emit(handlers, 'session_start', { reason: 'startup' });
    for (const [toolName, count, isError] of [
      ['bash', 0, false],
      ['bash', 2, true],
      ['bash', 'SECRET_SENTINEL', true],
      ['bash', -1, false],
      ['bash', 1.5, false],
      ['read', 1, false],
    ] as const) {
      await emit(handlers, 'tool_execution_end', {
        toolName,
        isError,
        result: { details: { expected_exit_count: count } },
      });
    }
    await emit(handlers, 'session_shutdown', { reason: 'quit' });
    expect(
      records.filter((row) => row.message === 'pi.tool_result').map((row) => row.attributes?.expected_exit_count),
    ).toEqual([0, 2, undefined, undefined, undefined, undefined]);
  });

  it('records lifecycle, tool failures, and token usage without sensitive payloads by default', async () => {
    const { handlers, pi } = createHarness();
    const { factory, records, telemetry } = createTelemetryDouble();
    createPiTelemetryExtension({ env: { AGENT_SESSION_ID: 'agent-session' }, telemetryFactory: factory })(pi);

    await emit(handlers, 'session_start', { reason: 'startup' });
    await emit(handlers, 'tool_execution_start', {
      toolCallId: 'tool-1',
      toolName: 'bash',
      args: { command: 'secret command' },
    });
    await emit(handlers, 'tool_execution_end', {
      toolCallId: 'tool-1',
      toolName: 'bash',
      result: {
        content: 'secret output',
        details: { failure: { kind: 'timeout', reason: 'TimeoutError', message: 'SECRET_SENTINEL' }, exit_code: 124 },
      },
      isError: true,
    });
    await emit(handlers, 'turn_end', {
      turnIndex: 2,
      toolResults: [],
      message: {
        role: 'assistant',
        provider: 'openai-codex',
        model: 'gpt-5.6',
        responseModel: 'gpt-5.6-20260701',
        stopReason: 'stop',
        usage: {
          input: 100,
          output: 25,
          cacheRead: 10,
          cacheWrite: 5,
          reasoning: 4,
          totalTokens: 140,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.02 },
        },
      },
    });
    await emit(handlers, 'session_shutdown', { reason: 'quit' });

    expect(JSON.stringify(records)).not.toContain('SECRET_SENTINEL');
    expect(factory).toHaveBeenCalledWith(
      expect.objectContaining({
        serviceName: 'pi',
        enableLogs: true,
        enableTraces: false,
        headers: { 'x-agent': 'pi', 'x-agent-session-id': 'agent-session' },
      }),
    );
    expect(records.find((record) => record.message === 'pi.tool_result')?.attributes).toMatchObject({
      success: false,
      tool_name: 'bash',
      'tool.result.error': true,
      'failure.kind': 'timeout',
      'failure.reason': 'TimeoutError',
      exit_code: 124,
    });
    expect(records.find((record) => record.message === 'pi.turn.finished')?.attributes).toMatchObject({
      'gen_ai.usage.input_tokens': 100,
      'gen_ai.usage.output_tokens': 25,
      'gen_ai.usage.total_tokens': 140,
      'gen_ai.usage.reasoning_tokens': 4,
    });
    expect(records.some((record) => JSON.stringify(record.attributes).includes('secret command'))).toBe(false);
    expect(records.some((record) => JSON.stringify(record.attributes).includes('secret output'))).toBe(false);
    expect(telemetry.shutdown).toHaveBeenCalledOnce();
  });

  it.each(['SECRET_SENTINEL with spaces', 'Error:SECRET_SENTINEL', 'x'.repeat(65), 123, null])(
    'does not export an invalid structured failure reason: %s',
    async (reason) => {
      const { handlers, pi } = createHarness();
      const { factory, records } = createTelemetryDouble();
      createPiTelemetryExtension({ telemetryFactory: factory })(pi);

      await emit(handlers, 'tool_execution_end', {
        toolCallId: 'invalid-reason',
        toolName: 'exec',
        isError: true,
        result: { details: { failure: { kind: 'unknown', reason } } },
      });

      const attributes = records.find((record) => record.message === 'pi.tool_result')?.attributes;
      expect(attributes).toMatchObject({ 'failure.kind': 'unknown' });
      expect(attributes).not.toHaveProperty('failure.reason');
      expect(JSON.stringify(records)).not.toContain('SECRET_SENTINEL');
    },
  );

  // Feeds the per-tool percentile table in LogMetricsService, which keys off a
  // message ending in `.tool_token_sample` carrying usage and a tool name.
  it('samples the calling turn once per tool so per-tool token cost is measurable', async () => {
    const { handlers, pi } = createHarness();
    const { factory, records } = createTelemetryDouble();
    createPiTelemetryExtension({ telemetryFactory: factory })(pi);

    await emit(handlers, 'turn_end', {
      turnIndex: 1,
      toolResults: [
        { role: 'toolResult', toolCallId: 'a', toolName: 'read', isError: false },
        { role: 'toolResult', toolCallId: 'b', toolName: 'bash', isError: false },
      ],
      message: {
        role: 'assistant',
        model: 'gpt-5.6',
        stopReason: 'toolUse',
        usage: {
          input: 100,
          output: 25,
          cacheRead: 10,
          cacheWrite: 0,
          totalTokens: 135,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.02 },
        },
      },
    });

    const samples = records.filter((record) => record.message === 'pi.tool_token_sample');
    expect(samples.map((sample) => sample.level)).toEqual(['info', 'info']);
    expect(samples.map((sample) => sample.attributes?.['tool.name'])).toEqual(['read', 'bash']);
    expect(samples[0].attributes).toMatchObject({
      token_attribution: 'toolCallTurn',
      'gen_ai.usage.total_tokens': 135,
    });
  });

  it('samples nothing for a turn that called no tools', async () => {
    const { handlers, pi } = createHarness();
    const { factory, records } = createTelemetryDouble();
    createPiTelemetryExtension({ telemetryFactory: factory })(pi);

    await emit(handlers, 'turn_end', {
      turnIndex: 1,
      toolResults: [],
      message: {
        role: 'assistant',
        model: 'gpt-5.6',
        stopReason: 'stop',
        usage: {
          input: 10,
          output: 2,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 12,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
    });

    expect(records.some((record) => record.message === 'pi.tool_token_sample')).toBe(false);
  });

  it('does not record custom run messages as user prompts', async () => {
    const { handlers, pi } = createHarness();
    const { factory, records } = createTelemetryDouble();
    createPiTelemetryExtension({ env: { AGENT_OTEL_REDACT: '0' }, telemetryFactory: factory })(pi);

    await emit(handlers, 'session_start', { reason: 'startup' });
    await expect(
      emit(handlers, 'before_agent_start', {
        messageType: 'custom',
        message: {
          role: 'custom',
          customType: 'extension-event',
          content: 'private custom message',
          display: false,
          timestamp: 0,
        },
      }),
    ).resolves.toBeUndefined();

    expect(records.map((record) => record.message)).toEqual(['pi.session.started']);
  });

  it('records user prompt length and image count without sensitive payloads by default', async () => {
    const { handlers, pi } = createHarness();
    const { factory, records } = createTelemetryDouble();
    createPiTelemetryExtension({ env: {}, telemetryFactory: factory })(pi);

    await emit(handlers, 'before_agent_start', {
      messageType: 'user',
      prompt: 'private prompt',
      images: [{ type: 'image', data: 'private image data', mimeType: 'image/png' }],
    });

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      message: 'pi.user_prompt',
      attributes: {
        'pi.user_message.length': 14,
        'pi.user_message.image_count': 1,
      },
    });
    expect(records[0].attributes).not.toHaveProperty('user.prompt');
    expect(JSON.stringify(records)).not.toContain('private image data');
  });

  it('includes prompt and tool details only when redaction is explicitly disabled', async () => {
    const { handlers, pi } = createHarness();
    const { factory, records } = createTelemetryDouble();
    createPiTelemetryExtension({ env: { AGENT_OTEL_REDACT: '0' }, telemetryFactory: factory })(pi);

    await emit(handlers, 'before_agent_start', { messageType: 'user', prompt: 'private prompt', images: [] });
    await emit(handlers, 'tool_execution_start', {
      toolCallId: 'tool-2',
      toolName: 'read',
      args: { path: '/private' },
    });

    expect(records.find((record) => record.message === 'pi.user_prompt')?.attributes).toMatchObject({
      'user.prompt': 'private prompt',
    });
    expect(records.find((record) => record.message === 'pi.tool_call')?.attributes).toMatchObject({
      'tool.input': '{"path":"/private"}',
    });
  });

  it('never includes exec inputs or results even with optional details enabled', async () => {
    const { handlers, pi } = createHarness();
    const { factory, records } = createTelemetryDouble();
    createPiTelemetryExtension({ env: { AGENT_OTEL_REDACT: '0' }, telemetryFactory: factory })(pi);
    await emit(handlers, 'tool_execution_start', {
      toolName: 'exec',
      toolCallId: 'e',
      args: { code: 'SECRET_SENTINEL' },
    });
    await emit(handlers, 'tool_execution_end', {
      toolName: 'exec',
      toolCallId: 'e',
      isError: true,
      result: {
        content: 'SECRET_SENTINEL',
        details: { failure: { origin: 'script', operation: 'bad SECRET_SENTINEL', code: 'bad SECRET_SENTINEL' } },
      },
    });
    expect(JSON.stringify(records)).not.toContain('SECRET_SENTINEL');
    expect(records.at(-1)?.attributes).toMatchObject({ 'failure.origin': 'script' });
  });

  it('never includes run_script inputs or results even with optional details enabled', async () => {
    const { handlers, pi } = createHarness();
    const { factory, records } = createTelemetryDouble();
    createPiTelemetryExtension({ env: { AGENT_OTEL_REDACT: '0' }, telemetryFactory: factory })(pi);
    await emit(handlers, 'tool_execution_start', {
      toolName: 'run_script',
      toolCallId: 'r',
      args: { path: '/tmp/SECRET_SENTINEL.ts', args: 'SECRET_SENTINEL' },
    });
    await emit(handlers, 'tool_execution_end', {
      toolName: 'run_script',
      toolCallId: 'r',
      isError: true,
      result: { content: 'SECRET_SENTINEL', details: { failure: { origin: 'script', kind: 'validation' } } },
    });
    expect(JSON.stringify(records)).not.toContain('SECRET_SENTINEL');
    expect(records.at(-1)?.attributes).toMatchObject({ 'failure.origin': 'script' });
  });
  it('does not break Pi when telemetry initialization fails', async () => {
    const { handlers, pi } = createHarness();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const telemetryFactory = vi.fn(async () => {
      throw new Error('sink unavailable');
    });
    createPiTelemetryExtension({ telemetryFactory })(pi);

    await expect(emit(handlers, 'session_start', { reason: 'startup' })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('sink unavailable'));
    warn.mockRestore();
  });

  it('honors the launcher telemetry opt-out', async () => {
    const { handlers, pi } = createHarness();
    const { factory } = createTelemetryDouble();
    createPiTelemetryExtension({ env: { AGENT_TELEMETRY_DISABLED: '1' }, telemetryFactory: factory })(pi);

    await emit(handlers, 'session_start', { reason: 'startup' });

    expect(factory).not.toHaveBeenCalled();
  });

  it('does not write local files when no log-sink is available by default', async () => {
    const { handlers, pi } = createHarness();
    const { factory, records, telemetry } = createTelemetryDouble('file');
    createPiTelemetryExtension({ telemetryFactory: factory })(pi);

    await emit(handlers, 'session_start', { reason: 'startup' });

    expect(records).toHaveLength(0);
    expect(telemetry.shutdown).toHaveBeenCalledOnce();
  });

  it('contains exporter flush failures', async () => {
    const { handlers, pi } = createHarness();
    const { factory, telemetry } = createTelemetryDouble();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(telemetry.flush).mockRejectedValueOnce(new Error('flush failed'));
    createPiTelemetryExtension({ telemetryFactory: factory })(pi);

    await emit(handlers, 'agent_start', {});
    await expect(emit(handlers, 'agent_end', { messages: [] })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('flush failed'));
    warn.mockRestore();
  });

  it('omits absent or non-finite usage fields instead of fabricating zeros', async () => {
    const { handlers, pi } = createHarness();
    const { factory, records } = createTelemetryDouble();
    createPiTelemetryExtension({ telemetryFactory: factory })(pi);

    await emit(handlers, 'turn_end', {
      turnIndex: 1,
      toolResults: [],
      message: {
        role: 'assistant',
        model: 'gpt-5.6',
        stopReason: 'stop',
        usage: {
          input: 25,
          output: Number.NaN,
          cacheRead: undefined,
          cacheWrite: -1,
          totalTokens: undefined,
          cost: undefined,
        },
      },
    });

    const finished = records.find((record) => record.message === 'pi.turn.finished');
    expect(finished?.attributes).toMatchObject({
      'gen_ai.usage.input_tokens': 25,
    });
    expect(finished?.attributes).not.toHaveProperty('gen_ai.usage.output_tokens');
    expect(finished?.attributes).not.toHaveProperty('gen_ai.usage.cache_read_tokens');
    expect(finished?.attributes).not.toHaveProperty('gen_ai.usage.cache_write_tokens');
    expect(finished?.attributes).not.toHaveProperty('gen_ai.usage.total_tokens');
    expect(finished?.attributes).not.toHaveProperty('gen_ai.usage.cost');
  });

  it('reads environment flags from injected telemetryHost.env when options.env is omitted', async () => {
    const { handlers, pi } = createHarness();
    const { factory } = createTelemetryDouble();
    createPiTelemetryExtension({
      telemetryFactory: factory,
      telemetryHost: {
        env: { AGENT_TELEMETRY_DISABLED: '1' },
      } as never,
    })(pi);

    await emit(handlers, 'session_start', { reason: 'startup' });

    expect(factory).not.toHaveBeenCalled();
  });
});
