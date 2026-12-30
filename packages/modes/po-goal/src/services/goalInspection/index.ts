import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import type { ActiveGoal, GoalCriterion } from '../../types/goal';
import type {
  GoalCriteriaVerificationState,
  GoalInspectionBlockerSummary,
  GoalInspectionBudget,
  GoalInspectionContinuation,
  GoalInspectionCriterion,
  GoalInspectionLastReview,
  GoalInspectionNamespaceOptions,
  GoalInspectionProjectionInput,
  GoalInspectionSnapshot,
} from './type';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

export type {
  GoalCriteriaVerificationState,
  GoalInspectionBlockerSummary,
  GoalInspectionBudget,
  GoalInspectionContinuation,
  GoalInspectionCriterion,
  GoalInspectionGoalSummary,
  GoalInspectionLastReview,
  GoalInspectionNamespaceOptions,
  GoalInspectionProjectionInput,
  GoalInspectionSnapshot,
  GoalInspectionStatus,
} from './type';

export const GOAL_INSPECTION_NAMESPACE_NAME = 'goalInspection';
export const GOAL_INSPECTION_MEMBER_NAME = 'inspect';
export const GOAL_INSPECTION_DEFAULT_SOURCE = '@agimon-ai/po-goal';

const MAX_OBJECTIVE_CHARS = 500;
const MAX_CRITERION_CHARS = 300;
const MAX_BLOCKER_REASON_CHARS = 240;
const MAX_BLOCKER_REFS = 8;
const MAX_CRITERIA_ITEMS = 12;

export const GOAL_INSPECTION_DECLARATIONS = `interface GoalInspectionCriterion {
  readonly id: string;
  readonly text: string;
}
interface GoalInspectionBudget {
  readonly tokensUsed: number;
  readonly tokenBudget?: number;
  readonly timeUsedSeconds: number;
}
interface GoalInspectionContinuation {
  readonly active: boolean;
  readonly idleConsumed: boolean;
  readonly pendingCheck: boolean;
  readonly completionInProgress: boolean;
  readonly completionDeferred: boolean;
  readonly safetyPauseCause?: 'continuation_limit' | 'no_progress';
}
interface GoalInspectionBlockerSummary {
  readonly reason: string;
  readonly references?: readonly string[];
}
interface GoalInspectionLastReview {
  readonly action: 'complete' | 'block' | 'resume';
  readonly accepted: boolean;
  readonly score?: number;
  readonly failedCriteria?: readonly string[];
  readonly at: number;
}
interface GoalInspectionGoalSummary {
  readonly goalId: string;
  readonly status: 'active' | 'paused' | 'blocked' | 'usage_limited' | 'budget_limited';
  readonly objective: string;
  readonly revision: string;
  readonly updatedAt: number;
  readonly iteration: number;
  readonly automaticModelTurns: number;
  readonly budget: GoalInspectionBudget;
  readonly criteriaTotal: number;
  readonly unmetCriteria: readonly GoalInspectionCriterion[];
  readonly criteriaVerification: 'none' | 'failed' | 'accepted';
  readonly continuation: GoalInspectionContinuation;
  readonly blockerSummary?: GoalInspectionBlockerSummary;
  readonly lastReview?: GoalInspectionLastReview;
}
interface GoalInspectionSnapshot {
  readonly present: boolean;
  readonly goal: GoalInspectionGoalSummary | null;
}
declare const goalInspection: {
  /** Read a detached, bounded summary of the active or retained goal, unmet criteria, and continuation state. Read-only: excludes resume, complete, block, and admin actions. */
  inspect(): Promise<GoalInspectionSnapshot>;
};`;

function truncateText(value: string, maxChars: number): string {
  const normalized = value.replace(/\s+/gu, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  // safety-cap: bounded detached goal inspection summary field
  return normalized.slice(0, Math.max(0, maxChars - 3)) + '...';
}

function projectUnmetCriteria(
  criteria: readonly GoalCriterion[] | undefined,
  lastReview: ActiveGoal['lastReview'],
): {
  readonly criteriaTotal: number;
  readonly unmetCriteria: readonly GoalInspectionCriterion[];
  readonly criteriaVerification: GoalCriteriaVerificationState;
} {
  if (!criteria?.length) {
    return {
      criteriaTotal: 0,
      unmetCriteria: [],
      criteriaVerification: lastReview === undefined ? 'none' : lastReview.accepted ? 'accepted' : 'failed',
    };
  }

  const bounded = criteria.slice(0, MAX_CRITERIA_ITEMS);
  if (lastReview?.accepted === true && (!lastReview.failedCriteria || lastReview.failedCriteria.length === 0)) {
    return {
      criteriaTotal: criteria.length,
      unmetCriteria: [],
      criteriaVerification: 'accepted',
    };
  }

  if (lastReview?.failedCriteria && lastReview.failedCriteria.length > 0) {
    const failedIds = new Set(lastReview.failedCriteria);
    const unmet = bounded
      .filter((item) => failedIds.has(item.id))
      .map((item) => ({
        id: item.id,
        text: truncateText(item.text, MAX_CRITERION_CHARS),
      }));
    return {
      criteriaTotal: criteria.length,
      unmetCriteria: unmet,
      criteriaVerification: 'failed',
    };
  }

  return {
    criteriaTotal: criteria.length,
    unmetCriteria: bounded.map((item) => ({
      id: item.id,
      text: truncateText(item.text, MAX_CRITERION_CHARS),
    })),
    criteriaVerification: 'none',
  };
}

function buildRevision(goal: ActiveGoal, pendingCheck: boolean, completionInProgress: boolean): string {
  return [
    goal.id,
    String(goal.updatedAt),
    String(goal.iteration),
    goal.status,
    goal.idleConsumed ? '1' : '0',
    pendingCheck ? '1' : '0',
    completionInProgress ? '1' : '0',
    String(goal.lastReview?.at ?? 0),
  ].join(':');
}

/**
 * Pure, detached projection over an ActiveGoal.
 * Never returns mutable references or opaque decision handles from goal.current().
 */
export function projectGoalInspection(input: GoalInspectionProjectionInput): GoalInspectionSnapshot {
  const { goal } = input;
  if (!goal || goal.status === 'complete') {
    return { present: false, goal: null };
  }

  const pendingCheck = input.pendingCheck === true;
  const completionInProgress = input.completionInProgress === true;
  const idleConsumed = goal.idleConsumed === true;
  const continuationActive = goal.status === 'active' && (idleConsumed || pendingCheck || completionInProgress);

  const continuation: GoalInspectionContinuation = {
    active: continuationActive,
    idleConsumed,
    pendingCheck,
    completionInProgress,
    completionDeferred: typeof goal.completionDeferredFailure === 'string' && goal.completionDeferredFailure.length > 0,
    ...(goal.safetyPauseCause ? { safetyPauseCause: goal.safetyPauseCause } : {}),
  };

  const budget: GoalInspectionBudget = {
    tokensUsed: goal.tokensUsed,
    ...(goal.tokenBudget !== undefined ? { tokenBudget: goal.tokenBudget } : {}),
    timeUsedSeconds: goal.timeUsedSeconds,
  };

  const { criteriaTotal, unmetCriteria, criteriaVerification } = projectUnmetCriteria(goal.criteria, goal.lastReview);

  const blockerSummary: GoalInspectionBlockerSummary | undefined =
    goal.status === 'blocked' && goal.blocker
      ? {
          reason: truncateText(goal.blocker.reason, MAX_BLOCKER_REASON_CHARS),
          ...(goal.blocker.references?.length
            ? { references: goal.blocker.references.slice(0, MAX_BLOCKER_REFS) }
            : {}),
        }
      : undefined;

  const lastReview: GoalInspectionLastReview | undefined = goal.lastReview
    ? {
        action: goal.lastReview.action,
        accepted: goal.lastReview.accepted,
        ...(goal.lastReview.score !== undefined ? { score: goal.lastReview.score } : {}),
        ...(goal.lastReview.failedCriteria?.length
          ? { failedCriteria: goal.lastReview.failedCriteria.slice(0, MAX_CRITERIA_ITEMS) }
          : {}),
        at: goal.lastReview.at,
      }
    : undefined;

  return {
    present: true,
    goal: {
      goalId: goal.id,
      status: goal.status,
      objective: truncateText(goal.text, MAX_OBJECTIVE_CHARS),
      revision: buildRevision(goal, pendingCheck, completionInProgress),
      updatedAt: goal.updatedAt,
      iteration: goal.iteration,
      automaticModelTurns: goal.automaticModelTurns,
      budget,
      criteriaTotal,
      unmetCriteria,
      criteriaVerification,
      continuation,
      ...(blockerSummary ? { blockerSummary } : {}),
      ...(lastReview ? { lastReview } : {}),
    },
  };
}

function cloneSnapshot(snapshot: GoalInspectionSnapshot): GoalInspectionSnapshot {
  if (!snapshot.present || !snapshot.goal) {
    return { present: false, goal: null };
  }
  const g = snapshot.goal;
  return {
    present: true,
    goal: {
      goalId: g.goalId,
      status: g.status,
      objective: g.objective,
      revision: g.revision,
      updatedAt: g.updatedAt,
      iteration: g.iteration,
      automaticModelTurns: g.automaticModelTurns,
      budget: {
        tokensUsed: g.budget.tokensUsed,
        ...(g.budget.tokenBudget !== undefined ? { tokenBudget: g.budget.tokenBudget } : {}),
        timeUsedSeconds: g.budget.timeUsedSeconds,
      },
      criteriaTotal: g.criteriaTotal,
      unmetCriteria: g.unmetCriteria.map((item) => ({ id: item.id, text: item.text })),
      criteriaVerification: g.criteriaVerification,
      continuation: {
        active: g.continuation.active,
        idleConsumed: g.continuation.idleConsumed,
        pendingCheck: g.continuation.pendingCheck,
        completionInProgress: g.continuation.completionInProgress,
        completionDeferred: g.continuation.completionDeferred,
        ...(g.continuation.safetyPauseCause ? { safetyPauseCause: g.continuation.safetyPauseCause } : {}),
      },
      ...(g.blockerSummary
        ? {
            blockerSummary: {
              reason: g.blockerSummary.reason,
              ...(g.blockerSummary.references ? { references: [...g.blockerSummary.references] } : {}),
            },
          }
        : {}),
      ...(g.lastReview
        ? {
            lastReview: {
              action: g.lastReview.action,
              accepted: g.lastReview.accepted,
              ...(g.lastReview.score !== undefined ? { score: g.lastReview.score } : {}),
              ...(g.lastReview.failedCriteria ? { failedCriteria: [...g.lastReview.failedCriteria] } : {}),
              at: g.lastReview.at,
            },
          }
        : {}),
    },
  };
}

/**
 * Builds the read-only codemode namespace for active-goal inspection.
 * Strictly excludes resume, complete, block, and admin members.
 */
export function createGoalInspectionNamespace(options: GoalInspectionNamespaceOptions): PoCodemodeNamespace {
  return Object.freeze({
    name: GOAL_INSPECTION_NAMESPACE_NAME,
    summary:
      'Read-only detached active-goal summary, unmet criteria, and continuation state. Excludes resume, complete, block, and admin actions.',
    declarations: GOAL_INSPECTION_DECLARATIONS,
    portable: true,
    access: Object.freeze({
      caller: 'main' as const,
      childScope: 'session-only' as const,
      effect: 'read' as const,
      members: Object.freeze({
        [GOAL_INSPECTION_MEMBER_NAME]: Object.freeze({
          effect: 'read' as const,
          forkReadonly: 'steering' as const,
        }),
      }),
    }),
    bind(run: PoCodemodeRun) {
      if (run.sessionId !== options.sessionId) {
        throw new Error('goalInspection belongs to another session.');
      }
      if (run.caller !== 'main' && run.caller !== 'fork-readonly') {
        throw new Error('goalInspection permits only main and fork-readonly callers.');
      }
      let retired = false;
      run.onDispose(() => {
        retired = true;
      });
      return {
        async inspect(): Promise<GoalInspectionSnapshot> {
          run.signal.throwIfAborted();
          if (retired || !options.isLive()) {
            throw new Error('goalInspection is no longer active for this run.');
          }
          if (run.caller !== 'main' && run.caller !== 'fork-readonly') {
            throw new Error('goalInspection permits only main and fork-readonly callers.');
          }
          if (run.background === true) {
            throw new Error('goalInspection permits only foreground read calls.');
          }
          return cloneSnapshot(options.inspect());
        },
      };
    },
  });
}

/**
 * Softly registers the read-only goalInspection namespace with the session codemode service.
 * Safe when po-codemode is absent; cleans up cleanly on scope disposal.
 */
export function bindGoalInspectionNamespace(
  scope: Pick<PoServerScopeService, 'follow'>,
  options: GoalInspectionNamespaceOptions,
): () => void {
  const source = options.source ?? GOAL_INSPECTION_DEFAULT_SOURCE;
  return scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
    let bindingActive = true;
    const namespace = createGoalInspectionNamespace({
      ...options,
      isLive: () => bindingActive && options.isLive(),
    });
    const registration = codemode.register(source, namespace);
    return () => {
      bindingActive = false;
      registration.dispose();
    };
  });
}
