export interface PoWorkflowChildInvocation {
  readonly invocationId: string;
  readonly job: string;
  readonly state: 'running' | 'completed' | 'failed' | 'interrupted';
  readonly sessionIds: readonly string[];
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly error?: string;
  readonly usage?: import('./hubChannel').PoHubSessionUsage;
}

export interface PoWorkflowCriterionState {
  readonly key: string;
  readonly description: string;
  readonly verifiedBy: string;
  readonly status: 'unchecked' | 'checked' | 'not-met';
  readonly feedback?: string;
  readonly invocationId?: string;
}

export interface PoWorkflowChildrenStatus {
  readonly lead: string;
  readonly continuations: number;
  readonly maxContinuations: number;
  readonly criteria: readonly PoWorkflowCriterionState[];
  readonly invocations: readonly PoWorkflowChildInvocation[];
}

/** A child's immutable assignment, captured when it was spawned. */
export interface PoWorkflowChildAssignment {
  readonly assignmentId: string;
  readonly job: string;
  readonly prompt: string;
  readonly inputs: Readonly<Record<string, string | number | boolean>>;
  /** The sealed version, and its SHA-256, of each input path. */
  readonly inputManifest: Readonly<Record<string, { readonly versionId: string; readonly sha: string }>>;
  /** Paths the child is granted to write. */
  readonly outputs: readonly string[];
}

/** In-process, caller-bound capability. Never accepted from a tool or serialized. */
export interface PoWorkflowChildrenSession {
  readonly role: 'lead' | 'child' | 'consumer';
  spawnChild?(input: {
    job: string;
    prompt: string;
    inputs?: Record<string, string | number | boolean>;
    /** Run-directory paths the child reads; each is sealed and recorded in its assignment. */
    inputPaths?: string[];
  }): Promise<PoWorkflowChildInvocation>;
  childStatus?(input: { invocationId: string }): Promise<PoWorkflowChildInvocation>;
  children?(): Promise<PoWorkflowChildrenStatus>;
  reportCriteria?(input: {
    results: Record<string, { status: 'checked' | 'not-met'; feedback?: string }>;
  }): Promise<void>;
  /** Immutable pre-review snapshot selected by the runtime, not mutable paths. */
  reviewArtifacts?(): Promise<{ revision: string; artifacts: Readonly<Record<string, string>> }>;
  /** The child's own immutable assignment. */
  assignment?(): Promise<PoWorkflowChildAssignment>;
  /** Returns exactly the accepted bytes, after a fresh authoritative ledger/revision check. */
  acceptedArtifacts?(input: {
    job: string;
  }): Promise<{ revision: string; artifacts: Readonly<Record<string, string>> }>;
}

/** What an ordinary step's agent may record before it stops. `fix` is for steps that may restart an earlier job. */
export type PoWorkflowStepOutcome =
  | { readonly kind: 'complete'; readonly summary?: string }
  | { readonly kind: 'fail'; readonly reason: string }
  | { readonly kind: 'fix'; readonly restartFrom: string; readonly reason: string };

/** A detached, authorized view of the step this session runs, read fresh from the engine. */
export interface PoWorkflowStepContextView {
  readonly run: { readonly runId: string; readonly runKey: string; readonly workspace: string };
  readonly job: string;
  readonly step: string;
  readonly attempt: number;
  /** The effective run context after trigger resolution, such as the launch prompt. */
  readonly context: Readonly<Record<string, unknown>>;
  /** Jobs a `fix` may restart from; empty when this step cannot request one. */
  readonly restartTargets: readonly string[];
  /** Whether the step fails when it stops without an outcome. */
  readonly required: boolean;
  readonly outcome?: PoWorkflowStepOutcome;
}

/** In-process, session-bound outcome capability of one step attempt. Never accepted from a tool or serialized. */
export interface PoWorkflowStepOutcomeSession {
  context(): Promise<PoWorkflowStepContextView>;
  /** Idempotent for the same outcome; a different one after it is refused, except a fail after a complete. */
  record(outcome: PoWorkflowStepOutcome): Promise<PoWorkflowStepContextView>;
}
