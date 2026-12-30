/**
 * The fixed host identity that namespaces Po Cloud ids in the cockpit stores. Desktop reaches one
 * Po Cloud org at a time through the loopback proxy, so one constant UUID is enough. It equals the web
 * contract's `PO_CLOUD_HOST_ID`, which plugins read; this copy keeps the server and service worker off
 * that bundle.
 */
export const CLOUD_HOST_ID = '00000000-0000-4000-8000-0000000c10d0';

/** The presentation proxy prefix for Po Cloud. Desktop adds its launch key; the proxy adds cookie and org. */
export const CLOUD_PROXY_PREFIX = '/hosts/cloud';

/** The page route that lists Po Cloud workspaces and sessions. */
export const CLOUD_PAGE_ROUTE = '/cloud';

/** Signed-in state Desktop reports. The session cookie never reaches the renderer. */
export interface CloudAccountStatus {
  signedIn: boolean;
  verification?:
    | 'live'
    | 'signed_out'
    | 'session_expired'
    | 'access_revoked'
    | 'identity_changed'
    | 'service_unavailable'
    | 'offline';
  recovery?: { email: string; orgs: readonly { org: string; name: string }[] };
  verified?: boolean;
  offline?: boolean;
  email?: string;
  org?: string;
  /** The team's name, for the account line. */
  team?: string;
  issuer?: string;
  subject?: string;
  /** False for an account-only sign-in server. Computer access still needs pairing. */
  cloud?: boolean;
}

/** The Desktop preload's Po Cloud bridge (`window.poDesktop.cloud`). */
export interface PoDesktopCloud {
  /**
   * Starts "Sign in with Po" and opens the browser; `code` is what the browser page should show. `browserFailed` means
   * the browser did not open and the code still works through `url`.
   */
  signIn: () => Promise<{ code: string; url: string; expiresAt?: number; browserFailed?: boolean }>;
  /** Opens the pending sign-in page again. With `code`, these three act only on that attempt; a replaced one rejects. */
  openSignIn: (code?: string) => Promise<void>;
  /** Resolves once the browser allows the sign-in; rejects when it is denied, expires or is cancelled. */
  waitForSignIn: (code?: string) => Promise<CloudAccountStatus>;
  cancelSignIn: (code?: string) => Promise<void>;
  signOut: () => Promise<CloudAccountStatus>;
  switchTeam?: (org: string) => Promise<CloudAccountStatus>;
  acceptIdentityChange?: (org?: string) => Promise<CloudAccountStatus>;
  status: () => Promise<CloudAccountStatus>;
  /** Calls `listener` after the account changes from any window or the startup restore; returns the unsubscribe. */
  onChange?: (listener: () => void) => () => void;
  /** Po Desktop only: one Team page call, sent by its main process with the session the renderer never sees. */
  team?: (call: unknown) => Promise<unknown>;
  /** Main-process issuer request only. It returns a destination-bound proof, never an account cookie. */
  pairingProof?: (request: unknown) => Promise<{ proof: string; expiresAt: number }>;
}

declare global {
  interface Window {
    /** Set by Po Desktop's preload, or by a self-hosted Worker's shell for its Cloud page (selfHostRuntime). */
    poDesktop?: { platform?: string; cloud?: PoDesktopCloud };
  }
}

/** Security gate shared by the browser and Desktop proxy. Never derive from user input. */
export const ACCOUNT_RELAY_ENABLED = false;
