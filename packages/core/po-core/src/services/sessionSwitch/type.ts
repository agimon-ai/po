/** Local contracts of the session settings switch coordinator. */
import type { Clock, Deferred, Latch } from 'effect';

import type {
  SessionSwitchAdmission,
  SessionSwitchFence,
  SessionSwitchOps,
  SessionSwitchOutcome,
  SessionSwitchRequest,
  SessionSwitchStatus,
  SessionSwitchValues,
} from '../../schemas/sessionSwitch';

export interface OutcomeDetail {
  terminalPhase?: 'complete' | 'failed';
  failedAxes: string[];
  collapsed: boolean;
}

export interface SwitchReceipt extends SessionSwitchStatus {
  /** Outstanding decision carried across a different batch's successful write. */
  recovery?: Pick<
    SessionSwitchStatus,
    'id' | 'from' | 'to' | 'reason' | 'retryable' | 'restored' | 'canSkipCompaction' | 'compactionFailed'
  >;
  /** Mode removals need the queue base even when the running batch only changes sampler settings. */
  queuedFrom?: SessionSwitchValues;
  outcomes?: SessionSwitchOutcome[];
  details?: Array<OutcomeDetail & { requestId: string }>;
  session: string;
  branch: string;
  revision: number;
  /** Monotonic per session, bumped on every save. Restore keeps the highest. */
  seq?: number;
  authority: string;
  checkpoint?: string;
  summaryAttempt?: string;
  batchSize?: number;
  authorities?: string[];
}

export interface SessionSwitchReservation {
  waitForIdle(signal: AbortSignal): Promise<void>;
  release(applied: boolean): void;
  handoff?(id: string): SessionSwitchReservation;
}
export interface SwitchPorts {
  interactive?: boolean;
  session: string;
  source(signal?: AbortSignal): Promise<{ branch: string; revision: number; settings: string }>;
  reserve(id: string): SessionSwitchReservation;
  canSkipCompaction?(signal: AbortSignal, from: SessionSwitchValues, to: SessionSwitchValues): Promise<boolean>;
  shouldCompact?(signal: AbortSignal, from: SessionSwitchValues, to: SessionSwitchValues): Promise<boolean>;
  verifyFit?(signal: AbortSignal, from: SessionSwitchValues, to: SessionSwitchValues): Promise<void>;
  compact(
    id: string,
    instructions: string,
    signal: AbortSignal,
    beginCommit: () => boolean,
    summaryAttempt: string,
  ): Promise<string | undefined>;
  checkpointCurrent(id: string, signal?: AbortSignal): Promise<boolean>;
  save(receipt: SwitchReceipt, signal?: AbortSignal): Promise<void>;
  applying<T>(id: string, apply: () => Promise<T>): Promise<T>;
  applicationId(): string | undefined;
  report(error: unknown): void;
  timeoutMs?: number;
  /** Composite validation supplements member validation. Only applyTarget replaces per-member writes. */
  readCommitted?(signal?: AbortSignal): Promise<SessionSwitchValues>;
  validateTarget?(from: SessionSwitchValues, to: SessionSwitchValues, signal?: AbortSignal): Promise<void>;
  snapshot?(signal?: AbortSignal): Promise<unknown>;
  applyTarget?(from: SessionSwitchValues, to: SessionSwitchValues, fence?: SessionSwitchFence): Promise<void>;
  rollback?(snapshot: unknown): Promise<void>;
  /** Overrides for tests and hosts; defaults come from SwitchQuietMs / SwitchCollectCapMs. */
  quietMs?: number;
  collectCapMs?: number;
  clock?: Clock.Clock;
}

/** Private host marker: never combine opaque mode actions or different hosts. */
export const selectionOwner = Symbol('selectionOwner');
export interface SelectionRequest extends SessionSwitchRequest {
  [selectionOwner]?: { host: object; resolve(final: SessionSwitchValues): Promise<void> };
}
export interface Member extends SelectionRequest {
  /** A later member failure cannot undo a completed, irreversible action. */
  runtimeApplied?: boolean;
  ops: SessionSwitchOps;
}

export interface Pending {
  id: string;
  members: Member[];
  deferred: Deferred.Deferred<SessionSwitchStatus>;
  admission: SessionSwitchAdmission;
}

export interface Active {
  pending: Pending;
  receipt: SwitchReceipt;
  base: SessionSwitchValues;
  target: SessionSwitchValues;
  stage: 'waiting' | 'compacting' | 'applying';
  controller: AbortController;
  /** Per-phase controller: aborted to supersede or collapse an idle wait or compaction attempt. */
  attempt: AbortController;
  sealed?: boolean;
  withoutCompaction?: boolean;
  committing?: boolean;
  mutation?: Promise<void>;
  collapsed: boolean;
  quietMs: number;
  quietUntil: number;
  collectCapMs: number;
  capUntil: number;
  wake: Latch.Latch;
  version: number;
  reservation: SessionSwitchReservation;
  queued?: Pending;
}
