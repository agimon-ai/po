import { Context, Effect, Option } from 'effect';

import { PoRefusal } from '../dataTypes/effectBoundaryErrors';
import {
  getLazyServiceRuntime,
  isPoReadinessContract,
  type AnyPoReadinessEntry,
  type PoLazyServiceShape,
  type PoReadinessMode,
} from '../extensions/effectExtensionFile';
import { poBoundaryFailure } from '../schemas/effectBoundary';
import type { PoHeadlessActivity } from '../schemas/headless';
import { isPoServiceTag, type AnyPoServiceTag } from '../schemas/serviceTag';

/** Keep metadata cold. The generation request pins ordinary providers; lazy execution pins its own resource. */
export function readyActivity(
  activity: PoHeadlessActivity,
  entries: readonly AnyPoReadinessEntry[],
  context: Context.Context<never>,
): PoHeadlessActivity {
  if (!entries.length) return activity;
  type Requirement = { contract: AnyPoServiceTag; optional?: boolean; mode?: PoReadinessMode };
  const requirements = entries.flatMap((entry): readonly Requirement[] => {
    if (isPoServiceTag(entry)) return [{ contract: entry }];
    if (!isPoReadinessContract(entry)) return [entry];
    return entry.prerequisites.map((item) => ({ ...item, mode: item.mode ?? entry.mode }));
  });
  return {
    ...activity,
    start: async (execution) => {
      execution.signal?.throwIfAborted();
      return Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const acquired = new Set<string>();
            for (const { contract, optional, mode } of requirements) {
              const service = Context.getOption(context, contract);
              if (Option.isNone(service)) {
                if (optional) continue;
                return yield* Effect.fail(
                  new PoRefusal({ message: 'Missing activity prerequisite: ' + contract.po.id }),
                );
              }
              if (mode === 'loader' || acquired.has(contract.key) || service.value == null) continue;
              const runtime = getLazyServiceRuntime(service.value as PoLazyServiceShape<unknown, unknown>);
              if (!runtime) continue;
              const result = yield* Effect.result(
                Effect.mapError(
                  (runtime as unknown as { readonly acquire: Effect.Effect<unknown, never> }).acquire,
                  poBoundaryFailure,
                ),
              );
              if (result._tag === 'Failure') {
                if (optional) continue;
                return yield* Effect.fail(result.failure);
              }
              acquired.add(contract.key);
            }
            // Startup owns cancellation via its signal. Do not unpin providers while its Promise is still running.
            return yield* Effect.uninterruptible(
              Effect.promise(async () => {
                execution.signal?.throwIfAborted();
                return activity.start(execution);
              }),
            );
          }),
        ),
        { signal: execution.signal },
      );
    },
  };
}
