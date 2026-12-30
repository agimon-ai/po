import { MAX_UNATTENDED_RECOVERIES } from './workflow';

export const WORKFLOW_DECLARATIONS = `
interface WorkflowRunSelector { runKey: string; workspace?: string }
interface WorkflowControlInput extends WorkflowRunSelector { expectedRunId: string; reason?: string }
interface ListWorkflowsInput { directory?: string; filter?: string; page?: number; pageSize?: number; tags?: string[] }
interface RunWorkflowInput {
  workflowPath: string; runner?: string; command?: string; choice?: string; profile?: string; job?: string;
  inputs?: Record<string, string>; env?: Record<string, string>; secretFile?: string;
  dryRun?: boolean; continueOnError?: boolean; prompt?: string; name?: string;
  /** Names the workflow session opened to collect missing inputs; a launch otherwise runs in this session. */
  sessionName?: string;
  assignments?: Record<string, string>;
  workspace?: string;
}
interface WorkflowListResult {
  directory: string; filter?: string; hasNextPage: boolean; hasPreviousPage: boolean; page: number; pageSize: number;
  pagination: { currentPage: number; hasNextPage: boolean; hasPreviousPage: boolean; pageSize: number; totalPages: number; totalWorkflows: number };
  tagFilter?: string[]; tags: { count: number; tag: string }[]; total: number; totalPages: number;
  workflows: { path: string; name: string; description: string; tags: string[] }[];
}
interface WorkflowRequirementsInput { workflowPath: string; job?: string }
interface WorkflowRoleGroup { kind: 'job' | 'child' | 'repair'; job: string; roles: string[] }
interface WorkflowRequirementsReport {
  requirements: { definition: { source: string; key: string }; revision: string; roles: string[]; groups: WorkflowRoleGroup[] };
  identity?: { scope: { workspaceId: string; product?: string; revision: string };
    candidates: { ref: string; label: string; roles: string[]; voiceConfigured: boolean }[] };
}
interface WorkflowValidateInput {
  workflowPath: string; runner?: string; command?: string; choice?: string; profile?: string; job?: string;
  inputs?: Record<string, string>; env?: Record<string, string>; prompt?: string;
  assignments?: Record<string, string>;
}
interface WorkflowValidationResult {
  path: string; valid: boolean;
  diagnostics: { level: 'error' | 'warning'; code: string; message: string; location?: string }[];
  deferred: { location: string; reference: string; reason: string }[];
  /** Declared checkout isolation. Only an isolating launcher such as po-git acts on it. */
  isolation?: 'checkout';
}
interface PoWorkflowRunRef { runId: string; ownerSessionId: string; runKey: string; registryWorkspace: string }
/** A selection that fell back instead of failing. location 'launch.choice' is your input; the others are in the YAML. */
interface WorkflowSelectionWarning {
  code: 'WORKFLOW_CHOICE_FALLBACK' | 'WORKFLOW_INACTIVE_CONFIG' | 'WORKFLOW_IMPLICIT_PRESET';
  resolution: 'default' | 'inherited' | 'implicit-preset' | 'ignored-inactive';
  location?: string;
}
interface WorkflowLaunchAcknowledgement { message: string; run?: PoWorkflowRunRef; selectionWarnings?: WorkflowSelectionWarning[] }
interface WorkflowChildInvocation {
  invocationId: string; job: string; state: 'running' | 'completed' | 'failed' | 'interrupted';
  sessionIds: string[]; startedAt: string; endedAt?: string; error?: string;
  usage?: { tokens?: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number }; costUsd?: number; toolCount?: number };
}
interface WorkflowChildrenStatus {
  lead: string; continuations: number; maxContinuations: number;
  criteria: { key: string; description: string; verifiedBy: string; status: 'unchecked' | 'checked' | 'not-met'; feedback?: string; invocationId?: string }[];
  invocations: WorkflowChildInvocation[];
}
type WorkflowOutcome = 'success' | 'skipped' | 'failed' | 'interrupted';
type WorkflowProgressState = 'pending' | 'running' | 'completed' | 'skipped' | 'failed' | 'pause_requested' | 'paused' | 'resumed';
interface WorkflowStepView {
  name: string; status: WorkflowProgressState; ref?: { kind: string; id: string; label?: string };
  reason?: string; group?: string; startedAt?: string; endedAt?: string;
}
interface WorkflowWaitingEntry {
  stepName: string; approvalId: string; title?: string;
}
interface WorkflowRunView {
  routeKey?: string; runId?: string; runKey: string; workspace: string; displayName: string; workflowName?: string;
  workflowPath: string; stage: 'running' | 'completed' | 'error'; outcome?: WorkflowOutcome;
  executionState?: 'running' | 'pause_requested' | 'paused' | 'resume_requested'; prompt?: string;
  startedAt: string; finishedAt?: string; errorMessage?: string; failedJob?: string; stale?: boolean;
  /** Parked on the person's approval; resumes on its own once they answer. Not a failure. */
  waiting?: true;
  /** Flattened pending approval cards blocking a parked run, one row per approvalId. */
  waitingEntries?: WorkflowWaitingEntry[];
  staleReason?: string; worktreeBranch?: string; ownerSessionId?: string; ownerLive?: boolean; launcherSessionId?: string;
  position?: { job: string; step?: string; index?: number; total?: number };
  /** Fallbacks used by this run. Tell the person when one changes what they asked for. */
  selectionWarnings?: WorkflowSelectionWarning[];
  jobs: { name: string; phase: 'pre' | 'job' | 'post'; status: WorkflowProgressState; reason?: string;
    index?: number; total?: number; startedAt?: string; endedAt?: string; steps: WorkflowStepView[] }[];
}
interface WorkflowStopRequest { reason?: string; requestedAt: string; runId: string; schemaVersion: 1 }
interface WorkflowPauseRequest extends WorkflowStopRequest { action: 'pause'; requestId: string; revision: number }
interface WorkflowResumeRequest extends WorkflowStopRequest { action: 'resume'; requestId: string; revision: number }
interface WorkflowFailedSummary {
  runKey: string; workspace: string; displayName: string; outcome?: WorkflowOutcome; failedJob?: string; updatedAt: string;
}
interface WorkflowRunSummary {
  runKey: string; workspace: string; displayName: string; stage: WorkflowStage; outcome?: WorkflowOutcome;
  failedJob?: string; startedAt: string; updatedAt: string;
}
type WorkflowJson = null | boolean | number | string | WorkflowJson[] | { [key: string]: WorkflowJson };
interface WorkflowJobDefinition {
  steps: ({ name?: string; run?: string | Record<string,string> } & Record<string,WorkflowJson>)[];
  needs?: string | string[]; description?: string; tools?: string; instructions?: string;
  env?: Record<string,string>; children?: string[]; context?: string;
}
interface WorkflowDefinition {
  name?: string; tools?: string; instructions?: string; tags?: string[]; workspace?: string; team?: string;
  runner?: string; jobs: Record<string,WorkflowJobDefinition>; 'child-jobs'?: Record<string,WorkflowJobDefinition>;
}
interface WorkflowAllocation {
  version: 1; requirements: WorkflowRequirementsReport['requirements']; assignments: Record<string,string>;
  scope: { workspaceId: string; product?: string; revision: string };
  profiles: { ref: string; profile: string; contentDigest: string; policyDigest: string;
    provider: { provider: string; organizationId: string; mailboxId: string; credentialRef: string } }[];
}
interface WorkflowRunRecord {
  displayName: string; dryRun: boolean; runKey: string; stage: WorkflowStage; startedAt: string; workflowPath: string; workspace: string;
  activeRepairId?: string; allocation?: WorkflowAllocation;
  admission?: { allocation?: WorkflowAllocation; attemptId: string; admissionId: string; ownerSessionId: string;
    launcherSessionId: string; reason: 'launch'|'recover'|'startup'|'resume'; previousRun?: PoWorkflowRunRef;
    environment?: Record<string,string>; ready?: boolean; binding?: { association: { coordinator: string; key: string }; epoch: { admissionId: string; operationId: string } };
    settlement?: { outcome: WorkflowOutcome|'abandoned'; delivered: boolean; at: string } };
  archivedProgress?: { at: string; index?: number; job: string; reason?: string; status: Exclude<WorkflowProgressState,'pending'>;
    step?: string; group?: string; ref?: WorkflowStepView['ref']; total?: number; type: 'job'|'step' }[];
  configuration?: { requireCodeMode?: boolean; revision: string; workflow: Record<string,WorkflowJson> };
  cliAgent?: string; continueOnError?: boolean; env?: Record<string,string>; executionState?: WorkflowRunView['executionState'];
  executionCursor?: { attempt?: number; executionGeneration: number; revision?: number; job?: string; matrixIndex?: number;
    phase: string; requestId?: string; resumeMode: 'replay-current'|'continue-next'; stepIndex?: number; stepName?: string };
  errorMessage?: string; exitCode?: number; failedJob?: string; finishedAt?: string; fixLoopCycle?: number;
  inputs?: Record<string,string>; job?: string; outcome?: WorkflowOutcome; hostOwner?: { token: string; generation: number };
  launcher?: { type:'native'; pid?: number } | { type:'cmux'; workspaceId:string; surfaceId?:string; originSurfaceId?:string; originWorkspaceId?:string }
    | { type:'tmux'; sessionName:string; originPaneId?:string; originSessionId?:string; originSurfaceId?:string; originWorkspaceId?:string; paneId?:string; sessionId?:string; windowId?:string };
  pid?: number; prompt?: string; proceeds?: { repairId: string; from: string; to: string; skipped: string[] }[];
  runner?: string; command?: string; choice?: string; profile?: string; team?: string;
  identities?: Record<string,{ team:string; teamRevision:string; product?:string; roles:string[]; ref:string; profile:string; contentDigest:string; policyDigest:string }>;
  runId?: string; resume?: { reason: 'released'|'host_shutdown'; at:string }; recoveredFrom?: PoWorkflowRunRef; recoveries?: number;
  wait?: { epoch:string; parkedRunId:string; revision?:string; blocked?:string; job:string; jobAttempt:number; matrixIndex:number;
    entries: { slot:string; stepName:string; sessionId:string; approvalIds:string[]; timeoutAttempt:number; attemptId?:string;
      artifactSnapshot?: { fingerprint?:string; path:string; kind?:'file'|'directory'; description?:string; job?:string; mtimeMs?:number }[] }[] };
  secretFile?: string; stale?: boolean; staleReason?: string; stopping?: boolean; stoppedByUser?: boolean; terminalSocket?: string;
  failureReason?: string; worktreeBranch?: string; worktreePath?: string; workflowId?: string; workflowName?: string; workflowDescription?: string;
  runDirectory?: { description:string; entries: { path:string; kind:'file'|'directory'; description:string; 'produced-by'?:string[]; 'initial-content'?:string }[] };
  effectiveStage?: WorkflowStage; effectiveOutcome?: WorkflowOutcome;
}
/** A parsed definition. jobOrder is empty for a template. */
type WorkflowDefinitionInspection = { schemaVersion: 1; path: string; jobOrder: string[] } & (
  { template: false; definition: WorkflowDefinition & Record<string, WorkflowJson> } |
  { template: true; definition: Record<string, WorkflowJson> });
interface WorkflowRecoveryEvidence {
  runKey: string; workspace: string; record: WorkflowRunRecord; sections: { name: string; text: string }[];
}
type WorkflowStage = 'running' | 'completed' | 'error';
type WorkflowRepairableFile = 'fix.md' | 'proceed.md' | 'stop-request.json' | 'pause-request.json' | 'finalizing.json'
  | 'recovery-claim.json' | 'recovery-adoption.json';
/** One stage directory of a run as it is on disk. revision changes whenever run.json or a control file does. */
interface WorkflowRunState {
  stage: WorkflowStage; runDir: string; revision: string; home: string;
  /** run.json and every control file present, as raw text. */
  files: Record<string, string>;
  record?: WorkflowRunRecord; recordError?: string; pidAlive?: boolean;
  waitingEntries?: WorkflowWaitingEntry[];
}
interface WorkflowStepInspection {
  runKey: string; workspace: string; step?: string; ref?: { kind: string; id: string; label?: string };
  screenTail?: string; screenUnavailableReason?: string;
  /** Host session messages; content depends on the message role and provider. */
  messages?: ({ role?: string; content?: WorkflowJson; timestamp?: number } & Record<string,WorkflowJson>)[];
  messagesState: 'live' | 'released' | 'restricted' | 'other_owner' | 'not_agent_step';
  messagesUnavailableReason?: string;
  artifacts: { name: string; versions: { versionId: string; seq: number; sha: string; size: number; job?: string; step?: string; sealedAt: string; swept: boolean }[] }[];
  ledger?: { children: WorkflowChildrenStatus[]; childUsage: { complete: boolean; invocationCount: number; tokensKnown: number; costKnown: number; toolCountKnown: number } & NonNullable<WorkflowChildInvocation['usage']>; childStatusErrors?: { lead?: string; message: string }[] };
}
interface WorkflowRepairInput {
  runKey: string; workspace: string; stage: WorkflowStage;
  /** From inspectRun; the repair is refused if the run changed since. */
  revision: string;
  /** Shown to the person who approves the repair. */
  reason: string;
  /** Full replacement run.json, validated; its stage may move the run to error or completed, never to running. */
  record?: WorkflowRunRecord;
  /** New fix.md text (front matter restart-from: <job>), or null to remove it. */
  fix?: string | null;
  remove?: WorkflowRepairableFile[];
  /** Repair a running run whose process is still alive. */
  force?: boolean;
}
interface WorkflowHelpRepairInput {
  runKey: string; workspace: string; stage: 'error';
  /** From inspectRun; the repair is refused if the run changed since. */
  revision: string;
  reason: string;
  /** Spent fix-loop cycles to record in run.json; the recovered run continues from this count. */
  fixLoopCycle?: number;
  /** Spent continuations per lead job, appended to that lead's child journal. */
  continuations?: Record<string, number>;
  /** Move lead journals (the named ones, or all when none are named) to run.json's approved definition revision. */
  recomputeRevision?: boolean;
}
declare const workflow: {
  /** Discover workflow definitions, tags, and pages in the repository or stored sets. */
  list(input?: ListWorkflowsInput): Promise<WorkflowListResult>;
  /** Read-only effective requirements and fresh eligible candidates. No assignments, Help or selected profile needed. Voice configuration is not provider readiness or quota. */
  requirements(input: WorkflowRequirementsInput): Promise<WorkflowRequirementsReport>;
  /** Read-only definition and binding checks. Deferred runtime checks are not proof of execution success. */
  validate(input: WorkflowValidateInput): Promise<WorkflowValidationResult>;
  /** Start an authorized YAML workflow run; returns an acknowledgement, not completion. */
  launch(input: RunWorkflowInput): Promise<WorkflowLaunchAcknowledgement>;
  /** Read recorded stage, outcome, position, jobs, steps, children, and parked waitingEntries for a run. */
  status(input: WorkflowRunSelector): Promise<WorkflowRunView>;
  /** Request cooperative pause on a running workflow you own, checked against expectedRunId. */
  pause(input: WorkflowControlInput): Promise<WorkflowPauseRequest>;
  /** Request cooperative resume on a paused workflow you own, checked against expectedRunId. */
  resume(input: WorkflowRunSelector & { expectedRunId: string }): Promise<WorkflowResumeRequest>;
  /** Request stop on a running, waiting, or stale workflow you own or launched, checked against expectedRunId. */
  stop(input: WorkflowControlInput): Promise<WorkflowStopRequest>;
  /** Help mode only: deliver guidance to a live non-identity/secret-bound agent step you own. */
  /** Guide a live agent step you own. reason is shown on the approval card and required whenever steering needs approval. */
  steer(input: WorkflowRunSelector & { expectedRunId: string; step?: string; message: string; reason?: string }): Promise<{ delivered: true; runId: string; stepSessionId: string; step?: string }>;
  /** Read redacted summaries of failed workflow runs, optionally filtered by workspace, runKey, or exact env. */
  listFailed(input?: { workspace?: string; runKey?: string; env?: Record<string, string> }): Promise<WorkflowFailedSummary[]>;
  /** Run summaries in every stage (running, completed, error), optionally of one stage, workspace or run key. */
  listRuns(input?: { workspace?: string; runKey?: string; stage?: WorkflowStage }): Promise<WorkflowRunSummary[]>;
  /** Parse a workflow, or with template a partial template, without running it. job narrows jobOrder. */
  inspectDefinition(input: { path: string } & ({ template?: false; job?: string } | { template?: boolean; job?: never })): Promise<WorkflowDefinitionInspection>;
  /** Read durable failure evidence (run.json, changelog.md, context.md, progress) for a failed or stale run. */
  recoveryEvidence(input: WorkflowRunSelector): Promise<WorkflowRecoveryEvidence>;
  /** Replay a failed run (first ${MAX_UNATTENDED_RECOVERIES} unattended, later person-approved); restartFrom always requires approval for live runs. */
  recover(input: WorkflowRunSelector & { dryRun?: boolean; runner?: string; expectedRunId?: string; restartFrom?: string }): Promise<WorkflowLaunchAcknowledgement>;
  /** Give up a failed run and release any held coordinator lock after person approval; the run can never be recovered. */
  abandon(input: WorkflowRunSelector & { expectedRunId?: string }): Promise<{ runKey: string; workspace: string; abandoned: true; lockReleased: boolean }>;
  /** Read every stage directory on disk for a run, with raw files, revision, pid status, and waitingEntries. */
  inspectRun(input: { runKey: string; workspace: string }): Promise<WorkflowRunState[]>;
  /** Read-only step evidence: bounded live agent messages or CLI screen, sealed artifacts, and criteria ledger. */
  inspectStep(input: WorkflowRunSelector & { step?: string; tailBytes?: number; messageLimit?: number }): Promise<WorkflowStepInspection>;
  /** Apply a revision-checked run repair; needs person approval outside Help mode or when delegated, forced, or touching identity fields. */
  repairRun(input: WorkflowRepairInput): Promise<WorkflowRunState>;
  /** With human approval: lower spent fixLoopCycle or lead continuations, or recompute lead journal revisions. */
  helpRepair(input: WorkflowHelpRepairInput): Promise<WorkflowRunState>;
};`;

export const WORKFLOW_DELETE_DEFINITION_DECLARATION = `/** Delete one named stored workflow definition after human approval. Does not change run history or repository files. */
  deleteDefinition(input: { source: 'org' | 'personal' | 'host'; key: string; expectedSha256?: string }): Promise<{ source: 'org' | 'personal' | 'host'; key: string; deleted: true }>;`;
/** Offered only when the trusted managed-session capability contains the method. */
export const WORKFLOW_CHILD_DECLARATIONS = {
  spawnChild:
    '/** Lead only: spawn an allowed child job with a prompt, declared inputs, and optional sealed inputPaths. */\n  spawnChild(input: { job: string; prompt: string; inputs?: Record<string, string | number | boolean>; /** Run-directory paths the child reads, sealed into its assignment. */ inputPaths?: string[] }): Promise<WorkflowChildInvocation>;',
  childStatus:
    '/** Lead only: read the latest status, session reference, and usage for one child invocation. */\n  childStatus(input: { invocationId: string }): Promise<WorkflowChildInvocation>;',
  children:
    '/** Lead only: read all child invocations, continuation counts, and acceptance criteria states for this job. */\n  children(): Promise<WorkflowChildrenStatus>;',
  reportCriteria:
    "/** Child verifier only: attest authorized acceptance criteria as checked or not-met against reviewed artifacts. */\n  reportCriteria(input: { results: Record<string, { status: 'checked' | 'not-met'; feedback?: string }> }): Promise<null>;",
  reviewArtifacts:
    '/** Child verifier only: read the immutable artifact snapshot and revision sealed for acceptance review. */\n  reviewArtifacts(): Promise<{ revision: string; artifacts: Readonly<Record<string, string>> }>;',
  assignment:
    '/** Your immutable assignment: prompt, inputs, the sealed input versions and the paths you may write. */\n  assignment(): Promise<{ assignmentId: string; job: string; prompt: string; inputs: Record<string, string | number | boolean>; inputManifest: Record<string, { versionId: string; sha: string }>; outputs: string[] }>;',
} as const;

const STEP_VIEW =
  "{ run: { runId: string; runKey: string; workspace: string }; job: string; step: string; attempt: number; context: Record<string, WorkflowJson>; restartTargets: string[]; required: boolean; outcome?: { kind: 'complete'; summary?: string } | { kind: 'fail'; reason: string } | { kind: 'fix'; restartFrom: string; reason: string } }";

/** Offered only in a step session the engine bound to a tracked attempt. */
export const WORKFLOW_STEP_DECLARATIONS = {
  context: `/** This step, the run context and the outcome recorded so far. */\n  context(): Promise<${STEP_VIEW}>;`,
  complete: `/** Record that this step is done. A later fail may still replace it before the step ends. */\n  complete(input?: { summary?: string }): Promise<${STEP_VIEW}>;`,
  fail: `/** Record a blocker this workflow cannot fix; it ends the run. */\n  fail(input: { reason: string }): Promise<${STEP_VIEW}>;`,
  fix: `/** Ask the run to loop back to an earlier job in restartTargets. Refused for steps that cannot. */\n  fix(input: { restartFrom: string; reason: string }): Promise<${STEP_VIEW}>;`,
} as const;
