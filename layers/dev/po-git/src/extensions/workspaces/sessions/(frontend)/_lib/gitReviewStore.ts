import { defineSessionStore } from '@agimon-ai/po-core/web';
/**
 * Review comments queued on this session, waiting to go to the agent as one
 * message.
 *
 * DESIGN PATTERNS:
 * - Session-scoped, mirrored to this tab's `sessionStorage`: the queue survives
 *   closing the review tab and an accidental reload, never a new tab or a
 *   restart. Blocked or full storage leaves the queue in memory only.
 * - Comments are cleared only after a send the host accepted, never before.
 */
import type { ReviewComment } from '@agimon-ai/po-web-components';

export interface GitReviewSession {
  comments: ReviewComment[];
  /** The file another surface asked the review to open on; `at` makes asking twice for one path count. */
  focus?: { path: string; at: number };
}

export const gitReview = defineSessionStore<GitReviewSession>({ comments: [] });

const STORAGE_PREFIX = 'po-git.review-comments:';

const isReviewComment = (value: unknown): value is ReviewComment => {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as Record<string, unknown>;
  return ['id', 'path', 'relPath', 'snippet', 'body'].every((key) => typeof item[key] === 'string');
};

/** Merges a queue a reload dropped back in, ahead of anything written since; storage it cannot read restores nothing. */
export function restoreQueuedReviewComments(sessionId: string): void {
  let stored: unknown;
  try {
    const raw = globalThis.sessionStorage.getItem(STORAGE_PREFIX + sessionId);
    if (raw === null) return;
    stored = JSON.parse(raw);
  } catch {
    return;
  }
  if (!Array.isArray(stored)) return;
  const queued = stored.filter(isReviewComment);
  gitReview.update(sessionId, (current) => {
    const known = new Set(current.comments.map((comment) => comment.id));
    const missing = queued.filter((comment) => !known.has(comment.id));
    return missing.length === 0 ? current : { ...current, comments: [...missing, ...current.comments] };
  });
}

function updateQueue(sessionId: string, updater: (comments: ReviewComment[]) => ReviewComment[]): void {
  restoreQueuedReviewComments(sessionId);
  gitReview.update(sessionId, (current) => ({ ...current, comments: updater(current.comments) }));
  const { comments } = gitReview.select(gitReview.store.state, sessionId);
  try {
    if (comments.length === 0) globalThis.sessionStorage.removeItem(STORAGE_PREFIX + sessionId);
    else globalThis.sessionStorage.setItem(STORAGE_PREFIX + sessionId, JSON.stringify(comments));
  } catch {
    // Blocked or full storage: the queue still lives in memory until the page goes.
  }
}

export function addReviewComment(sessionId: string, comment: Omit<ReviewComment, 'id'>): void {
  const id = globalThis.crypto.randomUUID();
  updateQueue(sessionId, (comments) => [...comments, { ...comment, id }]);
}

export function removeReviewComment(sessionId: string, id: string): void {
  updateQueue(sessionId, (comments) => comments.filter((comment) => comment.id !== id));
}

export function clearReviewComments(sessionId: string): void {
  updateQueue(sessionId, () => []);
}

/** Puts discarded comments back ahead of any written since, for an Undo. */
export function restoreReviewComments(sessionId: string, comments: ReviewComment[]): void {
  updateQueue(sessionId, (current) => [...comments, ...current]);
}

export function focusReviewFile(sessionId: string, path: string): void {
  gitReview.update(sessionId, (current) => ({ ...current, focus: { path, at: Date.now() } }));
}
