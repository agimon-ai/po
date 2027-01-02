import migrations from '../../../generated/migrations';
const [migration] = migrations;
import type { PoHubSessionScope, PoHubSessionService } from '@agimon-ai/po-core/hubChannel';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import type { WakeRecovery } from '../../../src/schemas/wakeRecords';
import { createWakeRootValue } from '../../../src/services/wakeRoot';
import { openWakeDeadlines } from './openWakeDeadlines';

it('reads the exact session’s assistant marker and resumes only a live assistant’s mounted wake', async () => {
  let scopes: PoHubSessionScope[] = [];
  const onError = vi.fn();
  const root = createWakeRootValue(() => scopes, onError);
  const recover = vi.fn(async () => undefined);
  const detach = root.attach('session', recover);
  const watcher = vi.fn();
  const unwatch = root.watch('session', watcher);
  const live = { sessionId: 'session', workspaceId: 'workspace', cwd: '/repo', bot: { wakePeriodMs: 7_200_000 } };

  // Watchers hear every change, including a session that is not (or no longer) an assistant.
  root.sessionChanged({ sessionId: 'session', workspaceId: 'workspace' });
  expect(watcher).toHaveBeenCalledOnce();
  expect(recover).not.toHaveBeenCalled();
  unwatch();
  scopes = [live as PoHubSessionScope];
  expect(root.trustedAssistantSession({ sessionId: 'session', workspaceId: 'other' })).toBeUndefined();
  expect(root.trustedAssistantSession({ sessionId: 'session', workspaceId: 'workspace' })).toEqual({
    wakePeriodMs: 7_200_000,
  });
  root.sessionChanged({ sessionId: 'session', workspaceId: 'workspace' });
  expect(watcher).toHaveBeenCalledOnce();
  expect(recover).toHaveBeenCalledTimes(1);

  recover.mockRejectedValueOnce(new Error('profile not ready'));
  root.sessionChanged({ sessionId: 'session', workspaceId: 'workspace' });
  await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());

  // A newer mount replaced this one, so the older detach leaves it alone.
  const newer = vi.fn(async () => undefined);
  root.attach('session', newer);
  detach();
  root.sessionChanged({ sessionId: 'session', workspaceId: 'workspace' });
  expect(newer).toHaveBeenCalledOnce();
});

it('delivers an overdue wake after revival and advances it without waiting for settlement', async () => {
  const db = await createTestPoDb();
  const owner = { sessionId: 'assistant', workspaceId: 'workspace' };
  let scopes: PoHubSessionScope[] = [];
  let onAlarm!: () => Promise<void>;
  const arm = vi.fn(async (_at: number | undefined) => undefined);
  const alarm = {
    arm,
    onAlarm: (handler: () => Promise<void>) => {
      onAlarm = handler;
      return vi.fn();
    },
  };
  const due = vi.fn(async () => ({ nextAt: Date.now() + 3600_000, settled: new Promise<void>(() => undefined) }));
  const store = await openWakeDeadlines(db);
  await store.schedule(owner, 'reminder', Date.now() - 3600_000);
  const [original] = await store.due(Date.now());
  const invocation = { runExit: Effect.runPromiseExit };
  const runExit = vi.spyOn(invocation, 'runExit');
  const sessions = {
    readExecutionState: async () => ({
      isIdle: true,
      hasPendingMessages: false,
      awaitingInput: false,
      pendingApprovalCount: 0,
    }),
    dormant: () => [{ ...owner, name: 'Assistant', bot: {} }],
    revive: vi.fn(async () => {
      scopes = [{ ...owner, cwd: '/repo', bot: {} }];
      root.attach(owner.sessionId, async () => undefined, due);
    }),
  } as unknown as PoHubSessionService;
  const root = createWakeRootValue(
    () => scopes,
    (error) => {
      throw error;
    },
    { store, alarm, sessions, invocation },
    Date.now,
    { awaitDeliveries: true },
  );
  const stop = await root.start();
  try {
    expect(arm).toHaveBeenLastCalledWith(original!.at);
    await Promise.all([onAlarm(), onAlarm()]);
    expect(runExit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ detached: true }));
    expect(sessions.revive).toHaveBeenCalledExactlyOnceWith(owner.sessionId, { automatic: true });
    expect(due).toHaveBeenCalledTimes(1);
    expect(await store.due(Date.now())).toEqual([]);
    expect(await store.current(original!)).toBe(false);
    const next = await store.next();
    await store.complete(original!);
    expect(await store.next()).toBe(next);
    expect(arm).toHaveBeenLastCalledWith(next);
  } finally {
    stop();
    await db.close();
  }
});

it('keeps the same request on a retry and retires it on authoritative deletion', async () => {
  const db = await createTestPoDb();
  const owner = { sessionId: 'assistant', workspaceId: 'workspace' };
  let scopes: PoHubSessionScope[] = [{ ...owner, cwd: '/repo', bot: {} }];
  let onAlarm!: () => Promise<void>;
  const arm = vi.fn(async (_at: number | undefined) => undefined);
  const alarm = {
    arm,
    onAlarm: (handler: () => Promise<void>) => {
      onAlarm = handler;
      return vi.fn();
    },
  };
  const sessions = {
    directoryReady: () => true,
    readExecutionState: async () => ({
      isIdle: true,
      hasPendingMessages: false,
      awaitingInput: false,
      pendingApprovalCount: 0,
    }),
  } as unknown as PoHubSessionService;
  const store = await openWakeDeadlines(db);
  await store.schedule(owner, 'reminder', 1000 - 10);
  const [row] = await store.due(1000);
  const root = createWakeRootValue(
    () => scopes,
    vi.fn(),
    { store, alarm, sessions, invocation: { runExit: Effect.runPromiseExit } },
    () => 1000,
  );
  const stop = await root.start();
  try {
    const due = vi.fn(async () => ({ retry: true as const }));
    root.attach(owner.sessionId, async () => undefined, due);
    await onAlarm();
    expect(await store.current(row!)).toBe(true);
    expect(await store.next()).toBe(61000);
    expect(await store.due(1000)).toEqual([]);
    // Cancel a routine when an ordinary turn starts, without moving the periodic check.
    await root.schedule(owner, 'routine', 1000 + 1);
    await root.cancel(owner, 'routine');
    expect(await store.current(row!)).toBe(true);
    scopes = [];
    await db.database.run(`UPDATE ${migration.prefix}_deadlines SET at = 0`);
    await onAlarm();
    expect(await store.next()).toBeUndefined();
    expect(arm).toHaveBeenLastCalledWith(undefined);
  } finally {
    stop();
    await db.close();
  }
});

it('shares a blocked drain, retries a failed row and stops before dispatching more work', async () => {
  const db = await createTestPoDb();
  const owner = { sessionId: 'assistant', workspaceId: 'workspace' };
  const store = await openWakeDeadlines(db);
  const arm = vi.fn(async (_at: number | undefined) => undefined);
  let fire!: () => Promise<void>;
  const unsubscribe = vi.fn();
  const alarm = {
    arm,
    onAlarm(handler: typeof fire) {
      fire = handler;
      return unsubscribe;
    },
  };
  const onError = vi.fn();
  const root = createWakeRootValue(
    () => [{ ...owner, cwd: '/repo', bot: {} }],
    onError,
    {
      alarm,
      store,
      sessions: {
        readExecutionState: async () => ({
          isIdle: true,
          hasPendingMessages: false,
          awaitingInput: false,
          pendingApprovalCount: 0,
        }),
      } as unknown as PoHubSessionService,
      invocation: { runExit: Effect.runPromiseExit },
    },
    () => 100,
    { awaitDeliveries: true },
  );
  await store.schedule(owner, 'routine', 1);
  await store.schedule(owner, 'reminder', 2);
  await store.schedule(owner, 'self', 3);
  let notify!: () => void;
  let unblock!: () => void;
  const entered = new Promise<void>((resolve) => {
    notify = resolve;
  });
  const resume = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const error = new Error('delivery failed');
  const due = vi
    .fn(async () => {
      notify();
      await resume;
      return {};
    })
    .mockRejectedValueOnce(error);
  root.attach(owner.sessionId, async () => undefined, due);
  const stop = await root.start();
  try {
    const scan = vi.spyOn(store, 'due');
    const first = fire();
    await entered;
    const second = fire();
    expect(scan).toHaveBeenCalledOnce();
    stop();
    unblock();
    await Promise.all([first, second]);
    await fire();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(scan).toHaveBeenCalledOnce();
    expect(arm).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
    expect(due).toHaveBeenCalledTimes(2);
    expect((await store.list(owner)).map((row) => row.at)).toEqual([3, 60100]);
  } finally {
    unblock();
    await db.close();
  }
});

function makeGate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function wakeFixture(ids: string[], options?: { awaitDeliveries?: boolean; now?: () => number }) {
  const db = await createTestPoDb();
  const store = await openWakeDeadlines(db);
  const mounted = ids.map((sessionId) => ({
    sessionId,
    workspaceId: 'workspace',
    cwd: '/repo',
    bot: {},
  }));
  const scopes: typeof mounted = [];
  let fire!: () => Promise<void>;
  const arm = vi.fn(async (_at: number | undefined): Promise<void> => {});
  const onError = vi.fn();
  const state = vi.fn(async () => ({
    isIdle: true,
    hasPendingMessages: false,
    awaitingInput: false,
    pendingApprovalCount: 0,
  }));
  const root = createWakeRootValue(
    () => scopes,
    onError,
    {
      store,
      sessions: { readExecutionState: state } as unknown as PoHubSessionService,
      alarm: {
        arm,
        onAlarm(handler) {
          fire = handler;
          return vi.fn();
        },
      },
      invocation: { runExit: Effect.runPromiseExit },
    },
    options?.now ?? (() => 100),
    { awaitDeliveries: options?.awaitDeliveries ?? true },
  );
  const stop = await root.start();
  scopes.push(...mounted);
  return {
    root,
    store,
    scopes,
    arm,
    fire,
    state,
    onError,
    async close() {
      stop();
      await db.close();
    },
  };
}

it('bounds delivery to three owners and continues in owner order after a failed retry write', async () => {
  const { root, store, scopes, arm, fire, onError, close } = await wakeFixture(['a', 'b', 'c', 'd']);
  const gate = makeGate();
  const started: number[] = [];
  const complete = store.complete;
  vi.spyOn(store, 'complete').mockImplementation((row, at, retry) => {
    if (retry) throw new Error('retry write');
    return complete(row, at, retry);
  });
  try {
    for (const [i, owner] of scopes.entries()) {
      await store.schedule(owner, 'routine', i + 1);
      root.attach(
        owner.sessionId,
        async () => undefined,
        async (row) => {
          started.push(row.at);
          await gate.promise;
          if (row.at === 1) throw new Error('delivery');
          return {};
        },
      );
    }
    await store.schedule(scopes[0]!, 'reminder', 5);
    const draining = fire();
    await vi.waitFor(() => expect(started.toSorted((a, b) => a - b)).toEqual([1, 2, 3]));
    expect(fire()).toBe(draining);
    gate.resolve();
    await draining;
    expect(started.toSorted((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
    expect(onError.mock.calls.map(([error]) => error.message)).toEqual(['delivery', 'retry write']);
    expect(arm).toHaveBeenLastCalledWith(60100);
  } finally {
    gate.resolve();
    await close();
  }
});

it('rereads the earliest deadline once for a burst during an alarm write', async () => {
  const { root, store, scopes, arm, close } = await wakeFixture(['a']);
  const owner = scopes[0]!;
  const gate = makeGate();
  arm.mockImplementationOnce(() => gate.promise);
  const next = vi.spyOn(store, 'next');
  try {
    const first = root.schedule(owner, 'routine', 900);
    await vi.waitFor(() => expect(arm).toHaveBeenLastCalledWith(900));
    const more = [
      root.schedule(owner, 'reminder', 500),
      root.schedule(owner, 'self', 200),
      root.cancel(owner, 'routine'),
    ];
    await vi.waitFor(async () => expect((await store.list(owner)).map((row) => row.at)).toEqual([200, 500]));
    gate.resolve();
    await Promise.all([first, ...more]);
    expect(next).toHaveBeenCalledTimes(2);
    expect(arm.mock.calls).toEqual([[undefined], [900], [200]]);
  } finally {
    gate.resolve();
    await close();
  }
});

it('reruns only active dirty attachments and drops work on detach, replacement or disposal', async () => {
  const owner = { sessionId: 'a', workspaceId: 'workspace' };
  const root = createWakeRootValue(() => [{ ...owner, cwd: '/repo', bot: {} }], vi.fn());
  const stop = await root.start();
  const burst = () => {
    for (let i = 0; i < 10; i++) root.sessionChanged(owner);
  };
  const gate = makeGate();
  const recover = vi.fn(() => gate.promise);
  root.attach('a', recover);
  burst();
  expect(recover).toHaveBeenCalledOnce();
  gate.resolve();
  await vi.waitFor(() => expect(recover).toHaveBeenCalledTimes(2));
  const pending = makeGate();
  const stale = vi.fn(() => pending.promise);
  root.attach('a', stale);
  burst();
  const detach = root.attach('a', stale);
  burst();
  detach();
  pending.resolve();
  await pending.promise;
  expect(stale).toHaveBeenCalledTimes(2);
  root.attach('a', stale);
  burst();
  stop();
  burst();
  await pending.promise;
  expect(stale).toHaveBeenCalledTimes(3);
});

it('rechecks request ownership, trust and execution state before dispatch', async () => {
  const { root, store, scopes, state, fire, close } = await wakeFixture(['a']);
  const owner = scopes[0]!;
  const due = vi.fn(async () => ({}));
  root.attach(owner.sessionId, async () => undefined, due);
  try {
    await store.schedule(owner, 'routine', 1);
    await store.schedule(owner, 'reminder', 2);
    await store.schedule(owner, 'self', 3);
    state
      .mockImplementationOnce(async () => {
        await store.cancel(owner, 'routine');
        return { isIdle: true, hasPendingMessages: false, awaitingInput: false, pendingApprovalCount: 0 };
      })
      .mockResolvedValueOnce({
        isIdle: false,
        hasPendingMessages: false,
        awaitingInput: false,
        pendingApprovalCount: 0,
      })
      .mockImplementationOnce(async () => {
        scopes.length = 0;
        return { isIdle: true, hasPendingMessages: false, awaitingInput: false, pendingApprovalCount: 0 };
      });
    await fire();
    expect(state).toHaveBeenCalledTimes(3);
    expect(due).not.toHaveBeenCalled();
    expect((await store.list(owner)).map((row) => row.at)).toEqual([60100, 60100]);
  } finally {
    await close();
  }
});

it('drains unrelated sessions without starving behind a slow evaluation and avoids hot-looping', async () => {
  let clock = 100;
  const { root, store, scopes, arm, fire, onError, close } = await wakeFixture(['slow', 'fast'], {
    awaitDeliveries: false,
    now: () => clock,
  });
  const slowGate = makeGate();
  const slowEntered = makeGate();
  const slowCalls: string[] = [];
  const fastCalls: string[] = [];
  const slowOwner = scopes[0]!;
  const fastOwner = scopes[1]!;
  try {
    await store.schedule(slowOwner, 'reminder', 10);
    await store.schedule(fastOwner, 'reminder', 200);
    const [slowRow] = await store.due(100);
    root.attach(
      slowOwner.sessionId,
      async () => undefined,
      async (row) => {
        slowCalls.push(row.requestId);
        slowEntered.resolve();
        await slowGate.promise;
        return {};
      },
    );
    root.attach(
      fastOwner.sessionId,
      async () => undefined,
      async (row) => {
        fastCalls.push(row.requestId);
        return {};
      },
    );

    // drain() returns promptly even while slowOwner is blocked on its evaluation.
    await fire();
    await slowEntered.promise;
    // Alarm is armed for fastOwner's future deadline (200), NOT slowOwner's overdue deadline (10).
    expect(arm).toHaveBeenLastCalledWith(200);
    expect(slowCalls).toEqual([slowRow!.requestId]);

    // When fastOwner becomes due while slowOwner is still blocked, fastOwner drains immediately
    // and slowOwner's in-flight requestId is NOT dispatched a second time.
    clock = 250;
    await fire();
    await vi.waitFor(() => expect(fastCalls).toHaveLength(1));
    expect(slowCalls).toEqual([slowRow!.requestId]);
    expect(await store.list(fastOwner)).toEqual([]);
    // slowOwner is still in flight; no 0ms hot-loop alarm should be armed.
    expect(arm).toHaveBeenLastCalledWith(undefined);

    slowGate.resolve();
    await vi.waitFor(async () => expect(await store.list(slowOwner)).toEqual([]));
    expect(onError).not.toHaveBeenCalled();
  } finally {
    slowGate.resolve();
    await close();
  }
});

it('queues beyond concurrency 3 in nonblocking mode, pumps on completion, and skips future hot-loops', async () => {
  const { root, store, scopes, arm, fire, onError, close } = await wakeFixture(['a', 'b', 'c', 'd', 'e'], {
    awaitDeliveries: false,
    now: () => 100,
  });
  const gates = [makeGate(), makeGate(), makeGate()];
  const started: string[] = [];
  const finished: string[] = [];
  try {
    for (const [index, owner] of scopes.entries()) {
      await store.schedule(owner, 'routine', index === 4 ? 500 : index + 1);
      root.attach(
        owner.sessionId,
        async () => undefined,
        async () => {
          started.push(owner.sessionId);
          const gate = gates[started.length - 1];
          if (gate) await gate.promise;
          finished.push(owner.sessionId);
          return {};
        },
      );
    }

    // drain() returns immediately after launching 3 owners and queueing 'd'.
    await fire();
    await vi.waitFor(() => expect(started.toSorted()).toEqual(['a', 'b', 'c']));
    // Alarm jumps past queued overdue 'd' to future owner 'e' (500).
    expect(arm).toHaveBeenLastCalledWith(500);

    // Releasing one slot pumps 'd' automatically.
    gates[0]!.resolve();
    await vi.waitFor(() => expect(started).toContain('d'));
    gates[1]!.resolve();
    gates[2]!.resolve();
    await vi.waitFor(() => expect(finished.toSorted()).toEqual(['a', 'b', 'c', 'd']));
    expect(arm).toHaveBeenLastCalledWith(500);
    expect(onError).not.toHaveBeenCalled();
  } finally {
    for (const gate of gates) gate.resolve();
    await close();
  }
});

it('stops dispatching queued owners and subsequent rows on shutdown while settling in-flight work cleanly', async () => {
  const db = await createTestPoDb();
  const store = await openWakeDeadlines(db);
  const scopes = ['a', 'b', 'c', 'd'].map((sessionId) => ({
    sessionId,
    workspaceId: 'workspace',
    cwd: '/repo',
    bot: {},
  }));
  let fire!: () => Promise<void>;
  const arm = vi.fn(async (_at: number | undefined): Promise<void> => {});
  const unsubscribe = vi.fn();
  const onError = vi.fn();
  const root = createWakeRootValue(
    () => scopes,
    onError,
    {
      store,
      sessions: {
        readExecutionState: async () => ({
          isIdle: true,
          hasPendingMessages: false,
          awaitingInput: false,
          pendingApprovalCount: 0,
        }),
      } as unknown as PoHubSessionService,
      alarm: {
        arm,
        onAlarm(handler) {
          fire = handler;
          return unsubscribe;
        },
      },
      invocation: { runExit: Effect.runPromiseExit },
    },
    () => 100,
    { awaitDeliveries: false },
  );
  const gate = makeGate();
  const started: string[] = [];
  for (const [index, owner] of scopes.entries()) {
    await store.schedule(owner, 'routine', index + 1);
    root.attach(
      owner.sessionId,
      async () => undefined,
      async (row) => {
        started.push(`${owner.sessionId}:${row.slot}`);
        await gate.promise;
        return {};
      },
    );
  }
  await store.schedule(scopes[0]!, 'reminder', 10);
  const stop = await root.start();
  try {
    await fire();
    await vi.waitFor(() => expect(started.toSorted()).toEqual(['a:routine', 'b:routine', 'c:routine']));
    const armsBeforeStop = arm.mock.calls.length;
    stop();
    expect(unsubscribe).toHaveBeenCalledOnce();
    gate.resolve();
    // Wait for in-flight rows to settle and confirm neither 'd:routine' nor 'a:reminder' was dispatched.
    await vi.waitFor(async () => expect(await store.list(scopes[0]!)).toHaveLength(1));
    await fire();
    expect(started.toSorted()).toEqual(['a:routine', 'b:routine', 'c:routine']);
    expect(arm.mock.calls.length).toBe(armsBeforeStop);
    expect(onError).not.toHaveBeenCalled();
  } finally {
    gate.resolve();
    stop();
    await db.close();
  }
});

it('reads and updates evaluator settings through the deadline store with compare-and-set', async () => {
  const db = await createTestPoDb();
  const store = await openWakeDeadlines(db);
  const root = createWakeRootValue(
    () => [],
    vi.fn(),
    {
      store,
      sessions: {} as unknown as PoHubSessionService,
      alarm: {
        arm: vi.fn(async () => undefined),
        onAlarm: () => () => {},
      },
      invocation: { runExit: Effect.runPromiseExit },
    },
    () => 100,
  );
  const stop = await root.start();
  try {
    expect(await root.evaluator()).toEqual({});
    await root.setEvaluator({ enabled: false, maxTurns: 6 }, {});
    expect(await root.evaluator()).toEqual({ enabled: false, maxTurns: 6 });
    expect(await store.evaluator()).toEqual({ enabled: false, maxTurns: 6 });
    await expect(root.setEvaluator({ maxTurns: 8 }, {})).rejects.toThrow('changed since the review');
    await root.setEvaluator({}, { enabled: false, maxTurns: 6 });
    expect(await root.evaluator()).toEqual({});
    stop();
    expect(await root.evaluator()).toEqual({});
    await expect(root.setEvaluator({ enabled: false }, {})).rejects.toThrow('Wake host storage is unavailable.');
  } finally {
    stop();
    await db.close();
  }
});

it('defers delivery when readExecutionState reports awaitingInput or pendingApprovalCount', async () => {
  const db = await createTestPoDb();
  const store = await openWakeDeadlines(db);
  const owner = { sessionId: 'session-gated', workspaceId: 'workspace' };
  const scopes = [{ ...owner, cwd: '/repo', bot: {} }];
  let fire!: () => Promise<void>;
  const arm = vi.fn(async (_at: number | undefined): Promise<void> => {});
  let state: { isIdle: boolean; hasPendingMessages: boolean; awaitingInput?: boolean; pendingApprovalCount?: number } =
    {
      isIdle: true,
      hasPendingMessages: false,
      awaitingInput: true,
      pendingApprovalCount: 0,
    };
  const root = createWakeRootValue(
    () => scopes,
    vi.fn(),
    {
      store,
      sessions: {
        readExecutionState: async () => state,
      } as unknown as PoHubSessionService,
      alarm: {
        arm,
        onAlarm(handler) {
          fire = handler;
          return vi.fn();
        },
      },
      invocation: { runExit: Effect.runPromiseExit },
    },
    () => 1_000,
    { awaitDeliveries: true },
  );
  const due = vi.fn(async () => ({}));
  root.attach(owner.sessionId, async () => undefined, due);
  await store.schedule(owner, 'reminder', 900);
  const stop = await root.start();
  try {
    expect(await root.readExecutionState?.(owner.sessionId)).toEqual(state);

    await fire();
    expect(due).not.toHaveBeenCalled();

    state = { isIdle: true, hasPendingMessages: false, awaitingInput: false, pendingApprovalCount: 2 };
    await store.schedule(owner, 'reminder', 900);
    await fire();
    expect(due).not.toHaveBeenCalled();

    state = { isIdle: true, hasPendingMessages: false, awaitingInput: false, pendingApprovalCount: 0 };
    await store.schedule(owner, 'reminder', 900);
    await fire();
    expect(due).toHaveBeenCalledOnce();
  } finally {
    stop();
    await db.close();
  }
});

it('preserves explicit nextAt backoff when due returns retry: true with nextAt', async () => {
  const db = await createTestPoDb();
  const store = await openWakeDeadlines(db);
  const owner = { sessionId: 'session-backoff', workspaceId: 'workspace' };
  const scopes = [{ ...owner, cwd: '/repo', bot: {} }];
  let fire!: () => Promise<void>;
  const root = createWakeRootValue(
    () => scopes,
    vi.fn(),
    {
      store,
      sessions: {
        readExecutionState: async () => ({
          isIdle: true,
          hasPendingMessages: false,
          awaitingInput: false,
          pendingApprovalCount: 0,
        }),
      } as unknown as PoHubSessionService,
      alarm: {
        arm: vi.fn(async () => undefined),
        onAlarm(handler) {
          fire = handler;
          return vi.fn();
        },
      },
      invocation: { runExit: Effect.runPromiseExit },
    },
    () => 1_000,
    { awaitDeliveries: true },
  );
  await store.schedule(owner, 'reminder', 900);
  const [original] = await store.list(owner);
  root.attach(
    owner.sessionId,
    async () => undefined,
    async () => ({ retry: true as const, nextAt: 5 * 60_000 + 1_000 }),
  );
  const stop = await root.start();
  try {
    await fire();
    const [rescheduled] = await store.list(owner);
    expect(rescheduled?.at).toBe(5 * 60_000 + 1_000);
    expect(rescheduled?.requestId).toBe(original?.requestId);
  } finally {
    stop();
    await db.close();
  }
});

it('seeds only missing trusted reminders once and rechecks dormant authority before revival', async () => {
  const db = await createTestPoDb();
  const store = await openWakeDeadlines(db);
  const saved = (sessionId: string) => ({ sessionId, workspaceId: 'w', name: sessionId, bot: {} });
  const live = { ...saved('live'), cwd: '/repo' };
  const revoked = { sessionId: 'revoked', workspaceId: 'w', cwd: '/repo' };
  const ordinary = { sessionId: 'ordinary', workspaceId: 'w', name: 'Assistant', sessionProvenance: 'coordinator' };
  const dormant = { ...saved('dormant'), sessionProvenance: 'coordinator' };
  const routine = saved('routine');
  const planned = saved('planned');
  let catalog = [ordinary, dormant, saved('revoked'), routine, planned];
  await store.schedule(routine, 'routine', 300);
  await store.plan(planned, { at: 400, prompt: 'check', origin: 'agent', profile: null });
  const existing = await store.due(400);
  await store.schedule(revoked, 'routine', 500);
  await store.plan(ordinary, { at: 600, prompt: 'stale', origin: 'agent', profile: null });
  let fire!: () => Promise<void>;
  const revive = vi.fn();
  const arm = vi.fn(async () => undefined);
  const sessions = { dormant: () => catalog, revive } as unknown as PoHubSessionService;
  const start = () =>
    createWakeRootValue(
      () => [live, revoked],
      vi.fn(),
      {
        store,
        sessions,
        invocation: { runExit: Effect.runPromiseExit },
        alarm: {
          arm,
          onAlarm(handler) {
            fire = handler;
            return vi.fn();
          },
        },
      },
      () => 100,
      { awaitDeliveries: true },
    ).start();
  let stop = await start();
  try {
    expect(arm).toHaveBeenLastCalledWith(100);
    expect(await store.list(revoked)).toEqual([]);
    expect(await store.list(ordinary)).toEqual([]);
    const due = await store.due(100);
    expect(due.map((row) => row.sessionId).sort()).toEqual(['dormant', 'live']);
    expect(due.every((row) => row.slot === 'reminder' && row.at === 100)).toBe(true);
    stop();
    stop = await start();
    expect(await store.due(400)).toEqual([...due, ...existing]);
    catalog = [{ ...ordinary, sessionId: dormant.sessionId }];
    await fire();
    expect(revive).not.toHaveBeenCalled();
    expect(await store.list(dormant)).toEqual([]);
  } finally {
    stop();
    await db.close();
  }
});

it.each(['home', 'workspace'])(
  'retires all %s coordinator deadlines only when Assistant is switched off',
  async (workspaceId) => {
    const db = await createTestPoDb();
    const store = await openWakeDeadlines(db);
    const owner = { sessionId: 'seat', workspaceId };
    const settings = { wakeMinPeriodMs: 900_000, wakeMaxPeriodMs: 7_200_000 };
    const session = { ...owner, cwd: '/repo' };
    const context = { ...session, workspaceRoot: '/repo', checkoutRoot: '/repo', provenance: 'coordinator' };
    let live: PoHubSessionScope[] = [{ ...session, sessionContext: context, bot: settings }];
    const arm = vi.fn(async () => undefined);
    const root = createWakeRootValue(() => live, vi.fn(), {
      store,
      sessions: { dormant: () => [{ ...owner, name: 'Former coordinator' }] } as unknown as PoHubSessionService,
      alarm: { arm, onAlarm: () => vi.fn() },
      invocation: { runExit: Effect.runPromiseExit },
    });
    await store.schedule(owner, 'routine', 100);
    await store.schedule(owner, 'reminder', 200);
    const plan = { at: 300, prompt: 'review', origin: 'agent' as const, profile: null };
    await store.plan(owner, plan);
    const before = await store.list(owner);
    const stop = await root.start();
    try {
      expect(root.trustedAssistantSession(owner)).toEqual(settings);
      live = [{ ...session, bot: settings }];
      root.sessionChanged(owner);
      expect(await root.deadlines(owner)).toEqual(before);
      live = workspaceId === 'home' ? [{ ...session, sessionContext: context }] : [];
      root.sessionChanged(owner);
      expect(root.trustedAssistantSession(owner)).toBeUndefined();
      await vi.waitFor(() => expect(arm).toHaveBeenLastCalledWith(undefined));
      expect(await root.deadlines(owner)).toEqual([]);
      await root.schedule(owner, 'reminder', 400);
      expect(await root.plan(owner, plan)).toBe(false);
      expect(await root.deadlines(owner)).toEqual([]);
    } finally {
      stop();
      await db.close();
    }
  },
);

it('hands over the longest wait first, keeps its place across a retry, and measures the wait', async () => {
  const db = await createTestPoDb();
  const MINUTE = 60_000;
  let at = 60 * MINUTE;
  let onAlarm!: () => Promise<void>;
  const alarm = {
    arm: vi.fn(async () => undefined),
    onAlarm: (handler: () => Promise<void>) => {
      onAlarm = handler;
      return vi.fn();
    },
  };
  const store = await openWakeDeadlines(db);
  const owner = (sessionId: string) => ({ sessionId, workspaceId: 'workspace' });
  const ids = ['late', 'later', 'latest', 'waited'];
  const live = (id: string) => ({ ...owner(id), cwd: '/repo', bot: {} }) as unknown as PoHubSessionScope;
  // Starting the root gives every live assistant a first check-in, so the others come live later.
  let scopes = [live('waited')];
  await store.schedule(owner('waited'), 'reminder', at - 30 * MINUTE);
  const root = createWakeRootValue(
    () => scopes,
    (error) => {
      throw error;
    },
    {
      store,
      alarm,
      sessions: {
        readExecutionState: async () => ({
          isIdle: true,
          hasPendingMessages: false,
          awaitingInput: false,
          pendingApprovalCount: 0,
        }),
      } as unknown as PoHubSessionService,
      invocation: { runExit: Effect.runPromiseExit },
    },
    () => at,
    { awaitDeliveries: true },
  );
  const order: string[] = [];
  let retry = true;
  for (const id of ids)
    root.attach(
      id,
      async () => undefined,
      async () => {
        order.push(id);
        return id === 'waited' && retry ? { retry: true as const } : { settled: Promise.resolve() };
      },
    );
  const stop = await root.start();
  try {
    await onAlarm();
    expect(order).toEqual(['waited']);
    expect(root.load?.()).toMatchObject({ waiting: 1, longestWaitingMs: 30 * MINUTE });
    retry = false;
    order.length = 0;
    at += 5 * MINUTE;
    scopes = ids.map(live);
    await store.schedule(owner('latest'), 'reminder', at - 6 * MINUTE);
    await store.schedule(owner('later'), 'reminder', at - 7 * MINUTE);
    await store.schedule(owner('late'), 'reminder', at - 8 * MINUTE);
    // Stored times now put the retried wake last. Its real wait is still the longest.
    await onAlarm();
    expect(order[0]).toBe('waited');
    expect(order.toSorted()).toEqual(ids.toSorted());
    expect(root.load?.()).toMatchObject({
      dueToHandled: { count: 4, longestMs: 35 * MINUTE },
      waiting: 0,
    });
  } finally {
    stop();
    await db.close();
  }
});

it('brings only a sleeping trusted assistant’s next check forward, never back', async () => {
  const db = await createTestPoDb();
  const store = await openWakeDeadlines(db);
  const saved = (sessionId: string) => ({ sessionId, workspaceId: 'w' });
  const [asleep, live, ordinary, overdue] = ['asleep', 'live', 'ordinary', 'overdue'].map(saved);
  const arm = vi.fn(async (_at: number | undefined) => undefined);
  const root = createWakeRootValue(
    () => [{ ...live!, cwd: '/repo', bot: {} }],
    vi.fn(),
    {
      store,
      sessions: {
        dormant: () => [
          { ...asleep!, name: 'Assistant', bot: {} },
          { ...overdue!, name: 'Assistant', bot: {} },
          { ...ordinary!, name: 'Session' },
        ],
      } as unknown as PoHubSessionService,
      alarm: { arm, onAlarm: () => vi.fn() },
      invocation: { runExit: Effect.runPromiseExit },
    },
    () => 100,
  );
  try {
    await store.schedule(asleep!, 'reminder', 5000);
    await store.schedule(asleep!, 'routine', 9000);
    await store.schedule(live!, 'reminder', 5000);
    await store.schedule(overdue!, 'reminder', 50);
    const [before] = await store.list(overdue!);
    for (const owner of [live!, ordinary!, overdue!, { ...asleep!, workspaceId: 'other' }]) await root.wakeSoon(owner);
    expect((await store.list(asleep!)).map(({ at }) => at)).toEqual([5000, 9000]);
    expect((await store.list(live!)).map(({ at }) => at)).toEqual([5000]);
    expect(await store.list(ordinary!)).toEqual([]);
    expect(await store.list(overdue!)).toEqual([before]);
    await store.cancel(overdue!, 'reminder');
    await root.wakeSoon(asleep!);
    expect((await store.list(asleep!)).map(({ slot, at }) => [slot, at])).toEqual([
      ['reminder', 100],
      ['routine', 9000],
    ]);
    expect(arm).toHaveBeenLastCalledWith(100);
  } finally {
    await db.close();
  }
});

it('restores only authoritative recovery on reconnect and releases a revived target after one admission', async () => {
  const db = await createTestPoDb(':memory:');
  try {
    const store = await openWakeDeadlines(db);
    const owner = { sessionId: 'a', workspaceId: 'w' };
    await store.schedule(owner, 'recovery', 4000);
    await store.schedule(owner, 'routine', 2000);
    await store.schedule({ ...owner, sessionId: 'obsolete' }, 'recovery', 1);
    let pending = true;
    let alarm!: () => Promise<void>;
    let scopes: PoHubSessionScope[] = [];
    const submit = vi.fn(async () => ({ settled: Promise.resolve() }));
    const release = vi.fn(async () => undefined);
    const source: WakeRecovery = {
      onChanged: () => () => undefined,
      deadlines: async () => (pending ? [{ ...owner, at: 10 }] : []),
      due: async (_owner, admit) => {
        pending = !(await admit('assessment', 'key', async () => true));
      },
    };
    const sessions = {
      dormant: () => [{ ...owner, name: 'Assistant', bot: {} }],
      revive: async () => {
        scopes = [{ ...owner, cwd: '/repo', bot: {} }];
        root.attach(owner.sessionId, async () => undefined, undefined, submit);
        return 'revived';
      },
      release,
      readExecutionState: async () => ({
        isIdle: true,
        hasPendingMessages: false,
        awaitingInput: false,
        pendingApprovalCount: 0,
      }),
    } as unknown as PoHubSessionService;
    const root = createWakeRootValue(
      () => scopes,
      (error) => {
        throw error;
      },
      {
        store,
        sessions,
        invocation: { runExit: Effect.runPromiseExit },
        alarm: {
          arm: async () => undefined,
          onAlarm: (handler) => {
            alarm = handler;
            return () => undefined;
          },
        },
        recoveryScope: {
          follow: ((_contract: unknown, bind: (value: WakeRecovery) => () => void) =>
            bind(source)) as PoServerScopeService['follow'],
        },
      },
      () => 100,
      { awaitDeliveries: true },
    );
    const stop = await root.start();
    try {
      expect(await store.due(100)).toMatchObject([{ ...owner, slot: 'recovery', at: 10 }]);
      await Promise.all([alarm(), alarm()]);
      expect(submit).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledExactlyOnceWith('a', { onlyIfIdle: true });
      expect(await store.list(owner)).toMatchObject([{ slot: 'routine', at: 2000 }]);
    } finally {
      stop();
    }
  } finally {
    await db.close();
  }
});

it('backs off reopening a sleeping session that cannot take its wakes, and recovers once it can', async () => {
  const MINUTE = 60_000;
  const db = await createTestPoDb();
  const owner = { sessionId: 'assistant', workspaceId: 'workspace' };
  const store = await openWakeDeadlines(db);
  let clock = 1_000;
  let waiting = true;
  let scopes: PoHubSessionScope[] = [];
  let armed: number | undefined;
  let fire!: () => Promise<void>;
  const opened: number[] = [];
  const due = vi.fn(async () => ({}));
  const sessions = {
    readExecutionState: async () => ({
      isIdle: true,
      hasPendingMessages: false,
      awaitingInput: waiting,
      pendingApprovalCount: 0,
    }),
    dormant: () => (scopes.length ? [] : [{ ...owner, name: 'Assistant', bot: {} }]),
    revive: async () => {
      opened.push(clock);
      scopes = [{ ...owner, cwd: '/repo', bot: {} }];
      root.attach(owner.sessionId, async () => undefined, due);
      root.sessionChanged(owner);
      return 'revived';
    },
    release: async () => {
      scopes = [];
    },
  } as unknown as PoHubSessionService;
  const root = createWakeRootValue(
    () => scopes,
    vi.fn(),
    {
      store,
      sessions,
      alarm: {
        arm: async (at: number | undefined) => {
          armed = at;
        },
        onAlarm: (handler: () => Promise<void>) => {
          fire = handler;
          return vi.fn();
        },
      },
      invocation: { runExit: Effect.runPromiseExit },
    },
    () => clock,
    { awaitDeliveries: true },
  );
  const runUntil = async (end: number) => {
    while (armed !== undefined && armed <= end) {
      clock = Math.max(clock, armed);
      await fire();
    }
    clock = end;
  };
  // Two wakes a few seconds apart, as on a host with both a reminder and a routine.
  await store.schedule(owner, 'reminder', clock);
  await store.schedule(owner, 'routine', clock + 3_000);
  const requests = (await store.list(owner)).map(({ requestId }) => requestId).toSorted();
  const stop = await root.start();
  try {
    await runUntil(clock + 180 * MINUTE);
    // Both wakes share each opening, and the gap doubles up to an hour.
    const gaps = opened.slice(1).map((at, index) => (at - opened[index]!) / MINUTE);
    expect(gaps).toEqual([1, 2, 4, 8, 16, 32, 60]);
    expect(due).not.toHaveBeenCalled();
    expect((await store.list(owner)).map(({ requestId }) => requestId).toSorted()).toEqual(requests);

    // New work does not wait for the next attempt.
    waiting = false;
    const before = opened.length;
    await root.wakeSoon(owner);
    await fire();
    expect(opened).toHaveLength(before + 1);
    expect(due).toHaveBeenCalled();

    // A delivered wake clears the backoff, so a later failure starts from one minute again.
    await runUntil(clock + 60 * MINUTE);
    waiting = true;
    const last = opened.length;
    await store.schedule(owner, 'reminder', clock);
    await fire();
    await runUntil(clock + 1.5 * MINUTE);
    expect(opened).toHaveLength(last + 2);
  } finally {
    stop();
    await db.close();
  }
});
