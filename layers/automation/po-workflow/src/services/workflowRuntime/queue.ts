import { Deferred, Effect, Exit } from 'effect';

import { snapshotAsyncContext } from '../workflowHost/asyncContext';

interface QueuedWorkflowRun {
  readonly start: () => Promise<unknown>;
  readonly result: Deferred.Deferred<unknown, unknown>;
}

const generationRetiredError = () => new DOMException('Workflow generation retired.', 'AbortError');

/** Dispatch in the mount's async context, not the request receiving the ACK.
 * The launcher tracks completion and stop requests; runs still enter the generation gate. */
export const makeWorkflowRunQueue = Effect.fnUntraced(function* (inMount: ReturnType<typeof snapshotAsyncContext>) {
  const context = yield* Effect.context<never>();
  const scope = yield* Effect.scope;
  const runPromise = Effect.runPromiseWith(context);
  const startWorker = Effect.runSyncWith(context);
  const pending: QueuedWorkflowRun[] = [];
  let closed = false;
  let draining = false;

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      closed = true;
      const error = generationRetiredError();
      for (const item of pending) Deferred.doneUnsafe(item.result, Exit.fail(error));
      pending.length = 0;
    }),
  );

  // Dispatch the whole batch synchronously, without waiting for any run to finish.
  const drain = Effect.sync(() => {
    if (closed) return;
    for (const item of pending) {
      void Promise.resolve()
        .then(item.start)
        .then(
          (value) => Deferred.doneUnsafe(item.result, Exit.succeed(value)),
          (reason) => Deferred.doneUnsafe(item.result, Exit.fail(reason)),
        );
    }
    pending.length = 0;
    draining = false;
  });

  return <A>(start: () => Promise<A>): Promise<A> => {
    if (closed) return Promise.reject(generationRetiredError());
    const result = Deferred.makeUnsafe<unknown, unknown>();
    pending.push({ start, result });
    if (!draining) {
      draining = true;
      inMount(
        () =>
          void Promise.resolve().then(() => {
            if (!closed) startWorker(Effect.forkIn(drain, scope));
          }),
      );
    }
    return runPromise(Deferred.await(result) as Effect.Effect<A, unknown>);
  };
});
