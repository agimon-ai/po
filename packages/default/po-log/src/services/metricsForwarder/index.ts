import { Deferred, Effect, Queue } from 'effect';

import { METRICS_ATTRIBUTE, METRICS_MAX_ENTRIES_PER_CALL } from '../../constants/metricsStore';
import type { LogMetricsAttributes, LogMetricsEntry } from '../metricsStore/type';
import type { MetricsForwarder, MetricsForwarderOptions } from './type';

const RECORD_FAILED = 'Metrics could not be recorded.';
const METRICS_ENTRY_ATTRIBUTES: ReadonlySet<string> = new Set(Object.values(METRICS_ATTRIBUTE));

/** Only the fixed, scalar attributes a metrics entry may carry leave the session. */
function fixedAttributes(attributes: Record<string, unknown>): LogMetricsAttributes {
  const kept: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (!METRICS_ENTRY_ATTRIBUTES.has(key)) continue;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') kept[key] = value;
  }
  return kept;
}

/**
 * Hands a session's sanitized telemetry records to the metrics service a host bound, in batches.
 *
 * A host that bound none, such as one that keeps the log sink, queues nothing. Records made in the same tick
 * travel together, so a session pays one call for a turn rather than one per record.
 */
export const createMetricsForwarder = Effect.fnUntraced(function* (options: MetricsForwarderOptions) {
  const now = options.now ?? Date.now;
  const context = yield* Effect.context();
  const runPromise = Effect.runPromiseWith(context);
  const queue = yield* Queue.unbounded<LogMetricsEntry[] | Deferred.Deferred<void>>();
  let waiting: LogMetricsEntry[] | undefined;
  const diagnose = Effect.try({
    try: () => options.onDiagnostic?.(RECORD_FAILED),
    catch: () => 'Metrics diagnostic callback failed.',
  }).pipe(Effect.catch((message) => Effect.logWarning(message)));
  const send = Effect.fnUntraced(function* (entries: LogMetricsEntry[]) {
    if (!entries.length) return;
    const service = options.resolve();
    if (!service) return;
    for (let start = 0; start < entries.length; start += METRICS_MAX_ENTRIES_PER_CALL) {
      const chunk = entries.slice(start, start + METRICS_MAX_ENTRIES_PER_CALL);
      yield* Effect.tryPromise({ try: () => service.record(chunk), catch: () => RECORD_FAILED }).pipe(
        Effect.catch(() => diagnose),
      );
    }
  });
  // A flush marker follows all records already admitted, including an in-flight batch.
  yield* Effect.forkScoped(
    Effect.forever(
      Effect.gen(function* () {
        const item = yield* Queue.take(queue);
        if (!Array.isArray(item)) {
          Deferred.doneUnsafe(item, Effect.void);
          return;
        }
        // Give producers in this turn a chance to fill one ordered batch.
        while (item === waiting && item.length < METRICS_MAX_ENTRIES_PER_CALL) {
          const size = item.length;
          yield* Effect.yieldNow;
          if (item.length === size) break;
        }
        if (item === waiting) waiting = undefined;
        yield* send(item).pipe(Effect.catchCause(() => diagnose));
      }),
    ),
  );
  const flush = () => {
    const done = Deferred.makeUnsafe<void>();
    waiting = undefined;
    Queue.offerUnsafe(queue, done);
    return runPromise(Deferred.await(done));
  };
  let closing: Promise<void> | undefined;
  yield* Effect.addFinalizer(() => Effect.promise(() => (closing = flush())));
  return {
    record(name, attributes) {
      if (closing || options.resolve() === undefined) return;
      const entry = { at: now(), event: name, attributes: fixedAttributes(attributes) };
      if (waiting) waiting.push(entry);
      else {
        waiting = [entry];
        Queue.offerUnsafe(queue, waiting);
      }
    },
    flush: () => closing ?? flush(),
  } satisfies MetricsForwarder;
});
