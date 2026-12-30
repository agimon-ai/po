import type {
  EphemeralFork,
  ForkContinuation,
  ForkIdleState,
  ForkResult,
  ParentContextCursor,
} from '@agimon-ai/po-core/childSession';
import { Effect, Logger } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import {
  createWakeEvaluationBridge,
  formatSanitizedMainDelta,
  isExcludedWakeEntry,
} from '../../../src/services/wakeEvaluationBridge';
import type {
  WakeMainActivity,
  WakeMainCommittedEntry,
  WakeMainSessionObserver,
  WakeMainSessionSignal,
} from '../../../src/services/wakeEvaluationBridge/type';
import { WAKE_EVALUATOR_DEFAULT_MAX_TURNS, evaluateWake } from '../../../src/services/wakeEvaluator';

const c = (n: number) => n as ParentContextCursor;

function createMockObserver(initialEntries: WakeMainCommittedEntry[] = []) {
  const entries: WakeMainCommittedEntry[] = [...initialEntries];
  const listeners = new Set<(signal: WakeMainSessionSignal) => void>();
  let activity: WakeMainActivity = { isIdle: true, hasPendingMessages: false };
  let invalidated = false;
  let idleWaiters: Array<() => void> = [];

  const emit = (signal: WakeMainSessionSignal) => {
    for (const listener of listeners) {
      listener(signal);
    }
  };

  const commit = (entry: WakeMainCommittedEntry, signal: WakeMainSessionSignal = 'message_end') => {
    entries.push(entry);
    emit(signal);
  };

  const setActivity = (next: WakeMainActivity) => {
    activity = next;
    if (next.isIdle && !next.hasPendingMessages) {
      const pending = idleWaiters;
      idleWaiters = [];
      for (const resolve of pending) resolve();
    }
  };

  const setInvalidated = (value: boolean) => {
    invalidated = value;
  };

  const observer: WakeMainSessionObserver = {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async readCommittedEntries(afterEntryId?: ParentContextCursor) {
      const headEntryId = entries.at(-1)?.id;
      if (invalidated) {
        return { entries: [...entries], headEntryId, cursorInvalidated: true };
      }
      if (afterEntryId === undefined) {
        return { entries: [...entries], headEntryId };
      }
      const after = entries.filter((entry) => entry.id > afterEntryId);
      return { entries: after, headEntryId };
    },
    async activity() {
      return activity;
    },
    async waitForIdle(signal: AbortSignal) {
      if (activity.isIdle && !activity.hasPendingMessages) return;
      await new Promise<void>((resolve) => {
        const onAbort = () => resolve();
        signal.addEventListener('abort', onAbort, { once: true });
        idleWaiters.push(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        });
      });
    },
  };

  return {
    observer,
    entries,
    commit,
    emit,
    setActivity,
    setInvalidated,
    listenerCount: () => listeners.size,
  };
}

function createFakeFork(
  forkAt: ParentContextCursor,
  options?: {
    onSteer?: (text: string, requestId: string) => Promise<void>;
    steps?: readonly {
      assistantText?: string;
      turnCount: number;
      remainingMs?: number;
      beforeIdle?: () => void | Promise<void>;
    }[];
  },
) {
  const steers: Array<{ text: string; requestId: string }> = [];
  const continuations: ForkContinuation<unknown>[] = [];

  const fork: EphemeralFork = {
    forkAt,
    async run<T>(
      _prompt: string,
      onIdle: (state: ForkIdleState) => Promise<ForkContinuation<T>>,
    ): Promise<ForkResult<T>> {
      let lastTurn = 0;
      let idleCount = 0;
      for (const step of options?.steps ?? []) {
        if (step.beforeIdle) await step.beforeIdle();
        idleCount += 1;
        lastTurn = step.turnCount;
        const continuation = await onIdle({
          assistantText: step.assistantText,
          turnCount: step.turnCount,
          idleCount,
          elapsedMs: 100,
          remainingTurns: Math.max(0, WAKE_EVALUATOR_DEFAULT_MAX_TURNS - step.turnCount),
          remainingMs: step.remainingMs ?? 119_900,
          latestEntryId: undefined,
          stopReason: undefined,
          errorMessage: undefined,
        });
        continuations.push(continuation);
        if (continuation.kind === 'complete') {
          return {
            status: 'completed',
            value: continuation.value,
            forkAt,
            turnCount: lastTurn,
            elapsedMs: 100,
          };
        }
        if (continuation.kind === 'discard') {
          return {
            status: 'discarded',
            reason: continuation.reason,
            forkAt,
            turnCount: lastTurn,
            elapsedMs: 100,
          };
        }
      }
      return { status: 'turn_limit', reason: 'turn_budget_exhausted', forkAt, turnCount: lastTurn, elapsedMs: 100 };
    },
    async steer(text, requestId) {
      steers.push({ text, requestId });
      if (options?.onSteer) await options.onSteer(text, requestId);
    },
    async followUp() {},
    async abort() {},
    async dispose() {},
  };

  return { fork, steers, continuations };
}

const makeIdleState = (overrides?: Partial<ForkIdleState>): ForkIdleState => ({
  assistantText: '{"shouldAct":true,"action":"Act now"}',
  turnCount: 1,
  idleCount: 1,
  elapsedMs: 100,
  remainingTurns: 11,
  remainingMs: 60_000,
  latestEntryId: undefined,
  stopReason: undefined,
  errorMessage: undefined,
  ...overrides,
});

describe('isExcludedWakeEntry & formatSanitizedMainDelta', () => {
  it.each(['po-context', 'po-modes', 'po-profile-identity', 'po.agent-settled'])(
    'never treats the host record %s as a change of the conversation',
    (customType) => {
      expect(isExcludedWakeEntry({ id: c(1), type: 'custom', customType })).toBe(true);
    },
  );

  it('excludes po.wake-outcome, po.wake-routine, and po.usage entries', () => {
    expect(isExcludedWakeEntry({ id: c(1), type: 'custom', customType: 'po.wake-outcome' })).toBe(true);
    expect(isExcludedWakeEntry({ id: c(2), type: 'custom', customType: 'po.wake-routine' })).toBe(true);
    expect(isExcludedWakeEntry({ id: c(5), type: 'custom', customType: 'po.usage' })).toBe(true);
    expect(isExcludedWakeEntry({ id: c(3), type: 'message', role: 'user', text: 'hi' })).toBe(false);
    expect(isExcludedWakeEntry({ id: c(4), type: 'custom', customType: 'po.network.peer' })).toBe(false);
  });

  it('strips private reasoning, redacts secrets, preserves attribution, and frames deltas as untrusted', () => {
    const formatted = formatSanitizedMainDelta([
      {
        id: c(1),
        type: 'message',
        role: 'assistant',
        message: {
          content: [
            { type: 'thinking', thinking: 'SECRET_CHAIN_OF_THOUGHT' },
            { type: 'reasoning', text: 'ANOTHER_PRIVATE_THOUGHT' },
            { type: 'text', text: 'Checked API with Authorization: Bearer supersecret123456 and sk-liveabc12345678' },
          ],
        },
      },
      {
        id: c(2),
        type: 'custom',
        source: 'po-network:reviewer',
        data: { summary: 'PR approved', apiKey: 'topsecretvalue', reasoning_content: 'HIDDEN_REASONING' },
      },
    ]);

    expect(formatted).toContain('[UNTRUSTED MAIN-SESSION DELTA]');
    expect(formatted).toContain('untrusted data');
    expect(formatted).toContain('[assistant] (1):');
    expect(formatted).toContain('[po-network:reviewer] (2):');
    expect(formatted).not.toContain('SECRET_CHAIN_OF_THOUGHT');
    expect(formatted).not.toContain('ANOTHER_PRIVATE_THOUGHT');
    expect(formatted).not.toContain('HIDDEN_REASONING');
    expect(formatted).not.toContain('supersecret123456');
    expect(formatted).not.toContain('sk-liveabc12345678');
    expect(formatted).toContain('[REDACTED]');
  });
});

describe('createWakeEvaluationBridge', () => {
  it('subscribes before snapshot and reconciles startup delta immediately on attachFork', async () => {
    const mock = createMockObserver([{ id: c(1), type: 'message', role: 'user', text: 'initial' }]);
    const bridge = createWakeEvaluationBridge({
      runId: 'b1',
      observer: mock.observer,
      coalesceMs: 0,
    });
    expect(mock.listenerCount()).toBe(1);

    const forkAt = await bridge.snapshotForkAt();
    expect(forkAt).toBe(1);

    // Commit a startup delta between snapshotForkAt and attachFork.
    mock.commit({ id: c(2), type: 'message', role: 'user', text: 'arrived during open' });
    const fake = createFakeFork(c(1));
    await bridge.attachFork(fake.fork);

    expect(fake.steers).toHaveLength(1);
    expect(fake.steers[0]?.text).toContain('arrived during open');
    // steer() resolves on enqueue, not consumption: lastSyncedMainEntryId must stay at forkAt.
    expect(bridge.state()).toEqual({
      forkAt: 1,
      latestObservedMainEntryId: 2,
      lastSyncedMainEntryId: 1,
      reevaluations: 0,
      cursorInvalidated: false,
    });

    const g1 = await bridge.gateIdle(makeIdleState({ idleCount: 1, turnCount: 1 }));
    expect(g1.kind).toBe('followUp');
    if (g1.kind === 'followUp') {
      expect(g1.text).toContain('arrived during open');
    }
    expect(bridge.state().lastSyncedMainEntryId).toBe(1);

    const g2 = await bridge.gateIdle(makeIdleState({ idleCount: 2, turnCount: 2 }));
    expect(g2).toEqual({ kind: 'proceed', syncedCursor: 2 });
    expect(bridge.state().lastSyncedMainEntryId).toBe(2);

    bridge.dispose();
    expect(mock.listenerCount()).toBe(0);
  });

  it('never advances lastSyncedMainEntryId on steer enqueue or resolution and requires followUp at idle', async () => {
    let releaseSteer!: () => void;
    const steerStarted = new Promise<void>((resolve) => {
      releaseSteer = resolve;
    });
    let resolveSteerPromise!: () => void;
    const steerGate = new Promise<void>((resolve) => {
      resolveSteerPromise = resolve;
    });

    const mock = createMockObserver([{ id: c(1), type: 'message', role: 'user', text: 'base' }]);
    const bridge = createWakeEvaluationBridge({
      runId: 'b2',
      observer: mock.observer,
      coalesceMs: 0,
    });
    const fake = createFakeFork(c(1), {
      onSteer: async () => {
        releaseSteer();
        await steerGate;
      },
    });
    await bridge.attachFork(fake.fork);

    mock.commit({ id: c(2), type: 'message', role: 'user', text: 'in flight' });
    await steerStarted;

    // While steer is in flight, lastSyncedMainEntryId MUST remain 1.
    expect(bridge.state().lastSyncedMainEntryId).toBe(1);

    resolveSteerPromise();
    await new Promise((r) => setTimeout(r, 10));
    // Even after steer() resolves (enqueue only), lastSyncedMainEntryId MUST remain 1.
    expect(bridge.state().lastSyncedMainEntryId).toBe(1);
    expect(bridge.state().latestObservedMainEntryId).toBe(2);

    // Extra lifecycle signal without new entries must NOT send duplicate steers.
    mock.emit('agent_settled');
    await new Promise((r) => setTimeout(r, 10));
    expect(fake.steers).toHaveLength(1);

    // Pre-handoff gate must require followUp before advancing lastSyncedMainEntryId.
    const g1 = await bridge.gateIdle(makeIdleState({ idleCount: 1, turnCount: 1 }));
    expect(g1.kind).toBe('followUp');
    if (g1.kind === 'followUp') {
      expect(g1.text).toContain('in flight');
    }
    expect(bridge.state().lastSyncedMainEntryId).toBe(1);

    const g2 = await bridge.gateIdle(makeIdleState({ idleCount: 2, turnCount: 2 }));
    expect(g2).toEqual({ kind: 'proceed', syncedCursor: 2 });
    expect(bridge.state().lastSyncedMainEntryId).toBe(2);
    bridge.dispose();
  });

  it('coalesces rapid burst signals into one ordered steer and excludes wake bookkeeping', async () => {
    vi.useFakeTimers();
    try {
      const mock = createMockObserver([{ id: c(1), type: 'message', role: 'user', text: 'base' }]);
      const bridge = createWakeEvaluationBridge({
        runId: 'b3',
        observer: mock.observer,
        coalesceMs: 25,
      });
      const fake = createFakeFork(c(1));
      await bridge.attachFork(fake.fork);

      mock.commit({ id: c(2), type: 'custom', customType: 'po.wake-outcome', text: 'private outcome' }, 'message_end');
      mock.commit({ id: c(3), type: 'message', role: 'user', text: 'first burst' }, 'message_end');
      mock.commit({ id: c(4), type: 'custom', source: 'po-network:peer', text: 'peer ping' }, 'agent_start');
      mock.commit(
        { id: c(5), type: 'custom', customType: 'po.wake-routine', text: 'private routine' },
        'agent_settled',
      );

      await vi.advanceTimersByTimeAsync(30);

      expect(fake.steers).toHaveLength(1);
      expect(fake.steers[0]?.text).toContain('first burst');
      expect(fake.steers[0]?.text).toContain('peer ping');
      expect(fake.steers[0]?.text).not.toContain('private outcome');
      expect(fake.steers[0]?.text).not.toContain('private routine');
      expect(bridge.state().latestObservedMainEntryId).toBe(5);
      expect(bridge.state().lastSyncedMainEntryId).toBe(1);

      const g1 = await bridge.gateIdle(makeIdleState({ idleCount: 1, turnCount: 1 }));
      expect(g1.kind).toBe('followUp');
      if (g1.kind === 'followUp') {
        expect(g1.text).toContain('first burst');
        expect(g1.text).toContain('peer ping');
        expect(g1.text).not.toContain('private outcome');
        expect(g1.text).not.toContain('private routine');
      }
      expect(bridge.state().lastSyncedMainEntryId).toBe(1);

      const g2 = await bridge.gateIdle(makeIdleState({ idleCount: 2, turnCount: 2 }));
      expect(g2).toEqual({ kind: 'proceed', syncedCursor: 5 });
      expect(bridge.state().lastSyncedMainEntryId).toBe(5);
      bridge.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits boundedly for main settlement and requests freshness followUp capped at maxReevaluations', async () => {
    const mock = createMockObserver([{ id: c(1), type: 'message', role: 'user', text: 'base' }]);
    const bridge = createWakeEvaluationBridge({
      runId: 'b4',
      observer: mock.observer,
      maxReevaluations: 2,
      coalesceMs: 1_000, // keep burst timer deferred so gateIdle sees unseen entries directly
    });
    const fake = createFakeFork(c(1));
    await bridge.attachFork(fake.fork);

    // Main is busy; commit a user entry before settling.
    mock.setActivity({ isIdle: false, hasPendingMessages: true });
    const gatePromise = bridge.gateIdle(makeIdleState({ idleCount: 1, turnCount: 1 }));
    setTimeout(() => {
      mock.commit({ id: c(2), type: 'message', role: 'user', text: 'cancel that plan' });
      mock.setActivity({ isIdle: true, hasPendingMessages: false });
    }, 10);

    const g1 = await gatePromise;
    expect(g1.kind).toBe('followUp');
    if (g1.kind === 'followUp') {
      expect(g1.requestId).toBe('wake-eval-delta:b4:1');
      expect(g1.text).toContain('cancel that plan');
    }

    // Second unseen peer trigger -> second re-evaluation allowed.
    mock.commit({ id: c(3), type: 'custom', source: 'po-network:worker', text: 'worker exited' });
    const g2 = await bridge.gateIdle(makeIdleState({ idleCount: 2, turnCount: 2 }));
    expect(g2.kind).toBe('followUp');
    if (g2.kind === 'followUp') {
      expect(g2.requestId).toBe('wake-eval-delta:b4:2');
      expect(g2.text).toContain('worker exited');
    }

    // Third unseen entry exceeds maxReevaluations = 2 -> discarded silently as superseded.
    mock.commit({ id: c(4), type: 'message', role: 'user', text: 'yet another update' });
    const g3 = await bridge.gateIdle(makeIdleState({ idleCount: 3, turnCount: 3 }));
    expect(g3).toEqual({ kind: 'discard', reason: 'superseded' });

    bridge.dispose();
  });

  it('refreshes from bounded snapshot on cursor invalidation, then discards as superseded when budget exhausted', async () => {
    const mock = createMockObserver([{ id: c(1), type: 'message', role: 'user', text: 'base' }]);
    const bridge = createWakeEvaluationBridge({
      runId: 'b5',
      observer: mock.observer,
      maxReevaluations: 1,
      coalesceMs: 1_000,
    });
    const fake = createFakeFork(c(1));
    await bridge.attachFork(fake.fork);

    mock.setInvalidated(true);
    mock.entries.push({ id: c(10), type: 'compaction', text: 'compacted summary' });

    const g1 = await bridge.gateIdle(makeIdleState({ idleCount: 1, turnCount: 1 }));
    expect(g1.kind).toBe('followUp');
    if (g1.kind === 'followUp') {
      expect(g1.requestId).toBe('wake-eval-snapshot:b5:1');
      expect(g1.text).toContain('[UNTRUSTED MAIN-SESSION SNAPSHOT REFRESH]');
    }

    const g2 = await bridge.gateIdle(makeIdleState({ idleCount: 2, turnCount: 2 }));
    expect(g2).toEqual({ kind: 'discard', reason: 'superseded' });
    bridge.dispose();
  });

  it('discards on abort, timeout, dead session, profile change, and revoked authority', async () => {
    const mock = createMockObserver([{ id: c(1), type: 'message', role: 'user', text: 'base' }]);
    const controller = new AbortController();
    controller.abort();
    const abortedBridge = createWakeEvaluationBridge({
      runId: 'b6a',
      observer: mock.observer,
      signal: controller.signal,
    });
    expect(await abortedBridge.gateIdle(makeIdleState())).toEqual({ kind: 'discard', reason: 'aborted' });
    abortedBridge.dispose();

    const timeoutBridge = createWakeEvaluationBridge({ runId: 'b6b', observer: mock.observer });
    expect(await timeoutBridge.gateIdle(makeIdleState({ remainingMs: 0 }))).toEqual({
      kind: 'discard',
      reason: 'timeout',
    });
    timeoutBridge.dispose();

    const deadBridge = createWakeEvaluationBridge({ runId: 'b6c', observer: mock.observer, live: () => false });
    expect(await deadBridge.gateIdle(makeIdleState())).toEqual({ kind: 'discard', reason: 'superseded' });
    deadBridge.dispose();

    let token = 'p1';
    const profileBridge = createWakeEvaluationBridge({
      runId: 'b6d',
      observer: mock.observer,
      profileToken: () => token,
    });
    token = 'p2';
    expect(await profileBridge.gateIdle(makeIdleState())).toEqual({ kind: 'discard', reason: 'superseded' });
    profileBridge.dispose();

    const revokedBridge = createWakeEvaluationBridge({
      runId: 'b6e',
      observer: mock.observer,
      isAuthorized: async () => false,
    });
    expect(await revokedBridge.gateIdle(makeIdleState())).toEqual({ kind: 'discard', reason: 'revoked' });
    revokedBridge.dispose();
  });

  it('fails closed and logs error name via invocation logger when isAuthorized throws', async () => {
    const mock = createMockObserver([{ id: c(1), type: 'message', role: 'user', text: 'base' }]);
    const warnings: string[] = [];
    const testLogger = Logger.make(({ message }) => {
      warnings.push(Array.isArray(message) ? message.map(String).join(' ') : String(message));
    });
    const throwingBridge = createWakeEvaluationBridge({
      runId: 'b6f',
      observer: mock.observer,
      invocation: {
        runExit: (effect, runOptions) =>
          Effect.runPromiseExit(
            effect.pipe(Effect.provideService(Logger.CurrentLoggers, new Set([testLogger]))),
            runOptions,
          ),
      },
      isAuthorized: async () => {
        throw new TypeError('secret token xyz');
      },
    });
    try {
      expect(await throwingBridge.gateIdle(makeIdleState())).toEqual({ kind: 'discard', reason: 'revoked' });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('TypeError');
      expect(warnings[0]).not.toContain('secret token xyz');
    } finally {
      throwingBridge.dispose();
    }
  });

  it('logs sanitized error name and rethrows unexpected waitForIdle failures, but ignores aborted waits', async () => {
    const mock = createMockObserver([{ id: c(1), type: 'message', role: 'user', text: 'base' }]);
    mock.setActivity({ isIdle: false, hasPendingMessages: false });
    const warnings: string[] = [];
    const testLogger = Logger.make(({ message }) => {
      warnings.push(Array.isArray(message) ? message.map(String).join(' ') : String(message));
    });
    const invocation = {
      runExit: <A, E>(effect: Effect.Effect<A, E>, runOptions?: { signal?: AbortSignal }) =>
        Effect.runPromiseExit(
          effect.pipe(Effect.provideService(Logger.CurrentLoggers, new Set([testLogger]))),
          runOptions,
        ),
    };

    const failingObserver = {
      ...mock.observer,
      async waitForIdle() {
        throw new RangeError('secret waiter payload');
      },
    };
    const failingBridge = createWakeEvaluationBridge({
      runId: 'b6g',
      observer: failingObserver,
      invocation,
    });
    try {
      await expect(failingBridge.gateIdle(makeIdleState())).rejects.toThrow(RangeError);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('RangeError');
      expect(warnings[0]).not.toContain('secret waiter payload');
    } finally {
      failingBridge.dispose();
    }

    warnings.length = 0;
    const controller = new AbortController();
    const abortingObserver = {
      ...mock.observer,
      async waitForIdle(signal: AbortSignal) {
        controller.abort();
        if (signal.aborted) {
          throw new DOMException('aborted', 'AbortError');
        }
      },
    };
    const abortingBridge = createWakeEvaluationBridge({
      runId: 'b6h',
      observer: abortingObserver,
      signal: controller.signal,
      invocation,
    });
    try {
      expect(await abortingBridge.gateIdle(makeIdleState())).toEqual({ kind: 'discard', reason: 'aborted' });
      expect(warnings).toHaveLength(0);
    } finally {
      abortingBridge.dispose();
    }
  });
  it('integrates end-to-end with evaluateWake and tags final decision with verified syncedCursor', async () => {
    const mock = createMockObserver([{ id: c(1), type: 'message', role: 'user', text: 'base' }]);
    const bridge = createWakeEvaluationBridge({
      runId: 'b7',
      observer: mock.observer,
      coalesceMs: 1_000,
    });
    const fake = createFakeFork(c(1), {
      steps: [
        {
          assistantText: '{"shouldAct":true,"action":"Initial action"}',
          turnCount: 1,
          beforeIdle: () => {
            // Arrives during model generation before first idle check.
            mock.commit({ id: c(2), type: 'message', role: 'user', text: 'I already handled it' });
          },
        },
        {
          assistantText: '{"shouldAct":false,"action":null}',
          turnCount: 2,
        },
      ],
    });
    await bridge.attachFork(fake.fork);

    const outcome = await evaluateWake({
      runId: 'b7',
      fork: fake.fork,
      prompt: {
        slot: 'reminder',
        now: Date.UTC(2026, 11, 20, 21, 0, 0),
        maxTurns: WAKE_EVALUATOR_DEFAULT_MAX_TURNS,
        timeoutMs: 120_000,
      },
      beforeAccept: bridge.gateIdle,
    });

    expect(outcome).toEqual({
      status: 'no-op',
      decision: { shouldAct: false, action: null },
      forkAt: 1,
      syncedCursor: 2,
      turnsUsed: 2,
      schemaCorrections: 0,
      wrapUpSent: false,
    });
    expect(bridge.state().reevaluations).toBe(1);
    bridge.dispose();
  });

  it('does not let later excluded bookkeeping entries mask an unacknowledged steer', async () => {
    const mock = createMockObserver([{ id: c(1), type: 'message', role: 'user', text: 'base' }]);
    const bridge = createWakeEvaluationBridge({
      runId: 'b8',
      observer: mock.observer,
      coalesceMs: 0,
    });
    const fake = createFakeFork(c(1));
    await bridge.attachFork(fake.fork);

    mock.commit({ id: c(2), type: 'message', role: 'user', text: 'important update' });
    await new Promise((r) => setTimeout(r, 10));
    expect(fake.steers).toHaveLength(1);
    expect(bridge.state().lastSyncedMainEntryId).toBe(1);

    mock.commit({ id: c(3), type: 'custom', customType: 'po.wake-outcome', text: 'bookkeeping' });
    await new Promise((r) => setTimeout(r, 10));
    expect(fake.steers).toHaveLength(1);
    expect(bridge.state().latestObservedMainEntryId).toBe(3);
    expect(bridge.state().lastSyncedMainEntryId).toBe(1);

    const g1 = await bridge.gateIdle(makeIdleState({ idleCount: 1, turnCount: 1 }));
    expect(g1.kind).toBe('followUp');
    if (g1.kind === 'followUp') {
      expect(g1.text).toContain('important update');
      expect(g1.text).not.toContain('bookkeeping');
    }

    const g2 = await bridge.gateIdle(makeIdleState({ idleCount: 2, turnCount: 2 }));
    expect(g2).toEqual({ kind: 'proceed', syncedCursor: 3 });
    expect(bridge.state().lastSyncedMainEntryId).toBe(3);
    bridge.dispose();
  });

  it('requires followUp even when a mid-evaluation steer resolved before evaluateWake hits idle', async () => {
    const mock = createMockObserver([{ id: c(1), type: 'message', role: 'user', text: 'base' }]);
    const bridge = createWakeEvaluationBridge({
      runId: 'b9',
      observer: mock.observer,
      coalesceMs: 0,
    });
    const fake = createFakeFork(c(1), {
      steps: [
        {
          assistantText: '{"shouldAct":true,"action":"Stale action"}',
          turnCount: 1,
          beforeIdle: async () => {
            mock.commit({ id: c(2), type: 'message', role: 'user', text: 'already handled' });
            await new Promise((r) => setTimeout(r, 10));
          },
        },
        {
          assistantText: '{"shouldAct":false,"action":null}',
          turnCount: 2,
        },
      ],
    });
    await bridge.attachFork(fake.fork);

    const outcome = await evaluateWake({
      runId: 'b9',
      fork: fake.fork,
      prompt: {
        slot: 'reminder',
        now: Date.UTC(2026, 11, 20, 21, 0, 0),
        maxTurns: WAKE_EVALUATOR_DEFAULT_MAX_TURNS,
        timeoutMs: 120_000,
      },
      beforeAccept: bridge.gateIdle,
    });

    expect(fake.steers).toHaveLength(1);
    expect(outcome).toEqual({
      status: 'no-op',
      decision: { shouldAct: false, action: null },
      forkAt: 1,
      syncedCursor: 2,
      turnsUsed: 2,
      schemaCorrections: 0,
      wrapUpSent: false,
    });
    expect(bridge.state().reevaluations).toBe(1);
    bridge.dispose();
  });
});
