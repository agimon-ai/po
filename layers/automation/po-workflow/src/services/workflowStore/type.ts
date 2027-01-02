import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';

/** A JSON object column. The engine owns its shape; the store only guarantees it is an object. */
export type WorkflowJsonObject = Record<string, unknown>;

export type WorkflowRunLifecycle = 'running' | 'completed' | 'failed' | 'stopped' | 'abandoned';

/** Where a run lives: the trusted execution authority and the admitted workspace. Never caller supplied. */
export interface WorkflowStoreScope {
  readonly authorityId: string;
  readonly workspaceId: string;
}

/** The activation that may mutate execution state. A replaced activation's fence is stale. */
export interface WorkflowFence {
  readonly authorityId: string;
  readonly owner: string;
  readonly token: string;
  readonly fence: number;
}

export interface WorkflowRun extends WorkflowStoreScope {
  readonly runId: string;
  readonly runKey: string;
  readonly lineageId: string;
  /** Each generation is its own run row, so `runId` alone keys execution state. */
  readonly generation: number;
  readonly ownerSessionId: string;
  readonly lifecycle: WorkflowRunLifecycle;
  readonly revision: number;
  /** Frozen at admission. */
  readonly configuration: WorkflowJsonObject;
  /** The effective run context after trigger resolution. */
  readonly context: WorkflowJsonObject;
  /** Mutable engine state: cursor, controls, repair, settlement. */
  readonly state: WorkflowJsonObject;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly tombstonedAt?: number;
}

export interface AdmitRunInput extends WorkflowStoreScope {
  readonly runKey: string;
  readonly launcherSessionId: string;
  /** Session that launched the workflow, distinct from the admission retry namespace. */
  readonly runLauncherSessionId?: string;
  /** The launcher's own attempt id; a retry with the same id is the same admission. */
  readonly attemptId: string;
  readonly requestHash: string;
  readonly ownerSessionId: string;
  readonly configuration: WorkflowJsonObject;
  readonly context?: WorkflowJsonObject;
  /** The initial engine state. */
  readonly state?: WorkflowJsonObject;
  /** A caller-chosen ID for the new run; generated when omitted. */
  readonly runId?: string;
  /** Active runs allowed in this scope, counted inside the admission transaction. */
  readonly maxActive?: number;
  /** An adopted recovery claim must still own the exact previous generation when this run is inserted. */
  readonly recovery?: {
    readonly resourceKey: string;
    readonly claimId: string;
    readonly previousRunId: string;
    readonly fence: WorkflowFence;
  };
}

export type AdmitRunRejection = 'capacity' | 'occupied' | 'recovery-changed';

export type AdmitRunResult =
  | { readonly status: 'admitted' | 'duplicate'; readonly run: WorkflowRun; readonly admissionId: string }
  | { readonly status: 'rejected'; readonly reason: AdmitRunRejection }
  | { readonly status: 'conflict' };

export interface UpdateRunInput {
  readonly runId: string;
  readonly expectedRevision: number;
  readonly fence: WorkflowFence;
  readonly lifecycle?: WorkflowRunLifecycle;
  readonly context?: WorkflowJsonObject;
  readonly state?: WorkflowJsonObject;
  /** Appended in the same transaction as the update. */
  readonly event?: WorkflowEventInput;
}

export interface ListRunsInput {
  readonly authorityId: string;
  /** Every workspace of the authority when omitted. */
  readonly workspaceId?: string;
  readonly lifecycle?: WorkflowRunLifecycle;
  readonly includeTombstoned?: boolean;
  /** Only the newest generation of each workspace and run key, ranked by `created_at` then generation. */
  readonly latestPerKey?: boolean;
  /** With latestPerKey, select current runs owned or launched by this session. */
  readonly sessionId?: string;
}

export interface LatestRunInput extends WorkflowStoreScope {
  readonly runKey: string;
}

/** A launcher's request recorded before validation, so a retry of the same attempt finds it. */
export interface ReserveAdmissionInput {
  readonly authorityId: string;
  readonly launcherSessionId: string;
  readonly attemptId: string;
  readonly requestHash: string;
  readonly intent: WorkflowJsonObject;
}

export interface WorkflowAdmissionIntentRecord {
  readonly requestHash: string;
  readonly intent: WorkflowJsonObject;
  readonly rejection?: readonly string[];
}

export interface AcquireClaimInput {
  readonly resourceKey: string;
  readonly purpose: string;
  readonly fence: WorkflowFence;
  readonly ttlMs: number;
  readonly runId?: string;
  readonly expectedRevision?: number;
  /** Caller facts kept with the claim, such as who asked for it. */
  readonly detail?: WorkflowJsonObject;
}

export interface WorkflowClaim {
  readonly authorityId: string;
  readonly resourceKey: string;
  readonly purpose: string;
  readonly acquisitionId: string;
  readonly owner: string;
  readonly fence: number;
  readonly state: 'claimed' | 'adopted';
  readonly expiresAt: number;
  readonly runId?: string;
  readonly expectedRevision?: number;
  readonly detail?: WorkflowJsonObject;
}

export interface WorkflowClaimRef {
  readonly authorityId: string;
  readonly resourceKey: string;
  readonly acquisitionId: string;
}

export type WorkflowAttemptState = 'running' | 'parked' | 'uncertain' | 'settled';

/** The engine's identity for one execution of one step slot. Child invocations get their own attempts. */
export interface WorkflowAttemptIdentity {
  readonly runId: string;
  readonly job: string;
  readonly matrixIndex?: number;
  readonly step: string;
  readonly retry: number;
  readonly childInvocationId?: string;
}

export type WorkflowOutcome =
  | { readonly kind: 'complete'; readonly summary?: string }
  | { readonly kind: 'fail'; readonly reason: string }
  | { readonly kind: 'fix'; readonly restartFrom: string; readonly reason: string };

export interface WorkflowAttempt extends WorkflowAttemptIdentity {
  readonly attemptId: string;
  readonly state: WorkflowAttemptState;
  readonly sessionId?: string;
  readonly outcome?: WorkflowOutcome;
  readonly allowedRestartTargets: readonly string[];
  readonly executionRef?: WorkflowJsonObject;
  readonly wait?: WorkflowJsonObject;
  readonly resumeEpoch: number;
  readonly result?: WorkflowJsonObject;
  /** Reminders sent because the step tried to stop without what it owes. */
  readonly nudges: number;
}

export interface AdmitAttemptInput extends WorkflowAttemptIdentity {
  readonly fence: WorkflowFence;
  readonly allowedRestartTargets?: readonly string[];
}

/**
 * `admitted` runs the effect. `replay` returns a settled result without re-running it. `uncertain`
 * means an earlier execution may have had effects: the caller must resolve it, never retry blindly.
 * `parked` waits for `admitResume`.
 */
export type AdmitAttemptResult = {
  readonly status: 'admitted' | 'replay' | 'uncertain' | 'parked';
  readonly attempt: WorkflowAttempt;
};

export type RecordOutcomeResult =
  | { readonly status: 'recorded' | 'unchanged'; readonly attempt: WorkflowAttempt }
  | { readonly status: 'conflict'; readonly attempt: WorkflowAttempt }
  | { readonly status: 'refused'; readonly reason: 'not-running' | 'restart-target' | 'foreign-session' };

export interface WorkflowEventInput {
  readonly kind: string;
  readonly payload?: WorkflowJsonObject;
  /** Makes the append idempotent per run. */
  readonly operationKey?: string;
  readonly actor?: string;
}

export interface WorkflowEvent {
  readonly runId: string;
  readonly sequence: number;
  readonly kind: string;
  readonly payload: WorkflowJsonObject;
  readonly operationKey?: string;
  readonly actor?: string;
  readonly createdAt: number;
}

/** One child invocation of a managed lead. The engine owns its shape beyond these keys. */
export interface WorkflowInvocationRecord extends WorkflowJsonObject {
  readonly invocationId: string;
  readonly job: string;
  readonly state: string;
}

/** A managed lead's durable state, shared by every generation of its run's lineage. */
export interface WorkflowLeadRecord {
  /** The generation that last wrote it. */
  readonly runId: string;
  readonly lead: string;
  readonly revision: number;
  /** Criteria, budgets, notifications and sessions; invocations are their own rows. */
  readonly state: WorkflowJsonObject;
  readonly invocations: readonly WorkflowInvocationRecord[];
  /** The attempt whose acceptance committed; a later fail of it is refused. */
  readonly acceptedAttemptId?: string;
}

export interface WriteLeadInput {
  readonly runId: string;
  readonly lead: string;
  /** Compare-and-set on the lead's revision; 0 when no row exists yet. */
  readonly expectedRevision: number;
  readonly state: WorkflowJsonObject;
  /** Upserted by `invocationId`; invocations not listed keep their rows. */
  readonly invocations: readonly WorkflowInvocationRecord[];
  /** Commits acceptance for this attempt, refused once it recorded a fail. */
  readonly acceptAttemptId?: string;
}

/** Who wrote an artifact version: a step of a job, a child invocation, or nobody for a change outside steps. */
export interface WorkflowArtifactWriter extends WorkflowJsonObject {
  readonly job?: string;
  readonly step?: string;
  readonly jobId?: string;
  readonly invocationId?: string;
}

/** One immutable, sealed state of a run-directory entry, shared by every generation of its lineage. */
export interface WorkflowArtifactVersion {
  readonly versionId: string;
  /** The generation that sealed it. */
  readonly runId: string;
  readonly path: string;
  /** Increases by one per version of the path; the head is the highest. */
  readonly seq: number;
  /** SHA-256 of the bytes, `missing` for a removed entry, or a listing hash for a directory. */
  readonly sha: string;
  readonly size: number;
  readonly mtimeMs?: number;
  /** Where the sealed bytes live, relative to the run directory; absent for removals and directories. */
  readonly objectKey?: string;
  readonly writer: WorkflowArtifactWriter;
  readonly createdAt: number;
  /** The retention sweep removed its bytes; the row stays as a tombstone. */
  readonly swept: boolean;
}

export interface CommitArtifactVersionInput {
  readonly runId: string;
  readonly path: string;
  /** Compare-and-set on the head's sequence; 0 when the path has no version yet. */
  readonly expectedSeq: number;
  readonly sha: string;
  readonly size: number;
  readonly mtimeMs?: number;
  readonly objectKey?: string;
  readonly writer: WorkflowArtifactWriter;
}

/** What keeps a version's bytes through the retention sweep. */
export interface WorkflowArtifactReference {
  readonly versionId: string;
  readonly kind: 'verdict' | 'acceptance' | 'assignment';
  /** The criterion, lead or assignment that holds it. */
  readonly owner: string;
}

/** A child's immutable inputs and output grants, captured when it was spawned. */
export interface WorkflowAssignmentRecord {
  readonly assignmentId: string;
  readonly invocationId: string;
  readonly job: string;
  readonly descriptor: WorkflowJsonObject;
  readonly createdAt: number;
}

export interface WriteAssignmentInput {
  readonly runId: string;
  readonly assignmentId: string;
  readonly invocationId: string;
  readonly job: string;
  /** Compared by content: reusing an assignment ID with a different descriptor is refused. */
  readonly descriptor: WorkflowJsonObject;
}
export type WorkflowDynamicStatus = 'running' | 'interrupted' | 'stopped' | 'completed' | 'failed';

/** One dynamic workflow record. Its source is immutable: written once at creation, never updated. */
export interface WorkflowDynamicRun {
  readonly recordId: string;
  readonly authorityId: string;
  readonly ownerSessionId: string;
  readonly source: string;
  readonly sourceHash: string;
  readonly status: WorkflowDynamicStatus;
  /** Root identities and the last published graph. */
  readonly state: WorkflowJsonObject;
  readonly revision: number;
}

export interface CreateDynamicRunInput {
  readonly recordId: string;
  readonly authorityId: string;
  readonly ownerSessionId: string;
  readonly source: string;
  readonly sourceHash: string;
  readonly state: WorkflowJsonObject;
  readonly revision: number;
}

export interface UpdateDynamicRunInput {
  readonly recordId: string;
  readonly status: WorkflowDynamicStatus;
  readonly state: WorkflowJsonObject;
  /** A write below the stored revision is ignored, so the record never moves backwards. */
  readonly revision: number;
}

/** `output` journals a step callback's result; `agent` keeps a team.run the step started. */
export type WorkflowDynamicCallKind = 'output' | 'agent';

export interface WorkflowDynamicStepKey {
  readonly recordId: string;
  readonly ordinal: number;
  /** The step's graph path, JSON encoded. */
  readonly path: string;
  readonly kind: WorkflowDynamicCallKind;
  readonly callIndex: number;
}

/**
 * `started` is recorded before a callback runs and `completed` after it settles, so a row still
 * `started` after an interruption is an effect whose outcome is unknown.
 */
export interface WorkflowDynamicStep extends WorkflowDynamicStepKey {
  readonly state: 'started' | 'completed';
  readonly promptHash?: string;
  readonly result?: unknown;
}

export interface WorkflowStoreOptions {
  readonly namespace: ScopedPoDbNamespace;
  readonly now?: () => number;
  readonly id?: () => string;
}

/** Durable workflow run, admission, ownership, claim, attempt and event state in the shared Po database. */
export interface WorkflowStorePort {
  admitRun(input: AdmitRunInput): Promise<AdmitRunResult>;
  readRun(runId: string): Promise<WorkflowRun | undefined>;
  readRunsById(authorityId: string, ids: readonly string[]): Promise<WorkflowRun[]>;
  /** Just the run's revision, for change polling that must not parse its JSON columns. */
  readRunRevision(runId: string): Promise<number | undefined>;
  listRuns(input: ListRunsInput): Promise<WorkflowRun[]>;
  /** The newest visible generation of a run key, if any. */
  latestRun(input: LatestRunInput): Promise<WorkflowRun | undefined>;
  /** Every generation of one lineage, tombstoned ones included, oldest first. */
  listLineage(lineageId: string): Promise<WorkflowRun[]>;
  /** Run IDs of a run's lineage up to and including its generation, oldest first; empty for an unknown run. */
  listLineageRunIds(runId: string): Promise<string[]>;
  listWorkspaces(authorityId: string): Promise<string[]>;
  /** Every authority with a visible run. Readers discover run homes here, never by scanning folders. */
  listAuthorities(): Promise<string[]>;
  /** Compare-and-set on `revision`, checked against the current activation fence. */
  updateRun(input: UpdateRunInput): Promise<WorkflowRun>;
  /** Hides a run from history. Admissions, attempts, settlements and events stay. */
  tombstoneRun(runId: string): Promise<void>;

  /** `fresh: false` returns the earlier intent; a changed request hash for the same attempt throws. */
  reserveAdmission(
    input: ReserveAdmissionInput,
  ): Promise<{ readonly fresh: boolean; readonly intent: WorkflowJsonObject }>;
  readAdmission(
    authorityId: string,
    launcherSessionId: string,
    attemptId: string,
  ): Promise<WorkflowAdmissionIntentRecord | undefined>;
  rejectAdmission(
    authorityId: string,
    launcherSessionId: string,
    attemptId: string,
    errors: readonly string[],
  ): Promise<void>;

  /** Starts a new activation and fences every earlier one for this owner. */
  activateOwner(authorityId: string, owner: string): Promise<WorkflowFence>;
  /** This process's one activation for the owner on this database, started on first use. */
  currentActivation(authorityId: string, owner: string): Promise<WorkflowFence>;

  acquireClaim(input: AcquireClaimInput): Promise<WorkflowClaim | undefined>;
  /** Moves an unadopted claim to `fence`'s activation; the acquisition ID is the capability. */
  adoptClaim(ref: WorkflowClaimRef, fence: WorkflowFence): Promise<WorkflowClaim>;
  readClaim(authorityId: string, resourceKey: string): Promise<WorkflowClaim | undefined>;
  /** Releases only the acquisition named; a newer holder is untouched. */
  releaseClaim(ref: WorkflowClaimRef): Promise<boolean>;

  admitAttempt(input: AdmitAttemptInput): Promise<AdmitAttemptResult>;
  bindAttemptSession(attemptId: string, sessionId: string, fence: WorkflowFence): Promise<WorkflowAttempt>;
  readAttempt(attemptId: string): Promise<WorkflowAttempt | undefined>;
  /** With `sessionId`, only the session bound to the attempt may record. */
  recordOutcome(attemptId: string, outcome: WorkflowOutcome, sessionId?: string): Promise<RecordOutcomeResult>;
  /** Counts one reminder of a running attempt while fewer than `cap` were sent; false at the cap. */
  recordNudge(attemptId: string, cap: number): Promise<boolean>;
  settleAttempt(attemptId: string, result: WorkflowJsonObject, fence: WorkflowFence): Promise<WorkflowAttempt>;
  parkAttempt(attemptId: string, wait: WorkflowJsonObject, fence: WorkflowFence): Promise<WorkflowAttempt>;
  /** Claims one resume for `epoch`. A duplicate or late wake gets `undefined`. */
  admitResume(attemptId: string, epoch: number, fence: WorkflowFence): Promise<WorkflowAttempt | undefined>;

  appendEvent(runId: string, event: WorkflowEventInput): Promise<WorkflowEvent>;
  eventsAfter(runId: string, after: number, limit?: number): Promise<WorkflowEvent[]>;

  /** The lead's state in the run's lineage, so a recovered generation continues it. */
  readLead(runId: string, lead: string): Promise<WorkflowLeadRecord | undefined>;
  listLeads(runId: string): Promise<WorkflowLeadRecord[]>;
  /**
   * Compare-and-set on the lead's revision. A fail recorded for the lead's attempt bumps the
   * revision, so a write from before it, an acceptance or a continuation, is refused.
   */
  writeLead(input: WriteLeadInput): Promise<WorkflowLeadRecord>;

  /** The newest version of each run-directory entry in the run's lineage. */
  listArtifactHeads(runId: string): Promise<WorkflowArtifactVersion[]>;
  /** Every version in the run's lineage, oldest first, optionally of one path. */
  listArtifactVersions(runId: string, path?: string): Promise<WorkflowArtifactVersion[]>;
  readArtifactVersion(versionId: string): Promise<WorkflowArtifactVersion | undefined>;
  /** Records a sealed version and moves the head, compare-and-set on the head's sequence. */
  commitArtifactVersion(input: CommitArtifactVersionInput): Promise<WorkflowArtifactVersion>;
  /** Pins versions against the retention sweep. Pinning twice is a no-op. */
  pinArtifactVersions(references: readonly WorkflowArtifactReference[]): Promise<void>;
  /** Versions of the lineage whose bytes no head or reference keeps, not yet swept. */
  unreferencedArtifactVersions(runId: string): Promise<WorkflowArtifactVersion[]>;
  /** Tombstones versions whose bytes were removed. */
  markArtifactVersionsSwept(versionIds: readonly string[]): Promise<void>;
  /** Returns the stored assignment; the same ID with a different descriptor is refused. */
  writeAssignment(input: WriteAssignmentInput): Promise<WorkflowAssignmentRecord>;
  readAssignment(runId: string, assignmentId: string): Promise<WorkflowAssignmentRecord | undefined>;

  createDynamicRun(input: CreateDynamicRunInput): Promise<WorkflowDynamicRun>;
  readDynamicRun(recordId: string): Promise<WorkflowDynamicRun | undefined>;
  /** Highest revision across the authority (or one owner session), or 0 when none exist. */
  maxDynamicRunRevision(authorityId: string, ownerSessionId?: string): Promise<number>;
  /** Without an owner, every session's records in the authority. With `statuses`, only matching rows load. */
  listDynamicRuns(
    authorityId: string,
    ownerSessionId?: string,
    statuses?: readonly WorkflowDynamicStatus[],
  ): Promise<WorkflowDynamicRun[]>;
  updateDynamicRun(input: UpdateDynamicRunInput): Promise<void>;
  /** Records the intent before the effect. An existing row is returned unchanged. */
  beginDynamicStep(input: WorkflowDynamicStepKey & { readonly promptHash?: string }): Promise<WorkflowDynamicStep>;
  /** Settles a started row with its JSON result; `completed` rows are kept as they are. */
  settleDynamicStep(input: WorkflowDynamicStepKey & { readonly result: unknown }): Promise<void>;
  /** Forgets a row whose effect is known not to need replay, such as a failed or unserializable callback. */
  discardDynamicStep(input: WorkflowDynamicStepKey): Promise<void>;
  listDynamicSteps(recordId: string): Promise<WorkflowDynamicStep[]>;
}
