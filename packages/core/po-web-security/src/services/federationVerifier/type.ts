import type { FederationOrgClaims, FederationValidity, SignedFederationEnvelope } from '../../types/federation';
import type { WebSecurityCryptoInput } from '../hostBindings';

export interface FederationPrincipal {
  issuer: string;
  subject: string;
}
export interface FederationCaller extends Partial<FederationOrgClaims> {
  principal: FederationPrincipal;
  org: string;
  device: { keyId: string };
  via?: { callingHostId: string; grantId: string };
}
export interface FederationTokenClaims extends Partial<FederationOrgClaims> {
  iss: string;
  sub: string;
  aud: string;
  org: string;
  org_role: 'owner' | 'admin' | 'member';
  cnf: { jkt: string };
  iat: number;
  exp: number;
  nbf?: number;
  jti: string;
  revocation_epoch?: number;
  act?: { hostId: string; enrollmentGeneration?: number };
  grant?: string;
}
export interface FederationRequestProof extends FederationValidity, FederationPrincipal {
  tokenHash: string;
  deviceKeyId: string;
  destinationHostId: string;
  networkId: string;
  workspaceId: string;
  sessionId?: string;
  method: string;
  canonicalTarget: string;
  bodyDigest: string;
  nonce: string;
  idempotencyKey?: string;
  callingHostId?: string;
  grantId?: string;
  delegatedTokenHash?: string;
  actingPrincipal?: FederationPrincipal;
}
export interface FederationConsentGrant extends Partial<FederationOrgClaims>, FederationValidity, FederationPrincipal {
  grantId: string;
  revocationEpoch?: number;
  deviceKeyId: string;
  networkId: string;
  workspaceId: string;
  callingHostId: string;
  targetHostId: string;
  callingEnrollmentGeneration?: number;
  targetEnrollmentGeneration?: number;
  operations: string[];
  constraints: Record<string, string | number | boolean | null>;
  notBefore: number;
  redelegable: false;
}
/** Atomic insert-if-absent. Never evict live nonces to bound storage. Times are milliseconds. */
export interface FederationReplayStore {
  admit(scope: string, nonce: string, expiresAt: number, now: number): Promise<boolean>;
}
export interface FederationJwk {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
  kid: string;
  alg?: 'ES256';
  use?: 'sig';
}
/** Persist this record only after a local claim or authenticated network join. */
export interface FederationIssuerPin {
  issuer: string;
  jwks: { keys: FederationJwk[] };
  /** Missing timestamps from older pins are stale. Milliseconds since epoch. */
  fetchedAt?: number;
}
export interface FederationAuthority extends Partial<FederationOrgClaims> {
  /** Current feed state. Adapter must fail closed when it cannot establish authority. */
  deviceRevoked: boolean;
  revocationEpoch: number;
  devicePublicKey: string;
  trust?: 'tofu' | 'approved' | 'hub' | 'recovered' | 'org-admin';
  organizationId?: string | null;
}
export interface FederationVerifierPorts {
  readonly crypto: WebSecurityCryptoInput;
  requireOrgClaims?: boolean;
  hostId: string;
  now(): number;
  replay: FederationReplayStore;
  issuer(issuer: string): Promise<FederationIssuerPin | undefined>;
  /** Fixed same-origin path, redirects MUST be refused by the adapter. No token URL is used. */
  fetchJwks(origin: string): Promise<FederationIssuerPin['jwks']>;
  saveIssuer(pin: FederationIssuerPin): Promise<void>;
  authority(principal: FederationPrincipal, org: string, deviceKeyId: string): Promise<FederationAuthority | undefined>;
  hostKey(hostId: string, networkId: string): Promise<string | undefined>;
  /** Missing adapter means legacy generation 1. An unavailable current enrollment refuses access. */
  hostEnrollmentGeneration?(hostId: string, networkId: string): Promise<number | undefined>;
  /** Home-host workspace ACL, provider consent and grant constraints are checked here. */
  authorize(
    caller: FederationCaller,
    input: Omit<FederationVerifyInput, 'body'>,
    grant?: FederationConsentGrant,
  ): Promise<boolean>;
}
export interface FederationVerifyInput {
  token: string;
  envelope: SignedFederationEnvelope<FederationRequestProof, 'po/request/v1' | 'po/host-request/v1'>;
  grant?: SignedFederationEnvelope<FederationConsentGrant, 'po/grant/v1'>;
  networkId: string;
  org: string;
  workspaceId: string;
  sessionId?: string;
  method: string;
  canonicalTarget: string;
  body: string;
  operation: string;
}
