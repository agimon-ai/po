/**
 * Workflow run view types shared by this package's hub channel and its web
 * plugin. The shapes mirror what the embedded workflow-mcp engine records;
 * the cockpit renders them as 'workflow_runs' channel payloads.
 */

import type { PoHubSessionUsage } from '@agimon-ai/po-core/hubChannel';
import type { PoWorkflowChildrenStatus } from '@agimon-ai/po-core/workflow';

/** Usage coverage is explicit: an absent total is not a measured zero. */
export interface WorkflowChildUsageSummary {
  /** False when a journal or any invocation metric is unavailable. */
  complete: boolean;
  invocationCount: number;
  tokensKnown: number;
  costKnown: number;
  toolCountKnown: number;
  tokens?: PoHubSessionUsage['tokens'];
  costUsd?: number;
  toolCount?: number;
}

export interface WorkflowChildStatusError {
  lead?: string;
  message: string;
}

/** workflow-mcp's own stage vocabulary; the registry bucket a run record sits in. */
export type WorkflowStage = 'running' | 'completed' | 'error';

/** workflow-mcp's terminal outcome for a finished run. */
export type WorkflowOutcome = 'success' | 'skipped' | 'failed' | 'interrupted';

/** Recorded job/step states, plus pending entries from the workflow definition. */
export type WorkflowProgressState =
  | 'pending'
  | 'running'
  | 'completed'
  | 'skipped'
  | 'failed'
  | 'pause_requested'
  | 'paused'
  | 'resumed';

/** A customRun step ran as this child session. */
export const STEP_SESSION_REF_KIND = 'session';
/** A command step ran in this terminal pane. */
export const STEP_PANE_REF_KIND = 'pane';
/** The activity panel's scope line while a step tab is open. */
export const STEP_ACTIVITY_SCOPE = 'diagnose step';
/**
 * The provenance a step's child session carries. The browser cannot read po-core's server-side
 * `WORKFLOW_STEP_SESSION_PROVENANCE`, so it is repeated here; a test keeps the two equal.
 */
export const STEP_SESSION_PROVENANCE = 'workflow';

/** Where a host executor ran a step: `session` for a customRun agent, `pane` for a command. */
export interface WorkflowStepRefView {
  kind: string;
  id: string;
  label?: string;
}

export interface WorkflowStepView {
  name: string;
  status: WorkflowProgressState;
  /** Kept after the step ends, so a finished agent step still opens its conversation. */
  ref?: WorkflowStepRefView;
  /** Why the step is in its state, when the engine recorded one (e.g. a skip condition). */
  reason?: string;
  /** The parallel group the step ran in, beside the group's other steps. */
  group?: string;
  /** ISO 8601 of the step's first running event. */
  startedAt?: string;
  /** ISO 8601 of the step's terminal event. */
  endedAt?: string;
}

/** 'pre' and 'post' are the engine's pseudo-jobs for its pre:/post: blocks. */
export type WorkflowJobPhase = 'pre' | 'job' | 'post';

export interface WorkflowJobView {
  name: string;
  phase: WorkflowJobPhase;
  status: WorkflowProgressState;
  reason?: string;
  /** Position among the run's jobs, when the engine recorded one. */
  index?: number;
  total?: number;
  startedAt?: string;
  endedAt?: string;
  steps: WorkflowStepView[];
  /** Run-directory files the job's steps declare, from the workflow definition; absent when none. */
  artifacts?: string[];
}

/** The job and step a run is on right now; drives the NOW breadcrumb. */
export interface WorkflowPosition {
  job: string;
  step?: string;
  index?: number;
  total?: number;
}

/** Authoritative progress over planned real jobs (excluding pre/post and dynamic children). */
export interface WorkflowJobProgress {
  /** Completed + skipped planned real jobs (never failed). */
  settled: number;
  completed: number;
  failed: number;
  total: number;
  plannedJobs: number;
}

/** One pending approval blocking a parked workflow run. */
export interface WorkflowWaitingEntryView {
  stepName: string;
  approvalId: string;
  title?: string;
}

/** One workflow run of a session, read from workflow-mcp's registry: the
 * run record plus its folded progress job tree.
 */
export interface WorkflowRunView {
  selectionWarnings?: readonly import('../services/workflowSelection/type').WorkflowSelectionWarning[];
  /** Opaque owner-qualified API/cache key. The displayed engine runKey stays unchanged. */
  routeKey?: string;
  /** Engine generation identity, distinct from a reused run key. */
  runId?: string;
  /** Registry identity within its workspace; unique per workspace+stage. */
  runKey: string;
  workspace: string;
  displayName: string;
  workflowName?: string;
  workflowDescription?: string;
  workflowPath: string;
  stage: WorkflowStage;
  outcome?: WorkflowOutcome;
  /** Present while the engine is pausing or paused; absent for plain running. */
  executionState?: 'running' | 'pause_requested' | 'paused' | 'resume_requested';
  /** Ephemeral: true while a live running run has a pending stop request. */
  stopping?: boolean;
  /** Persisted only at terminal settlement due to an explicit user stop. */
  stoppedByUser?: boolean;
  /** The prompt the run was launched with, when one was recorded. */
  prompt?: string;
  /** ISO 8601, from the run record. */
  startedAt: string;
  finishedAt?: string;
  /** Failure cause with ANSI escapes stripped, present when the run errored. */
  errorMessage?: string;
  /** The job the engine blamed for the failure, when it recorded one. */
  failedJob?: string;
  /** The run is parked on the person's approval and resumes once they answer; its error stage is not a failure. */
  waiting?: true;
  /** True when resuming a parked run was refused and requires human recovery. */
  wakeBlocked?: true;
  /** Why resuming a parked run was refused; redacted on non-owner / non-interactive views. */
  wakeBlockedReason?: string;
  /** Flattened pending approvals blocking a parked run, one entry per approval ID. */
  waitingEntries?: WorkflowWaitingEntryView[];
  /** True when reconciliation decided the recorded pid is no longer alive. */
  stale?: boolean;
  staleReason?: string;
  worktreeBranch?: string;
  /** The session that owns the run (its PO_SESSION_ID); absent on records that carry none. */
  ownerSessionId?: string;
  /** Server-computed: true when ownerSessionId is currently live on the host; false when dead/released. */
  ownerLive?: boolean;
  /** Server-computed per-connection: true only when this viewer owns the run and may interact with its owner. */
  canControl?: boolean;
  /** The session that launched the run into its own workflow session, when it was handed off. */
  launcherSessionId?: string;
  position?: WorkflowPosition;
  jobProgress?: WorkflowJobProgress;
  jobs: WorkflowJobView[];
  /** Latest durable child state, including readable agent-session references. */
  children?: readonly PoWorkflowChildrenStatus[];
  childUsage?: WorkflowChildUsageSummary;
  /** Missing or corrupt child evidence is visible, never represented as successful empty work. */
  childStatusErrors?: WorkflowChildStatusError[];
}

/** What the workflow runs channel publishes for one session. */
export interface WorkflowRunsPayload {
  runs: WorkflowRunView[];
  /**
   * Runs this session ran a step of, as their owners last reported them. Absent when there are none.
   * The session views them and never owns them, so they grant no run actions.
   */
  parentRuns?: WorkflowRunView[];
}

/**
 * The runs a session ran a step of, read from the durable registry. A stopped step session gets no
 * channel, so its strip and Workflow tab ask for these instead.
 */
export interface WorkflowStepRunsResponse {
  runs: WorkflowRunView[];
}

export const WORKFLOW_RUNS_TYPE = 'workflow_runs';

/**
 * One workflow the session's directory can launch, as the catalog drawer
 * lists it: the engine's own catalog entry plus the parsed detail the drawer
 * unfolds and the launch dialog turns into fields.
 */
export interface WorkflowCatalogEntryView {
  /** Absolute path, the row's stable identity. */
  path: string;
  relativePath: string;
  name: string;
  description: string;
  tags: string[];
  /** The trigger names the file declares, such as workflow_dispatch. */
  triggers: string[];
  inputs: WorkflowCatalogInputView[];
  jobs: WorkflowCatalogJobView[];
  artifacts: WorkflowCatalogArtifactView[];
  /** Absent when the workflow names no runner map, which means any runner will do. */
  runners?: string[];
  /** Commands every templated step offers; absent when no step is templated. */
  commands?: string[];
  /** Declared model choices; `default` is used when a launch names none. */
  choices?: string[];
  warnings?: { code: string; resolution: string }[];
  /** Set when the file could not be parsed; the row shows this instead of guessing. */
  error?: string;
}

export interface WorkflowCatalogInputView {
  name: string;
  description?: string;
  required?: boolean;
  default?: string;
  type?: string;
  options?: string[];
}

export interface WorkflowCatalogJobView {
  name: string;
  steps: string[];
}

export interface WorkflowCatalogArtifactView {
  path: string;
  kind: 'file' | 'directory';
  description: string;
  producedBy: string[];
}

/** What the catalog channel publishes for one session. */
export interface WorkflowCatalogPayload {
  /** The directory the catalog was read from, which is the session's own. */
  cwd: string;
  workflows: WorkflowCatalogEntryView[];
  /** Present when the directory could not be read at all. */
  warning?: string;
}

export const WORKFLOW_CATALOG_TYPE = 'workflow_catalog';

export interface WorkflowInputSummary {
  name: string;
  description?: string;
  required?: boolean;
  default?: string;
  options?: readonly string[];
}

export interface WorkflowJobSummary {
  name: string;
  steps: readonly string[];
}

/**
 * What the detail pane shows for one workflow. `runners` is undefined when the
 * workflow names no runner map at all, which is not the same as naming an empty
 * one - see `compatibleRunners`.
 */
export interface WorkflowCatalogDetail {
  triggers: readonly string[];
  inputs: readonly WorkflowInputSummary[];
  jobs: readonly WorkflowJobSummary[];
  runners?: readonly string[];
  /** Commands every templated step offers; absent when no step is templated. */
  commands?: readonly string[];
  /** Declared model choices. */
  choices?: readonly string[];
  warnings?: WorkflowCatalogEntryView['warnings'];
  /** Set when the file could not be parsed; the pane shows this instead of guessing. */
  error?: string;
}
