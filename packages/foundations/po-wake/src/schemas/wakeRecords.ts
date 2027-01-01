import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

export const PO_WAKE_RECORDS_SERVICE = 'po/wake-records';

/**
 * The `resourceType` of a reference on evidence for work the owner asked for and is waiting on. A decision that cites it
 * skips the gap between unasked actions and counts against its own daily limit. The busy check still applies.
 */
export const WAKE_OWNER_REQUEST = 'owner-request';

/** Only explicit links in the same session and exact window may share a line. Bounds are epoch milliseconds. */
interface ObjectiveWindow {
  readonly id: string;
  readonly start: number;
  readonly end: number;
}

/** One piece of standing work a plugin holds for this assistant session. */
export interface WakeRecord {
  /** The plugin package that supplied it. */
  readonly taskId?: number;
  readonly obstacle?: 'approval' | 'waiting' | 'untracked';
  readonly blocksTasks?: readonly number[];
  readonly blocksObjectives?: readonly string[];
  readonly source: string;
  readonly title: string;
  /** True when this record already wakes the assistant within the horizon, so reminders and routines can wait. */
  readonly covers: boolean;
  /** True for work that never fires on its own and is due now, such as a standing task under its target this window. */
  readonly due?: boolean;
  /** Changes whenever due work makes progress, such as today's run count. */
  readonly progress?: string;
  /** Stable, opaque identity of this exact due gap, including progress and window. */
  readonly deliveryKey?: string;
  /** Revalidate the provider and gap immediately before admission. */
  readonly isCurrent?: () => Promise<boolean>;
  /** Persist an idempotent acknowledgement of an admitted line. Never called for previews. */
  readonly delivered?: () => Promise<void>;
  readonly objectiveWindow?: ObjectiveWindow;
  readonly linkedObjectiveWindow?: ObjectiveWindow;
  /** Suppress new objective work while a linked task is blocked, delegated, or running. */
  readonly waitingObjectiveWindow?: ObjectiveWindow;
  /** One private summary line for the reminder text. */
  readonly line?: string;
  /** Private instructions for this record's due work. Wake bounds the text before admission. */
  readonly prompt?: string;
  /** When the current window of recurring work began (epoch ms). Work finished earlier belongs to a window before it. */
  readonly dueSince?: number;
  /** Next state-transition timestamp (epoch ms) when this record becomes due or advances to a new due bucket (e.g. soon -> overrun or next-window rollover). */
  readonly dueAt?: number;
}

/**
 * `reminder` is the delayed check-in fallback; `routine` wakes an idle assistant for due standing work; `self` is the
 * one next nudge the assistant (or the side planner model) planned. Slot names are stored, so they stay.
 */
export type WakeSlot = 'reminder' | 'routine' | 'self' | 'recovery';

export interface WakeProviderSetup {
  readonly key: string;
  readonly lines: readonly string[];
}

/** Aggregate only: never emit provider keys or record text into wake telemetry. */
export interface WakeSourceCoverage {
  readonly sources: number;
  readonly empty: number;
  readonly covered: number;
  readonly gaps: number;
}

export interface WakeProviderState {
  /** Keyed one-shot setup/reconciliation guidance delivered at most once per unchanged key. */
  readonly setup?: WakeProviderSetup;
  /** True only when this provider has verified domain coverage for generic fallback suppression. */
  readonly fallbackCovered?: boolean;
}

export interface WakeProvider {
  readonly source: string;
  /** This session's records. Reject when they cannot be read: an unknown answer is never an empty one. */
  records(at: number, horizonMs: number): Promise<readonly WakeRecord[]>;
  /** Optional provider-level setup guidance and generic fallback coverage state. */
  readState?(at: number, horizonMs: number): Promise<WakeProviderState>;
  readonly guidance?: readonly string[];
}

/** Session service: a plugin registers once and the returned function removes it. */
export interface PoWakeRecordsService {
  register(provider: WakeProvider): () => void;
  /** Notify Wake that provider state changed so routine deadlines can be reconciled cleanly. */
  notifyChanged?(): void;
}

/** The session contract other plugins resolve to register their standing work. */
export const PO_WAKE_RECORDS_CONTRACT = defineServiceContract<PoWakeRecordsService>()('po/wake-records', {
  scope: 'session',
  description:
    "Supply this trusted assistant session's standing work so the wake reminder fires only when nothing covers it.",
});

export interface RecoveryOwner {
  workspaceId: string;
  sessionId: string;
}
export type RecoveryAdmission = (
  kind: 'assessment' | 'resumption',
  key: string,
  verify: () => Promise<boolean>,
) => Promise<boolean>;
/** Blockers own the clocks and eligibility. Wake owns revival, admission and idle release. */
export interface WakeRecovery {
  deadlines(): Promise<readonly (RecoveryOwner & { at: number })[]>;
  due(owner: RecoveryOwner, admit: RecoveryAdmission): Promise<void>;
  onChanged(listener: () => void): () => void;
}
export const PO_WAKE_RECOVERY_CONTRACT = defineServiceContract<WakeRecovery>()('po/wake-recovery', {
  scope: 'host',
  description: 'Reconcile recovery deadlines and deliver fenced assessments through trusted Wake admission.',
});
