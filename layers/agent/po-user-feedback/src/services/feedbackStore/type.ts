import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';

import type { FeedbackParams } from '../../schemas/questionnaire';
import type { FeedbackState } from '../../types/feedbackActivity';
import type { QuestionAnswer } from '../../types/questionnaire';

export interface FeedbackRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly escalation?: FeedbackParams['escalation'];
  readonly questions: FeedbackParams['questions'];
  readonly state: FeedbackState;
  readonly revision: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly finishedAt?: number;
  readonly result?: QuestionAnswer[];
  readonly deliveredAt?: number;
}

export interface FeedbackStoreOptions {
  database: ScopedPoDbNamespace;
  now?: () => number;
  id?: () => string;
}

export interface FeedbackInsertOptions {
  /** Withdraw the session's older pending idle-check cards in the same transaction. */
  readonly replaceIdle?: boolean;
}

export interface FeedbackStore {
  insert(
    sessionId: string,
    toolCallId: string,
    params: FeedbackParams,
    options?: FeedbackInsertOptions,
  ): Promise<FeedbackRecord>;
  /** Inserts only while the session has no pending card; resolves undefined otherwise. */
  insertIfNoPending(sessionId: string, toolCallId: string, params: FeedbackParams): Promise<FeedbackRecord | undefined>;
  get(id: string): Promise<FeedbackRecord | undefined>;
  list(sessionId?: string): Promise<FeedbackRecord[]>;
  pending(sessionId?: string, page?: { offset: number; limit: number }): Promise<FeedbackRecord[]>;
  owed(sessionId: string): Promise<FeedbackRecord[]>;
  active(): Promise<{ id: string; sessionId: string; revision: number; deadline: number | null }[]>;
  transition(
    sessionId: string,
    id: string,
    state: 'answered' | 'declined' | 'withdrawn',
    revision?: number,
    answers?: unknown,
  ): Promise<FeedbackRecord | undefined>;
  withdrawIdle(sessionId: string): Promise<number>;
  delivered(id: string): Promise<void>;
  cleanup(): Promise<void>;
  close(): Promise<void>;
}
