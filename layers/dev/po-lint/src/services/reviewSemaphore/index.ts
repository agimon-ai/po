import { runAtBoundary } from '@agimon-ai/po-core/childRuntime';
import { Effect, Exit, Scope, Semaphore } from 'effect';

import type { ReviewPermit, ReviewSemaphore } from './type';

const MAX_QUEUED = 128;

const validate = (value: number) => {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('Review concurrency must be a positive integer.');
};

/** Effect Semaphore-backed admission control with FIFO cancellation and live resizing. */
export function createReviewSemaphore(initialLimit: number): ReviewSemaphore {
  validate(initialLimit);
  const semaphore = Semaphore.makeUnsafe(initialLimit);
  let active = 0;
  let queued = 0;

  const makePermit = (scope: Scope.Closeable): ReviewPermit => {
    let released = false;
    return {
      release() {
        if (released) return;
        released = true;
        active -= 1;
        Effect.runSync(Scope.close(scope, Exit.void));
      },
    };
  };

  return {
    get active() {
      return active;
    },
    get queued() {
      return queued;
    },
    setLimit(value) {
      validate(value);
      void runAtBoundary(semaphore.resize(value));
    },
    async acquire(signal) {
      signal.throwIfAborted();
      if (queued >= MAX_QUEUED) throw new Error('The review queue is full.');

      let waiting = true;
      const dequeue = () => {
        if (!waiting) return;
        waiting = false;
        queued -= 1;
      };
      queued += 1;

      const scope = Scope.makeUnsafe();
      try {
        await Effect.runPromise(Scope.provide(semaphore.takeScoped(1), scope), { signal });
      } catch (error) {
        dequeue();
        Effect.runSync(Scope.close(scope, Exit.void));
        if (signal.aborted) throw signal.reason;
        throw error;
      }

      dequeue();
      if (signal.aborted) {
        Effect.runSync(Scope.close(scope, Exit.void));
        throw signal.reason;
      }

      active += 1;
      return makePermit(scope);
    },
  };
}
