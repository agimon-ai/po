import { type BackgroundWorkProvider, holdsSettledSession } from '@agimon-ai/po-core/backgroundWork';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  PO_DELEGATION_ACCEPTED_EVENT,
  PO_DELEGATION_FINISHED_EVENT,
  PO_DELEGATION_STARTED_EVENT,
  PO_DELEGATION_UPDATED_EVENT,
  type DelegationRequest,
} from '../../src/exports/delegationApi';
import type { TrackedAsyncJobsContract } from '../../src/services/asyncJobTracker';
import { createDelegationBridge, type DelegationBridgeDeps } from '../../src/services/delegationBridge';
import { registerDirectRunBackgroundWork } from '../../src/services/directRunBackgroundWork';
import { TEST_SESSION_SCOPE } from '../support/sessionScope';

interface StoredEvent {
  name: unknown;
  payload: unknown;
}

const roots: PoServerScope[] = [];

/**
 * Wait until `request()` has registered its poll subscription.
 *
 * The bridge awaits the parent fork capture before spawning, so how many
 * microtask ticks that takes is an implementation detail. Counting ticks made
 * these tests fail the moment the capture became asynchronous; waiting for the
 * observable state does not.
 */
async function settleUntil(ready: () => unknown): Promise<void> {
  for (let tick = 0; tick < 50 && !ready(); tick += 1) await Promise.resolve();
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.allSettled(roots.splice(0).map((root) => root.dispose()));
});

describe('createDelegationBridge live metrics', () => {
  it('emits metrics on updates and leaves terminal results token-free', async () => {
    let resolveWait: ((value: { reason: 'completed'; elapsedMs: number; runs: [] }) => void) | undefined;
    const job: {
      runId: string;
      status: string;
      startedAt: number;
      updatedAt: number;
      tokens?: number;
      currentTool: string;
      toolCount: number;
    } = {
      runId: 'run-1',
      status: 'running',
      startedAt: 10,
      updatedAt: 20,
      tokens: 0,
      currentTool: 'Read',
      toolCount: 0,
    };
    const jobs = {
      track: () => {},
      get: () => job,
      list: () => [job],
      untrack: () => {},
      reset: () => {},
    } as unknown as TrackedAsyncJobsContract;
    let schedulerSubscription: { run: () => boolean } | undefined;
    const deps: DelegationBridgeDeps = {
      invocation: { runExit: Effect.runPromiseExit },
      planner: {
        spawn: vi.fn(async () => ({
          outcomes: [{ runId: 'run-1', agent: 'worker', task: 'work', childIndex: 0, pid: 1, model: 'p/exact' }],
        })),
      } as never,
      management: {
        stop: () => {},
        status: () => ({ status: { state: 'completed', startedAt: 10, endedAt: 30, summary: 'done' } }),
      } as never,
      waiter: {
        wait: () =>
          new Promise((resolve) => {
            resolveWait = resolve as typeof resolveWait;
          }),
      } as never,
      scheduler: {
        register: (subscription: { run: () => boolean }) => {
          schedulerSubscription = subscription;
          return () => {};
        },
        wake: () => {
          schedulerSubscription?.run();
        },
      } as never,
      tracker: { forSession: () => jobs } as never,
      loadConfig: () => ({}) as never,
    };
    const bridge = createDelegationBridge(deps);
    const ctx = await PoServerScope.open('session');
    roots.push(ctx);
    const events: StoredEvent[] = [];
    ctx.on(PO_DELEGATION_ACCEPTED_EVENT, (payload) => {
      events.push({ name: PO_DELEGATION_ACCEPTED_EVENT, payload });
    });
    ctx.on(PO_DELEGATION_UPDATED_EVENT, (payload) => {
      events.push({ name: PO_DELEGATION_UPDATED_EVENT, payload });
    });
    ctx.on(PO_DELEGATION_FINISHED_EVENT, (payload) => {
      events.push({ name: PO_DELEGATION_FINISHED_EVENT, payload });
    });
    const service = bridge.createService(ctx, {
      sessionId: 'session-1',
      sessionScope: TEST_SESSION_SCOPE,
      availableModels: async () => [],
    });

    const request: DelegationRequest = {
      requestId: 'request-1',
      taskId: 'task-1',
      agent: 'worker',
      prompt: 'work',
      cwd: '/repo',
      strictModel: true,
      model: 'p/exact',
    };
    const pending = service.request(request);
    await settleUntil(() => schedulerSubscription);
    expect(events[0]).toEqual({
      name: PO_DELEGATION_ACCEPTED_EVENT,
      payload: { requestId: 'request-1' },
    });
    schedulerSubscription?.run();
    job.tokens = undefined;
    job.updatedAt = 21;
    schedulerSubscription?.run();
    resolveWait?.({ reason: 'completed', elapsedMs: 20, runs: [] });
    await pending;

    const updates = events.filter((event) => event.name === PO_DELEGATION_UPDATED_EVENT);
    expect(updates).toEqual([
      {
        name: PO_DELEGATION_UPDATED_EVENT,
        payload: {
          requestId: 'request-1',
          runId: 'run-1',
          status: 'running',
          durationMs: expect.any(Number),
          tokens: 0,
          currentTool: 'Read',
          toolCount: 0,
        },
      },
      {
        name: PO_DELEGATION_UPDATED_EVENT,
        payload: {
          requestId: 'request-1',
          runId: 'run-1',
          status: 'running',
          durationMs: expect.any(Number),
          currentTool: 'Read',
          toolCount: 0,
        },
      },
    ]);
    const result = events.find((event) => event.name === PO_DELEGATION_FINISHED_EVENT)?.payload;
    expect(deps.planner.spawn).toHaveBeenCalledWith(
      expect.objectContaining({ single: expect.objectContaining({ strictModel: true, model: 'p/exact' }) }),
      expect.anything(),
    );
    expect(result).toMatchObject({ model: 'p/exact', status: 'completed' });
    expect(result).not.toHaveProperty('tokens');
  });

  it('steers a slow delegation once shortly before its timeout', async () => {
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let resolveWait: ((value: { reason: 'completed'; elapsedMs: number; runs: [] }) => void) | undefined;
    let schedulerSubscription: { run: () => boolean } | undefined;
    const steer = vi.fn().mockResolvedValue({
      requestId: 'steer-1',
      index: 0,
      state: 'delivered',
      message: 'delivered',
    });
    const job = { runId: 'run-1', status: 'running', startedAt: now, updatedAt: now };
    const jobs = {
      track: () => {},
      get: () => job,
      list: () => [job],
      untrack: () => {},
      reset: () => {},
    } as unknown as TrackedAsyncJobsContract;
    const deps: DelegationBridgeDeps = {
      invocation: { runExit: Effect.runPromiseExit },
      planner: {
        spawn: async () => ({ outcomes: [{ runId: 'run-1', agent: 'worker', task: 'work', childIndex: 0, pid: 1 }] }),
      } as never,
      management: {
        steer,
        stop: () => {},
        status: () => ({ status: { state: 'completed', startedAt: 1_000, endedAt: 2_000, summary: 'done' } }),
      } as never,
      waiter: {
        wait: () =>
          new Promise((resolve) => {
            resolveWait = resolve as typeof resolveWait;
          }),
      } as never,
      scheduler: {
        register: (subscription: { run: () => boolean }) => {
          schedulerSubscription = subscription;
          return () => {};
        },
        wake: () => {
          schedulerSubscription?.run();
        },
      } as never,
      tracker: { forSession: () => jobs } as never,
      loadConfig: () => ({}) as never,
    };
    const bridge = createDelegationBridge(deps);
    const ctx = await PoServerScope.open('session');
    roots.push(ctx);
    const service = bridge.createService(ctx, {
      sessionId: 'session-1',
      sessionScope: TEST_SESSION_SCOPE,
      availableModels: async () => [],
    });

    const pending = service.request({
      requestId: 'request-1',
      taskId: 'task-1',
      agent: 'worker',
      prompt: 'work',
      cwd: '/repo',
    });
    await settleUntil(() => schedulerSubscription);
    expect(steer).not.toHaveBeenCalled();

    now = 1_020_999;
    schedulerSubscription?.run();
    expect(steer).not.toHaveBeenCalled();

    now = 1_021_000;
    schedulerSubscription?.run();
    schedulerSubscription?.run();
    await Promise.resolve();

    expect(steer).toHaveBeenCalledOnce();
    expect(steer).toHaveBeenCalledWith('run-1', {
      text: expect.stringMatching(/time out in about 180 seconds.*return verified findings and blockers immediately/i),
      // Po's own deadline notice, so the child's thread does not credit it to a person or the main agent.
      sender: { kind: 'system', name: 'Po' },
    });

    resolveWait?.({ reason: 'completed', elapsedMs: 1_200_000, runs: [] });
    await pending;
  });

  it('returns the work so far and how to resume when a delegation times out', async () => {
    const order: string[] = [];
    const stop = vi.fn(async () => {
      order.push('stop');
      return { requestId: 'stop-1' };
    });
    const readTranscript = vi.fn(async () => {
      order.push('read');
      return [
        { type: 'message', timestamp: 1, message: { role: 'user', content: 'work' } },
        {
          type: 'message',
          timestamp: 2,
          message: { role: 'assistant', content: [{ type: 'text', text: 'Found the bug in a.ts' }] },
        },
      ];
    });
    const job = { runId: 'run-1', status: 'running', startedAt: 1, updatedAt: 1 };
    const deps: DelegationBridgeDeps = {
      invocation: { runExit: Effect.runPromiseExit },
      planner: {
        spawn: async () => ({ outcomes: [{ runId: 'run-1', agent: 'worker', task: 'work', childIndex: 0, pid: 1 }] }),
      } as never,
      management: { stop, steer: vi.fn(), status: () => ({ status: undefined }) } as never,
      waiter: { wait: async () => ({ reason: 'timeout', elapsedMs: 1_200_000, runs: [] }) } as never,
      scheduler: { register: () => () => {}, wake: () => {} } as never,
      tracker: {
        forSession: () =>
          ({ track: () => {}, get: () => job, list: () => [job], untrack: () => {}, reset: () => {} }) as never,
      } as never,
      loadConfig: () => ({}) as never,
      readTranscript,
      canResume: () => true,
    };
    const ctx = await PoServerScope.open('session');
    roots.push(ctx);
    const finished: unknown[] = [];
    ctx.on(PO_DELEGATION_FINISHED_EVENT, (payload) => {
      finished.push(payload);
    });
    const service = createDelegationBridge(deps).createService(ctx, {
      sessionId: 'session-1',
      sessionScope: TEST_SESSION_SCOPE,
      availableModels: async () => [],
    });

    await service.request({ requestId: 'request-1', taskId: 'task-1', agent: 'worker', prompt: 'work', cwd: '/repo' });

    // Stopped before reading, so the transcript holds everything the child did.
    expect(order).toEqual(['stop', 'read']);
    expect(readTranscript).toHaveBeenCalledWith('session-1', 'run-1', expect.any(Number));
    expect(finished).toEqual([
      expect.objectContaining({
        requestId: 'request-1',
        runId: 'run-1',
        status: 'timed_out',
        error: expect.stringContaining('subagent({"action":"steer","id":"run-1"'),
        output: expect.stringContaining('Found the bug in a.ts'),
      }),
    ]);
  });
});

describe('createDelegationBridge fork source', () => {
  const forkDeps = (spawnRequests: Array<Record<string, unknown>>, warning?: string): DelegationBridgeDeps =>
    ({
      invocation: { runExit: Effect.runPromiseExit },
      planner: {
        spawn: async (request: Record<string, unknown>) => {
          spawnRequests.push(request);
          return {
            outcomes: [
              {
                runId: `run-${spawnRequests.length}`,
                agent: 'worker',
                task: 'work',
                childIndex: 0,
                pid: 1,
                ...(warning ? { warning } : {}),
              },
            ],
          };
        },
      },
      management: {
        stop: () => {},
        status: () => ({ status: { state: 'completed', startedAt: 10, endedAt: 30, summary: 'done' } }),
      },
      waiter: { wait: async () => ({ reason: 'completed', elapsedMs: 20, runs: [] }) },
      scheduler: { register: () => () => {}, wake: () => {} },
      tracker: {
        forSession: () =>
          ({
            track: () => {},
            get: () => undefined,
            list: () => [],
            untrack: () => {},
            reset: () => {},
          }) as unknown as TrackedAsyncJobsContract,
      },
      loadConfig: () => ({}),
    }) as never;

  const forkRequest = (requestId: string): DelegationRequest => ({
    requestId,
    taskId: 'task-1',
    agent: 'worker',
    prompt: 'work',
    cwd: '/repo',
    context: 'fork',
  });

  it.each([true, false])('reconciles cancellation with completed=%s and releases a stuck wait', async (completed) => {
    const deps = forkDeps([]);
    const dispose = vi.fn();
    deps.scheduler.register = vi.fn(() => dispose);
    const wait = vi.fn(() => new Promise<never>(() => {}));
    deps.waiter.wait = wait;
    const stop = vi.spyOn(deps.management, 'stop');
    if (!completed) deps.management.status = vi.fn(() => ({ status: undefined })) as never;
    const ctx = await PoServerScope.open('session');
    roots.push(ctx);
    const service = createDelegationBridge(deps).createService(ctx, {
      sessionId: 'session-1',
      sessionScope: TEST_SESSION_SCOPE,
      availableModels: async () => [],
    });
    const requestId = 'race';
    expect(service.cancel({ requestId })).toEqual({ status: 'unknown' });
    const pending = service.request(forkRequest(requestId));
    await settleUntil(() => wait.mock.calls.length);
    expect(service.cancel({ requestId })).toEqual({ status: 'accepted' });
    service.cancel({ requestId });
    await pending;
    const result = service.lookup?.(requestId);
    expect(result).toMatchObject(completed ? { status: 'completed', output: 'done' } : { status: 'cancelled' });
    expect(service.cancel({ requestId })).toEqual({ status: 'settled', result });
    expect(dispose).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledTimes(completed ? 0 : 1);
  });

  it.each(['stop', 'transcript'])('bounds a stalled %s after timeout', async (stalled) => {
    const deps = forkDeps([]);
    deps.management.status = vi.fn(() => ({ status: undefined })) as never;
    const stop = vi.spyOn(deps.management, 'stop');
    if (stalled === 'stop') stop.mockReturnValue(new Promise<never>(() => {}));
    deps.waiter.wait = async () => ({ reason: 'timeout', elapsedMs: 100, runs: [] });
    deps.readTranscript = vi.fn(() => new Promise<never>(() => {}));
    const ctx = await PoServerScope.open('session');
    roots.push(ctx);
    const service = createDelegationBridge(deps).createService(ctx, {
      sessionId: 'session-1',
      sessionScope: TEST_SESSION_SCOPE,
      availableModels: async () => [],
    });
    vi.useFakeTimers();
    try {
      const pending = service.request(forkRequest('timeout'));
      await vi.advanceTimersByTimeAsync(9000);
      expect(service.lookup?.('timeout')).toMatchObject({
        runId: 'run-1',
        status: stalled === 'stop' ? 'failed' : 'timed_out',
      });
      await pending;
      expect(stop).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])('reattaches without dispatch and reconciles synchronous completion=%s', async (completed) => {
    const requests: Record<string, unknown>[] = [];
    const deps = forkDeps(requests);
    if (!completed) deps.management.status = vi.fn(() => ({ status: undefined })) as never;
    const wait = vi.spyOn(deps.waiter, 'wait');
    const stop = vi.spyOn(deps.management, 'stop');
    const bridge = createDelegationBridge(deps);
    const ctx = await PoServerScope.open('session');
    roots.push(ctx);
    const session = { sessionId: 'session-1', sessionScope: TEST_SESSION_SCOPE, availableModels: async () => [] };
    const service = bridge.createService(ctx, session);
    const requestId = 'stored';
    await bridge.restore(ctx, session, requestId, 'child', async () => {
      await service.request(forkRequest(requestId));
      if (!completed) expect(service.cancel({ requestId })).toEqual({ status: 'accepted' });
    });
    if (!completed) await settleUntil(() => service.lookup?.(requestId));
    expect(service.lookup?.(requestId)).toMatchObject({
      runId: 'child',
      status: completed ? 'completed' : 'cancelled',
    });
    expect(service.lookup?.(requestId)).not.toHaveProperty('announced');
    expect(requests).toHaveLength(0);
    expect(wait).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledTimes(completed ? 0 : 1);
  });

  it.each(['shutdown', 'completed', 'failed'] as const)('releases restored progress on %s', async (outcome) => {
    const deps = forkDeps([]);
    let state = 'running';
    deps.management.status = vi.fn(() => ({ status: { state, summary: 'work' } })) as never;
    const dispose = vi.fn();
    deps.scheduler.register = () => dispose;
    const wait = vi.fn(() => new Promise<never>(() => {}));
    deps.waiter.wait = wait;
    const stop = vi.spyOn(deps.management, 'stop').mockImplementation(async () => {
      state = outcome;
      throw new Error('already terminal');
    });
    const bridge = createDelegationBridge(deps);
    const ctx = await PoServerScope.open('session');
    roots.push(ctx);
    const session = { sessionId: 'session-1', sessionScope: TEST_SESSION_SCOPE, availableModels: async () => [] };
    const service = bridge.createService(ctx, session);
    const requestId = 'stored';
    await bridge.restore(ctx, session, requestId, 'child', async () => {});
    await settleUntil(() => wait.mock.calls.length);
    expect(bridge.activeRequestIds()).toEqual([requestId]);
    if (outcome === 'shutdown') {
      bridge.abandonAll();
      await settleUntil(() => dispose.mock.calls.length);
      expect(service.lookup?.(requestId)).toBeUndefined();
      expect(stop).not.toHaveBeenCalled();
    } else {
      expect(service.cancel({ requestId })).toEqual({ status: 'accepted' });
      await settleUntil(() => service.lookup?.(requestId));
      expect(service.lookup?.(requestId)).toMatchObject({ status: outcome, runId: 'child', output: 'work' });
      expect(stop).toHaveBeenCalledOnce();
    }
    expect(bridge.activeRequestIds()).toEqual([]);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('holds replacement through result handoff without pinning replay history', async () => {
    const ctx = await PoServerScope.open('session');
    roots.push(ctx);
    const bridge = createDelegationBridge(forkDeps([]));
    let provider!: BackgroundWorkProvider;
    const update = vi.fn();
    const release = registerDirectRunBackgroundWork(
      {
        generation: 'test',
        register(value) {
          provider = value;
          return { provider: value.provider, generation: 'test', update, dispose: vi.fn() };
        },
        snapshot: () => ({ items: [], errors: [] }),
      },
      'session-1',
      { listBackgroundWork: () => [], subscribe: () => () => {} },
      bridge,
    );
    const held = () =>
      provider.listActiveWork().some((item) => holdsSettledSession({ ...item, provider: provider.provider }));
    const service = bridge.createService(ctx, {
      sessionId: 'session-1',
      sessionScope: TEST_SESSION_SCOPE,
      availableModels: async () => [],
    });
    const handoff = vi.fn();
    ctx.on(PO_DELEGATION_FINISHED_EVENT, ({ requestId }) => {
      handoff(held(), service.lookup?.(requestId));
    });
    const pending = service.request(forkRequest('held'));
    expect(held()).toBe(true);
    await pending;
    expect(handoff).toHaveBeenCalledWith(true, expect.objectContaining({ requestId: 'held' }));
    expect(held()).toBe(false);
    expect(update).toHaveBeenCalledTimes(2);
    release();
    bridge.abandonAll();
    expect(service.lookup?.('held')).toBeUndefined();
    expect(update).toHaveBeenCalledTimes(2);
  });

  it('cancels before dispatch without launching a child', async () => {
    const requests: Record<string, unknown>[] = [];
    const ctx = await PoServerScope.open('session');
    roots.push(ctx);
    const service = createDelegationBridge(forkDeps(requests)).createService(ctx, {
      sessionId: 'session-1',
      sessionScope: TEST_SESSION_SCOPE,
      availableModels: async () => [],
    });
    const pending = service.request(forkRequest('early'));
    expect(service.cancel({ requestId: 'early' })).toEqual({ status: 'accepted' });
    await pending;
    expect(requests).toHaveLength(0);
    expect(service.lookup?.('early')).toMatchObject({ status: 'cancelled' });
  });

  it('does not confirm a rejected asynchronous stop', async () => {
    const deps = forkDeps([]);
    deps.management.status = vi.fn(() => ({ status: undefined })) as never;
    const warn = vi.fn();
    vi.spyOn(deps.management, 'stop').mockRejectedValue(new Error('stop rejected'));
    const ctx = await PoServerScope.open('session');
    roots.push(ctx);
    const finished = vi.fn();
    ctx.on(PO_DELEGATION_FINISHED_EVENT, finished);
    const service = createDelegationBridge({ ...deps, warn }).createService(ctx, {
      sessionId: 'session-1',
      sessionScope: TEST_SESSION_SCOPE,
      availableModels: async () => [],
    });
    ctx.on(PO_DELEGATION_STARTED_EVENT, ({ requestId }) => service.cancel({ requestId }));
    await service.request({ ...forkRequest('request-cancel'), context: undefined });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'Delegation stop failed: cancellation unconfirmed (request request-cancel, run run-1, session session-1).',
    );
    expect(finished).toHaveBeenCalledTimes(1);
    expect(finished.mock.calls[0]?.[0]).toMatchObject({
      status: 'failed',
      runId: 'run-1',
      error: expect.stringContaining('unconfirmed'),
    });
  });

  it('captures the fork source per request instead of reusing a bind-time value', async () => {
    const spawnRequests: Array<Record<string, unknown>> = [];
    const bridge = createDelegationBridge(forkDeps(spawnRequests));
    const ctx = await PoServerScope.open('session');
    roots.push(ctx);
    let current = {
      ok: true as const,
      source: { sessionFile: '/tmp/parent.jsonl', leafId: 'leaf-1' },
    };
    const service = bridge.createService(ctx, {
      sessionId: 'session-1',
      sessionScope: TEST_SESSION_SCOPE,
      availableModels: async () => [],
      captureForkSource: () => current,
    });

    await service.request(forkRequest('request-1'));
    current = {
      ok: true as const,
      source: { sessionFile: '/tmp/parent.jsonl', leafId: 'leaf-2' },
    };
    await service.request(forkRequest('request-2'));

    expect(spawnRequests.map((request) => request.parentLeafId)).toEqual(['leaf-1', 'leaf-2']);
  });

  it.each([false, true])(
    'reports fallback warnings without undoing launch when notification fails=%s',
    async (fails) => {
      const warning = '[fallback] p/preferred is unavailable. Using p/parent.';
      const spawnRequests: Array<Record<string, unknown>> = [];
      const emitWarning = vi.fn();
      const bridge = createDelegationBridge({ ...forkDeps(spawnRequests, warning), warn: emitWarning });
      const ctx = await PoServerScope.open('session');
      roots.push(ctx);
      const reportWarning = vi.fn(async () => {
        if (fails) throw new Error('notification unavailable');
      });
      const service = bridge.createService(ctx, {
        sessionId: 'session-1',
        sessionScope: TEST_SESSION_SCOPE,
        availableModels: async () => [],
        reportWarning,
      });
      await service.request(forkRequest('request-warning'));
      await service.request(forkRequest('request-warning'));
      expect(reportWarning).toHaveBeenCalledExactlyOnceWith(warning);
      expect(spawnRequests).toHaveLength(1);
      expect(emitWarning).toHaveBeenCalledTimes(fails ? 1 : 0);
    },
  );

  it('reads the current planning selection for each delegated launch', async () => {
    const spawnRequests: Array<Record<string, unknown>> = [];
    const bridge = createDelegationBridge(forkDeps(spawnRequests));
    const ctx = await PoServerScope.open('session');
    roots.push(ctx);
    let modes = ['plan'];
    const service = bridge.createService(ctx, {
      sessionId: 'session-1',
      sessionScope: TEST_SESSION_SCOPE,
      availableModels: async () => [],
      environment: { HOME: '/home/test' },
      get parentSelection() {
        return { preset: 'test', activeLayers: [], domains: [], state: { mode: modes } };
      },
    });
    await service.request(forkRequest('request-plan'));
    modes = [];
    await service.request(forkRequest('request-normal'));
    expect(spawnRequests[0]).toMatchObject({
      environment: { HOME: '/home/test' },
      parentSelection: { state: { mode: ['plan'] } },
    });
    expect(spawnRequests[1]).toMatchObject({ parentSelection: { state: { mode: [] } } });
  });

  it('launches internal requests silently while still finishing to the requester', async () => {
    const spawnRequests: Array<Record<string, unknown>> = [];
    const bridge = createDelegationBridge(forkDeps(spawnRequests));
    const ctx = await PoServerScope.open('session');
    roots.push(ctx);
    const finished: unknown[] = [];
    ctx.on(PO_DELEGATION_FINISHED_EVENT, (event) => {
      finished.push(event);
    });
    const service = bridge.createService(ctx, {
      sessionId: 'session-1',
      sessionScope: TEST_SESSION_SCOPE,
      availableModels: async () => [],
    });
    await service.request({ ...forkRequest('request-internal'), internal: true, purpose: 'background-review' });
    await service.request(forkRequest('request-public'));
    expect(spawnRequests[0]).toMatchObject({ silent: true, purpose: 'background-review' });
    expect(spawnRequests[1]).not.toHaveProperty('silent');
    await service.request({ ...forkRequest('request-task'), teamTask: { id: '1', subject: 'work' } });
    expect(spawnRequests[2]).toMatchObject({ silent: true, single: { teamTask: { requestId: 'request-task' } } });
    expect(finished[2]).not.toHaveProperty('announced');
    expect(finished[0]).toMatchObject({ requestId: 'request-internal', status: 'completed', output: 'done' });
    expect(finished[0]).not.toHaveProperty('announced');
    expect(finished).toContainEqual(expect.objectContaining({ requestId: 'request-public', announced: true }));
  });
  it('passes a headless branch through as the native fork source', async () => {
    const spawnRequests: Array<Record<string, unknown>> = [];
    const bridge = createDelegationBridge(forkDeps(spawnRequests));
    const ctx = await PoServerScope.open('session');
    roots.push(ctx);
    const service = bridge.createService(ctx, {
      sessionId: 'session-1',
      sessionScope: TEST_SESSION_SCOPE,
      availableModels: async () => [],
      captureForkSource: () => ({ kind: 'fork' as const, entryId: 'entry-1' }),
    });

    await service.request(forkRequest('request-1'));

    expect(spawnRequests[0]).toMatchObject({ parentForkSource: { kind: 'fork', entryId: 'entry-1' } });
    expect(spawnRequests[0]).not.toHaveProperty('parentSessionFile');
  });

  it('omits the parent lineage when the session cannot produce a fork source', async () => {
    const spawnRequests: Array<Record<string, unknown>> = [];
    const bridge = createDelegationBridge(forkDeps(spawnRequests));
    const ctx = await PoServerScope.open('session');
    roots.push(ctx);
    const service = bridge.createService(ctx, {
      sessionId: 'session-1',
      sessionScope: TEST_SESSION_SCOPE,
      availableModels: async () => [],
      captureForkSource: () => ({ ok: false as const, reason: 'no-leaf' as const }),
    });

    await service.request(forkRequest('request-1'));

    expect(spawnRequests[0]).not.toHaveProperty('parentSessionFile');
    expect(spawnRequests[0]).not.toHaveProperty('parentLeafId');
  });

  it('omits the parent lineage when the session declares no fork capture at all', async () => {
    const spawnRequests: Array<Record<string, unknown>> = [];
    const bridge = createDelegationBridge(forkDeps(spawnRequests));
    const ctx = await PoServerScope.open('session');
    roots.push(ctx);
    const service = bridge.createService(ctx, {
      sessionId: 'session-1',
      sessionScope: TEST_SESSION_SCOPE,
      availableModels: async () => [],
    });

    await service.request(forkRequest('request-1'));

    expect(spawnRequests[0]).not.toHaveProperty('parentSessionFile');
    expect(spawnRequests[0]).not.toHaveProperty('parentLeafId');
  });
});
