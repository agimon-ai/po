import type { PoHubSessionService } from '@agimon-ai/po-core/hubChannel';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { FeedbackParams } from '../../schemas/questionnaire';
import type { FeedbackCardWire, FeedbackReceipt } from '../../types/feedbackActivity';
import type { BlockerDesk } from '../blockerDesk/type';
import type { BlockerState } from '../blockerStore/type';
import type { FeedbackRecord, FeedbackStore } from '../feedbackStore/type';

export interface FeedbackRootOptions {
  store: FeedbackStore;
  /** Lasting blockers. Without it a blocker is refused, never saved as an expiring question. */
  blockers?: BlockerDesk;
  lifetime?: typeof PoInvocation.Service;
  sessions?: Pick<PoHubSessionService, 'isLive' | 'dormant' | 'revive' | 'scopes' | 'onSessionAvailable'>;
  /** Optional host lifecycle contract, feature-detected. */
  lifecycle?: { holdState?(sessionId: string): unknown };
  onError(error: unknown): void;
  /** Told once a verified host owner's decision is saved. The key never leaves the process unhashed. */
  onIntervention?(kind: 'clarify' | 'unblock', key: string): void;
  now?: () => number;
}
export interface FeedbackDeliveryMeta {
  /** Stable across retries: feedback:<id>:<state>. */
  requestId: string;
  /** True when the answer arrived while the session was held. */
  held: boolean;
}
/** The part of an outcome a session needs to deliver it once. */
export interface FeedbackOutcome {
  readonly id: string;
  readonly state: FeedbackRecord['state'] | BlockerState;
}
export interface FeedbackRoot {
  readWait?(
    this: void,
    sessionId: string,
  ): { revision: string; pendingIds: string[]; blockedTaskIds?: string[] } | undefined;
  readonly blockers?: BlockerDesk;
  trackVoice?(sessionId: string, active: () => boolean): () => void;
  voiceActive?(sessionId: string): boolean;
  ask(sessionId: string, toolCallId: string, params: FeedbackParams): Promise<FeedbackReceipt>;
  cards(sessionId?: string, page?: { offset: number; limit: number }): Promise<FeedbackCardWire[]>;
  answer(sessionId: string, id: string, revision: number, answers: unknown, owner?: boolean): Promise<void>;
  /** Only a verified host owner (owner) may decide a blocker here. */
  decline(sessionId: string, id: string, revision: number, owner?: boolean): Promise<void>;
  dismiss(sessionId: string, id: string, revision: number): Promise<void>;
  withdraw(sessionId: string, id: string): Promise<string>;
  withdrawIdle?(sessionId: string): Promise<void>;
  withdrawPending(sessionId: string, id: string): Promise<FeedbackRecord | undefined>;
  /**
   * Save an automatic idle-check card unless the session already has a pending card. Offered by roots that own
   * the session's idle saves, not by a session-pinned feedback loan.
   */
  saveIdle?(sessionId: string, requestId: string, params: FeedbackParams): Promise<FeedbackReceipt | undefined>;
  attach(
    sessionId: string,
    deliver: (record: FeedbackOutcome, text: string, meta?: FeedbackDeliveryMeta) => Promise<void>,
    onAdmissionReady?: (listener: () => void) => () => void,
  ): () => void;
  onChanged(listener: (sessionId: string) => void): () => void;
  dispose(): Promise<void>;
}
export const FEEDBACK_ROOT_SERVICE = defineServiceContract<FeedbackRoot>()('po/feedback-root', {
  scope: 'host',
  description: 'The host feedback queue that keeps durable User Feedback cards for every session.',
});
