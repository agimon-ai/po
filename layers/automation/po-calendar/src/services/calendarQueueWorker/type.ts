import type { Effect, Exit } from 'effect';

import type { CalendarJobLane, CalendarOccurrence } from '../../types/calendar';
import type {
  CalendarJobReservation,
  CalendarVerifiedWorkerContext,
  CalendarWorkerDecision,
  CalendarWorkerReceiveReply,
  CalendarWorkerRequest,
  CalendarWorkerSettleRequest,
} from '../../types/calendarApi';
import type { CalendarStoreOptions } from '../calendarStore/type';

export interface CalendarQueueWorkerOptions {
  /** The mounted root owns job fibers. A standalone Worker joins them through idle(). */
  launch?: (work: Effect.Effect<void>) => void;
  /** Runs worker effects and idle joins under the caller runtime when provided. */
  runExit?: <A, E>(work: Effect.Effect<A, E>) => Promise<Exit.Exit<A, E>>;
  database: NonNullable<CalendarStoreOptions['database']>;
  /** The transport authenticates the worker independently of these local routing facts. */
  call(
    this: void,
    context: CalendarVerifiedWorkerContext,
    request: CalendarWorkerRequest,
  ): Promise<CalendarWorkerReceiveReply | CalendarWorkerDecision>;
  /** Recheck admitted identity, workspace and resolved setup before start and before effects. */
  ready(this: void, context: CalendarVerifiedWorkerContext, occurrence: CalendarOccurrence): Promise<boolean>;
  execute(
    this: void,
    occurrence: CalendarOccurrence,
    signal: AbortSignal,
    context: CalendarVerifiedWorkerContext,
    reservation: CalendarJobReservation,
  ): Promise<CalendarWorkerSettleRequest['result'] | { state: 'unknown' }>;
  onError(this: void, error: unknown): void;
  /** Called after a completion notice may have changed. */
  onNotice?(this: void): void;
  now?: () => number;
}

export interface CalendarQueueWorker {
  /** Returns after durable pickup, not execution. Later jobs may execute concurrently. */
  receive(context: CalendarVerifiedWorkerContext, lane: CalendarJobLane): Promise<boolean>;
  /** Retry unsettled receipts. An interrupted executing attempt is reconciled, never replayed. */
  resume(): Promise<void>;
  /** Join this instance's work, for tests and a worker host's waitUntil, not authority RPCs. */
  idle(): Promise<void>;
  close(): void;
}
