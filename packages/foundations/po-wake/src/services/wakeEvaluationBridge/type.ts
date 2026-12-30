import type { EphemeralFork, ForkIdleState, ParentContextCursor } from '@agimon-ai/po-core/childSession';
import type { PoInvocationService } from '@agimon-ai/po-core/pluginAbi';

import type { WakeEvaluatorIdleGateResult } from '../wakeEvaluator/type';

/** Main-session lifecycle signals treated as reconciliation hints to inspect committed entries. */
export type WakeMainSessionSignal = 'message_end' | 'agent_start' | 'agent_settled';

/** Minimal committed parent entry shape observed by the wake evaluation bridge. */
export interface WakeMainCommittedEntry {
  readonly id: ParentContextCursor;
  readonly type: string;
  readonly timestamp?: number;
  readonly customType?: string;
  readonly role?: string;
  readonly source?: string;
  readonly message?: Readonly<Record<string, unknown>>;
  readonly data?: unknown;
  readonly text?: string;
}

/** Snapshot returned when reading committed parent entries after an optional cursor. */
export interface WakeMainEntriesSnapshot {
  readonly entries: readonly WakeMainCommittedEntry[];
  readonly headEntryId: ParentContextCursor | undefined;
  /** True when parent compaction or branching invalidated `afterEntryId`. */
  readonly cursorInvalidated?: boolean;
}

/** Parent activity snapshot used to wait boundedly for main settlement. */
export interface WakeMainActivity {
  readonly isIdle: boolean;
  readonly hasPendingMessages: boolean;
  readonly operationId?: string;
}

/**
 * Narrow observation interface backed by the main session host.
 * Never mutates parent history or interrupts main execution.
 */
export interface WakeMainSessionObserver {
  subscribe(listener: (signal: WakeMainSessionSignal) => void): () => void;
  readCommittedEntries(afterEntryId?: ParentContextCursor): Promise<WakeMainEntriesSnapshot>;
  activity(): Promise<WakeMainActivity>;
  waitForIdle?(signal: AbortSignal): Promise<void>;
}

/** Three-cursor synchronization state tracked across a single wake evaluation run. */
export interface EvaluationSyncState {
  readonly forkAt: ParentContextCursor;
  readonly latestObservedMainEntryId: ParentContextCursor | undefined;
  /** Entry cursor acknowledged/consumed by the fork; never advanced merely when a steer is enqueued. */
  readonly lastSyncedMainEntryId: ParentContextCursor | undefined;
  readonly reevaluations: number;
  readonly packetRefreshes?: number;
  readonly cursorInvalidated: boolean;
  readonly authorityFingerprint?: string;
  readonly evidenceRevision?: string;
}

/** Result returned by `WakeEvaluationBridgeOptions.refreshEvidenceIfChanged`. */
export type WakeEvidenceRefreshCheckResult =
  | { readonly status: 'unchanged' }
  | {
      readonly status: 'refreshed';
      readonly promptText: string;
      readonly evidenceRevision?: string;
    }
  | { readonly status: 'revoked' }
  | { readonly status: 'stale' };

export interface WakeEvaluationBridgeOptions {
  readonly runId: string;
  readonly observer: WakeMainSessionObserver;
  /** Optional abort signal scoped to the evaluation run. */
  readonly signal?: AbortSignal;
  /** Returns false when the parent session is no longer live. */
  readonly live?: () => boolean;
  /** Optional profile token/generation reader; a change discards the evaluation as superseded. */
  readonly profileToken?: () => string | number | undefined;
  /** Optional async authority fence rechecked before accepting a decision. */
  readonly isAuthorized?: () => boolean | Promise<boolean>;
  /** Optional host-verified authority fingerprint; any change cancels immediately as revoked. */
  readonly authorityFingerprint?: () => string | undefined;
  /** Optional evidence revision vector; changes allow at most `maxPacketRefreshes` refresh(es) within `maxReevaluations`. */
  readonly evidenceRevision?: () => string | undefined;
  /** Optional callback to refresh the steering packet when `evidenceRevision` changes. Returns false if unavailable or revoked. */
  readonly onRefreshEvidence?: () => Promise<boolean>;
  /**
   * Optional async live evidence check invoked before accepting a decision.
   * When `allowRefresh` is false, any changed evidence must not mutate state and should return `stale`.
   */
  readonly refreshEvidenceIfChanged?: (options: {
    readonly allowRefresh: boolean;
  }) => Promise<WakeEvidenceRefreshCheckResult>;
  /** Maximum number of packet refreshes allowed within `maxReevaluations`. Defaults to 1. */
  readonly maxPacketRefreshes?: number;
  /** Maximum freshness re-evaluations inside the pre-handoff gate. Defaults to 2. */
  readonly maxReevaluations?: number;
  /** Coalescing window for rapid lifecycle bursts before calling `fork.steer()`. Defaults to 25ms. */
  readonly coalesceMs?: number;
  /** Poll interval when `observer.waitForIdle` is unavailable. Defaults to 25ms. */
  readonly pollIntervalMs?: number;
  /** Maximum number of entries included in a single sanitized delta batch. Defaults to 16. */
  readonly maxEntriesPerDelta?: number;
  /** Maximum characters emitted per entry inside a delta. Defaults to 600. */
  readonly maxEntryChars?: number;
  /** Maximum total characters emitted in one delta message. Defaults to 4_000. */
  readonly maxDeltaChars?: number;
  /** Optional admitted invocation runner for Effect-backed waits. */
  readonly invocation?: PoInvocationService;
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number;
}

export interface WakeEvaluationBridge {
  /** Snapshot of the three cursors and re-evaluation count. */
  state(): EvaluationSyncState;
  /**
   * Attaches the bridge to an opened `EphemeralFork` and immediately reconciles
   * any startup delta that landed between subscribing and capturing `forkAt`.
   */
  attachFork(fork: EphemeralFork): Promise<void>;
  /**
   * Pre-handoff synchronization gate passed as `beforeAccept` to `evaluateWake()`.
   * Checks abort/deadline/liveness/profile/authority, waits boundedly for main idle,
   * and requests a fresh decision if unseen deltas or cursor invalidation occurred.
   */
  gateIdle(state: ForkIdleState): Promise<WakeEvaluatorIdleGateResult>;
  /** Captures the initial `forkAt` snapshot after subscribing to parent signals. */
  snapshotForkAt(): Promise<ParentContextCursor | undefined>;
  /** Unsubscribes listeners and cancels pending coalescing timers idempotently. */
  dispose(): void;
}
