export type DynamicWorkflowStatus = 'pending' | 'running' | 'completed' | 'failed' | 'stopped' | 'skipped';

export interface DynamicWorkflowAgent {
  runId: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  /** A child session from dynamicWorkflow.agent, read as that session's transcript rather than a lane. */
  session?: true;
}
export interface DynamicWorkflowPhase {
  key: string;
  label: string;
  status: DynamicWorkflowStatus;
  /** Mastra status, separate from application or child-agent failures. */
  executionStatus: DynamicWorkflowStatus;
  startedAt?: number;
  finishedAt?: number;
  error?: string;
  agents: DynamicWorkflowAgent[];
}
export interface DynamicWorkflowItem {
  key: string;
  label: string;
  index: number;
  status: DynamicWorkflowStatus;
  phases: DynamicWorkflowPhase[];
}
export interface DynamicWorkflowShape {
  key: string;
  kind: 'step' | 'sequence' | 'parallel' | 'branch' | 'foreach';
  label: string;
  children: DynamicWorkflowShape[];
}
export interface DynamicWorkflowGroup {
  key: string;
  label: string;
  concurrency?: number;
  total: number;
  truncated: boolean;
  counts: Record<DynamicWorkflowStatus, number>;
  items: DynamicWorkflowItem[];
}
export interface DynamicWorkflowRun {
  key: string;
  workflowId: string;
  label: string;
  status: DynamicWorkflowStatus;
  executionStatus: DynamicWorkflowStatus;
  startedAt: number;
  finishedAt?: number;
  error?: string;
  shape: DynamicWorkflowShape;
  groups: DynamicWorkflowGroup[];
}
export interface DynamicWorkflowSnapshot {
  version: 1;
  revision: number;
  sessionId: string;
  runs: DynamicWorkflowRun[];
  /** Edge child runs whose phase could not be identified unambiguously. */
  unlinkedAgents?: DynamicWorkflowAgent[];
}
