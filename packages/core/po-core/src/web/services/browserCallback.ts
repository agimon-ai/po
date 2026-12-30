import { Effect } from 'effect';

import type { PoBoundaryFailure } from '../../dataTypes/effectBoundaryErrors';
import { poBoundaryFailure, runPoBoundaryPromise } from '../../schemas/effectBoundary';

export interface BrowserCallbackSettlement<A> {
  readonly resolve: (value: A) => void;
  readonly reject: (reason?: unknown) => void;
}

export interface BrowserCallbackHandle<A> extends BrowserCallbackSettlement<A> {
  readonly promise: Promise<A>;
}

/**
 * Create a callback-backed promise boundary executed through Effect.
 *
 * `register` receives single-shot `resolve` and `reject` functions and may
 * return a cleanup function that runs once when the boundary settles or interrupts.
 */
export function runBrowserCallback<A>(
  register: (settlement: BrowserCallbackSettlement<A>) => void | (() => void),
  options?: { readonly signal?: AbortSignal },
): Promise<A> {
  return runPoBoundaryPromise(
    Effect.callback<A, PoBoundaryFailure>((resume) => {
      let settled = false;
      let cleaned = false;
      let cleanup: void | (() => void);
      const runCleanup = (): void => {
        if (cleaned || cleanup === undefined) return;
        cleaned = true;
        cleanup();
      };
      const resolve = (value: A): void => {
        if (settled) return;
        settled = true;
        runCleanup();
        resume(Effect.succeed(value));
      };
      const reject = (reason?: unknown): void => {
        if (settled) return;
        settled = true;
        runCleanup();
        resume(Effect.fail(poBoundaryFailure(reason)));
      };
      try {
        cleanup = register({ resolve, reject });
        if (settled) runCleanup();
      } catch (error) {
        reject(error);
      }
      return Effect.sync(runCleanup);
    }),
    options,
  );
}

/**
 * Create an externally settled promise backed by Effect's callback boundary.
 *
 * Subsequent `resolve` / `reject` calls after the first settlement are ignored.
 */
export function createBrowserCallback<A>(): BrowserCallbackHandle<A> {
  let resolve!: (value: A) => void;
  let reject!: (reason?: unknown) => void;
  const promise = runBrowserCallback<A>((settlement) => {
    resolve = settlement.resolve;
    reject = settlement.reject;
  });
  return { promise, resolve, reject };
}

/**
 * Wait for a browser promise unless `signal` aborts first.
 *
 * Removes the abort listener once settled and preserves `signal.reason` on abort.
 */
export function waitWithAbortSignal<A>(promise: Promise<A>, signal: AbortSignal): Promise<A> {
  return runPoBoundaryPromise(
    Effect.suspend(() => {
      if (signal.aborted) return Effect.fail(poBoundaryFailure(signal.reason));
      const abortEffect = Effect.callback<never, PoBoundaryFailure>((resume) => {
        const cancel = (): void => {
          resume(Effect.fail(poBoundaryFailure(signal.reason)));
        };
        if (signal.aborted) {
          cancel();
          return;
        }
        signal.addEventListener('abort', cancel, { once: true });
        return Effect.sync(() => {
          signal.removeEventListener('abort', cancel);
        });
      });
      return Effect.raceFirst(abortEffect, Effect.tryPromise({ try: () => promise, catch: poBoundaryFailure }));
    }),
  );
}
