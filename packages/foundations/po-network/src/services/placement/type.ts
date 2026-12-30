import type {
  ExecutionAdmission,
  ExecutionControl,
  ExecutionProbe,
  ExecutionReceipt,
  HostRef,
  RemoteExecutionService,
} from '@agimon-ai/po-core/sharedModels';

export interface PlacementIntent {
  digest: string;
  child?: { delegationId: string; parentGeneration: number };
  target: HostRef;
  workspaceId: string;
  kind: ExecutionAdmission['kind'];
  receipt: ExecutionReceipt;
}
/** Durable, scoped by caller session and direction. Never store admission bodies.
 * reserve atomically inserts once, returning the winning row. On the source,
 * enforce the aggregate session start limit in that same transaction.
 * finish compares digest and only advances pending; terminal rows are immutable. */
export interface PlacementJournal {
  get(attemptId: string): Promise<PlacementIntent | undefined>;
  reserve(
    intent: PlacementIntent,
    limit?: { starts: number; windowMs: number },
  ): Promise<{ created: boolean; intent: PlacementIntent } | 'quota'>;
  uncertain(attemptId: string): Promise<void>;
  /** Receipt only. Revalidate the full binding against the approval service. */
  approvalId(attemptId: string, digest: string): Promise<string | undefined>;
  recordApproval(attemptId: string, digest: string, approvalId: string): Promise<string>;
  reserveControl(controlId: string, digest: string): Promise<'new' | 'blocked' | 'applied'>;
  completeControl(controlId: string, digest: string): Promise<void>;
  finish(intent: PlacementIntent): Promise<ExecutionReceipt>;
}
interface BoundPorts {
  journal: PlacementJournal;
  /** Stable authenticated principal, session and delegation generation. */
  authority: string;
  /** Current operation-specific authorization, including content export policy. */
  authorize(
    operation: Exclude<keyof RemoteExecutionService, 'readiness'>,
    input: ExecutionProbe | string,
    control?: ExecutionControl,
  ): Promise<boolean>;
}
export interface PlacementPorts extends BoundPorts {
  /** Only authorized, compatible hosts, in policy preference order. */
  candidates(input: ExecutionProbe): Promise<HostRef[]>;
  destination(target: HostRef): Omit<RemoteExecutionService, 'probe'>;
}
interface AdmissionGate {
  authenticated: boolean;
  enrolled: boolean;
  member: boolean;
  workspace: boolean;
  providerConsent: boolean;
  operation: boolean;
  compatible: boolean;
  capacity: boolean;
  approved: boolean;
  child?: {
    durableParent: boolean;
    delegation: boolean;
    restrictions: boolean;
    sharing: boolean;
    cancellation: boolean;
    reconciliation: boolean;
  };
}
export interface DestinationPorts extends BoundPorts {
  host: HostRef;
  gate(input: ExecutionAdmission): Promise<AdmissionGate>;
  /** Must fence policy and capacity at commit. Use native child/workflow admission, never a generic start. */
  commit(input: ExecutionAdmission): Promise<ExecutionReceipt>;
  /** Read authoritative identity records only. Never repeat a launch on absence. */
  recover(attemptId: string): Promise<ExecutionReceipt | undefined>;
  runtime: Pick<RemoteExecutionService, 'observe' | 'control'>;
}
