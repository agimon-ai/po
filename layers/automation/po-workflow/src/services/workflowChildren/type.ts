import type { ApprovalRoot } from '@agimon-ai/po-approval';
import type {
  PoWorkflowChildAssignment,
  PoWorkflowChildInvocation,
  PoWorkflowChildrenSession,
  PoWorkflowChildrenStatus,
  PoWorkflowContextService,
} from '@agimon-ai/po-core/workflow';

import type { Job } from '../../schemas/workflowEngine';
import type { WorkflowInvocation } from '../workflowInvocation';
import type { WorkflowLiveLeadsRegistryShape } from '../workflowLayers';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';

export interface WorkflowChildLaunch {
  readonly invocationId: string;
  readonly job: string;
  readonly definition: Job;
  readonly prompt: string;
  readonly inputs: Readonly<Record<string, string | number | boolean>>;
  /** The immutable assignment recorded for this invocation. */
  readonly assignmentId: string;
  /** The sealed artifact version, and its hash, of each path this child reviews. */
  readonly inputManifest: PoWorkflowChildAssignment['inputManifest'];
  /** Criteria this child may report, with their status when it was spawned. */
  readonly criteria: readonly { key: string; description: string; status: 'unchecked' | 'checked' | 'not-met' }[];
  readonly context: PoWorkflowContextService;
  readonly capability: PoWorkflowChildrenSession;
  readonly signal: AbortSignal;
  /** This job's previous session per step name, which the step reopens instead of starting over. */
  readonly resume?: Readonly<Record<string, string>>;
  sessionStarted(sessionId: string, step: string): Promise<void>;
  /** Keep verifier sessions until their job has settled. False means the caller must release now. */
  deferRelease(release: () => Promise<void>): boolean;
}

export interface WorkflowChildResult {
  readonly success: boolean;
  readonly error?: string;
  readonly usage?: PoWorkflowChildInvocation['usage'];
}

export interface WorkflowLead {
  readonly capability: PoWorkflowChildrenSession;
  table(): Promise<string>;
  /** `fail` carries the reason: the lead's own recorded fail, or the exhausted budget with its criteria table. */
  guard(review?: {
    sessionId: string;
    approvals?: Partial<Pick<ApprovalRoot, 'submit' | 'grantDecisionStatus' | 'commitHookGrants'>>;
  }): Promise<{ action: 'wait' | 'allow' | 'notify' | 'continue' | 'fail'; message: string }>;
  status(): Promise<PoWorkflowChildrenStatus>;
  /** `persist: false` fences a generation without writing its memory over the stored lead. */
  stop(options?: { persist?: boolean }): Promise<void>;
  /** Revoke session admission after a normal release without changing accepted evidence. */
  close(): void;
}

export interface WorkflowChildren {
  /** `attemptId` is the lead step's store attempt: its recorded fail ends the lead and refuses acceptance. */
  openLead(context: PoWorkflowContextService, options?: { attemptId?: string }): Promise<WorkflowLead | undefined>;
  consumer(context: PoWorkflowContextService): PoWorkflowChildrenSession;
  /** Revalidate accepted criteria at job completion and before any dependent job starts. */
  assertJobs(context: PoWorkflowContextService, jobs: readonly string[]): Promise<void>;
  /** Drain live child invocations without aborting healthy children or replaying them. */
  drain?(): Promise<void>;
}

export interface WorkflowChildrenOptions {
  readonly runtime: WorkflowRuntimeContext;
  /** Optional scoped live-leads registry; defaults to a shared fallback for unmigrated callers. */
  readonly liveLeads?: WorkflowLiveLeadsRegistryShape;
  /** Optional invocation boundary; defaults to runtime.invocation or the unmounted adapter. */
  readonly invocation?: WorkflowInvocation;
  launch(request: WorkflowChildLaunch): Promise<WorkflowChildResult>;
  /** Ends a step session that a child left running when its owner went away. */
  endSession?(sessionId: string): Promise<void>;
}
