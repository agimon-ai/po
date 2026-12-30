/**
 * The goal the cockpit shows, as it travels.
 *
 * The session has no data channel of its own, so the objective reaches the
 * browser on a footer status the host already relays and replays to a
 * reattaching page. This module is both halves of that wire format: the session
 * writes it, the activity dock reads it, and neither knows the other.
 */

/** The status key the activity group keys off, distinct from the footer's terse `goal`. */
export const GOAL_VIEW_STATUS_KEY = 'po-goal-current';

/**
 * Between the state and the objective.
 *
 * An objective may itself contain this sequence, so the split is on the first
 * occurrence rather than the last: the state is the one leading field and
 * everything after it belongs to the goal.
 */
const STATUS_SEPARATOR = ' · ';

/** Strips the colour a session may have themed a status with. */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'gu');

/** What a reader gets out of the status line. */
export interface GoalStatusView {
  /** How the session words the goal's state, such as `active 12.4k/100k`. */
  state: string;
  /** The objective, as the goal holds it. */
  objective: string;
}

/** The status line the session publishes for the dock. */
export function formatGoalStatusView(objective: string, state: string): string {
  return `${state}${STATUS_SEPARATOR}${objective}`;
}

/**
 * Reading the status line back. Statuses reach a plugin raw, so the colour a
 * session may have added comes off here. An absent, empty, or objective-less
 * line means there is no goal to draw a row for.
 */
export function parseGoalStatusView(raw: string | undefined): GoalStatusView | undefined {
  if (raw === undefined) return undefined;
  const text = raw.replace(ANSI, '').trim();
  const cut = text.indexOf(STATUS_SEPARATOR);
  if (cut === -1) return undefined;
  const objective = text.slice(cut + STATUS_SEPARATOR.length).trim();
  return objective === '' ? undefined : { state: text.slice(0, cut).trim(), objective };
}
/**
 * The goal's Definition of Done, as it travels beside the objective.
 *
 * A second key rather than a longer objective line, so readers of
 * `GOAL_VIEW_STATUS_KEY` keep working unchanged. The value is bounded JSON,
 * and anything malformed reads back as no checklist instead of a broken row.
 */
export const GOAL_CRITERIA_STATUS_KEY = 'po-goal-criteria';

const MAX_VIEW_CRITERIA = 12;
const MAX_VIEW_CRITERION_LENGTH = 300;
const MAX_VIEW_VERDICT_LENGTH = 500;

/** One criterion as the checklist draws it. */
export interface GoalCriterionView {
  id: string;
  text: string;
}

/** The checklist and the most recent review that ran against it. */
export interface GoalCriteriaStatusView {
  criteria: GoalCriterionView[];
  lastReview?: {
    action: 'complete' | 'block' | 'resume';
    accepted: boolean;
    score?: number;
    verdict?: string;
    failedCriteria?: string[];
  };
}

/** How one criterion stands after the last review. */
export type GoalCriterionState = 'met' | 'unmet' | 'unchecked';

/** The status value the session publishes, or undefined when the goal has no criteria. */
export function formatGoalCriteriaView(view: GoalCriteriaStatusView | undefined): string | undefined {
  if (!view || view.criteria.length === 0) return undefined;
  const review = view.lastReview;
  return JSON.stringify({
    criteria: view.criteria
      .slice(0, MAX_VIEW_CRITERIA)
      .map(({ id, text }) => ({ id, text: text.slice(0, MAX_VIEW_CRITERION_LENGTH) })),
    ...(review
      ? {
          lastReview: {
            action: review.action,
            accepted: review.accepted,
            ...(review.score === undefined ? {} : { score: review.score }),
            ...(review.verdict ? { verdict: review.verdict.slice(0, MAX_VIEW_VERDICT_LENGTH) } : {}),
            ...(review.failedCriteria?.length
              ? { failedCriteria: review.failedCriteria.slice(0, MAX_VIEW_CRITERIA) }
              : {}),
          },
        }
      : {}),
  });
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Reading the checklist back; malformed or empty input means no checklist. */
export function parseGoalCriteriaView(raw: string | undefined): GoalCriteriaStatusView | undefined {
  if (raw === undefined || raw.length > 16_000) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || !Array.isArray(value.criteria)) return undefined;
  const criteria = value.criteria
    .filter(
      (item): item is GoalCriterionView =>
        isRecord(item) && typeof item.id === 'string' && typeof item.text === 'string' && item.text.trim() !== '',
    )
    .slice(0, MAX_VIEW_CRITERIA)
    .map(({ id, text }) => ({ id, text: text.slice(0, MAX_VIEW_CRITERION_LENGTH) }));
  if (criteria.length === 0) return undefined;
  const review = value.lastReview;
  if (
    !isRecord(review) ||
    (review.action !== 'complete' && review.action !== 'block' && review.action !== 'resume') ||
    typeof review.accepted !== 'boolean'
  )
    return { criteria };
  const failed = Array.isArray(review.failedCriteria)
    ? review.failedCriteria.filter((id): id is string => typeof id === 'string').slice(0, MAX_VIEW_CRITERIA)
    : [];
  return {
    criteria,
    lastReview: {
      action: review.action,
      accepted: review.accepted,
      ...(typeof review.score === 'number' && Number.isFinite(review.score) ? { score: review.score } : {}),
      ...(typeof review.verdict === 'string' && review.verdict !== ''
        ? { verdict: review.verdict.slice(0, MAX_VIEW_VERDICT_LENGTH) }
        : {}),
      ...(failed.length ? { failedCriteria: failed } : {}),
    },
  };
}

/**
 * Where one criterion stands. Only a completion review judges criteria: an
 * accepted one met them all, a rejected one names the unmet ones with
 * `[unmet:ci]` and passed the rest. Before any, every criterion is unchecked.
 */
export function goalCriterionState(view: GoalCriteriaStatusView, id: string): GoalCriterionState {
  const review = view.lastReview;
  if (!review || review.action !== 'complete') return 'unchecked';
  if (review.accepted) return 'met';
  return review.failedCriteria?.includes(id) ? 'unmet' : review.failedCriteria?.length ? 'met' : 'unchecked';
}
