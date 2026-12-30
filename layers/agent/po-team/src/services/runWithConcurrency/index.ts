/**
 * Runs a batch of async operations with at most N in flight at once, and
 * always settles all of them - one rejection never aborts its peers.
 *
 * WHY THIS EXISTS, RATHER THAN BEING INLINED INTO ITS ONE CALLER:
 * `spawnPlan.ts`'s PARALLEL mode needs exactly this shape (fire up to
 * `concurrency` tasks at once, wait for a slot to free before starting the
 * next, return every outcome regardless of individual failure), and it is a
 * property worth testing directly rather than only through spawn-plan's own
 * fixtures: "at most N in flight at any moment" and "one rejection does not
 * abort its peers" are each independently verifiable here, which is more
 * precise than inferring them from a higher-level test that also exercises
 * agent resolution, depth checks, and status writes.
 *
 * DELIBERATELY MINIMAL:
 * Bounded concurrency and settle-all, nothing else - no priority ordering
 * beyond FIFO start order, caller-owned cancellation. Reporting is
 * injected by the caller so this host-neutral helper never creates a telemetry
 * resource that it cannot shut down.
 */

import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, type Context, Effect, Exit } from 'effect';

import { PoTeamOperationError } from '../../dataTypes/teamErrors';
export type TeamInvocation = Context.Service.Shape<typeof PoInvocation>;
const standalone: TeamInvocation = { runExit: Effect.runPromiseExit };
export async function runTeamEffect<A, E>(
  program: Effect.Effect<A, E>,
  invocation: TeamInvocation = standalone,
  signal?: AbortSignal,
): Promise<A> {
  const exit = await invocation.runExit(program, { signal });
  if (Exit.isFailure(exit)) {
    const error = Cause.squash(exit.cause);
    throw signal?.reason ?? (Cause.isUnknownError(error) ? error.cause : error);
  }
  return exit.value;
}
export type ConcurrencyEventReporter = (event: string, attributes: Record<string, unknown>) => void;

export type ConcurrencyOutcome<T> = { status: 'fulfilled'; value: T } | { status: 'rejected'; reason: unknown };

/**
 * Runs `factories` (each called at most once, lazily, only once a slot is
 * free) with at most `concurrency` in flight at a time. Resolves once every
 * factory has settled, in the SAME ORDER as `factories` regardless of which
 * one finished first - a caller zipping results back against its own input
 * list does not need to track indices itself.
 */
export async function runWithConcurrency<T>(
  factories: ReadonlyArray<() => Promise<T>>,
  concurrency: number,
  report?: ConcurrencyEventReporter,
  invocation?: TeamInvocation,
  signal?: AbortSignal,
): Promise<ConcurrencyOutcome<T>[]> {
  const startedAt = Date.now();
  const effectiveConcurrency = Math.max(1, Math.min(Math.floor(concurrency), factories.length || 1));
  report?.('po_team.concurrency_started', {
    'team.task_count': factories.length,
    'team.concurrency': effectiveConcurrency,
  });
  const results = await runTeamEffect(
    Effect.forEach(
      factories,
      (factory) =>
        Effect.match(
          Effect.tryPromise({ try: () => factory(), catch: (cause) => new PoTeamOperationError({ cause }) }),
          {
            onSuccess: (value): ConcurrencyOutcome<T> => ({ status: 'fulfilled', value }),
            onFailure: (reason): ConcurrencyOutcome<T> => ({ status: 'rejected', reason: reason.cause }),
          },
        ),
      { concurrency: effectiveConcurrency },
    ),
    invocation,
    signal,
  );
  report?.('po_team.concurrency_finished', {
    'team.task_count': factories.length,
    'team.concurrency': effectiveConcurrency,
    'team.failure_count': results.filter((result) => result?.status === 'rejected').length,
    duration_ms: Date.now() - startedAt,
    outcome: 'completed',
  });
  return results;
}
