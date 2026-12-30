import type { Team, TeamCall, TeamGrant, TeamInvite, TeamPerson, TeamRequest, TeamRole } from './type';

/** Better Auth's mount on hosted Po Cloud. */
const AUTH_BASE = '/api/auth';
const TEAM_NAME_MAX = 64;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const RANK: Record<TeamRole, number> = { owner: 3, admin: 2, member: 1 };

const READS = ['/organization/get-full-organization', '/organization/get-active-member'];
const WRITES = [
  '/organization/update',
  '/organization/invite-member',
  '/organization/cancel-invitation',
  '/organization/update-member-role',
  '/organization/remove-member',
  '/organization/leave',
  '/organization/delete',
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
/**
 * Whether a call is one the Team pages make. Desktop's main process holds the cookie and sends only these for its
 * renderer, so a page cannot borrow the session for any other Po Cloud route.
 */
export function isTeamCall(call: TeamCall): boolean {
  const routes = call.method === 'GET' ? READS : WRITES;
  return routes.some((route) => call.path === `${AUTH_BASE}${route}`);
}

/**
 * A `TeamRequest` over `fetch`: `origin` is Po Cloud's (empty in its own web app), `headers` the platform's
 * credentials. The CSRF header rides on every call, as Po Cloud requires it of every write.
 */
export function teamRequestOver(
  fetchImpl: (input: string, init: RequestInit) => Promise<Response>,
  origin: string,
  headers: Record<string, string> = {},
): TeamRequest {
  return async ({ method, path, body }) => {
    const response = await fetchImpl(`${origin}${path}`, {
      method,
      redirect: 'error',
      headers: { ...headers, 'x-po-csrf': '1', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    // An empty or non-JSON answer reads as null: success needs no body, and a failure falls back to its status.
    const value = await response.json().catch(() => null);
    if (response.ok) return value;
    const said = isRecord(value) ? (str(value.message) ?? str(value.error)) : undefined;
    throw new Error(said ?? `Po Cloud could not finish this (${String(response.status)}). Try again.`);
  };
}
/** Better Auth may store several roles as `admin,member`; the strongest one is what the person can do. */
function roleOf(value: unknown): TeamRole | undefined {
  const roles = (str(value) ?? '').split(',').map((role) => role.trim());
  return (['owner', 'admin', 'member'] as const)
    .filter((role) => roles.includes(role))
    .sort((a, b) => RANK[b] - RANK[a])[0];
}

function personOf(value: unknown, me: string): TeamPerson {
  const user = isRecord(value) && isRecord(value.user) ? value.user : undefined;
  const role = isRecord(value) ? roleOf(value.role) : undefined;
  const id = isRecord(value) ? str(value.id) : undefined;
  const userId = isRecord(value) ? str(value.userId) : undefined;
  const email = str(user?.email);
  if (!id || !userId || !email || !role) throw new Error('Po Cloud returned an invalid team member.');
  const title = str(user?.title);
  return { id, userId, ...(title ? { title } : {}), name: str(user?.name) ?? email, email, role, you: userId === me };
}

function inviteOf(value: unknown, now: number): TeamInvite | undefined {
  if (!isRecord(value) || value.status !== 'pending') return undefined;
  const id = str(value.id);
  const email = str(value.email);
  const role = roleOf(value.role);
  const expires = str(value.expiresAt) ?? (value.expiresAt instanceof Date ? value.expiresAt.toISOString() : undefined);
  if (!id || !email || !expires || (role !== 'admin' && role !== 'member') || Date.parse(expires) <= now)
    return undefined;
  return { id, email, role, expiresAt: new Date(expires).toISOString() };
}

const nameOf = (name: string): string => {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > TEAM_NAME_MAX) throw new Error('Name your team in 1 to 64 characters.');
  return trimmed;
};
const grantOf = (role: TeamGrant): TeamGrant => {
  if (role !== 'admin' && role !== 'member') throw new Error('Choose Member or Admin.');
  return role;
};

/**
 * The Team pages' calls to hosted Po Cloud, the same on the web, Desktop and the phone: each platform only lends
 * `request` its credentials. Every change names the team it was read for, so a session that switched teams in
 * another tab cannot change the wrong one.
 */
export function createTeamClient(request: TeamRequest, now: () => number = Date.now) {
  const post = (route: string, body: object) => request({ method: 'POST', path: `${AUTH_BASE}${route}`, body });

  return {
    /** The session's current team; rejects when it has none, as after leaving or deleting it. */
    async read(): Promise<Team> {
      const [full, active] = await Promise.all([
        request({ method: 'GET', path: `${AUTH_BASE}/organization/get-full-organization` }),
        request({ method: 'GET', path: `${AUTH_BASE}/organization/get-active-member` }),
      ]);
      const me = isRecord(active) ? str(active.userId) : undefined;
      const id = isRecord(full) ? str(full.id) : undefined;
      const name = isRecord(full) ? str(full.name) : undefined;
      if (!isRecord(full) || !id || !name || !me || !Array.isArray(full.members))
        throw new Error('You are not in a team on Po Cloud right now.');
      const people = full.members.map((member) => personOf(member, me));
      const role = people.find((person) => person.you)?.role;
      if (!role) throw new Error('You are no longer in this team.');
      const invites = (Array.isArray(full.invitations) ? full.invitations : [])
        .map((invite) => inviteOf(invite, now()))
        .filter((invite): invite is TeamInvite => invite !== undefined);
      return { id, name, role, people: people.sort((a, b) => RANK[b.role] - RANK[a.role]), invites };
    },
    async rename(team: Pick<Team, 'id'>, name: string): Promise<void> {
      await post('/organization/update', { organizationId: team.id, data: { name: nameOf(name) } });
    },
    async invite(team: Pick<Team, 'id'>, email: string, role: TeamGrant): Promise<void> {
      const address = email.trim().toLowerCase();
      if (!EMAIL.test(address)) throw new Error('Enter an email address.');
      await post('/organization/invite-member', { organizationId: team.id, email: address, role: grantOf(role) });
    },
    async cancelInvite(inviteId: string): Promise<void> {
      await post('/organization/cancel-invitation', { invitationId: inviteId });
    },
    async setRole(team: Pick<Team, 'id'>, memberId: string, role: TeamGrant): Promise<void> {
      await post('/organization/update-member-role', { organizationId: team.id, memberId, role: grantOf(role) });
    },
    async remove(team: Pick<Team, 'id'>, memberId: string): Promise<void> {
      await post('/organization/remove-member', { organizationId: team.id, memberIdOrEmail: memberId });
    },
    /** Leaves the team. The session then has no team, so the caller asks the person to choose or name one. */
    async leave(team: Pick<Team, 'id'>): Promise<void> {
      await post('/organization/leave', { organizationId: team.id });
    },
    /** Deletes the team with all its data. Only its owner may; the host then removes what the team owned. */
    async delete(team: Pick<Team, 'id'>): Promise<void> {
      await post('/organization/delete', { organizationId: team.id });
    },
  };
}

export type TeamClient = ReturnType<typeof createTeamClient>;
