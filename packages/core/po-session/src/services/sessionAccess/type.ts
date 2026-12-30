import type { PoSessionStarter, SessionAccessLevel, SessionActor, SessionShare } from '@agimon-ai/po-core/packageApi';

export interface SessionAccessPorts {
  /** True while this host admits a team, so a remote caller without a member stamp is refused. */
  teamMode(): boolean;
  /** Whether the teammate still belongs to the team, asked on every check so a removal applies at once. */
  member(actor: Extract<SessionActor, { kind: 'member' }>): boolean;
  /** Who started the session: `undefined` when nobody is recorded, `null` when there is no such session. */
  starter(sessionId: string): PoSessionStarter | undefined | null;
  /** What the owner shared, read from the session's record or, for a child, its parent's. */
  share(sessionId: string): SessionShare | undefined;
}

/** What a teammate's HTTP request needs before it runs. Anything not listed is denied. */
export type MemberRouteNeed =
  | { readonly kind: 'allow' }
  | { readonly kind: 'deny' }
  | { readonly kind: 'session'; readonly sessionId: string; readonly level: Exclude<SessionAccessLevel, 'none'> };
