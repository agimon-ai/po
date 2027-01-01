import type { PoBackgroundWorkSnapshot } from '@agimon-ai/po-core/backgroundWork';
import type { PoHeadlessExecutionContext, PoHeadlessToolCompletionRequest } from '@agimon-ai/po-core/headless';
import type { PoSessionAttention } from '@agimon-ai/po-core/hubChannel';
import type { ModelTierService } from '@agimon-ai/po-core/modelTiers';
import type { PoStallEvidence } from '@agimon-ai/po-core/notification';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { PoUserFeedbackService } from '@agimon-ai/po-core/userFeedback';
import type { Context } from 'effect';

import type { NotificationTranslate } from '../notificationText';

export type IdleCheckVerdict =
  | { kind: 'finished' }
  | { kind: 'needs_user_input'; summary: string; questions?: unknown };

export interface IdleCheckOptions {
  readonly invocation: Context.Service.Shape<typeof PoInvocation>;
  readonly execution: Pick<
    PoHeadlessExecutionContext,
    'sessionId' | 'session' | 'client' | 'model' | 'toolCompletion' | 'textCompletion'
  >;
  /** The setting, read on every settle so a reload applies at once. */
  readonly enabled: () => boolean;
  readonly stalls?: () => Promise<readonly PoStallEvidence[]>;
  /** Configured tier name or `provider/model-id` for the check. Unset uses the fast tier chain. */
  readonly model?: () => string | undefined;
  readonly thinking?: () => PoHeadlessToolCompletionRequest['thinkingLevel'];
  /** Host model tier resolver. When absent, falls back to the custom model then the session model. */
  readonly modelTiers?: () => ModelTierService | undefined;
  /** Child sessions report to their parent, and Goal mode runs its own idle checker. */
  readonly eligible: () => boolean;
  /** Present only for sessions eligible for a durable card. */
  readonly feedback?: () => PoUserFeedbackService | undefined;
  /** An active or recent approval already has its own notice. */
  readonly approvalActive?: () => Promise<boolean>;
  /** This session's background work, own hold included. */
  readonly backgroundWork: () => PoBackgroundWorkSnapshot | undefined;
  /** Announces that the hold appeared or went away. */
  readonly holdChanged: () => void;
  readonly translate?: NotificationTranslate;
  readonly timeoutMs?: number;
  /** How long the hub must show the session idle before the check reads the transcript. Read on every settle. */
  readonly settleMs?: () => number | undefined;
  /** Delay between background-work rechecks while other work still holds the session. */
  readonly pollMs?: number;
  /** A failed, timed-out or invalid model check; superseded checks are not reported. */
  readonly onError: (error: unknown) => void;
}

export interface IdleCheck {
  /** `agent_settled` hook: wait for the hub to show the session idle. Never awaits. */
  settled(): void;
  /** `agent_start` hook: a new run makes any pending verdict stale. */
  started(): void;
  /** Hub attention events for this session. */
  attention(attention: PoSessionAttention): void;
  listActiveWork(): readonly { id: string; sessionId: string; label: string }[];
  /** Resolves once the current check, if any, has ended. Tests use it. */
  idle(): Promise<void>;
  dispose(): void;
}
