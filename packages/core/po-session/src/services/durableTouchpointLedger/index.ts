/**
 * Bounded durable retry records for touchpoints (deliveries a subsystem must land exactly once by request id).
 * Records live in the owning session's `po.touchpoint.ledger` document; retries are host wakes on the
 * LifecycleScheduler, so an idle session parks no fiber and a Durable Object can boot on its alarm.
 */
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { LifecycleScheduler } from '@agimon-ai/po-core/headless';
import { Clock, Duration, Effect, Schedule } from 'effect';

import { TouchpointLedgerError } from '../../dataTypes/sessionErrors';
import { TouchpointOutcomeError } from '../../dataTypes/sessionServiceErrors';
import { TouchpointLedgerDoc } from './docs';
import type {
  TouchpointDeliveryOutcome,
  TouchpointLedgerOptions,
  TouchpointLedgerShape,
  TouchpointLookupResult,
  TouchpointRecord,
  TouchpointSubmission,
} from './type';

export type * from './type';
export { TouchpointLedgerDoc } from './docs';

export const TOUCHPOINT_LEDGER_MAX_ENTRIES = 256;
export const TOUCHPOINT_LEDGER_TTL_MS = 24 * 60 * 60 * 1000;
export const TOUCHPOINT_RETRY_CAP = Duration.seconds(30);
const MAX_ID_LENGTH = 256;

/** 1s, 2s, 4s, ... capped at 30s. */
export const touchpointRetrySchedule = Schedule.exponential('1 second').pipe(
  Schedule.modifyDelay(({ duration }) => Effect.succeed(Duration.min(duration, TOUCHPOINT_RETRY_CAP))),
);

/** Delay before retry number `attempt` (1-based), read from `touchpointRetrySchedule`. */
export const touchpointRetryDelayMs = (attempt: number): Effect.Effect<number> =>
  Effect.gen(function* () {
    const step = yield* Schedule.toStep(touchpointRetrySchedule);
    let delay = Duration.zero;
    for (let index = 0; index < Math.max(1, attempt); index++) [, delay] = yield* step(0, undefined);
    return Duration.toMillis(delay);
  }).pipe(Effect.orDie);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function recordOf(value: unknown): TouchpointRecord | undefined {
  if (!isRecord(value)) return undefined;
  const { requestId, kind, state, attempts, createdAt, nextAt } = value;
  if (
    typeof requestId !== 'string' ||
    typeof kind !== 'string' ||
    (state !== 'pending' && state !== 'uncertain' && state !== 'delivered') ||
    typeof attempts !== 'number' ||
    typeof createdAt !== 'number' ||
    (nextAt !== undefined && typeof nextAt !== 'number') ||
    !('payload' in value)
  )
    return undefined;
  // Detach from the commit overlay: callers keep records after the transaction settles.
  return JSON.parse(JSON.stringify(value)) as TouchpointRecord;
}

const json = (record: TouchpointRecord) => JSON.parse(JSON.stringify(record));

/** The record without an armed retry. */
function unarmed(record: TouchpointRecord): TouchpointRecord {
  const next: { -readonly [K in keyof TouchpointRecord]: TouchpointRecord[K] } = { ...record };
  delete next.nextAt;
  return next;
}

/** Build one session's ledger. Call `resume` after a restart to re-arm unsettled records. */
export function makeTouchpointLedger(
  options: TouchpointLedgerOptions,
): Effect.Effect<TouchpointLedgerShape, never, LifecycleScheduler> {
  return Effect.gen(function* () {
    const scheduler = yield* LifecycleScheduler;
    const maxEntries = Math.max(1, options.maxEntries ?? TOUCHPOINT_LEDGER_MAX_ENTRIES);
    const ttlMs = options.ttlMs ?? TOUCHPOINT_LEDGER_TTL_MS;
    const cancels = new Map<string, Effect.Effect<void>>();
    const inFlight = new Set<string>();

    const storageError = (message: string) => (cause: unknown) => new TouchpointLedgerError({ message, cause });
    /** One atomic edit of the ledger map, dropping expired records first. Returns the change result and dropped ids. */
    const edit = <A>(now: number, change: (records: Record<string, unknown>) => A) =>
      Effect.tryPromise({
        try: () =>
          options.storage.commit(async (tx) => {
            const doc = await tx.doc(TouchpointLedgerDoc);
            const records = doc.records as Record<string, unknown>;
            const dropped: string[] = [];
            for (const [id, value] of Object.entries(records)) {
              const record = recordOf(value);
              if (!record || record.createdAt + ttlMs <= now) {
                delete records[id];
                dropped.push(id);
              }
            }
            return { result: change(records), dropped };
          }, BACKGROUND_CONTEXT),
        catch: storageError('Touchpoint ledger commit failed.'),
      }).pipe(
        Effect.tap(({ dropped }) => Effect.forEach(dropped, disarm, { discard: true })),
        Effect.map(({ result }) => result),
      );

    const disarm = (requestId: string) =>
      Effect.suspend(() => {
        const cancel = cancels.get(requestId);
        cancels.delete(requestId);
        return cancel ?? Effect.void;
      });

    const arm = (requestId: string, at: number): Effect.Effect<void> =>
      Effect.gen(function* () {
        const cancel = yield* scheduler.schedule({
          slot: 'touchpoint-retry',
          key: `${options.sessionKey}:${requestId}`,
          at,
          task: Effect.suspend(() => {
            cancels.delete(requestId);
            return attempt(requestId);
          }),
        });
        cancels.set(requestId, cancel);
      });

    /** Write one record back only while it is still unsettled, so a late attempt cannot undo a delivery. */
    const settle = (now: number, requestId: string, update: (record: TouchpointRecord) => TouchpointRecord) =>
      edit(now, (records) => {
        const current = recordOf(records[requestId]);
        if (!current || current.state === 'delivered') return undefined;
        const next = update(current);
        records[requestId] = json(next);
        return next;
      });

    const scheduleRetry = (requestId: string, state: 'pending' | 'uncertain', attempts: number) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const nextAt = now + (yield* touchpointRetryDelayMs(attempts));
        const next = yield* settle(now, requestId, (record) => ({ ...record, state, nextAt }));
        if (next) yield* arm(requestId, nextAt);
      });

    const lookupOutcome = (record: TouchpointRecord): Effect.Effect<TouchpointLookupResult> =>
      options.lookup && record.state === 'uncertain'
        ? (
            options as unknown as {
              readonly lookup: (r: TouchpointRecord) => Effect.Effect<TouchpointLookupResult, TouchpointOutcomeError>;
            }
          )
            .lookup(record)
            .pipe(
              Effect.mapError((cause) => new TouchpointOutcomeError({ cause })),
              Effect.catchCause((cause) =>
                Effect.logWarning('Touchpoint lookup failed', { requestId: record.requestId, cause }).pipe(
                  Effect.as('unknown' as const),
                ),
              ),
            )
        : Effect.succeed('absent');

    const deliverOutcome = (record: TouchpointRecord): Effect.Effect<TouchpointDeliveryOutcome> =>
      (
        options as unknown as {
          readonly deliver: (r: TouchpointRecord) => Effect.Effect<TouchpointDeliveryOutcome, TouchpointOutcomeError>;
        }
      )
        .deliver(record)
        .pipe(
          Effect.mapError((cause) => new TouchpointOutcomeError({ cause })),
          Effect.catchCause((cause) =>
            Effect.logWarning('Touchpoint delivery failed', { requestId: record.requestId, cause }).pipe(
              Effect.as('uncertain' as const),
            ),
          ),
        );

    const markDelivered = (requestId: string) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        yield* settle(now, requestId, (record) => ({ ...unarmed(record), state: 'delivered' }));
      });

    /** One attempt. Concurrent attempts of one id collapse into the first; storage errors re-arm a retry. */
    function attempt(requestId: string): Effect.Effect<void> {
      return Effect.gen(function* () {
        if (inFlight.has(requestId)) return;
        inFlight.add(requestId);
        yield* Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const before = yield* settle(now, requestId, (record) => record);
          if (!before) return;
          const found = yield* lookupOutcome(before);
          if (found === 'delivered') return yield* markDelivered(requestId);
          if (found === 'unknown') return yield* scheduleRetry(requestId, 'uncertain', before.attempts);
          // Mark uncertain before sending: a crash mid-send must look up before sending again.
          const sending = yield* settle(now, requestId, (record) => ({
            ...unarmed(record),
            state: 'uncertain',
            attempts: record.attempts + 1,
          }));
          if (!sending) return;
          const outcome = yield* deliverOutcome(sending);
          if (outcome === 'delivered') return yield* markDelivered(requestId);
          yield* scheduleRetry(requestId, outcome === 'retry' ? 'pending' : 'uncertain', sending.attempts);
        }).pipe(
          Effect.catchTag('TouchpointLedgerError', (error) =>
            Effect.logWarning('Touchpoint ledger storage failed; retrying', { requestId, cause: error.cause }).pipe(
              Effect.andThen(Clock.currentTimeMillis),
              Effect.flatMap((now) => arm(requestId, now + Duration.toMillis(TOUCHPOINT_RETRY_CAP))),
            ),
          ),
          Effect.ensuring(Effect.sync(() => inFlight.delete(requestId))),
        );
      });
    }

    const validate = (request: TouchpointSubmission) =>
      typeof request.requestId === 'string' &&
      request.requestId.length > 0 &&
      request.requestId.length <= MAX_ID_LENGTH &&
      typeof request.kind === 'string' &&
      request.kind.length > 0;

    const ledger: TouchpointLedgerShape = {
      submit: (request) =>
        Effect.gen(function* () {
          if (!validate(request))
            return yield* new TouchpointLedgerError({ message: 'Touchpoint needs a bounded request id and a kind.' });
          const now = yield* Clock.currentTimeMillis;
          const { record, fresh, evicted } = yield* edit(now, (records) => {
            const existing = recordOf(records[request.requestId]);
            if (existing) return { record: existing, fresh: false, evicted: [] as string[] };
            const record: TouchpointRecord = {
              requestId: request.requestId,
              kind: request.kind,
              payload: request.payload,
              state: 'pending',
              attempts: 0,
              createdAt: now,
            };
            records[request.requestId] = json(record);
            // Object keys keep insertion order, so the first keys are the oldest.
            const keys = Object.keys(records);
            const evicted = keys.slice(0, Math.max(0, keys.length - maxEntries));
            for (const id of evicted) delete records[id];
            return { record, fresh: true, evicted };
          });
          yield* Effect.forEach(evicted, disarm, { discard: true });
          if (!fresh) return record;
          yield* attempt(request.requestId);
          return (yield* ledger.lookup(request.requestId)) ?? record;
        }),
      lookup: (requestId) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const doc = yield* Effect.tryPromise({
            try: () => options.storage.snapshot(TouchpointLedgerDoc, BACKGROUND_CONTEXT),
            catch: storageError('Touchpoint ledger read failed.'),
          });
          const record = recordOf(doc?.records[requestId]);
          return record && record.createdAt + ttlMs > now ? record : undefined;
        }),
      resume: Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const unsettled = yield* edit(now, (records) =>
          Object.values(records)
            .map(recordOf)
            .filter((record): record is TouchpointRecord => record !== undefined && record.state !== 'delivered'),
        );
        for (const record of unsettled) yield* arm(record.requestId, record.nextAt ?? now);
        return unsettled.length;
      }),
    };
    return ledger;
  });
}
