import {
  checkExecutionApproval,
  requestExecutionApproval,
  type ExecutionApprovalBinding,
  type PoApprovalService,
} from '@agimon-ai/po-core/approval';
import type { PoInvocationService } from '@agimon-ai/po-core/pluginAbi';
import type {
  ExecutionAdmission,
  ExecutionProbe,
  HostRef,
  RemoteExecutionService,
} from '@agimon-ai/po-core/sharedModels';
import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';
import { Context, Effect, References } from 'effect';
import { Check } from 'typebox/value';

import { createPlacementJournal, createRemoteExecutionService, type PlacementPorts } from '.';
import { readinessRow } from '../../schemas/placementReadiness';
import type { MachineReadiness } from '../machineReadiness';

type Operation = Exclude<keyof RemoteExecutionService, 'readiness'>;
type Session = { sessionId: string; workspaceId: string };
/** Scoped to this source session, attempt and destination. Never an authorization
 * by itself: the host must still revalidate policy and consume the grant once. */
type SourceApprovalReceipt = (
  service: PoApprovalService,
  binding: ExecutionApprovalBinding,
  current: () => boolean,
) => Promise<{ approvalId: string; deadline: number } | undefined>;
/** No grant is inferred from a workspace, membership or chat access. The host must supply
 * current delegation checks and the exact work id of an already saved C5 grant. */
export interface ExecutionSourcePolicy extends Pick<PlacementPorts, 'authority' | 'authorize' | 'candidates'> {
  invocation?: PoInvocationService;
  onProbeFailure?: (target: HostRef, cause: unknown) => void;
  database: ScopedPoDbNamespace;
  parentGeneration: number;
  /** A denial stops selection. An approval returns the live guard to check again after reservation. */
  approve?(
    target: HostRef,
    input: ExecutionAdmission,
    receipt: SourceApprovalReceipt,
  ): Promise<false | (() => Promise<boolean>)>;
  /** Discovery opt-in and the live enrollment fence, not an execution permission. */
  visibleGeneration?(target: HostRef): Promise<number | undefined>;
  workId(target: HostRef, operation: Operation, attemptId?: string): Promise<string | undefined>;
}
export type ExecutionSource = (session: Session) => Promise<ExecutionSourcePolicy | undefined>;
export type ExecutionDispatch = (
  request: HostRef & {
    workspaceId: string;
    workId: string;
    operation: Operation;
    body: { sessionId: string; parentGeneration: number; input: unknown; readiness?: true };
  },
) => Promise<Response>;

// Explicitly project routing and compatibility fields. Never spread execution inputs onto a probe.
function compatibilityProbe(input: ExecutionProbe): ExecutionProbe {
  const { workspaceId, placement, kind } = input;
  if (kind === 'session') return { workspaceId, placement, kind, name: 'probe', brief: 'probe' };
  if (kind === 'child')
    return {
      workspaceId,
      placement,
      kind,
      prompt: 'probe',
      delegationId: input.delegationId,
      parentGeneration: input.parentGeneration,
    };
  const { source, key } = input.definition;
  return {
    workspaceId,
    placement,
    kind,
    definition: { source, key },
    revision: input.revision,
    ...(input.job === undefined ? {} : { job: input.job }),
  };
}

export async function createExecutionSource(
  session: Session,
  policy: ExecutionSourcePolicy,
  dispatch: ExecutionDispatch,
) {
  const { sessionId, workspaceId } = session;
  const { parentGeneration } = policy;
  if (!policy.authority || !Number.isSafeInteger(parentGeneration) || parentGeneration < 0)
    throw new Error('Invalid placement authority');
  const authority = JSON.stringify(['source', policy.authority, workspaceId, sessionId, parentGeneration]);
  const journal = await createPlacementJournal(policy.database, authority);
  function receiptFor(attemptId: string, target: HostRef): SourceApprovalReceipt {
    return async (service, binding, current) => {
      if (
        !current() ||
        binding.attemptId !== attemptId ||
        binding.sessionId !== sessionId ||
        binding.workspaceId !== workspaceId ||
        binding.destinationHost.networkId !== target.networkId ||
        binding.destinationHost.hostId !== target.hostId ||
        binding.durationMs !== 60_000
      )
        return undefined;
      const digest = binding.actionDigest;
      if (await journal.beginApproval(attemptId, digest)) {
        if (!current()) return undefined;
        const decision = await requestExecutionApproval(service, binding);
        if (decision.ok || !decision.pending) return undefined;
        await journal.recordApproval(attemptId, digest, decision.approvalId);
      }
      const receipt = await journal.approvalReceipt(attemptId, digest);
      if (!receipt?.approvalId || !Number.isSafeInteger(receipt.createdAt)) return undefined;
      const { approvalId, createdAt } = receipt;
      const deadline = createdAt + binding.durationMs;
      const valid = () => current() && Date.now() >= createdAt && Date.now() < deadline;
      while (valid()) {
        if (await checkExecutionApproval(service, binding, approvalId))
          return valid() ? { approvalId, deadline } : undefined;
        const status = await service.grantDecisionStatus?.(approvalId);
        if (!valid() || (status !== 'pending' && status !== 'approved')) break;
        const sleep = Effect.sleep(Math.max(0, Math.min(500, deadline - Date.now())));
        await (policy.invocation
          ? policy.invocation.runExit(sleep)
          : Effect.runPromiseExitWith(Context.make(References.MinimumLogLevel, 'Info'))(sleep));
      }
      return undefined;
    };
  }
  const service = (admission?: ExecutionAdmission, readiness?: MachineReadiness[]) => {
    let approved: false | (() => Promise<boolean>) = false;
    return createRemoteExecutionService({
      authority,
      journal,
      authorize: async (operation, input, control) => {
        if (
          typeof input !== 'string' &&
          (input.workspaceId !== workspaceId || (input.kind === 'child' && input.parentGeneration !== parentGeneration))
        )
          return false;
        if (typeof input === 'string') {
          const row = await journal.get(input);
          if (!row || !(await policy.workId(row.target, operation, input))) return false;
        }
        return policy.authorize(operation, input, control);
      },
      async candidates(input) {
        const eligible: HostRef[] = [];
        const candidates = await policy.candidates(input);
        for (const target of readiness ? candidates.slice(0, 32) : candidates) {
          const placement = input.placement;
          if (
            placement.mode === 'host' &&
            (placement.target.networkId !== target.networkId || placement.target.hostId !== target.hostId)
          )
            continue;
          if (admission && !(await policy.workId(target, 'admit', admission.attemptId))) continue;
          const workId = await policy.workId(target, 'probe');
          if (!workId) continue;
          try {
            const generation = readiness ? await policy.visibleGeneration?.(target) : undefined;
            if (readiness && !generation) continue;
            const response = await dispatch({
              ...target,
              workspaceId,
              operation: 'probe',
              workId,
              body: {
                sessionId,
                parentGeneration,
                input: compatibilityProbe(input),
                ...(readiness ? { readiness: true as const } : {}),
              },
            });
            const hosts: unknown = response.ok ? await response.json() : undefined;
            if (readiness) {
              if (!Array.isArray(hosts) || hosts.length !== 1) continue;
              const row: unknown = hosts[0];
              if (
                Check(readinessRow, row) &&
                row.target.networkId === target.networkId &&
                row.target.hostId === target.hostId &&
                row.target.workspaceId === workspaceId &&
                row.generation === generation &&
                row.observedAt <= Date.now() &&
                row.expiresAt > Date.now() &&
                row.expiresAt - row.observedAt <= 15000
              )
                readiness.push(row);
              continue;
            }
            if (
              Array.isArray(hosts) &&
              hosts.length === 1 &&
              hosts[0]?.networkId === target.networkId &&
              hosts[0]?.hostId === target.hostId
            ) {
              if (admission && policy.approve) {
                approved = await policy
                  .approve(target, admission, receiptFor(admission.attemptId, target))
                  .catch(() => false as const);
                return approved ? [target] : [];
              }
              eligible.push(target);
            }
          } catch (cause) {
            policy.onProbeFailure?.(target, cause);
            continue;
          }
        }
        return eligible;
      },
      destination(target) {
        async function call<T>(operation: Operation, attemptId: string, input: unknown): Promise<T> {
          const workId = await policy.workId(target, operation, attemptId);
          if (!workId || (operation === 'admit' && policy.approve && (!approved || !(await approved()))))
            throw new Error('Execution grant unavailable');
          const response = await dispatch({
            ...target,
            workspaceId,
            operation,
            workId,
            body: { sessionId, parentGeneration, input },
          });
          if (!response.ok) throw new Error('Remote execution unavailable');
          return response.json() as Promise<T>;
        }
        return {
          admit: (input) => call('admit', input.attemptId, input),
          read: async (id) =>
            (await call<Awaited<ReturnType<RemoteExecutionService['read']>> | null>('read', id, id)) ?? undefined,
          observe: (input) => call('observe', input.attemptId, input),
          control: async (input) => {
            await call('control', input.attemptId, input);
          },
        };
      },
    });
  };
  const execution: RemoteExecutionService & { readiness(input: ExecutionProbe): Promise<MachineReadiness[]> } = {
    ...service(),
    probe: (input) => service().probe(structuredClone(input)),
    async readiness(input) {
      if (!policy.visibleGeneration) return [];
      const rows: MachineReadiness[] = [];
      try {
        const request = structuredClone(input);
        await service(undefined, rows).probe(request);
        if (!rows.length || !(await policy.authorize('probe', request))) return [];
        const visible = await Promise.all(
          rows.map(
            async (row) =>
              row.generation === (await policy.visibleGeneration?.(row.target)) &&
              !!(await policy.workId(row.target, 'probe')),
          ),
        );
        return rows.filter((row, i) => visible[i] && row.expiresAt > Date.now());
      } catch {
        return [];
      }
    },
    admit(request) {
      const input = structuredClone(request);
      return service(input).admit(input);
    },
  };
  return { execution, journal, parentGeneration };
}
