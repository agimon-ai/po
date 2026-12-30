import { defineSessionChannel, defineSessionStore } from '@agimon-ai/po-core/native';

import { DYNAMIC_WORKFLOW_CHANNEL } from '../../../../../constants/dynamicWorkflow';
import type { DynamicWorkflowSnapshot } from '../../../../../types/dynamicWorkflow';
import { ownedSnapshot, nextWorkflowSnapshot, parseWorkflowSnapshot } from './dynamicWorkflowState';

export const dynamicWorkflows = defineSessionStore<DynamicWorkflowSnapshot | null>(null);

export const dynamicWorkflowRunsChannel = defineSessionChannel<DynamicWorkflowSnapshot>({
  channel: DYNAMIC_WORKFLOW_CHANNEL,
  parse: parseWorkflowSnapshot,
  apply(sessionId, snapshot) {
    const owned = ownedSnapshot(sessionId, snapshot);
    if (!owned) return;
    dynamicWorkflows.update(sessionId, (current) => nextWorkflowSnapshot(current, owned));
  },
  drop(sessionId) {
    dynamicWorkflows.drop(sessionId);
  },
});
