import {
  PO_APPROVAL_WAIT_CONTRACT,
  PO_FEEDBACK_WAIT_CONTRACT,
  PO_TASK_WAIT_CONTRACT,
  type PoHubSessionExecutionState,
} from '../../../schemas/hubChannel';
import type { HeadlessSessionState } from './headlessSessionState';

type Facts = Pick<PoHubSessionExecutionState, 'awaitingInput' | 'pendingApprovalCount' | 'scopedWaitAdmission'>;
const valid = (value: string) => typeof value === 'string' && value.trim().length > 0;
const ids = (value?: readonly string[]): value is readonly string[] =>
  Array.isArray(value) && value.every(valid) && new Set(value).size === value.length;

/** The activation nonce invalidates every outstanding placement on restart. Never cache a provider's answer. */
export function waitReader(shared: HeadlessSessionState): () => Facts {
  const activation = crypto.randomUUID();
  const id = shared.options.sessionId;
  return () => {
    try {
      const root = shared.mcpServiceRoot;
      const approvals = root?.resolve(PO_APPROVAL_WAIT_CONTRACT)?.read(id);
      const feedback = root?.resolve(PO_FEEDBACK_WAIT_CONTRACT)?.read(id);
      if (
        !approvals ||
        !feedback ||
        !valid(approvals.revision) ||
        !valid(feedback.revision) ||
        !ids(approvals.pendingIds) ||
        !ids(feedback.pendingIds)
      )
        return {};
      const pendingApprovalCount = approvals.pendingIds.length;
      const awaitingInput = feedback.pendingIds.length > 0;
      const facts = { pendingApprovalCount, awaitingInput };
      if (!pendingApprovalCount && !awaitingInput) return facts;
      const frozenOperations = approvals.frozenOperations ?? [];
      if (
        !shared.headlessHost?.bindScopedWaitFence ||
        frozenOperations.length !== pendingApprovalCount ||
        !frozenOperations.every((op) => valid(op.owner) && valid(op.name))
      )
        return facts;
      const blocked = new Set<string>();
      for (const source of [approvals, feedback]) {
        if (!source.pendingIds.length) continue;
        if (!ids(source.blockedTaskIds) || !source.blockedTaskIds.length) return facts;
        for (const task of source.blockedTaskIds) blocked.add(task);
      }
      const tasks = root?.resolve(PO_TASK_WAIT_CONTRACT)?.read(id, [...blocked]);
      if (
        !tasks ||
        !valid(tasks.revision) ||
        !ids(tasks.blockedTaskIds) ||
        !ids(tasks.eligibleUnblockedTaskIds) ||
        !tasks.eligibleUnblockedTaskIds.length ||
        [...blocked].some((task) => !tasks.blockedTaskIds.includes(task)) ||
        tasks.eligibleUnblockedTaskIds.some((task) => tasks.blockedTaskIds.includes(task))
      )
        return facts;
      const scope = {
        blockedTaskIds: [...tasks.blockedTaskIds],
        eligibleUnblockedTaskIds: [...tasks.eligibleUnblockedTaskIds],
        frozenPendingApprovalIds: [...approvals.pendingIds],
        frozenPendingFeedbackIds: [...feedback.pendingIds],
        frozenOperations: frozenOperations.map(({ owner, name }) => ({ owner, name })),
      };
      return {
        ...facts,
        scopedWaitAdmission: {
          ...scope,
          supported: true,
          isolatedFromPendingApprovals: true,
          attestationRevision: JSON.stringify([
            activation,
            approvals.revision,
            feedback.revision,
            tasks.revision,
            scope,
          ]),
          attestedAt: Date.now(),
          maxStaleMs: 30000,
        },
      };
    } catch {
      return {};
    }
  };
}
