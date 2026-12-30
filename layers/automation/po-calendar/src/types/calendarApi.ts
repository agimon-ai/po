import type {
  CalendarEvent,
  CalendarEventStatus,
  CalendarOccurrence,
  CalendarOwner,
  CalendarSchedule,
} from './calendar';

/** Narrows a listing. `open` is active or paused; an omitted field filters nothing. */
export interface CalendarListFilters {
  status?: 'open' | CalendarEventStatus;
  /** The workspace an event runs in: its owner's, else its target's. */
  workspace?: string;
  kind?: CalendarSchedule['kind'];
  /** Matches title, prompt, target session, and workspace id or name, ignoring case. */
  q?: string;
  /** Events per page, at most 200. */
  limit?: number;
}
/** A validated catalogue paging request. */
export interface CalendarListInput {
  /** Opaque; use the cursor a previous page returned. */
  cursor?: string;
  /** 1 to 200, default 50. */
  limit: number;
  /** `open` is active or paused. Omitted lists every status. */
  status?: 'open' | CalendarEventStatus;
  workspaceId?: string;
  /** The session that owns the event. */
  sessionId?: string;
  kind?: CalendarSchedule['kind'];
  /** Case-insensitive text. A full event matches on title, prompt, workflow key, run session and workspace; a peer busy row on what it shows. */
  q?: string;
  /** The owner's level: session, workspace or global. */
  ownerLevel?: CalendarOwner['level'];
  /** Next run at or after this epoch ms. Events with no next run are left out when from or to is set. */
  from?: number;
  /** Next run before this epoch ms. */
  to?: number;
}
/** What a session sees of a peer session's event: when it is busy, never what it does. */
export interface CalendarBusyEvent {
  view: 'busy';
  id: string;
  title: string;
  nextDueAt: number | null;
  status: CalendarEventStatus;
  /** Readable, for example "Every 30s" or "At 9:00 every day". */
  schedule: string;
  owner: { sessionId: string; name: string };
}
/** `scheduleLabel` reads the schedule in words, such as "Every 300s" or "Every Monday at 9:00 am (Australia/Sydney)". */
export type CalendarFullEvent = CalendarEvent & { view: 'full'; scheduleLabel: string };
/**
 * Hosts the Home coordinator may address. `remote` stays empty until a same-owner transport exists; the reason says
 * which contract is missing so an agent never reads an empty list as "no other hosts".
 */
export interface CalendarHostInventory {
  /** Always false: owned hosts without a current Calendar pair consent are never listed, so this is not every host the person owns. */
  complete: boolean;
  hosts: { hostId: string; local: boolean }[];
  remote: { available: boolean; missing?: string };
}
export interface CalendarEventPage {
  events: (CalendarFullEvent | CalendarBusyEvent)[];
  cursor?: string;
}
export interface CalendarListView {
  /** `occurrences`: the first run of each local day in range, listed only when a timezone was given. */
  events: (CalendarEvent & {
    projectedDueAt?: number;
    /** Readable recurrence in the saved schedule's timezone, for cron events. */
    cronLabel?: string;
    occurrences?: number[];
  })[];
  cursor?: string;
  /** Events in range before filters, and those the filters keep, across every page. */
  total: number;
  matched: number;
}
export interface CalendarHistoryView {
  occurrences: CalendarOccurrence[];
  cursor?: string;
}
export interface CalendarTargetsView {
  owner: CalendarOwner;
  workspaces: { id: string; name: string; path: string; active: boolean }[];
  sessions: {
    sessionId: string;
    workspaceId?: string;
    name: string;
    asleep: boolean;
  }[];
}

/** Proofs and authorization are verified by ingress, never supplied in worker request JSON. */
export interface CalendarVerifiedWorkerContext {
  hostId: string;
  enrollmentGeneration?: number;
  workspaceId?: string;
  /** A session worker may drive only its own existing-session target. Host workers omit it. */
  sessionId?: string;
  principal: { issuer: string; subject: string };
  securityScope: string;
  setupDigest: string;
}
export interface CalendarJobReservation {
  occurrenceId: string;
  generation: number;
  token: string;
}
export interface CalendarWorkerReceiveRequest {
  requestId: string;
  lane: import('./calendar').CalendarJobLane;
}
export interface CalendarWorkerStartRequest extends CalendarJobReservation {
  requestId: string;
}
export interface CalendarWorkerSettleRequest extends CalendarWorkerStartRequest {
  result: {
    state: 'succeeded' | 'failed' | 'interrupted';
    sessionId?: string;
    error?: string;
    summary?: string;
    workflowRun?: CalendarOccurrence['workflowRun'];
  };
}
export interface CalendarWorkerReconcileRequest extends CalendarWorkerStartRequest {
  result?: CalendarWorkerSettleRequest['result'];
}
export type CalendarWorkerRequest =
  | { operation: 'receive'; input: CalendarWorkerReceiveRequest }
  | { operation: 'start'; input: CalendarWorkerStartRequest }
  | { operation: 'settle'; input: CalendarWorkerSettleRequest }
  | { operation: 'reconcile'; input: CalendarWorkerReconcileRequest };
export type CalendarWorkerReceiveReply =
  | { status: 'empty' }
  | {
      status: 'reserved';
      reservation: CalendarJobReservation;
      reservedUntil: number;
      occurrence: CalendarOccurrence;
    };
export interface CalendarWorkerDecision {
  status: 'started' | 'settled' | 'unknown' | 'rejected';
  occurrence?: CalendarOccurrence;
  reason?: string;
}
