import { scopeApiRoot } from '@agimon-ai/po-core/web';
import { browserTransport, browserTransportForHost } from '@agimon-ai/po-web-security/browser';

import { splitHostId } from './hostIdentity';
import { createHostBrowserAccount, selectedHostAccount, type DesktopPairingBridge } from './hostPairing';
import { pairedHosts } from './pairedHosts';

const resolveFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
  fetcher: typeof globalThis.fetch = globalThis.fetch,
) => fetcher(input, init);

export type SharingPermission = 'view' | 'interact' | 'none';
export interface SharingDraft {
  visibility: 'private' | 'team';
  view?: readonly string[];
  interact: readonly string[];
}
export interface SharingOwner {
  issuer: string;
  subject: string;
  org?: string;
}
export interface SharingAccess extends SharingDraft {
  level: 'view' | 'interact' | 'own';
  owner?: SharingOwner;
  namedOnly?: boolean;
  inheritedFrom?: { sessionId: string; workspaceId: string; name: string };
}
export interface SharingPerson {
  subject: string;
  name: string;
  email: string;
  you?: boolean;
}
export interface SharingRoster {
  name: string;
  people: readonly SharingPerson[];
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const subjects = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length <= 64 &&
  value.every((id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(id));

/** Never let a qualified session and workspace from different computers share a request. */
export function sharingAddress(sessionId: string, workspaceId: string): { hostId?: string; path: string } {
  const session = splitHostId(sessionId);
  const workspace = splitHostId(workspaceId);
  if (session?.hostId !== workspace?.hostId)
    throw new Error('The session and workspace belong to different computers.');
  return {
    hostId: session?.hostId,
    path: `${scopeApiRoot({ scope: 'session', sessionId: session?.localId ?? sessionId, workspaceId: workspace?.localId ?? workspaceId })}/access`,
  };
}

export function parseSharingAccess(value: unknown): SharingAccess {
  if (
    !record(value) ||
    (value.visibility !== 'private' && value.visibility !== 'team') ||
    (value.level !== 'view' && value.level !== 'interact' && value.level !== 'own') ||
    !subjects(value.interact) ||
    (value.view !== undefined && !subjects(value.view))
  )
    throw new Error('This host returned invalid sharing permissions.');
  if (
    value.owner !== undefined &&
    (!record(value.owner) ||
      typeof value.owner.issuer !== 'string' ||
      typeof value.owner.subject !== 'string' ||
      (value.owner.org !== undefined && typeof value.owner.org !== 'string'))
  )
    throw new Error('This host returned an invalid session owner.');
  const parent = value.inheritedFrom;
  if (
    parent !== undefined &&
    (!record(parent) ||
      typeof parent.sessionId !== 'string' ||
      typeof parent.workspaceId !== 'string' ||
      typeof parent.name !== 'string')
  )
    throw new Error('This host returned invalid parent sharing permissions.');
  return value as unknown as SharingAccess;
}

export async function requestSharing(
  sessionId: string,
  workspaceId: string,
  draft?: SharingDraft,
  signal?: AbortSignal,
): Promise<SharingAccess> {
  const { hostId, path } = sharingAddress(sessionId, workspaceId);
  const transport = hostId === undefined ? browserTransport : browserTransportForHost(hostId);
  const response = await transport.fetch(path, {
    method: draft === undefined ? 'GET' : 'PUT',
    cache: 'no-store',
    signal,
    ...(draft === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(draft) }),
  });
  const body: unknown = await response.json();
  if (!response.ok)
    throw new Error(record(body) && typeof body.error === 'string' ? body.error : 'Could not read or save sharing.');
  return parseSharingAccess(body);
}

/** Better Auth member ids administer membership. Only userId can be a session grant subject. */
export function sharingRoster(value: unknown, owner: SharingOwner, email?: string): SharingRoster {
  if (
    !owner.org ||
    !record(value) ||
    value.id !== owner.org ||
    typeof value.name !== 'string' ||
    !Array.isArray(value.members)
  )
    throw new Error('The signed-in team does not match this session. Sign in to its server and team.');
  const people = value.members.map((member): SharingPerson => {
    if (
      !record(member) ||
      typeof member.userId !== 'string' ||
      !subjects([member.userId]) ||
      !record(member.user) ||
      typeof member.user.name !== 'string' ||
      typeof member.user.email !== 'string' ||
      (member.user.id !== undefined && member.user.id !== member.userId)
    )
      throw new Error('This server returned an invalid team member.');
    return {
      subject: member.userId,
      name: member.user.name || member.user.email,
      email: member.user.email,
      you: email !== undefined && member.user.email.toLowerCase() === email.toLowerCase(),
    };
  });
  if (
    !people.some((person) => person.subject === owner.subject) ||
    new Set(people.map((person) => person.subject)).size !== people.length
  )
    throw new Error('The session owner is not in this team roster.');
  return { name: value.name, people };
}

/** Resolve the selected computer's account, never whichever Cloud team happens to be open. */
export async function readSharingRoster(
  hostId: string | undefined,
  owner: SharingOwner,
  signal?: AbortSignal,
): Promise<SharingRoster> {
  signal?.throwIfAborted();
  const desktop =
    typeof window === 'undefined'
      ? undefined
      : (window as Window & { poDesktop?: { cloud?: DesktopPairingBridge } }).poDesktop?.cloud;
  const paired = pairedHosts().find((entry) => entry.grant.hostId === hostId);
  if (paired) {
    if (paired.host.origin !== owner.issuer) throw new Error('The session issuer does not match this computer.');
    const selected = await selectedHostAccount(paired.host, createHostBrowserAccount(paired.host), desktop);
    const before = (await selected.account.state()).account;
    if (!before.signedIn || before.issuer !== owner.issuer || before.org !== owner.org)
      throw new Error('Sign in to this computer’s server and team before changing sharing.');
    const team = await selected.account.team();
    const after = (await selected.account.state()).account;
    signal?.throwIfAborted();
    if (!after.signedIn || after.issuer !== before.issuer || after.org !== before.org || after.email !== before.email)
      throw new Error('The signed-in account changed. Reopen sharing.');
    return sharingRoster(team, owner, before.email);
  }
  if (desktop) {
    const before = await desktop.status();
    if (!before.signedIn || before.issuer !== owner.issuer || before.org !== owner.org || !desktop.team)
      throw new Error('Sign in to this session’s server and team before changing sharing.');
    const team = await desktop.team({ method: 'GET', path: '/api/auth/organization/get-full-organization' });
    const after = await desktop.status();
    signal?.throwIfAborted();
    if (!after.signedIn || after.issuer !== before.issuer || after.org !== before.org || after.email !== before.email)
      throw new Error('The signed-in account changed. Reopen sharing.');
    return sharingRoster(team, owner, before.email);
  }
  if (typeof location === 'undefined' || location.origin !== owner.issuer)
    throw new Error('This session’s sign-in server is not available here.');
  const bootstrapResponse = await resolveFetch('/api/auth/bootstrap', {
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
  });
  const bootstrap: unknown = await bootstrapResponse.json();
  if (
    !bootstrapResponse.ok ||
    !record(bootstrap) ||
    bootstrap.issuer !== owner.issuer ||
    !record(bootstrap.session) ||
    bootstrap.session.org !== owner.org
  )
    throw new Error('Sign in to this session’s server and team before changing sharing.');
  const response = await resolveFetch('/api/auth/organization/get-full-organization', {
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
  });
  if (!response.ok) throw new Error('Could not read this session’s team. Reopen sharing to try again.');
  const team: unknown = await response.json();
  const afterResponse = await resolveFetch('/api/auth/bootstrap', {
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
  });
  const after: unknown = await afterResponse.json();
  signal?.throwIfAborted();
  if (
    !afterResponse.ok ||
    !record(after) ||
    after.issuer !== bootstrap.issuer ||
    !record(after.session) ||
    after.session.org !== bootstrap.session.org ||
    after.session.email !== bootstrap.session.email
  )
    throw new Error('The signed-in account changed. Reopen sharing.');
  return sharingRoster(team, owner, typeof bootstrap.session.email === 'string' ? bootstrap.session.email : undefined);
}

/** Summarize a confirmed /access response, never host reachability or roster size. */
export function sessionAudience(access?: SharingAccess) {
  if (!access) return 'Unknown';
  if (access.visibility === 'team') return access.namedOnly ? 'Unknown' : 'Team';
  if (access.view?.length || access.interact.length) return 'Named readers';
  return access.level === 'own' ? 'Only you' : 'Unknown';
}
