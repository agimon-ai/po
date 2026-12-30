import type { PoMeasurementSource, PoMeasurementSourcesService } from '@agimon-ai/po-core/hubChannel';
import { Context, Effect, References } from 'effect';

import { ObjectiveBookError } from '../../dataTypes/objectiveBookErrors';
import { objectivePeriod } from '../objectivePeriod';
import type { SharedMetric } from './measurements';
import type { ObjectiveBook } from './type';

const HOUR = 3_600_000;
const EVERY = HOUR;
/** A closed period is read once more, so its last hours are not lost. */
const LAST_LOOK = 24 * HOUR;
const READ_LIMIT = 30_000;

export interface MeasurementDutyOptions {
  readonly book: Pick<ObjectiveBook, 'measurements' | 'read' | 'rules' | 'onChanged'>;
  readonly sources: ReadonlyMap<string, PoMeasurementSource>;
  readonly onError: (error: unknown) => void;
  readonly now?: () => number;
}

/** Lets sources join and leave. One ID belongs to one source at a time. */
export function createMeasurementSources() {
  const sources = new Map<string, PoMeasurementSource>();
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  const service: PoMeasurementSourcesService = {
    register(source) {
      if (sources.has(source.id)) throw new Error('Measurement source ' + source.id + ' is already registered.');
      sources.set(source.id, source);
      changed();
      return {
        changed,
        dispose() {
          if (sources.get(source.id) !== source) return;
          sources.delete(source.id);
          changed();
        },
      };
    },
  };
  return {
    sources,
    service,
    onChanged(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

/** Reads the numbers the owner shares, once an hour and after a change. It uses no model and no assistant. */
export function createMeasurementDuty(options: MeasurementDutyOptions) {
  const { book } = options;
  const { measurements } = book;
  const now = options.now ?? Date.now;
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let requested = false;
  let running: Promise<void> | undefined;
  let seen = '';

  const readOne = async (source: PoMeasurementSource, metric: SharedMetric, at: number) => {
    const objective = await book.read(metric.key);
    if (!objective || objective.retired) return;
    const period = objectivePeriod(objective, at);
    if (at >= period.end) return;
    const periods = [period];
    if (objective.kind === 'count' && at - period.start < LAST_LOOK && objective.createdAt < period.start)
      periods.unshift(objectivePeriod(objective, period.start - 1));
    for (const { start, end } of periods) {
      if (!(await measurements.isShared(metric))) return;
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(READ_LIMIT)]);
      const measured = await untilAborted(
        source.read(
          {
            metricId: metric.metricId,
            ...(source.id === 'task_credits' ? { objectiveId: metric.key.objectiveId } : {}),
            ownerType: metric.key.ownerType,
            ownerId: metric.key.ownerId,
            unit: objective.unit,
            start,
            end,
          },
          signal,
        ),
        signal,
      );
      if (measured.state === 'unavailable') return measurements.setReadable(metric.key, false);
      await measurements.save(metric, { start, end }, measured);
    }
    measurements.setReadable(metric.key, true);
  };

  const pass = async () => {
    const shared = await measurements.shared();
    seen = JSON.stringify(shared);
    clearTimeout(timer);
    if (shared.length === 0 || stop.signal.aborted) return;
    timer = setTimeout(request, EVERY);
    timer.unref?.();
    const { rules } = await book.rules({ scopeType: 'organization', scopeId: 'org' });
    if (rules.paused) return;
    // One slow source never holds up another.
    await Promise.all(
      [...new Set(shared.map(({ sourceId }) => sourceId))].map(async (sourceId) => {
        for (const metric of shared.filter((one) => one.sourceId === sourceId)) {
          if (stop.signal.aborted) return;
          const source = options.sources.get(sourceId);
          try {
            if (source) await readOne(source, metric, now());
            else measurements.setReadable(metric.key, false);
          } catch (error) {
            if (stop.signal.aborted) return;
            // The owner stopped sharing or paused during the read. Nothing was saved, and nothing is wrong.
            if (error instanceof ObjectiveBookError && (error.fault === 'not-shared' || error.fault === 'paused'))
              continue;
            measurements.setReadable(metric.key, false);
            report(error);
          }
        }
      }),
    );
  };
  const report = (error: unknown) => {
    try {
      options.onError(error);
    } catch {
      // The host stops taking notices before it runs cleanup. A lost notice must not end this duty.
      Effect.runSyncWith(Context.make(References.MinimumLogLevel, 'Info'))(
        Effect.logWarning('[po-intelligence] A measurement failed and could not be reported.'),
      );
    }
  };
  const run = async () => {
    while (requested && !stop.signal.aborted) {
      requested = false;
      try {
        await pass();
      } catch (error) {
        if (stop.signal.aborted) return;
        report(error);
        clearTimeout(timer);
        timer = setTimeout(request, EVERY);
        timer.unref?.();
      }
    }
  };
  function request() {
    if (stop.signal.aborted) return;
    requested = true;
    running ??= run().finally(() => {
      running = undefined;
      if (requested) request();
    });
  }
  /** Every result changes the book. Only a change in what is shared needs a new read. */
  const compare = async () => {
    try {
      if (!stop.signal.aborted && JSON.stringify(await measurements.shared()) !== seen) request();
    } catch (error) {
      if (!stop.signal.aborted) report(error);
    }
  };
  const stopBook = book.onChanged(() => void compare());
  request();
  return {
    request,
    idle: () => running ?? Promise.resolve(),
    dispose() {
      stop.abort();
      clearTimeout(timer);
      stopBook();
    },
  };
}

const runAbortable = Effect.runPromiseWith(Context.make(References.MinimumLogLevel, 'Info'));

/** A source that ignores its signal still cannot hang the duty. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return runAbortable(
    Effect.raceFirst(
      Effect.callback<T, unknown>((resume) => {
        void work.then(
          (value) => resume(Effect.succeed(value)),
          (error: unknown) => resume(Effect.fail(error)),
        );
      }),
      Effect.callback<never, unknown>((resume) => {
        const fail = () => resume(Effect.fail(signal.reason));
        if (signal.aborted) {
          fail();
          return;
        }
        signal.addEventListener('abort', fail, { once: true });
        return Effect.sync(() => signal.removeEventListener('abort', fail));
      }),
    ),
  );
}
