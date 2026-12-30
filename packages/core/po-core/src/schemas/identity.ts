import type { FederationEnvelope, FederationGrant } from '@agimon-ai/po-mesh/federation';
import type { FederationOrgClaims, SignedFederationEnvelope } from '@agimon-ai/po-web-security';

/** Wire shapes shared by the Po auth server and its clients. */

export const IDENTITY_DEVICE_KEY_PATH = '/api/auth/device-key';
export const AUTH_PAIRING_PROOF_PATH = '/api/auth/pairing-proof';

/** Identifies one pending host-approved pairing. It is never a computer-access credential. */
export interface AuthPairingRequest {
  requestId: string;
  hostPublicKey: string;
}

/** Derived by the sign-in server, never from the person's pairing request fields. */
export interface AuthPairingIdentity {
  issuer: string;
  subject: string;
  org: string;
}

/** Short-lived, single-use host proof, signed by the previously claimed hub key. */
export interface IdentityDeviceKeyRequest {
  proof: SignedFederationEnvelope<
    {
      issuer: string;
      hostId: string;
      keyId: string;
      issuedAt: number;
      expiresAt: number;
      nonce: string;
    },
    'po/host-request/v1'
  >;
}
export interface IdentityDeviceKeyResponse {
  keyId: string;
  issuer: string;
  subject: string;
  publicKey: string;
  revoked: boolean;
  revocationEpoch: number;
  trust: IdentityDeviceSummary['trust'];
  organizationId: string | null;
}

/** Millisecond proof times. Sign identityProofFields with po/identity-mint/v1. */
export interface IdentityProof {
  deviceId: string;
  org: string;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
  signature: string;
  publicKey?: string;
  assurance?: 'hardware' | 'software';
  name?: string;
  model?: string;
  targetDeviceId?: string;
  grant?: SignedFederationEnvelope<FederationGrant, 'po/grant/v1'>;
}

export function identityProofFields(issuer: string, subject: string, action: string, proof: IdentityProof): string[] {
  return [
    issuer,
    subject,
    action,
    proof.deviceId,
    proof.org,
    String(proof.issuedAt),
    String(proof.expiresAt),
    proof.nonce,
    proof.publicKey ?? '',
    proof.targetDeviceId ?? '',
    JSON.stringify(proof.grant ?? null),
    ...(proof.assurance === undefined ? [] : ['assurance', proof.assurance]),
    ...(proof.name === undefined ? [] : ['name', proof.name]),
    ...(proof.model === undefined ? [] : ['model', proof.model]),
  ];
}

export interface DeviceEnrollmentRequest extends IdentityProof {
  approval?: FederationEnvelope<'po/device-approval/v1'>;
  hubEnrollment?: FederationEnvelope<'po/hub-enrollment/v1'>;
}
export interface DeviceEnrollmentResponse {
  deviceId: string;
  trust: 'tofu' | 'approved' | 'hub' | 'recovered' | 'org-admin';
  /** Returned only by the first-device ceremony. Never retrievable. */
  recoveryCode?: string;
  organizationId?: string;
}
/** New key proof, action recover-code or recover-start. Requires a person session. */
export interface DeviceRecoveryRequest {
  proof: IdentityProof;
  recoveryCode?: string;
}
export interface DeviceRecoveryPending {
  recoveryId: string;
  deviceId: string;
  dueAt: number;
  status: 'waiting';
}
/** Email bearer cancellation, or same-person trusted proof (action cancel-recovery, targetDeviceId = recoveryId). */
export type DeviceRecoveryCancelRequest = { cancelToken: string } | { proof: IdentityProof };
/** New device must be signed in when starting this request. Admin signs action admin-approve,
 * with targetDeviceId = recoveryId and org = the limiting organization. */
export interface DeviceAdminApprovalRequest {
  proof: IdentityProof;
}
export interface IdentityDeviceSummary {
  name: string | null;
  model: string | null;
  lastActiveAt: number | null;
  deviceId: string;
  publicKey: string;
  trust: DeviceEnrollmentResponse['trust'];
  organizationId: string | null;
  revoked: boolean;
  /** Client report, not attestation. Null for legacy enrollment. */
  assurance: 'hardware' | 'software' | null;
  revocationEpoch: number;
}

export interface DeviceApprovalRequest {
  proof: IdentityProof;
}
export interface DeviceApprovalChallenge {
  code: string;
  expiresAt: number;
}
export interface DeviceApprovalStatus {
  name: string | null;
  model: string | null;
  requestedAt: number | null;
  status: 'pending' | 'approved' | 'rejected';
  deviceId: string;
  publicKey: string;
  org: string;
  expiresAt: number;
  approval?: FederationEnvelope<'po/device-approval/v1'>;
}
/** Trusted same-person proof, action approval-reject, targeting the pending deviceId. */
export interface DeviceApprovalReject {
  code: string;
  proof: IdentityProof;
}
export interface DeviceRecoveryRotation {
  recoveryCode: string;
  createdAt: number;
}
export interface IdentityProviders {
  providers: string[];
  emailOtp: boolean;
  /** From the bootstrap's `cloud`. Absent reads as true. */
  cloud?: boolean;
}
export interface DeviceApprovalSubmit {
  code: string;
  approval: FederationEnvelope<'po/device-approval/v1'>;
}

export interface IdentityDeviceStatus {
  orgClaims?: (FederationOrgClaims & { organizationId: string })[];
  hasEnrolled: boolean;
  devices: IdentityDeviceSummary[];
  pendingRecovery?: DeviceRecoveryPending;
  recoveryCodeCreatedAt: number | null;
}
export interface HubClaimRequest {
  claim: FederationEnvelope<'po/hub-claim/v1'>;
}

/** Where an identity home serves sign-in. Every host uses this one path. */
export const AUTH_BASE_PATH = '/api/auth';
/** `GET` it before and after sign-in: what this host offers, and who the caller is. */
export const AUTH_BOOTSTRAP_PATH = '/api/auth/bootstrap';

/** One team membership of the signed-in person. */
export interface AuthTeam {
  org: string;
  name: string;
  role: string;
}

/**
 * The signed-in person and the one team this session acts in. `org` is null until the session has a usable team:
 * `needsOrg` says whether to name the first one or choose among several. A session never guesses between teams.
 */
export interface AuthSession {
  userId: string;
  email: string;
  name: string;
  org: string | null;
  orgName: string | null;
  role: string | null;
  needsOrg: 'create' | 'choose' | null;
  orgs: AuthTeam[];
}

export interface AuthMethods {
  emailPassword: boolean;
  magicLink: boolean;
  emailOtp: boolean;
  /**
   * Whether the server can send mail. False means no email links, codes or public password sign-up, so a client
   * points the owner at setting up mail or a social provider. A server from before this field leaves it out: read
   * that as true.
   */
  emailConfigured?: boolean;
  deviceSignIn: boolean;
  /** Configured social providers, such as `google` or `github`. */
  providers: string[];
}

/** The identity home's answer at AUTH_BOOTSTRAP_PATH. A host may add its own fields beside these. */
export interface AuthBootstrap {
  version: 1;
  issuer: string;
  authBasePath: string;
  methods: AuthMethods;
  session: AuthSession | null;
  /**
   * Whether this server also runs Po Cloud for the people it signs in. A server from before this field leaves it
   * out: read that as true, which is what every client assumed.
   */
  cloud?: boolean;
}
