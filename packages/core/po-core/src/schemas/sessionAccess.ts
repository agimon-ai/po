import type { PoApiCallerAccess, PoFederationCaller } from './packageApi';

/** What a caller may do with one session. Each level includes the ones before it. */
export type SessionAccessLevel = 'none' | 'view' | 'interact' | 'own';

/** What a session's owner shares with their team. Interact includes view; nothing is public. */
export interface SessionShare {
  readonly visibility: 'private' | 'team';
  /** Named viewers, by user subject. Absent on older records means nobody. */
  readonly view?: readonly string[];
  /** Teammates, by subject, who may prompt, stop and run in the session. */
  readonly interact: readonly string[];
}

/**
 * Who a request acts as. `host` is the person at the computer, a personal host's paired device, or a team host's
 * owner. `member` is a teammate. `refused` is a caller a team host cannot name.
 */
export type SessionActor =
  /** `person` is set for a team host's owner on a paired device, who reaches teammates' sessions as a teammate does. */
  | {
      readonly kind: 'host';
      readonly person?: { readonly issuer: string; readonly subject: string; readonly org: string };
    }
  | { readonly kind: 'member'; readonly issuer: string; readonly subject: string; readonly org: string }
  | { readonly kind: 'refused' };

/** The team a host's owner owns, as the sign-in server running on the host lists it right now. */
export interface HostTeam {
  readonly issuer: string;
  /** Empty while the owner owns no team. */
  readonly org: string;
  /** How many people are on the team, the owner included. One is a personal host. */
  readonly size: number;
  /** The person's role on the team, or undefined when they are not on it. */
  role(subject: string): string | undefined;
}

/**
 * What a paired device is on this host: undefined on a personal host, which stamps nothing; `refused` when a team
 * host cannot name the device's person or they are not on the team.
 */
export type CallerAccess =
  | { readonly access: PoApiCallerAccess; readonly caller: PoFederationCaller }
  | 'refused'
  | undefined;

export type { PoAuditEntry as AccessAuditEntry } from './hostTeam';
