import { describe, expect, it, vi } from 'vitest';

import { createTeamClient, isTeamCall, teamRequestOver } from '../src/exports/team';
import type { TeamCall } from '../src/exports/team';

const NOW = Date.parse('2026-11-14T00:00:00Z');
const member = (id: string, userId: string, role: string, email = `${userId}@example.com`) => ({
  id,
  userId,
  role,
  organizationId: 'org_1',
  user: {
    id: userId,
    title: userId === 'u2' ? 'Designer' : undefined,
    name: userId === 'u3' ? '' : userId.toUpperCase(),
    email,
  },
});
/** The shape better-auth 1.7's get-full-organization answers with. */
const FULL = {
  id: 'org_1',
  name: 'Acme',
  slug: 'acme-1',
  members: [member('m2', 'u2', 'member'), member('m1', 'u1', 'owner'), member('m3', 'u3', 'admin,member')],
  invitations: [
    { id: 'i1', email: 'jo@example.com', role: 'admin', status: 'pending', expiresAt: '2026-11-21T00:00:00Z' },
    { id: 'i2', email: 'old@example.com', role: 'member', status: 'pending', expiresAt: '2026-11-01T00:00:00Z' },
    { id: 'i3', email: 'in@example.com', role: 'member', status: 'accepted', expiresAt: '2026-11-21T00:00:00Z' },
  ],
};

function client(answers: Partial<Record<string, unknown>> = {}) {
  const calls: TeamCall[] = [];
  const request = vi.fn(async (call: TeamCall) => {
    calls.push(call);
    const route = call.path.split('/').at(-1)!.split('?')[0]!;
    if (route in answers) return answers[route];
    if (route === 'get-full-organization') return FULL;
    if (route === 'get-active-member') return member('m2', 'u2', 'member');
    return null;
  });
  return { team: createTeamClient(request, () => NOW), calls };
}

describe('createTeamClient', () => {
  it('reads the team: strongest role first, the reader marked, only pending unexpired invitations', async () => {
    const { team } = client();
    expect(await team.read()).toEqual({
      id: 'org_1',
      name: 'Acme',
      role: 'member',
      people: [
        { id: 'm1', userId: 'u1', name: 'U1', email: 'u1@example.com', role: 'owner', you: false },
        { id: 'm3', userId: 'u3', name: 'u3@example.com', email: 'u3@example.com', role: 'admin', you: false },
        { id: 'm2', userId: 'u2', name: 'U2', title: 'Designer', email: 'u2@example.com', role: 'member', you: true },
      ],
      invites: [{ id: 'i1', email: 'jo@example.com', role: 'admin', expiresAt: '2026-11-21T00:00:00.000Z' }],
    });
  });

  it('says so when the session has no team, or no longer belongs to it', async () => {
    await expect(client({ 'get-full-organization': null }).team.read()).rejects.toThrow(
      'You are not in a team on Po Cloud right now.',
    );
    await expect(client({ 'get-active-member': member('m9', 'u9', 'member') }).team.read()).rejects.toThrow(
      'You are no longer in this team.',
    );
  });

  it('names the team on every change, and sends only allowed calls', async () => {
    const { team, calls } = client();
    const acme = { id: 'org_1' };
    await team.rename(acme, '  Acme Labs ');
    await team.invite(acme, ' Jo@Example.com ', 'admin');
    await team.cancelInvite('i1');
    await team.setRole(acme, 'm2', 'admin');
    await team.remove(acme, 'm2');
    await team.leave(acme);
    await team.delete(acme);
    expect(calls.map(({ method, path, body }) => [method, path, body])).toEqual([
      ['POST', '/api/auth/organization/update', { organizationId: 'org_1', data: { name: 'Acme Labs' } }],
      [
        'POST',
        '/api/auth/organization/invite-member',
        { organizationId: 'org_1', email: 'jo@example.com', role: 'admin' },
      ],
      ['POST', '/api/auth/organization/cancel-invitation', { invitationId: 'i1' }],
      ['POST', '/api/auth/organization/update-member-role', { organizationId: 'org_1', memberId: 'm2', role: 'admin' }],
      ['POST', '/api/auth/organization/remove-member', { organizationId: 'org_1', memberIdOrEmail: 'm2' }],
      ['POST', '/api/auth/organization/leave', { organizationId: 'org_1' }],
      ['POST', '/api/auth/organization/delete', { organizationId: 'org_1' }],
    ]);
    expect(calls.every(isTeamCall)).toBe(true);
  });

  it('refuses a bad name, email or role before calling Po Cloud', async () => {
    const { team, calls } = client();
    await expect(team.rename({ id: 'org_1' }, '   ')).rejects.toThrow('1 to 64 characters');
    await expect(team.rename({ id: 'org_1' }, 'x'.repeat(65))).rejects.toThrow('1 to 64 characters');
    await expect(team.invite({ id: 'org_1' }, 'not-an-email', 'member')).rejects.toThrow('Enter an email address.');
    await expect(team.setRole({ id: 'org_1' }, 'm2', 'owner' as never)).rejects.toThrow('Choose Member or Admin.');
    expect(calls).toEqual([]);
  });
});

describe('isTeamCall', () => {
  it('admits only the Team routes, each with its own method', () => {
    expect(isTeamCall({ method: 'GET', path: '/api/auth/organization/get-full-organization' })).toBe(true);
    expect(isTeamCall({ method: 'POST', path: '/api/auth/organization/get-full-organization' })).toBe(false);
    expect(isTeamCall({ method: 'GET', path: '/api/auth/organization/leave' })).toBe(false);
    for (const path of [
      '/api/auth/organization/set-active',
      '/api/auth/sign-out',
      '/api/auth/organization/update/../delete',
      '/api/auth/bootstrap',
    ])
      expect(isTeamCall({ method: 'POST', path })).toBe(false);
    expect(isTeamCall({ method: 'POST', path: '/api/auth/organization/delete' })).toBe(true);
    expect(isTeamCall({ method: 'GET', path: '/api/auth/organization/delete' })).toBe(false);
  });
});

describe('teamRequestOver', () => {
  it('sends the platform credentials and the CSRF header, and returns the JSON answer', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ ok: 1 }));
    const request = teamRequestOver(fetchImpl, 'https://po.test', { cookie: 'c=1', origin: 'po://' });
    expect(await request({ method: 'POST', path: '/api/auth/organization/leave', body: { a: 1 } })).toEqual({
      ok: 1,
    });
    expect(fetchImpl).toHaveBeenCalledWith('https://po.test/api/auth/organization/leave', {
      method: 'POST',
      redirect: 'error',
      headers: { cookie: 'c=1', origin: 'po://', 'x-po-csrf': '1', 'content-type': 'application/json' },
      body: '{"a":1}',
    });
  });

  it("rejects with Po Cloud's own words, or its status when it said nothing readable", async () => {
    const answer = (response: Response) => teamRequestOver(async () => response, '')({ method: 'GET', path: '/x' });
    await expect(answer(Response.json({ message: 'You are not allowed' }, { status: 403 }))).rejects.toThrow(
      'You are not allowed',
    );
    await expect(
      answer(Response.json({ error: 'Only the team owner can delete it.' }, { status: 403 })),
    ).rejects.toThrow('Only the team owner can delete it.');
    await expect(answer(new Response('<html>', { status: 502 }))).rejects.toThrow('(502)');
    expect(await answer(new Response(null, { status: 204 }))).toBeNull();
  });
});
