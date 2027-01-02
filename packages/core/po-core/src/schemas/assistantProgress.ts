import type { PoPluginCaller } from './pluginProtocol';
import { defineServiceContract } from './serverScope';

interface Attribution {
  readonly authorityPartition: string;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly positionId: string;
  readonly tenureId: string;
}

/** Server-only binding. Never serialize inputs or attributed rows. */
export interface AssistantProgressInput extends Attribution {
  readonly asOf: number;
  readonly timeZone: string;
  readonly live: boolean;
  current(): boolean;
}

type Coverage = 'complete' | 'partial' | 'unavailable';
type WindowCounts = { completedTasks: number; verifiedRoutineCredits: number };
export interface AssistantTaskProgress {
  coverage: Coverage;
  today: WindowCounts;
  thisWeek: WindowCounts;
  inProgress: number;
  awaitingReturn: number;
  overdue: number;
  delegationSummaries: readonly { taskId: string; state: string; title: string }[];
}

export interface AssistantProgressAction extends Attribution {
  kind: 'approval' | 'user_feedback' | 'blocker';
  id: string;
  revision: number;
  title: string;
  /** At most two labelled facts from the request, for display only. */
  details?: { label: string; value: string }[];
  canResolve: boolean;
}

export interface AssistantActionReader {
  read(
    inputs: readonly AssistantProgressInput[],
    caller: PoPluginCaller,
  ): Promise<{
    coverage: Coverage;
    items: readonly AssistantProgressAction[];
  }>;
}

export const PO_TASK_PROGRESS_CONTRACT = defineServiceContract<{
  /** One result per input in order. Missing readers are not evidence of zero work. */
  read(inputs: readonly AssistantProgressInput[]): readonly (AssistantTaskProgress | undefined)[];
}>()('po/task-progress', { scope: 'host', description: 'Read verified task progress by current assistant tenure.' });
export const PO_BLOCKER_PROGRESS_CONTRACT = defineServiceContract<AssistantActionReader>()('po/blocker-progress', {
  scope: 'host',
  description: 'Read attributed blockers for the host owner.',
});
export const PO_APPROVAL_PROGRESS_CONTRACT = defineServiceContract<AssistantActionReader>()('po/approval-progress', {
  scope: 'host',
  description: 'Read attributed approval references for the host owner.',
});
export const PO_FEEDBACK_PROGRESS_CONTRACT = defineServiceContract<AssistantActionReader>()('po/feedback-progress', {
  scope: 'host',
  description: 'Read attributed feedback references for the host owner.',
});
