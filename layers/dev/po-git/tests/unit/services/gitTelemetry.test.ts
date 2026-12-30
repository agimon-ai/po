import type { PoTelemetry } from '@agimon-ai/po-core/telemetry';
import { sanitizeTelemetryAttributes } from '@agimon-ai/po-core/telemetry';
import { Effect, Tracer } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { PoGitExpectedError } from '../../../src/dataTypes/gitErrors';
import { borrowGitTelemetry, createGitTelemetry } from '../../../src/services/gitTelemetry';

function fakeTelemetry() {
  return {
    recordEvent: vi.fn(async () => undefined),
    recordError: vi.fn(async () => undefined),
    shutdown: vi.fn(async () => undefined),
  };
}

const SECRET = 'https://user:ghp_secret@github.com/acme/repo.git';

describe('po-git telemetry', () => {
  it('does not skip or repeat a failed operation when the borrowed tracer throws', async () => {
    const span = vi.fn(() => {
      throw new Error('Tracer unavailable');
    });
    const tracer = Tracer.make({ span });
    const telemetry = borrowGitTelemetry({
      runExit: (effect) => Effect.runPromiseExit(effect.pipe(Effect.withTracer(tracer))),
    });
    const failure = new Error('reconciliation failed');
    const work = vi.fn(async () => {
      throw failure;
    });
    await expect(telemetry.track('workflow_start', work)).rejects.toBe(failure);
    expect(work).toHaveBeenCalledOnce();
    expect(span).toHaveBeenCalledOnce();
  });
  it('sends only fixed names and codes that survive the sanitizer, never stderr, URLs or tokens', async () => {
    const fake = fakeTelemetry();
    const telemetry = createGitTelemetry({}, fake as unknown as PoTelemetry);
    const authFailure = new PoGitExpectedError({
      code: 'auth_failed',
      detail: `fatal: could not read from ${SECRET}`,
      retryable: false,
      recovery: 'x',
    });

    await telemetry.track('pull', async () => 'ok');
    await expect(
      telemetry.track('push', async () => {
        throw authFailure;
      }),
    ).rejects.toBe(authFailure);
    telemetry.failed('workflow', new Error(SECRET), { 'git.status': 'error' }, 'po.git.reconcile.failed');
    // The workspace root routes the git engine's warnings here instead of console.
    telemetry.failed('engine', undefined, { 'git.status': 'warn' });

    const [[completedEvent, completed]] = fake.recordEvent.mock.calls as unknown as [[string, Record<string, unknown>]];
    expect(completedEvent).toBe('po.git.operation.completed');
    expect(Object.keys(sanitizeTelemetryAttributes(completed)).sort()).toEqual([
      'git.duration_ms',
      'git.operation',
      'git.outcome',
    ]);
    const calls = fake.recordError.mock.calls as unknown as [string, unknown, Record<string, unknown>][];
    expect(calls.map(([event]) => event)).toEqual([
      'po.git.operation.failed',
      'po.git.reconcile.failed',
      'po.git.operation.failed',
    ]);
    expect(sanitizeTelemetryAttributes(calls[2]![2])).toEqual({
      'git.operation': 'engine',
      'git.outcome': 'failed',
      'git.status': 'warn',
      'error.code': 'unexpected',
    });
    expect(sanitizeTelemetryAttributes(calls[0]![2])).toEqual({
      'git.operation': 'push',
      'git.outcome': 'failed',
      'error.code': 'auth_failed',
    });
    expect(sanitizeTelemetryAttributes(calls[1]![2])).toEqual({
      'git.operation': 'workflow',
      'git.outcome': 'failed',
      'git.status': 'error',
      'error.code': 'unexpected',
    });
    const sent = JSON.stringify([
      fake.recordEvent.mock.calls,
      calls.map(([event, , attributes]) => [event, attributes]),
    ]);
    expect(sent).not.toMatch(/ghp_secret|github\.com|fatal/u);
  });

  it('shuts down when its plugin is disposed', () => {
    const fake = fakeTelemetry();
    const lifetime = new AbortController();
    createGitTelemetry({ signal: lifetime.signal }, fake as unknown as PoTelemetry);
    lifetime.abort();
    expect(fake.shutdown).toHaveBeenCalledOnce();
  });
});
