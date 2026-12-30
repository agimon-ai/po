/**
 * Host-wide compaction budget. Wraps an Effect PartitionedSemaphore keyed by session so one busy
 * session cannot starve others, behind a stable service interface (the primitive is unstable in 4.2.1).
 */
import { Context, Effect, Layer, PartitionedSemaphore } from 'effect';

import { CompactionConcurrencyLimit } from '../lifecycleConfig';

export interface CompactionBudgetShape {
  /** Run `effect` while holding one compaction permit for `sessionId`. */
  withPermit<A, E, R>(sessionId: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
  readonly capacity: number;
  readonly available: Effect.Effect<number>;
}

/** Build a budget with a fixed host-wide permit count. */
export function makeCompactionBudget(limit: number): Effect.Effect<CompactionBudgetShape> {
  return Effect.gen(function* () {
    const permits = Math.max(1, limit);
    const semaphore = yield* PartitionedSemaphore.make<string>({ permits });
    return {
      capacity: permits,
      available: semaphore.available,
      withPermit: <A, E, R>(sessionId: string, effect: Effect.Effect<A, E, R>) =>
        PartitionedSemaphore.withPermits(semaphore, sessionId, 1)(effect),
    };
  });
}

export class CompactionBudget extends Context.Service<CompactionBudget, CompactionBudgetShape>()(
  '@agimon-ai/po-core/CompactionBudget',
) {
  static readonly layer = Layer.effect(
    CompactionBudget,
    Effect.gen(function* () {
      return CompactionBudget.of(yield* makeCompactionBudget(yield* CompactionConcurrencyLimit));
    }),
  );
}
