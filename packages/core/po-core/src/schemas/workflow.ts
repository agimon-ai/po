import { defineServiceContract } from './serverScope';
import type {
  PoWorkflowChildrenSession,
  PoWorkflowChildrenStatus,
  PoWorkflowStepOutcomeSession,
} from './workflowChildren';
import {
  type PoWorkflowAllocation,
  type PoWorkflowAssignments,
  type PoWorkflowDefinitionRef,
  type PoWorkflowExpectedIdentity,
  type PoWorkflowIdentityDiscovery,
  type PoWorkflowIdentityRequirements,
  type PoWorkflowRunRef,
} from './workflowIdentitySchemas';

export const PO_WORKFLOW_LAUNCH_SERVICE = 'po/workflow-launch';
export const PO_WORKFLOW_DEFINITION_SOURCES_SERVICE = 'po/workflow-definition-sources';
export const PO_WORKFLOW_RUNS_SERVICE = 'po/workflow-runs';
export const PO_WORKFLOW_OUTCOME_SERVICE = 'po/workflow-outcome';
export const PO_WORKFLOW_CONTEXT_SERVICE = 'po/workflow-context';
export const PO_WORKFLOW_ADMISSIONS_SERVICE = 'po/workflow-admissions';
export const PO_WORKFLOW_IDENTITY_SERVICE = 'po/workflow-identity';

export {
  PoWorkflowAllocatedProfileSchema,
  PoWorkflowAllocationSchema,
  PoWorkflowAssignmentsSchema,
  PoWorkflowDefinitionRefSchema,
  PoWorkflowExpectedIdentitySchema,
  PoWorkflowExpectedProviderSchema,
  PoWorkflowIdentityCandidateSchema,
  PoWorkflowIdentityDiscoverySchema,
  PoWorkflowIdentityRequirementsSchema,
  PoWorkflowProductScopeSchema,
  PoWorkflowRoleGroupSchema,
  PoWorkflowRunRefSchema,
  type PoWorkflowAllocatedProfile,
  type PoWorkflowAllocation,
  type PoWorkflowAssignments,
  type PoWorkflowDefinitionRef,
  type PoWorkflowExpectedIdentity,
  type PoWorkflowExpectedProvider,
  type PoWorkflowIdentityCandidate,
  type PoWorkflowIdentityDiscovery,
  type PoWorkflowIdentityRequirements,
  type PoWorkflowProductScope,
  type PoWorkflowRoleGroup,
  type PoWorkflowRunRef,
} from './workflowIdentitySchemas';

/** Read-only effective-graph requirements and provider discovery. identity is absent only for role-less graphs. */
export interface PoWorkflowRequirementsReport {
  readonly requirements: PoWorkflowIdentityRequirements;
  readonly identity?: PoWorkflowIdentityDiscovery;
}

export interface PoWorkflowAllocationRequest {
  readonly requirements: PoWorkflowIdentityRequirements;
  readonly assignments: Readonly<PoWorkflowAssignments>;
}

export interface PoWorkflowLaunchOverrides {
  readonly runner?: string;
  readonly command?: string;
  readonly choice?: string;
  readonly job?: string;
  readonly inputs?: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly prompt?: string;
  readonly name?: string;
  /** Name for a newly created workflow session, not the run or an existing owner session. */
  readonly sessionName?: string;
  /** Exact per-launch role assignments. Teams, defaults and local profile names cannot fill missing assignments. */
  readonly assignments?: Readonly<PoWorkflowAssignments>;
  /** Legacy team override only. Never a substitute for explicit allocation. */
  readonly team?: string;
}

/** Session-owned. Rejection means no observable registration was accepted. */
export interface PoWorkflowLaunchService {
  launch(definition: PoWorkflowDefinitionRef, overrides?: PoWorkflowLaunchOverrides): Promise<PoWorkflowRunRef>;
}

export const PO_WORKFLOW_LAUNCH_CONTRACT = defineServiceContract<PoWorkflowLaunchService>()(
  PO_WORKFLOW_LAUNCH_SERVICE,
  {
    scope: 'session',
    description: 'Launch a workflow definition from a session.',
  },
);

/** Non-secret host association. Environment variables never establish this binding. */
export interface PoWorkflowPolicyAssociation {
  readonly coordinator: string;
  readonly key: string;
}

/** Independent of runId and executionGeneration, including continue-next resumes. */
export interface PoWorkflowOperationEpoch {
  readonly admissionId: string;
  readonly operationId: string;
}

export interface PoWorkflowPolicyBinding {
  readonly association: PoWorkflowPolicyAssociation;
  readonly epoch: PoWorkflowOperationEpoch;
}

export interface PoWorkflowExecutionPolicyRequest {
  readonly binding: PoWorkflowPolicyBinding;
  readonly reason: 'launch' | 'recover' | 'startup' | 'resume';
  readonly ownerSessionId: string;
  readonly launcherSessionId: string;
  /** The engine supplies the actual persisted run after createRun, including startup and recovery. */
  readonly run?: PoWorkflowRunRef;
  readonly previousRun?: PoWorkflowRunRef;
  /** Ephemeral host lifetime, never persisted. */
  readonly signal: AbortSignal;
}

export interface PoWorkflowExecutionPolicyResult {
  /** Trusted non-secret context only. PO_* and WORKFLOW_* engine identity keys are forbidden. */
  readonly environment?: Readonly<Record<string, string>>;
}

/**
 * How a bound generation ended. `abandoned` is a person giving up a failed run: it is never recovered.
 * A coordinator releases what it holds for success, skipped and abandoned, and keeps it for failed and
 * interrupted so a recovery of the run reuses it.
 */
export type PoWorkflowSettlementOutcome = PoWorkflowOutcome | 'abandoned';

export interface PoWorkflowSettlementRequest {
  readonly binding: PoWorkflowPolicyBinding;
  readonly run: PoWorkflowRunRef;
  readonly outcome: PoWorkflowSettlementOutcome;
  readonly failedJob?: string;
  readonly ownerSessionId: string;
  readonly launcherSessionId: string;
  /** Ephemeral host lifetime, never persisted. */
  readonly signal: AbortSignal;
}

export interface PoWorkflowPolicyOptions {
  readonly environmentKeys: readonly string[];
  /**
   * Called once a bound generation is terminal, and again with `abandoned` if a person abandons it.
   * Delivery is durable: the engine retries until this resolves, including after a restart or a
   * remount, so it must be idempotent. Throwing leaves the settlement pending.
   */
  readonly settle?: (request: PoWorkflowSettlementRequest) => Promise<void>;
}

export interface PoWorkflowAdmissionOverrides extends PoWorkflowLaunchOverrides {
  readonly policy?: PoWorkflowPolicyAssociation;
  /** Frozen preparation evidence. The destination revalidates it exactly, never treats it as authorization. */
  readonly allocation?: PoWorkflowAllocation;
  /**
   * Run the workflow as this same-workspace session instead of the caller, for example a session in an
   * isolated checkout. Trusted in-process launchers only: never accepted from tools, code mode or HTTP.
   */
  readonly targetSessionId?: string;
}

export interface PoWorkflowRecoveryOptions {
  readonly runner?: string;
}

export type PoWorkflowAdmissionRequest =
  | {
      readonly kind: 'launch';
      readonly definition: PoWorkflowDefinitionRef;
      readonly overrides?: PoWorkflowAdmissionOverrides;
    }
  | { readonly kind: 'recover'; readonly previousRun: PoWorkflowRunRef; readonly options?: PoWorkflowRecoveryOptions };

export interface PoWorkflowValidationReport {
  readonly errors: readonly { readonly code: string; readonly message: string; readonly location?: string }[];
  readonly warnings: readonly { readonly code: string; readonly message: string; readonly location?: string }[];
  readonly deferred: readonly { readonly location: string; readonly reference: string; readonly reason: string }[];
  /** Declared by the definition and reported only: the engine never provisions a checkout itself. */
  readonly isolation?: 'checkout';
  /** Trimmed nonblank declared workflow name, reported for launchers. */
  readonly name?: string;
  /** Trusted preparation evidence only. Ordinary namespace reports omit provider bindings. */
  readonly allocation?: PoWorkflowAllocation;
}

export type PoWorkflowAdmission =
  | {
      readonly attemptId: string;
      readonly admissionId: string;
      readonly state: 'pending';
      readonly binding?: PoWorkflowPolicyBinding;
    }
  | {
      readonly attemptId: string;
      readonly admissionId: string;
      readonly state: 'rejected';
      readonly errors: readonly string[];
    }
  | {
      readonly attemptId: string;
      readonly admissionId: string;
      readonly state: 'registered';
      readonly run: PoWorkflowRunRef;
      readonly binding?: PoWorkflowPolicyBinding;
    };

/** Trusted, session-bound opt-in capability, never exposed as a tool or code-mode namespace. */
export interface PoWorkflowAdmissionsService {
  /** Discovery precedes assignment and creates no admission journal, claims or workflow effects. */
  requirements?(
    definition: PoWorkflowDefinitionRef,
    options?: Pick<PoWorkflowLaunchOverrides, 'job'>,
  ): Promise<PoWorkflowRequirementsReport>;
  validate(request: PoWorkflowAdmissionRequest): Promise<PoWorkflowValidationReport>;
  launch(
    attemptId: string,
    definition: PoWorkflowDefinitionRef,
    overrides?: PoWorkflowAdmissionOverrides,
  ): Promise<PoWorkflowAdmission>;
  recover(
    attemptId: string,
    previousRun: PoWorkflowRunRef,
    options?: PoWorkflowRecoveryOptions,
  ): Promise<PoWorkflowAdmission>;
  /** Undefined is unknown or unauthorized, never proof that an executor did not start. */
  read(attemptId: string): Promise<PoWorkflowAdmission | undefined>;
  /** Session-owned registration. Duplicate (source session, coordinator) is rejected.
   * Disposal is generation-fenced. Remounting only reattaches; other sessions never supply this callback.
   * The engine persists the source launcher identity and never falls back to another session's policy.
   */
  registerPolicy(
    coordinator: string,
    beforeExecution: (request: PoWorkflowExecutionPolicyRequest) => Promise<PoWorkflowExecutionPolicyResult | void>,
    options: PoWorkflowPolicyOptions,
  ): { dispose(): void };
}

export const PO_WORKFLOW_ADMISSIONS_CONTRACT = defineServiceContract<PoWorkflowAdmissionsService>()(
  PO_WORKFLOW_ADMISSIONS_SERVICE,
  {
    scope: 'session',
    description: 'Admit or refuse workflow runs before they start in a session.',
  },
);
export interface PoWorkflowDefinitionSource {
  readonly source: string;
  /** An admitted, materialized absolute directory. Registration does not fetch it. */
  readonly directory: string;
}

export interface PoWorkflowDefinitionSourceHandle {
  readonly source: string;
  readonly generation: string;
  dispose(): void;
}

/** Workspace-owned registry. Disposal withdraws only the handle's registration. */
export interface PoWorkflowDefinitionSourcesService {
  register(contribution: PoWorkflowDefinitionSource): PoWorkflowDefinitionSourceHandle;
  list(): readonly PoWorkflowDefinitionSource[];
  subscribe(listener: (sources: readonly PoWorkflowDefinitionSource[]) => void): () => void;
}

export const PO_WORKFLOW_DEFINITION_SOURCES_CONTRACT = defineServiceContract<PoWorkflowDefinitionSourcesService>()(
  PO_WORKFLOW_DEFINITION_SOURCES_SERVICE,
  {
    scope: 'workspace',
    description: 'Contribute and list the sources workflow definitions are loaded from.',
  },
);

export type PoWorkflowStage = 'running' | 'completed' | 'error';
export type PoWorkflowOutcome = 'success' | 'skipped' | 'failed' | 'interrupted';
export type PoWorkflowProgressState =
  | 'pending'
  | 'running'
  | 'completed'
  | 'skipped'
  | 'failed'
  | 'pause_requested'
  | 'paused'
  | 'resumed';

export interface PoWorkflowStepState {
  readonly name: string;
  readonly status: PoWorkflowProgressState;
  readonly ref?: { readonly kind: string; readonly id: string; readonly label?: string };
  readonly reason?: string;
}

export interface PoWorkflowJobState {
  readonly name: string;
  readonly phase: 'pre' | 'job' | 'post';
  readonly status: PoWorkflowProgressState;
  readonly steps: readonly PoWorkflowStepState[];
}

export interface PoWorkflowRunState {
  readonly run: PoWorkflowRunRef;
  readonly stage: PoWorkflowStage;
  readonly outcome?: PoWorkflowOutcome;
  /** From the same persisted snapshot as stage/outcome, never a newer cached operation. */
  readonly binding?: PoWorkflowPolicyBinding;
  readonly jobs: readonly PoWorkflowJobState[];
  readonly children?: readonly PoWorkflowChildrenStatus[];
}

/** The parsed definition actually used, not a re-read of mutable YAML on disk. */
export interface PoWorkflowConfig {
  /** Trusted workflow requirement. Never grants either tool. */
  readonly requireCodeMode?: boolean;
  readonly definition: PoWorkflowDefinitionRef;
  readonly revision: string;
  /** Engine-owned YAML vocabulary. Core does not import or implement the parser. */
  readonly workflow: Readonly<Record<string, unknown>>;
}

/** Owner-authoritative views, or an authorized projection for a launcher. */
export interface PoWorkflowRunsService {
  readConfig(runId: string): Promise<PoWorkflowConfig | undefined>;
  readState(runId: string): Promise<PoWorkflowRunState | undefined>;
  /** Replays the latest state, including terminal state, before subsequent updates. */
  subscribe(runId: string, listener: (state: PoWorkflowRunState) => void): () => void;
}

export const PO_WORKFLOW_RUNS_CONTRACT = defineServiceContract<PoWorkflowRunsService>()(PO_WORKFLOW_RUNS_SERVICE, {
  scope: 'session',
  description: 'List, observe, and control the workflow runs a session can see.',
});

/** Final result of a receipt's run through approval waits and automatic recovery. */
export type PoWorkflowReceiptOutcome = 'succeeded' | 'failed' | 'cancelled' | 'interrupted';

/**
 * Outcome-only evidence bound to one launch receipt. `pending` covers running, parked on approval, awaiting
 * automatic recovery, and anything it cannot prove, so a caller never reports a false failure. It follows only
 * authoritative recovery links from the exact run and answers only the launching or owning session.
 */
export interface PoWorkflowOutcomeService {
  read(receipt: PoWorkflowRunRef): Promise<{ readonly outcome: PoWorkflowReceiptOutcome } | { readonly pending: true }>;
}

export const PO_WORKFLOW_OUTCOME_CONTRACT = defineServiceContract<PoWorkflowOutcomeService>()(
  PO_WORKFLOW_OUTCOME_SERVICE,
  {
    scope: 'host',
    description: 'Report and read the outcomes of finished workflow runs across the host.',
  },
);

export type {
  PoWorkflowChildAssignment,
  PoWorkflowChildInvocation,
  PoWorkflowChildrenSession,
  PoWorkflowChildrenStatus,
  PoWorkflowCriterionState,
  PoWorkflowStepContextView,
  PoWorkflowStepOutcome,
  PoWorkflowStepOutcomeSession,
} from './workflowChildren';

/** Bound only in the trusted step-session bootstrap, before packages mount. */
export interface PoWorkflowContextService {
  readonly run: PoWorkflowRunRef;
  readonly job: string;
  readonly step: string;
  readonly matrixIndex?: number;
  readonly attempt: number;
  readonly config: PoWorkflowConfig;
  readonly jobEnvironment: Readonly<Record<string, string>>;
  readonly stepEnvironment: Readonly<Record<string, string>>;
  readonly traceparent?: string;
  /** Absolute path of the workflow's instructions file, read in place of the discovered AGENTS.md files. */
  readonly instructions?: string;
  readonly state: PoWorkflowRunsService;
  readonly children?: PoWorkflowChildrenSession;
  /** Present for an ordinary step attempt the engine tracks; managed leads and children report through `children`. */
  readonly outcome?: PoWorkflowStepOutcomeSession;
  /** Trusted startup evidence, not a remote session-create field. */
  readonly identity?: PoWorkflowExpectedIdentity;
  /** Frozen run evidence for trusted child admission. Never read from environment or public config views. */
  readonly allocation?: PoWorkflowAllocation;
}

export const PO_WORKFLOW_CONTEXT_CONTRACT = defineServiceContract<PoWorkflowContextService>()(
  PO_WORKFLOW_CONTEXT_SERVICE,
  {
    scope: 'session',
    description: 'Read the workflow step a session is running and report its result.',
  },
);

export interface PoWorkflowIdentityRequest {
  readonly team: string;
  /** Every role the job declares; all of them must belong to one member. */
  readonly roles: readonly string[];
}

/** One member a job was admitted as. Kept in run state, so it carries names and digests, never secrets. */
export interface PoWorkflowIdentityBinding {
  readonly team: string;
  readonly teamRevision: string;
  readonly product?: string;
  readonly roles: readonly string[];
  /** Stable across machines; the local profile name may differ between them. */
  readonly ref: string;
  readonly profile: string;
  readonly contentDigest: string;
  readonly policyDigest: string;
}

/**
 * Workspace-bound identity capability. New role-bound launches require the allocation methods;
 * an older provider missing them must fail closed rather than falling back to legacy teams.
 * Fresh admission narrows existing authorization and never grants credentials or changes the caller's profile.
 */
export interface PoWorkflowIdentityService {
  /** Ordinary read-only discovery, available without Help or a selected profile. */
  discover?(requirements: PoWorkflowIdentityRequirements): Promise<PoWorkflowIdentityDiscovery>;
  /** Refreshes eligibility and admits exactly the requested references in the provider's trusted product scope. */
  allocate?(request: PoWorkflowAllocationRequest): Promise<PoWorkflowAllocation>;
  /** Revalidates exact persisted evidence; any change blocks instead of substituting profiles or digests. */
  revalidateAllocation?(allocation: PoWorkflowAllocation): Promise<PoWorkflowAllocation>;
  /** Legacy team-based admission, not used by allocation-aware launches. */
  resolve(request: PoWorkflowIdentityRequest): Promise<PoWorkflowIdentityBinding>;
  /** Rechecks a saved binding against the current team and authorization, returning it as it stands now. */
  revalidate(binding: PoWorkflowIdentityBinding): Promise<PoWorkflowIdentityBinding>;
}

// No provider binds po/workflow-identity yet; session scope inferred from the other workflow step services.
export const PO_WORKFLOW_IDENTITY_CONTRACT = defineServiceContract<PoWorkflowIdentityService>()(
  PO_WORKFLOW_IDENTITY_SERVICE,
  {
    scope: 'session',
    description: 'Read the workflow identity a session acts under.',
  },
);
