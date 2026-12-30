import type { SignedFederationEnvelope } from '../../types/federation';
import type { FederationIssuerPin } from '../federationVerifier/type';

export interface FederationDeviceKeyProof {
  issuer: string;
  hostId: string;
  keyId: string;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
}
export interface FederationDeviceKeyResponse {
  keyId: string;
  issuer: string;
  subject: string;
  publicKey: string;
  revoked: boolean;
  revocationEpoch: number;
  trust: 'tofu' | 'approved' | 'hub' | 'recovered' | 'org-admin';
  organizationId: string | null;
}

/** Published /api/auth/revocations row, milliseconds except for the sequence. */
export interface FederationRevocation {
  sequence: number;
  subject: string;
  deviceId: string | null;
  createdAt: number;
  epoch: number | null;
}
export interface FederationFeedState {
  cursor: number;
  records: FederationRevocation[];
  syncedAt?: number;
}
export interface FederationIssuerHttpPorts {
  fetch: typeof fetch;
  now(): number;
  /** Host-enrolled key signs the lookup. Its nonce must be fresh for each call. */
  deviceKeyProof?(
    issuer: string,
    keyId: string,
  ): Promise<SignedFederationEnvelope<FederationDeviceKeyProof, 'po/host-request/v1'>>;
  /** Only locally pinned issuer origins can be contacted. */
  issuer(issuer: string): Promise<FederationIssuerPin | undefined>;
  feed(issuer: string): Promise<FederationFeedState>;
  saveFeed(issuer: string, state: FederationFeedState): Promise<void>;
}
