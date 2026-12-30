import { Cause, Deferred, Effect, Exit } from 'effect';

import { type McpRunner, resolveMcpRunner } from '../mcpRunner';

/** Limits concurrent operations using an admitted Effect runner (or the shared standalone fallback). */
export function createMcpPermit(limit: number, runner?: McpRunner) {
  const invocation = resolveMcpRunner(runner);
  let available = limit;
  const waiters = new Set<Deferred.Deferred<void>>();
  return async <T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> => {
    signal.throwIfAborted();
    // No fiber, listener or additional Promise on uncontended dispatch.
    if (available > 0) available--;
    else {
      const waiter = Deferred.makeUnsafe<void>();
      waiters.add(waiter);
      const exit = await invocation.runExit(Deferred.await(waiter), { signal });
      if (!Exit.isSuccess(exit) && waiters.delete(waiter)) {
        if (Cause.hasInterruptsOnly(exit.cause)) throw signal.reason;
        throw Cause.squash(exit.cause);
      }
    }
    try {
      // A queued caller can be cancelled between grant and resumption.
      signal.throwIfAborted();
      return await run();
    } finally {
      const next = waiters.values().next().value;
      if (next) {
        waiters.delete(next);
        Deferred.doneUnsafe(next, Effect.void);
      } else available++;
    }
  };
}
