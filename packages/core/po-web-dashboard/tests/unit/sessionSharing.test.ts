import { afterEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  local: vi.fn(),
  remote: vi.fn(),
  host: vi.fn(),
  paired: [] as unknown[],
  selected: vi.fn(),
}));
vi.mock('@agimon-ai/po-web-security/browser', () => ({
  browserTransport: { fetch: mock.local },
  browserTransportForHost: mock.host,
}));
vi.mock('../../src/web/lib/pairedHosts', () => ({ pairedHosts: () => mock.paired }));
vi.mock('../../src/web/lib/hostPairing', () => ({
  createHostBrowserAccount: () => ({}),
  selectedHostAccount: mock.selected,
}));

import {
  parseSharingAccess,
  readSharingRoster,
  requestSharing,
  sessionAudience,
  sharingAddress,
  sharingRoster,
} from '../../src/web/lib/sessionSharing';

const HOST = '12345678-1234-1234-1234-123456789abc';
const OTHER = '12345678-1234-1234-1234-123456789abd';
const owner = { issuer: 'https://team.example', subject: 'owner', org: 'team' };
const access = { visibility: 'private', view: ['viewer'], interact: [], level: 'own', owner };
const team = {
  id: 'team',
  name: 'Studio Team',
  members: [
    { id: 'membership-owner', userId: 'owner', user: { id: 'owner', name: 'Maya', email: 'maya@example.com' } },
    { id: 'membership-viewer', userId: 'viewer', user: { id: 'viewer', name: 'Ari', email: 'ari@example.com' } },
  ],
};
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  mock.paired = [];
});

describe('selected-host session sharing', () => {
  it('addresses the captured session/workspace, not ambient focus, and rejects mixed computers', async () => {
    expect(sharingAddress(`${HOST}/session`, `${HOST}/workspace`)).toEqual({
      hostId: HOST,
      path: '/api/workspaces/workspace/sessions/session/access',
    });
    expect(() => sharingAddress(`${HOST}/session`, `${OTHER}/workspace`)).toThrow(/different computers/u);
    expect(() => sharingAddress(`${HOST}/session`, 'workspace')).toThrow(/different computers/u);
    mock.host.mockReturnValue({ fetch: mock.remote });
    mock.remote.mockResolvedValue(Response.json(access));
    await requestSharing(`${HOST}/session`, `${HOST}/workspace`, {
      visibility: 'private',
      view: ['viewer'],
      interact: [],
    });
    expect(mock.host).toHaveBeenCalledWith(HOST);
    expect(mock.remote).toHaveBeenCalledWith(
      '/api/workspaces/workspace/sessions/session/access',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ visibility: 'private', view: ['viewer'], interact: [] }),
      }),
    );
    expect(mock.local).not.toHaveBeenCalled();
  });
  it('keeps effective parent grants and treats legacy absent viewers as no named viewers', () => {
    const inherited = { ...access, inheritedFrom: { sessionId: 'parent', workspaceId: 'workspace', name: 'Parent' } };
    expect(parseSharingAccess(inherited)).toEqual(inherited);
    expect(parseSharingAccess({ visibility: 'private', interact: [], level: 'view' }).view).toBeUndefined();
    for (const invalid of [
      { ...access, view: null },
      { ...access, level: 'none' },
      { ...access, inheritedFrom: { sessionId: 'parent' } },
      { ...access, view: ['bad subject'] },
    ])
      expect(() => parseSharingAccess(invalid)).toThrow();
  });
  it('reports rejected writes rather than claiming a saved draft', async () => {
    mock.local.mockResolvedValue(Response.json({ error: 'Membership changed.' }, { status: 400 }));
    await expect(
      requestSharing('session', 'workspace', { visibility: 'team', view: [], interact: [] }),
    ).rejects.toThrow('Membership changed.');
  });
  it('uses user subjects, not membership ids, and refuses another team or malformed roster', () => {
    expect(sharingRoster(team, owner, 'maya@example.com')).toEqual({
      name: 'Studio Team',
      people: [
        { subject: 'owner', name: 'Maya', email: 'maya@example.com', you: true },
        { subject: 'viewer', name: 'Ari', email: 'ari@example.com', you: false },
      ],
    });
    for (const bad of [
      { ...team, id: 'other' },
      { ...team, members: [team.members[1]] },
      { ...team, members: [...team.members, team.members[1]] },
      { ...team, members: [{ id: 'membership', user: { name: 'Wrong', email: 'x@example.com' } }] },
    ])
      expect(() => sharingRoster(bad, owner)).toThrow();
  });
  it('pins a paired computer issuer and team before and after its account roster read', async () => {
    mock.paired = [{ host: { hostKey: 'studio', origin: owner.issuer, label: 'Studio' }, grant: { hostId: HOST } }];
    const state = vi.fn(async () => ({
      account: { signedIn: true, issuer: owner.issuer, org: owner.org, email: 'maya@example.com' },
    }));
    const read = vi.fn(async () => team);
    mock.selected.mockResolvedValue({ account: { state, team: read } });
    expect((await readSharingRoster(HOST, owner)).people[1]?.subject).toBe('viewer');
    expect(state).toHaveBeenCalledTimes(2);
    state.mockResolvedValueOnce({
      account: { signedIn: true, issuer: owner.issuer, org: 'other', email: 'maya@example.com' },
    });
    await expect(readSharingRoster(HOST, owner)).rejects.toThrow(/server and team/u);
    expect(read).toHaveBeenCalledTimes(1);
    state
      .mockResolvedValueOnce({
        account: { signedIn: true, issuer: owner.issuer, org: owner.org, email: 'maya@example.com' },
      })
      .mockResolvedValueOnce({
        account: { signedIn: false, issuer: owner.issuer, org: owner.org, email: 'maya@example.com' },
      });
    await expect(readSharingRoster(HOST, owner)).rejects.toThrow(/account changed/u);
  });
  it('refuses a roster from a mismatched paired issuer before calling its account', async () => {
    mock.paired = [{ host: { origin: 'https://wrong.example' }, grant: { hostId: HOST } }];
    await expect(readSharingRoster(HOST, owner)).rejects.toThrow(/issuer/u);
    expect(mock.selected).not.toHaveBeenCalled();
  });
  it('never substitutes the default Desktop account for another session issuer', async () => {
    const status = vi.fn(async () => ({ signedIn: true, issuer: 'https://wrong.example', org: 'team' }));
    const read = vi.fn();
    vi.stubGlobal('window', { poDesktop: { cloud: { status, team: read } } });
    await expect(readSharingRoster(undefined, owner)).rejects.toThrow(/server and team/u);
    expect(read).not.toHaveBeenCalled();
  });
  it('confines direct-browser roster reads to same-origin bootstrap and the authoritative session team', async () => {
    vi.stubGlobal('location', { origin: owner.issuer });
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ issuer: owner.issuer, session: { org: 'other' } }));
    vi.stubGlobal('fetch', fetch);
    await expect(readSharingRoster(undefined, owner)).rejects.toThrow(/server and team/u);
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch
      .mockResolvedValueOnce(
        Response.json({ issuer: owner.issuer, session: { org: owner.org, email: 'maya@example.com' } }),
      )
      .mockResolvedValueOnce(Response.json(team))
      .mockResolvedValueOnce(
        Response.json({ issuer: owner.issuer, session: { org: owner.org, email: 'maya@example.com' } }),
      );
    expect((await readSharingRoster(undefined, owner)).name).toBe('Studio Team');
    expect(fetch.mock.calls.every(([path]) => typeof path === 'string' && path.startsWith('/api/auth/'))).toBe(true);
  });
  it.each([
    { issuer: owner.issuer, session: null },
    { issuer: 'https://other.example', session: { org: owner.org, email: 'maya@example.com' } },
    { issuer: owner.issuer, session: { org: 'other', email: 'maya@example.com' } },
    { issuer: owner.issuer, session: { org: owner.org, email: 'ari@example.com' } },
  ])('rejects a direct-browser roster after the account changes: %j', async (after) => {
    vi.stubGlobal('location', { origin: owner.issuer });
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ issuer: owner.issuer, session: { org: owner.org, email: 'maya@example.com' } }),
        )
        .mockResolvedValueOnce(Response.json(team))
        .mockResolvedValueOnce(Response.json(after)),
    );
    await expect(readSharingRoster(undefined, owner)).rejects.toThrow(/account changed/u);
  });
});

describe('session inventory audience', () => {
  const own = parseSharingAccess({ visibility: 'private', level: 'own', interact: [] });
  it('does not infer an audience from missing or contradictory grants', () => {
    expect(sessionAudience()).toBe('Unknown');
    expect(sessionAudience({ ...own, level: 'view' })).toBe('Unknown');
    expect(sessionAudience({ ...own, visibility: 'team', namedOnly: true })).toBe('Unknown');
  });
  it('distinguishes the owner, explicit grants and team visibility', () => {
    expect(sessionAudience(own)).toBe('Only you');
    expect(sessionAudience({ ...own, interact: ['a'] })).toBe('Named readers');
    expect(sessionAudience({ ...own, view: ['b'] })).toBe('Named readers');
    expect(sessionAudience({ ...own, visibility: 'team' })).toBe('Team');
  });
});
