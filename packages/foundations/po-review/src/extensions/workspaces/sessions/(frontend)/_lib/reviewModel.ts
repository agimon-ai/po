import type { ReviewerView, ReviewEscalation, ReviewFindingView, ReviewView } from '@agimon-ai/po-core/web';

export type ReviewCardState =
  | 'needs-you'
  | 'fixing'
  | 'checking'
  | 'suggestions'
  | 'waits-in-approval'
  | 'clean'
  | 'off';

export interface ReviewSession {
  /** Absent until the session publishes its first view. */
  view?: ReviewView;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function isReviewView(value: unknown): value is ReviewView {
  if (!isRecord(value)) return false;
  return (
    typeof value.sessionId === 'string' &&
    Array.isArray(value.reviewers) &&
    Array.isArray(value.escalations) &&
    Array.isArray(value.accepted) &&
    isRecord(value.totals) &&
    typeof value.updatedAt === 'number'
  );
}

/** The one place a channel frame enters the store; drops malformed reviewers and escalations. */
export function parseReviewView(input: unknown): ReviewView | null {
  if (!isReviewView(input)) return null;
  return {
    ...input,
    reviewers: input.reviewers.filter(
      (item): item is ReviewerView =>
        isRecord(item) &&
        typeof item.reviewerId === 'string' &&
        typeof item.state === 'string' &&
        Array.isArray(item.findings),
    ),
    escalations: input.escalations.filter(
      (item): item is ReviewEscalation =>
        isRecord(item) && typeof item.id === 'string' && (item.kind === 'repeat' || item.kind === 'runaway'),
    ),
  };
}

/** Items that still need the person here: goal decisions in Approval count there, not twice. */
export function needsYou(view: ReviewView | undefined): ReviewEscalation[] {
  return (view?.escalations ?? []).filter((item) => !item.externalDecision);
}

export function attentionCount(view: ReviewView | undefined): number {
  return needsYou(view).filter((item) => item.guidance?.status !== 'queued').length;
}

export function suggestionCount(view: ReviewView | undefined): number {
  return view?.totals.suggestions ?? 0;
}

/** needs-you > fixing > checking > suggestions > waits-in-approval > clean > off. */
export function cardState(view: ReviewView | undefined): ReviewCardState {
  if (!view) return 'clean';
  if (attentionCount(view) > 0) return 'needs-you';
  const live = view.reviewers.filter((item) => item.state !== 'off');
  if (live.some((item) => item.state === 'fixing')) return 'fixing';
  if (live.some((item) => item.state === 'checking')) return 'checking';
  if (suggestionCount(view) > 0) return 'suggestions';
  if (view.escalations.some((item) => item.externalDecision)) return 'waits-in-approval';
  if (view.reviewers.length > 0 && live.length === 0) return 'off';
  return 'clean';
}

export function isBusy(view: ReviewView | undefined): boolean {
  const state = cardState(view);
  return state === 'fixing' || state === 'checking';
}

/** The reviewer currently fixing with a numeric round limit, for "round n of N". */
export function fixingRound(view: ReviewView | undefined): { label: string; round: number; of: number } | undefined {
  const reviewer = view?.reviewers.find(
    (item) => item.state === 'fixing' && typeof item.escalateAfter === 'number' && item.round !== undefined,
  );
  if (!reviewer || typeof reviewer.escalateAfter !== 'number' || reviewer.round === undefined) return undefined;
  return { label: reviewer.label, round: reviewer.round, of: reviewer.escalateAfter };
}

export function reviewerLabel(view: ReviewView | undefined, reviewerId: string | undefined): string {
  return view?.reviewers.find((item) => item.reviewerId === reviewerId)?.label ?? reviewerId ?? '';
}

/** Escalation focused from a notice or the tab descriptor, if it still exists. */
export function focusedEscalation(view: ReviewView | undefined, id: string | undefined): ReviewEscalation | undefined {
  return id ? view?.escalations.find((item) => item.id === id) : undefined;
}

/** One optional suggestion row: the reviewer that raised it and the finding, keyed by both. */
export interface SuggestionRow {
  readonly key: string;
  readonly reviewer: ReviewerView;
  readonly finding: ReviewFindingView;
}

const SUGGESTION_KEY_SEPARATOR = '\u0000';

/** Advisory findings still open in this view: held or sent once, not accepted and not escalated. */
export function suggestionRows(view: ReviewView, filter = 'all'): readonly SuggestionRow[] {
  const accepted = new Set(view.accepted.map((item) => item.reviewerId + SUGGESTION_KEY_SEPARATOR + item.fingerprint));
  const escalated = new Set(
    view.escalations.flatMap((item) =>
      item.fingerprints.map((fp) => (item.reviewerId ?? '') + SUGGESTION_KEY_SEPARATOR + fp),
    ),
  );
  return view.reviewers
    .filter((reviewer) => filter === 'all' || reviewer.reviewerId === filter)
    .flatMap((reviewer) =>
      reviewer.findings
        .map((finding) => ({
          key: reviewer.reviewerId + SUGGESTION_KEY_SEPARATOR + finding.fingerprint,
          reviewer,
          finding,
        }))
        .filter(
          ({ key, finding }) =>
            (finding.delivery === 'held' || (finding.delivery === 'sent-once' && finding.severity === 'advisory')) &&
            !accepted.has(key) &&
            !escalated.has(key),
        ),
    );
}

/** Where a code finding points, as `path:line`; undefined for other evidence. */
export function findingLocation(finding: ReviewFindingView): string | undefined {
  const evidence = finding.evidence;
  if (evidence?.kind !== 'code') return undefined;
  return evidence.path + (evidence.line ? ':' + String(evidence.line) : '');
}
