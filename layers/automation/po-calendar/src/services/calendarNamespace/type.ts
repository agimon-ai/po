import type { LoopInstanceSnapshot, LoopLauncherSummary } from '../../schemas/loopLaunchers';
import type { CalendarEvent } from '../../types/calendar';
import type { CalendarEventPage, CalendarHistoryView, CalendarHostInventory } from '../../types/calendarApi';
import type { CalendarApproval, CalendarReview } from '../calendarApproval/type';

/** One implementation behind both the direct Calendar tools and the `calendar` namespace. */
export interface CalendarOperations {
  create(input: unknown): Promise<CalendarEvent>;
  list(input?: unknown): Promise<CalendarEventPage>;
  /** The hosts this session's Home coordinator may address. Home coordinator only. */
  hosts(): Promise<CalendarHostInventory>;
  /**
   * `expectedRevision` is checked atomically with the write. A `review` that names another owner routes to that
   * saved owner, only while this session is still a coordinator that reaches the event at the reviewed revision.
   */
  update(id: string, patch: unknown, expectedRevision?: number, review?: CalendarReview): Promise<CalendarEvent>;
  /** One event this session may change, including the one an Ask Po session was opened for. */
  get(id: string): Promise<CalendarEvent | undefined>;
  /** Pause, resume and cancel take a `review` like `update`. Run-now never runs on another owner's event. */
  action(
    id: string,
    action: 'pause' | 'resume' | 'cancel' | 'run-now',
    review?: CalendarReview,
  ): Promise<CalendarEvent>;
  /**
   * Another owned host, only through the Calendar host pair and only with the review the person approved for that
   * host, event and revision. Never falls back to this host.
   */
  hostUpdate(hostId: string, id: string, patch: unknown, review: CalendarReview): Promise<CalendarEvent>;
  hostAction(
    hostId: string,
    id: string,
    action: 'pause' | 'resume' | 'cancel',
    review: CalendarReview,
  ): Promise<CalendarEvent>;
  history(id: string, cursor?: string): Promise<CalendarHistoryView>;
  loopStart(input: unknown, signal?: AbortSignal): Promise<LoopInstanceSnapshot | undefined>;
  loopList(): Promise<{
    launchers: LoopLauncherSummary[];
    instances: LoopInstanceSnapshot[];
  }>;
  loopStop(input: unknown): Promise<{ stopped: boolean }>;
}

export interface CalendarNamespaceOptions {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly operations: CalendarOperations;
  readonly approval: CalendarApproval;
  /** Throws once the owning Calendar session has closed. */
  readonly signal?: AbortSignal;
  assertAvailable(): void;
}
