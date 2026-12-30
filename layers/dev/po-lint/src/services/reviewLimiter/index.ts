import { runAtBoundary } from '@agimon-ai/po-core/childRuntime';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Effect, Exit } from 'effect';

import { ReviewFailure } from '../../dataTypes/reviewErrors';
import { createReviewSemaphore } from '../reviewSemaphore';
import type { ReviewLimiter } from './type';

/** One Effect-owned limiter: the strictest active declaration applies to every client. */
export function createReviewLimiter(): ReviewLimiter {
  const clients = new Map<string, number>();
  const semaphore = createReviewSemaphore(Number.MAX_SAFE_INTEGER);
  const limit = () => (clients.size ? Math.min(...clients.values()) : null);
  const resize = () => semaphore.setLimit(limit() ?? Number.MAX_SAFE_INTEGER);
  return {
    register(owner, value) {
      if (clients.has(owner)) throw new Error(`Review limiter already has client ${owner}.`);
      if (value !== undefined) {
        if (!Number.isSafeInteger(value) || value < 1)
          throw new TypeError('Review concurrency must be a positive integer.');
        clients.set(owner, value);
        resize();
      }
      let registered = value !== undefined;
      return () => {
        if (!registered) return;
        registered = false;
        clients.delete(owner);
        resize();
      };
    },
    acquire: (signal) => semaphore.acquire(signal),
    status: () => ({ active: semaphore.active, queued: semaphore.queued, limit: limit() }),
  };
}

const reviewError = (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause), { cause }));
export const reviewIO = <A>(start: (signal: AbortSignal) => PromiseLike<A>) =>
  Effect.tryPromise({
    try: start,
    catch: (cause) => new ReviewFailure({ cause, message: reviewError(cause).message }),
  });

/** Standalone library callers lack a mounted invocation. Interrupt their wait without owning a runtime. */
export async function runReview<A, E>(
  program: Effect.Effect<A, E>,
  invocation?: typeof PoInvocation.Service,
  signal?: AbortSignal,
): Promise<A> {
  signal?.throwIfAborted();
  const exit = invocation
    ? await invocation.runExit(program, { signal })
    : await runAtBoundary(
        Effect.exit(
          signal
            ? Effect.raceFirst(
                program,
                Effect.callback<never, Error>((resume) => {
                  const abort = () => resume(Effect.fail(reviewError(signal.reason)));
                  if (signal.aborted) return abort();
                  signal.addEventListener('abort', abort, { once: true });
                  return Effect.sync(() => signal.removeEventListener('abort', abort));
                }),
              )
            : program,
        ),
      );
  signal?.throwIfAborted();
  if (Exit.isFailure(exit)) {
    const failure = Cause.squash(exit.cause);
    throw reviewError(failure instanceof ReviewFailure && failure.cause !== undefined ? failure.cause : failure);
  }
  return exit.value;
}

/** Bound preparation separately from the live limits on actual model calls. Preserve input order. */
export function reviewEach<A, B>(
  items: readonly A[],
  run: (item: A, signal: AbortSignal) => Promise<B>,
  invocation?: typeof PoInvocation.Service,
  signal: AbortSignal = AbortSignal.any([]),
): Promise<B[]> {
  return runReview(
    Effect.forEach(items, (item) => Effect.scoped(scopedCall(signal, (request) => run(item, request))), {
      concurrency: 8,
    }),
    invocation,
    signal,
  );
}

/** Register cleanup before starting: interruption can race a resolved grant. Join non-cooperative calls
 * before releasing either permit, even if the interrupt arrived from the host rather than the caller. */
export function scopedCall<A>(
  signal: AbortSignal,
  start: (signal: AbortSignal) => Promise<A>,
  release?: (value: A) => void,
) {
  return Effect.gen(function* () {
    let pending: Promise<A> | undefined;
    yield* Effect.addFinalizer(() =>
      pending ? Effect.promise(() => pending!.then(release, () => undefined)) : Effect.void,
    );
    const value = yield* reviewIO((interrupt) => {
      signal.throwIfAborted();
      pending = start(AbortSignal.any([signal, interrupt]));
      return pending;
    });
    // A completed non-resource call needs neither retention nor another Promise turn at scope close.
    if (!release) pending = undefined;
    return value;
  });
}

export const acquirePermit = (limiter: Pick<ReviewLimiter, 'acquire'>, signal: AbortSignal) =>
  scopedCall(
    signal,
    (request) => limiter.acquire(request),
    (permit) => permit.release(),
  );

export function withReviewPermits(
  local: ReviewLimiter,
  hostLimiter: ReviewLimiter,
  signal: AbortSignal,
  run: (signal: AbortSignal) => Promise<string>,
  invocation?: typeof PoInvocation.Service,
): Promise<string> {
  return runReview(
    Effect.scoped(
      Effect.gen(function* () {
        yield* acquirePermit(local, signal);
        yield* acquirePermit(hostLimiter, signal);
        return yield* scopedCall(signal, run);
      }),
    ),
    invocation,
    signal,
  );
}
