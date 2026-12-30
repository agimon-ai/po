import {
  commitExecutionApproval,
  type ExecutionApprovalBinding,
  type PoApprovalService,
} from '@agimon-ai/po-core/approval';
import type { HostRef, RemoteExecutionService } from '@agimon-ai/po-core/sharedModels';
import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';
import type { FederationModel } from '@agimon-ai/po-federation';
import { placementDigest, type ExecutionSourcePolicy } from '@agimon-ai/po-network';
import { validOrgClaims } from '@agimon-ai/po-web-security';
import { federationDigest, type FederationConsentGrant } from '@agimon-ai/po-web-security/deviceProof';
import { eq } from 'drizzle-orm';

import { cliHost } from '../../bin/hostBootstrap';

type Operation = Exclude<keyof RemoteExecutionService, 'readiness'>;
type Session = { sessionId: string; workspaceId: string };
type Owner = { issuer: string; subject: string };
type Member = { hostId: string; owner: Owner; enrollmentGeneration?: number };
export interface ExecutionRoster {
  self(): Member | undefined;
  roster(): Promise<{ hosts: readonly Member[]; expiresAt: number } | undefined>;
}
interface SourceHost {
  database: ScopedPoDbNamespace;
  placement: ScopedPoDbNamespace;
  networkId: string;
  membership: ExecutionRoster;
  discoveryEnabled(): boolean;
  coordinator(): boolean;
  delegation?: ExecutionSourcePolicy;
  current(owner: Owner): boolean;
  approvals(): PoApprovalService | undefined;
  enabled(crossPerson: boolean): boolean;
}
const sameOwner = (a: Owner, b: Owner) => a.issuer === b.issuer && a.subject === b.subject;

/** The work table indexes candidate grants only. The delegated transport independently
 * enforces device trust, enrollment, revocation, signatures and operation-specific C5. */
export async function nodeExecutionSource(
  session: Session,
  node: SourceHost,
): Promise<ExecutionSourcePolicy | undefined> {
  const { database, networkId, membership, delegation } = node;
  const self = membership.self();
  if (!self?.hostId || !self.enrollmentGeneration) return;
  const { owner, hostId, enrollmentGeneration } = self;
  const current = () => {
    const live = membership.self();
    return (
      live?.hostId === hostId &&
      live.enrollmentGeneration === enrollmentGeneration &&
      sameOwner(live.owner, owner) &&
      node.current(owner)
    );
  };
  async function activeWork() {
    const bound = database.query<FederationModel>('federation');
    const work = bound.tables.work;
    return bound.db
      .select({ work_id: work.work_id, grant_json: work.grant_json })
      .from(work)
      .where(eq(work.paused, 0))
      .orderBy(work.work_id);
  }
  async function grants() {
    const rows = await activeWork();
    return rows.flatMap(({ work_id, grant_json }) => {
      try {
        const g: FederationConsentGrant = JSON.parse(grant_json).payload;
        const c = g.constraints;
        if (
          !work_id ||
          !g.grantId ||
          !g.deviceKeyId ||
          (g.callingEnrollmentGeneration ?? 1) !== enrollmentGeneration ||
          g.networkId !== networkId ||
          !sameOwner(g, owner) ||
          g.callingHostId !== hostId ||
          !g.targetHostId ||
          g.targetHostId === hostId ||
          g.workspaceId !== session.workspaceId ||
          g.redelegable !== false ||
          !(g.notBefore <= Date.now() && Date.now() < g.expiresAt) ||
          !g.operations.length ||
          !g.operations.every((name) => /^execution[.](probe|admit|read|observe|control)$/.test(name)) ||
          (c.providerSubject === undefined
            ? Object.keys(c).length !== 3
            : !validOrgClaims(g) ||
              Object.keys(c).length !== 6 ||
              typeof c.providerSubject !== 'string' ||
              !c.providerSubject ||
              !g.callingEnrollmentGeneration ||
              !g.targetEnrollmentGeneration ||
              typeof c.actionDigest !== 'string' ||
              !/^[A-Za-z0-9_-]{43}$/.test(c.actionDigest) ||
              typeof c.attemptId !== 'string' ||
              !/^[A-Za-z0-9._:@-]{1,256}$/.test(c.attemptId) ||
              !g.operations.every((name) => ['execution.probe', 'execution.admit', 'execution.read'].includes(name))) ||
          c.package !== '@agimon-ai/po-network' ||
          c.sessionId !== session.sessionId ||
          typeof c.parentGeneration !== 'number' ||
          !Number.isSafeInteger(c.parentGeneration) ||
          c.parentGeneration < 0
        )
          return [];
        return [
          {
            grantId: g.grantId,
            provider: c.providerSubject,
            actionDigest: c.actionDigest,
            attemptId: c.attemptId,
            deviceKeyId: g.deviceKeyId,
            revocationEpoch: g.revocationEpoch ?? 0,
            expiresAt: g.expiresAt,
            enrollment: g.targetEnrollmentGeneration ?? 1,
            workId: work_id,
            hostId: g.targetHostId,
            operations: g.operations,
            generation: c.parentGeneration,
          },
        ];
      } catch {
        return [];
      }
    });
  }
  const initial = await grants();
  const parentGeneration = initial[0]?.generation;
  if (parentGeneration === undefined || initial.some((g) => g.generation !== parentGeneration)) return;
  if (delegation && (!delegation.authority || delegation.parentGeneration !== parentGeneration)) return;
  const authority = JSON.stringify([
    networkId,
    owner.issuer,
    owner.subject,
    hostId,
    enrollmentGeneration,
    delegation?.authority,
  ]);
  async function eligible(operation: Operation) {
    if (!current()) return [];
    const rows = await grants();
    const roster = await membership.roster();
    if (
      !current() ||
      !roster ||
      !(roster.expiresAt > Date.now()) ||
      !roster.hosts.some(
        (h) =>
          h.hostId === hostId && sameOwner(h.owner, owner) && (h.enrollmentGeneration ?? 1) === enrollmentGeneration,
      )
    )
      return [];
    return rows.flatMap((g) => {
      if (g.generation !== parentGeneration || !g.operations.includes('execution.' + operation)) return [];
      const [peer, other] = roster.hosts.filter((h) => h.hostId === g.hostId);
      if (!peer || other || (peer.enrollmentGeneration ?? 1) !== g.enrollment) return [];
      const crossPerson = !sameOwner(owner, peer.owner);
      if (
        crossPerson ? peer.owner.issuer !== owner.issuer || g.provider !== peer.owner.subject : g.provider !== undefined
      )
        return [];
      if ((operation === 'probe' || operation === 'admit') && !node.enabled(crossPerson)) return [];
      return [{ ...g, crossPerson, peer }];
    });
  }
  async function resolve(target: HostRef, operation: Operation, attemptId?: string) {
    if (target.networkId !== networkId) return;
    const exact = await delegation?.workId(target, operation, attemptId);
    const matches = (await eligible(operation)).filter(
      (g) =>
        g.hostId === target.hostId &&
        (!delegation || exact === g.workId) &&
        (!g.crossPerson || operation === 'probe' || g.attemptId === attemptId),
    );
    return matches.length === 1 ? matches[0] : undefined;
  }
  return {
    database: node.placement,
    parentGeneration,
    authority,
    // A saved execution grant alone cannot supply live child delegation/restriction policy.
    async authorize(operation, input, control) {
      if (!current() || (delegation && !(await delegation.authorize(operation, input, control)))) return false;
      return (
        typeof input === 'string' ||
        (input.kind === 'child' ? !!delegation : input.kind !== 'session' || node.coordinator())
      );
    },
    async candidates(input) {
      const allowed = new Set(
        (await eligible('probe'))
          .filter((g) => !g.crossPerson || (input.kind === 'session' && input.placement.mode === 'host'))
          .map((g) => g.hostId),
      );
      if (delegation)
        return (await delegation.candidates(input)).filter((t) => t.networkId === networkId && allowed.has(t.hostId));
      return [...allowed].map((hostId) => ({ networkId, hostId }));
    },
    async visibleGeneration(target) {
      if (target.networkId !== networkId || !node.discoveryEnabled()) return;
      const match = await resolve(target, 'probe');
      return match && !match.crossPerson && node.discoveryEnabled() ? match.enrollment : undefined;
    },
    async workId(target, operation, attemptId) {
      return (await resolve(target, operation, attemptId))?.workId;
    },
    async approve(target, input, receipt) {
      const grant = await resolve(target, 'admit', input.attemptId);
      const service = node.approvals();
      if (
        !grant ||
        !service ||
        (grant.crossPerson &&
          (input.kind !== 'session' ||
            input.placement.mode !== 'host' ||
            federationDigest(JSON.stringify(input), cliHost.webSecurityCrypto) !== grant.actionDigest))
      )
        return false;
      const binding: ExecutionApprovalBinding = {
        sessionId: session.sessionId,
        attemptId: input.attemptId,
        actionDigest: await placementDigest(
          JSON.stringify([authority, session.sessionId, parentGeneration, grant]),
          input,
        ),
        requestingPersonId: JSON.stringify([owner.issuer, owner.subject]),
        callingHost: { networkId, hostId },
        destinationHost: target,
        workspaceId: session.workspaceId,
        kind: input.kind,
        revision: input.kind === 'workflow' ? input.revision : 'workspace-default',
        capabilities: [
          input.kind === 'workflow' ? 'workflow.launch' : input.kind === 'child' ? 'child.launch' : 'sessions.start',
        ],
        durationMs: 60000,
        dataExposure:
          input.kind === 'workflow'
            ? 'Workflow definition, job and execution status'
            : input.kind === 'child'
              ? 'Child prompt and delegation identity'
              : 'Session name, brief and execution identity',
        crossPerson: grant.crossPerson,
      };
      const decision = await receipt(service, binding, () => current() && node.approvals() === service);
      if (!decision) return false;
      const { approvalId, deadline } = decision;
      const live = async () =>
        (!delegation || (await delegation.authorize('admit', input))) &&
        JSON.stringify(await resolve(target, 'admit', input.attemptId)) === JSON.stringify(grant) &&
        (input.kind !== 'session' || node.coordinator()) &&
        service === node.approvals() &&
        Date.now() < deadline;
      return (await live()) && (await commitExecutionApproval(service, binding, approvalId)) && (await live())
        ? live
        : false;
    },
  };
}
