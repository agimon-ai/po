import type {
  PoWorkflowAdmissionsService,
  PoWorkflowExecutionPolicyRequest,
  PoWorkflowExecutionPolicyResult,
  PoWorkflowConfig,
  PoWorkflowRunRef,
  PoWorkflowRunsService,
  PoWorkflowRunState,
  PoWorkflowDefinitionSourcesService,
  PoWorkflowSettlementRequest,
} from '@agimon-ai/po-core/workflow';

import type { WorkflowAdmissionMetadata } from '../../schemas/workflowEngine';
import type { WorkflowLaunchInput } from '../workflowExecution';
import type { WorkflowSettlementDelivery } from '../workflowSettlement';

export interface WorkflowAdmissionOwner {
  /** The owner session's checkout, where a launch targeted at it resolves and validates. */
  readonly location: { readonly cwd: string; readonly repoRoot: string };
  launch(input: WorkflowLaunchInput, admission: WorkflowAdmissionMetadata): Promise<void>;
  recover(
    previousRun: PoWorkflowRunRef,
    runner: string | undefined,
    admission: WorkflowAdmissionMetadata,
  ): Promise<void>;
}

/** The host-scoped session lifecycle admission needs to reopen a dormant launcher. */
export interface LauncherSessions {
  dormant(): readonly { readonly sessionId: string }[];
  revive(sessionId: string, options: { automatic: true }): Promise<void | 'revived' | 'paused' | 'not_found'>;
}
export interface WorkflowServices extends PoWorkflowDefinitionSourcesService {
  registerPolicy(
    session: string,
    ...args: Parameters<PoWorkflowAdmissionsService['registerPolicy']>
  ): { dispose(): void };
  /** Reopens a dormant launcher and waits for its coordinator before refusing an unregistered one. */
  beforeExecution(request: PoWorkflowExecutionPolicyRequest): Promise<PoWorkflowExecutionPolicyResult | void>;
  /** Routes to the coordinator registered by the run's launcher session; `unavailable` when it is not. */
  settle(request: PoWorkflowSettlementRequest): Promise<WorkflowSettlementDelivery>;
  registerOwner(session: string, owner: WorkflowAdmissionOwner): { dispose(): void };
  owner(session: string): WorkflowAdmissionOwner | undefined;
  forSession(sessionId: string): PoWorkflowRunsService;
  update(owner: string, state: PoWorkflowRunState, launcher?: string, config?: PoWorkflowConfig): void;
  withdraw(owner: string): void;
  dispose(): void;
}
export interface WorkflowLaunchReceipt {
  readonly run: PoWorkflowRunRef;
}

export interface WorkflowPolicy {
  generation: string;
  callback: Parameters<WorkflowServices['registerPolicy']>[2];
  keys: Set<string>;
  settle?: Parameters<WorkflowServices['registerPolicy']>[3]['settle'];
}

/** Shared by workspace mounts in one host activation, never between Durable Objects. */
export interface WorkflowPolicyTable {
  policies: Map<string, WorkflowPolicy>;
  waiters: Set<{ key: string; resolve: (policy: WorkflowPolicy | undefined) => void }>;
}
