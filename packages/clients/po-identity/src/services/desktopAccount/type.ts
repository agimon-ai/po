import type { Effect } from 'effect';

/** What Desktop keeps after sign-in. The cookie never leaves the main process except to the loopback proxy. */
export interface CloudAccountRecord {
  recordId?: string;
  subject?: string;
  cookie: string;
  org: string;
  issuer: string;
  email: string;
  /** The team's name when Desktop signed in; older records have none. */
  team?: string;
  /** False for an account-only sign-in server. Computer access still needs pairing. Absent reads as true. */
  cloud?: boolean;
}

export interface CloudAccountStatus {
  signedIn: boolean;
  verification:
    | 'live'
    | 'signed_out'
    | 'session_expired'
    | 'access_revoked'
    | 'identity_changed'
    | 'service_unavailable'
    | 'offline';
  orgs?: readonly { org: string; name: string }[];
  recovery?: { email: string; orgs: readonly { org: string; name: string }[] };
  verified: boolean;
  offline: boolean;
  email?: string;
  org?: string;
  team?: string;
  issuer?: string;
  /** Canonical user ID only after live verification, scoped to issuer. */
  subject?: string;
  /** From the issuer's bootstrap. False means this account offers no Po Cloud sessions. */
  cloud?: boolean;
}

/** Main-process-only handle for discarding a specific completed sign-in. */
export type CloudSignInTarget = Required<Pick<CloudAccountRecord, 'recordId' | 'issuer' | 'cookie'>>;
export type CloudSignInResult = CloudAccountStatus & { readonly target: CloudSignInTarget };

/**
 * Where the host keeps one opaque account value. Desktop encrypts it with the operating system;
 * a local browser host can keep it only in process memory. Unreadable means signed out.
 */
export interface CloudAccountStore {
  load(): Promise<string | undefined>;
  save(value: string): Promise<void>;
  clear(): Promise<void>;
  clearIfMatches?(expectedRecordId: string): Promise<boolean>;
}

/** The loopback presentation proxy and this launch's cloud key. */
export interface CloudProxy {
  url: string;
  cloudKey: string;
  /** False only during startup, before the presentation process can accept credentials. */
  ready?: () => boolean;
}

/** Runs a host-neutral Effect program with an optional abort signal. */
export type CloudAccountRunEffect = <A, E>(
  effect: Effect.Effect<A, E>,
  options?: { readonly signal?: AbortSignal },
) => Promise<A>;

export interface CloudAccountOptions {
  /** Resolved lazily so an unconfigured packaged build still starts and refuses only Po Cloud calls. */
  issuer: () => string;
  store: CloudAccountStore;
  /** Desktop can connect Po Cloud through its launch-key proxy. Absent means account-only, never attach a host. */
  proxy?: CloudProxy;
  /** Opens the sign-in page in the person's browser, where they are signed in to Po. */
  openBrowser: (url: string) => Promise<void>;
  fetch?: typeof fetch;
  clientMetadata?: () => string | undefined;
  onChanged?: () => void;
  /** Effect runner injected by the composition root for wait and bootstrap timeout effects. */
  runEffect: CloudAccountRunEffect;
}

/** What Desktop shows while the browser decides: the code to compare and the page to reopen. */
export interface CloudSignInStart {
  code: string;
  url: string;
  /** Epoch ms when the code stops working (RFC 8628 expires_in). */
  expiresAt?: number;
  /** The browser did not open; the code still works through `url`. */
  browserFailed?: boolean;
}

export interface OrgPluginPin {
  personalOwner?: string;
  org: string;
  name: string;
  version: string;
  sha256: string;
  integrity: string;
  size: number;
}

export type OrgPluginCloudStatus = 'agent-resources' | 'runtime-ready' | 'runtime-staging' | 'desktop-only' | 'ready';

export interface OrgPluginRelease extends OrgPluginPin {
  kind: 'agent' | 'runtime';
  uploader: string;
  removed: boolean;
  enabled: boolean;
  cloud: { status: 'ready' } | { status: Exclude<OrgPluginCloudStatus, 'ready'>; reason: string };
  compiledWasm?: readonly string[];
}

export interface CloudAccount {
  /** Starts "Sign in with Po" and opens the browser. Starting again replaces an unfinished sign-in. */
  signIn(): Promise<CloudSignInStart>;
  /**
   * Opens the pending sign-in page again, for a closed tab. With `code`, the next three calls act only on that
   * attempt: a replaced one rejects (cancel does nothing), so a stale caller never touches a newer sign-in.
   */
  openSignIn(code?: string): Promise<void>;
  /** Resolves signed in once the browser allows it; rejects when it is denied, expires or is cancelled. */
  waitForSignIn(code?: string): Promise<CloudSignInResult>;
  cancelSignIn(code?: string): Promise<void>;
  signOut(target?: CloudSignInTarget): Promise<CloudAccountStatus>;
  switchTeam?(org: string): Promise<CloudAccountStatus>;
  acceptIdentityChange?(org?: string): Promise<CloudAccountStatus>;
  status(): Promise<CloudAccountStatus>;
  /** Hands a stored account to the proxy at launch. */
  restore(): Promise<CloudAccountStatus>;
  /** Host-only catalog access. No session credentials are returned to callers. */
  listOrgPlugins(signal?: AbortSignal): Promise<{ origin: string; org: string; releases: OrgPluginRelease[] }>;
  uploadPersonalPlugin(
    archive: Uint8Array,
    kind: 'agent' | 'runtime',
    format: 'tgz' | 'zip',
    signal?: AbortSignal,
  ): Promise<OrgPluginRelease>;
  /** Returns only bytes that match the accepted release and currently signed-in org. */
  downloadOrgPlugin(origin: string, pin: OrgPluginPin, signal?: AbortSignal): Promise<Uint8Array>;
  /**
   * One Team page call (`TeamCall` from `@agimon-ai/po-identity/team`), sent with the stored session. The value comes
   * from the renderer, so anything but a Team route is refused. Leaving or deleting the team signs Desktop out.
   */
  team(call: unknown): Promise<unknown>;
  /** Sends the stored session only to its configured issuer. Returns a one-use pairing proof, never the cookie. */
  enrollmentRequest?(issuer: string, subject: string, path: string, body?: unknown): Promise<unknown>;
  pairingProof(request: unknown): Promise<{ proof: string; expiresAt: number }>;
}
