import { type Static, Type } from 'typebox';

import { defineServiceContract } from './serverScope';
import { PoWorkflowDefinitionRefSchema, type PoWorkflowRunRef } from './workflowIdentitySchemas';

const strict = { additionalProperties: false };
const id = Type.String({ minLength: 1, maxLength: 256, pattern: '^[A-Za-z0-9._:@-]+$' });
const host = Type.Object({ networkId: id, hostId: id }, strict);
export type HostRef = Static<typeof host>;
export type SessionTarget = HostRef & { workspaceId: string; sessionId: string };
export const ExecutionPlacementSchema = Type.Union([
  Type.Object({ mode: Type.Literal('local') }, strict),
  Type.Object({ mode: Type.Literal('auto') }, strict),
  Type.Object({ mode: Type.Literal('host'), target: host }, strict),
]);
export type ExecutionPlacement = Static<typeof ExecutionPlacementSchema>;
const common = { workspaceId: id, placement: ExecutionPlacementSchema };
const text = Type.String({ minLength: 1, maxLength: 4000, pattern: '\\S' });
const session = {
  kind: Type.Literal('session'),
  name: Type.String({ minLength: 1, maxLength: 256, pattern: '\\S' }),
  brief: text,
};
const child = {
  kind: Type.Literal('child'),
  prompt: text,
  delegationId: id,
  parentGeneration: Type.Integer({ minimum: 0 }),
};
const workflow = {
  kind: Type.Literal('workflow'),
  definition: PoWorkflowDefinitionRefSchema,
  revision: id,
  job: Type.Optional(id),
};
export const ExecutionProbeSchema = Type.Union([
  Type.Object({ ...common, ...session }, strict),
  Type.Object({ ...common, ...child }, strict),
  Type.Object({ ...common, ...workflow }, strict),
]);
export type ExecutionProbe = Static<typeof ExecutionProbeSchema>;
export const ExecutionAdmissionSchema = Type.Union([
  Type.Object({ ...common, ...session, attemptId: id }, strict),
  Type.Object({ ...common, ...child, attemptId: id }, strict),
  Type.Object({ ...common, ...workflow, attemptId: id }, strict),
]);
export type ExecutionAdmission = Static<typeof ExecutionAdmissionSchema>;
export type ExecutionRef =
  | { kind: 'session' | 'child'; target: SessionTarget }
  | { kind: 'workflow'; target: SessionTarget; run: PoWorkflowRunRef };
export type ExecutionReceipt = { attemptId: string } & (
  | { state: 'pending' }
  | { state: 'rejected'; reason: 'invalid' | 'conflict' | 'denied' | 'incompatible' | 'quota' }
  | { state: 'registered'; ref: ExecutionRef; generation: number }
);
export interface ExecutionObservation {
  attemptId: string;
  cursor?: string;
  limit?: number;
}
export interface ExecutionPage {
  events: readonly string[];
  cursor?: string;
  snapshot?: string;
}
export type ExecutionControl = { attemptId: string; controlId: string; generation: number } & (
  | { action: 'pause' | 'resume' | 'cancel' }
  | { action: 'steer'; message: string }
);
export interface MachineReadiness {
  target: { networkId: string; hostId: string; workspaceId: string };
  generation: number;
  observedAt: number;
  expiresAt: number;
  state: 'ready' | 'busy' | 'incompatible' | 'unavailable';
  capabilities: ('shell' | 'attached-computer')[];
  reasons?: ('runtime' | 'definition' | 'package' | 'binding')[];
}

/** Bound to one admitted session. Missing reads never authorize another launch. */
export interface RemoteExecutionService {
  readiness?(input: ExecutionProbe): Promise<MachineReadiness[]>;
  probe(input: ExecutionProbe): Promise<HostRef[]>;
  admit(input: ExecutionAdmission): Promise<ExecutionReceipt>;
  read(attemptId: string): Promise<ExecutionReceipt | undefined>;
  observe(input: ExecutionObservation): Promise<ExecutionPage>;
  control(input: ExecutionControl): Promise<void>;
}
export const PO_REMOTE_EXECUTION_SERVICE = 'po/remote-execution';
export const PO_REMOTE_EXECUTION_CONTRACT = defineServiceContract<RemoteExecutionService>()(
  PO_REMOTE_EXECUTION_SERVICE,
  { scope: 'session', description: 'Place and reconcile authorized execution for this admitted session.' },
);
