import type { FeedbackEscalation } from '../schemas/questionnaire';
import type { FeedbackQuestion } from './questionnaire';

/** The session channel the feedback cards read. */
export const feedbackActivityChannelType = 'feedback_activity';
/** The client-to-server methods the cards answer through, at host and session scope. */
export const feedbackMethodService = 'feedback';

/**
 * pending: on a card, waiting for the person. Terminal: answered, declined, expired, withdrawn.
 * Only pending questions reach clients.
 */
export type FeedbackState = 'pending' | 'answered' | 'declined' | 'expired' | 'withdrawn';

/** One pending question as a card shows it. */
export interface FeedbackCardWire {
  readonly toolCallId?: string;
  readonly origin?: 'idle' | 'unanchored' | 'tool-candidate';
  readonly id: string;
  /** The revision an answer or decline must name, so a stale submit is refused. */
  readonly revision: number;
  readonly escalation?: FeedbackEscalation;
  readonly questions: readonly FeedbackQuestion[];
  readonly createdAt: number;
  readonly expiresAt: number;
  /** A blocker stays until someone decides. expiresAt is then FEEDBACK_NEVER_EXPIRES, which released apps can still read. */
  readonly lasting?: true;
  /** Host snapshots carry the owner so Home can route answers and open the session. */
  readonly sessionId?: string;
  readonly sessionName?: string;
  readonly workspaceName?: string;
}

export interface FeedbackActivityPayload {
  readonly cards: readonly FeedbackCardWire[];
}

/** What raising a blocker returns. It has no deadline: it stays open until someone decides. */
export interface FeedbackBlockerReceipt {
  readonly id: string;
  readonly revision: number;
  readonly route: 'blocker';
  readonly waitingFor: 'owner' | 'position' | 'waiting';
}

/** What an ask returns at once; the answer arrives later as a message. */
export interface FeedbackReceipt {
  readonly id: string;
  readonly expiresAt: number;
}
