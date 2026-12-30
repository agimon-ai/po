import type { PoHubSessionCreateRequest } from '@agimon-ai/po-core/hubChannel';
import { Clock, Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it, vi } from 'vitest';

import { createAgentRunService, parseAgentRunInput } from '../../src/services/agentRunner';

const reply = (text: string, stopReason = 'stop', errorMessage?: string) => ({
  type: 'message',
  message: { role: 'assistant', content: [{ type: 'text', text }], stopReason, errorMessage },
});

function harness(
  options: {
    transcript?: unknown[];
    idleAfter?: number;
    pending?: number;
    settled?: Promise<void>;
    clock?: Clock.Clock;
  } = {},
) {
  let reads = 0;
  let pending = options.pending ?? 0;
  const calls: string[] = [];
  const transcripts = new Map<string, unknown[]>([['child-1', options.transcript ?? [reply('done')]]]);
  const sessions = {
    create: vi.fn(async (request: PoHubSessionCreateRequest) => {
      calls.push('create');
      return { sessionId: 'child-1', request } as never;
    }),
    prompt: vi.fn(async () => ({ settled: options.settled ?? Promise.resolve() })),
    readExecutionState: vi.fn(async () => ({ isIdle: ++reads > (options.idleAfter ?? 0), hasPendingMessages: false })),
    readMessages: vi.fn(async (id: string) => [...(transcripts.get(id) ?? [])].reverse() as Record<string, unknown>[]),
    abort: vi.fn(async () => void calls.push('abort')),
    release: vi.fn(async () => void calls.push('release')),
  };
  const approvals = {
    unsettled: vi.fn(async () => (pending-- > 0 ? [{}] : [])),
    abandon: vi.fn(async () => (calls.push('abandon'), 0)),
  };
  const service = createAgentRunService({
    sessionId: 'parent',
    cwd: '/work',
    sessions,
    approvals: () => approvals,
    lifetime: new AbortController().signal,
    pollMs: 1,
    clock: options.clock,
  });
  return { service, sessions, approvals, calls, transcripts };
}

it('validates input at the boundary', () => {
  expect(parseAgentRunInput({ task: 'x', profile: null, domains: [] })).toMatchObject({ profile: null, domains: [] });
  for (const bad of [
    null,
    { task: '' },
    { task: 'x', majorMode: 'a' },
    { task: 'x', extra: 1 },
    { task: 'x', preset: '--evil' },
    { task: 'x', modes: ['a,b'] },
    { task: 'x', profile: 'a\nb' },
    { task: 'x', cwd: 'relative' },
    { task: 'x', timeoutMs: 0 },
  ])
    expect(() => parseAgentRunInput(bad)).toThrow(TypeError);
});

it('runs an unattended child, waits for idle and approvals, then cleans up', async () => {
  const { service, sessions, calls } = harness({ idleAfter: 2, pending: 2 });
  const started = vi.fn();
  const result = await service.run(
    { task: 'do it', preset: 'p', modes: ['m'], profile: null, domains: ['d'] },
    { onStarted: started, requireCodeMode: true },
  );
  expect(result).toEqual({ sessionId: 'child-1', status: 'completed', output: 'done' });
  expect(sessions.create.mock.calls[0]![0]).toMatchObject({
    cwd: '/work',
    parentSessionId: 'parent',
    sessionProvenance: 'workflow',
    interaction: 'unattended',
    requireCodeMode: true,
    selection: { preset: 'p', modes: ['m'], profile: null, domains: ['d'] },
  });
  expect(started).toHaveBeenCalledWith('child-1', expect.stringMatching(/^[0-9a-f]{64}$/));
  expect(calls).toEqual(['create', 'abandon', 'release']);
});

it('reports a rejected code-mode preset before starting or prompting the child', async () => {
  const { service, sessions } = harness();
  sessions.create.mockRejectedValueOnce(new Error('Workflow requires code mode: unavailable exec'));
  const onStarted = vi.fn();
  const result = await service.run({ task: 'inspect' }, { requireCodeMode: true, onStarted });
  expect(result).toMatchObject({ status: 'failed', error: expect.stringContaining('unavailable exec') });
  expect(onStarted).not.toHaveBeenCalled();
  expect(sessions.prompt).not.toHaveBeenCalled();
});

it('returns failures as data', async () => {
  expect(await harness({ transcript: [reply('', 'error', 'boom')] }).service.run({ task: 'x' })).toMatchObject({
    status: 'failed',
    error: 'boom',
  });
  expect(await harness({ transcript: [reply('half', 'toolUse')] }).service.run({ task: 'x' })).toMatchObject({
    status: 'failed',
    error: 'The agent ended without a reply.',
  });
  const fault = Promise.reject(new Error('harness fault'));
  // Prevent an unhandled rejection before the service awaits the original rejected promise.
  void fault.catch(() => undefined);
  const crashed = harness({ settled: fault });
  expect(await crashed.service.run({ task: 'x' })).toMatchObject({ sessionId: 'child-1', error: 'harness fault' });
  expect(crashed.calls).toContain('release');
});

it('times out and stops the child', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const { service, calls } = harness({ settled: new Promise(() => undefined), clock: yield* Clock.Clock });
      const running = service.run({ task: 'x', timeoutMs: 5 });
      yield* Effect.promise(() => vi.waitFor(() => expect(calls).toContain('create')));
      yield* TestClock.adjust(4);
      expect(calls).not.toContain('abort');
      yield* TestClock.adjust(1);
      expect(yield* Effect.promise(() => running)).toMatchObject({
        status: 'failed',
        error: expect.stringMatching(/within 5ms/),
      });
      expect(calls).toEqual(['create', 'abort', 'abandon', 'release']);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

it('releases a child returned after cancellation without starting its prompt', async () => {
  const { service, sessions, calls } = harness();
  const cancel = new AbortController();
  let entered!: () => void;
  const entering = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let finishCreate!: (child: never) => void;
  const created = new Promise<never>((resolve) => {
    finishCreate = resolve;
  });
  sessions.create.mockImplementationOnce(() => {
    calls.push('create');
    entered();
    return created;
  });
  const onStarted = vi.fn();
  const running = service.run({ task: 'x' }, { signal: cancel.signal, onStarted });
  await entering;
  cancel.abort();
  finishCreate({ sessionId: 'child-1' } as never);
  await expect(running).resolves.toMatchObject({ sessionId: 'child-1', status: 'stopped' });
  expect(onStarted).not.toHaveBeenCalled();
  expect(sessions.prompt).not.toHaveBeenCalled();
  expect(calls).toEqual(['create', 'abort', 'abandon', 'release']);
});
