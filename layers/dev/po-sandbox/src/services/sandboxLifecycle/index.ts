import { runAtBoundary } from '@agimon-ai/po-core/childRuntime';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Deferred, Effect, Exit, Semaphore, Schedule } from 'effect';

import { SandboxError } from '../../dataTypes/sandboxErrors';

/** The host interrupts invocations until publication. Probe only with a no-op, never replay a boot.
 * The provider finalizers abort their lifetimes first; then join every invocation, including delayed checks.
 */
export const providerInvocation = Effect.fnUntraced(function* (mounted: PoInvocation['Service']) {
  const active = new Set<Promise<unknown>>();
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      await Promise.allSettled(active);
    }),
  );
  const admitted = yield* Deferred.make<void>();
  yield* Effect.forkScoped(
    Effect.promise((signal) => mounted.runExit(Effect.void, { signal })).pipe(
      Effect.repeat({ schedule: Schedule.spaced(10), while: Exit.isFailure }),
      Effect.ensuring(Deferred.succeed(admitted, undefined)),
    ),
  );
  const invocation: PoInvocation['Service'] = {
    async runExit(program, options) {
      await runAtBoundary(Deferred.await(admitted));
      if (options?.signal?.aborted) return Exit.interrupt();
      const task = mounted.runExit(program, options);
      active.add(task);
      try {
        return await task;
      } finally {
        active.delete(task);
      }
    },
  };
  return invocation;
});

/** Adapt an individual host operation, retaining the original error at the provider boundary. */
export function hostCall<A>(operation: (signal: AbortSignal) => Promise<A>) {
  return Effect.tryPromise({
    try: operation,
    catch: (error) =>
      error instanceof SandboxError
        ? error
        : new SandboxError({ message: error instanceof Error ? error.message : String(error), cause: error }),
  });
}

export async function runSandbox<A>(
  invocation: PoInvocation['Service'],
  signal: AbortSignal,
  program: Effect.Effect<A, Error>,
): Promise<A> {
  signal.throwIfAborted();
  const exit = await invocation.runExit(program, { signal });
  if (Exit.isSuccess(exit)) return exit.value;
  signal.throwIfAborted();
  throw Cause.squash(exit.cause);
}

/** Starts and stops for the same workspace must not race, including during image preparation. */
export class WorkspaceChanges {
  private readonly locks = new Map<string, { gate: Semaphore.Semaphore; users: number }>();

  serialize<A>(id: string, change: Effect.Effect<A, Error>) {
    return Effect.suspend(() => {
      const lock = this.locks.get(id) ?? { gate: Semaphore.makeUnsafe(1), users: 0 };
      if (lock.users++ === 0) this.locks.set(id, lock);
      return lock.gate
        .withPermits(1)(change)
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (--lock.users === 0) this.locks.delete(id);
            }),
          ),
        );
    });
  }
}

/** One shared provider availability pass. Manual starts cancel the delayed retry, never an active pass. */
export class AvailabilityPass {
  private retry: { controller: AbortController; task: Promise<void> } | undefined;
  private phase: 'initial' | 'running' | 'settled' = 'initial';
  ready: Promise<void>;
  readonly wait = Effect.suspend(() => (this.phase === 'settled' ? Effect.void : hostCall(() => this.ready)));

  constructor(
    private readonly invocation: PoInvocation['Service'],
    private readonly signal: AbortSignal,
    private readonly check: Effect.Effect<void, Error>,
    private readonly failed: (error: unknown) => void,
  ) {
    // Allow the unkernel subclass to finish installing its launch dependencies.
    this.ready = Promise.resolve().then(() => (this.signal.aborted ? undefined : this.run()));
  }

  run(): Promise<void> {
    if (this.phase === 'running' || this.signal.aborted) return this.ready;
    this.retry?.controller.abort();
    this.retry = undefined;
    this.phase = 'running';
    this.ready = runSandbox(this.invocation, this.signal, this.check)
      .catch((error: unknown) => {
        if (!this.signal.aborted) this.failed(error);
      })
      .finally(() => {
        this.phase = 'settled';
      });
    return this.ready;
  }

  schedule(delay: number): void {
    if (this.signal.aborted || this.retry) return;
    const retry = new AbortController();
    const signal = AbortSignal.any([this.signal, retry.signal]);
    // A sleeping retry must not hold a generation lease while uninstall waits for provider teardown.
    const task = runAtBoundary(
      Effect.raceFirst(
        Effect.sleep(delay),
        Effect.callback<void>((resume) => {
          const abort = () => resume(Effect.void);
          if (signal.aborted) return abort();
          signal.addEventListener('abort', abort, { once: true });
          return Effect.sync(() => signal.removeEventListener('abort', abort));
        }),
      ),
    ).then(
      () => {
        return signal.aborted ? undefined : this.run();
      },
      (error: unknown) => {
        if (!signal.aborted) this.failed(error);
      },
    );
    this.retry = { controller: retry, task };
  }
}
