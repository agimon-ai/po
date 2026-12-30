import type { IntelligenceAudience, IntelligenceDeltaBatch, IntelligenceLane } from '@agimon-ai/po-core/intelligence';

/** Structural mirror of po/wake-records ObjectiveWindow; avoids direct po-wake dependency. */
export interface WakeObjectiveWindowLike {
  readonly id: string;
  readonly start: number;
  readonly end: number;
}

/** Structural mirror of po/wake-records WakeRecord; avoids direct po-wake dependency. */
export interface WakeRecordLike {
  readonly source: string;
  readonly title: string;
  readonly covers: boolean;
  readonly due?: boolean;
  readonly progress?: string;
  readonly deliveryKey?: string;
  readonly isCurrent?: () => Promise<boolean>;
  readonly delivered?: () => Promise<void>;
  readonly objectiveWindow?: WakeObjectiveWindowLike;
  readonly linkedObjectiveWindow?: WakeObjectiveWindowLike;
  readonly waitingObjectiveWindow?: WakeObjectiveWindowLike;
  readonly line?: string;
  readonly prompt?: string;
  readonly dueAt?: number;
}

/** Host-private lifecycle callbacks retained strictly outside adapted intelligence evidence. */
export interface HostPrivateWakeRecordCallbacks {
  readonly source: string;
  readonly isCurrent?: () => Promise<boolean>;
  readonly delivered?: () => Promise<void>;
}

/**
 * Input batch passed to the detached wake record adapter.
 * Defaults to private personal audience when omitted so callers fail safe.
 */
export interface LegacyWakeRecordInput {
  readonly source: string;
  readonly records: readonly unknown[];
  readonly audience?: IntelligenceAudience;
  readonly lane?: IntelligenceLane;
  readonly observedAt?: number;
  readonly defaultTtlMs?: number;
}

/** Options controlling detached wake record adaptation. */
export interface WakeRecordAdapterOptions {
  readonly now?: () => number;
  readonly defaultTtlMs?: number;
  readonly maxSummaryChars?: number;
}

/**
 * Adapts po/wake-records payloads into detached, immutable intelligence batches
 * while keeping isCurrent() and delivered() callbacks strictly host-private.
 * Never schedules or registers duplicate wake records.
 */
export interface IntelligenceRecordAdapter {
  /** Adapts legacy po/wake-records payloads into typed intelligence batches. */
  adapt(input: LegacyWakeRecordInput): IntelligenceDeltaBatch;
  /** Revalidate a host-private record ref. Unknown refs fail closed (false). */
  isCurrent(recordRef: string): Promise<boolean>;
  /** Invoke the host-private delivered() callback if present. Returns true if invoked. */
  markDelivered(recordRef: string): Promise<boolean>;
  /** Host-only inspection of whether private callbacks are stored for a ref. */
  hasPrivateCallbacks(recordRef: string): boolean;
  /** Release stored host-private callbacks for a single opaque record ref. */
  release(recordRef: string): void;
  /** Clear all stored host-private callbacks. */
  clear(): void;
  /** Number of currently retained host-private callback entries. */
  readonly privateRefCount: number;
}
