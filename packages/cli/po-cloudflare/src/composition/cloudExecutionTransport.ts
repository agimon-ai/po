import { identityProofFields, type FederationCapabilities, type FederationProviderConsent } from '@agimon-ai/po-core';
import type { PoSessionStarter } from '@agimon-ai/po-core/packageApi';
import { readBoundedBody } from '@agimon-ai/po-core/verifiedArchive';
import type { FederationTransport, HostRef, NetworkRosterState } from '@agimon-ai/po-mesh';
import { attestationBytes, FEDERATION_FRESHNESS, federationEnvelopeFields } from '@agimon-ai/po-web-security';
import {
  federationDigest,
  verifyEnvelope,
  type FederationAuthority,
  type FederationTokenClaims,
} from '@agimon-ai/po-web-security/deviceProof';
import { Result } from 'effect';
import { Base64Url } from 'effect/encoding';

import { directoryGrant } from './cloudDirectory';
import { cloudExecutionGrant, type CloudExecutionContext } from './cloudExecution';
import { workerWebSecurityCrypto } from './platform';

export const EXECUTION_PACKAGE = '@agimon-ai/po-network';
export interface CloudExecutionSource {
  org: string;
  workspaceId: string;
  sessionId: string;
  parentGeneration: number;
}
export interface CloudExecutionCandidate {
  host: HostRef;
  workspaceId: string;
  operations: string[];
  enrollmentGeneration: number;
  grantId: string;
}
type Grant = FederationProviderConsent['grants'][number];
interface ExecutionPorts {
  directoryOnly?: boolean;
  hostId: string;
  issuer: string;
  starter(): PoSessionStarter | undefined;
  refresh(
    subject: string,
  ): Promise<{ consents: FederationProviderConsent[]; manifests: Map<string, FederationCapabilities> } | undefined>;
  roster(): NetworkRosterState;
  authority(subject: string, deviceKeyId: string): Promise<FederationAuthority | undefined>;
  sign(bytes: Uint8Array): string;
  mint(request: Request): Promise<Response>;
  transport: FederationTransport;
}

// The installed workspace allowlist is necessary but never sufficient. Both halves
// of a consent must bind the same coordinator, signer and live enrollment pair.
function validPair(
  source: CloudExecutionSource,
  ports: ExecutionPorts,
  subject: string,
  consent: FederationProviderConsent,
  manifests: Map<string, FederationCapabilities>,
  authority: FederationAuthority,
) {
  const { org, workspaceId, sessionId, parentGeneration } = source;
  const { issuer, hostId } = ports;
  const roster = ports.roster();
  const now = Date.now();
  const target = consent.providerHostId;
  const current = (id: string, generation = 1) =>
    !roster.tombstones.includes(id) &&
    (id === hostId
      ? roster.hostTrust?.[id] === 'issuer-cloud'
      : roster.hostTrust?.[id] === 'device-pinned' || roster.hostTrust?.[id] === 'issuer-member') &&
    roster.hosts.some(
      (h) =>
        h.networkId === org &&
        h.hostId === id &&
        h.owner.issuer === issuer &&
        h.owner.subject === subject &&
        (h.enrollmentGeneration ?? 1) === generation,
    );
  const advertised = (id: string) => {
    const manifest = manifests.get(id);
    if (
      !manifest ||
      manifest.networkId !== org ||
      manifest.hostId !== id ||
      manifest.expiresAt <= now + FEDERATION_FRESHNESS.clockSkew
    )
      return;
    return manifest.packages.find((p) => p.name === EXECUTION_PACKAGE)?.operations.find((o) => o.scope === 'workspace')
      ?.names;
  };
  const local = advertised(hostId);
  const remote = advertised(target);
  const first = consent.grants[0]?.payload;
  if (
    !first ||
    !local ||
    !remote ||
    roster.deletedAt !== undefined ||
    roster.networkId !== org ||
    target === hostId ||
    authority.deviceRevoked ||
    authority.trust !== 'approved' ||
    authority.orgIncarnation !== parentGeneration ||
    (consent.grants.length !== (ports.directoryOnly ? 1 : 2) && consent.grants.length !== 3) ||
    consent.owner.issuer !== issuer ||
    consent.owner.subject !== subject ||
    consent.workspaceId !== workspaceId ||
    consent.packageName !== EXECUTION_PACKAGE ||
    consent.expiresAt !== Math.min(...consent.grants.map((g) => g.payload.expiresAt)) ||
    consent.expiresAt <= now + FEDERATION_FRESHNESS.clockSkew
  )
    return false;
  const ids = new Set<string>();
  const kinds = new Set<string>();
  for (const grant of consent.grants) {
    const g = grant.payload;
    if (
      !verifyEnvelope(authority.devicePublicKey, 'po/grant/v1', grant, now, workerWebSecurityCrypto) ||
      typeof g.grantId !== 'string' ||
      !g.grantId ||
      ids.has(g.grantId) ||
      g.issuer !== issuer ||
      g.subject !== subject ||
      g.networkId !== org ||
      g.workspaceId !== workspaceId ||
      !g.deviceKeyId ||
      g.deviceKeyId !== first.deviceKeyId ||
      g.callingHostId !== hostId ||
      g.targetHostId !== target ||
      !current(hostId, g.callingEnrollmentGeneration) ||
      !current(target, g.targetEnrollmentGeneration) ||
      !Number.isSafeInteger(g.notBefore) ||
      now < g.notBefore ||
      (g.revocationEpoch ?? 0) !== authority.revocationEpoch ||
      ((g.orgIncarnation !== undefined ||
        g.orgRoleRevision !== undefined ||
        g.orgRevocationEpoch !== undefined ||
        authority.orgRevocationEpoch !== 0) &&
        (g.orgIncarnation !== authority.orgIncarnation ||
          g.orgRoleRevision !== authority.orgRoleRevision ||
          g.orgRevocationEpoch !== authority.orgRevocationEpoch)) ||
      !Array.isArray(g.operations) ||
      !g.operations.length ||
      new Set(g.operations).size !== g.operations.length ||
      !g.constraints ||
      (g.operations[0] === 'directory.discover'
        ? !directoryGrant(g, sessionId, parentGeneration)
        : !cloudExecutionGrant(g, g.operations[0]!, { sessionId, parentGeneration, input: null }))
    )
      return false;
    ids.add(g.grantId);
    const write = (op: string) => op === 'execution.admit' || op === 'execution.control';
    const kind = g.operations[0] === 'directory.discover' ? 'directory' : write(g.operations[0]!) ? 'write' : 'read';
    if (
      kinds.has(kind) ||
      !g.operations.every((op) => write(op) === (kind === 'write') && local.includes(op) && remote.includes(op))
    )
      return false;
    kinds.add(kind);
  }
  return ports.directoryOnly ? kinds.has('directory') : kinds.has('read') && kinds.has('write');
}

export function cloudExecutionTransport(source: CloudExecutionSource, ports: ExecutionPorts) {
  const { org, workspaceId, sessionId, parentGeneration } = source;
  const { hostId, issuer } = ports;
  function owner() {
    const starter = ports.starter();
    if (
      starter &&
      issuer &&
      starter.issuer === issuer &&
      starter.org === org &&
      starter.incarnation === parentGeneration &&
      parentGeneration >= 1
    )
      return starter.subject;
    return undefined;
  }
  async function grants(proposed?: FederationProviderConsent): Promise<Grant[]> {
    if (!/^[a-zA-Z0-9_:@.-]+$/.test(workspaceId) || workspaceId === '.' || workspaceId === '..') return [];
    const subject = owner();
    if (!subject) return [];
    const state = await ports.refresh(subject);
    if (!state) return [];
    const result: Grant[] = [];
    const epoch = ports.roster().epoch;
    for (const consent of proposed ? [proposed] : state.consents) {
      if (consent.packageName !== EXECUTION_PACKAGE) continue;
      const key = consent.grants[0]?.payload.deviceKeyId;
      const authority = key && (await ports.authority(subject, key));
      if (authority && validPair(source, ports, subject, consent, state.manifests, authority))
        result.push(
          ...consent.grants.filter((g) => (g.payload.operations[0] === 'directory.discover') === !!ports.directoryOnly),
        );
    }
    return owner() === subject && ports.roster().epoch === epoch ? result : [];
  }
  return {
    async accepts(consent: FederationProviderConsent) {
      return (await grants(consent)).length === (ports.directoryOnly ? 1 : 2);
    },
    async candidates(): Promise<CloudExecutionCandidate[]> {
      return (await grants()).map(({ payload: g }) => ({
        host: { networkId: org, hostId: g.targetHostId },
        workspaceId,
        operations: g.operations,
        enrollmentGeneration: g.targetEnrollmentGeneration ?? 1,
        grantId: g.grantId,
      }));
    },
    async dispatch(
      host: HostRef,
      operation: CloudExecutionContext['operation'] | 'discover',
      input: unknown,
      grantId: string,
      readiness?: true,
      signal?: AbortSignal,
    ): Promise<{ status: number; body: unknown }> {
      const denied = { status: 403, body: null };
      const directory = operation === 'discover';
      if (directory !== !!ports.directoryOnly || signal?.aborted) return denied;
      if (readiness !== undefined && (readiness !== true || operation !== 'probe')) return denied;
      if (input && typeof input === 'object' && 'kind' in input && input.kind === 'child') return denied;
      const envelope = { sessionId, parentGeneration, input, ...(readiness ? { readiness } : {}) };
      const matches = (await grants()).filter(
        ({ payload: g }) =>
          g.grantId === grantId &&
          g.networkId === host.networkId &&
          g.targetHostId === host.hostId &&
          (directory
            ? g.operations[0] === 'directory.discover'
            : cloudExecutionGrant(g, 'execution.' + operation, envelope)),
      );
      if (matches.length !== 1) return denied;
      const grant = matches[0]!;
      const g = grant.payload;
      const now = Date.now();
      const proof = {
        deviceId: g.deviceKeyId,
        org,
        issuedAt: now,
        expiresAt: now + 60_000,
        nonce: crypto.randomUUID(),
        grant,
        signature: '',
      };
      proof.signature = ports.sign(
        attestationBytes('po/identity-mint/v1', identityProofFields(issuer, g.subject, 'delegate', proof)),
      );
      const minted = await ports.mint(
        new Request(issuer + '/api/auth/delegated-token', {
          method: 'POST',
          redirect: 'manual',
          headers: { 'content-type': 'application/json', origin: issuer },
          body: JSON.stringify(proof),
        }),
      );
      if (!minted.ok) return denied;
      const value = (await minted.json()) as string | { token?: string };
      const token = typeof value === 'string' ? value : value.token;
      if (!token) return denied;
      // Only the pinned issuer binding returns the token. Its claims narrow the
      // request; the destination independently verifies the JWT, C4 and C5.
      const claimsPart = token.split('.')[1];
      if (!claimsPart) return denied;
      const decodedClaims = Result.getOrUndefined(Base64Url.decodeString(claimsPart));
      if (decodedClaims === undefined) return denied;
      let claims: FederationTokenClaims;
      try {
        claims = JSON.parse(decodedClaims) as FederationTokenClaims;
      } catch {
        return denied;
      }
      if (
        claims.iss !== issuer ||
        claims.sub !== g.subject ||
        claims.org !== org ||
        claims.aud !== org ||
        claims.org_role !== 'owner' ||
        claims.grant !== grantId ||
        claims.act?.hostId !== hostId ||
        (claims.act.enrollmentGeneration ?? 1) !== (g.callingEnrollmentGeneration ?? 1) ||
        claims.orgIncarnation !== parentGeneration ||
        !Number.isSafeInteger(claims.exp)
      )
        return denied;
      // The issuer call awaited key storage. Re-read consent, starter and both
      // enrollment generations before signing; never substitute a new grant.
      if (
        !(await grants()).some(
          (current) => current.signature === grant.signature && JSON.stringify(current.payload) === JSON.stringify(g),
        )
      )
        return denied;
      const issuedAt = Date.now();
      const expiresAt = Math.min(g.expiresAt, claims.exp * 1000, issuedAt + FEDERATION_FRESHNESS.envelope);
      if (expiresAt <= issuedAt + FEDERATION_FRESHNESS.clockSkew) return denied;
      const path =
        '/api/network/workspaces/' + workspaceId + (directory ? '/directory/discover' : '/execution/' + operation);
      const body = JSON.stringify(envelope);
      const tokenHash = federationDigest(token, workerWebSecurityCrypto);
      const payload = {
        issuer,
        subject: g.subject,
        deviceKeyId: g.deviceKeyId,
        tokenHash,
        delegatedTokenHash: tokenHash,
        callingHostId: hostId,
        grantId,
        actingPrincipal: { issuer, subject: g.subject },
        destinationHostId: host.hostId,
        networkId: org,
        workspaceId,
        method: 'POST',
        canonicalTarget: path,
        bodyDigest: federationDigest(body, workerWebSecurityCrypto),
        issuedAt,
        expiresAt,
        nonce: crypto.randomUUID(),
      };
      const tag = 'po/host-request/v1';
      const signature = ports.sign(attestationBytes(tag, federationEnvelopeFields(payload)));
      const response = await ports.transport.request(
        host,
        {
          url: 'https://po.local' + path,
          method: 'POST',
          body,
          headers: [
            ['content-type', 'application/json'],
            ['x-po-identity-token', token],
            ['x-po-federation-grant', JSON.stringify(grant)],
            ['x-po-federation-envelope', JSON.stringify({ tag, payload, signature })],
          ],
        },
        signal ?? AbortSignal.timeout(30_000),
      );
      if (directory && !(await grants()).some((current) => current.signature === grant.signature)) return denied;
      return {
        status: response.status,
        body:
          response.ok && response.body
            ? JSON.parse(new TextDecoder().decode(await readBoundedBody(response.body, 780_000)))
            : null,
      };
    },
  };
}
