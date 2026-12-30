import type { PhoneSecureStore } from '../phoneAccount/type';

/** One team membership, as hosted Po Cloud lists it. */
export interface HostedTeam {
  readonly org: string;
  readonly name: string;
  readonly role: string;
}

/**
 * The signed-in person and the one team this device's session acts in. `org` is null until the session has a
 * usable team: `needsOrg` says whether to name the first one or choose among several.
 */
export interface HostedSession {
  readonly userId: string;
  readonly email: string;
  readonly name: string;
  readonly org: string | null;
  readonly orgName: string | null;
  readonly role: string | null;
  readonly needsOrg: 'create' | 'choose' | null;
  readonly orgs: readonly HostedTeam[];
}

export interface HostedWorkspace {
  readonly id: string;
  readonly name?: string;
}

/** `GET /api/auth/bootstrap` on hosted Po Cloud: where its auth and cloud API live, and who this device is. */
export interface HostedBootstrap {
  readonly kind: 'hosted';
  readonly issuer: string;
  readonly authBasePath: string;
  readonly cloudApiPrefix: string;
  readonly emailOtp: boolean;
  readonly session: HostedSession | null;
  readonly workspace: HostedWorkspace | null;
  /** Local recovery only, never taken from the wire. */
  readonly pendingOrgId?: string;
  readonly workspaces?: readonly HostedWorkspace[];
}

/** Platform capabilities the phone lends hosted sign-in. */
export interface HostedAccountHost {
  readonly secureStore: PhoneSecureStore;
  readonly fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** Synchronously fences cached host data before an account change. */
  readonly purgeSnapshots: () => void;
}
