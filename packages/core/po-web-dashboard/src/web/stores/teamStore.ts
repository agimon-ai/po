import { Store } from '@tanstack/store';

export type PoTeamRole = 'owner' | 'admin' | 'member';
export type PoTeamGrant = Exclude<PoTeamRole, 'owner'>;

/** The signed-in session's team, as Po Cloud's Team client reads it. */
export interface PoTeam {
  id: string;
  name: string;
  role: PoTeamRole;
  people: readonly { userId?: string; id: string; name: string; email: string; role: PoTeamRole; you: boolean }[];
  invites: readonly { id: string; email: string; role: PoTeamGrant; expiresAt: string }[];
}

/**
 * Po Cloud's Team calls, as the host lends them: po-identity's Team client over the browser's own session on
 * Po Cloud's web app, or over Po Desktop's main process. Every change names the team it was read for.
 */
export interface PoTeamClient {
  read(): Promise<PoTeam>;
  rename(team: Pick<PoTeam, 'id'>, name: string): Promise<void>;
  invite(team: Pick<PoTeam, 'id'>, email: string, role: PoTeamGrant): Promise<void>;
  cancelInvite(inviteId: string): Promise<void>;
  setRole(team: Pick<PoTeam, 'id'>, memberId: string, role: PoTeamGrant): Promise<void>;
  remove(team: Pick<PoTeam, 'id'>, memberId: string): Promise<void>;
  leave(team: Pick<PoTeam, 'id'>): Promise<void>;
  delete(team: Pick<PoTeam, 'id'>): Promise<void>;
}

/** Undefined where this Po has no Po Cloud team, so neither the Team row nor its pages show. */
export const teamStore = new Store<{ client?: PoTeamClient }>({});

/** The host binds Po Cloud's Team client once at startup; the returned function unbinds it. */
export function bindTeam(client: PoTeamClient | undefined): () => void {
  teamStore.setState(() => ({ client }));
  return () => {
    if (teamStore.state.client === client) teamStore.setState(() => ({}));
  };
}
