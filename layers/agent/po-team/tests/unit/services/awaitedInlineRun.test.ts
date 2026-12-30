import { AsyncLocalStorage } from 'node:async_hooks';

import type {
  PoChildSessionEvent,
  PoChildSessionHandle,
  PoChildSessionRequest,
  PoChildSessionService,
} from '@agimon-ai/po-core/childSession';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { TeamInlineRunEvent } from '@agimon-ai/po-session/delegation';
import { describe, expect, it, vi } from 'vitest';

import { AsyncJobTracker } from '../../../src/services/asyncJobTracker';
import { createAwaitedInlineRunner } from '../../../src/services/awaitedInlineRun';
import { NativeRunCoordinator } from '../../../src/services/nativeRunCoordinator';
import { createSessionScope } from '../../../src/services/sessionPaths';
import type { SpawnPlanRequest } from '../../../src/services/spawnPlan';

function fixture(
  observe?: (event: TeamInlineRunEvent) => void,
  previousRun?: (sessionId: string, promptHash: string) => string | undefined,
  sha256Hex?: (text: string) => Promise<string>,
  recordResult?: NonNullable<Parameters<typeof createAwaitedInlineRunner>[0]['recordResult']>,
) {
  const events: TeamInlineRunEvent[] = [];
  const tracker = new AsyncJobTracker();
  const listeners = new Set<(event: PoChildSessionEvent) => void>();
  const requests: SpawnPlanRequest[] = [];
  const markedReported = vi.fn(async () => undefined);
  const deliver = vi.fn(async () => true);
  let runId = '';
  let terminalAtStart = false;
  let cleanup: Promise<void> = Promise.resolve();
  const emit = (state: PoChildSessionEvent['state'], message: string) => {
    for (const listener of listeners) listener({ runId, state, timestamp: 20, message });
  };
  const handle: PoChildSessionHandle = {
    get runId() {
      return runId;
    },
    state: () => 'running',
    subscribe(listener) {
      listeners.add(listener);
      listener({
        runId,
        state: terminalAtStart ? 'completed' : 'running',
        timestamp: 10,
        ...(terminalAtStart ? { message: 'immediate final text' } : {}),
      });
      return () => listeners.delete(listener);
    },
    steer: vi.fn(async () => undefined),
    stop: vi.fn(async (reason?: string) => {
      await cleanup;
      emit('stopped', reason ?? 'stopped');
    }),
    dispose: vi.fn(async () => undefined),
  };
  const service: PoChildSessionService = {
    start: vi.fn(async (_request: PoChildSessionRequest) => handle),
    resume: vi.fn(async (resumed: string) => {
      runId = resumed;
      return handle;
    }),
    get: () => handle,
    reported: vi.fn<NonNullable<PoChildSessionService['reported']>>(async () => undefined),
    close: async () => undefined,
    markReported: markedReported,
    readTranscriptPage: vi.fn(async () => ({
      entries: [
        {
          type: 'message',
          timestamp: 1,
          message: { role: 'assistant', content: [{ type: 'text', text: 'half done' }] },
        },
      ],
      startCursor: null,
      endCursor: null,
      olderCursor: null,
      newerCursor: null,
      generation: 0,
      revision: 0,
      context: [],
    })),
  };
  const coordinator = new NativeRunCoordinator({ get: () => service }, tracker, {
    deliver,
    attachHost: () => undefined,
    dispose: () => undefined,
  });
  const planner = {
    spawn: vi.fn(async (request: SpawnPlanRequest) => {
      requests.push(request);
      runId = request.preallocatedRunIds![0]!;
      await coordinator.start(
        'parent',
        {
          runId,
          parentSessionId: 'parent',
          agent: 'inline',
          task: request.single!.task!,
          cwd: '/tmp',
          scope: request.sessionScope,
          source: { kind: 'fresh' },
          environment: {},
        },
        { identity: 'inline-1', inline: true, awaited: true },
        request.signal,
      );
      return { outcomes: [{ runId, agent: 'inline', task: request.single!.task!, childIndex: 0 }] };
    }),
  };
  const execution = {
    sessionId: 'parent',
    cwd: '/tmp',
    environment: {},
    selection: {},
    model: { id: 'model', provider: 'provider' },
  } as unknown as PoHeadlessExecutionContext;
  const warn = vi.fn();
  const runner = createAwaitedInlineRunner({
    warn,
    ...(sha256Hex ? { sha256Hex } : {}),
    execution,
    coordinator,
    planner,
    config: {},
    emit: (event) => {
      events.push(event);
      observe?.(event);
    },
    ...(previousRun ? { previousRun } : {}),
    ...(recordResult ? { recordResult } : {}),
  });
  return {
    runner,
    warn,
    subscribed: () => vi.waitFor(() => expect(listeners.size).toBe(1), { interval: 1 }),
    events,
    coordinator,
    planner,
    service,
    requests,
    tracker,
    markedReported,
    deliver,
    handle,
    emit,
    immediate: () => {
      terminalAtStart = true;
    },
    cleanup: (pending: Promise<void>) => {
      cleanup = pending;
    },
  };
}
const input = { systemPrompt: 'Write evidence', task: 'Review asset', model: 'provider/model:high' };
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('awaited inline runs', () => {
  it('records each finished leg for history under a fresh invocation and never fails the run', async () => {
    const recorded: unknown[] = [];
    const f = fixture(undefined, undefined, undefined, async (leg) => {
      recorded.push(leg);
    });
    f.immediate();
    const result = await f.runner.run(input, new AbortController().signal);
    expect(recorded).toEqual([
      {
        runId: result.runId,
        invocationId: expect.stringMatching(/^[0-9a-f-]{36}$/u),
        status: 'completed',
        task: 'Review asset',
        output: 'immediate final text',
        resumed: false,
      },
    ]);
    const failing = fixture(undefined, undefined, undefined, async () => {
      throw new Error('disk full');
    });
    failing.immediate();
    const kept = await failing.runner.run(input, new AbortController().signal);
    expect(kept).toMatchObject({ status: 'completed', output: 'immediate final text' });
    expect(failing.warn).toHaveBeenCalledWith(expect.stringContaining('disk full'));
  });

  it.each([
    [undefined, '4e50d1e3669a2a8699481bfb46e951abce43237db37d4a8a4703b4dcb1b01d9b'],
    ['model', 'c8a6ef963fee5997708d5d2ebbb4b869c9b89e43f5d919843f625d80c5cfba41'],
  ])('keeps the prompt identity for model %s', async (model, hash) => {
    const previous = vi.fn(() => undefined);
    const f = fixture(undefined, previous);
    f.immediate();
    await f.runner.run({ systemPrompt: ' sys ', task: '🌍', model }, new AbortController().signal);
    expect(previous).toHaveBeenCalledWith('parent', hash);
    expect(f.events[0]?.promptHash).toBe(hash);
  });

  it('does not resume or launch after cancellation during the digest', async () => {
    const controller = new AbortController();
    const previous = vi.fn(() => undefined);
    const digest = vi.fn(async () => {
      controller.abort();
      return 'hash';
    });
    const f = fixture(undefined, previous, digest);
    await expect(f.runner.run(input, controller.signal)).resolves.toMatchObject({ status: 'stopped' });
    expect(digest).toHaveBeenCalledWith('["Write evidence","Review asset","provider/model:high"]');
    expect(previous).not.toHaveBeenCalled();
    expect(f.planner.spawn).not.toHaveBeenCalled();
  });

  it('registers before a synchronous completion, returns final text and silently acknowledges it', async () => {
    const f = fixture();
    f.immediate();
    const result = await f.runner.run(input, new AbortController().signal);
    expect(result).toEqual({ runId: expect.any(String), status: 'completed', output: 'immediate final text' });
    expect(f.events).toEqual([
      { sessionId: 'parent', runId: result.runId, status: 'running', promptHash: expect.any(String) },
      { sessionId: 'parent', runId: result.runId, status: 'completed' },
    ]);
    expect(f.markedReported).toHaveBeenCalledWith(result.runId);
    expect(f.deliver).not.toHaveBeenCalled();
    expect(f.requests[0]).toMatchObject({ awaitedInline: true, single: { model: 'provider/model:high' } });
    expect(f.requests[0]!.single!.inlineAgent!.systemPrompt).toContain(
      'Never record workflow complete, fix, or fail decisions',
    );
    expect(f.requests[0]).not.toHaveProperty('parentForkSource');
  });

  it('awaits real completion and resolves provider errors as data', async () => {
    const f = fixture();
    let settled = false;
    const result = f.runner.run(input, new AbortController().signal).then((value) => {
      settled = true;
      return value;
    });
    await f.subscribed();
    expect(settled).toBe(false);
    expect(f.events).toEqual([
      { sessionId: 'parent', runId: expect.any(String), status: 'running', promptHash: expect.any(String) },
    ]);
    f.emit('failed', 'provider unavailable');
    await expect(result).resolves.toMatchObject({ status: 'failed', output: '', error: 'provider unavailable' });
    expect(f.events.map((event) => event.status)).toEqual(['running', 'failed']);
    expect(f.deliver).not.toHaveBeenCalled();
  });

  it.each(['abort', 'timeout', 'close'] as const)('%s waits for child cleanup and acknowledgement', async (mode) => {
    const f = fixture();
    const controller = new AbortController();
    let release!: () => void;
    f.cleanup(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    let settled = false;
    const result = f.runner
      .run({ ...input, timeoutMs: mode === 'timeout' ? 20 : 10000 }, controller.signal)
      .then((value) => {
        settled = true;
        return value;
      });
    await f.subscribed();
    let closing: Promise<void> | undefined;
    if (mode === 'close') closing = f.runner.close();
    else if (mode === 'abort') controller.abort(new Error('cancelled by parent'));
    else await new Promise((resolve) => setTimeout(resolve, 40));
    await tick();
    expect(f.handle.stop).toHaveBeenCalledOnce();
    expect(settled).toBe(false);
    expect(f.markedReported).not.toHaveBeenCalled();
    expect(f.events.map((event) => event.status)).toEqual(['running']);
    release();
    await expect(result).resolves.toMatchObject({ status: 'stopped' });
    await closing;
    expect(f.events.map((event) => event.status)).toEqual(['running', 'stopped']);
    expect(f.markedReported).toHaveBeenCalledOnce();
    expect(f.deliver).not.toHaveBeenCalled();
  });

  it('warns before the deadline, then returns the work so far and how to resume', async () => {
    const f = fixture();
    const result = await f.runner.run({ ...input, timeoutMs: 40 }, new AbortController().signal);
    expect(f.handle.steer).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('will time out'),
        sender: { kind: 'system', name: 'Po' },
      }),
      undefined,
    );
    expect(result).toMatchObject({
      status: 'stopped',
      error: expect.stringContaining(`team.run({ resumeRunId: "${result.runId}", task: "<next step>" })`),
      output: expect.stringContaining('half done'),
    });
  });

  it('warns when sending the deadline warning fails without disrupting timeout handling', async () => {
    const f = fixture();
    vi.mocked(f.handle.steer).mockRejectedValueOnce(new Error('steer unavailable'));
    const result = await f.runner.run({ ...input, timeoutMs: 40 }, new AbortController().signal);
    expect(result).toMatchObject({ status: 'stopped' });
    expect(f.warn).toHaveBeenCalledWith(
      `Could not send deadline warning to inline run '${result.runId}': steer unavailable`,
    );
  });
  it('still warns before the deadline when the spawn was slow', async () => {
    const f = fixture();
    const spawn = f.planner.spawn.getMockImplementation()!;
    // 200ms deadline warns 66ms early; a 150ms spawn used to push the warning to 284ms, past the deadline.
    f.planner.spawn.mockImplementationOnce(async (request) => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      return spawn(request);
    });
    const result = await f.runner.run({ ...input, timeoutMs: 200 }, new AbortController().signal);
    expect(f.handle.steer).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining('will time out') }),
      undefined,
    );
    expect(result).toMatchObject({ status: 'stopped' });
  });
  it('does not start after cancellation and returns launch failures instead of rejecting', async () => {
    const f = fixture();
    const controller = new AbortController();
    controller.abort(new Error('already cancelled'));
    await expect(f.runner.run(input, controller.signal)).resolves.toMatchObject({
      status: 'stopped',
      error: 'already cancelled',
    });
    expect(f.planner.spawn).not.toHaveBeenCalled();
    expect(f.events).toEqual([]);
    f.planner.spawn.mockRejectedValueOnce(new Error('admission unavailable'));
    await expect(f.runner.run(input, new AbortController().signal)).resolves.toMatchObject({
      status: 'failed',
      error: 'admission unavailable',
    });
    expect(f.events).toEqual([
      { sessionId: 'parent', runId: expect.any(String), status: 'running', promptHash: expect.any(String) },
      { sessionId: 'parent', runId: f.events[0]!.runId, status: 'failed' },
    ]);
  });

  it('observes the preallocated run before launch in the caller async context', async () => {
    const context = new AsyncLocalStorage<string>();
    const owners: (string | undefined)[] = [];
    const f = fixture(() => {
      owners.push(context.getStore());
    });
    f.planner.spawn.mockImplementationOnce(async (request) => {
      expect(f.events).toEqual([
        {
          sessionId: 'parent',
          runId: request.preallocatedRunIds![0],
          status: 'running',
          promptHash: expect.any(String),
        },
      ]);
      throw new Error('launch denied');
    });
    await context.run('phase-1', () => f.runner.run(input, new AbortController().signal));
    expect(owners).toEqual(['phase-1', 'phase-1']);
  });

  it('does not let throwing observers strand the child or its completion acknowledgement', async () => {
    const f = fixture(() => {
      throw new Error('observer unavailable');
    });
    f.warn.mockImplementationOnce(() => {
      throw new Error('sink unavailable');
    });
    f.immediate();
    await expect(f.runner.run(input, new AbortController().signal)).resolves.toMatchObject({ status: 'completed' });
    expect(f.markedReported).toHaveBeenCalledOnce();
    expect(f.events.map((event) => event.status)).toEqual(['running', 'completed']);
    expect(f.warn).toHaveBeenCalledWith('Inline run observer failed: observer unavailable');
    await f.runner.close();
  });

  it('continues the run a rerun workflow step started for the same ask, and starts fresh when it cannot', async () => {
    const previousRun = vi.fn((_sessionId: string, _promptHash: string): string | undefined => 'run-earlier');
    const f = fixture(undefined, previousRun);
    // The earlier run is one this session lists, as it does after a restart abandons it.
    f.tracker.upsertNative('parent', createSessionScope('parent'), {
      runId: 'run-earlier',
      agent: 'inline',
      identity: 'inline-1',
      inline: true,
      task: input.task,
      cwd: '/tmp',
      runtime: 'pi',
      status: 'stopped',
      startedAt: 1,
      updatedAt: 2,
    });
    const resumed = f.runner.run(input, new AbortController().signal);
    await f.subscribed();
    f.emit('completed', 'finished the rest');
    await expect(resumed).resolves.toEqual({ runId: 'run-earlier', status: 'completed', output: 'finished the rest' });
    expect(previousRun).toHaveBeenCalledWith('parent', f.events[0]!.promptHash);
    expect(f.service.resume).toHaveBeenCalledWith(
      'run-earlier',
      {
        text: expect.stringMatching(/running again[\s\S]*Review asset$/u),
        sender: expect.objectContaining({ id: 'main' }),
      },
      // Each resume records its own leg, so its completion is a new report rather than a replay of the first.
      { meta: { identity: 'inline-1', inline: true, awaited: true, delivery: 'silent', leg: expect.any(String) } },
    );
    expect(f.planner.spawn).not.toHaveBeenCalled();
    expect(f.markedReported).toHaveBeenCalledWith('run-earlier');
    expect(f.deliver).not.toHaveBeenCalled();

    // A run the host no longer keeps leaves the call a fresh run.
    vi.mocked(f.service.resume!).mockRejectedValueOnce(new Error('no longer kept'));
    f.immediate();
    const fresh = await f.runner.run(input, new AbortController().signal);
    expect(fresh).toMatchObject({ status: 'completed' });
    expect(fresh.runId).not.toBe('run-earlier');
    expect(f.planner.spawn).toHaveBeenCalledOnce();
    expect(f.warn).toHaveBeenCalledWith("Could not resume inline run 'run-earlier': no longer kept");
  });

  it('resumes a named finished run without its system prompt or the rerun note, also after eviction', async () => {
    const f = fixture();
    // Evicted from the tracker: only the child service still keeps the run.
    vi.mocked(f.service.reported!).mockResolvedValue({
      agent: 'inline',
      state: 'stopped',
      meta: { identity: 'inline-1', inline: true, awaited: true },
    });
    const resumed = f.runner.run({ resumeRunId: 'run-earlier', task: 'Recheck the fix' }, new AbortController().signal);
    await f.subscribed();
    f.emit('completed', 'looks good');
    await expect(resumed).resolves.toEqual({ runId: 'run-earlier', status: 'completed', output: 'looks good' });
    expect(f.service.resume).toHaveBeenCalledWith(
      'run-earlier',
      { text: 'Recheck the fix', sender: expect.objectContaining({ id: 'main' }) },
      { meta: { identity: 'inline-1', inline: true, awaited: true, delivery: 'silent', leg: expect.any(String) } },
    );
    expect(f.planner.spawn).not.toHaveBeenCalled();
  });

  it.each([
    ['an unknown run', undefined, 'No finished team.run'],
    ['a run no longer kept', { agent: 'inline', state: 'completed' as const }, 'no longer kept'],
    [
      'a background run',
      { agent: 'scout', meta: { identity: 'scout-1', inline: true } },
      'team.steer({ id: "run-earlier"',
    ],
  ])('refuses to resume %s and never starts fresh', async (_label, reported, error) => {
    const f = fixture();
    vi.mocked(f.service.reported!).mockResolvedValue(reported);
    await expect(
      f.runner.run({ resumeRunId: 'run-earlier', task: 'Again' }, new AbortController().signal),
    ).resolves.toMatchObject({ status: 'failed', output: '', error: expect.stringContaining(error) });
    expect(f.service.resume).not.toHaveBeenCalled();
    expect(f.planner.spawn).not.toHaveBeenCalled();
  });

  it('refuses a resume when the run fails to resume or the host cannot resume', async () => {
    const f = fixture();
    vi.mocked(f.service.reported!).mockResolvedValue({ meta: { identity: 'inline-1', inline: true, awaited: true } });
    vi.mocked(f.service.resume!).mockRejectedValueOnce(new Error('Run is no longer kept.'));
    await expect(
      f.runner.run({ resumeRunId: 'run-earlier', task: 'Again' }, new AbortController().signal),
    ).resolves.toMatchObject({ status: 'failed', error: expect.stringContaining('could not resume') });
    delete (f.service as { resume?: unknown }).resume;
    await expect(
      f.runner.run({ resumeRunId: 'run-earlier', task: 'Again' }, new AbortController().signal),
    ).resolves.toMatchObject({
      status: 'failed',
      error: 'This host cannot resume finished runs; start a new team.run.',
    });
    expect(f.planner.spawn).not.toHaveBeenCalled();
  });
  it.each([
    null,
    {},
    { ...input, task: ' ' },
    { ...input, systemPrompt: '' },
    { ...input, model: '' },
    { ...input, timeoutMs: 0 },
    { ...input, timeoutMs: Infinity },
    { ...input, timeoutMs: 7200001 },
    { resumeRunId: 'run-1', systemPrompt: 'Again', task: 'Recheck' },
    { resumeRunId: ' ', task: 'Recheck' },
  ])('validates input without starting a child: %j', async (value) => {
    const f = fixture();
    await expect(f.runner.run(value, new AbortController().signal)).resolves.toMatchObject({
      status: 'failed',
      output: '',
      error: expect.any(String),
    });
    expect(f.planner.spawn).not.toHaveBeenCalled();
    expect(f.events).toEqual([]);
  });
});
