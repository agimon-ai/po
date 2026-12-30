import type { PoHeadlessSession } from '@agimon-ai/po-core/headless';
import type { PoNotificationRequest } from '@agimon-ai/po-core/notification';

import type { QuestionParams } from '../../schemas/questionnaire';
import type { FeedbackBlockerReceipt, FeedbackCardWire, FeedbackReceipt } from '../../types/feedbackActivity';
import type { BlockerRequest } from '../blockerDesk/type';
import type { BlockerDecision, BlockerRecord } from '../blockerStore/type';
import type { FeedbackRoot } from '../feedbackRoot/type';

export interface FeedbackSessionOptions {
  root: FeedbackRoot;
  sessionId: string;
  session: Pick<PoHeadlessSession, 'admitMessage' | 'bindCompletion' | 'onAdmissionReady'>;
  askManager?(text: string, signal: AbortSignal): Promise<{ requestId: string } | undefined>;
  notify?(request: PoNotificationRequest): void | Promise<void>;
  onError(error: unknown): void;
  translate?(key: string, fallback: string): string;
}
export interface FeedbackSession {
  start(): void;
  ask(
    toolCallId: string,
    params: QuestionParams,
    signal?: AbortSignal,
  ): Promise<FeedbackReceipt | { id: string; route: 'manager'; expiresAt?: never }>;
  /** Saves a blocker that follows positions, or refuses. It never becomes an expiring question. */
  raise(requestId: string, request: BlockerRequest, signal?: AbortSignal): Promise<FeedbackBlockerReceipt>;
  /** Open blockers this session, or the position it holds, raised. */
  raised(): Promise<BlockerRecord[]>;
  /** Blockers this session's position is asked about now. */
  waiting(): Promise<BlockerRecord[]>;
  decide(id: string, revision: number, decision: BlockerDecision): Promise<void>;
  cards(): Promise<FeedbackCardWire[]>;
  answer(id: string, revision: number, answers: unknown, owner?: boolean): Promise<void>;
  decline(id: string, revision: number, owner?: boolean): Promise<void>;
  dismiss(id: string, revision: number): Promise<void>;
  withdraw(id: string, reason?: string): Promise<string>;
  onChanged(listener: () => void): () => void;
  dispose(): void;
}
