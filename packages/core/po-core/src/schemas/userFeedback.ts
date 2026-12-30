import { defineServiceContract } from './serverScope';

export const PO_USER_FEEDBACK_SERVICE = 'po/user-feedback';
/** An idle-check card's request id is this prefix and the id of the message it was raised about. */
export const PO_IDLE_FEEDBACK_REQUEST_PREFIX = 'idle-';
/** Custom message type that carries a card's answer, decline or expiry to the agent. */
export const PO_FEEDBACK_OUTCOME_MESSAGE_TYPE = 'feedback-outcome';

export interface PoUserFeedbackService {
  readonly questionsSchema: Record<string, unknown>;
  /** False while the session cannot show cards, such as during autonomous Voice. Absent means available. */
  cardsAvailable?(): boolean;
  /**
   * Validate and durably save a card without sending a notification. Resolves undefined, saving nothing,
   * while the session already has a pending card.
   */
  save(input: { requestId: string; questions: unknown; expiresInMinutes: number }): Promise<{ id: string } | undefined>;
  /** Withdraw a pending card. Terminal cards are unchanged. */
  withdraw(id: string): Promise<void>;
}

export const PO_USER_FEEDBACK_CONTRACT = defineServiceContract<PoUserFeedbackService>()(PO_USER_FEEDBACK_SERVICE, {
  scope: 'session',
  description: 'Save and withdraw durable User Feedback cards for this session.',
});

/** No recipient parameter: only the approved, explicit reporting edge may receive feedback. */
export const PO_MANAGER_FEEDBACK_CONTRACT = defineServiceContract<{
  ask(text: string, signal: AbortSignal): Promise<{ requestId: string } | undefined>;
}>()('po/manager-feedback', {
  scope: 'session',
  description:
    'Ask the explicit Org Chart manager for guidance, or return undefined before sending if none is available.',
});
