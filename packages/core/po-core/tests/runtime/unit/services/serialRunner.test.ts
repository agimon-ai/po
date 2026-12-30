import { Deferred, Effect, Exit } from 'effect';
import { describe, expect, it } from 'vitest';

import { createSerialRunner, fileMutationRunner } from '../../../../src/services/serialRunner';

describe('createSerialRunner', () => {
  it('shares file mutation ordering across independently acquired target queues', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const order: string[] = [];
    const first = fileMutationRunner.forKey('/canonical/plan.md')(async () => {
      order.push('first');
      await gate;
      throw new Error('writer failed');
    });
    const failed = expect(first).rejects.toThrow('writer failed');
    const second = fileMutationRunner.forKey('/canonical/plan.md')(async () => {
      order.push('second');
    });
    await fileMutationRunner.forKey('/canonical/other.md')(async () => {
      order.push('other');
    });
    expect(order).toEqual(['first', 'other']);
    release();
    await Promise.all([failed, second]);
    expect(order).toEqual(['first', 'other', 'second']);
  });

  it('keeps order after a rejection and serializes per key without blocking other keys', async () => {
    const run = createSerialRunner();
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const failed = run(async () => {
      order.push('first');
      throw new Error('expected');
    });
    const next = run(async () => {
      order.push('next');
      return 1;
    });
    await expect(failed).rejects.toThrow('expected');
    await expect(next).resolves.toBe(1);

    const a = run.forKey('a');
    const blocked = a(async () => {
      await gate;
      order.push('a1');
    });
    const queued = a(async () => order.push('a2'));
    await run.forKey('b')(async () => order.push('b'));
    expect(order).toEqual(['first', 'next', 'b']);
    release();
    await Promise.all([blocked, queued]);
    expect(order).toEqual(['first', 'next', 'b', 'a1', 'a2']);
  });

  it('serializes acquireTurn with Promise callers in FIFO order without blocking other keys', async () => {
    const run = createSerialRunner();
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const first = run.forKey('a')(async () => {
      order.push('promise-1-start');
      await firstGate;
      order.push('promise-1-end');
    });

    const second = Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* run.acquireTurn('a');
          order.push('effect-2-start');
          yield* Effect.yieldNow;
          order.push('effect-2-end');
        }),
      ),
    );

    const third = run.forKey('a')(async () => {
      order.push('promise-3');
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* run.acquireTurn('b');
          order.push('effect-other-key');
        }),
      ),
    );

    expect(order).toEqual(['promise-1-start', 'effect-other-key']);
    releaseFirst();
    await Promise.all([first, second, third]);
    expect(order).toEqual([
      'promise-1-start',
      'effect-other-key',
      'promise-1-end',
      'effect-2-start',
      'effect-2-end',
      'promise-3',
    ]);
  });

  it('does not run a cancelled queued caller or strand subsequent waiters', async () => {
    const run = createSerialRunner();
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const abort = new AbortController();

    const first = run.forKey('a')(async () => {
      order.push('first');
      await gate;
    });

    const queued = Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          yield* run.acquireTurn('a');
          order.push('cancelled');
        }),
      ),
      { signal: abort.signal },
    );

    const third = run.forKey('a')(async () => {
      order.push('third');
    });

    abort.abort();
    const exit = await queued;
    expect(Exit.isFailure(exit)).toBe(true);

    release();
    await Promise.all([first, third]);
    expect(order).toEqual(['first', 'third']);
  });

  it('releases the turn after a scoped failure and waits for uninterruptible work on interrupt', async () => {
    const run = createSerialRunner();
    const order: string[] = [];

    const failed = Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          yield* run.acquireTurn('a');
          order.push('failed');
          return yield* Effect.fail('boom');
        }),
      ),
    );
    expect(Exit.isFailure(await failed)).toBe(true);

    const entered = await Effect.runPromise(Deferred.make<void>());
    const releaseCommit = await Effect.runPromise(Deferred.make<void>());
    const abort = new AbortController();

    const committing = Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          yield* run.acquireTurn('a');
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              order.push('commit-start');
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(releaseCommit);
              order.push('commit-end');
            }),
          );
          order.push('after-commit');
        }),
      ),
      { signal: abort.signal },
    );

    await Effect.runPromise(Deferred.await(entered));
    abort.abort();
    const next = run.forKey('a')(async () => {
      order.push('next');
    });

    await Promise.resolve();
    expect(order).toEqual(['failed', 'commit-start']);

    await Effect.runPromise(Deferred.succeed(releaseCommit, undefined));
    expect(Exit.isFailure(await committing)).toBe(true);
    await next;
    expect(order).toEqual(['failed', 'commit-start', 'commit-end', 'next']);
  });
});
