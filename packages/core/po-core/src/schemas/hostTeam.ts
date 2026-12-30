import type { AuthPairingIdentity, AuthPairingRequest } from './identity';
import { defineServiceContract } from './serverScope';

export const PO_HOST_TEAM_SERVICE = 'po/host-team';

export interface PoHostTeamRoster {
  readonly org: string;
  readonly members: readonly { readonly subject: string; readonly role: string; readonly orgIncarnation?: number }[];
}

/** The sign-in server running on this host, as the host asks it who is on its owner's team. */
export interface PoHostTeamSource {
  /** The issuer the sign-in server signs as. A team counts only when the host's owner signed in there. */
  readonly issuer: string;
  /**
   * The one team `owner` owns, with everyone on it right now. Undefined when they own none, `several` when they
   * own more than one: a host serves one team and never picks.
   */
  team(owner: string): Promise<PoHostTeamRoster | 'several' | undefined>;
  /** The global settings `subject` keeps as a member of `org`. Undefined when they are not on it. */
  settings?(subject: string, org: string): Promise<{ yaml: string } | undefined>;
  /** Consumes this issuer's one-use proof for exactly one pending pairing and pinned host. Never grants owner access. */
  pairingAccount?(proof: string, request: AuthPairingRequest): Promise<AuthPairingIdentity | undefined>;
}

/** One line of the host's audit log. It names who, what and the outcome, never a token or what was typed. */
export interface PoAuditEntry {
  /** The person, when the caller is a named teammate or the owner away from the computer. */
  readonly actor?: { readonly issuer: string; readonly subject: string; readonly org: string };
  /** The paired device the request came through, when it came through one. */
  readonly device?: string;
  /** What was attempted, such as `PUT session access` or an HTTP method. */
  readonly action: string;
  /** The path or id acted on, without its query. */
  readonly resource: string;
  readonly outcome: 'allowed' | 'denied' | 'failed';
}

/** Where the sign-in server tells its host who is on the team, so the host admits teammates and drops those removed. */
export interface PoHostTeamService {
  /** Registers the sign-in server. Returns the undo. */
  setSource(source: PoHostTeamSource): () => void;
  /** Call after membership or a role changed, so the host reads the team again at once. */
  changed(): void;
  /** Keeps a line in the host's audit log, beside the ones the host writes itself. */
  audit(entry: PoAuditEntry): void;
}

/** Host-scope contract: the server provides it, the sign-in server on the same host registers into it. */
export const PO_HOST_TEAM_CONTRACT = defineServiceContract<PoHostTeamService>()(PO_HOST_TEAM_SERVICE, {
  scope: 'host',
  description: 'Tell the host who is on the team so it admits teammates and drops removed ones.',
});
