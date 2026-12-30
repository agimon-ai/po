import { FEEDBACK_TOOL_CALL_ID } from '../../../../../constants/feedback';
import { ASK_USER_QUESTION_TOOL_NAME } from '../../../../../constants/tool';
import type { FeedbackActivityPayload, FeedbackCardWire } from '../../../../../types/feedbackActivity';
import { readPromptQuestions } from '../tool/_lib/questionnaireDraft';

export interface HomeFeedbackItem {
  sessionId: string;
  card: FeedbackCardWire;
}

/** Channel and snapshot share the same untrusted card boundary. */
export function parseFeedbackActivity(input: unknown): FeedbackActivityPayload | null {
  if (typeof input !== 'object' || input === null || !('cards' in input) || !Array.isArray(input.cards)) return null;
  const cards: FeedbackCardWire[] = [];
  for (const card of input.cards) {
    if (
      typeof card !== 'object' ||
      card === null ||
      typeof card.id !== 'string' ||
      !Number.isSafeInteger(card.revision) ||
      card.revision < 1 ||
      !Number.isFinite(card.createdAt) ||
      !Number.isFinite(card.expiresAt) ||
      !Array.isArray(card.questions)
    )
      return null;
    const questions = readPromptQuestions({ questions: card.questions });
    if (
      questions.length === 0 ||
      questions.length !== card.questions.length ||
      questions.some((question) => question.options.length === 0)
    )
      return null;
    cards.push({
      id: card.id,
      ...readOrigin(card),
      revision: card.revision,
      questions,
      createdAt: card.createdAt,
      expiresAt: card.expiresAt,
      ...(card.lasting === true ? { lasting: true as const } : {}),
      ...(typeof card.sessionId === 'string' ? { sessionId: card.sessionId } : {}),
      ...(typeof card.sessionName === 'string' ? { sessionName: card.sessionName } : {}),
      ...(typeof card.workspaceName === 'string' ? { workspaceName: card.workspaceName } : {}),
    });
  }
  return { cards };
}

export function homeFeedback(
  state: Readonly<Record<string, { cards: readonly FeedbackCardWire[] } | undefined>>,
): HomeFeedbackItem[] {
  return Object.entries(state).flatMap(([sessionId, entry]) =>
    (entry?.cards ?? []).map((card) => ({ sessionId, card })),
  );
}

function readOrigin(card: { origin?: unknown; toolCallId?: unknown }) {
  if (card.origin === undefined && card.toolCallId === undefined) return {};
  if (card.origin === 'idle') return { origin: 'idle' } as const;
  if (card.origin !== undefined && card.origin !== 'tool-candidate') return { origin: 'unanchored' } as const;
  return typeof card.toolCallId === 'string' && FEEDBACK_TOOL_CALL_ID.test(card.toolCallId)
    ? ({ origin: 'tool-candidate', toolCallId: card.toolCallId } as const)
    : ({ origin: 'unanchored' } as const);
}

/** Both session keys come from the host, never from the tool arguments. */
export function matchesFeedbackAnchor(
  owner: string,
  card: FeedbackCardWire,
  entry: {
    sessionId: string | null;
    toolName: string;
    toolCallId: string;
    result?: { details?: unknown } | null;
  },
): boolean {
  if (!owner || owner !== entry.sessionId || entry.toolName !== ASK_USER_QUESTION_TOOL_NAME) return false;
  if (
    card.sessionId !== undefined &&
    card.sessionId !== owner &&
    owner.slice(owner.indexOf('/') + 1) !== card.sessionId
  )
    return false;
  const origin = readOrigin(card);
  if (origin.origin === 'idle' || origin.origin === 'unanchored' || !FEEDBACK_TOOL_CALL_ID.test(entry.toolCallId))
    return false;
  const details = entry.result?.details;
  return (
    !!card.id &&
    typeof details === 'object' &&
    details !== null &&
    'id' in details &&
    details.id === card.id &&
    (card.toolCallId === undefined || card.toolCallId === entry.toolCallId)
  );
}
