import type { DbConnection } from '@agimon-ai/po-contract/db';
import {
  commitExecutionApproval,
  type ExecutionApprovalBinding,
  type PoApprovalService,
} from '@agimon-ai/po-core/approval';
import type { HostRef } from '@agimon-ai/po-core/sharedModels';
import { createExecutionSource, placementDigest, type ExecutionSourcePolicy } from '@agimon-ai/po-network';

import { placementDatabase } from './placementDatabase';

interface Candidate {
  host: HostRef;
  workspaceId: string;
  operations: readonly string[];
  grantId: string;
  enrollmentGeneration: number;
}

/** The session supplies identity and the network supplies live grant metadata. No keys cross this boundary. */
export async function cloudExecutionSource(ports: {
  database: DbConnection;
  sessionId: string;
  workspaceId: string;
  callingHost: HostRef;
  principal: { issuer: string; subject: string };
  parentGeneration: number;
  current(): boolean;
  enabled: boolean;
  discoveryAllowed?(): Promise<boolean>;
  onProbeFailure?: ExecutionSourcePolicy['onProbeFailure'];
  approvals(): PoApprovalService | undefined;
  candidates(): Promise<readonly Candidate[]>;
  dispatch(
    host: HostRef,
    operation: 'probe' | 'admit' | 'read' | 'observe' | 'control',
    input: unknown,
    grantId: string,
    readiness?: true,
  ): Promise<{ status: number; body: unknown }>;
}) {
  const { sessionId, workspaceId, callingHost, principal, parentGeneration } = ports;
  const requestingPersonId = JSON.stringify([principal.issuer, principal.subject]);
  const authority = JSON.stringify([callingHost.networkId, callingHost.hostId, requestingPersonId]);
  async function eligible(operation: string) {
    if (!ports.current() || (!ports.enabled && (operation === 'probe' || operation === 'admit'))) return [];
    const candidates = await ports.candidates();
    return ports.current()
      ? candidates.filter(
          (c) =>
            c.host.networkId === callingHost.networkId &&
            c.host.hostId !== callingHost.hostId &&
            c.workspaceId === workspaceId &&
            c.operations.includes('execution.' + operation),
        )
      : [];
  }
  async function resolve(target: HostRef, operation: string) {
    const matches = (await eligible(operation)).filter(
      (c) => c.host.networkId === target.networkId && c.host.hostId === target.hostId,
    );
    return matches.length === 1 ? { ...matches[0]! } : undefined;
  }
  const service = await createExecutionSource(
    { sessionId, workspaceId },
    {
      database: await placementDatabase(ports.database),
      authority,
      parentGeneration,
      onProbeFailure: ports.onProbeFailure,
      authorize: async (_, input) => ports.current() && (typeof input === 'string' || input.kind !== 'child'),
      candidates: async () => (await eligible('probe')).map((c) => c.host),
      async visibleGeneration(target) {
        if (!(await ports.discoveryAllowed?.())) return;
        const candidate = await resolve(target, 'probe');
        return candidate && (await ports.discoveryAllowed?.()) ? candidate.enrollmentGeneration : undefined;
      },
      workId: async (target, operation) => (await resolve(target, operation))?.grantId,
      async approve(target, input, receipt) {
        const grant = await resolve(target, 'admit');
        const approvals = ports.approvals();
        if (!grant || !approvals || input.kind === 'child') return false;
        const binding: ExecutionApprovalBinding = {
          sessionId,
          workspaceId,
          callingHost,
          requestingPersonId,
          destinationHost: target,
          attemptId: input.attemptId,
          actionDigest: await placementDigest(
            JSON.stringify([
              authority,
              sessionId,
              parentGeneration,
              target.networkId,
              target.hostId,
              grant.grantId,
              grant.enrollmentGeneration,
            ]),
            input,
          ),
          kind: input.kind,
          revision: input.kind === 'workflow' ? input.revision : 'workspace-default',
          capabilities: [input.kind === 'workflow' ? 'workflow.launch' : 'sessions.start'],
          durationMs: 60000,
          dataExposure:
            input.kind === 'workflow'
              ? 'Workflow definition, job and execution status'
              : 'Session name, brief and execution identity',
          crossPerson: false,
        };
        const decision = await receipt(approvals, binding, () => ports.current() && ports.approvals() === approvals);
        if (!decision) return false;
        const { approvalId, deadline } = decision;
        const live = async () => {
          const next = await resolve(target, 'admit');
          return (
            next?.grantId === grant.grantId &&
            next.enrollmentGeneration === grant.enrollmentGeneration &&
            ports.approvals() === approvals &&
            Date.now() < deadline
          );
        };
        return (await live()) && (await commitExecutionApproval(approvals, binding, approvalId)) ? live : false;
      },
    },
    async ({ networkId, hostId, operation, workId, body }) => {
      if (!ports.current() || (body.readiness && !(await ports.discoveryAllowed?.()))) throw new Error('Unavailable');
      const result = await ports.dispatch({ networkId, hostId }, operation, body.input, workId, body.readiness);
      return Response.json(result.body, { status: result.status });
    },
  );
  return service.execution;
}
