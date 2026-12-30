import type { FeedbackCardWire } from '../../../../../types/feedbackActivity';
import { emptyDraft, readPromptQuestions, type QuestionnaireDraft } from '../tool/_lib/questionnaireDraft';

export interface FeedbackDraft {
  readonly answers: QuestionnaireDraft;
  readonly step: number;
}

interface RequestDraft {
  readonly versions: ReadonlyMap<string, FeedbackDraft>;
  readonly status: 'ready' | 'sending' | 'uncertain';
  readonly error?: string;
  /** Kept only in memory until reconciliation, never rendered or sent to the server. */
  readonly sendFailure?: Error;
}

/** Stored inside each runtime's qualified session record, never in a component or on disk. */
export interface FeedbackActivitySession {
  cards: readonly FeedbackCardWire[];
  drafts?: ReadonlyMap<string, RequestDraft>;
  error?: string;
  snapshotError?: string;
}

// Canonical normalized shape rather than a lossy numeric hash. Retain previous versions for explicit recovery.
function version(card: FeedbackCardWire): string {
  return JSON.stringify([card.revision, readPromptQuestions({ questions: card.questions })]);
}

export function readFeedbackDraft(session: FeedbackActivitySession, card: FeedbackCardWire) {
  const request = session.drafts?.get(card.id);
  const key = version(card);
  return {
    draft: request?.versions.get(key) ?? { answers: emptyDraft(card.questions.length), step: 0 },
    hasOtherVersions: !!request && request.versions.size > Number(request.versions.has(key)),
    status: request?.status ?? 'ready',
    error: request?.error,
  };
}

function save(session: FeedbackActivitySession, id: string, request: RequestDraft): FeedbackActivitySession {
  return { ...session, drafts: new Map(session.drafts).set(id, request) };
}

export function editFeedbackDraft(
  session: FeedbackActivitySession,
  card: FeedbackCardWire,
  edit: (draft: FeedbackDraft) => FeedbackDraft,
): FeedbackActivitySession {
  const current = session.cards.find((item) => item.id === card.id);
  const { draft, status } = readFeedbackDraft(session, card);
  if (!current || version(current) !== version(card) || status !== 'ready') return session;
  const versions = new Map(session.drafts?.get(card.id)?.versions).set(version(card), edit(draft));
  return save(session, card.id, { versions, status });
}

/** Only complete pending sets are authoritative. A disconnect/drop does not settle any request. */
export function reconcileFeedback(
  session: FeedbackActivitySession,
  cards: readonly FeedbackCardWire[],
): FeedbackActivitySession {
  const drafts = new Map(session.drafts);
  for (const [id, request] of drafts) {
    if (!cards.some((card) => card.id === id)) drafts.delete(id);
    else if (request.status === 'uncertain') drafts.set(id, { ...request, status: 'ready', sendFailure: undefined });
  }
  return { ...session, cards, drafts, snapshotError: undefined };
}

type Update = (sessionId: string, change: (session: FeedbackActivitySession) => FeedbackActivitySession) => void;

/** Single lock for answer, decline and dismiss across all surfaces. Never replay an uncertain write. */
export async function submitFeedback(
  update: Update,
  sessionId: string,
  id: string,
  revision: unknown,
  refused: string,
  send: () => Promise<unknown>,
): Promise<string | undefined> {
  let acquired = false;
  update(sessionId, (session) => {
    const request = session.drafts?.get(id);
    if (
      (request && request.status !== 'ready') ||
      !session.cards.some((card) => card.id === id && card.revision === revision)
    )
      return session;
    acquired = true;
    return save(session, id, { status: 'sending', versions: request?.versions ?? new Map() });
  });
  if (!acquired) return refused;
  let reply: unknown;
  let sendFailure: Error | undefined;
  try {
    reply = await send();
  } catch (cause) {
    sendFailure = new Error('Feedback delivery could not be confirmed.', { cause });
  }
  const ok = typeof reply === 'object' && reply !== null && 'ok' in reply ? reply.ok : undefined;
  update(sessionId, (session) => {
    const request = session.drafts?.get(id);
    if (request?.status !== 'sending') return session;
    if (ok === true) {
      const drafts = new Map(session.drafts);
      drafts.delete(id);
      return { ...session, drafts, cards: session.cards.filter((card) => card.id !== id) };
    }
    return save(session, id, { ...request, status: ok === false ? 'ready' : 'uncertain', error: refused, sendFailure });
  });
  return ok === true ? undefined : refused;
}
