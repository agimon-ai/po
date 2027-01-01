/** Browser-safe task view published by the cockpit hub channel. */
export const TASKS_CHANNEL_TYPE = 'task_graph';

export type WebTaskStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

export interface WebTaskDelegationResult {
  status: string;
  error?: string;
  output?: string;
  durationMs?: number;
  toolCount?: number;
}

export interface WebTaskDelegation {
  runId?: string;
  agent?: string;
  identity?: string;
  state?: string;
  model?: string;
  startedAt?: string;
  endedAt?: string;
  result?: WebTaskDelegationResult;
}

export interface WebTask {
  id: number;
  subject: string;
  description?: string;
  activeForm?: string;
  status: WebTaskStatus;
  blockedBy: number[];
  owner?: string;
  createdAt?: string;
  updatedAt?: string;
  completedAt?: string;
  completionTransitionId?: string;
  startedAt?: string;
  delegation?: WebTaskDelegation;
  /** As stored; the viewer derives the counter and window from it and its own clock. */
  timebox?: WebTimebox;
  /** Standing work's run summary. */
  runs?: WebTimeboxRuns;
  /** Window-scoped daily focus metadata when set. */
  metadata?: Record<string, unknown>;
}

/** Mirrors the stored `Timebox`. `target` present marks standing work. */
export interface WebTimebox {
  window: string;
  shift?: string;
  target?: number;
  anchor: string;
  zone: string;
}

export interface WebTimeboxRuns {
  total: number;
  lastDoneAt: string;
  /** Counter of the window `count` belongs to. */
  window: number;
  count: number;
  lastStartedAt?: string;
  lastNote?: string;
  lastReportedRef?: string;
}

export interface ActivityPage {
  active: number;
  blocked: number;
  page: number;
  pages: number;
  offPage: number;
  previous?: string;
  next?: string;
  refreshed?: boolean;
  sequence: number;
  generation: string;
}

/** Session totals. One-off buckets are exclusive, in order: failed, completed,
 * waiting on unresolved blockers, in progress, then pending. */
export interface WebTaskSummary {
  total: number;
  completed: number;
  inProgress: number;
  waiting: number;
  pending: number;
  failed: number;
  recurring: number;
  runningDelegations: number;
}

export interface TaskReadCapabilities {
  version: 1;
  list: true;
  detail: true;
  relationships: true;
  refresh: true;
}

export type TaskReadGroup = 'active' | 'completed' | 'recurring';
export type TaskRelationDirection = 'blockers' | 'dependants';
export type TaskReadError = 'missing' | 'stale_cursor' | 'unavailable' | 'invalid';

export interface TaskReadPage {
  coverage?: 'partial' | 'complete';
  summary?: WebTaskSummary;
  generation: string;
  rev: number;
  items: WebTask[];
  next?: string;
  total?: number;
}

export interface TaskReadDetail {
  coverage?: 'partial' | 'complete';
  generation: string;
  rev: number;
  task: WebTask;
  blockerCount: number;
  dependantCount: number;
}

export interface WebTasksPayload {
  summary?: WebTaskSummary;
  preview?: WebTask[];
  generation?: string;
  capabilities?: TaskReadCapabilities;
  refreshRequestId?: string;
  paging?: ActivityPage;
  tasks: WebTask[];
  rev: number;
  /** The store exists but could not be read: not the same as an empty list. */
  error?: 'unavailable';
}
