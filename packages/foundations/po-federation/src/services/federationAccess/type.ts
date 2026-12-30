import type {
  FederationEnvelope,
  FederationPrincipal,
  FederationProvider,
  FederationProviderConsent,
  FederationCapabilities,
  FederationWorkPaused,
} from '@agimon-ai/po-core';
import type { PoSqliteService } from '@agimon-ai/po-core/platform';
import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';
import type {
  FederationCaller,
  FederationConsentGrant,
  WebSecurityCryptoInput,
} from '@agimon-ai/po-web-security/deviceProof';

export type { FederationWorkPaused };
/** The hub's trust store as the boundary reads it; the remote gateway's hub device trust implements it. */
export interface HubFederationTrust {
  /** The hub's pinned owner, when this host's enrollment is current. */
  owner(): FederationPrincipal | undefined;
  issuer(issuer: string): NonNullable<HubTrustState['issuers']>[number] | undefined;
  saveIssuer(value: import('@agimon-ai/po-web-security/deviceProof').FederationIssuerPin): Promise<boolean>;
  pinnedDevice(person: FederationPrincipal, deviceKeyId: string): HubDevicePin | undefined;
  canControl(person: FederationPrincipal, deviceKeyId: string): Promise<boolean>;
}
/** A device the hub owner pinned, by QR or approval. */
export interface HubDevicePin {
  person: FederationPrincipal;
  deviceKeyId: string;
  publicKey: string;
  revocationEpoch: number;
  source: 'qr' | 'approval';
  pairingId?: string;
  trustedDeviceId?: string;
}
/** The hub's durable trust record: its enrollment, owner, issuer pins and device pins. */
export interface HubTrustState {
  enrollmentGeneration?: number;
  removedEnrollments?: { issuer: string; subject: string; generation: number }[];
  hostId?: string;
  publicKey?: string;
  owner?: FederationPrincipal;
  unlinkedOwner?: FederationPrincipal;
  ownerNetworkId?: string;
  issuers?: (import('@agimon-ai/po-web-security/deviceProof').FederationIssuerPin & { rosterPublicKey?: string })[];
  pins: HubDevicePin[];
  usedProofs: string[];
}
export type FederationDatabase = ScopedPoDbNamespace | Awaited<ReturnType<PoSqliteService['open']>>;
export type FederationWorkspacePermission = 'view' | 'edit' | 'run';
export interface FederationGrantWork {
  workId: string;
  grant: FederationEnvelope<'po/grant/v1'>;
  paused: boolean;
  delegatedToken?: string;
  tokenExpiresAt?: number;
}
export interface FederationRefreshPorts {
  now(): number;
  current?(grant: FederationEnvelope<'po/grant/v1'>): boolean | Promise<boolean>;
  /** Issuer rechecks current membership, device revocation and exact grant epoch. */
  refresh(grant: FederationEnvelope<'po/grant/v1'>): Promise<{ token: string; expiresAt: number } | undefined>;
  emit(event: FederationWorkPaused): void;
}
export interface FederationHomeAccess {
  share(workspaceId: string, person: FederationPrincipal, permissions: FederationWorkspacePermission[]): Promise<void>;
  consent(workspaceId: string, person: FederationPrincipal, callingHostId: string, operations: string[]): Promise<void>;
  permits(
    caller: FederationCaller,
    workspaceId: string,
    permission: FederationWorkspacePermission,
    operation: string,
    grant?: FederationConsentGrant,
  ): Promise<boolean>;
}

export interface HubFederationPlatform {
  readonly crypto: WebSecurityCryptoInput;
  execution?(
    request: Request,
    caller: FederationCaller,
    host: { networkId: string; hostId: string },
    workspaceId: string,
    consent: () => Promise<boolean>,
  ): Promise<Response>;
  /** Borrow the migrated authority without taking ownership of its lifetime. */
  openAuthority?: (file: string) => Promise<ScopedPoDbNamespace>;
  sqlite: PoSqliteService;
  /**
   * The team the host's owner owns at the sign-in server running on this host: `loading` while it cannot be named,
   * undefined when the owner signed in somewhere else or no sign-in server runs here.
   */
  team?: (
    owner: import('@agimon-ai/po-core').FederationPrincipal,
  ) => import('@agimon-ai/po-core/packageApi').HostTeam | 'loading' | undefined;
  /**
   * A person's global settings, read from the sign-in server running on this host. `left` when they are no longer
   * on `org`, undefined when they signed in somewhere else or no sign-in server runs here.
   */
  memberSettings?: (
    person: import('@agimon-ai/po-core').FederationPrincipal,
    org: string,
  ) => Promise<{ yaml: string } | 'left' | undefined>;
  /** Runs after a person's settings grant was saved, so their settings are read now and not at the next refresh. */
  settingsGranted?(): void;
  fetch: typeof fetch;
  publicKey(): string | undefined;
  attest(
    tag: 'po/hub-enrollment/v1' | 'po/host-request/v1' | 'po/capabilities/v1',
    fields: readonly string[],
  ): string | undefined;
  workspaceExists?(workspaceId: string): boolean | Promise<boolean>;
  admitFire?(request: import('@agimon-ai/po-core').FederationFireRequest): Promise<string>;
  refreshGrant?: FederationRefreshPorts['refresh'];
  emitPaused?(event: FederationWorkPaused): void;
  validateProviderGrants?(
    grants: import('@agimon-ai/po-core').FederationGrant[],
    packageName: string,
    allowlist: string[],
  ): { ok: true; expiresAt: number } | { ok: false; error: string };
  resolve(request: Request): Promise<{ workspaceId: string; sessionId?: string; operation: string } | undefined>;
  /** Hands one host-verified request to this host's own plugin API. Absent: owned-host Calendar pairs are refused. */
  forwardPlugin?(request: Request): Promise<Response>;
  network?(ports: {
    hostId: string;
    databaseFile: string;
    state(): HubTrustState;
    verify(request: Request): Promise<unknown>;
    /** Dedicated C4 session snapshot. parentGeneration is the local session creation timestamp in ms. */
    discoverDirectory?(
      hostId: string,
      request: {
        sessionId: string;
        parentGeneration: number;
        input: { kind: 'sessions'; workspaceId: string; groupIds: string[] };
      },
      signal: AbortSignal,
    ): Promise<unknown>;
    /** In-process delivery after C3/C4 verification consumed the nonce. */
    prepareNetwork?(request: Request): Promise<((signal: AbortSignal) => Promise<Response>) | undefined>;
    unlink: (reason: import('@agimon-ai/po-core').FederationHubUnlinkReason) => Promise<void>;
    acceptRemovalReceipt?(input: unknown): Promise<boolean>;
    removedHosts?(hosts: { hostId: string; generation: number }[]): Promise<void>;
    /** Tailcat between same-owner hosts. Absent when this host runs none. */
    tailcat?: FederationTailcatPeers;
  }): Promise<{
    candidates?(
      workspaceId: string,
      owner: FederationPrincipal,
      consents: readonly FederationProviderConsent[],
    ): Promise<import('@agimon-ai/po-core').FederationConsentCandidate[]>;
    providers?(
      workspaceId: string,
      owner: FederationPrincipal,
      consents: readonly FederationProviderConsent[],
    ): Promise<FederationProvider[]>;
    directoryResponse?(callerHost: string, input: unknown): Response;
    manifest?(hostId: string): Promise<FederationCapabilities | undefined>;
    rosterHostIds?(): readonly string[];
    /** The current, issuer-verified roster with each host's owner, or undefined when it is stale. `expiresAt` in ms. */
    roster?():
      | {
          hosts: { hostId: string; owner: FederationPrincipal; enrollmentGeneration?: number }[];
          expiresAt: number;
        }
      | undefined;
    peer?: unknown;
    hostRequests?: Omit<import('@agimon-ai/po-core/modelGateway').HostRequests, 'machineName'>;
    /** One signed host request to the account's cloud host. Answers the JSON, or `undefined` when it can't be reached. */
    accountCall?(operation: string, input: unknown, grant?: unknown): Promise<unknown>;
    acceptRelay?(socket: import('@agimon-ai/po-core/packageApi').PoApiSocket, url: URL): Promise<void>;
    transport?: {
      request(
        destination: { networkId: string; hostId: string },
        request: { url: string; method: string; headers: [string, string][]; body?: string },
        signal: AbortSignal,
      ): Promise<Response>;
    };
    /** A linked host's https origins in roster order; dialers try them in turn. */
    endpoints?(hostId: string): string[];
    hostKey(hostId: string): string | undefined;
    hostEnrollmentGeneration?(hostId: string): number | undefined;
    request(request: Request): Promise<Response | undefined>;
    unlink?(): Promise<void>;
    close(): Promise<void>;
  }>;
}

/**
 * Tailcat links to same-owner peer hosts. Addresses are dial secrets held in memory: they never reach the roster,
 * a log or a file. A peer's own allowlist and Po's envelopes still decide every request.
 */
export interface FederationTailcatPeers {
  /** This host's client `nodekey:` that peers allowlist, or undefined when no tailcat binary is installed. */
  nodeKey(): Promise<string | undefined>;
  /** The loopback origin of a live forward to this peer; dialers try it before the peer's https endpoints. */
  origin(hostId: string): string | undefined;
  /** Starts, or restarts on a changed address, the forward to this peer. */
  connect(hostId: string, address: string): Promise<boolean>;
  /** Allows a verified same-owner peer's key on this host's Tailcat listener; answers this host's address. */
  admit(hostId: string, nodeKey: string): string | undefined;
  /** Drops forwards and allowlisted keys for every peer not listed. */
  retain(hostIds: ReadonlySet<string>): void;
}

export interface HubFederationBoundaryPorts {
  readonly crypto: WebSecurityCryptoInput;
  database: FederationDatabase;
  accountDeleted?(): Promise<void>;
  trust: HubFederationTrust;
  hostId: string;
  now(): number;
  fetch: typeof fetch;
  deviceKeyProof?: import('@agimon-ai/po-web-security/deviceProof').FederationIssuerHttpPorts['deviceKeyProof'];
  hostKey: import('@agimon-ai/po-web-security/deviceProof').FederationVerifierPorts['hostKey'];
  hostEnrollmentGeneration?: import('@agimon-ai/po-web-security/deviceProof').FederationVerifierPorts['hostEnrollmentGeneration'];
  authorize: import('@agimon-ai/po-web-security/deviceProof').FederationVerifierPorts['authorize'];
  /** Derive scope and operation from the destination route, never from the envelope. */
  resolve(
    request: Request,
  ): Promise<
    | Omit<
        import('@agimon-ai/po-web-security/deviceProof').FederationVerifyInput,
        'token' | 'envelope' | 'grant' | 'body' | 'method' | 'canonicalTarget'
      >
    | undefined
  >;
}
