import type { PoWorkspaceSandboxProvider } from '@agimon-ai/po-core/workspaceSandboxes';
import { Data, Effect, Result } from 'effect';

import { cliHost } from '../../bin/hostBootstrap';

class ShutdownOperationFailure extends Data.TaggedError('ShutdownOperationFailure')<{ readonly cause: unknown }> {}
class ShutdownTimeoutFailure extends Data.TaggedError('ShutdownTimeoutFailure')<{ readonly message: string }> {}

/** Bound one cleanup phase without hiding its failure or preventing later phases. */
export async function withShutdownDeadline(operation: () => unknown, label: string, timeoutMs = 2_000): Promise<void> {
  const outcome = await cliHost.run(
    Effect.tryPromise({
      try: async () => {
        await operation();
      },
      catch: (cause) => new ShutdownOperationFailure({ cause }),
    }).pipe(
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () => Effect.fail(new ShutdownTimeoutFailure({ message: `${label} exceeded ${timeoutMs}ms` })),
      }),
      Effect.result,
    ),
  );
  if (Result.isFailure(outcome)) {
    throw outcome.failure._tag === 'ShutdownTimeoutFailure'
      ? new Error(outcome.failure.message)
      : outcome.failure.cause;
  }
}

/** Hub unregistration and caller deadlines can both precede actual session disposal. */
export function createSessionFinalizers() {
  const pending = new Map<string, Promise<void>>();
  return {
    run(id: string, dispose: () => Promise<void>): Promise<void> {
      const existing = pending.get(id);
      if (existing) return existing;
      const cleanup = Promise.resolve()
        .then(dispose)
        .finally(() => pending.delete(id));
      pending.set(id, cleanup);
      return cleanup;
    },
    async drain(): Promise<void> {
      const failures: unknown[] = [];
      while (pending.size) {
        for (const result of await Promise.allSettled(pending.values())) {
          if (result.status === 'rejected') failures.push(result.reason);
        }
      }
      if (failures.length) throw new AggregateError(failures, 'Session finalizers failed');
    },
  };
}
export function waitForSessionShutdown(
  id: string,
  cleanup: Promise<void>,
  origin?: 'sweep' | 'host_shutdown',
): Promise<void> {
  // Background drains can wait for all three sequential phases. Interactive closes stay short.
  return withShutdownDeadline(() => cleanup, `Session '${id}' shutdown`, origin === undefined ? 2_000 : 8_000);
}

/** Keep later phases moving on a stall, but never mistake the phase deadline for disposal. */
export async function disposeSession(
  id: string,
  runtime: () => unknown,
  api: () => unknown,
  artifacts: () => unknown,
  notice: (message: string) => void,
): Promise<void> {
  const phases: Promise<unknown>[] = [];
  for (const [label, dispose] of [
    ['runtime shutdown', runtime],
    ['API shutdown', api],
    ['artifact cleanup', artifacts],
  ] as const) {
    const phase = Promise.resolve().then(dispose);
    phases.push(phase);
    try {
      await withShutdownDeadline(() => phase, `Session '${id}' ${label}`);
    } catch (error) {
      notice(`Session '${id}' ${label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const results = await Promise.allSettled(phases);
  const failures = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
  if (failures.length) throw new AggregateError(failures, `Session '${id}' shutdown failed`);
}

/** Docker sends SIGTERM and waits up to ten seconds; the engine finishes a stop it already accepted. */
export const SANDBOX_STOP_DEADLINE_MS = 8_000;

/**
 * Whether the server is ending on the person's own clean stop: a normal exit or a termination signal. An idle
 * restart (exit 75), a reload by the supervisor and a crash are not, so the running sandboxes survive them.
 */
export function isCleanUserStop(cleanShutdown: boolean, signal: AbortSignal): boolean {
  return cleanShutdown || (signal.aborted && signal.reason !== 'crash');
}

/** Runs every sandbox provider's clean-stop hook together; one failing provider is reported and never blocks another. */
export async function stopSandboxProviders(
  providers: readonly PoWorkspaceSandboxProvider[],
  notice: (message: string) => void,
): Promise<void> {
  await Promise.all(
    providers.map(async (provider) => {
      if (provider.onCleanStop === undefined) return;
      try {
        await provider.onCleanStop();
      } catch (error) {
        notice(
          `Stopping the ${provider.id} sandboxes failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }),
  );
}
