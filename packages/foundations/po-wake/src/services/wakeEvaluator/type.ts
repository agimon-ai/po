import type { EphemeralFork, ForkIdleState, ParentContextCursor } from '@agimon-ai/po-core/childSession';
import type { SteeringPacket } from '@agimon-ai/po-core/intelligence';

import type { SteeringDecision, SteeringDecisionValidationContext, WakeDecision } from '../../schemas/wakeDecision';
import type { WakeRecord, WakeSlot } from '../../schemas/wakeRecords';
import type { SteeringTypedLink } from '../steeringPrompt/type';
import type { WakePlanOrigin } from '../wakeDeadlines/type';
import type { WakeEvaluatorUsage } from '../wakeTelemetry/type';

export interface WakeEvaluationSetupEntry {
  readonly source: string;
  readonly key: string;
  readonly lines: readonly string[];
}

export interface WakeEvaluationPromptInput {
  readonly checkpointHint?: string;
  readonly slot: WakeSlot;
  readonly now: number;
  readonly timeZone?: string;
  readonly periodMs?: number;
  readonly minPeriodMs?: number;
  readonly maxPeriodMs?: number;
  readonly origin?: WakePlanOrigin;
  readonly selfPrompt?: string;
  readonly records?: readonly WakeRecord[];
  readonly guidance?: readonly string[];
  readonly setups?: readonly WakeEvaluationSetupEntry[];
  readonly maxTurns: number;
  readonly timeoutMs: number;
  /** Optional verified SteeringPacket; when paired with steering validation context, activates SteeringDecision evaluation. */
  readonly steeringPacket?: SteeringPacket;
  readonly steeringTypedLinks?: readonly SteeringTypedLink[];
  readonly supportedCoordinationTargets?: readonly string[];
  readonly supportsCoordination?: boolean;
}

export type WakeEvaluatorDiscardReason =
  | 'invalid_schema'
  | 'provider_error'
  | 'unavailable'
  | 'aborted'
  | 'timeout'
  | 'revoked'
  | 'superseded'
  | 'turn_budget_exhausted';

/** Result returned by an optional pre-handoff synchronization gate before accepting a valid decision. */
export type WakeEvaluatorIdleGateResult =
  | { readonly kind: 'proceed'; readonly syncedCursor: ParentContextCursor }
  | { readonly kind: 'followUp'; readonly text: string; readonly requestId: string }
  | { readonly kind: 'discard'; readonly reason: WakeEvaluatorDiscardReason };

export interface WakeEvaluatorRunInput {
  /** Builds each prompt through the session's prompt service. Absent uses the built-in default text (tests). */
  readonly composePrompt?: (
    definition: import('@agimon-ai/po-core/modelPrompts').ModelPromptDefinition<
      import('../steeringPrompt').WakePromptContext
    >,
    context: import('../steeringPrompt').WakePromptContext,
  ) => Promise<string>;
  readonly runId: string;
  readonly fork: EphemeralFork;
  readonly prompt: WakeEvaluationPromptInput;
  readonly maxTurns?: number;
  readonly maxIdleSteers?: number;
  readonly signal?: AbortSignal;
  /** Optional async fence rechecked before accepting a decision or issuing a follow-up. */
  readonly isAllowed?: () => Promise<boolean>;
  /** Optional pre-handoff gate (typically from `wakeEvaluationBridge`) run before accepting a validated decision. */
  readonly beforeAccept?: (state: ForkIdleState) => Promise<WakeEvaluatorIdleGateResult>;
  /** Optional host-verified validation context for SteeringDecision mode. */
  readonly steeringValidationContext?: SteeringDecisionValidationContext;
  /** Optional live validation context resolver called on each candidate SteeringDecision. Returning undefined fails closed as revoked. */
  readonly resolveSteeringValidationContext?: () => SteeringDecisionValidationContext | undefined;
}

export type WakeEvaluatorOutcome =
  | {
      readonly status: 'act';
      readonly decision: Extract<WakeDecision, { shouldAct: true }>;
      readonly steeringDecision?: Extract<SteeringDecision, { shouldAct: true }>;
      readonly forkAt: ParentContextCursor;
      readonly syncedCursor: ParentContextCursor;
      readonly turnsUsed: number;
      readonly schemaCorrections: number;
      readonly wrapUpSent: boolean;
      readonly usage?: WakeEvaluatorUsage;
    }
  | {
      readonly status: 'no-op';
      readonly decision: Extract<WakeDecision, { shouldAct: false }>;
      readonly steeringDecision?: Extract<SteeringDecision, { shouldAct: false }>;
      readonly forkAt: ParentContextCursor;
      readonly syncedCursor: ParentContextCursor;
      readonly turnsUsed: number;
      readonly schemaCorrections: number;
      readonly wrapUpSent: boolean;
      readonly usage?: WakeEvaluatorUsage;
    }
  | {
      readonly status: 'discarded';
      readonly reason: WakeEvaluatorDiscardReason;
      readonly forkAt: ParentContextCursor;
      readonly turnsUsed: number;
      readonly schemaCorrections: number;
      readonly wrapUpSent: boolean;
      readonly usage?: WakeEvaluatorUsage;
    };
