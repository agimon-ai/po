import {
  defineIntelligenceContributor,
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceAudience,
  type IntelligenceAuthorityContext,
  type IntelligenceCollectContext,
  type IntelligenceContribution,
  type IntelligenceContributorDefinition,
  type IntelligenceDeltaBatch,
  type IntelligenceInspectionDeclaration,
  type IntelligenceReference,
  type TypedCorrelationKey,
} from '@agimon-ai/po-core/intelligence';

import { GOAL_INSPECTION_MEMBER_NAME, GOAL_INSPECTION_NAMESPACE_NAME } from '../goalInspection';
import type { GoalInspectionGoalSummary } from '../goalInspection';
import type { GoalIntelligenceContributorDeps } from './type';

export type { GoalIntelligenceContributorDeps } from './type';

export const PO_GOAL_CONTRIBUTOR_ID = 'po-goal';
export const PO_GOAL_CONTRIBUTOR_VERSION = '1.0.0';
export const PO_GOAL_MAX_SIGNALS = 2;

const SIGNAL_TTL_MS = 5 * 60 * 1000;
const CONTINUATION_SUPPRESSION_TTL_MS = 10 * 60 * 1000;
const BLOCKER_SUPPRESSION_TTL_MS = 15 * 60 * 1000;
const MAX_SUMMARY_CHARS = 240;

const GOAL_INSPECTION_DECLARATION: IntelligenceInspectionDeclaration = {
  namespace: GOAL_INSPECTION_NAMESPACE_NAME,
  operation: GOAL_INSPECTION_MEMBER_NAME,
  argumentSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {},
  },
  resultSchema: {
    type: 'object',
  },
  limits: {
    maxCalls: 4,
    maxBytes: 8_192,
    timeoutMs: 2_000,
  },
  appliesTo: [
    {
      namespace: PO_GOAL_CONTRIBUTOR_ID,
      resourceType: 'goal',
      resourceId: '*',
      revision: '1',
    },
  ],
};

function safeNonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function truncateText(value: string, maxChars: number): string {
  const normalized = value.replace(/\s+/gu, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  return normalized.slice(0, Math.max(0, maxChars - 3)) + '...';
}

function resolveAudienceFromAuthority(authority: IntelligenceAuthorityContext): IntelligenceAudience | undefined {
  const partitionKey = safeNonEmpty(authority.partitionKey);
  if (!partitionKey) return undefined;

  if (authority.lane === 'private') {
    return {
      scope: authority.parentSpaceId ? 'personal-in-space' : 'personal',
      partitionKey,
      ...(authority.workspaceId ? { workspaceId: authority.workspaceId } : {}),
    };
  }

  const scope = authority.constituency === 'org-seat' ? 'org-seat' : 'workspace';
  return {
    scope,
    partitionKey,
    ...(authority.workspaceId ? { workspaceId: authority.workspaceId } : {}),
  };
}

function goalStateLabel(goal: GoalInspectionGoalSummary): string {
  if (goal.status === 'active') {
    return goal.continuation.active ? 'active-continuation' : 'active-idle';
  }
  if (goal.status === 'budget_limited') return 'budget-limited';
  if (goal.status === 'usage_limited') return 'usage-limited';
  return goal.status;
}

function buildGoalSummaryText(goal: GoalInspectionGoalSummary): string {
  const unmet = goal.unmetCriteria.length;
  const statusPart =
    goal.status === 'active'
      ? goal.continuation.active
        ? 'Goal continuation already active'
        : 'Active goal idle'
      : goal.status === 'blocked'
        ? `Goal blocked${goal.blockerSummary ? ': ' + goal.blockerSummary.reason : ''}`
        : `Goal ${goal.status.replace('_', ' ')}`;
  const criteriaPart = goal.criteriaTotal > 0 ? ` (${unmet}/${goal.criteriaTotal} criteria unmet)` : '';
  return truncateText(`${statusPart}${criteriaPart}: ${goal.objective}`, MAX_SUMMARY_CHARS);
}

function buildEmptyBatch(cursor: string): IntelligenceDeltaBatch {
  return {
    items: [],
    nextCursor: cursor,
    isDelta: false,
  };
}

/**
 * Creates the po-goal Wave 2 intelligence contributor.
 * Strictly read-only, keeps po-goal identity separate from routines/objectives/tasks,
 * and emits suppressions when goal idle continuation is already active or blocked.
 */
export function createGoalIntelligenceContributor(
  deps: GoalIntelligenceContributorDeps,
): IntelligenceContributorDefinition<readonly ['signal', 'suppression', 'inspection']> {
  return defineIntelligenceContributor({
    id: PO_GOAL_CONTRIBUTOR_ID,
    label: 'Goal',
    version: PO_GOAL_CONTRIBUTOR_VERSION,
    description:
      'Read-only active-goal state, unmet criteria count, and duplicate suppression while goal continuation is active.',
    families: ['signal', 'suppression', 'inspection'] as const,
    supportsDelta: true,
    maxSignalCount: PO_GOAL_MAX_SIGNALS,
    inspections: [GOAL_INSPECTION_DECLARATION],
    collect(context: IntelligenceCollectContext): IntelligenceDeltaBatch {
      if (!deps.isActive() || context.signal.aborted) {
        return buildEmptyBatch(context.cursor ?? 'inactive');
      }

      const audience = resolveAudienceFromAuthority(context.authority);
      if (!audience) {
        return buildEmptyBatch(context.cursor ?? 'no-audience');
      }

      const snapshot = deps.inspect();
      if (!snapshot.present || !snapshot.goal) {
        return buildEmptyBatch('none');
      }

      const goal = snapshot.goal;
      const cursor = goal.revision;
      if (context.cursor === cursor) {
        return { items: [], nextCursor: cursor, isDelta: true, removedIds: [] };
      }

      const nowMs = Date.parse(context.now);
      const observedMs = Number.isFinite(nowMs) ? nowMs : Date.now();
      const observedAt = new Date(observedMs).toISOString();
      const signalExpiresAt = new Date(observedMs + SIGNAL_TTL_MS).toISOString();

      const goalRef: IntelligenceReference = {
        namespace: PO_GOAL_CONTRIBUTOR_ID,
        resourceType: 'goal',
        resourceId: goal.goalId,
        revision: goal.revision,
      };

      const correlationKeys: TypedCorrelationKey[] = [
        {
          namespace: PO_GOAL_CONTRIBUTOR_ID,
          kind: 'goal-id',
          value: goal.goalId,
        },
      ];

      const items: IntelligenceContribution[] = [
        {
          version: PO_INTELLIGENCE_SCHEMA_VERSION,
          id: `po-goal:signal:${goal.goalId}:${goal.revision}`,
          revision: goal.revision,
          observedAt,
          expiresAt: signalExpiresAt,
          audience,
          references: [goalRef],
          correlationKeys,
          kind: 'signal',
          signalType: 'goal-state',
          state: goalStateLabel(goal),
          summary: buildGoalSummaryText(goal),
          ...(goal.criteriaTotal > 0
            ? {
                measurement: {
                  value: goal.unmetCriteria.length,
                  target: 0,
                  completed: Math.max(0, goal.criteriaTotal - goal.unmetCriteria.length),
                  required: goal.criteriaTotal,
                  unit: 'criteria',
                },
              }
            : {}),
        },
      ];

      if (goal.status === 'active' && goal.continuation.active) {
        const until = new Date(observedMs + CONTINUATION_SUPPRESSION_TTL_MS).toISOString();
        items.push({
          version: PO_INTELLIGENCE_SCHEMA_VERSION,
          id: `po-goal:suppression:continuation:${goal.goalId}:${goal.revision}`,
          revision: goal.revision,
          observedAt,
          expiresAt: until,
          audience,
          references: [goalRef],
          correlationKeys,
          kind: 'suppression',
          targetRefs: [goalRef],
          reason: 'already-in-progress',
          until,
          invalidatedBy: [goalRef],
        });
      } else if (goal.status === 'blocked') {
        const until = new Date(observedMs + BLOCKER_SUPPRESSION_TTL_MS).toISOString();
        items.push({
          version: PO_INTELLIGENCE_SCHEMA_VERSION,
          id: `po-goal:suppression:blocked:${goal.goalId}:${goal.revision}`,
          revision: goal.revision,
          observedAt,
          expiresAt: until,
          audience,
          references: [goalRef],
          correlationKeys,
          kind: 'suppression',
          targetRefs: [goalRef],
          reason: 'waiting-on-dependency',
          until,
          invalidatedBy: [goalRef],
        });
      }

      return {
        items,
        nextCursor: cursor,
        isDelta: false,
      };
    },
  });
}
