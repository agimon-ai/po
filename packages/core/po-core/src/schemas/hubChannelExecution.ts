import type { PoBackgroundWorkSnapshot } from './backgroundWork';
import { defineServiceContract } from './serverScope';

/** Exclusive usage of one session. Missing measurements are unknown, never zero. */
export interface PoHubSessionUsage {
  readonly tokens?: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
    readonly total: number;
  };
  readonly costUsd?: number;
  readonly toolCount?: number;
}
interface WaitFacts {
  readonly revision: string;
  readonly pendingIds: readonly string[];
  readonly blockedTaskIds?: readonly string[];
}
interface TaskWaitFacts {
  readonly revision: string;
  readonly blockedTaskIds: readonly string[];
  readonly eligibleUnblockedTaskIds: readonly string[];
}
type FrozenOperations = readonly { readonly owner: string; readonly name: string }[];
export const PO_APPROVAL_WAIT_CONTRACT = defineServiceContract<{
  read(sessionId: string): (WaitFacts & { readonly frozenOperations?: FrozenOperations }) | undefined;
}>()('po/approval-wait', { scope: 'host', description: 'Read complete pending approval facts at wake placement.' });
export const PO_FEEDBACK_WAIT_CONTRACT = defineServiceContract<{
  read(sessionId: string): WaitFacts | undefined;
}>()('po/feedback-wait', { scope: 'host', description: 'Read complete pending feedback facts at wake placement.' });
export const PO_TASK_WAIT_CONTRACT = defineServiceContract<{
  read(sessionId: string, blockedTaskIds: readonly string[]): TaskWaitFacts | undefined;
}>()('po/task-wait', {
  scope: 'host',
  description: 'Resolve blocked dependencies and independent work at wake placement.',
});

export interface PoScopedWaitAdmission {
  readonly supported: boolean;
  readonly isolatedFromPendingApprovals: boolean;
  readonly blockedTaskIds: readonly string[];
  readonly eligibleUnblockedTaskIds: readonly string[];
  readonly frozenPendingApprovalIds: readonly string[];
  readonly frozenPendingFeedbackIds: readonly string[];
  readonly frozenOperations?: FrozenOperations;
  readonly attestationRevision: string;
  readonly attestedAt: number;
  readonly maxStaleMs: number;
}

/** Authoritative execution state. Missing background coordination, awaitingInput, or pendingApprovalCount is unknown, not safe/empty. */
export interface PoHubSessionExecutionState {
  readonly scopedWaitAdmission?: PoScopedWaitAdmission;
  readonly isIdle: boolean;
  readonly hasPendingMessages: boolean;
  readonly awaitingInput?: boolean;
  readonly pendingApprovalCount?: number;
  readonly backgroundWork?: PoBackgroundWorkSnapshot;
  /** Own durable usage only, excluding separately owned child sessions and lanes. */
  readonly usage?: PoHubSessionUsage;
}
