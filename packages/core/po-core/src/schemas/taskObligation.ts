import { defineServiceContract } from './serverScope';

export interface TaskOutcomeObligation {
  obligationId: string;
  dispatchKey: string;
  kind: 'subagent' | 'network_ask' | 'network_send';
  state: 'pending_dispatch' | 'awaiting_return' | 'review_ready' | 'verified' | 'blocked' | 'reassigned' | 'cancelled';
  deliveryState: 'pending' | 'uncertain' | 'admitted';
  expectedOutcome: string;
  followUpAt: string;
  dueAt?: string;
  targetSessionId?: string;
  lastCheckedAt?: string;
  reviewBucket?: string;
  evidenceRef?: string;
  createdAt: string;
  updatedAt: string;
}

type Key = { taskId: number; dispatchKey: string };
export type TaskObligationIntent = { taskId?: number } & Pick<
  TaskOutcomeObligation,
  'dispatchKey' | 'kind' | 'expectedOutcome' | 'followUpAt' | 'dueAt' | 'targetSessionId'
>;
export type TaskObligationLookup = (
  dispatchKey: string,
  kind: TaskOutcomeObligation['kind'],
) => Promise<{ dispatchKey: string; state: 'admitted' | 'returned' } | undefined>;

export interface TaskObligationService {
  recordIntent(
    input: TaskObligationIntent,
  ): Promise<{ taskId: number; created: boolean; obligation: TaskOutcomeObligation }>;
  markUncertain(key: Key): Promise<TaskOutcomeObligation>;
  confirmAdmitted(key: Key): Promise<TaskOutcomeObligation>;
  markReturnReceived(key: Key): Promise<TaskOutcomeObligation>;
  reconcilePending(lookup: TaskObligationLookup, kinds?: readonly TaskOutcomeObligation['kind'][]): Promise<void>;
  recordReview(input: Key & { reviewBucket: string; followUpAt: string }): Promise<TaskOutcomeObligation>;
  verify(input: Key & { passed: boolean; evidenceRef: string }): Promise<TaskOutcomeObligation>;
  reassign(key: Key): Promise<TaskOutcomeObligation>;
  cancel(key: Key): Promise<TaskOutcomeObligation>;
}

export const PO_TASK_OBLIGATION_CONTRACT = defineServiceContract<TaskObligationService>()('po/task/obligation', {
  scope: 'session',
  description: 'Track outcome obligations and verify delegated results before task completion.',
});
