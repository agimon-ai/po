import { Context, Deferred, Effect, Exit } from 'effect';

const runLauncher = Effect.runPromiseWith(Context.empty());

/** Starts work outside the caller's request. */
export type CallLauncher = (work: () => void) => void;

/**
 * Runs work in the async context that created this launcher, not in the caller's.
 *
 * A Live call outlives the request that starts it. Started inline, its loop keeps that request's context, and
 * the host refuses every later service lookup once the request has ended. Awaiting restores the context of the
 * loop below, so create it where the owner mounts.
 */
export function createCallLauncher(lifetime: AbortSignal): CallLauncher {
  const queued: Array<() => void> = [];
  let waiting: Deferred.Deferred<void> | undefined;
  const wake = (): void => {
    if (!waiting) return;
    const current = waiting;
    waiting = undefined;
    Deferred.doneUnsafe(current, Exit.void);
  };
  const drain = async (): Promise<void> => {
    while (!lifetime.aborted) {
      if (queued.length === 0) {
        waiting = Deferred.makeUnsafe<void>();
        await runLauncher(Deferred.await(waiting));
      }
      for (const work of queued.splice(0)) work();
    }
  };
  void drain();
  lifetime.addEventListener('abort', wake, { once: true });
  return (work) => {
    // Nothing drains after the owner retires. Run it here, so the call can still fail and clean up.
    if (lifetime.aborted) return work();
    queued.push(work);
    wake();
  };
}
