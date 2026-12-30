import { AsyncLocalStorage } from 'node:async_hooks';

import {
  BACKGROUND_RUNNER_DEADLINE_MS,
  PO_BACKGROUND_WORK_CONTRACT,
  type BackgroundWorkItem,
  type PoBackgroundWorkService,
} from '@agimon-ai/po-core/backgroundWork';
import {
  PoHeadlessHost,
  type PoHeadlessExecutionContext,
  type PoHeadlessHook,
  type PoHeadlessHostService,
} from '@agimon-ai/po-core/headless';
import { PoServerScope, type PoServerScopeHost } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Logger, Tracer } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../generated/server';
import { DEFAULT_AUTO_STOP_DELAYS } from '../../src/exports';
import { createServerIdleShutdown } from '../../src/services/serverIdleShutdown';

const scopes: PoServerScope[] = [];

const nodeAsyncContext: NonNullable<PoServerScopeHost['platform']['asyncContext']> = {
  bind: (fn) => AsyncLocalStorage.bind(fn),
  create<T>() {
    const storage = new AsyncLocalStorage<T>();
    return { run: <R>(value: T, fn: () => R) => storage.run(value, fn), current: () => storage.getStore() };
  },
};

async function fixture(
  states: Array<{ hasPendingMessages: boolean; isIdle: boolean }>,
  backgroundWork?: PoBackgroundWorkService,
  logger?: Logger.Logger<unknown, unknown>,
  kind: 'main' | 'workflow' | 'child' = 'child',
) {
  const hooks: PoHeadlessHook[] = [];
  const shutdown = vi.fn();
  const activity = vi.fn(async () => states.shift() ?? { hasPendingMessages: false, isIdle: true });
  const execution = {
    cwd: '/repo',
    repoRoot: '/repo',
    sessionId: 'autostop-test',
    sessionContext:
      kind === 'main'
        ? undefined
        : kind === 'child'
          ? { parentSessionId: 'parent' }
          : { provenance: 'workflow-session' },
    environment: {},
    selection: { preset: 'development', activeLayers: [], domains: [], state: {} },
    client: { notify: vi.fn(), request: vi.fn(), setStatus: vi.fn() },
    session: {
      entries: () => [],
      entriesNewestFirst: async function* () {
        yield* [];
      },
      appendCustomEntry: vi.fn(),
      prompt: vi.fn(),
      abort: vi.fn(),
      compact: vi.fn(),
      activity,
    },
    shutdown,
  } as PoHeadlessExecutionContext;
  const host: PoHeadlessHostService = {
    context: execution,
    forOwner: () => host,
    registerHook: (hook: PoHeadlessHook) => {
      hooks.push(hook);
      return {
        dispose: () => {
          const index = hooks.indexOf(hook);
          if (index >= 0) hooks.splice(index, 1);
        },
      };
    },
  } as unknown as PoHeadlessHostService;
  // A tree of one, as hub-less hosts open the session scope.
  const scope = await PoServerScope.open('session');
  scopes.push(scope);
  await scope.serve({
    host: { scope: 'session' } as PoServerScopeHost['host'],
    platform: {
      asyncContext: nodeAsyncContext,
      env: () => ({ cleanup: async () => {} }),
      ...(logger
        ? {
            telemetry: {
              minimumLogLevel: 'debug',
              logger,
              tracer: Tracer.nativeTracer,
              endpointSource: 'none',
              flush: async () => {},
            },
          }
        : {}),
    } as unknown as PoServerScopeHost['platform'],
  });
  await scope.bind(PoHeadlessHost, host);
  if (backgroundWork) await scope.bind(PO_BACKGROUND_WORK_CONTRACT, backgroundWork);
  await scope.install([serverPlugin]);
  const dispose = async () => {
    await scope.uninstall([serverPlugin.name]);
  };
  const hook = <E extends PoHeadlessHook['event']>(event: E): Extract<PoHeadlessHook, { event: E }> => {
    const found = hooks.find((candidate) => candidate.event === event);
    if (!found) throw new Error(`Missing ${event} hook`);
    return found as Extract<PoHeadlessHook, { event: E }>;
  };
  return { activity, dispose, execution, hook, hooks, scope, shutdown };
}

describe('headless auto-stop activity checks', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }));
  afterEach(async () => {
    for (const scope of scopes.splice(0)) await scope.dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(['main', 'workflow', 'child'] as const)('only arms workflow and child sessions: %s', async (kind) => {
    const test = await fixture([], undefined, undefined, kind);
    await test.hook('agent_settled').handle({}, test.execution);
    await vi.advanceTimersByTimeAsync(5000);
    expect(test.shutdown).toHaveBeenCalledTimes(kind === 'main' ? 0 : 1);
    if (kind === 'main') expect(test.activity).not.toHaveBeenCalled();
  });

  it.each([1, 10, 50])(
    'benchmarks autostop mount/disposal at concurrency %i',
    async (concurrency) => {
      const benchmark = process.env.PO_BENCH === '1';
      const rounds = benchmark ? 20 : 1;
      const samples: number[] = [];
      let calls = 0;
      let active = 0;
      let peak = 0;
      vi.useRealTimers();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const initialHeap = process.memoryUsage().heapUsed;
      let peakHeap = initialHeap;
      let elapsed = 0;
      for (let round = 0; round < rounds; round++) {
        const start = performance.now();
        const results = await Promise.all(
          Array.from({ length: concurrency }, async () => {
            const before = performance.now();
            peak = Math.max(peak, ++active);
            const test = await fixture([]);
            await test.hook('agent_settled').handle({}, test.execution);
            calls += test.activity.mock.calls.length;
            await test.dispose();
            await test.scope.dispose();
            active--;
            samples.push(performance.now() - before);
            return test.hooks.length;
          }),
        );
        elapsed += performance.now() - start;
        peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
        scopes.splice(0);
        expect(vi.getTimerCount()).toBe(0);
        expect(results.every((remaining) => remaining === 0)).toBe(true);
      }
      expect(calls).toBe(samples.length);
      expect(active).toBe(0);
      samples.sort((a, b) => a - b);
      if (benchmark)
        console.log(
          'PO_BENCH ' +
            JSON.stringify({
              name: 'autostop',
              concurrency,
              rounds,
              calls,
              peak,
              remaining: active + vi.getTimerCount(),
              medianMs: samples[Math.ceil(samples.length / 2) - 1],
              p95Ms: samples[Math.ceil(samples.length * 0.95) - 1],
              requestsPerSecond: (samples.length * 1000) / elapsed,
              sampledHeapGrowthBytes: peakHeap - initialHeap,
            }),
        );
    },
    60000,
  );

  it('stands down on a failed recheck and arms again on a fresh settle', async () => {
    const test = await fixture([]);
    await test.hook('agent_settled').handle({}, test.execution);
    test.activity.mockRejectedValueOnce(new Error('unknown activity'));
    await vi.runAllTimersAsync();
    expect(test.shutdown).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await test.hook('agent_settled').handle({}, test.execution);
    await vi.runAllTimersAsync();
    expect(test.shutdown).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending cooldown when the server plugin is disposed', async () => {
    const test = await fixture([{ hasPendingMessages: false, isIdle: true }]);
    await test.hook('agent_settled').handle({}, test.execution);
    expect(vi.getTimerCount()).toBe(1);
    await test.dispose?.();
    expect(vi.getTimerCount()).toBe(0);
    await vi.runAllTimersAsync();
    expect(test.shutdown).not.toHaveBeenCalled();
  });

  it('cancels a scheduled shutdown when a new run starts', async () => {
    const test = await fixture([{ hasPendingMessages: false, isIdle: true }]);
    await test.hook('agent_settled').handle({}, test.execution);
    await test.hook('agent_start').handle({}, test.execution);
    await vi.runAllTimersAsync();
    expect(test.shutdown).not.toHaveBeenCalled();
    await test.dispose?.();
  });

  it('stands down when queued work appears during the cooldown', async () => {
    const logs = vi.fn();
    const test = await fixture(
      [
        { hasPendingMessages: false, isIdle: true },
        { hasPendingMessages: true, isIdle: false },
      ],
      undefined,
      Logger.make(({ message }) => logs(message)),
    );
    await test.hook('agent_settled').handle({}, test.execution);
    await vi.runAllTimersAsync();
    expect(test.shutdown).not.toHaveBeenCalled();
    expect(test.activity).toHaveBeenCalledTimes(2);
    expect(logs).toHaveBeenCalledExactlyOnceWith(['po_autostop.stood_down']);
    await test.dispose?.();
  });

  it('rechecks an active lane and shuts down only after it becomes idle', async () => {
    const test = await fixture([
      { hasPendingMessages: false, isIdle: true },
      { hasPendingMessages: false, isIdle: false },
      { hasPendingMessages: false, isIdle: true },
    ]);
    await test.hook('agent_settled').handle({}, test.execution);
    await vi.runAllTimersAsync();
    expect(test.shutdown).toHaveBeenCalledTimes(1);
    expect(test.activity).toHaveBeenCalledTimes(3);
    await test.dispose?.();
  });

  it('bounds a running-command wait and resets it for a new turn', async () => {
    const backgroundWork = {
      generation: 'deadline-test',
      register: vi.fn(),
      snapshot: () => ({
        items: [{ provider: 'po-runner', id: 'server', sessionId: 'autostop-test', status: 'running' }],
        errors: [],
      }),
    } as unknown as PoBackgroundWorkService;
    const test = await fixture([], backgroundWork);
    const { cooldownMs } = DEFAULT_AUTO_STOP_DELAYS;
    await test.hook('agent_settled').handle({}, test.execution);
    await vi.advanceTimersByTimeAsync(cooldownMs + BACKGROUND_RUNNER_DEADLINE_MS - 1);
    expect(test.shutdown).not.toHaveBeenCalled();
    await test.hook('agent_start').handle({}, test.execution);
    await test.hook('agent_settled').handle({}, test.execution);
    await vi.advanceTimersByTimeAsync(cooldownMs + BACKGROUND_RUNNER_DEADLINE_MS - 1);
    expect(test.shutdown).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(test.shutdown).toHaveBeenCalledTimes(1);
  });

  it.each(['po-runner', 'team-direct-runs', 'po-task'])(
    'retains %s ownership after the running-command deadline',
    async (provider) => {
      let protectedWork = true;
      const backgroundWork = {
        generation: 'protected-deadline-test',
        register: vi.fn(),
        snapshot: () => ({
          items: [
            { provider: 'po-runner', id: 'server', sessionId: 'autostop-test', status: 'running' },
            ...(protectedWork ? [{ provider, id: 'protected', sessionId: 'autostop-test' }] : []),
          ],
          errors: [],
        }),
      } as unknown as PoBackgroundWorkService;
      const test = await fixture([], backgroundWork);
      await test.hook('agent_settled').handle({}, test.execution);
      await vi.advanceTimersByTimeAsync(BACKGROUND_RUNNER_DEADLINE_MS * 2);
      expect(test.shutdown).not.toHaveBeenCalled();
      protectedWork = false;
      await vi.advanceTimersByTimeAsync(DEFAULT_AUTO_STOP_DELAYS.cooldownMs);
      expect(test.shutdown).toHaveBeenCalledTimes(1);
    },
  );

  it('waits for headless runners and agents before shutting down', async () => {
    let items: BackgroundWorkItem[] = [
      { provider: 'po-runner', id: 'runner-1', sessionId: 'autostop-test' },
      { provider: 'team-direct-runs', id: 'agent-1', sessionId: 'autostop-test' },
    ];
    const backgroundWork = {
      generation: 'headless-autostop-test',
      register: vi.fn(),
      snapshot: (sessionId?: string) => ({
        items: items.filter((item) => sessionId === undefined || item.sessionId === sessionId),
        errors: [],
      }),
    } as unknown as PoBackgroundWorkService;
    const test = await fixture([{ hasPendingMessages: false, isIdle: true }], backgroundWork);

    await test.hook('agent_settled').handle({}, test.execution);
    await vi.advanceTimersByTimeAsync(DEFAULT_AUTO_STOP_DELAYS.cooldownMs);
    expect(test.shutdown).not.toHaveBeenCalled();

    items = items.filter((item) => item.provider !== 'po-runner');
    await vi.advanceTimersByTimeAsync(DEFAULT_AUTO_STOP_DELAYS.cooldownMs);
    expect(test.shutdown).not.toHaveBeenCalled();

    items = [];
    await vi.advanceTimersByTimeAsync(DEFAULT_AUTO_STOP_DELAYS.cooldownMs);
    expect(test.shutdown).toHaveBeenCalledTimes(1);
    await test.dispose?.();
  });
  it('defers a session-tree recheck while background work is active', async () => {
    let items: BackgroundWorkItem[] = [{ provider: 'po-runner', id: 'runner-1', sessionId: 'autostop-test' }];
    const backgroundWork = {
      generation: 'headless-autostop-session-tree-test',
      register: vi.fn(),
      snapshot: (sessionId?: string) => ({
        items: items.filter((item) => sessionId === undefined || item.sessionId === sessionId),
        errors: [],
      }),
    } as unknown as PoBackgroundWorkService;
    const test = await fixture(
      [
        { hasPendingMessages: false, isIdle: true },
        { hasPendingMessages: false, isIdle: true },
      ],
      backgroundWork,
    );

    await test.hook('agent_settled').handle({}, test.execution);
    await test.hook('session_tree').handle({}, test.execution);
    expect(test.shutdown).not.toHaveBeenCalled();
    expect(test.activity).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    items = [];
    await vi.advanceTimersByTimeAsync(DEFAULT_AUTO_STOP_DELAYS.cooldownMs);
    expect(test.shutdown).toHaveBeenCalledTimes(1);
    expect(test.activity).toHaveBeenCalledTimes(2);
    await test.dispose?.();
  });

  it('fails closed on unreadable runner snapshots and ignores unrelated workflows', async () => {
    let failure: 'throws' | 'errors' | undefined = 'throws';
    const backgroundWork = {
      generation: 'native-snapshot-failure',
      snapshot: () => {
        if (failure === 'throws') throw new Error('coordinator unavailable');
        return {
          items: [{ provider: 'workflow-mcp', id: 'workflow', sessionId: 'autostop-test' }],
          errors: failure === 'errors' ? [{ provider: 'po-task', message: 'invalid item' }] : [],
        };
      },
    } as unknown as PoBackgroundWorkService;
    const test = await fixture([{ hasPendingMessages: false, isIdle: true }], backgroundWork);
    await test.hook('agent_settled').handle({}, test.execution);
    await vi.advanceTimersByTimeAsync(DEFAULT_AUTO_STOP_DELAYS.cooldownMs);
    expect(test.shutdown).not.toHaveBeenCalled();
    failure = 'errors';
    await vi.advanceTimersByTimeAsync(DEFAULT_AUTO_STOP_DELAYS.cooldownMs);
    expect(test.shutdown).not.toHaveBeenCalled();
    failure = undefined;
    await vi.advanceTimersByTimeAsync(DEFAULT_AUTO_STOP_DELAYS.cooldownMs);
    expect(test.shutdown).toHaveBeenCalledTimes(1);
    await test.dispose?.();
  });

  it.each(['completed', 'failed'])('holds unresolved runner ownership until explicitly %s', async (terminalStatus) => {
    let status: string | undefined = 'running';
    const backgroundWork = {
      generation: 'native-terminal-runner',
      snapshot: () => ({
        items: [{ provider: 'po-runner', id: 'runner', sessionId: 'autostop-test', status }],
        errors: [],
      }),
    } as unknown as PoBackgroundWorkService;
    const test = await fixture([{ hasPendingMessages: false, isIdle: true }], backgroundWork);
    await test.hook('agent_settled').handle({}, test.execution);
    await vi.advanceTimersByTimeAsync(DEFAULT_AUTO_STOP_DELAYS.cooldownMs);
    expect(test.shutdown).not.toHaveBeenCalled();
    status = undefined;
    await vi.advanceTimersByTimeAsync(DEFAULT_AUTO_STOP_DELAYS.cooldownMs);
    expect(test.shutdown).not.toHaveBeenCalled();
    status = terminalStatus;
    await vi.advanceTimersByTimeAsync(DEFAULT_AUTO_STOP_DELAYS.cooldownMs);
    expect(test.shutdown).toHaveBeenCalledTimes(1);
    await test.dispose?.();
  });

  it('does not arm shutdown when work is already queued at settle', async () => {
    const test = await fixture([{ hasPendingMessages: true, isIdle: true }]);
    await test.hook('agent_settled').handle({}, test.execution);
    await vi.runAllTimersAsync();
    expect(test.shutdown).not.toHaveBeenCalled();
    expect(test.activity).toHaveBeenCalledTimes(1);
    await test.dispose?.();
  });

  it('uses authoritative activity when the session tree changes during cooldown', async () => {
    const idle = await fixture([
      { hasPendingMessages: false, isIdle: true },
      { hasPendingMessages: false, isIdle: true },
    ]);
    await idle.hook('agent_settled').handle({}, idle.execution);
    await idle.hook('session_tree').handle({}, idle.execution);
    expect(idle.shutdown).toHaveBeenCalledTimes(1);
    await idle.hook('agent_start').handle({}, idle.execution);
    await idle.dispose?.();

    const queued = await fixture([
      { hasPendingMessages: false, isIdle: true },
      { hasPendingMessages: true, isIdle: false },
    ]);
    await queued.hook('agent_settled').handle({}, queued.execution);
    await queued.hook('session_tree').handle({}, queued.execution);
    await vi.runAllTimersAsync();
    expect(queued.shutdown).not.toHaveBeenCalled();
    await queued.dispose?.();

    const active = await fixture([
      { hasPendingMessages: false, isIdle: true },
      { hasPendingMessages: false, isIdle: false },
    ]);
    await active.hook('agent_settled').handle({}, active.execution);
    await active.hook('session_tree').handle({}, active.execution);
    await active.hook('agent_start').handle({}, active.execution);
    await vi.runAllTimersAsync();
    expect(active.shutdown).not.toHaveBeenCalled();
    await active.dispose?.();
  });
});

describe('native activity fencing', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }));
  afterEach(() => vi.useRealTimers());

  it.each(['agent_start', 'session_shutdown', 'dispose'] as const)(
    'does not re-arm a pending settle after %s',
    async (event) => {
      let resolve!: (state: { hasPendingMessages: boolean; isIdle: boolean }) => void;
      const activity = vi.fn(
        () =>
          new Promise<{ hasPendingMessages: boolean; isIdle: boolean }>((done) => {
            resolve = done;
          }),
      );
      const host = { context: { session: { activity }, shutdown: vi.fn() } } as unknown as PoHeadlessHostService;
      const watch = createServerIdleShutdown({ runExit: Effect.runPromiseExit }, host, undefined, {
        cooldownMs: 20,
        recheckMs: 5,
      });
      const settled = watch.hooks
        .find((hook): hook is Extract<PoHeadlessHook, { event: 'agent_settled' }> => hook.event === 'agent_settled')!
        .handle({}, host.context);
      if (event === 'dispose') watch.dispose();
      else
        await watch.hooks
          .find(
            (hook): hook is Extract<PoHeadlessHook, { event: 'agent_start' | 'session_shutdown' }> =>
              hook.event === event,
          )!
          .handle({}, host.context);
      resolve({ hasPendingMessages: false, isIdle: true });
      await settled;
      expect(vi.getTimerCount()).toBe(0);
      expect(host.context.shutdown).not.toHaveBeenCalled();
      watch.dispose();
    },
  );

  it('defers work admitted while an activity read is pending', async () => {
    let resolve!: (state: { hasPendingMessages: boolean; isIdle: boolean }) => void;
    let active = false;
    const activity = vi
      .fn()
      .mockResolvedValueOnce({ hasPendingMessages: false, isIdle: true })
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
    const host = { context: { session: { activity }, shutdown: vi.fn() } } as unknown as PoHeadlessHostService;
    const watch = createServerIdleShutdown(
      { runExit: Effect.runPromiseExit },
      host,
      () => ({ active, items: [], errors: [] }),
      {
        cooldownMs: 20,
        recheckMs: 5,
      },
    );
    await watch.hooks
      .find((hook): hook is Extract<PoHeadlessHook, { event: 'agent_settled' }> => hook.event === 'agent_settled')!
      .handle({}, host.context);
    await vi.advanceTimersByTimeAsync(20);
    active = true;
    resolve({ hasPendingMessages: false, isIdle: true });
    await Promise.resolve();
    expect(host.context.shutdown).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    watch.dispose();
  });

  it('honours service delays and fences a pending recheck after disposal', async () => {
    let resolve!: (state: { hasPendingMessages: boolean; isIdle: boolean }) => void;
    const activity = vi
      .fn()
      .mockResolvedValueOnce({ hasPendingMessages: false, isIdle: true })
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
    const host = { context: { session: { activity }, shutdown: vi.fn() } } as unknown as PoHeadlessHostService;
    const watch = createServerIdleShutdown({ runExit: Effect.runPromiseExit }, host, undefined, {
      cooldownMs: 20,
      recheckMs: 5,
    });
    await watch.hooks
      .find((hook): hook is Extract<PoHeadlessHook, { event: 'agent_settled' }> => hook.event === 'agent_settled')!
      .handle({}, host.context);
    await vi.advanceTimersByTimeAsync(19);
    expect(activity).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(activity).toHaveBeenCalledTimes(2);
    watch.dispose();
    resolve({ hasPendingMessages: false, isIdle: true });
    await Promise.resolve();
    expect(host.context.shutdown).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('registers autostop hooks with the expected lifecycle stages', async () => {
    const test = await fixture([{ hasPendingMessages: false, isIdle: true }]);
    try {
      expect(test.hook('agent_start').stage).toBeUndefined();
      expect(test.hook('agent_settled').stage).toBe('finalize');
      expect(test.hook('session_shutdown').stage).toBe('prepare');
      expect(test.hook('session_tree').stage).toBe('finalize');
    } finally {
      await test.dispose?.();
    }
  });
});
