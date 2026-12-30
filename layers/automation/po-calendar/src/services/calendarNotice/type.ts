import type { PoChildReportService, PoHubSessionService } from '@agimon-ai/po-core/hubChannel';
import type { PoWorkflowOutcomeService } from '@agimon-ai/po-core/workflow';
import type { Cause, Effect } from 'effect';

import type { CalendarStore } from '../calendarStore/type';

/** A recipient session's own door for custom messages; only that session can admit into itself. */
export interface CalendarNoticeSink {
  admit(
    message: { type: string; text: string; details: unknown },
    delivery: 'followUp' | 'append',
    requestId: string,
  ): Promise<void>;
}
export interface CalendarNoticesOptions {
  run: import('../calendarRoot/type').CalendarRun;
  outcomes?: Parameters<CalendarNotices['watchWorkflows']>[0];
  store: Pick<CalendarStore, 'notices' | 'notice' | 'setNotice'>;
  sessions: Pick<PoHubSessionService, 'scopes' | 'dormant'>;
  /** The host's child-report ledger, when bound. It owns delivery; the legacy sink path runs only without it. */
  childReports?: () => Pick<PoChildReportService, 'reportFromHost'> | undefined;
  onError: (error: unknown) => void;
  /** Re-read interval while a workflow waits. */
  pollMs?: number;
  arm?: (at: number | undefined) => void;
  now?: () => number;
}
export interface CalendarNotices {
  readonly processEffect: Effect.Effect<void, Cause.UnknownError>;
  /** A recipient session mounted Calendar. Its pending notices are appended without a turn. */
  attach(session: { sessionId: string; workspaceId: string }, sink: CalendarNoticeSink): () => void;
  /** The host's outcome-only workflow evidence, bound once at the root. Absent or unproven means waiting. */
  watchWorkflows(read: () => PoWorkflowOutcomeService | undefined): () => void;
  /** Reconcile waiting workflows and deliver pending notices. Safe to call at any time. */
  process(): Promise<void>;
  /** Retry failed deliveries while a recipient is mounted. */
  retry(): Promise<void>;
  dispose(): void;
}
