import { Deferred, Effect, Exit, type Scope } from 'effect';

import { runPoBoundaryPromise } from '../../schemas/effectBoundary';

export type SerialTask = <T>(operation: () => Promise<T>) => Promise<T>;

export interface SerialRunner extends SerialTask {
  /** A queue per key, so read-modify-write on one path never interleaves while other paths run freely. */
  forKey(key: string): SerialTask;
  /** Acquires a per-key turn in the caller's scope, serialized with Promise callers. */
  acquireTurn(key: string): Effect.Effect<void, never, Scope.Scope>;
}

/** Runs operations one at a time in call order; a rejection reaches its caller and never stalls the queue. */
export function createSerialRunner(): SerialRunner {
  let tail: Promise<unknown> = Promise.resolve();
  const tails = new Map<string, Promise<unknown>>();
  const run = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = tail.then(operation);
    // The caller owns `result` and its rejection; the tail only orders the next operation.
    tail = result.catch(() => undefined);
    return result;
  };
  const forKey =
    (key: string): SerialTask =>
    <T>(operation: () => Promise<T>): Promise<T> => {
      const result = (tails.get(key) ?? Promise.resolve()).then(operation);
      // As above: the rejection belongs to the caller; the stored tail only orders this key.
      const settled = result.catch(() => undefined);
      tails.set(key, settled);
      void settled.then(() => {
        if (tails.get(key) === settled) tails.delete(key);
      });
      return result;
    };
  const runner: SerialRunner = Object.assign(run, {
    forKey,
    acquireTurn: (key: string): Effect.Effect<void, never, Scope.Scope> => {
      const acquire = Effect.callback<() => void>((resume) => {
        let cancelled = false;
        let release: (() => void) | undefined;
        // Route through runner.forKey so Effect and Promise callers share one FIFO queue per key.
        void runner.forKey(key)(() => {
          if (cancelled) return Promise.resolve();
          const finished = Deferred.makeUnsafe<void>();
          const done = () => {
            Deferred.doneUnsafe(finished, Exit.void);
          };
          release = done;
          resume(Effect.succeed(done));
          return runPoBoundaryPromise(Deferred.await(finished));
        });
        return Effect.sync(() => {
          cancelled = true;
          release?.();
        });
      });
      return Effect.acquireRelease(acquire, (release) => Effect.sync(release), { interruptible: true });
    },
  });
  return runner;
}

/** Cooperating API writers share this queue, keyed by the canonical target path. Not an OS file lock. */
export const fileMutationRunner = createSerialRunner();
