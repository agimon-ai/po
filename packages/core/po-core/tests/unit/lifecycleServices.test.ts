import { Effect, Layer, Option, Ref } from 'effect';
import { describe, expect, it } from 'vitest';

import type { CommitIntent, LifecycleContext, LifecycleState, RunId } from '../../src/schemas/conversationLifecycle';
import { defaultLifecycleContext } from '../../src/schemas/conversationLifecycle';
import { CompactionBudget } from '../../src/services/compactionBudget';
import { makeInputAdmission } from '../../src/services/inputAdmission';
import { makeLifecycleActor } from '../../src/services/lifecycleActor';
import { CompactionConcurrencyLimit } from '../../src/services/lifecycleConfig';
import { makeStopCascade } from '../../src/services/stopCascade';

const run = 'run-1' as RunId;

describe('LifecycleActor', () => {
  it('commits inside the permit and runs blocking effects outside it, so Resume is never blocked by a slow abort', async () => {
    const log: string[] = [];
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    let ctx: LifecycleContext = defaultLifecycleContext;
    const program = Effect.scoped(
      Effect.gen(function* () {
        const actor = yield* makeLifecycleActor(
          {
            readContext: () => Effect.sync(() => ctx),
            commit: (intent: CommitIntent) =>
              Effect.sync(() => {
                log.push('commit:' + intent._tag);
                if (intent._tag === 'AbortScope') ctx = { ...ctx, stopped: true };
                if (intent._tag === 'ResumeHeld') ctx = { ...ctx, stopped: false };
              }),
            run: (effect) =>
              effect._tag === 'WaitForReached'
                ? Effect.promise(() => slow).pipe(Effect.tap(() => Effect.sync(() => log.push('waited'))))
                : Effect.sync(() => log.push('effect:' + effect._tag)),
          },
          { _tag: 'Running', runId: run, phase: 'tools' } as LifecycleState,
        );
        yield* Effect.forkChild(actor.dispatch({ _tag: 'Abort', operationId: 'op', scope: 'owned' }));
        yield* Effect.yieldNow;
        // The abort is still waiting for reached tasks, but the permit is free.
        const settled = yield* actor.dispatch({ _tag: 'Settled', runId: run, status: 'aborted' });
        expect(settled.nextState).toEqual({ _tag: 'Paused', reason: 'stopped' });
        const resumed = yield* actor.dispatch({ _tag: 'Resume' });
        expect(resumed.commitIntent._tag).toBe('ResumeHeld');
        release();
        yield* Effect.promise(() => slow);
        yield* Effect.yieldNow;

        return yield* actor.state;
      }),
    );
    const final = await Effect.runPromise(program);
    expect(final._tag).toBe('Idle');
    expect(log.indexOf('commit:AbortScope')).toBeLessThan(log.indexOf('commit:EndRun'));
    expect(log).toContain('commit:ResumeHeld');
  });

  it('refuses invalid transitions with a typed LifecycleError and keeps state', async () => {
    const program = Effect.scoped(
      Effect.gen(function* () {
        const actor = yield* makeLifecycleActor({
          readContext: () => Effect.succeed(defaultLifecycleContext),
          commit: () => Effect.void,
          run: () => Effect.void,
        });
        const error = yield* Effect.flip(actor.dispatch({ _tag: 'Settled', runId: run, status: 'done' }));
        return { error, state: yield* actor.state };
      }),
    );
    const { error, state } = await Effect.runPromise(program);
    expect(error._tag).toBe('LifecycleError');
    expect(error.reason).toBe('TargetEnded');
    expect(state._tag).toBe('Idle');
  });

  it('offer is lossless and non-blocking; the drain fiber applies events in order', async () => {
    const program = Effect.scoped(
      Effect.gen(function* () {
        const commits = yield* Ref.make(0);
        const actor = yield* makeLifecycleActor({
          readContext: () => Effect.succeed(defaultLifecycleContext),
          commit: () => Ref.update(commits, (n) => n + 1),
          run: () => Effect.void,
        });
        for (let i = 0; i < 500; i++) {
          expect(
            yield* actor.offer({ _tag: 'SwitchRequest', switchId: 'sw' as never, axes: ['model'], cancelsOut: false }),
          ).toBe(true);
        }
        for (let i = 0; i < 200 && (yield* Ref.get(commits)) < 500; i++) yield* Effect.sleep('5 millis');
        return { commits: yield* Ref.get(commits), state: yield* actor.state };
      }),
    );
    const { commits, state } = await Effect.runPromise(program);
    expect(commits).toBe(500);
    expect(state).toMatchObject({ _tag: 'Switching', seq: 500 });
  });
});

describe('InputAdmission', () => {
  it('deduplicates concurrent admits of one requestId into one durable write (I3)', async () => {
    let writes = 0;
    const program = Effect.gen(function* () {
      const admission = yield* makeInputAdmission({
        admit: async (input) => {
          writes++;
          await new Promise((r) => setTimeout(r, 5));
          return { requestId: input.requestId, state: 'placed' };
        },
        lookup: async () => undefined,
      });
      const results = yield* Effect.all(
        Array.from({ length: 20 }, () => admission.admit({ requestId: 'r1', delivery: 'prompt', origin: 'person' })),
        { concurrency: 'unbounded' },
      );
      const looked = yield* admission.lookup('r1');
      return { results, looked };
    });
    const { results, looked } = await Effect.runPromise(program);
    expect(writes).toBe(1);
    expect(new Set(results.map((r) => r.state))).toEqual(new Set(['placed']));
    expect(Option.isSome(looked)).toBe(true);
  });

  it('maps port failures to typed reasons', async () => {
    const program = Effect.gen(function* () {
      const admission = yield* makeInputAdmission({
        admit: async () => {
          throw Object.assign(new Error('stopped'), { reason: 'Stopped' });
        },
        lookup: async () => {
          throw new Error('network');
        },
      });
      const a = yield* Effect.flip(admission.admit({ requestId: 'x', delivery: 'steer', origin: 'auto' }));
      const b = yield* Effect.flip(admission.lookup('y'));
      return [a.reason, b.reason];
    });
    expect(await Effect.runPromise(program)).toEqual(['Stopped', 'Uncertain']);
  });
});

describe('StopCascade', () => {
  it('Stop reaches owned lanes (main and child) concurrently and spares detached ones; Stop all reaches every lane', async () => {
    const aborted: string[] = [];
    const program = Effect.scoped(
      Effect.gen(function* () {
        const cascade = yield* makeStopCascade();
        yield* cascade.register({ providerSessionId: 'main', detached: false, abort: () => void aborted.push('main') });
        yield* cascade.register({
          providerSessionId: 'child',
          detached: false,
          abort: async () => void aborted.push('child'),
        });
        const unregister = yield* cascade.register({
          providerSessionId: 'bg',
          detached: true,
          abort: () => void aborted.push('bg'),
        });
        yield* cascade.fork('turn-work', Effect.never);
        yield* cascade.fork('bg-work', Effect.never, { detached: true });
        const first = yield* cascade.cascade('op1', 'owned');
        const second = yield* cascade.cascade('po.stop_all', 'all');
        unregister();
        return { first, second, size: yield* cascade.size };
      }),
    );
    const { first, second, size } = await Effect.runPromise(program);
    expect([...first.reached].sort()).toEqual(['child', 'main']);
    expect(first.interruptedFibers).toBe(1);
    expect(second.reached).toContain('bg');
    expect(second.interruptedFibers).toBe(1);
    expect(size).toBe(2);
  });

  it('a failing abort is reported, not thrown', async () => {
    const program = Effect.scoped(
      Effect.gen(function* () {
        const cascade = yield* makeStopCascade();
        yield* cascade.register({
          providerSessionId: 'bad',
          detached: false,
          abort: () => Promise.reject(new Error('gone')),
        });
        return yield* cascade.cascade('op', 'owned');
      }),
    );
    const report = await Effect.runPromise(program);
    expect(report.failed).toEqual(['bad']);
  });
});

describe('CompactionBudget', () => {
  it('bounds host-wide concurrent compactions to the configured limit', async () => {
    let active = 0;
    let peak = 0;
    const work = Effect.gen(function* () {
      active++;
      peak = Math.max(peak, active);
      yield* Effect.sleep('5 millis');
      active--;
    });
    const program = Effect.gen(function* () {
      const budget = yield* CompactionBudget;
      yield* Effect.all(
        Array.from({ length: 12 }, (_, i) => budget.withPermit('s' + (i % 6), work)),
        { concurrency: 'unbounded' },
      );
      return budget.capacity;
    }).pipe(
      Effect.provide(CompactionBudget.layer.pipe(Layer.provideMerge(Layer.succeed(CompactionConcurrencyLimit, 3)))),
    );
    expect(await Effect.runPromise(program)).toBe(3);
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(1);
  });
});
