import { REMOTE_CONVERSATION_SESSION_PROVENANCE, WORKFLOW_STEP_SESSION_PROVENANCE } from './hubChannel';
import type { PoSessionContext } from './hubChannel';
import { defineServiceContract } from './serverScope';

export const PO_CHILD_REPORT_SERVICE = 'po/child-report';
/** Custom message type of the report a parent session receives. */
export const PO_CHILD_REPORT_TYPE = 'po-child-report';
/** Custom message type of the reminder a child session receives when it idles without reporting. */
export const PO_CHILD_REPORT_STEER_TYPE = 'po-child-report-steer';
/** Background-work provider that keeps a child live until its report is durable. */
export const PO_CHILD_REPORT_WORK_PROVIDER = 'po-session-terminal';

/** Provenance a po-team subagent child carries; it already reports to its parent. */
const SUBAGENT_SESSION_PROVENANCE = 'subagent';
/** A hosted Calendar child settles through its queue occurrence, not a terminal message to its parent. */
export const CALENDAR_OCCURRENCE_SESSION_PROVENANCE = 'calendar-occurrence';
const EXCLUDED_PROVENANCES: ReadonlySet<string> = new Set([
  CALENDAR_OCCURRENCE_SESSION_PROVENANCE,
  WORKFLOW_STEP_SESSION_PROVENANCE,
  REMOTE_CONVERSATION_SESSION_PROVENANCE,
  SUBAGENT_SESSION_PROVENANCE,
]);

/** True for a child session that owes its parent a terminal report. Engine-driven children report another way. */
export function reportsToParent(
  context: Pick<PoSessionContext, 'parentSessionId' | 'provenance'> | undefined,
): boolean {
  return !!context?.parentSessionId && !EXCLUDED_PROVENANCES.has(context.provenance ?? '');
}

export type PoChildReportOutcome = 'done' | 'blocked' | 'failed' | 'cancelled' | 'interrupted';
export type PoChildReportErrorClass =
  | 'model_error'
  | 'faulted'
  | 'prompt_preparation'
  | 'prelaunch'
  | 'steer_cap'
  | 'host_restart'
  | 'child_closed';

/** References and bounded error context a source adds. Never carries prompts or tool output. */
export interface PoChildReportContext {
  readonly source?: 'calendar' | 'workflow' | 'session';
  readonly title?: string;
  readonly eventId?: string;
  readonly occurrenceId?: string;
  readonly runKey?: string;
  readonly runId?: string;
  readonly failedJob?: string;
  readonly errorClass?: PoChildReportErrorClass;
  readonly error?: string;
}

/** A report a host subsystem files for a run it owns, such as a Calendar occurrence or a Workflow run. */
export interface PoChildReportHostInput {
  /** Stable idempotency key, such as `calendar:<occurrenceId>`. */
  readonly key: string;
  /** Absent when the run never got a session. */
  readonly childSessionId?: string;
  readonly parentSessionId: string;
  readonly workspaceId: string;
  readonly outcome: PoChildReportOutcome;
  readonly summary: string;
  readonly context?: PoChildReportContext;
  /** Skip when the child already reported at or after this time (epoch ms). */
  readonly unlessChildReportedSince?: number;
  /**
   * Open a fresh episode for the child and wait for its own report. Set only right before steering the child
   * into a turn, so its idle check runs; otherwise the report is delivered now unless an episode is already open.
   */
  readonly awaitChild?: boolean;
}

export interface PoChildReportEpisode {
  readonly episode: number;
  readonly state: string;
  readonly steers: number;
}

/** The parent session's own door: admits the report as a follow-up turn. */
export interface PoChildReportSink {
  admit(
    message: { type: string; text: string; display: true; details: Record<string, unknown> },
    requestId: string,
  ): Promise<{ settled?: Promise<void> } | void>;
}

/** Host scope. Owns durable delivery of terminal reports from child sessions to their parents. */
export interface PoChildReportService {
  reportFromHost(input: PoChildReportHostInput): Promise<'accepted' | 'merged' | 'skipped'>;
  /** po-session internal: the child's current episode, opening one when none is open. */
  openEpisode(childSessionId: string): Promise<PoChildReportEpisode | undefined>;
  currentEpisode(childSessionId: string): Promise<PoChildReportEpisode | undefined>;
  recordSteer(childSessionId: string, episode: number): Promise<number>;
  reportFromChild(input: {
    readonly childSessionId: string;
    /** A delayed fallback must still own the open episode when the report commits. */
    readonly expectedEpisode?: number;
    readonly expectedHostKey?: string;
    readonly outcome: PoChildReportOutcome;
    readonly text: string;
    readonly fallback?: { readonly errorClass: PoChildReportErrorClass; readonly error?: string };
  }): Promise<{ duplicate: boolean }>;
  attachParentSink(session: { sessionId: string; workspaceId: string }, sink: PoChildReportSink): () => void;
}

export const PO_CHILD_REPORT_CONTRACT = defineServiceContract<PoChildReportService>()(PO_CHILD_REPORT_SERVICE, {
  scope: 'host',
  description: 'Deliver one terminal report per child-session episode to its parent, reviving a dormant parent.',
});
