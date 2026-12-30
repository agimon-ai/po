import { AsyncLocalStorage } from 'node:async_hooks';

import type { PoHeadlessHook, PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AutoStopDelays } from '../../src/exports';
import { createServerIdleShutdown } from '../../src/services/serverIdleShutdown';

const delays: AutoStopDelays = { cooldownMs: 4_000, recheckMs: 50 };

describe('atomic lifecycle shutdown', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const settle = async (watch: ReturnType<typeof createServerIdleShutdown>, context: PoHeadlessHostService) =>
    watch.hooks
      .find((hook): hook is Extract<PoHeadlessHook, { event: 'agent_settled' }> => hook.event === 'agent_settled')!
      .handle({}, context.context);

  const createContext = (shutdownIfIdle: () => Promise<boolean>) =>
    ({
      context: {
        session: {
          activity: async () => ({ hasPendingMessages: false, isIdle: true }),
          lifecycle: { shutdownIfIdle },
        },
        shutdown: vi.fn(),
      },
    }) as unknown as PoHeadlessHostService;

  it('admits cooldown and retry from the mount, not the expired settle request', async () => {
    vi.useRealTimers();
    const caller = new AsyncLocalStorage<string>();
    const admissions: Array<string | undefined> = [];
    const shutdownIfIdle = vi.fn(async () => true);
    const context = createContext(shutdownIfIdle);
    const work = vi.fn().mockReturnValueOnce({ active: true }).mockReturnValue({ active: false });
    const watch = caller.run('mount', () =>
      createServerIdleShutdown(
        {
          runExit(program) {
            admissions.push(caller.getStore());
            return Effect.runPromiseExit(program);
          },
        },
        context,
        work,
        { ...delays, cooldownMs: 1 },
      ),
    );
    try {
      await caller.run('request', () => settle(watch, context));
      await vi.waitFor(() => expect(shutdownIfIdle).toHaveBeenCalledTimes(1));
      expect(admissions).toEqual(['request', 'mount', 'mount']);
    } finally {
      watch.dispose();
    }
  });

  it('does not bypass generation retirement when the timer is denied admission', async () => {
    const shutdownIfIdle = vi.fn(async () => true);
    const context = createContext(shutdownIfIdle);
    let retired = false;
    const watch = createServerIdleShutdown(
      {
        runExit(program) {
          if (retired) return Promise.reject(new Error('retired'));
          return Effect.runPromiseExit(program);
        },
      },
      context,
      undefined,
      delays,
    );
    await settle(watch, context);
    retired = true;
    await vi.advanceTimersByTimeAsync(delays.cooldownMs);
    expect(shutdownIfIdle).not.toHaveBeenCalled();
    expect(context.context.shutdown).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    watch.dispose();
  });

  it('asks the session lifecycle to shut down instead of the raw host shutdown', async () => {
    const shutdownIfIdle = vi.fn(async () => true);
    const context = createContext(shutdownIfIdle);
    const diagnostics = { waiting: vi.fn(), stoodDown: vi.fn(), shutdownRequested: vi.fn(), reset: vi.fn() };
    const watch = createServerIdleShutdown({ runExit: Effect.runPromiseExit }, context, undefined, delays, diagnostics);
    await settle(watch, context);
    await vi.advanceTimersByTimeAsync(delays.cooldownMs);
    expect(shutdownIfIdle).toHaveBeenCalledTimes(1);
    expect(context.context.shutdown).not.toHaveBeenCalled();
    expect(diagnostics.shutdownRequested).toHaveBeenCalledTimes(1);
  });

  it('stands down when the lifecycle refuses because work raced the recheck', async () => {
    const shutdownIfIdle = vi.fn(async () => false);
    const context = createContext(shutdownIfIdle);
    const diagnostics = { waiting: vi.fn(), stoodDown: vi.fn(), shutdownRequested: vi.fn(), reset: vi.fn() };
    const watch = createServerIdleShutdown({ runExit: Effect.runPromiseExit }, context, undefined, delays, diagnostics);
    await settle(watch, context);
    await vi.advanceTimersByTimeAsync(delays.cooldownMs * 3);
    expect(shutdownIfIdle).toHaveBeenCalledTimes(1);
    expect(context.context.shutdown).not.toHaveBeenCalled();
    expect(diagnostics.stoodDown).toHaveBeenCalledTimes(1);
    expect(diagnostics.shutdownRequested).not.toHaveBeenCalled();
  });
});

describe('session_tree phase handling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const getHook = <E extends PoHeadlessHook['event']>(watch: ReturnType<typeof createServerIdleShutdown>, event: E) =>
    watch.hooks.find((hook): hook is Extract<PoHeadlessHook, { event: E }> => hook.event === event)!;

  const createContext = (
    shutdownIfIdle: () => Promise<boolean>,
    activity: () => Promise<{ hasPendingMessages: boolean; isIdle: boolean }> = async () => ({
      hasPendingMessages: false,
      isIdle: true,
    }),
  ) =>
    ({
      context: {
        session: {
          activity,
          lifecycle: { shutdownIfIdle },
        },
        shutdown: vi.fn(),
      },
    }) as unknown as PoHeadlessHostService;

  it.each(['completed', 'aborted', 'failed', undefined] as const)(
    'pauses idle watch on started without rechecking and resumes on %s',
    async (terminalStatus) => {
      const activity = vi.fn(async () => ({ hasPendingMessages: false, isIdle: true }));
      const shutdownIfIdle = vi.fn(async () => true);
      const context = createContext(shutdownIfIdle, activity);
      const watch = createServerIdleShutdown({ runExit: Effect.runPromiseExit }, context, undefined, delays);
      try {
        await getHook(watch, 'agent_settled').handle({}, context.context);
        expect(activity).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(1);

        await getHook(watch, 'session_tree').handle({ status: 'started' }, context.context);
        expect(vi.getTimerCount()).toBe(0);
        expect(activity).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(delays.cooldownMs * 3);
        expect(shutdownIfIdle).not.toHaveBeenCalled();
        expect(activity).toHaveBeenCalledTimes(1);

        const terminalEvent = terminalStatus === undefined ? {} : { status: terminalStatus };
        await getHook(watch, 'session_tree').handle(terminalEvent, context.context);
        expect(activity).toHaveBeenCalledTimes(2);
        expect(shutdownIfIdle).toHaveBeenCalledTimes(1);
      } finally {
        watch.dispose();
      }
    },
  );

  it('preserves watch intent across repeated started events', async () => {
    const activity = vi.fn(async () => ({ hasPendingMessages: false, isIdle: true }));
    const shutdownIfIdle = vi.fn(async () => true);
    const context = createContext(shutdownIfIdle, activity);
    const watch = createServerIdleShutdown({ runExit: Effect.runPromiseExit }, context, undefined, delays);
    try {
      await getHook(watch, 'agent_settled').handle({}, context.context);
      await getHook(watch, 'session_tree').handle({ status: 'started' }, context.context);
      await getHook(watch, 'session_tree').handle({ status: 'started' }, context.context);
      expect(vi.getTimerCount()).toBe(0);
      expect(activity).toHaveBeenCalledTimes(1);

      await getHook(watch, 'session_tree').handle({ status: 'completed' }, context.context);
      expect(activity).toHaveBeenCalledTimes(2);
      expect(shutdownIfIdle).toHaveBeenCalledTimes(1);
    } finally {
      watch.dispose();
    }
  });

  it.each(['agent_start', 'session_shutdown'] as const)(
    'does not restore watch intent on terminal session_tree after %s during navigation',
    async (interruptEvent) => {
      const activity = vi.fn(async () => ({ hasPendingMessages: false, isIdle: true }));
      const shutdownIfIdle = vi.fn(async () => true);
      const context = createContext(shutdownIfIdle, activity);
      const watch = createServerIdleShutdown({ runExit: Effect.runPromiseExit }, context, undefined, delays);
      try {
        await getHook(watch, 'agent_settled').handle({}, context.context);
        await getHook(watch, 'session_tree').handle({ status: 'started' }, context.context);
        await getHook(watch, interruptEvent).handle({}, context.context);
        await getHook(watch, 'session_tree').handle({ status: 'completed' }, context.context);
        expect(activity).toHaveBeenCalledTimes(1);
        expect(shutdownIfIdle).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        watch.dispose();
      }
    },
  );

  it('does not start watching on session_tree when not previously watching', async () => {
    const activity = vi.fn(async () => ({ hasPendingMessages: false, isIdle: true }));
    const shutdownIfIdle = vi.fn(async () => true);
    const context = createContext(shutdownIfIdle, activity);
    const watch = createServerIdleShutdown({ runExit: Effect.runPromiseExit }, context, undefined, delays);
    try {
      await getHook(watch, 'session_tree').handle({ status: 'started' }, context.context);
      await getHook(watch, 'session_tree').handle({ status: 'completed' }, context.context);
      expect(activity).not.toHaveBeenCalled();
      expect(shutdownIfIdle).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      watch.dispose();
    }
  });
});
