import type { PoTelemetryOptions } from '@agimon-ai/po-core/telemetry';
import { describe, expect, it, vi } from 'vitest';

import {
  aggregateAutonomyWindows,
  type AutonomyObservation,
  type AutonomyWindow,
  createTaskErrorReporter,
  TASK_EVENT,
} from '../src/exports/logSinkTelemetry';

type TelemetryHandle = Awaited<ReturnType<NonNullable<PoTelemetryOptions['telemetryFactory']>>>;

function createTelemetryDouble() {
  const logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    getTraceContext: vi.fn(() => ({})),
    flush: vi.fn(async () => undefined),
    shutdown: vi.fn(async () => undefined),
  };
  const telemetry = {
    backend: 'logsink',
    enabled: true,
    logger,
    flush: vi.fn(async () => undefined),
    shutdown: vi.fn(async () => undefined),
  } as unknown as TelemetryHandle;
  const telemetryFactory = vi.fn(async () => telemetry);
  return { logger, telemetry, telemetryFactory };
}

describe('task telemetry', () => {
  it('records notification failures with safe task metadata', async () => {
    const { logger, telemetryFactory } = createTelemetryDouble();
    const reporter = createTaskErrorReporter({
      cwd: '/workspace',
      env: { AGENT_SESSION_ID: 'agent-session', AGENT_PARENT_SESSION_ID: 'parent-session' },
      telemetryFactory,
    });

    await reporter.recordNotificationError(new Error('private task text'), 42);

    expect(logger.error).toHaveBeenCalledWith(TASK_EVENT.notificationFailed, {
      attributes: {
        'agent.session.id': expect.stringMatching(/^id_[0-9a-f]+$/),
        'agent.parent_session.id': expect.stringMatching(/^id_[0-9a-f]+$/),
        'telemetry.package': '@agimon-ai/po-task',
        'task.id': 42,
        'task.operation': 'completion_notification',
        'error.type': 'Error',
        outcome: 'error',
      },
    });
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('private task text');
  });

  it('deduplicates repeated store failures', async () => {
    const { logger, telemetryFactory } = createTelemetryDouble();
    const reporter = createTaskErrorReporter({ telemetryFactory });
    const error = new Error('unreadable');

    await reporter.recordError(TASK_EVENT.storeReadFailed, error, { 'store.path': '/private/tasks.json' });
    await reporter.recordError(TASK_EVENT.storeReadFailed, error, { 'store.path': '/private/tasks.json' });

    expect(logger.error).toHaveBeenCalledOnce();
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('/private/tasks.json');
  });

  it('reports warnings without throwing when the sink is unavailable', async () => {
    const warn = vi.fn();
    const reporter = createTaskErrorReporter({
      telemetryFactory: vi.fn(async () => {
        throw new Error('sink unavailable');
      }),
      warn,
    });

    await expect(reporter.recordWarning(TASK_EVENT.storeLockTimeout, new Error('lock busy'))).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });

  it('supports fire-and-forget failure reporters', async () => {
    const { logger, telemetryFactory } = createTelemetryDouble();
    const reporter = createTaskErrorReporter({ telemetryFactory });

    await reporter.recordError(TASK_EVENT.toolFailed, new Error('failed'));

    expect(logger.error).toHaveBeenCalledOnce();
  });

  it('records info events without the error framing', async () => {
    const { logger, telemetryFactory } = createTelemetryDouble();
    const reporter = createTaskErrorReporter({ telemetryFactory });

    await reporter.recordEvent(TASK_EVENT.delegationAssigned, { 'task.id': 7 });

    expect(logger.info).toHaveBeenCalledWith(TASK_EVENT.delegationAssigned, {
      attributes: { 'telemetry.package': '@agimon-ai/po-task', 'task.id': 7 },
    });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('does not deduplicate repeated events, so the measurement stays countable', async () => {
    const { logger, telemetryFactory } = createTelemetryDouble();
    const reporter = createTaskErrorReporter({ telemetryFactory });

    await reporter.recordEvent(TASK_EVENT.delegationCompleted, { 'delegation.outcome': 'completed' });
    await reporter.recordEvent(TASK_EVENT.delegationCompleted, { 'delegation.outcome': 'completed' });

    expect(logger.info).toHaveBeenCalledTimes(2);
  });

  it('exports task startup phase and duration without exposing the raw session ID', async () => {
    const { logger, telemetryFactory } = createTelemetryDouble();
    const reporter = createTaskErrorReporter({ telemetryFactory });
    const sessionId = 'private-task-start-session';
    await reporter.recordEvent(TASK_EVENT.sessionStartStep, {
      session_id: sessionId,
      'task.stage': 'sibling_sweep',
      duration_ms: 42,
    });
    const attributes = logger.info.mock.calls[0]![1].attributes as Record<string, unknown>;
    expect(attributes).toMatchObject({ 'task.stage': 'sibling_sweep', duration_ms: 42 });
    expect(attributes.session_id).toBeTypeOf('string');
    expect(attributes.session_id).not.toBe(sessionId);
  });

  it('keeps the delegation measurement attributes and drops path-bearing ones', async () => {
    const { logger, telemetryFactory } = createTelemetryDouble();
    const reporter = createTaskErrorReporter({ telemetryFactory });

    await reporter.recordEvent(TASK_EVENT.delegationAssigned, {
      'task.id': 3,
      'delegation.request_id': 'req-abc',
      'delegation.agent_name': 'worker',
      'delegation.context_present': true,
      'delegation.context_file_count': 2,
      'delegation.context_notes_length': 40,
      'delegation.brief_length': 512,
      // Control: a path-bearing key must never reach the sink.
      'delegation.context_paths': '/Users/someone/secret/a.ts',
    });

    const attributes = logger.info.mock.calls[0]![1].attributes as Record<string, unknown>;
    expect(attributes['delegation.agent_name']).toBe('worker');
    expect(attributes['delegation.context_present']).toBe(true);
    expect(attributes['delegation.context_file_count']).toBe(2);
    expect(attributes['delegation.context_notes_length']).toBe(40);
    expect(attributes['delegation.brief_length']).toBe(512);
    // Hashed rather than passed through, but still stable enough to join on.
    expect(attributes['delegation.request_id']).toBeTypeOf('string');
    expect(attributes['delegation.request_id']).not.toBe('req-abc');
    expect(attributes).not.toHaveProperty('delegation.context_paths');
  });

  it('flushes and shuts down the initialized handle', async () => {
    const { telemetry, telemetryFactory } = createTelemetryDouble();
    const reporter = createTaskErrorReporter({ telemetryFactory });

    await reporter.recordNotificationError(new Error('failed'), 1);
    await reporter.flush();
    await reporter.shutdown();

    expect(telemetry.flush).toHaveBeenCalled();
    expect(telemetry.shutdown).toHaveBeenCalledOnce();
  });
});

describe('matched autonomy windows (synthetic fixtures)', () => {
  const cohort = ['id_00000001'];
  function sample(startMs: number, ...kinds: AutonomyObservation['autonomy.kind'][]): AutonomyWindow {
    return {
      startMs,
      endMs: startMs + 10,
      members: [
        {
          id: cohort[0]!,
          coverage: 'complete',
          events: kinds.map((kind) => ({
            atMs: startMs,
            'autonomy.kind': kind,
            'autonomy.status': 'complete',
            'autonomy.id': 'id_abcdef12',
          })),
        },
      ],
    };
  }
  it('preserves enum and opaque observation attributes through the production sink', async () => {
    const { logger, telemetryFactory } = createTelemetryDouble();
    const reporter = createTaskErrorReporter({ telemetryFactory });
    await reporter.recordEvent(TASK_EVENT.autonomy, {
      'autonomy.kind': 'verified',
      'autonomy.status': 'complete',
      'autonomy.id': 'a'.repeat(64),
    });
    expect(logger.info).toHaveBeenCalledWith(TASK_EVENT.autonomy, {
      attributes: expect.objectContaining({
        'autonomy.kind': 'verified',
        'autonomy.status': 'complete',
        'autonomy.id': expect.stringMatching(/^id_[0-9a-f]{8}$/u),
      }),
    });
  });
  it('deduplicates both windows and exposes countermetrics independently of intervention delta', () => {
    const pre = sample(0, 'completion', 'verified', 'verified', 'status', 'status', 'silent_hold', 'hold');
    const post = sample(
      10,
      'completion',
      'verified',
      'hold',
      'approval_violation',
      'starved',
      'overdue',
      'cloud_wake',
      'cloud_resumed',
      'node_wake',
    );
    expect(aggregateAutonomyWindows(cohort, pre, post)).toMatchObject({
      pre: { verified: 1, interventionsPer100: 100 },
      post: { counts: { approval_violation: 1, starved: 1 }, cloudWakeRate: 1, nodeWakeRate: 0, abandonedOverdue: 1 },
      interventionDelta: -100,
      silentHoldDecreased: true,
    });
  });
  it('does not manufacture a denominator for reopened, unverified or incomplete observations', () => {
    const pre = sample(0, 'completion', 'verified', 'reopened');
    const post = sample(10, 'completion');
    expect(aggregateAutonomyWindows(cohort, pre, post)).toMatchObject({
      pre: { verified: 0 },
      post: { verified: 0 },
      interventionDelta: null,
      silentHoldDecreased: null,
    });
    const partial = sample(10, 'completion', 'verified');
    partial.members[0]!.coverage = 'host_unattested';
    expect(aggregateAutonomyWindows(cohort, pre, partial).post.interventionsPer100).toBeNull();
  });
  it('rejects cohort drift, mismatched durations, overlap, boundary spill and prose', () => {
    const pre = sample(0);
    const post = sample(10, 'nudge');
    for (const bad of [sample(9), { ...post, endMs: 21 }, { ...post, members: [] }])
      expect(() => aggregateAutonomyWindows(cohort, pre, bad)).toThrow();
    const event = post.members[0]!.events[0]!;
    event.atMs = 20;
    expect(() => aggregateAutonomyWindows(cohort, pre, post)).toThrow();
    event.atMs = 11;
    event['autonomy.id'] = 'private task';
    expect(() => aggregateAutonomyWindows(cohort, pre, post)).toThrow();
  });
});
