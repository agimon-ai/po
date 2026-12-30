import { MAX_CRITERION_LENGTH, MAX_GOAL_CRITERIA, MAX_OBJECTIVE_LENGTH } from '../types/goal';
import type {
  ActiveGoal,
  GoalCriterion,
  GoalLastReview,
  GoalStateData,
  LoadedGoalState,
  SafetyPauseCause,
} from '../types/goal';
import { isNonNegativeFiniteNumber, nonNegativeFiniteNumber, normalizeTokenBudget } from './accounting';

export const GOAL_STATE_ENTRY_TYPE = 'goal-state';
export interface SessionEntryLike {
  type?: unknown;
  customType?: unknown;
  data?: unknown;
}
export function serializeGoalState(goal: ActiveGoal | undefined): GoalStateData {
  return { goal: goal ?? null };
}
export function decodeGoalStateEntries(entries: readonly SessionEntryLike[]): LoadedGoalState {
  const canonical = [...entries]
    .reverse()
    .find((entry) => entry.type === 'custom' && entry.customType === GOAL_STATE_ENTRY_TYPE);
  return canonical ? decodeCanonical(canonical.data) : empty('none');
}
export function loadGoalStateFromSession(context: {
  sessionManager?: { getBranch?: () => SessionEntryLike[]; getEntries?: () => SessionEntryLike[] };
}): LoadedGoalState {
  return decodeGoalStateEntries(context.sessionManager?.getBranch?.() ?? context.sessionManager?.getEntries?.() ?? []);
}
export function normalizeLoadedGoal(goal: ActiveGoal, now = Date.now()): ActiveGoal {
  const status = goal.status;
  return {
    ...goal,
    status,
    startedAt: timestamp(goal.startedAt) ? goal.startedAt : now,
    updatedAt: timestamp(goal.updatedAt) ? goal.updatedAt : now,
    iteration: counter(goal.iteration),
    tokenBudget: normalizeTokenBudget(goal.tokenBudget),
    tokensUsed: nonNegativeFiniteNumber(goal.tokensUsed),
    timeUsedSeconds: nonNegativeFiniteNumber(goal.timeUsedSeconds),
    baselineTokens: nonNegativeFiniteNumber(goal.baselineTokens),
    activeStartedAt: status === 'active' ? (timestamp(goal.activeStartedAt) ? goal.activeStartedAt : now) : undefined,
    idleConsumed: goal.idleConsumed === true ? true : undefined,
    automaticModelTurns: counter(goal.automaticModelTurns),
    toolFreeRepeatCount: counter(goal.toolFreeRepeatCount),
    lastToolFreeOutputFingerprint: fingerprint(goal.lastToolFreeOutputFingerprint),
    blocker:
      status === 'blocked' &&
      goal.blocker &&
      validObjective(goal.blocker.reason) &&
      goal.blocker.reason.length <= 1000 &&
      validObjective(goal.blocker.evidence)
        ? {
            reason: goal.blocker.reason,
            evidence: goal.blocker.evidence,
            ...(Array.isArray(goal.blocker.references) &&
            goal.blocker.references.every((ref) => typeof ref === 'string' && validObjective(ref))
              ? { references: [...goal.blocker.references] }
              : {}),
          }
        : undefined,
    safetyPauseCause: cause(goal.safetyPauseCause),
    safetyResetPending: goal.safetyResetPending === true ? true : undefined,
    completionDeferredFailure:
      status === 'active' && validObjective(goal.completionDeferredFailure)
        ? goal.completionDeferredFailure.slice(0, 1000)
        : undefined,
    criteria: criteria(goal.criteria),
    lastReview: lastReview(goal.lastReview),
  };
}
export function isCanonicalGoalState(value: unknown): value is GoalStateData {
  return !decodeCanonical(value).malformed;
}
/**
 * A canonical entry, which may predate the removal of the goal queue and still
 * carry `queue` and `pendingAction`. Those keys are read past rather than
 * rejected: a session upgrading mid-flight keeps the objective it is working,
 * and the queue it can no longer act on simply stops being persisted on the
 * next commit.
 */
function decodeCanonical(value: unknown): LoadedGoalState {
  if (!record(value) || !Object.hasOwn(value, 'goal')) return empty('canonical', true);
  const rawGoal = value.goal;
  if (rawGoal !== null && !isGoal(rawGoal)) return empty('canonical', true);
  if (rawGoal === null) return empty('canonical');
  const goal = normalizeLoadedGoal(rawGoal);
  if (goal.status === 'complete') return empty('canonical');
  return { goal, source: 'canonical', malformed: false };
}
function isGoal(value: unknown): value is ActiveGoal {
  if (!record(value)) return false;
  return (
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    value.id.trim() === value.id &&
    validObjective(value.text) &&
    status(value.status) &&
    timestamp(value.startedAt) &&
    timestamp(value.updatedAt) &&
    typeof value.iteration === 'number' &&
    Number.isFinite(value.iteration) &&
    isNonNegativeFiniteNumber(value.tokensUsed) &&
    isNonNegativeFiniteNumber(value.timeUsedSeconds) &&
    isNonNegativeFiniteNumber(value.baselineTokens) &&
    (value.tokenBudget === undefined || normalizeTokenBudget(value.tokenBudget) !== undefined) &&
    (value.activeStartedAt === undefined || timestamp(value.activeStartedAt))
  );
}
function validObjective(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_OBJECTIVE_LENGTH;
}
function status(value: unknown): value is ActiveGoal['status'] {
  return (
    value === 'active' ||
    value === 'paused' ||
    value === 'blocked' ||
    value === 'usage_limited' ||
    value === 'budget_limited' ||
    value === 'complete'
  );
}
function timestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}
function counter(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
function fingerprint(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value) ? value : undefined;
}
function cause(value: unknown): SafetyPauseCause | undefined {
  return value === 'continuation_limit' || value === 'no_progress' ? value : undefined;
}
/** Persisted criteria, or undefined when malformed. A bad optional field never drops the goal. */
function criteria(value: unknown): GoalCriterion[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_GOAL_CRITERIA) return undefined;
  const result: GoalCriterion[] = [];
  for (const [index, item] of value.entries()) {
    if (
      !record(item) ||
      item.id !== `c${index + 1}` ||
      typeof item.text !== 'string' ||
      !item.text.trim() ||
      item.text.length > MAX_CRITERION_LENGTH
    )
      return undefined;
    result.push({ id: item.id, text: item.text });
  }
  return result;
}
function lastReview(value: unknown): GoalLastReview | undefined {
  if (!record(value)) return undefined;
  const { action, accepted, score, verdict, failedCriteria, at } = value;
  if (action !== 'complete' && action !== 'block' && action !== 'resume') return undefined;
  if (typeof accepted !== 'boolean' || typeof verdict !== 'string' || !timestamp(at)) return undefined;
  if (score !== undefined && !isNonNegativeFiniteNumber(score)) return undefined;
  const failed =
    Array.isArray(failedCriteria) && failedCriteria.every((id) => typeof id === 'string' && /^c\d+$/u.test(id))
      ? (failedCriteria as string[]).slice(0, MAX_GOAL_CRITERIA)
      : undefined;
  return {
    action,
    accepted,
    ...(score === undefined ? {} : { score }),
    verdict: verdict.slice(0, 1000),
    ...(failed?.length ? { failedCriteria: failed } : {}),
    at,
  };
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function empty(source: LoadedGoalState['source'], malformed = false): LoadedGoalState {
  return { goal: undefined, source, malformed };
}
