import { FEDERATION_FRESHNESS, validOrgClaims } from '@agimon-ai/po-web-security';
import {
  federationDigest,
  type FederationConsentGrant,
  type WebSecurityCryptoInput,
} from '@agimon-ai/po-web-security/deviceProof';

export const executionRoute =
  /^\/api\/network\/workspaces\/([a-zA-Z0-9_:@.-]+)\/execution\/(probe|admit|read|observe|control)$/;
export interface ExecutionRollout {
  crossPersonExecutionEnabled?(): boolean;
}
export interface ExecutionRequest {
  workId: string;
  workspaceId: string;
  networkId: string;
  hostId: string;
  operation: 'probe' | 'admit' | 'read' | 'observe' | 'control';
  body: { sessionId: string; parentGeneration: number; input: unknown };
}

/** Consume only the exact session constraints before the generic workspace ACL check. */
export function executionGrant(
  grant: FederationConsentGrant,
  body: unknown,
  operation: string,
  crypto: WebSecurityCryptoInput,
  providerSubject?: string,
) {
  if (!body || typeof body !== 'object' || !('sessionId' in body) || !('parentGeneration' in body)) return false;
  const { sessionId, parentGeneration } = body;
  const c = grant.constraints;
  return (
    typeof sessionId === 'string' &&
    !!sessionId &&
    typeof parentGeneration === 'number' &&
    Number.isSafeInteger(parentGeneration) &&
    parentGeneration >= 0 &&
    grant.redelegable === false &&
    grant.operations.includes(operation) &&
    grant.operations.every((name) => /^execution[.](probe|admit|read|observe|control)$/.test(name)) &&
    (providerSubject === undefined
      ? Object.keys(c).length === 3
      : crossPersonGrant(grant, body, operation, providerSubject, crypto)) &&
    c.package === '@agimon-ai/po-network' &&
    c.sessionId === sessionId &&
    c.parentGeneration === parentGeneration
  );
}

/** The device signs the exact JSON admission digest, not a general right to start sessions.
 * The workspace, both hosts and generations are separately covered by the same C5 signature. */
function crossPersonGrant(
  grant: FederationConsentGrant,
  body: object,
  operation: string,
  provider: string,
  crypto: WebSecurityCryptoInput,
) {
  const c = grant.constraints;
  if (
    !validOrgClaims(grant) ||
    !provider ||
    provider === grant.subject ||
    c.providerSubject !== provider ||
    Object.keys(c).length !== 6 ||
    typeof c.attemptId !== 'string' ||
    !/^[A-Za-z0-9._:@-]{1,256}$/.test(c.attemptId) ||
    typeof c.actionDigest !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(c.actionDigest) ||
    !grant.callingEnrollmentGeneration ||
    !grant.targetEnrollmentGeneration ||
    !grant.operations.every((op) => ['execution.probe', 'execution.admit', 'execution.read'].includes(op)) ||
    Object.keys(body).length !== 3 ||
    !('input' in body)
  )
    return false;
  const input = body.input;
  if (operation === 'execution.read') return input === c.attemptId;
  if (
    !input ||
    typeof input !== 'object' ||
    !('kind' in input) ||
    input.kind !== 'session' ||
    !('placement' in input) ||
    !('workspaceId' in input) ||
    input.workspaceId !== grant.workspaceId
  )
    return false;
  const placement = input.placement;
  if (
    !placement ||
    typeof placement !== 'object' ||
    !('mode' in placement) ||
    placement.mode !== 'host' ||
    !('target' in placement)
  )
    return false;
  const target = placement.target;
  if (
    !target ||
    typeof target !== 'object' ||
    !('hostId' in target) ||
    target.hostId !== grant.targetHostId ||
    !('networkId' in target) ||
    target.networkId !== grant.networkId
  )
    return false;
  if (operation === 'execution.probe')
    return 'name' in input && input.name === 'probe' && 'brief' in input && input.brief === 'probe';
  return (
    operation === 'execution.admit' &&
    'attemptId' in input &&
    input.attemptId === c.attemptId &&
    federationDigest(JSON.stringify(input), crypto) === c.actionDigest
  );
}

/** Only narrow the lifetime of an already verified request while an owner decision is pending.
 * Never authenticate a caller from these decoded fields. */
export function verifiedExecutionDeadline(request: Request, grant: FederationConsentGrant): number {
  try {
    const envelope = JSON.parse(request.headers.get('x-po-federation-envelope') ?? 'null');
    const jwt = request.headers.get('x-po-identity-token')?.split('.')[1];
    if (!jwt) return 0;
    const { exp } = JSON.parse(atob(jwt.replaceAll('-', '+').replaceAll('_', '/')));
    const expiresAt = envelope.payload.expiresAt;
    if (!Number.isSafeInteger(exp) || !Number.isSafeInteger(expiresAt)) return 0;
    return Math.min(expiresAt, exp * 1000, grant.expiresAt) - FEDERATION_FRESHNESS.clockSkew;
  } catch {
    return 0;
  }
}
