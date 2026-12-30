import { expect, it, vi } from 'vitest';

import {
  buildWakeEvaluatorOutcomeEntry,
  createWakeTelemetry,
  sanitizeWakeUsage,
  WAKE_SPAN_NAME,
  WAKE_TELEMETRY_EVENT,
} from '../../../src/services/wakeTelemetry';
import type { WakeEvaluatorOutcome, WakeEvaluatorTelemetryPayload } from '../../../src/services/wakeTelemetry/type';

const OUTCOMES: readonly WakeEvaluatorOutcome[] = [
  'act',
  'no-op',
  'invalid-schema',
  'superseded',
  'timeout',
  'unavailable',
  'aborted',
  'revoked',
];

it('emits text-free po_wake.evaluator telemetry and po.wake-outcome diagnostics for every outcome', async () => {
  const debug = vi.fn();
  const shutdown = vi.fn(async () => undefined);
  const sink = createWakeTelemetry({
    env: { PO_LOG_LEVEL: 'debug' },
    telemetryFactory: async () =>
      ({
        backend: 'logsink',
        enabled: true,
        logger: {
          trace: vi.fn(),
          debug,
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
          fatal: vi.fn(),
          getTraceContext: vi.fn(() => ({})),
          flush: vi.fn(async () => undefined),
          shutdown: vi.fn(async () => undefined),
        },
        flush: vi.fn(async () => undefined),
        shutdown,
      }) as never,
  });

  const leaky = {
    slot: 'routine' as const,
    outcome: 'act' as const,
    durationMs: 1234,
    turnsUsed: 4,
    schemaCorrections: 1,
    freshnessRefreshes: 2,
    usage: {
      inputTokens: 500,
      outputTokens: 120,
      cacheReadTokens: 300,
      cacheWriteTokens: 50,
      totalTokens: 620,
      cost: 0.0042,
      secretNote: 'DO_NOT_LEAK_USAGE',
    },
    prompt: 'DO_NOT_LEAK_PROMPT',
    rawJson: '{"action":"DO_NOT_LEAK_JSON"}',
    reasoning: 'DO_NOT_LEAK_REASONING',
  } as unknown as WakeEvaluatorTelemetryPayload;

  for (const outcome of OUTCOMES) {
    sink.evaluator?.({ ...leaky, outcome });
  }
  await vi.waitFor(() => expect(debug).toHaveBeenCalledTimes(OUTCOMES.length));
  await sink.shutdown();

  expect(debug.mock.calls.map(([name]) => name)).toEqual(OUTCOMES.map(() => WAKE_TELEMETRY_EVENT.evaluator));
  expect(debug.mock.calls[0]?.[1]).toMatchObject({
    attributes: {
      'wake.kind': 'routine',
      'wake.outcome': 'act',
      'wake.duration_ms': 1234,
      'wake.turns_used': 4,
      'wake.schema_corrections': 1,
      'wake.freshness_refreshes': 2,
      'wake.usage.input_tokens': 500,
      'wake.usage.output_tokens': 120,
      'wake.usage.cache_read_tokens': 300,
      'wake.usage.cache_write_tokens': 50,
      'wake.usage.total_tokens': 620,
      'wake.usage.cost': 0.0042,
    },
  });
  const telemetrySerialized = JSON.stringify(debug.mock.calls);
  expect(telemetrySerialized).not.toContain('DO_NOT_LEAK');

  const record = buildWakeEvaluatorOutcomeEntry(leaky, 1_700_000_000_000);
  expect(record).toEqual({
    at: 1_700_000_000_000,
    kind: 'evaluator',
    slot: 'routine',
    status: 'act',
    disposition: 'acted',
    durationMs: 1234,
    turnsUsed: 4,
    schemaCorrections: 1,
    freshnessRefreshes: 2,
    usage: {
      inputTokens: 500,
      outputTokens: 120,
      cacheReadTokens: 300,
      cacheWriteTokens: 50,
      totalTokens: 620,
      cost: 0.0042,
    },
  });
  expect(JSON.stringify(record)).not.toContain('DO_NOT_LEAK');
});

it('separates failed, unknown, skipped and nothing-to-do checks', () => {
  const base = { slot: 'reminder' as const, durationMs: 1, turnsUsed: 0, schemaCorrections: 0, freshnessRefreshes: 0 };
  const dispositions = OUTCOMES.map((outcome) => buildWakeEvaluatorOutcomeEntry({ ...base, outcome }, 1).disposition);
  expect(dispositions).toEqual([
    'acted',
    'nothing-to-do',
    'failed',
    'skipped',
    'failed',
    'unknown',
    'skipped',
    'skipped',
  ]);
  expect(
    buildWakeEvaluatorOutcomeEntry(
      { ...base, outcome: 'unavailable', failureStage: 'provider', failureReason: 'provider_error' },
      1,
    ),
  ).toMatchObject({ disposition: 'failed', failureStage: 'provider', failureReason: 'provider_error' });
});

it('sanitizes usage strictly without fabricating zeros or keeping negative/invalid values', () => {
  expect(sanitizeWakeUsage(undefined)).toBeUndefined();
  expect(sanitizeWakeUsage({})).toBeUndefined();
  expect(
    sanitizeWakeUsage({
      inputTokens: Number.NaN,
      outputTokens: Number.POSITIVE_INFINITY,
      cacheReadTokens: -5,
      cost: -0.01,
    }),
  ).toBeUndefined();
  expect(
    sanitizeWakeUsage({
      inputTokens: 120,
      outputTokens: Number.NaN,
      cacheWriteTokens: -1,
      cost: 0.002,
    }),
  ).toEqual({ inputTokens: 120, cost: 0.002 });
});

it('emits wake.evaluation_id, preserves traceContext, and runs sanitized spans', async () => {
  const debug = vi.fn();
  const spanStarts: Array<{ name: string; attrs: Record<string, unknown>; parent?: unknown }> = [];
  const sink = createWakeTelemetry({
    env: { PO_LOG_LEVEL: 'debug' },
    telemetryFactory: async () =>
      ({
        backend: 'logsink',
        enabled: true,
        logger: {
          trace: vi.fn(),
          debug,
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
          fatal: vi.fn(),
          getTraceContext: vi.fn(() => ({})),
          flush: vi.fn(async () => undefined),
          shutdown: vi.fn(async () => undefined),
        },
        flush: vi.fn(async () => undefined),
        shutdown: vi.fn(async () => undefined),
      }) as never,
  });

  const parentCtx = { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' };
  const result = await sink.runInSpan?.(
    WAKE_SPAN_NAME.cycle,
    {
      'wake.slot': 'routine',
      'wake.evaluation_id': 'eval-req-123',
      'wake.ignored_undefined': undefined,
      'wake.ignored_nan': Number.NaN,
      'wake.ok': true,
    },
    async () => {
      spanStarts.push({ name: WAKE_SPAN_NAME.cycle, attrs: {}, parent: parentCtx });
      sink.evaluator?.({
        slot: 'routine',
        outcome: 'no-op',
        durationMs: 42,
        turnsUsed: 1,
        schemaCorrections: 0,
        freshnessRefreshes: 0,
        evaluationId: 'eval-req-123',
        traceContext: parentCtx,
      });
      sink.delivery({
        slot: 'routine',
        outcome: 'delivered',
        reason: 'due',
        dueCount: 1,
        coveredCount: 0,
        fallbackSuppressed: false,
        evaluationId: 'eval-req-123',
        traceContext: parentCtx,
      });
      return 'done';
    },
    parentCtx,
  );
  expect(result).toBe('done');
  await vi.waitFor(() => expect(debug).toHaveBeenCalledTimes(2));
  await sink.shutdown();

  expect(spanStarts).toHaveLength(1);
  const evalAttrs = debug.mock.calls[0]?.[1]?.attributes as Record<string, unknown>;
  const deliveryAttrs = debug.mock.calls[1]?.[1]?.attributes as Record<string, unknown>;
  expect(evalAttrs).toMatchObject({
    'wake.kind': 'routine',
    'wake.outcome': 'no-op',
  });
  expect(evalAttrs['wake.evaluation_id']).toMatch(/^id_[0-9a-f]+$/);
  expect(evalAttrs['wake.evaluation_id']).not.toBe('eval-req-123');
  expect(deliveryAttrs['wake.evaluation_id']).toBe(evalAttrs['wake.evaluation_id']);
  expect(evalAttrs).not.toHaveProperty('wake.usage.input_tokens');
  expect(evalAttrs).not.toHaveProperty('wake.usage.total_tokens');
  expect(evalAttrs).not.toHaveProperty('traceContext');
  expect(deliveryAttrs).toMatchObject({
    'wake.outcome': 'delivered',
    'wake.reason': 'due',
  });
});
