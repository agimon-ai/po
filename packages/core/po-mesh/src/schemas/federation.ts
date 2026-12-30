import { requireCurrentScope } from '@agimon-ai/po-contract/serverContract';
import type { FederationOrgClaims, FederationValidity, SignedFederationEnvelope } from '@agimon-ai/po-web-security';

/** Missing generations are the original enrollment. Invalid values never acquire authority. */
export function federationEnrollmentGeneration(value: number | undefined): number {
  return value === undefined ? 1 : Number.isSafeInteger(value) && value > 0 ? value : 0;
}

/** C1: account identity is the pair, never an email address. */
export interface FederationPrincipal {
  issuer: string;
  subject: string;
}

/** JWT NumericDate values are seconds. JWT verification belongs to the issuer adapter. */
export interface IdentityTokenClaims extends Partial<FederationOrgClaims> {
  iss: string;
  sub: string;
  aud: string;
  org: string;
  org_role: 'owner' | 'admin' | 'member';
  cnf: { jkt: string };
  iat: number;
  exp: number;
  jti: string;
  /** Person-wide recovery epoch. Legacy tokens are epoch zero. */
  revocation_epoch?: number;
}

/** C2: minted only while the principal, membership, device and grant remain valid. */
export interface DelegatedTokenClaims extends IdentityTokenClaims {
  act: { hostId: string; enrollmentGeneration?: number };
  grant: string;
}

/** C3: the nonce is for durable replay admission, not write idempotency. */
export interface FederationRequest extends FederationValidity, FederationPrincipal {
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
}

/** C4: actingPrincipal is audit information, not an authorization source. */
export interface FederationHostRequest extends FederationRequest {
  callingHostId: string;
  grantId: string;
  delegatedTokenHash: string;
  actingPrincipal: FederationPrincipal;
}

export type FederationConstraint = string | number | boolean | null;

/** C5: owner-device consent, checked at the provider. Never re-delegable. */
export interface FederationGrant extends Partial<FederationOrgClaims>, FederationValidity, FederationPrincipal {
  grantId: string;
  /** Must equal the issuer's current person-wide epoch (legacy grants are zero). */
  revocationEpoch?: number;
  deviceKeyId: string;
  networkId: string;
  workspaceId: string;
  callingHostId: string;
  targetHostId: string;
  callingEnrollmentGeneration?: number;
  targetEnrollmentGeneration?: number;
  operations: string[];
  constraints: Record<string, FederationConstraint>;
  notBefore: number;
  redelegable: false;
}

/** C6: issuer signs membership; a locally pinned device signs each hub entry. */
export interface FederationRosterHost extends FederationValidity {
  hostId: string;
  enrollmentGeneration?: number;
  networkId: string;
  owner: FederationPrincipal;
  publicKey: string;
  endpoints: string[];
  voter: boolean;
  deviceKeyId: string;
}

export interface FederationRoster extends FederationValidity {
  /** Issuer-attested first voter, never reconstructed from later membership. */
  genesis?: { hostId: string; publicKey: string; enrollmentGeneration: number; epoch: number };
  networkId: string;
  epoch: number;
  members: { principal: FederationPrincipal; role: IdentityTokenClaims['org_role'] }[];
  hosts: SignedFederationEnvelope<FederationRosterHost, 'po/roster/v1'>[];
  changes: SignedFederationEnvelope<FederationRosterChange, 'po/roster/v1'>[];
  /** Set once the org is deleted: members and hosts are empty, and hubs unlink with `org-deleted`. */
  deletedAt?: number;
}

/** Each mutation carries its own owner or host signature, not just the coordinator's. */
export interface FederationRosterChange extends FederationValidity {
  enrollmentGeneration?: number;
  networkId: string;
  epoch: number;
  hostId: string;
  signerKeyId: string;
  change: { kind: 'voter'; voter: boolean } | { kind: 'evict' } | { kind: 'term'; term: number };
}

/** C7: directory advertisements do not authorize operations. */
export interface FederationCapabilities extends FederationValidity {
  hostId: string;
  networkId: string;
  packages: {
    name: string;
    version: string;
    contractFingerprint: string;
    operations: { scope: 'host' | 'workspace' | 'session'; names: string[] }[];
  }[];
  templates: { id: string; fingerprint: string }[];
  /** C7 presentation inventory. Absence on older hosts admits no remote plugin code. */
  webPlugins?: { packageName: string; pluginId: string; fingerprint: string }[];
}

export type FederationOperationScope = FederationCapabilities['packages'][number]['operations'][number]['scope'];
/** Server scopes admitted in federation operation declarations. */
export const FEDERATION_OPERATION_SCOPES: readonly string[] = ['host', 'workspace', 'session'];

/** Validates operation scopes after signature checks, without translating retired vocabulary. */
export function normalizeFederationOperations<T extends { scope: string }>(
  operations: readonly T[],
): (Omit<T, 'scope'> & { scope: FederationOperationScope })[] {
  return operations.map((row) => ({
    ...row,
    scope: requireCurrentScope(row.scope) as FederationOperationScope,
  }));
}

/** Effective provider set row. Listing never authorizes; providers check C3/C4 and C5. */
export interface FederationProvider {
  hostId: string;
  packageName: string;
  version: string;
  operations: { scope: 'host' | 'workspace' | 'session'; names: string[] }[];
  provenance: 'local' | 'own' | 'consented';
  status: 'available' | 'unavailable';
  reason?: 'manifest-missing' | 'manifest-expired' | 'consent-expired' | 'roster-stale' | 'host-removed';
  expiresAt?: number;
}

/** Home-host record: the workspace owner approved one provider host for one package. */
export interface FederationProviderConsent {
  workspaceId: string;
  providerHostId: string;
  packageName: string;
  owner: FederationPrincipal;
  /** Owner-device-signed C5 grants, one read set and one write set, targeting the provider. */
  grants: FederationEnvelope<'po/grant/v1'>[];
  createdAt: number;
  /** Minimum grant expiry in milliseconds. */
  expiresAt: number;
}

/** Read-only operation names shared by consent signing and validation. */
export const READ_OPERATION_NAMES = ['list', 'get', 'history'] as const;

export function splitConsentOperations(names: string[]): { read: string[]; write: string[] } {
  const sorted = [...new Set(names)].sort();
  const isRead = (name: string) => (READ_OPERATION_NAMES as readonly string[]).includes(name.split('.').at(-1) ?? name);
  return { read: sorted.filter(isRead), write: sorted.filter((name) => !isRead(name)) };
}

/** A consent candidate is not yet an effective provider and carries no authority. */
export interface FederationConsentCandidate {
  hostId: string;
  packageName: string;
  version: string;
  operations: string[];
  manifestExpiresAt: number;
}

/** C8: plugins supply concrete input/output types. Writes must name their home. */
export interface FederationOperation<Operation extends string, Input> {
  operation: Operation;
  destinationHostId: string;
  workspaceId?: string;
  input: Input;
}

export type CalendarFederationOperation = 'list' | 'get' | 'create' | 'update' | 'action' | 'history' | 'fire';
export interface FederationRecordReference {
  hostId: string;
  recordId: string;
}
export type FederationPartialResult<Item> = {
  hostId: string;
  fetchedAt: number;
} & ({ status: 'ok'; items: Item[] } | { status: 'unavailable' | 'denied' | 'error'; items: []; message?: string });

/** C8 `fire`: a record home asks the destination workspace home to admit one occurrence. */
export interface FederationFireRequest {
  record: FederationRecordReference;
  occurrenceId: string;
  /** The admitting host. A receiver refuses a request naming another host. */
  destinationHostId: string;
  workspaceId: string;
  /** An existing session to prompt. Omitted starts a new unattended session in `cwd`. */
  sessionId?: string;
  cwd?: string;
  title: string;
  prompt: string;
  /** `federationDigest` of the canonical action fields. Admission key with occurrence and destination. */
  actionDigest: string;
}
/** Admission is not completion: the receipt says the prompt was queued, not that it succeeded. */
export interface FederationFireReceipt {
  receiptId: string;
  /** False when this (occurrenceId, destination, actionDigest) was admitted before; the first receipt returns. */
  firstAdmission: boolean;
  admittedAt: number;
  sessionId: string;
}
export type FederationFireOutcome =
  | { ok: true; receipt: FederationFireReceipt }
  | { ok: false; reason: 'grant-expired' | 'denied' | 'unavailable' | 'error'; retryable: boolean; message?: string };

/**
 * scope service a host binds to turn the owned-host Calendar pair on: the host's signed transport, roster and
 * pair grants. Unbound means off, which is the default. The Calendar package owns the typed shape.
 */
export const PO_CALENDAR_HOST_PAIR_SERVICE = 'po/calendar-host-pair';

/** scope service a host binds once it can sign host requests. Absent: cross-host work is unavailable. */
export const PO_FEDERATION_CLIENT_SERVICE = 'po/federation-client';
export interface PoFederationClient {
  /** This host's network host id, undefined until the host joins a network. */
  hostId(): string | undefined;
  /** Stores the device-signed unattended grant that later fires present. */
  saveGrant(workId: string, grant: FederationEnvelope<'po/grant/v1'>): Promise<void>;
  fire(workId: string, request: FederationFireRequest): Promise<FederationFireOutcome>;
  /** Value-free lane advertisements from saved Calendar grants, never inferred from sign-in. */
  calendarAuthorities?(): Promise<
    { workId: string; workspaceId: string; securityScope: string; setupDigest: string }[]
  >;
  /** Proof-bound central Calendar transport. The saved grant supplies issuer, org and destination. */
  calendarCall?(
    request: { workspaceId: string; method: string; owner: unknown; args: unknown[]; actionChecked?: boolean },
    workId: string,
  ): Promise<unknown>;
  calendarWorker?(
    request: { operation: 'receive' | 'start' | 'settle' | 'reconcile'; input: unknown },
    workId: string,
  ): Promise<unknown>;
  /** The account that claimed this host, undefined until a phone links it. Its events belong to that person. */
  owner?(): FederationPrincipal | undefined;
}

/**
 * Answer to an account or org deletion. Access stops at `deletedAt` at the issuer and on Cloud; Cloud
 * workspace purge starts at once and finishes by `purgeDueAt` (`FEDERATION_FRESHNESS.accountPurge`).
 */
export interface FederationDeletionReceipt {
  deletedAt: number;
  purgeDueAt: number;
}

/** A hub tells the grant's holder that federated work stopped until the grant is renewed. */
export interface FederationWorkPaused {
  type: 'po/federation/work-paused';
  workId: string;
  grantId: string;
  reason: 'refresh-refused' | 'grant-expired';
}
/** Why a hub dropped its account and network authority. Local data always stays. */
export type FederationHubUnlinkReason = 'owner-request' | 'account-deleted' | 'org-deleted' | 'host-removed';

/** C9: CFT only. Receivers persist the greatest accepted term per network. */
export interface FederationFencingToken {
  networkId: string;
  term: number;
}
export interface FederationVote extends FederationValidity, FederationFencingToken {
  candidateHostId: string;
  rosterEpoch: number;
  priority: number;
  voterHostId: string;
}
export interface FederationLease extends FederationValidity, FederationFencingToken {
  candidateHostId: string;
  rosterEpoch: number;
  priority: number;
  votes: SignedFederationEnvelope<FederationVote, 'po/vote/v1'>[];
}

/** C10: sign-in alone does not enroll a device. */
export interface FederationDeviceApproval extends FederationValidity, FederationPrincipal {
  newDeviceKey: string;
  newDeviceKeyId: string;
  approverDeviceKeyId: string;
  networkId: string;
}
export interface FederationHubEnrollment extends FederationValidity, FederationPrincipal {
  enrollmentGeneration?: number;
  hostId: string;
  hostPublicKey: string;
  deviceKeyId: string;
  devicePublicKey: string;
  pairingId: string;
  pairedAt: number;
}
export interface FederationHubClaim extends FederationValidity, FederationPrincipal {
  enrollmentGeneration?: number;
  hostId: string;
  hostPublicKey: string;
  /** Absent when the person claims the hub before any network exists. */
  networkId?: string;
  deviceKeyId: string;
  enrollment: SignedFederationEnvelope<FederationHubEnrollment, 'po/hub-enrollment/v1'>;
}

/** A pinned device authorizes one issuer-held discovery visibility change. */
export interface FederationHostVisibility extends FederationValidity, FederationPrincipal {
  networkId: string;
  hostId: string;
  enrollmentGeneration: number;
  deviceKeyId: string;
  visibility: 'org' | 'member';
  nonce: string;
}

/** Account-wide removal, distinct from phone-local forget. All enrollments are named exactly. */
export interface FederationHubRemoval extends FederationValidity, FederationPrincipal {
  hostId: string;
  hostPublicKey: string;
  enrollmentGeneration?: number;
  deviceKeyId: string;
  nonce: string;
  changes: SignedFederationEnvelope<FederationRosterChange, 'po/roster/v1'>[];
}

/** Terminal, durable evidence. Only this receipt can authorize returning-hub cleanup. */
export interface FederationHubRemovalReceipt extends FederationValidity {
  removal: SignedFederationEnvelope<FederationHubRemoval, 'po/hub-removal/v1'>;
  removedAt: number;
  voterChange: 'pending-quorum' | 'not-required';
}

export interface FederationContracts {
  'po/request/v1': FederationRequest;
  'po/host-request/v1': FederationHostRequest;
  'po/grant/v1': FederationGrant;
  'po/roster/v1': FederationRoster | FederationRosterHost | FederationRosterChange;
  'po/capabilities/v1': FederationCapabilities;
  'po/vote/v1': FederationVote;
  'po/lease/v1': FederationLease;
  'po/device-approval/v1': FederationDeviceApproval;
  'po/hub-enrollment/v1': FederationHubEnrollment;
  'po/hub-claim/v1': FederationHubClaim;
  'po/host-visibility/v1': FederationHostVisibility;
  'po/hub-removal/v1': FederationHubRemoval;
  'po/hub-removal-receipt/v1': FederationHubRemovalReceipt;
}

export type FederationEnvelope<Tag extends keyof FederationContracts> = SignedFederationEnvelope<
  FederationContracts[Tag],
  Tag
>;
