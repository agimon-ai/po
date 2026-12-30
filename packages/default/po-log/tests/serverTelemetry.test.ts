import type { PoHostTelemetryService } from '@agimon-ai/po-contract';
import type { PoChildSessionHookScope, PoChildSessionHooks } from '@agimon-ai/po-core/childSession';
import type { PoHeadlessExecutionContext, PoHeadlessEventName } from '@agimon-ai/po-core/headless';
import type { PoTelemetry } from '@agimon-ai/po-core/telemetry';
import type { PoWorkflowContextService } from '@agimon-ai/po-core/workflow';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PiTelemetryExtensionOptions } from '../src/types/piTelemetry';
import { createServerTelemetry } from './helpers/telemetryScope';

const { createPoTelemetry, telemetry } = vi.hoisted(() => {
  const telemetry = {
    isLevelEnabled: vi.fn<PoTelemetry['isLevelEnabled']>(() => true),
    runInSpan: vi.fn<PoTelemetry['runInSpan']>(async (_name, _attributes, work) =>
      work({ traceparent: 'child-trace' }),
    ),
    recordTrace: vi.fn(async () => {}),
    recordEvent: vi.fn<PoTelemetry['recordEvent']>(async () => {}),
    recordDebug: vi.fn(async () => {}),
    recordWarning: vi.fn(async () => {}),
    recordError: vi.fn(async () => {}),
    flush: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
    status: vi.fn<PoTelemetry['status']>(() => ({
      enabled: true,
      backend: 'otel',
      serviceName: 'po',
      minimumLogLevel: 'info' as const,
      endpointSource: 'env',
      traces: true,
      fileFallback: false,
    })),
  };
  return {
    telemetry,
    createPoTelemetry: vi.fn<(typeof import('@agimon-ai/po-core/telemetry'))['createPoTelemetry']>(
      () => telemetry as PoTelemetry,
    ),
  };
});
vi.mock('@agimon-ai/po-core/telemetry', () => ({ createPoTelemetry }));

const execution = {
  cwd: '/workspace/repo',
  sessionId: 'session-a',
  environment: { AGENT_OTEL_TRACES: 'false' },
  model: { provider: 'test-provider', id: 'requested-model' },
  client: { setStatus: vi.fn(), notify: vi.fn() },
} as unknown as PoHeadlessExecutionContext;

function fixture(workflowContext?: PoWorkflowContextService, options: PiTelemetryExtensionOptions = {}) {
  const runtime = createServerTelemetry({ workflowContext, ...options });
  const dispose = runtime.activities[0]!.start(execution);
  return {
    runtime,
    async emit(name: PoHeadlessEventName, event: Record<string, unknown> = {}) {
      const hook = runtime.hooks.find((candidate) => candidate.event === name);
      expect(hook, `missing ${name} telemetry hook`).toBeDefined();
      await hook!.handle(event as never, execution);
    },
    async close() {
      await (
        await dispose
      )();
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  telemetry.isLevelEnabled.mockImplementation(() => true);
});

describe('server telemetry capture', () => {
  it('correlates step-session hooks and turn tools without exporting the context payload', async () => {
    const workflowContext = {
      run: { runId: 'run-a', runKey: 'key-a', ownerSessionId: 'owner-a', registryWorkspace: 'repo' },
      job: 'build',
      step: 'compile',
      attempt: 2,
      traceparent: 'step-parent',
      config: { workflow: { prompt: 'SECRET_SENTINEL' } },
      jobEnvironment: { SECRET: 'SECRET_SENTINEL' },
      stepEnvironment: { SECRET: 'SECRET_SENTINEL' },
    } as unknown as PoWorkflowContextService;
    const current = fixture(workflowContext);
    await current.emit('session_start');
    expect(telemetry.runInSpan).toHaveBeenCalledWith(
      'po.session_start',
      expect.objectContaining({
        'agent.parent_session.id': 'owner-a',
        'workflow.run.id': 'run-a',
        'workflow.run.key': 'key-a',
        'workflow.job.name': 'build',
        'workflow.step.name': 'compile',
        'workflow.step.attempt': 2,
      }),
      expect.any(Function),
      { traceparent: 'step-parent' },
    );
    await current.emit('turn_start', { turnId: 'turn-a' });
    await current.emit('tool_execution_start', { toolCallId: 'tool-a', toolName: 'read' });
    expect(telemetry.runInSpan).toHaveBeenCalledWith(
      'po.tool_execution_start',
      expect.any(Object),
      expect.any(Function),
      { traceparent: 'child-trace' },
    );
    expect(JSON.stringify(telemetry.runInSpan.mock.calls)).not.toContain('SECRET_SENTINEL');
    expect(JSON.stringify(telemetry.recordEvent.mock.calls)).not.toContain('SECRET_SENTINEL');
    await current.close();
  });

  it('correlates child bind, tools and disposal without reading private payloads', async () => {
    let observer: PoChildSessionHooks | undefined;
    const unregister = vi.fn();
    const current = fixture(
      {
        run: { runId: 'workflow-run', runKey: 'key', ownerSessionId: 'workflow-owner' },
        job: 'build',
        step: 'compile',
        attempt: 1,
      } as PoWorkflowContextService,
      {
        childSessionHookRegistry: {
          register(hooks) {
            observer = hooks;
            return { dispose: unregister };
          },
          list: () => [],
        },
      },
    );
    telemetry.runInSpan.mockImplementation(async (name, _attributes, work) => work({ traceparent: `trace-${name}` }));
    await current.emit('session_start');
    await current.emit('turn_start');
    const abort = new AbortController();
    let sessionId: string | undefined;
    const child = observer!.bind({
      request: {
        agent: 'worker',
        cwd: '/repo',
        source: { kind: 'fresh' },
        scope: { rootSessionId: 'session-a', scopeKey: 'team' },
        runId: 'lane-a',
        parentSessionId: 'session-a',
        task: 'SECRET_SENTINEL',
        systemPrompt: 'SECRET_SENTINEL',
        environment: { SECRET: 'SECRET_SENTINEL' },
        meta: { secret: 'SECRET_SENTINEL' },
      },
      sessionId: () => sessionId,
      signal: abort.signal,
      sendMessage: vi.fn(),
      appendCustomEntry: vi.fn(),
    } as PoChildSessionHookScope);
    // Drain bind while the child has not opened a session yet.
    await current.emit('agent_settled');
    expect(telemetry.recordEvent).toHaveBeenCalledWith(
      'po.child.started',
      expect.not.objectContaining({
        'po.session.id': expect.anything(),
      }),
    );
    sessionId = 'child-session';
    const call = { toolName: 'read', toolCallId: 'call-a', args: { secret: 'SECRET_SENTINEL' } };
    expect(child.beforeTool(call, undefined as never)).toBeUndefined();
    expect(
      child.afterTool(
        {
          ...call,
          content: [{ type: 'text', text: 'SECRET_SENTINEL' }],
          details: { failure: { kind: 'validation' } },
          isError: true,
        },
        undefined as never,
      ),
    ).toBeUndefined();
    abort.abort(new Error('SECRET_SENTINEL'));
    await child.dispose();
    expect(telemetry.runInSpan).toHaveBeenCalledWith(
      'po.child.tool_result',
      expect.objectContaining({ 'failure.kind': 'validation' }),
      expect.any(Function),
      expect.any(Object),
    );
    await child.dispose();
    for (const name of ['po.child.started', 'po.child.tool_call', 'po.child.tool_result', 'po.child.finished']) {
      expect(telemetry.runInSpan).toHaveBeenCalledWith(
        name,
        expect.objectContaining({
          'agent.parent_session.id': 'session-a',
          'agent.child.run.id': 'lane-a',
          'workflow.run.id': 'workflow-run',
          'workflow.job.name': 'build',
          'workflow.step.name': 'compile',
        }),
        expect.any(Function),
        { traceparent: name === 'po.child.started' ? 'trace-po.turn_start' : 'trace-po.child.started' },
      );
    }
    expect(telemetry.recordEvent).toHaveBeenCalledWith(
      'po.child.tool_result',
      expect.objectContaining({
        'po.session.id': 'child-session',
        'tool.result.error': true,
      }),
    );
    expect(telemetry.recordEvent.mock.calls.filter(([name]) => name === 'po.child.finished')).toHaveLength(1);
    expect(JSON.stringify(telemetry.runInSpan.mock.calls)).not.toContain('SECRET_SENTINEL');
    expect(JSON.stringify(telemetry.recordEvent.mock.calls)).not.toContain('SECRET_SENTINEL');
    await current.close();
    expect(unregister).toHaveBeenCalledOnce();
    telemetry.runInSpan.mockImplementation(async (_name, _attributes, work) => work({ traceparent: 'child-trace' }));
  });

  it('drains active children on shutdown even if their telemetry and diagnostics fail', async () => {
    let observer: PoChildSessionHooks | undefined;
    const current = fixture(undefined, {
      childSessionHookRegistry: {
        register(hooks) {
          observer = hooks;
          return {
            dispose() {
              throw new Error('outage');
            },
          };
        },
        list: () => [],
      },
      onDiagnostic() {
        throw new Error('diagnostic outage');
      },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    telemetry.recordEvent.mockRejectedValueOnce(new Error('SECRET_SENTINEL'));
    const child = observer!.bind({
      request: { runId: 'lane', parentSessionId: 'session-a' },
      sessionId: () => undefined,
      signal: new AbortController().signal,
    } as PoChildSessionHookScope);
    expect(child.beforeTool({ toolName: 'read', toolCallId: 'call', args: {} }, undefined as never)).toBeUndefined();
    await current.close();
    await current.close();
    await child.dispose();
    expect(telemetry.shutdown).toHaveBeenCalledOnce();
    expect(telemetry.recordEvent.mock.calls.filter(([name]) => name === 'po.child.finished')).toHaveLength(1);
    const records = telemetry.recordEvent.mock.calls.length;
    void child.beforeTool({ toolName: 'read', toolCallId: 'late', args: {} }, undefined as never);
    expect(telemetry.recordEvent).toHaveBeenCalledTimes(records);
    expect(warn).toHaveBeenCalledWith('po-log telemetry diagnostic failed (Error)');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('outage');
    warn.mockRestore();
  });

  it('uses the installed single-execution fallback during an exporter span outage', async () => {
    const actual = await vi.importActual<typeof import('@agimon-ai/po-core/telemetry')>('@agimon-ai/po-core/telemetry');
    createPoTelemetry.mockImplementationOnce((options) => actual.createPoTelemetry(options));
    let observer: PoChildSessionHooks | undefined;
    const record = vi.fn();
    const shutdown = vi.fn(async () => {});
    const runInSpan = vi.fn(async () => {
      throw new Error('span exporter unavailable');
    });
    const factory = vi.fn<NonNullable<PiTelemetryExtensionOptions['telemetryFactory']>>(
      async () =>
        ({
          backend: 'otel',
          enabled: true,
          endpointSource: 'env',
          endpoint: 'http://localhost:4318',
          logger: Object.fromEntries(
            ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].map((level) => [level, vi.fn()]),
          ),
          getTraceContext: () => ({}),
          runInSpan,
          flush: async () => {},
          shutdown,
        }) as unknown as Awaited<ReturnType<NonNullable<PiTelemetryExtensionOptions['telemetryFactory']>>>,
    );
    const current = fixture(undefined, {
      env: { AGENT_OTEL_TRACES: 'true', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318' },
      allowFileFallback: false,
      telemetryFactory: factory,
      metrics: { record },
      childSessionHookRegistry: {
        register(hooks) {
          observer = hooks;
          return { dispose() {} };
        },
        list: () => [],
      },
    });
    const child = observer!.bind({
      request: { runId: 'lane', parentSessionId: 'session-a' },
      sessionId: () => 'child',
      signal: new AbortController().signal,
    } as PoChildSessionHookScope);
    expect(child.beforeTool({ toolName: 'read', toolCallId: 'call', args: {} }, undefined as never)).toBeUndefined();
    await current.close();
    await child.dispose();
    expect(factory).toHaveBeenCalledOnce();
    expect(runInSpan).toHaveBeenCalledTimes(3);
    for (const name of ['po.child.started', 'po.child.tool_call', 'po.child.finished']) {
      expect(record.mock.calls.filter(([event]) => event === name)).toHaveLength(1);
    }
    expect(shutdown).toHaveBeenCalledOnce();
  });

  it('uses the session identity and respects the trace opt-out', async () => {
    const current = fixture();
    await current.emit('session_start');
    expect(createPoTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({
        serviceName: 'po',
        packageName: '@agimon-ai/po-log',
        cwd: execution.cwd,
        env: { ...execution.environment, AGENT_SESSION_ID: 'session-a', PO_SESSION_ID: 'session-a' },
        enableLogs: true,
        enableTraces: false,
      }),
    );
    await current.close();
  });

  it('borrows a bound host pipeline instead of acquiring a session exporter, and never flushes it on close', async () => {
    const host = {
      tracer: {},
      logger: {},
      endpointSource: 'logsink',
      endpoint: 'http://127.0.0.1:4318',
      flush: vi.fn(async () => {}),
    } as unknown as PoHostTelemetryService;
    const borrowed = fixture(undefined, { host });
    await borrowed.close();
    expect(createPoTelemetry).toHaveBeenLastCalledWith(
      expect.objectContaining({
        serviceName: 'po',
        backend: expect.objectContaining({ endpointSource: 'logsink', endpoint: 'http://127.0.0.1:4318' }),
      }),
    );
    expect(host.flush).not.toHaveBeenCalled();
    // A host without a pipeline keeps the session's own exporter, as before.
    const own = fixture();
    await own.close();
    expect(createPoTelemetry.mock.lastCall?.[0]).not.toHaveProperty('backend');
  });
  it('records headless turn usage once, with safe tool attribution and model identity', async () => {
    const current = fixture();
    await current.emit('turn_start', { turnId: 'turn-a' });
    await current.emit('turn_end', {
      turnId: 'turn-a',
      message: {
        role: 'assistant',
        provider: 'test-provider',
        model: 'requested-model',
        responseModel: 'actual-model',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'private response' }],
        usage: {
          input: 100,
          output: 20,
          cacheRead: 10,
          cacheWrite: 5,
          totalTokens: 135,
          reasoning: 3,
          cost: { total: 0.02 },
        },
      },
      toolResults: [{ toolName: 'read', content: [{ type: 'text', text: 'private file' }] }],
    });
    expect(telemetry.recordEvent).toHaveBeenCalledWith(
      'po.turn.finished',
      expect.objectContaining({
        'po.session.id': 'session-a',
        'gen_ai.provider.name': 'test-provider',
        'gen_ai.response.model': 'actual-model',
        'gen_ai.usage.input_tokens': 100,
        'gen_ai.usage.output_tokens': 20,
        'gen_ai.usage.total_tokens': 135,
        'gen_ai.usage.cache_read_tokens': 10,
        'gen_ai.usage.cache_write_tokens': 5,
        'gen_ai.usage.reasoning_tokens': 3,
        'gen_ai.usage.cost': 0.02,
        'po.turn.duration_ms': expect.any(Number),
      }),
    );
    expect(telemetry.recordEvent).toHaveBeenCalledWith(
      'po.tool_token_sample',
      expect.objectContaining({
        'tool.name': 'read',
        token_attribution: 'toolCallTurn',
        'gen_ai.usage.total_tokens': 135,
      }),
    );
    expect(JSON.stringify(telemetry.recordEvent.mock.calls)).not.toContain('private');
    expect(JSON.stringify(telemetry.recordDebug.mock.calls)).not.toContain('private');
    await current.close();
  });

  it('measures returned text without exporting text or image data', async () => {
    const current = fixture();
    await current.emit('tool_execution_end', {
      toolCallId: 'size',
      toolName: 'discover',
      isError: false,
      result: {
        content: [
          { type: 'text', text: 'SECRET_SENTINEL' },
          { type: 'image', data: 'PRIVATE_IMAGE' },
          { type: 'text', text: 'ok' },
        ],
      },
    });
    expect(telemetry.recordEvent).toHaveBeenCalledWith(
      'po.tool_result',
      expect.objectContaining({ 'tool.result.text_units': 17 }),
    );
    expect(JSON.stringify(telemetry.recordEvent.mock.calls)).not.toMatch(/SECRET_SENTINEL|PRIVATE_IMAGE/);
    await current.close();
  });

  it('exports body_units, original_units, and spill for main and child exec/run_script/discover completions without paths or raw text', async () => {
    const { sanitizeTelemetryAttributes } =
      await vi.importActual<typeof import('@agimon-ai/po-core/telemetry')>('@agimon-ai/po-core/telemetry');
    let observer: PoChildSessionHooks | undefined;
    const current = fixture(undefined, {
      childSessionHookRegistry: {
        register(hooks) {
          observer = hooks;
          return { dispose: () => {} };
        },
        list: () => [],
      },
    });
    const endHook = current.runtime.hooks.find((candidate) => candidate.event === 'tool_execution_end')!;
    await endHook.handle(
      {
        toolCallId: 'exec-saved',
        toolName: 'exec',
        isError: false,
        result: {
          content: [
            { type: 'text', text: 'x'.repeat(16_384) },
            { type: 'text', text: 'Full result: /tmp/secret/exec.log' },
          ],
          details: {
            bodyUnits: 16_384,
            originalBodyUnits: 200_000,
            spill: 'saved',
            logPath: '/tmp/secret/exec.log',
          },
        },
      } as never,
      execution,
    );
    await endHook.handle(
      {
        toolCallId: 'rs-err',
        toolName: 'run_script',
        isError: true,
        result: {
          content: [{ type: 'text', text: 'SECRET_SENTINEL' }],
          details: {
            bodyUnits: 15,
            originalBodyUnits: 15,
            spill: 'none',
            failure: { origin: 'script', kind: 'validation', reason: 'SyntaxError' },
          },
        },
      } as never,
      execution,
    );
    await endHook.handle(
      {
        toolCallId: 'disc-bad-spill',
        toolName: 'discover',
        isError: false,
        result: {
          content: [{ type: 'text', text: 'namespaces' }],
          details: {
            bodyUnits: 10,
            originalBodyUnits: -1,
            spill: '/tmp/secret/bad',
          },
        },
      } as never,
      execution,
    );
    const abort = new AbortController();
    const child = observer!.bind({
      request: {
        agent: 'worker',
        cwd: '/repo',
        source: { kind: 'fresh' },
        scope: { rootSessionId: 'session-a', scopeKey: 'team' },
        runId: 'lane-a',
        parentSessionId: 'session-a',
        task: 'SECRET_SENTINEL',
        environment: {},
      },
      sessionId: () => 'child-1',
      signal: abort.signal,
      sendMessage: vi.fn(),
      appendCustomEntry: vi.fn(),
    });
    void child.afterTool(
      {
        toolCallId: 'child-exec',
        toolName: 'exec',
        isError: false,
        content: [{ type: 'text', text: 'trimmed' }],
        details: {
          bodyUnits: 7,
          originalBodyUnits: 32_000,
          spill: 'unavailable',
        },
      } as never,
      undefined as never,
    );
    await child.dispose();
    const toolEvents = (telemetry.recordEvent.mock.calls as unknown as [string, Record<string, unknown>][]).filter(
      ([name]) => name === 'po.tool_result' || name === 'po.child.tool_result',
    );
    expect(toolEvents).toHaveLength(4);
    const shipped = toolEvents.map(([, attrs]) => sanitizeTelemetryAttributes(attrs));
    expect(shipped[0]).toMatchObject({
      'tool.name': 'exec',
      'tool.result.text_units': 16_384 + 'Full result: /tmp/secret/exec.log'.length,
      'tool.result.body_units': 16_384,
      'tool.result.original_units': 200_000,
      'tool.result.spill': 'saved',
    });
    expect(shipped[1]).toMatchObject({
      'tool.name': 'run_script',
      'tool.result.text_units': 15,
      'tool.result.body_units': 15,
      'tool.result.original_units': 15,
      'tool.result.spill': 'none',
    });
    expect(shipped[2]).toMatchObject({
      'tool.name': 'discover',
      'tool.result.text_units': 10,
      'tool.result.body_units': 10,
    });
    expect(shipped[2]).not.toHaveProperty('tool.result.original_units');
    expect(shipped[2]).not.toHaveProperty('tool.result.spill');
    expect(shipped[3]).toMatchObject({
      'tool.name': 'exec',
      'tool.result.text_units': 7,
      'tool.result.body_units': 7,
      'tool.result.original_units': 32_000,
      'tool.result.spill': 'unavailable',
    });
    expect(JSON.stringify(telemetry.recordEvent.mock.calls)).not.toMatch(/\/tmp\/secret|SECRET_SENTINEL/);
    await current.close();
  });
  it('exports only structured exec provenance, not scripts or arguments', async () => {
    const current = fixture();
    await current.emit('tool_execution_end', {
      toolCallId: 'e',
      toolName: 'exec',
      isError: true,
      result: {
        content: 'SECRET_SENTINEL',
        details: {
          failure: {
            origin: 'internal',
            operation: 'demo.hello',
            code: 'member/internal_error',
            args: 'SECRET_SENTINEL',
            message: 'SECRET_SENTINEL',
          },
        },
      },
    });
    expect(telemetry.recordEvent).toHaveBeenCalledWith(
      'po.tool_result',
      expect.objectContaining({
        'failure.origin': 'internal',
        'failure.operation': 'demo.hello',
        'failure.code': 'member/internal_error',
      }),
    );
    expect(JSON.stringify(telemetry.recordEvent.mock.calls)).not.toContain('SECRET_SENTINEL');
    await current.close();
  });

  it('exports run_script provenance like exec, without the script path or arguments', async () => {
    const current = fixture();
    await current.emit('tool_execution_end', {
      toolCallId: 'r',
      toolName: 'run_script',
      isError: true,
      result: {
        content: 'SECRET_SENTINEL',
        details: { failure: { origin: 'script', kind: 'validation', reason: 'SyntaxError' } },
      },
    });
    expect(telemetry.recordEvent).toHaveBeenCalledWith(
      'po.tool_result',
      expect.objectContaining({ 'failure.origin': 'script', 'failure.kind': 'validation' }),
    );
    expect(JSON.stringify(telemetry.recordEvent.mock.calls)).not.toContain('SECRET_SENTINEL');
    await current.close();
  });
  it('records external tools without attributing an external model token budget', async () => {
    const current = fixture();
    await current.emit('tool_execution_start', {
      toolCallId: 'external-a',
      toolName: 'read',
      args: { path: 'private-path' },
    });
    await current.emit('tool_execution_end', {
      toolCallId: 'external-a',
      toolName: 'read',
      isError: true,
      result: {
        content: 'private-result',
        details: { failure: { kind: 'timeout', reason: 'stale_hash', message: 'SECRET_SENTINEL' }, exit_code: 124 },
      },
    });
    expect(telemetry.recordEvent).toHaveBeenCalledWith(
      'po.tool_result',
      expect.objectContaining({
        'tool.name': 'read',
        'tool.call.id': 'external-a',
        'tool.result.error': true,
        'failure.kind': 'timeout',
        'failure.reason': 'stale_hash',
        exit_code: 124,
        success: false,
        'tool.duration_ms': expect.any(Number),
      }),
    );
    await current.emit('tool_execution_end', {
      toolCallId: 'external-b',
      toolName: 'read',
      isError: true,
      result: { details: { failure: { kind: 'unknown', reason: 'private /Users/me/secret.txt' } } },
    });
    expect(telemetry.recordEvent).toHaveBeenLastCalledWith(
      'po.tool_result',
      expect.not.objectContaining({ 'failure.reason': expect.anything() }),
    );
    expect(JSON.stringify(telemetry.recordEvent.mock.calls)).not.toMatch(/private|gen_ai.usage/);
    await current.close();
  });

  it.each([
    ['anthropic', '529 overloaded_error', 'overload'],
    ['google', '503 UNAVAILABLE', 'overload'],
    ['anthropic', 'authentication_error', 'authentication'],
    ['google', '400 INVALID_ARGUMENT: API key not valid', 'authentication'],
    ['anthropic', 'rate_limit_error', 'quota'],
    ['google', 'RESOURCE_EXHAUSTED', 'quota'],
    ['anthropic', 'invalid_request_error', 'invalid_request'],
    ['google', 'INVALID_ARGUMENT', 'invalid_request'],
    ['anthropic', '400 invalid_request_error: prompt is too long', 'context_overflow'],
    [
      'google',
      'INVALID_ARGUMENT: The input token count (123) exceeds the maximum number of tokens allowed',
      'context_overflow',
    ],
    ['google', 'unexpected response', 'unknown'],
  ])('classifies %s %s without emitting provider text', async (provider, reason, code) => {
    const current = fixture();
    await current.emit('turn_end', {
      message: { role: 'assistant', provider, stopReason: 'error', errorMessage: reason + ' private-detail' },
    });
    expect(telemetry.recordError).toHaveBeenCalledWith(
      'po.turn.failed',
      undefined,
      expect.objectContaining({ 'error.type': 'ProviderError', 'error.code': code }),
    );
    expect(JSON.stringify([telemetry.recordError.mock.calls, telemetry.recordEvent.mock.calls])).not.toContain(
      'private-detail',
    );
    await current.close();
  });

  it('records failed and aborted turns without repeating usage on the failure marker', async () => {
    const current = fixture();
    for (const stopReason of ['error', 'aborted']) {
      await current.emit('turn_end', {
        turnId: stopReason,
        message: {
          role: 'assistant',
          model: 'test-model',
          stopReason,
          errorMessage: stopReason === 'aborted' ? 'private cancellation' : undefined,
          usage: { input: 10, output: 0, totalTokens: 10 },
        },
      });
    }
    expect(telemetry.recordError).toHaveBeenCalledWith(
      'po.turn.failed',
      undefined,
      expect.objectContaining({ outcome: 'error', 'error.type': 'ProviderError', 'error.code': 'unknown' }),
    );
    expect(telemetry.recordWarning).toHaveBeenCalledWith(
      'po.turn.failed',
      undefined,
      expect.objectContaining({ outcome: 'aborted', 'error.code': 'cancelled' }),
    );
    expect(JSON.stringify(telemetry.recordWarning.mock.calls)).not.toMatch(/ProviderError|private cancellation/);
    expect(JSON.stringify(telemetry.recordError.mock.calls)).not.toContain('gen_ai.usage');
    await current.close();
  });

  it('ignores malformed usage and keeps lifecycle events usable', async () => {
    const current = fixture();
    await current.emit('turn_end', {
      message: { role: 'assistant', usage: { input: NaN, output: 'wrong', totalTokens: Infinity } },
    });
    await current.emit('turn_end', { message: { role: 'user', content: 'private' } });
    expect(JSON.stringify(telemetry.recordEvent.mock.calls)).not.toMatch(/gen_ai.usage|private/);
    await current.close();
  });

  it('awaits settled and shutdown records before flushing or disposing the exporter', async () => {
    const current = fixture();
    await current.emit('agent_end', { messages: [] });
    await current.emit('agent_settled');
    expect(telemetry.flush).toHaveBeenCalledOnce();
    await current.emit('session_shutdown');
    await current.close();
    expect(telemetry.shutdown).toHaveBeenCalledOnce();
    expect(telemetry.recordEvent.mock.invocationCallOrder.at(-1)).toBeLessThan(
      telemetry.shutdown.mock.invocationCallOrder[0]!,
    );
    await current.emit('tool_execution_end', { toolCallId: 'late', toolName: 'read', isError: false });
    expect(telemetry.recordEvent).not.toHaveBeenCalledWith(
      'po.tool_result',
      expect.objectContaining({ 'tool.call.id': 'late' }),
    );
  });

  it('distinguishes unmeasured usage from a measured cache miss', async () => {
    const current = fixture();
    for (const usage of [
      undefined,
      { input: 0, output: 0, totalTokens: 20, cacheRead: 0, cacheWrite: 0 },
      { input: 10, cacheRead: 0 },
    ]) {
      await current.emit('turn_end', { message: { role: 'assistant', usage } });
    }
    await current.close();
    const records = (telemetry.recordEvent.mock.calls as unknown as [string, Record<string, unknown>][])
      .filter(([name]) => name === 'po.turn.finished')
      .map(([, attributes]) => attributes);
    for (const record of records.slice(0, 2)) {
      expect(record).toMatchObject({ 'po.cache_usage_status': 'unknown' });
      expect(record).not.toHaveProperty(['gen_ai.usage.cache_read_tokens']);
    }
    expect(records[2]).toMatchObject({ 'po.cache_usage_status': 'measured', 'gen_ai.usage.cache_read_tokens': 0 });
  });

  it.each(['input', 'messages', 'contents'])('compares only final %s prefixes in the same lane', async (field) => {
    const current = fixture();
    const request = (history: unknown[], conversationId = 'private', suffix = 'private-tail') => ({
      model: { provider: 'test', id: 'model' },
      conversationId,
      laneKind: 'main',
      cacheRetention: 'short',
      suffixCount: 1,
      placement: 'tail',
      resetReason: 'ttl',
      payload: { [field]: [...history, suffix], tools: [{ name: 'private-tool' }], prompt_cache_key: 'private-key' },
    });
    const history = [{ content: 'private-text', cache_control: { type: 'ephemeral' } }];
    await current.emit('provider_request_observed', request(history));
    await current.emit('before_provider_request', request([]));
    await current.emit('provider_request_observed', request([], 'other'));
    await current.emit('provider_request_observed', request([...history, 'private-next']));
    await current.emit('provider_request_observed', request([...history, 'private-next'], 'private', 'new-tail'));
    await current.emit('provider_request_observed', request(['rewrite']));
    await current.close();
    const { sanitizeTelemetryAttributes } =
      await vi.importActual<typeof import('@agimon-ai/po-core/telemetry')>('@agimon-ai/po-core/telemetry');
    const records = (telemetry.recordDebug.mock.calls as unknown as [string, Record<string, unknown>][])
      .filter(([name]) => name === 'po.provider.request')
      .map(([, attributes]) => sanitizeTelemetryAttributes(attributes));
    expect(JSON.stringify(records)).not.toContain('private');
    expect(records.map((r) => r['po.request.first_changed_segment_type'])).toEqual([
      'initial',
      undefined,
      'initial',
      'history',
      'suffix',
      'history',
    ]);
    expect(records[3]).toMatchObject({
      'po.request.stage': 'final',
      'po.request.append_only': true,
      'po.request.matched_prefix_len': 1,
      'po.request.lane_kind': 'main',
      'po.request.cache_retention_mode': 'short',
      'po.request.reset_reason': 'ttl',
      'po.request.cache_markers_version': expect.stringMatching(/^[a-f0-9]{12}$/),
    });
    expect(records[5]).toMatchObject({ 'po.request.append_only': false, 'po.request.matched_prefix_len': 0 });
  });

  it('bounds retained history and evicts the oldest lane without missing long appends', async () => {
    const current = fixture();
    const observe = (conversationId: string, messages: unknown[]) =>
      current.emit('provider_request_observed', {
        model: { provider: 'test', id: 'bridge', api: 'bridge' },
        conversationId,
        laneKind: 'child',
        cacheRetention: 'long',
        suffixCount: 0,
        placement: 'bridge',
        payload: { systemPrompt: 'private', messages },
      });
    const history = Array.from({ length: 70 }, (_, i) => i);
    await observe('first', history);
    await observe('first', [...history, 70]);
    await observe('first', [...history, 71]);
    for (let i = 0; i < 64; i++) await observe(`other-${i}`, []);
    await observe('first', history);
    await current.close();
    const records = (telemetry.recordDebug.mock.calls as unknown as [string, Record<string, unknown>][])
      .filter(([name]) => name === 'po.provider.request')
      .map(([, attributes]) => attributes);
    expect(records[1]).toMatchObject({
      'po.request.history_truncated': true,
      'po.request.matched_prefix_len': 70,
      'po.request.append_only': true,
    });
    expect(records[2]).toMatchObject({ 'po.request.matched_prefix_len': 64, 'po.request.append_only': false });
    expect(records.at(-1)).toMatchObject({ 'po.request.first_changed_segment_type': 'initial' });
  });

  it('fingerprints provider requests without content and without patching the payload', async () => {
    const current = fixture();
    const hook = current.runtime.hooks.find((candidate) => candidate.event === 'before_provider_request')!;
    const request = (instructions: string) => ({
      model: { provider: 'openai-codex', id: 'gpt-x', api: 'openai-codex-responses' },
      payload: {
        model: 'gpt-x',
        prompt_cache_key: 'dph_key',
        instructions,
        tools: [{ name: 'read' }],
        input: [{}, {}],
      },
    });
    expect(hook.handle(request('SECRET_SENTINEL') as never, execution)).toBeUndefined();
    expect(hook.handle(request('changed') as never, execution)).toBeUndefined();
    await current.close();
    const records = (telemetry.recordDebug.mock.calls as unknown as [string, Record<string, unknown>][]).filter(
      ([name]) => name === 'po.provider.request',
    );
    expect(records).toHaveLength(2);
    // The exporter drops keys its sanitizer does not recognise; assert on what actually ships.
    const { sanitizeTelemetryAttributes } =
      await vi.importActual<typeof import('@agimon-ai/po-core/telemetry')>('@agimon-ai/po-core/telemetry');
    const [first, second] = records.map(([, attributes]) => sanitizeTelemetryAttributes(attributes));
    for (const key of ['cache_key', 'instructions', 'tools'])
      expect(first![`po.request.${key}_version`]).toMatch(/^[0-9a-f]{12}$/);
    expect(first).toMatchObject({ 'po.request.api_type': 'openai-codex-responses', 'po.request.input_count': 2 });
    expect(first!['po.request.cache_key_version']).toBe(second!['po.request.cache_key_version']);
    expect(first!['po.request.tools_version']).toBe(second!['po.request.tools_version']);
    expect(first!['po.request.instructions_version']).not.toBe(second!['po.request.instructions_version']);
    expect(JSON.stringify(records)).not.toMatch(/SECRET_SENTINEL|dph_key/);
  });
});

it.each(['SECRET_SENTINEL', '', 'TIMEOUT'])('drops invalid failure kind %j', async (kind) => {
  const current = fixture();
  await current.emit('tool_execution_end', {
    toolName: 'bash',
    isError: true,
    result: { details: { failure: { kind, message: 'SECRET_SENTINEL' }, exit_code: Infinity } },
  });
  expect(telemetry.recordEvent).toHaveBeenCalledWith(
    'po.tool_result',
    expect.not.objectContaining({ 'failure.kind': expect.anything() }),
  );
  expect(JSON.stringify(telemetry.recordEvent.mock.calls)).not.toContain('SECRET_SENTINEL');
  await current.close();
});

describe('/log-metrics command', () => {
  it('redacts PoTelemetryStatus to the five public fields and rejects invalid arguments', async () => {
    const readPastDaySummary = vi.fn();
    const current = fixture(undefined, {
      authorizePastDaySummary: () => true,
      readPastDaySummary,
    });
    const command = current.runtime.commands[0]!;
    expect(command.name).toBe('log-metrics');
    expect(command.description).toBe('Show telemetry export status and past-day session-key usage.');

    await command.execute('status', execution);
    expect(readPastDaySummary).not.toHaveBeenCalled();
    const statusCall = vi.mocked(execution.client.notify).mock.calls.at(-1)![0];
    const parsed = JSON.parse(statusCall.body as string) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(['backend', 'enabled', 'endpointSource', 'fileFallback', 'traces']);
    expect(statusCall.body).not.toContain('serviceName');

    await command.execute('bogus-arg', execution);
    expect(vi.mocked(execution.client.notify).mock.calls.at(-1)![0].body).toBe('Usage: /log-metrics [status]');
    await current.close();
  });

  it('fails closed when execution permission is omitted or denied, calling zero reader factories', async () => {
    const readPastDaySummary = vi.fn();
    const unverified = fixture(undefined, { readPastDaySummary });
    await unverified.runtime.commands[0]!.execute('', execution);
    expect(readPastDaySummary).not.toHaveBeenCalled();
    await unverified.close();

    const denied = fixture(undefined, {
      authorizePastDaySummary: () => false,
      readPastDaySummary,
    });
    await denied.runtime.commands[0]!.execute('', execution);
    expect(readPastDaySummary).not.toHaveBeenCalled();
    await denied.close();
  });

  it('verifies authority again before returning and prints session-key caveat + non-summing counters when authorized', async () => {
    let allowed = true;
    const readPastDaySummary = vi.fn(async (sessionKey: string) => {
      allowed = false;
      return { sessionKey, totalTokens: 1200, totalRecords: 14, issueCount: 2 };
    });
    const revoked = fixture(undefined, {
      authorizePastDaySummary: () => allowed,
      readPastDaySummary,
    });
    await revoked.runtime.commands[0]!.execute('', execution);
    expect(readPastDaySummary).toHaveBeenCalledOnce();
    const revokedBody = vi.mocked(execution.client.notify).mock.calls.at(-1)![0].body as string;
    expect(revokedBody).not.toContain('Past day');
    await revoked.close();

    const readAuthorized = vi.fn(async (sessionKey: string) => ({
      sessionKey,
      totalTokens: 1200,
      totalRecords: 14,
      issueCount: 2,
      tokenCoveragePercent: 95,
    }));
    const authorized = fixture(undefined, {
      authorizePastDaySummary: () => true,
      readPastDaySummary: readAuthorized,
    });
    await authorized.runtime.commands[0]!.execute('', execution);
    expect(readAuthorized).toHaveBeenCalledOnce();
    const body = vi.mocked(execution.client.notify).mock.calls.at(-1)![0].body as string;
    expect(body).toContain('Past day (Session key id_');
    expect(body).toContain('Tokens: 1200');
    expect(body).toContain('Records: 14');
    expect(body).toContain('Issues: 2');
    expect(body).toContain('32-bit hash');
    expect(body).toContain('do not sum');
    await authorized.close();
  });

  it('defaults minimumLogLevel to info in production and debug in named environments', async () => {
    const prod = fixture();
    expect(createPoTelemetry).toHaveBeenCalledWith(expect.objectContaining({ minimumLogLevel: 'info' }));
    await prod.close();

    vi.clearAllMocks();
    const dev = fixture(undefined, { env: { PO_ENVIRONMENT: 'dev' } });
    expect(createPoTelemetry).toHaveBeenCalledWith(expect.objectContaining({ minimumLogLevel: 'debug' }));
    await dev.close();
  });

  it('skips payload cloning and debug records when debug is disabled while preserving po.tool_token_sample', async () => {
    telemetry.isLevelEnabled.mockImplementation((level) => level !== 'trace' && level !== 'debug');
    const current = fixture(undefined, { minimumLogLevel: 'info' });
    let getterTouched = false;
    const guardedPayload = new Proxy(
      { messages: [{ role: 'user', content: 'hi' }] },
      {
        ownKeys() {
          getterTouched = true;
          return ['messages'];
        },
        get(target, prop, receiver) {
          getterTouched = true;
          return Reflect.get(target, prop, receiver);
        },
      },
    );

    await current.emit('agent_settled');
    await current.emit('turn_start', { turnIndex: 1, turnId: 'turn-1' });
    await current.emit('tool_execution_start', { toolCallId: 'tool-1', toolName: 'read' });
    await current.emit('before_provider_request', {
      payload: guardedPayload,
      model: { provider: 'openai', id: 'gpt-5' },
    });
    await current.emit('provider_request_observed', {
      payload: guardedPayload,
      model: { provider: 'openai', id: 'gpt-5' },
      laneKind: 'main',
      conversationId: 'conv-1',
      cacheRetention: 'short',
      suffixCount: 0,
      placement: 'tail',
    });

    expect(getterTouched).toBe(false);
    expect(telemetry.recordDebug).not.toHaveBeenCalled();

    await current.emit('turn_end', {
      turnIndex: 1,
      message: {
        role: 'assistant',
        model: 'gpt-5',
        stopReason: 'toolUse',
        usage: { input: 10, output: 5, totalTokens: 15 },
      },
      toolResults: [{ toolName: 'read' }],
    });
    expect(telemetry.recordEvent).toHaveBeenCalledWith(
      'po.tool_token_sample',
      expect.objectContaining({ 'tool.name': 'read', token_attribution: 'toolCallTurn' }),
    );
    await current.close();
  });
});
