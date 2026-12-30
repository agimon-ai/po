import type { PoWorkflowRunRef } from '@agimon-ai/po-core/workflow';

export type CalendarOwner =
  | { level: 'global'; principal?: { issuer: string; subject: string } }
  | { level: 'workspace'; workspaceId: string; hostId?: string }
  | {
      level: 'session';
      workspaceId: string;
      sessionId: string;
      hostId?: string;
    };
export type CalendarSchedule =
  | { kind: 'once'; at: number; tz: string; randomDelaySeconds?: number }
  | { kind: 'interval'; seconds: number; randomDelaySeconds?: number }
  | { kind: 'cron'; expr: string; tz: string; randomDelaySeconds?: number };
export type CalendarTarget =
  | { kind: 'newSession'; workspaceId: string; cwd: string; hostId?: string }
  | { kind: 'existingSession'; sessionId: string; hostId?: string };
export type CalendarEventStatus = 'active' | 'paused' | 'cancelled' | 'done';
export type CalendarOccurrenceState =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'skipped'
  | 'interrupted'
  | 'blocked';
export type CalendarJson = null | boolean | number | string | CalendarJson[] | { [key: string]: CalendarJson };
/** The agent setup a new-session fire starts with. Omitted axes use the workspace defaults. */
export interface CalendarAssignment {
  profile?: string;
  domains?: string[];
  preset?: string;
  modes?: string[];
}
/** A repository workflow the fire launches. `prompt` is the launch override, not a prompt for the session. */
export interface CalendarWorkflow {
  key: string;
  inputs?: Record<string, string>;
  prompt?: string;
}
/** A plugin action a registered loop launcher runs once per fire. */
export interface CalendarAction {
  launcherId: string;
  input: Record<string, CalendarJson>;
}
/** Set only by the event sync service: the contributing package and its own id for the event. */
export interface CalendarEventSource {
  packageName: string;
  externalId: string;
}
/** Host-qualified origin, distinct from storage authority and execution host. */
export interface CalendarJobOrigin {
  hostId: string;
  owner: CalendarOwner;
  principal?: { issuer: string; subject: string };
  workspaceId?: string;
}
export interface CalendarJobLane {
  securityScope: string;
  /** Resolved setup digest, not merely the profile name. */
  setupDigest: string;
  targetHostId?: string;
}
export interface CalendarCentralJob {
  origin: CalendarJobOrigin;
  lane: CalendarJobLane;
  /** Portable work resolves its directory on the worker, never from target.cwd. */
  portable?: boolean;
  pendingExpiryMs?: number;
  /** Central jobs are private unless explicitly shared within their admitted workspace. */
  visibility?: 'private' | 'shared';
}
export interface CalendarExecutionSnapshot {
  readonly event: Readonly<CalendarEventInput>;
  readonly digest: string;
}
/** Public queue history never contains reservation credentials. */
export interface CalendarOccurrenceJob {
  readonly sequence: number;
  readonly enqueuedAt: number;
  readonly expiresAt: number;
  readonly idempotencyKey: string;
  readonly lane: Readonly<CalendarJobLane>;
  readonly snapshot: CalendarExecutionSnapshot;
  phase: 'pending' | 'reserved' | 'started' | 'settled' | 'expired' | 'cancelled' | 'unknown';
  claimantHostId?: string;
}
/** Server-authored and immutable: the session that created an event, independent of its owner. `profile` is the applied one, never requested. */
export interface CalendarCreator {
  hostId: string;
  workspaceId?: string;
  /** Creator-session-specific starter fingerprint; never supplied by a draft. */
  personKey?: string;
  sessionId: string;
  profile?: string;
}
export type CalendarCreatorSource = () =>
  | Omit<CalendarCreator, 'hostId'>
  | Promise<Omit<CalendarCreator, 'hostId'>>
  | undefined;
/** Exactly one of `prompt`, `workflow` or `action` drives a fire. */
export interface CalendarEventInput {
  title: string;
  centralJob?: CalendarCentralJob;
  prompt?: string;
  workflow?: CalendarWorkflow;
  action?: CalendarAction;
  assignment?: CalendarAssignment;
  owner: CalendarOwner;
  /** Absent on legacy events and on events made outside a session. */
  createdBy?: CalendarCreator;
  schedule: CalendarSchedule;
  target: CalendarTarget;
}
/** Untrusted write policy. The admitted source fills origin and lane before persistence. */
export type CalendarEventDraft = Omit<CalendarEventInput, 'centralJob'> & {
  centralJob?: Partial<CalendarCentralJob>;
};
export interface CalendarEvent extends CalendarEventInput {
  homeHostId: string;
  /** Only the reviewed host write sets this. Recheck creator profile and trust at delivery. */
  assistantFollowUp?: true;
  id: string;
  revision: number;
  status: CalendarEventStatus;
  pauseReason?: string;
  source?: CalendarEventSource;
  /** Set by the store for a title not derived from a private prompt. Legacy titles have no marker. */
  peerTitleSafe?: true;
  /** When the next run fires: the nominal tick plus its deterministic random delay. */
  nextDueAt: number | null;
  /** The nominal tick behind `nextDueAt`. Set only for a delayed schedule; absent means `nextDueAt` is nominal. */
  nominalDueAt?: number;
  createdAt: number;
  updatedAt: number;
}
/** Omission keeps a field; `null` clears an optional one. */
export type CalendarEventPatch = Partial<
  Pick<CalendarEvent, 'title' | 'schedule' | 'target' | 'status' | 'pauseReason'> & {
    prompt: string | null;
    workflow: CalendarWorkflow | null;
    action: CalendarAction | null;
    assignment: CalendarAssignment | null;
    centralJob: CalendarCentralJob | null;
  }
>;
export interface CalendarOccurrence {
  centralJob?: CalendarOccurrenceJob;
  id: string;
  eventId: string;
  revision: number;
  dueAt: number;
  state: CalendarOccurrenceState;
  skippedCount: number;
  /** Inclusive last missed due time. The dueAt is the first missed due time. */
  skipUntil?: number;
  /** The nominal tick of a delayed scheduled fire; `dueAt` is the delayed time. Absent otherwise. */
  nominalAt?: number;
  sessionId?: string;
  error?: string;
  /** The launch receipt of a workflow fire. Success means the launch was accepted. */
  workflowRun?: PoWorkflowRunRef;
  /** What a plugin action reported once its own work settled. */
  summary?: string;
  createdAt: number;
  updatedAt: number;
}
export type CalendarNoticeOutcome = 'succeeded' | 'failed' | 'cancelled' | 'interrupted' | 'unknown';
/** A bounded, restart-safe completion notice for one new-session occurrence. It never carries prompt or error text. */
export interface CalendarNotice {
  occurrenceId: string;
  eventId: string;
  title: string;
  /** The verified creator or same-profile stand-in, in the workspace the run was placed in. */
  recipient: { sessionId: string; workspaceId: string };
  state: 'running' | 'awaiting-workflow' | 'pending' | 'delivered' | 'unavailable';
  outcome?: CalendarNoticeOutcome;
  /** Absent run key or workspace marks an older receipt, which stays pending without provable evidence. */
  workflowRun?: { runId: string; ownerSessionId: string; runKey?: string; registryWorkspace?: string };
  /** The session Calendar created for the run, so its own report and this outcome merge into one. */
  childSessionId?: string;
  createdAt: number;
  updatedAt: number;
}
export type CalendarNoticeUpdate = Partial<Pick<CalendarNotice, 'state' | 'outcome' | 'workflowRun'>>;
export interface CalendarNoticeSeed {
  recipient: CalendarNotice['recipient'];
  title: string;
  childSessionId?: string;
}
export type CalendarOccurrencePatch = Partial<
  Pick<
    CalendarOccurrence,
    'state' | 'skippedCount' | 'skipUntil' | 'nominalAt' | 'sessionId' | 'error' | 'workflowRun' | 'summary'
  >
>;
