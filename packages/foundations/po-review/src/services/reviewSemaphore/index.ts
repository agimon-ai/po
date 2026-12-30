import { Effect, Exit, Scope, Semaphore } from 'effect';

import type { ReviewSemaphore } from './type';

export type { ReviewPermit, ReviewSemaphore } from './type';

function abortError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error('Aborted', { cause: reason });
}

export function createReviewSemaphore(limit: number): ReviewSemaphore {
  const semaphore = Semaphore.makeUnsafe(Math.max(1, Math.trunc(limit)));
  return {
    async acquire(signal) {
      if (signal.aborted) throw abortError(signal.reason);
      // Only the wait is interruptible. The caller owns the permit until the
      // provider or checkpoint operation settles, even if the signal aborts.
      const scope = Scope.makeUnsafe();
      const release = () => Effect.runSync(Scope.close(scope, Exit.void));
      try {
        await Effect.runPromise(Scope.provide(semaphore.takeScoped(1), scope), { signal });
        signal.throwIfAborted();
        return { release };
      } catch (error) {
        release();
        if (signal.aborted) throw abortError(signal.reason);
        throw error;
      }
    },
  };
}
