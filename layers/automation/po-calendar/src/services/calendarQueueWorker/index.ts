import { PROFILE_RESOLUTION_TIMEOUT_MS } from '@agimon-ai/po-profile';
import { Cause, Deferred, Effect, Option } from 'effect';
import { Check } from 'typebox/value';

import { CalendarQueueFailure } from '../../dataTypes/calendarScopeErrors';
import { CalendarOccurrenceSchema, canonicalCalendarJson } from '../../schemas/calendar';
import type { CalendarJobLane } from '../../types/calendar';
import type {
  CalendarJobReservation,
  CalendarVerifiedWorkerContext,
  CalendarWorkerReceiveReply,
  CalendarWorkerSettleRequest,
} from '../../types/calendarApi';
import { noticeUpdateFor, updateNotice } from '../calendarNotice';
import type { CalendarQueueWorker, CalendarQueueWorkerOptions } from './type';

const standalone = { runExit: Effect.runPromiseExit };

type Phase = 'reserved' | 'starting' | 'executing' | 'settled' | 'unknown' | 'acked' | 'rejected';
interface Inbox {
  context: CalendarVerifiedWorkerContext;
  delivery: Extract<CalendarWorkerReceiveReply, { status: 'reserved' }>;
  startId: string;
  settleId: string;
  result?: CalendarWorkerSettleRequest['result'];
}
interface Row {
  id: string;
  phase: Phase;
  data: string;
}
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A durable inbox fences local effects independently of Cloud's reservation lease. */
export async function createCalendarQueueWorker(options: CalendarQueueWorkerOptions): Promise<CalendarQueueWorker> {
  const { database: db, call, ready, execute, onError, onNotice } = options;
  const inflight = new Map<string, Deferred.Deferred<void>>();
  const receiving = new Set<string>();
  const controllers = new Set<AbortController>();
  const stopped = Deferred.makeUnsafe<boolean>();
  let closed = false;
  const isReady = (inbox: Inbox) =>
    tryCalendarQueueWorker(() => ready(inbox.context, inbox.delivery.occurrence)).pipe(
      Effect.raceFirst(Deferred.await(stopped)),
      Effect.timeoutOption(PROFILE_RESOLUTION_TIMEOUT_MS),
      Effect.map((result) => Option.isSome(result) && result.value),
    );
  const save = (id: string, phase: Phase, inbox: Inbox) =>
    db.run('UPDATE calendar_worker_inbox SET phase=?, data=? WHERE id=?', phase, JSON.stringify(inbox), id);
  /** The inbox result and the completion notice commit together, so a restart never has one without the other. */
  const saveWithNotice = async (id: string, phase: Phase, inbox: Inbox, update: Parameters<typeof updateNotice>[2]) => {
    await db.transaction(async (tx) => {
      await tx.run('UPDATE calendar_worker_inbox SET phase=?, data=? WHERE id=?', phase, JSON.stringify(inbox), id);
      await updateNotice(tx, inbox.delivery.occurrence.id, update, ['running'], (options.now ?? Date.now)());
    });
    notify();
  };
  const notify = () => {
    try {
      onNotice?.();
    } catch (error) {
      onError(error);
    }
  };
  const reservationInput = (inbox: Inbox): CalendarJobReservation => inbox.delivery.reservation;
  const process = Effect.fnUntraced(function* (row: Row) {
    if (closed || row.phase === 'acked' || row.phase === 'rejected') return;
    const inbox = JSON.parse(row.data) as Inbox;
    const { context, delivery } = inbox;
    const input = { ...reservationInput(inbox), requestId: inbox.startId };
    if (row.phase === 'executing' || row.phase === 'unknown') {
      // An attempt that never recorded a result is reconciled, not replayed; its creator hears it was interrupted.
      yield* tryCalendarQueueWorker(() =>
        saveWithNotice(row.id, 'unknown', inbox, {
          state: 'pending',
          outcome: 'interrupted',
        }),
      );
      const decision = yield* tryCalendarQueueWorker(() => call(context, { operation: 'reconcile', input }));
      if (decision.status === 'settled') yield* tryCalendarQueueWorker(() => save(row.id, 'acked', inbox));
      return;
    }
    const settle = Effect.gen(function* () {
      const decision = yield* tryCalendarQueueWorker(() =>
        call(context, {
          operation: 'settle',
          input: {
            ...reservationInput(inbox),
            requestId: inbox.settleId,
            result: inbox.result!,
          },
        }),
      );
      if (decision.status === 'settled') yield* tryCalendarQueueWorker(() => save(row.id, 'acked', inbox));
    });
    if (row.phase === 'settled') return yield* settle;
    if (!(yield* isReady(inbox)) || closed) return;
    if (
      row.phase === 'reserved' &&
      !(yield* tryCalendarQueueWorker(() =>
        db.runCounted("UPDATE calendar_worker_inbox SET phase='starting' WHERE id=? AND phase='reserved'", row.id),
      ))
    )
      return;
    const decision = yield* tryCalendarQueueWorker(() => call(context, { operation: 'start', input }));
    if (closed) return;
    if (decision.status !== 'started') {
      yield* tryCalendarQueueWorker(() =>
        save(
          row.id,
          decision.status === 'settled' ? 'acked' : decision.status === 'unknown' ? 'unknown' : 'rejected',
          inbox,
        ),
      );
      return;
    }
    if (!(yield* isReady(inbox))) {
      yield* tryCalendarQueueWorker(() => save(row.id, 'unknown', inbox));
      yield* tryCalendarQueueWorker(() => call(context, { operation: 'reconcile', input }));
      return;
    }
    // A second worker instance sharing this inbox cannot cross the local effect fence.
    const won = yield* tryCalendarQueueWorker(() =>
      db.runCounted("UPDATE calendar_worker_inbox SET phase='executing' WHERE id=? AND phase='starting'", row.id),
    );
    if (!won || closed) return;
    // Keep a late execution result and its transactional notice together even during retirement.
    yield* tryCalendarQueueWorker(async () => {
      const controller = new AbortController();
      controllers.add(controller);
      try {
        const result = await execute(delivery.occurrence, controller.signal, context, reservationInput(inbox));
        if (result.state === 'unknown') {
          await save(row.id, 'unknown', inbox);
          if (!closed) await call(context, { operation: 'reconcile', input });
          return;
        }
        inbox.result = result;
      } catch (error) {
        inbox.result = {
          state: controller.signal.aborted ? 'interrupted' : 'failed',
          error: message(error),
        };
      } finally {
        controllers.delete(controller);
      }
      // Persist even after shutdown: a late result is evidence, not permission to replay.
      await saveWithNotice(row.id, 'settled', inbox, noticeUpdateFor(inbox.result!));
    });
    if (!closed && inbox.result) yield* settle;
  });
  const launch = (row: Row) => {
    if (closed || inflight.has(row.id)) return;
    const done = Deferred.makeUnsafe<void>();
    inflight.set(row.id, done);
    const work = process(row).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          if (Cause.hasInterruptsOnly(cause)) return;
          const error = Cause.squash(cause);
          onError(error instanceof CalendarQueueFailure || Cause.isUnknownError(error) ? error.cause : error);
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          inflight.delete(row.id);
          Deferred.doneUnsafe(done, Effect.void);
        }),
      ),
    );
    if (options.launch) options.launch(work);
    else void (options.runExit ?? standalone.runExit)(work);
  };
  return {
    async receive(context, lane: CalendarJobLane) {
      const key = canonicalCalendarJson({ context, lane });
      if (closed || receiving.has(key)) return false;
      if (
        lane.securityScope !== context.securityScope ||
        lane.setupDigest !== context.setupDigest ||
        (lane.targetHostId !== undefined && lane.targetHostId !== context.hostId)
      )
        throw new Error('Calendar worker lane does not match its admitted context.');
      receiving.add(key);
      try {
        const requestId = await db.transaction(async (tx) => {
          const prior = await tx.get<{ request_id: string }>(
            'SELECT request_id FROM calendar_worker_receives WHERE id=?',
            key,
          );
          if (prior) return prior.request_id;
          const id = crypto.randomUUID();
          await tx.run('INSERT INTO calendar_worker_receives (id,request_id) VALUES (?,?)', key, id);
          return id;
        });
        const reply = await call(context, {
          operation: 'receive',
          input: { requestId, lane },
        });
        if (reply.status === 'empty') {
          await db.run('DELETE FROM calendar_worker_receives WHERE id=? AND request_id=?', key, requestId);
          return false;
        }
        if (reply.status !== 'reserved' || !Check(CalendarOccurrenceSchema, reply.occurrence))
          throw new Error('Invalid Calendar reservation response.');
        const { reservation, occurrence } = reply;
        if (
          !reservation.token ||
          reservation.occurrenceId !== occurrence.id ||
          !Number.isSafeInteger(reservation.generation) ||
          reservation.generation < 1 ||
          !Number.isSafeInteger(reply.reservedUntil) ||
          reply.reservedUntil < 0 ||
          occurrence.centralJob?.claimantHostId !== context.hostId ||
          canonicalCalendarJson(occurrence.centralJob.lane) !== canonicalCalendarJson(lane)
        )
          throw new Error('Calendar reservation does not match this worker.');
        const id = JSON.stringify([context.hostId, occurrence.id, reservation.generation]);
        const inbox: Inbox = {
          context,
          delivery: reply,
          startId: crypto.randomUUID(),
          settleId: crypto.randomUUID(),
        };
        const row = await db.transaction(async (tx) => {
          const prior = await tx.get<Row>('SELECT id,phase,data FROM calendar_worker_inbox WHERE id=?', id);
          if (prior) {
            const saved = JSON.parse(prior.data) as Inbox;
            if (
              saved.delivery.occurrence.centralJob?.snapshot.digest !== occurrence.centralJob?.snapshot.digest ||
              saved.delivery.reservation.token !== reservation.token
            )
              throw new Error('Conflicting Calendar inbox delivery.');
          } else
            await tx.run(
              'INSERT INTO calendar_worker_inbox (id,phase,data) VALUES (?,?,?)',
              id,
              'reserved',
              JSON.stringify(inbox),
            );
          await tx.run('DELETE FROM calendar_worker_receives WHERE id=? AND request_id=?', key, requestId);
          return (
            prior ?? {
              id,
              phase: 'reserved' as const,
              data: JSON.stringify(inbox),
            }
          );
        });
        launch(row);
        return true;
      } finally {
        receiving.delete(key);
      }
    },
    async resume() {
      for (const row of await db.all<Row>(
        "SELECT id,phase,data FROM calendar_worker_inbox WHERE phase NOT IN ('acked','rejected')",
      ))
        launch(row);
    },
    async idle() {
      const pending = [...inflight.values()];
      if (pending.length === 0) return;
      await (options.runExit ?? standalone.runExit)(
        Effect.all(pending.map(Deferred.await), { concurrency: 'unbounded' }),
      );
    },
    close() {
      closed = true;
      Deferred.doneUnsafe(stopped, Effect.succeed(false));
      for (const controller of controllers) controller.abort(new Error('Calendar worker stopped.'));
    },
  };
}

function tryCalendarQueueWorker<A>(work: (signal: AbortSignal) => PromiseLike<A>) {
  return Effect.tryPromise({ try: work, catch: (cause) => new CalendarQueueFailure({ cause }) });
}
