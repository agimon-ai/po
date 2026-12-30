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
import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';
import {
  createExecutionDestination,
  createPlacementJournal,
  placementDigest,
  projectMachineReadiness,
  type DestinationPorts,
} from '@agimon-ai/po-network';
import { federationDigest, type FederationCaller } from '@agimon-ai/po-web-security/deviceProof';
import { Type } from 'typebox';
import { Check } from 'typebox/value';

import { cliHost } from '../../bin/hostBootstrap';
import { nodeChildMirrors, type NodeChildPolicy } from './childMirror';
import { executionChild, type ChildParentResolver } from './executionChild';

// Optional session extension of the core admissions contract. The CLI must not load a selectable layer.
interface MountedAdmissions extends Pick<PoWorkflowAdmissionsService, 'requirements'> {
  destination?(binding: {
    target: SessionTarget;
    authorize(run: PoWorkflowRunRef, operation: 'observe' | ExecutionControl): Promise<boolean>;
  }): Pick<DestinationPorts, 'commit' | 'recover' | 'runtime'> & {
    compatible(input: ExecutionProbe): Promise<boolean>;
  };
}
interface WorkspaceMount {
  sessionId: string;
  approvals?: PoApprovalService;
  admissions?: MountedAdmissions;
  current(): boolean;
  start(sessionId: string, name: string, assertCommit: () => void): Promise<void>;
}
interface NodeDestination {
  discoveryEnabled?(): boolean;
  enrollmentGeneration?(host: HostRef): number | undefined;
  enabled?(crossPerson: boolean): boolean;
  childParent?: ChildParentResolver | NodeChildPolicy;
  database(): Promise<ScopedPoDbNamespace | undefined>;
  owner(): FederationCaller['principal'] | undefined;
  mount(workspaceId: string): WorkspaceMount | undefined;
  capacity(): boolean;
  recorded(sessionId: string, workspaceId: string): boolean;
  prompt(sessionId: string, text: string): Promise<unknown>;
  signal: AbortSignal;
}
const envelope = Type.Object(
  {
    sessionId: Type.String({ minLength: 1, maxLength: 256, pattern: '^[A-Za-z0-9._:@-]+$' }),
    parentGeneration: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    input: Type.Unknown(),
    readiness: Type.Optional(Type.Literal(true)),
    approvalId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  },
  { additionalProperties: false },
);
const unavailable = (status = 403) => Response.json({ error: 'Execution unavailable' }, { status });

/** Only for the verified delegated federation path. Never accept identity or a workspace root from the body. */
export function nodeExecutionDispatcher(node: NodeDestination) {
  const provisioned =
    node.childParent && typeof node.childParent !== 'function'
      ? nodeChildMirrors(node.childParent, () => node.database(), node.signal)
      : undefined;
  const parents = typeof node.childParent === 'function' ? node.childParent : provisioned;
  const dispatch = async (
    request: Request,
    caller: FederationCaller,
    host: HostRef,
    workspaceId: string,
    consent: () => Promise<boolean>,
  ): Promise<Response> => {
    try {
      const operation = new URL(request.url).pathname.split('/').at(-1);
      if (request.method !== 'POST' || !caller.via || caller.org !== host.networkId || !(await consent()))
        return unavailable();
      const body: unknown = await request.json();
      if (!Check(envelope, body) || (body.readiness && operation !== 'probe')) return unavailable(400);
      const { input, sessionId, parentGeneration } = body;
      const owner = node.owner();
      const mount = node.mount(workspaceId);
      if (!mount || !owner) return unavailable(409);
      const { issuer, subject } = caller.principal;
      const callingHost = { networkId: host.networkId, hostId: caller.via.callingHostId };
      const authority = JSON.stringify([
        host.networkId,
        host.hostId,
        issuer,
        subject,
        callingHost.hostId,
        sessionId,
        parentGeneration,
      ]);
      const crossPerson = issuer !== owner.issuer || subject !== owner.subject;
      if (crossPerson) {
        if (body.approvalId !== undefined) return unavailable();
        if (operation !== 'read') {
          const target = input as ExecutionProbe;
          if (
            !node.enabled?.(true) ||
            (operation !== 'probe' && operation !== 'admit') ||
            target?.kind !== 'session' ||
            target.placement?.mode !== 'host'
          )
            return unavailable();
        }
      }
      const current = () =>
        !node.signal.aborted &&
        mount.current() &&
        ((operation !== 'probe' && operation !== 'admit') || (node.enabled?.(crossPerson) ?? !crossPerson));
      const authorized = async () => current() && (await consent()) && current();
      const localId = (id: string) =>
        'remote-' + federationDigest(JSON.stringify([authority, id]), cliHost.webSecurityCrypto);
      const child =
        parents &&
        executionChild({
          resolve: parents,
          caller,
          destination: host,
          parent: { ...callingHost, workspaceId, sessionId },
          generation: parentGeneration,
          current,
          authorized,
          capacity: () => node.capacity(),
          localId,
        });
      const workflow = mount.admissions?.destination?.({
        target: { ...host, workspaceId, sessionId: mount.sessionId },
        authorize: authorized,
      });
      async function availability(value: ExecutionProbe) {
        if (value.workspaceId !== workspaceId) return { compatible: false, capacity: false };
        if (value.kind === 'child') {
          const mirror = await child?.bind(value, operation === 'probe' ? 'probe' : 'admit', value.prompt);
          return {
            compatible: !!mirror,
            capacity: node.capacity() && (!mirror?.capacity || (await mirror.capacity())),
          };
        }
        return {
          compatible: value.kind === 'session' ? !!value.name.trim() : !!workflow && (await workflow.compatible(value)),
          capacity: node.capacity(),
        };
      }
      if (operation === 'probe') {
        if (!Check(ExecutionProbeSchema, input)) return unavailable(400);
        const p = input.placement;
        const match =
          p.mode === 'auto' ||
          (p.mode === 'host' && p.target.networkId === host.networkId && p.target.hostId === host.hostId);
        if (body.readiness) {
          if (!match || crossPerson || !node.discoveryEnabled?.() || input.workspaceId !== workspaceId || !current())
            return Response.json([]);
          const generation = node.enrollmentGeneration?.(host);
          const { compatible, capacity } = await availability(input);
          if (input.kind === 'child' && !compatible) return Response.json([]);
          if (!(await authorized()) || !node.discoveryEnabled() || generation !== node.enrollmentGeneration?.(host))
            return Response.json([]);
          return Response.json(
            projectMachineReadiness({
              target: { ...host, workspaceId },
              generation,
              compatible: !!mount.approvals && compatible,
              capacity,
            }),
          );
        }
        if (!match || !mount.approvals || !current()) return Response.json([]);
        const { compatible, capacity } = await availability(input);
        return Response.json(compatible && capacity && (await authorized()) ? [host] : []);
      }
      const db = await node.database();
      if (!db) return unavailable(503);
      const journal = await createPlacementJournal(db, 'destination:' + authority);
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
        async authorize(op, value, control) {
          if (typeof value !== 'string') return value.workspaceId === workspaceId && authorized();
          const row = await intent(value);
          if (!row || !(await authorized())) return false;
          if (crossPerson) return row.kind === 'session';
          if (row.kind !== 'child') return true;
          if (!child || (op === 'control' && control?.action !== 'cancel')) return false;
          const key = await journal.child(value);
          if (!key) return false;
          if (op === 'read' && row.receipt.state === 'registered') return !!(await child.reconcile(value, key, 'read'));
          return !!(await child.bind(key, op === 'control' ? 'cancel' : op));
        },
        async gate(value) {
          const allowed = await authorized();
          const { compatible: supported, capacity } = allowed
            ? await availability(value)
            : { compatible: false, capacity: false };
          return {
            authenticated: allowed,
            enrolled: allowed,
            member: allowed,
            workspace: allowed,
            providerConsent: allowed,
            operation: allowed,
            compatible: supported,
            ...(supported && value.kind === 'child'
              ? {
                  child: {
                    durableParent: true,
                    delegation: true,
                    restrictions: true,
                    sharing: true,
                    cancellation: true,
                    reconciliation: true,
                  },
                }
              : {}),
            capacity,
            approved: !!mount.approvals,
          };
        },
        async commit(value) {
          const { attemptId, kind } = value;
          const denied: ExecutionReceipt = { attemptId, state: 'rejected', reason: 'denied' };
          const revision =
            kind === 'workflow' ? value.revision : kind === 'child' ? child?.revision() : 'workspace-default';
          if (!revision) return denied;
          const binding: ExecutionApprovalBinding = {
            sessionId: mount.sessionId,
            attemptId,
            actionDigest: await placementDigest(authority, value),
            requestingPersonId: JSON.stringify([issuer, subject]),
            callingHost,
            destinationHost: host,
            workspaceId,
            kind,
            revision,
            capabilities: [
              kind === 'workflow' ? 'workflow.launch' : kind === 'child' ? 'child.start' : 'sessions.start',
            ],
            durationMs: 60_000,
            dataExposure:
              kind === 'workflow'
                ? 'Workflow definition, job and execution status'
                : kind === 'child'
                  ? 'Isolated child prompt, status and parent-authorized result'
                  : 'Session name, brief and execution identity',
            crossPerson,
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
            if (Date.now() >= deadline || !current() || (status !== 'pending' && status !== 'approved')) return denied;
            await cliHost.sleep(500);
          }
          if (
            Date.now() >= deadline ||
            !(await availability(value)).compatible ||
            !(await authorized()) ||
            !node.capacity() ||
            !(await commitExecutionApproval(approvals, binding, approvalId)) ||
            !(await authorized()) ||
            !node.capacity()
          )
            return denied;
          const id = localId(attemptId);
          if (value.kind === 'child') return child ? child.commit(value) : denied;
          if (value.kind === 'workflow' && workflow)
            return external(attemptId, await workflow.commit({ ...value, attemptId: id }));
          if (value.kind !== 'session' || node.recorded(id, workspaceId)) return denied;
          await mount.start(id, value.name.trim(), () => {
            if (!current() || !node.capacity()) throw new Error('Execution unavailable');
          });
          if (!node.recorded(id, workspaceId)) return { attemptId, state: 'pending' };
          if (await authorized()) await node.prompt(id, '/goal -- ' + value.brief.trim());
          return sessionReceipt(attemptId);
        },
        async recover(id) {
          const row = await intent(id);
          if (row?.kind === 'session' && node.recorded(localId(id), workspaceId)) return sessionReceipt(id);
          if (row?.kind === 'child') {
            const key = await journal.child(id);
            return key && (await child?.reconcile(id, key, 'read'))?.receipt;
          }
          if (row?.kind !== 'workflow') return undefined;
          const receipt = await workflow?.recover(localId(id));
          return receipt && external(id, receipt);
        },
        runtime: {
          async observe(value) {
            const key = await journal.child(value.attemptId);
            if (key) {
              const page = await child?.reconcile(value.attemptId, key, 'observe');
              if (!page) throw new Error('Unavailable');
              return {
                cursor: page.state,
                events: value.cursor === page.state ? [] : [page.state],
                snapshot: page.snapshot,
              };
            }
            if (!workflow || (await intent(value.attemptId))?.kind !== 'workflow') throw new Error('Unavailable');
            return workflow.runtime.observe({ ...value, attemptId: localId(value.attemptId) });
          },
          async control(value) {
            const key = await journal.child(value.attemptId);
            if (key) {
              if (
                value.action !== 'cancel' ||
                !(await journal.cancelChild(value.attemptId, value.generation)) ||
                !(await child?.reconcile(value.attemptId, { ...key, cancelled: true }, 'cancel'))
              )
                throw new Error('Unavailable');
              return;
            }
            if (!workflow || (await intent(value.attemptId))?.kind !== 'workflow') throw new Error('Unavailable');
            return workflow.runtime.control({ ...value, attemptId: localId(value.attemptId) });
          },
        },
      });
      switch (operation) {
        case 'admit':
          if (!workflow && (input as ExecutionAdmission)?.kind === 'workflow') return unavailable(409);
          return Response.json(await service.admit(input as ExecutionAdmission));
        case 'read':
          return Response.json((await service.read(input as string)) ?? null);
        case 'observe':
          return Response.json(await service.observe(input as ExecutionObservation));
        case 'control':
          await service.control(input as ExecutionControl);
          return Response.json(null);
        default:
          return unavailable(400);
      }
    } catch {
      // Intentionally redact internal execution errors from remote callers and return a generic unavailable response.
      return unavailable();
    }
  };
  return Object.assign(dispatch, {
    close: async () => {
      await provisioned?.close();
    },
  });
}
