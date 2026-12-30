import type { PoSessionStarter } from '@agimon-ai/po-core/packageApi';
import type { PoSqliteService } from '@agimon-ai/po-core/platform';
import type { OrgProfilePin } from '@agimon-ai/po-profile';

import type {
  CalendarEvent,
  CalendarEventInput,
  CalendarEventPatch,
  CalendarEventSource,
  CalendarOwner,
  CalendarOccurrence,
  CalendarOccurrencePatch,
  CalendarNotice,
  CalendarNoticeSeed,
  CalendarNoticeUpdate,
} from '../../types/calendar';
// The DO port implements the same operations without a variant dispatcher (always SQLite).
export interface CalendarPort extends Awaited<ReturnType<PoSqliteService['open']>> {}
export interface CalendarStatements extends Pick<CalendarPort, 'get' | 'all' | 'run' | 'runCounted'> {
  readonly variant?: <T>(branches: { sqlite: () => T; postgres: () => T }) => T;
  readEvent?(this: void, id: string): Promise<{ data: string } | undefined>;
  saveEvent?(id: string, data: string): Promise<void>;
}
export interface CalendarDatabase extends CalendarStatements {
  transaction<T>(work: (tx: CalendarStatements) => Promise<T>): Promise<T>;
}
export interface CalendarStoreOptions {
  cloudWakes?: boolean;
  run?: import('../calendarRoot/type').CalendarRun;
  /** A migrated namespace connection or the DO's initialized SQLite port. Always borrowed. */
  database: CalendarDatabase;
  hostId?: string | (() => string | undefined);
  /** The account that claimed this host. Its unclaimed global events become that person's. */
  owner?: () => { issuer: string; subject: string } | undefined;
  /** Called after committed event or history writes, not reads or no-op claims. */
  onChanged?: () => void;
  /** Called strictly after a semantic event mutation commits. Errors never fail the committed write. */
  onCommitted?: (commit: import('../calendarAudit/type').CalendarAuditCommit) => void | Promise<void>;
  /** Best-effort diagnostics only. The event has already committed. */
  onAuditError?: (error: Error) => void | Promise<void>;
  now?: () => number;
  id?: () => string;
}
export interface CalendarClaim {
  event: CalendarEvent;
  occurrence: CalendarOccurrence;
}

/** Only hosted binding code supplies this; event input and snapshots never carry the persona. */
export interface CalendarProfileGrant {
  member: PoSessionStarter & { org: string };
  pin: OrgProfilePin;
}
export interface CalendarStore {
  /** Audit failures for which no diagnostic handler was available or succeeded. */
  readonly unreportedAuditFailures?: number;
  nextDeadline(): Promise<number | undefined>;
  dueIds(now: number): Promise<string[]>;
  queued(): Promise<CalendarClaim[]>;
  pendingEvents(): Promise<CalendarEvent[]>;
  nextOutboxRetry(): Promise<number | undefined>;
  maintainQueue?(now: number): Promise<void>;
  nextQueueDeadline?(): Promise<number | undefined>;
  readonly hostId: string;
  /** Local owner admission only. Federation callers cannot invoke this migration. */
  claimGlobals(principal: { issuer: string; subject: string }, localOwner: boolean): Promise<void>;
  resume(now: number): Promise<void>;
  putOutbox(row: CalendarOutboxRow): Promise<void>;
  hasOutbox(occurrenceId: string): Promise<boolean>;
  outbox(dueBy?: number): Promise<CalendarOutboxRow[]>;
  deleteOutbox(occurrenceId: string): Promise<void>;
  create(
    input: CalendarEventInput,
    requestedId?: string,
    beforeCommit?: (event: CalendarEvent) => Promise<void>,
    profileGrant?: CalendarProfileGrant,
  ): Promise<CalendarEvent>;
  /** Server only. A current queue reservation, not an event id, is required to read the pin. */
  readProfileGrant(
    this: void,
    reservation: import('../../types/calendarApi').CalendarJobReservation,
    workspaceId: string,
    sessionId: string,
    snapshotDigest: string,
  ): Promise<CalendarProfileGrant | undefined>;
  get(id: string): Promise<CalendarEvent | undefined>;
  list(): Promise<CalendarEvent[]>;
  /** Refuses inside the write transaction when the checked revision or owner has changed. */
  update(
    id: string,
    patch: CalendarEventPatch,
    expectedRevision?: number,
    expectedOwner?: CalendarOwner,
    profileGrant?: CalendarProfileGrant,
  ): Promise<CalendarEvent>;
  /** Permanently removes a reviewed local cancelled event and its settled Calendar history. */
  deleteCancelled(reviewed: Pick<CalendarEvent, 'id' | 'owner' | 'revision'>): Promise<void>;
  /** Atomically move reviewed events or create new one-time assistant prompts. */
  saveFollowUps(
    prompts: readonly (CalendarEvent | CalendarEventInput)[],
    sessionId: string,
    checkDestination: () => void,
  ): Promise<CalendarEvent[]>;
  /** Creates or replaces the event a plugin keys by source. Cancelled events and a person's pause stay. */
  writeSourced(
    input: CalendarEventInput,
    source: CalendarEventSource,
    mode: 'create' | 'upsert',
  ): Promise<{ event: CalendarEvent; changed: boolean }>;
  cancelSourced(owner: CalendarOwner, source: CalendarEventSource): Promise<CalendarEvent | undefined>;
  history(eventId: string, cursor?: string, limit?: number): Promise<CalendarOccurrence[]>;
  getOccurrence(id: string): Promise<CalendarOccurrence | undefined>;
  setOccurrence(
    id: string,
    patch: CalendarOccurrencePatch,
    expectedState?: CalendarOccurrence['state'],
    /** `open` records who hears of this occurrence; an update moves a running notice in the same transaction. */
    notice?: { open: CalendarNoticeSeed } | CalendarNoticeUpdate,
  ): Promise<CalendarOccurrence | undefined>;
  notices(states: readonly CalendarNotice['state'][]): Promise<CalendarNotice[]>;
  notice(occurrenceId: string): Promise<CalendarNotice | undefined>;
  /** Moves a notice only out of `from`. Undefined when it was already elsewhere. */
  setNotice(
    occurrenceId: string,
    update: CalendarNoticeUpdate,
    from: CalendarNotice['state'],
  ): Promise<CalendarNotice | undefined>;
  /** For central jobs, whose occurrences settle through queue operations. */
  openNotice(seed: CalendarNoticeSeed & { occurrenceId: string; eventId: string }): Promise<void>;
  claim(id: string, now: number): Promise<CalendarClaim | undefined>;
  runNow(id: string, now: number): Promise<CalendarClaim>;
  recover(now: number): Promise<void>;
  close(): Promise<void>;
}

export interface CalendarOutboxRow {
  occurrenceId: string;
  workId: string;
  request: import('@agimon-ai/po-core').FederationFireRequest;
  attempts: number;
  nextRetryAt: number;
}

/** Separate from the legacy local store. All decisions are durable and request-idempotent.
 * Receive reserves oldest eligible sequence; only pre-start reservations may be reassigned.
 * Start fences generation/token and deadline before effects. Started unknown work is never reassigned.
 */
export interface CalendarQueueStore {
  receive(
    context: import('../../types/calendarApi').CalendarVerifiedWorkerContext,
    request: import('../../types/calendarApi').CalendarWorkerReceiveRequest,
    now: number,
  ): Promise<import('../../types/calendarApi').CalendarWorkerReceiveReply>;
  start(
    context: import('../../types/calendarApi').CalendarVerifiedWorkerContext,
    request: import('../../types/calendarApi').CalendarWorkerStartRequest,
    now: number,
  ): Promise<import('../../types/calendarApi').CalendarWorkerDecision>;
  settle(
    context: import('../../types/calendarApi').CalendarVerifiedWorkerContext,
    request: import('../../types/calendarApi').CalendarWorkerSettleRequest,
    now: number,
  ): Promise<import('../../types/calendarApi').CalendarWorkerDecision>;
  reconcile(
    context: import('../../types/calendarApi').CalendarVerifiedWorkerContext,
    request: import('../../types/calendarApi').CalendarWorkerReconcileRequest,
    now: number,
  ): Promise<import('../../types/calendarApi').CalendarWorkerDecision>;
}
