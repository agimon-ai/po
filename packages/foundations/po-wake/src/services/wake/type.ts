import type { ParentContextCursor } from '@agimon-ai/po-core/childSession';
import type { PoHeadlessExecutionContext, PoHeadlessHostService } from '@agimon-ai/po-core/headless';
// po-assistant-terminology: ignore - po-core export, renamed by the core step
import type {
  PoHubSessionExecutionState,
  PoScopedWaitAdmission,
  PoSessionAssistant,
} from '@agimon-ai/po-core/hubChannel';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import type { ProfileRuntimeSnapshot } from '@agimon-ai/po-profile';

import type { WakeDecision } from '../../schemas/wakeDecision';
import type { WakeProvider, WakeRecord, WakeSlot, WakeSourceCoverage } from '../../schemas/wakeRecords';
import type { WakeDeadline, WakeOwner, WakePlan, WakePlannerSettings, WakePlanOrigin } from '../wakeDeadlines/type';
import type { WakeEvaluationPromptInput } from '../wakeEvaluator/type';
import type { OpportunityEntityRef, OpportunityWindow } from '../wakeOpportunityPolicy/type';
import type { OpportunityFailureClass, WakeOpportunityStore } from '../wakeOpportunityStore/type';
import type { WakeDelivery } from '../wakeRoot/type';
import type { WakeEvaluatorUsage, WakeFailureReason, WakeFailureStage, WakeTelemetry } from '../wakeTelemetry/type';

export interface WakeSetupEntry {
  readonly source: string;
  readonly key: string;
  readonly lines: readonly string[];
}

/** Every provider's records, or unavailable when any provider could not answer. Unavailable is never empty. */
export type WakeRecordsRead =
  | {
      status: 'ok';
      records: readonly WakeRecord[];
      guidance: readonly string[];
      setups: readonly WakeSetupEntry[];
      sourceCoverage: WakeSourceCoverage;
      providerFallbackCovered: boolean;
    }
  | { status: 'unavailable'; reason: string };

/** Why this session wakes when it does, for `/wake` and `wakeAdmin.read()`. Never carries a nudge's text. */
export interface WakeDescription {
  /** True when this session is a person-designated trusted assistant. */
  trustedAssistant: boolean;
  // po-assistant-terminology: ignore - public wake.describe period source value
  period: { ms: number; minMs?: number; maxMs?: number; source: 'bot' | 'profile' | 'default' };
  deadlines: { slot: WakeSlot; at: number; origin?: WakePlanOrigin }[];
  /** The newest `po.wake-outcome` entry, when the session has one. */
  last?: WakeOutcomeEntry;
}

/** One delivery or planner result, journaled as `po.wake-outcome`. Never carries a nudge's text. */
export interface WakeOutcomeEntry {
  reason?: import('../../schemas/wakeCheckpoint').IdleReason;
  at: number;
  kind: WakeSlot | 'check-in' | 'planner';
  status: string;
}

type WakeMessage = Parameters<NonNullable<PoHeadlessExecutionContext['session']['admitMessage']>>[0];

/** Optional host authority for automatic wake input. False refuses delivery without retry. */
export interface WakeAdmission {
  authorize(): Promise<boolean>;
  /** Register the session-translated notice, including a refusal before session boot. */
  onRefused?(notify: () => Promise<void>): () => void;
  /** Only a host that fences the entire turn may implement this. */
  submitScoped?(
    message: WakeMessage,
    requestId: string,
    attestation: PoScopedWaitAdmission,
    verify?: () => Promise<boolean>,
  ): Promise<{ settled: Promise<void> } | false>;
  submit(
    message: WakeMessage,
    requestId: string,
    verify?: () => Promise<boolean>,
  ): Promise<{ settled: Promise<void> } | false>;
}

export const WAKE_ADMISSION_CONTRACT = defineServiceContract<WakeAdmission>()('po/wake-admission', {
  scope: 'host',
  description: 'Authorize and submit assistant wake nudges for the host that owns the session.',
});
export interface WakeEvaluationRequest {
  readonly row: WakeDeadline;
  readonly prompt: WakeEvaluationPromptInput;
  readonly signal: AbortSignal;
  /** Unique per-attempt telemetry identity shared by fork, evaluator, and wake spans. */
  readonly evaluationId?: string;
  /** Rechecks liveness, profile fence, deadline currency, and reconcile generation. */
  readonly isCurrent: () => Promise<boolean>;
}

export type WakeEvaluationFailureReason = WakeFailureReason;

/** Verified structural metadata used to register, reserve, deduplicate, and acknowledge an opportunity. */
export interface WakeOpportunityMetadata {
  readonly ownerPrincipal: string;
  readonly partitionKey: string;
  readonly entityIds: readonly OpportunityEntityRef[];
  readonly window: OpportunityWindow;
  readonly proposedOutcome: string;
  readonly evidenceRevision: string;
  readonly eligibleAt: number;
  readonly expiresAt?: number | null;
  /** The decision cites work the owner asked for, so it has no cooldown and its own daily limit. */
  readonly ownerRequested?: boolean;
  /** The decision cites work that is due, so a question waiting for the person does not hold it back. */
  readonly due?: boolean;
}

export type WakeEvaluationResult =
  | { readonly status: 'disabled' }
  | {
      readonly status: 'act';
      readonly commitCheckpoint?: () => Promise<void>;
      readonly decision: Extract<WakeDecision, { shouldAct: true }>;
      readonly syncedCursor: ParentContextCursor;
      /** Atomic freshness predicate verified immediately before admitting the decision. */
      readonly verifyFresh?: () => Promise<boolean>;
      /** Optional verified metadata enabling durable Phase 3 opportunity deduplication, budget, and ack lifecycle. */
      readonly opportunity?: WakeOpportunityMetadata;
      readonly durationMs?: number;
      readonly turnsUsed?: number;
      readonly schemaCorrections?: number;
      readonly freshnessRefreshes?: number;
      readonly model?: string;
      readonly usage?: WakeEvaluatorUsage;
    }
  | {
      /** A reminder whose evidence is all known and the same as the last quiet check. No model ran. */
      readonly status: 'unchanged';
      /** Time until something changes by time alone. */
      readonly nextDelayMs?: number;
      readonly durationMs?: number;
      readonly turnsUsed?: undefined;
      readonly schemaCorrections?: undefined;
      readonly freshnessRefreshes?: undefined;
      readonly model?: undefined;
      readonly usage?: undefined;
    }
  | {
      readonly status: 'no-op';
      readonly commitCheckpoint?: () => Promise<void>;
      readonly decision: Extract<WakeDecision, { shouldAct: false }>;
      readonly syncedCursor?: ParentContextCursor;
      readonly durationMs?: number;
      readonly turnsUsed?: number;
      readonly schemaCorrections?: number;
      readonly freshnessRefreshes?: number;
      readonly model?: string;
      readonly usage?: WakeEvaluatorUsage;
    }
  | {
      readonly status: 'superseded';
      readonly reason: 'superseded' | 'revoked' | 'aborted';
      readonly durationMs?: number;
      readonly turnsUsed?: number;
      readonly schemaCorrections?: number;
      readonly freshnessRefreshes?: number;
      readonly model?: string;
      readonly usage?: WakeEvaluatorUsage;
    }
  | {
      readonly status: 'unavailable';
      readonly reason: WakeEvaluationFailureReason;
      readonly failureStage?: WakeFailureStage;
      /** Defer to the next regular horizon instead of retrying promptly (e.g. invalid config / schema exhaustion). */
      readonly defer?: boolean;
      /** Optional explicit failure class for durable Phase 3 retry policy. */
      readonly failureClass?: OpportunityFailureClass;
      readonly durationMs?: number;
      readonly turnsUsed?: number;
      readonly schemaCorrections?: number;
      readonly freshnessRefreshes?: number;
      readonly model?: string;
      readonly usage?: WakeEvaluatorUsage;
    };

export interface WakeOptions {
  admission?: () => WakeAdmission | undefined;
  /** The live host-owned assistant marker for this exact session, else undefined. */
  trustedAssistant: () => PoSessionAssistant | undefined;
  /** The providers registered for this session right now. */
  providers: () => readonly WakeProvider[];
  session: () => PoHeadlessHostService['context']['session'] | undefined;
  profile: () => ProfileRuntimeSnapshot | undefined;
  /** The current model and the host's stateless completion capabilities. */
  completion: () => Pick<PoHeadlessExecutionContext, 'model' | 'textCompletion' | 'toolCompletion'> | undefined;
  /** The host-wide planner choice, read per planning call. */
  planner?: () => Promise<WakePlannerSettings>;
  /** The person's IANA zone, for the wake planner. */
  timeZone?: () => string | undefined;
  plannerTimeoutMs?: number;
  timer: {
    schedule(slot: WakeSlot, at: number, preserve?: boolean): Promise<void>;
    cancel(slot: WakeSlot): Promise<void>;
    /** The pending `self` wake, if any. */
    planned(): Promise<WakeDeadline | undefined>;
    /** Optional deadline reader used to avoid postponing overdue reminders on profile period change. */
    deadlines?(): Promise<readonly WakeDeadline[]>;
    /** Write the `self` wake; a model plan never replaces the assistant's. False when not written. */
    plan(plan: WakePlan): Promise<boolean>;
    /** Delete a model-planned `self` wake; the assistant's own stays. */
    dropModelPlan(): Promise<void>;
  };
  /** Optional privacy-safe telemetry sink. */
  telemetry?: WakeTelemetry;
  /** Optional hook to route coalesced deadline reconciliation through session authorization/readiness checks. */
  requestReconcile?: () => void;
  /** Optional proactive wake evaluator (ephemeral read-only fork). When present, all due slots evaluate before admission. */
  evaluate?: (request: WakeEvaluationRequest) => Promise<WakeEvaluationResult>;
  /** Optional retry cap for transient evaluator failures per deadline requestId. Defaults to 3. */
  maxEvaluationRetries?: number;
  /** Durable opportunity owner (workspaceId + sessionId). Required alongside `opportunities` to enable Phase 3 persistence. */
  owner?: WakeOwner;
  /** Optional Phase 3 durable opportunity, disposition, and retry store. */
  opportunities?: WakeOpportunityStore;
  readExecutionState: () => Promise<PoHubSessionExecutionState | undefined>;
  signal: AbortSignal;
  now?: () => number;
  warn?: (message: string) => void;
}

export type WakeOutcome =
  | 'deferred'
  // po-assistant-terminology: ignore - public settle status value
  | 'not-bot'
  | 'no-record'
  | 'no-input'
  | 'nudge-only'
  | 'passive-only'
  | 'duplicate'
  | 'covered'
  | 'planned'
  | 'planning'
  | 'unavailable'
  | 'fenced';

export interface Wake {
  due(row: WakeDeadline, current: () => Promise<boolean>): Promise<WakeDelivery>;
  settled(event: { runId?: unknown; aborted?: unknown }): Promise<WakeOutcome>;
  recover(): Promise<WakeOutcome>;
  /** A run started: withdraw a routine wake that has not fired, so it only fires after a quiet period. */
  started(): Promise<void>;
  /** Unconditional turn bookkeeping outside auth/readiness guards. */
  turnStarted(): void;
  turnEnded(): void;
  resetTurnState(): void;
  /** Coalesced notification that a wake provider's underlying state changed. */
  notifyChanged(): void;
  /** Reconcile routine deadlines without admitting a message or invoking the side planner. */
  reconcileDeadlines(): Promise<WakeOutcome>;
  /** Recompute only the `reminder` deadline after a ready profile period change. */
  onProfilePeriodChanged(): Promise<void>;
}
