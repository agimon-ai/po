import type { DbConnection } from '@agimon-ai/po-contract/db';
import {
  checkExecutionApproval,
  commitExecutionApproval,
  requestExecutionApproval,
  type ExecutionApprovalBinding,
  type PoApprovalService,
} from '@agimon-ai/po-core/approval';
import {
  ExecutionProbeSchema,
  type ExecutionAdmission,
  type ExecutionControl,
  type ExecutionObservation,
  type ExecutionProbe,
  type ExecutionReceipt,
  type HostRef,
  type SessionTarget,
} from '@agimon-ai/po-core/sharedModels';
import type { PoWorkflowAdmissionsService, PoWorkflowRunRef } from '@agimon-ai/po-core/workflow';
import {
  createExecutionDestination,
  createPlacementJournal,
  placementDigest,
  projectMachineReadiness,
  type DestinationPorts,
  type PlacementJournal,
} from '@agimon-ai/po-network';
import {
  federationDigest,
  type FederationCaller,
  type FederationVerifyInput,
} from '@agimon-ai/po-web-security/deviceProof';
import { Effect, Option, Schema } from 'effect';
import { Check } from 'typebox/value';

import { placementDatabase } from './placementDatabase';
import { workerWebSecurityCrypto } from './platform';

// Optional session extension of the core admissions contract. The CLI must not load a selectable layer.
interface MountedAdmissions extends Pick<PoWorkflowAdmissionsService, 'requirements'> {
  destination?(binding: {
    target: SessionTarget;
    authorize(run: PoWorkflowRunRef, operation: 'observe' | ExecutionControl): Promise<boolean>;
  }): Pick<DestinationPorts, 'commit' | 'recover' | 'runtime'> & {
    compatible(input: ExecutionProbe): Promise<boolean>;
  };
}
export interface CloudExecutionContext {
  caller: FederationCaller;
  grant: NonNullable<FederationVerifyInput['grant']>;
  host: HostRef;
  workspaceId: string;
  coordinatorId: string;
  operation: 'probe' | 'admit' | 'read' | 'observe' | 'control';
}
/** C5 is consumed only for the exact signed source session and generation. */
export function cloudExecutionGrant(
  grant: CloudExecutionContext['grant']['payload'],
  operation: string,
  body: unknown,
) {
  if (!isEnvelope(body) || (body.readiness && operation !== 'execution.probe')) return false;
  const c = grant.constraints;
  return (
    grant.redelegable === false &&
    grant.operations.includes(operation) &&
    grant.operations.every((name) => /^execution[.](probe|admit|read|observe|control)$/.test(name)) &&
    Object.keys(c).length === 3 &&
    c.package === '@agimon-ai/po-network' &&
    c.sessionId === body.sessionId &&
    c.parentGeneration === body.parentGeneration
  );
}
/** Derived only from verified identity, target and signed C5 constraints. A coordinator is a replaceable mount. */
function executionAuthority({ caller, host, workspaceId, grant }: CloudExecutionContext) {
  const { constraints, callingEnrollmentGeneration, targetEnrollmentGeneration } = grant.payload;
  if (!caller.via) throw new Error('Missing delegation');
  return JSON.stringify([
    host.networkId,
    host.hostId,
    workspaceId,
    caller.principal.issuer,
    caller.principal.subject,
    caller.orgIncarnation,
    callingEnrollmentGeneration ?? 1,
    targetEnrollmentGeneration ?? 1,
    caller.via.callingHostId,
    constraints.sessionId,
    constraints.parentGeneration,
  ]);
}

/** The network DO owns these rows. Pass only scoped journal operations over this request's RPC. */
export async function cloudExecutionJournal(
  db: DbConnection,
  context: CloudExecutionContext,
): Promise<PlacementJournal | undefined> {
  if (context.operation === 'probe') return undefined;
  const journal = await createPlacementJournal(
    await placementDatabase(db),
    'destination:' + executionAuthority(context),
  );
  return {
    get: (id) => journal.get(id),
    reserve: (intent, limit) => journal.reserve(intent, limit),
    uncertain: (id) => journal.uncertain(id),
    approvalId: (id, digest) => journal.approvalId(id, digest),
    recordApproval: (id, digest, approval) => journal.recordApproval(id, digest, approval),
    reserveControl: (id, digest) => journal.reserveControl(id, digest),
    completeControl: (id, digest) => journal.completeControl(id, digest),
    finish: (intent) => journal.finish(intent),
  };
}
interface CloudMount {
  discoveryEnabled?: boolean;
  capacity?(): Promise<boolean>;
  journal: PlacementJournal | undefined;
  approvals?: PoApprovalService;
  admissions?: MountedAdmissions;
  current(): boolean;
  authorized(): Promise<boolean>;
  recorded(id: string): Promise<boolean>;
  start(id: string, name: string, brief: string): Promise<void>;
}
export function cloudExecutionRecorded(storage: DurableObjectStorage, context: CloudExecutionContext, id: string) {
  return (
    storage.sql.exec('SELECT 1 FROM cloud_sessions WHERE id=? AND workspace=?', id, context.workspaceId).toArray()
      .length === 1
  );
}
export function cloudExecutionCapacity(storage: DurableObjectStorage, limit: number, now: number) {
  const count = storage.sql
    .exec<{ count: number }>(
      'SELECT COUNT(*) AS count FROM cloud_sessions WHERE created > ?',
      new Date(now - 3600000).toISOString(),
    )
    .one().count;
  return count < limit;
}
/** Same hourly tenant limit and verified starter as local creation. Never save a brief or delegation. */
export function cloudExecutionStart(
  storage: DurableObjectStorage,
  context: CloudExecutionContext,
  id: string,
  name: string,
  limit: number,
) {
  const { workspaceId, coordinatorId } = context;
  storage.transactionSync(() => {
    const now = Date.now();
    if (!cloudExecutionCapacity(storage, limit, now)) throw new Error('Session limit reached');
    const starter = storage.sql
      .exec<{ starter: string }>(
        'SELECT t.starter FROM cloud_session_starters t JOIN cloud_coordinator_roles r ON r.session=t.session WHERE r.session=? AND r.workspace=?',
        coordinatorId,
        workspaceId,
      )
      .one().starter;
    storage.sql.exec(
      'INSERT INTO cloud_sessions (id,workspace,name,created) VALUES (?,?,?,?)',
      id,
      workspaceId,
      name,
      new Date(now).toISOString(),
    );
    storage.sql.exec('INSERT INTO cloud_session_starters (session,starter) VALUES (?,?)', id, starter);
  });
}
const envelope = Schema.Struct({
  sessionId: Schema.String.check(Schema.isBetweenLength(1, 256), Schema.isPattern(/^[A-Za-z0-9._:@-]+$/)),
  parentGeneration: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  input: Schema.Unknown,
  readiness: Schema.optionalKey(Schema.Literal(true)),
  approvalId: Schema.optionalKey(Schema.String.check(Schema.isBetweenCodePoints(1, 256))),
});
const decodeEnvelope = Schema.decodeUnknownOption(envelope, { onExcessProperty: 'error' });
function isEnvelope(value: unknown): value is typeof envelope.Type {
  return Option.isSome(decodeEnvelope(value));
}
const unavailable = (status = 403) => ({ status, body: { error: 'Execution unavailable' } });
const success = (body: unknown) => ({ status: 200, body });
/** Binding-only. Only the current coordinator starter and org owner is eligible. */
export async function mountedCloudExecution(context: CloudExecutionContext, body: unknown, mount: CloudMount) {
  try {
    const { caller, host, workspaceId, coordinatorId, operation } = context;
    const authorized = async () => mount.current() && (await mount.authorized()) && mount.current();
    if (!caller.via || caller.org !== host.networkId || !(await authorized())) return unavailable();
    if (!isEnvelope(body)) return unavailable(400);
    if (!cloudExecutionGrant(context.grant.payload, 'execution.' + operation, body)) return unavailable();
    const { input } = body;
    const { issuer, subject } = caller.principal;
    const callingHost = { networkId: host.networkId, hostId: caller.via.callingHostId };
    const authority = executionAuthority(context);
    const localId = (id: string) =>
      'remote-' + federationDigest(JSON.stringify([authority, id]), workerWebSecurityCrypto);
    const workflow = mount.admissions?.destination?.({
      target: { ...host, workspaceId, sessionId: coordinatorId },
      authorize: authorized,
    });
    const compatible = async (value: ExecutionProbe) =>
      value.workspaceId === workspaceId &&
      (value.kind === 'session'
        ? !!value.name.trim()
        : value.kind === 'workflow' && !!workflow && (await workflow.compatible(value)));
    if (operation === 'probe') {
      if (!Check(ExecutionProbeSchema, input)) return unavailable(400);
      const p = input.placement;
      const match =
        p.mode === 'auto' ||
        (p.mode === 'host' && p.target.networkId === host.networkId && p.target.hostId === host.hostId);
      if (body.readiness) {
        if (!match || !mount.discoveryEnabled || input.workspaceId !== workspaceId) return success([]);
        const supported = !!mount.approvals && (await compatible(input));
        const capacity = (await mount.capacity?.()) ?? false;
        if (!(await authorized())) return success([]);
        return success(
          projectMachineReadiness({
            target: { ...host, workspaceId },
            generation: context.grant.payload.targetEnrollmentGeneration ?? 1,
            compatible: supported,
            capacity,
            expiresAt: context.grant.payload.expiresAt,
          }),
        );
      }
      return success(
        match && mount.approvals && mount.current() && (await compatible(input)) && (await authorized()) ? [host] : [],
      );
    }
    const { journal } = mount;
    if (!journal) return unavailable(409);
    const intent = async (id: string) => {
      const row = await journal.get(id);
      return row?.workspaceId === workspaceId ? row : undefined;
    };
    const sessionReceipt = (attemptId: string): ExecutionReceipt => ({
      attemptId,
      state: 'registered',
      generation: 1,
      ref: { kind: 'session', target: { ...host, workspaceId, sessionId: localId(attemptId) } },
    });
    // A mounted launcher is shared by many authenticated sources. Namespace its native attempt key too.
    const external = (id: string, receipt: ExecutionReceipt): ExecutionReceipt =>
      receipt.attemptId === localId(id) ? { ...receipt, attemptId: id } : { attemptId: id, state: 'pending' };
    const service = createExecutionDestination({
      host,
      authority,
      journal,
      authorize: async (_, value) =>
        (typeof value === 'string' ? !!(await intent(value)) : value.workspaceId === workspaceId) &&
        (await authorized()),
      async gate(value) {
        const allowed = await authorized();
        return {
          authenticated: allowed,
          enrolled: allowed,
          member: allowed,
          workspace: allowed,
          providerConsent: allowed,
          operation: allowed,
          compatible: allowed && (await compatible(value)),
          capacity: mount.current(),
          approved: !!mount.approvals,
        };
      },
      async commit(value) {
        const { attemptId, kind } = value;
        const denied: ExecutionReceipt = { attemptId, state: 'rejected', reason: 'denied' };
        const binding: ExecutionApprovalBinding = {
          sessionId: coordinatorId,
          attemptId,
          actionDigest: await placementDigest(authority, value),
          requestingPersonId: JSON.stringify([issuer, subject]),
          callingHost,
          destinationHost: host,
          workspaceId,
          kind,
          revision: kind === 'workflow' ? value.revision : 'workspace-default',
          capabilities: [kind === 'workflow' ? 'workflow.launch' : 'sessions.start'],
          durationMs: 60_000,
          dataExposure:
            kind === 'workflow'
              ? 'Workflow definition, job and execution status'
              : 'Session name, brief and execution identity',
          crossPerson: false,
        };
        const approvals = mount.approvals;
        let approvalId = body.approvalId;
        if (!approvalId) {
          const decision = await requestExecutionApproval(approvals, binding);
          if (decision.ok || !decision.pending) return denied;
          approvalId = decision.approvalId;
        }
        approvalId = await journal.recordApproval(attemptId, binding.actionDigest, approvalId);
        // Only the durable reservation winner waits. Disconnects cannot start another launch.
        const deadline = Date.now() + binding.durationMs;
        while (!(await checkExecutionApproval(approvals, binding, approvalId))) {
          const status = await approvals?.grantDecisionStatus?.(approvalId);
          if (Date.now() >= deadline || !mount.current() || (status !== 'pending' && status !== 'approved'))
            return denied;
          await Effect.runPromise(Effect.sleep(500));
        }
        if (
          Date.now() >= deadline ||
          !(await compatible(value)) ||
          !(await authorized()) ||
          !mount.current() ||
          !(await commitExecutionApproval(approvals, binding, approvalId)) ||
          !(await authorized()) ||
          !mount.current()
        )
          return denied;
        const id = localId(attemptId);
        if (value.kind === 'workflow' && workflow)
          return external(attemptId, await workflow.commit({ ...value, attemptId: id }));
        if (value.kind !== 'session' || (await mount.recorded(id)) || !(await authorized())) return denied;
        await mount.start(id, value.name.trim(), value.brief.trim());
        if (!(await mount.recorded(id))) return { attemptId, state: 'pending' };
        return sessionReceipt(attemptId);
      },
      async recover(id) {
        const row = await intent(id);
        if (row?.kind === 'session' && (await mount.recorded(localId(id)))) return sessionReceipt(id);
        if (row?.kind !== 'workflow') return undefined;
        const receipt = await workflow?.recover(localId(id));
        return receipt && external(id, receipt);
      },
      runtime: {
        async observe(value) {
          if (!workflow || (await intent(value.attemptId))?.kind !== 'workflow') throw new Error('Unavailable');
          return workflow.runtime.observe({ ...value, attemptId: localId(value.attemptId) });
        },
        async control(value) {
          if (!workflow || (await intent(value.attemptId))?.kind !== 'workflow') throw new Error('Unavailable');
          return workflow.runtime.control({ ...value, attemptId: localId(value.attemptId) });
        },
      },
    });
    switch (operation) {
      case 'admit':
        if (!workflow && (input as ExecutionAdmission)?.kind === 'workflow') return unavailable(409);
        return success(await service.admit(input as ExecutionAdmission));
      case 'read':
        return success((await service.read(input as string)) ?? null);
      case 'observe':
        return success(await service.observe(input as ExecutionObservation));
      case 'control':
        await service.control(input as ExecutionControl);
        return success(null);
      default:
        return unavailable(400);
    }
  } catch {
    return unavailable();
  }
}
