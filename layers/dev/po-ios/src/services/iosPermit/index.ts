import { Cause, Effect, type Semaphore } from 'effect';

import { invokeIos, type IosInvocation } from '../iosInvocation';

/** Cancellation interrupts admission only. Hold the permit until native work settles. */
export function withPermit<T>(
  invocation: IosInvocation,
  sem: Semaphore.Semaphore,
  work: () => T | Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const admitted = Effect.uninterruptible(
    Effect.tryPromise({
      try: async () => {
        signal?.throwIfAborted();
        return work();
      },
      catch: (cause) => new Cause.UnknownError(cause),
    }),
  );
  return invokeIos(invocation, sem.withPermits(1)(admitted), signal);
}
