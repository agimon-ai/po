import type { FeedbackCardWire } from '../../../../../types/feedbackActivity';
import type { QuestionAnswer } from '../../../../../types/questionnaire';
import type { FeedbackDraft, readFeedbackDraft } from '../_lib/feedbackDrafts';
import type { QuestionnaireDraft } from '../tool/_lib/questionnaireDraft';

export interface FeedbackQueueItem {
  key: string;
  card: FeedbackCardWire;
  sessionId: string;
  control?: ReturnType<typeof readFeedbackDraft> & {
    edit: (change: (current: FeedbackDraft) => FeedbackDraft) => void;
  };
  inline?: boolean;
  onReturn?: () => Promise<boolean>;
  origin?: string;
  onOpenSession?: () => void;
}
export interface FeedbackQueueProps {
  items: readonly FeedbackQueueItem[];
  onAnswer: (item: FeedbackQueueItem, answers: QuestionAnswer[]) => Promise<string | undefined>;
  onDecline: (item: FeedbackQueueItem) => Promise<string | undefined>;
  onDismiss: (item: FeedbackQueueItem) => Promise<string | undefined>;
  startCollapsed?: boolean;
  /** Deep-link target card id (distinct from story props). */
  focusCardId?: string;
  /** Set when the last authoritative snapshot failed or the host is offline. */
  snapshotError?: string;
  onRetry?: () => void;
  now?: number;
  startBusy?: boolean;
  startError?: string;
  startDraft?: QuestionnaireDraft;
}
