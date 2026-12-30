import { Deferred, Effect, Exit, Queue } from 'effect';

interface QueuedWorkflowRun {
  readonly start: () => Promise<unknown>;
  readonly dispatched: Deferred.Deferred<boolean, DOMException>;
  readonly result: Deferred.Deferred<unknown, unknown>;
}

const generationRetiredError = () => new DOMException('Workflow generation retired.', 'AbortError');

/** Await dispatch in the mount's async context, not the request receiving the ACK.
 * The launcher tracks completion and stop requests; runs still enter the generation gate. */
export const makeWorkflowRunQueue = Effect.gen(function* () {
  const context = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(context);
  const queue = yield* Queue.unbounded<QueuedWorkflowRun>();
  const pending = new Set<QueuedWorkflowRun>();
  let closed = false;

  const retireItem = (item: QueuedWorkflowRun, error: DOMException) => {
    pending.delete(item);
    if (Deferred.doneUnsafe(item.dispatched, Exit.fail(error))) {
      Deferred.doneUnsafe(item.result, Exit.fail(error));
    }
  };

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      closed = true;
      const buffered = yield* Queue.clear(queue);
      const error = generationRetiredError();
      for (const item of buffered) {
        retireItem(item, error);
      }
      for (const item of Array.from(pending)) {
        retireItem(item, error);
      }
      yield* Queue.shutdown(queue);
    }),
  );

  yield* Effect.forkScoped(
    Effect.forever(
      Effect.gen(function* () {
        const item = yield* Queue.take(queue);
        yield* Effect.sync(() => {
          if (closed) {
            retireItem(item, generationRetiredError());
            return;
          }
          if (!Deferred.doneUnsafe(item.dispatched, Exit.succeed(true))) {
            pending.delete(item);
            return;
          }
          pending.delete(item);
          void Promise.resolve()
            .then(item.start)
            .then(
              (value) => Deferred.doneUnsafe(item.result, Exit.succeed(value)),
              (reason) => Deferred.doneUnsafe(item.result, Exit.fail(reason)),
            );
        });
      }),
    ),
  );

  return <A>(start: () => Promise<A>): Promise<A> => {
    const dispatched = Deferred.makeUnsafe<boolean, DOMException>();
    const result = Deferred.makeUnsafe<unknown, unknown>();
    if (closed) {
      const error = generationRetiredError();
      Deferred.doneUnsafe(dispatched, Exit.fail(error));
      Deferred.doneUnsafe(result, Exit.fail(error));
      return Promise.reject(error);
    }
    const item: QueuedWorkflowRun = {
      start,
      dispatched,
      result,
    };
    pending.add(item);
    if (!Queue.offerUnsafe(queue, item)) {
      retireItem(item, generationRetiredError());
    }
    return runPromise(Deferred.await(result) as Effect.Effect<A, unknown>);
  };
});
