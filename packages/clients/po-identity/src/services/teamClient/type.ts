export type TeamRole = 'owner' | 'admin' | 'member';
/** The roles an owner or admin can give; a team has exactly one owner, who never changes here. */
export type TeamGrant = Exclude<TeamRole, 'owner'>;

export interface TeamPerson {
  /** The membership id, which role changes and removals name. */
  readonly id: string;
  readonly userId: string;
  readonly title?: string;
  readonly name: string;
  readonly email: string;
  readonly role: TeamRole;
  readonly you: boolean;
}

export interface TeamInvite {
  readonly id: string;
  readonly email: string;
  readonly role: TeamGrant;
  /** ISO time the invitation stops working. */
  readonly expiresAt: string;
}

/** The team the signed-in session acts in, as its members see it. */
export interface Team {
  readonly id: string;
  readonly name: string;
  /** The reader's own role. */
  readonly role: TeamRole;
  readonly people: readonly TeamPerson[];
  /** Pending, unexpired invitations only. */
  readonly invites: readonly TeamInvite[];
}

/** One call to Po Cloud, path relative to its origin. Resolves the JSON answer (null when empty); rejects with its message. */
export interface TeamCall {
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly body?: unknown;
}
export type TeamRequest = (call: TeamCall) => Promise<unknown>;
