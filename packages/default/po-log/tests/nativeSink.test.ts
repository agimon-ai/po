import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { NodeTelemetryHandle } from '@agimon-ai/po-logsink/telemetry/node';
import { describe, expect, it, vi } from 'vitest';

import { LogMetricsAggregator } from '../src/services/metrics';
import { createServerTelemetry } from './helpers/telemetryScope';

const execution = {
  sessionId: 'sink-fixture',
  cwd: '/fixture',
  environment: {},
  model: { provider: 'fixture', id: 'model' },
  session: { readModelSettings: async () => ({ thinkingLevel: 'medium' }) },
  client: { notify: vi.fn(), setStatus: vi.fn() },
} as unknown as PoHeadlessExecutionContext;

function exporter() {
  const records: string[] = [];
  const record = (name: string) => {
    records.push(name);
  };
  const sink = {
    backend: 'logsink',
    enabled: true,
    logger: {
      trace: record,
      debug: record,
      info: record,
      warn: record,
      error: record,
      fatal: record,
      getTraceContext: () => ({}),
      flush: vi.fn(async () => {}),
      shutdown: vi.fn(async () => {}),
    },
    flush: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
  } as unknown as NodeTelemetryHandle;
  return { records, sink };
}

describe('native telemetry exporter readiness and degradation', () => {
  it('skips local collection and export when the session opts out', async () => {
    const metrics = new LogMetricsAggregator();
    const telemetryFactory = vi.fn(async () => exporter().sink);
    const runtime = createServerTelemetry({ metrics, telemetryFactory });
    const session = { ...execution, environment: { PO_LOG_DISABLED: '1' } };
    const close = await runtime.activities[0]!.start(session);
    await runtime.hooks
      .find(({ event }) => event === 'tool_execution_end')!
      .handle({ toolCallId: 'test', toolName: 'read', isError: false } as never, session);
    await close();
    expect(metrics.snapshot().toolCalls).toBe(0);
    expect(telemetryFactory).not.toHaveBeenCalled();
  });
  it('orders records behind exporter readiness and drains admitted work on idempotent disposal', async () => {
    const { records, sink } = exporter();
    let release!: (sink: NodeTelemetryHandle) => void;
    const ready = new Promise<NodeTelemetryHandle>((resolve) => {
      release = resolve;
    });
    const metrics = new LogMetricsAggregator();
    const telemetryFactory = vi.fn(async () => ready);
    const runtime = createServerTelemetry({ env: {}, telemetryFactory, metrics });
    const close = await runtime.activities[0]!.start(execution);
    const start = runtime.hooks.find(({ event }) => event === 'session_start')!.handle({} as never, execution);
    const tool = runtime.hooks.find(({ event }) => event === 'tool_execution_end')!;
    const result = tool.handle(
      { toolCallId: 'external-fixture', toolName: 'read', isError: false } as never,
      execution,
    );
    await vi.waitFor(() => expect(telemetryFactory).toHaveBeenCalledOnce());
    expect(records).toEqual([]);
    const closed = close();
    const duplicateClose = close();
    await tool.handle({ toolCallId: 'late', toolName: 'read' } as never, execution);
    release(sink);
    await Promise.all([start, result, closed, duplicateClose]);
    expect(records).toEqual(['po.session.started', 'po.tool_result']);
    expect(metrics.snapshot().toolCalls).toBe(1);
    // One external-tool flush, then the telemetry handle flushes during shutdown.
    expect(sink.flush).toHaveBeenCalledTimes(2);
    expect(sink.shutdown).toHaveBeenCalledOnce();
    expect(telemetryFactory).toHaveBeenCalledWith(expect.objectContaining({ serviceName: 'po', cwd: '/fixture' }));
  });
  it('keeps sanitized in-process metrics with a failed sink and diagnoses degraded startup', async () => {
    const onDiagnostic = vi.fn();
    const metrics = new LogMetricsAggregator();
    const runtime = createServerTelemetry({
      env: {},
      metrics,
      onDiagnostic,
      telemetryFactory: async () => {
        throw new Error('fixture sink unavailable');
      },
    });
    const close = await runtime.activities[0]!.start(execution);
    await expect(
      runtime.hooks.find(({ event }) => event === 'session_start')!.handle({} as never, execution),
    ).resolves.toBeUndefined();
    await runtime.hooks
      .find(({ event }) => event === 'tool_execution_end')!
      .handle({ toolName: 'read', isError: true } as never, execution);
    expect(onDiagnostic).toHaveBeenCalledWith(expect.stringContaining('fixture sink unavailable'));
    expect(metrics.snapshot().failedToolCalls).toBe(1);
    await close();
  });
  it('diagnoses exporter flush/shutdown failures without breaking completion or teardown', async () => {
    const { sink } = exporter();
    vi.mocked(sink.flush).mockRejectedValueOnce(new Error('fixture flush failure'));
    vi.mocked(sink.shutdown).mockRejectedValueOnce(new Error('fixture shutdown failure'));
    const onDiagnostic = vi.fn();
    const runtime = createServerTelemetry({ env: {}, onDiagnostic, telemetryFactory: async () => sink });
    const close = await runtime.activities[0]!.start(execution);
    await expect(
      runtime.hooks.find(({ event }) => event === 'agent_end')!.handle({ messages: [] } as never, execution),
    ).resolves.toBeUndefined();
    await expect(close()).resolves.toBeUndefined();
    expect(onDiagnostic).toHaveBeenCalledWith(expect.stringContaining('fixture flush failure'));
    expect(onDiagnostic).toHaveBeenCalledWith(expect.stringContaining('fixture shutdown failure'));
  });
});
