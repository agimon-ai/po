import { expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  cookie: vi.fn(async () => 'cookie'),
  clients: [] as { fetch: typeof fetch }[],
  fetch: vi.fn(async (_input: unknown, _init?: RequestInit) => new Response(null)),
}));
vi.mock('@agimon-ai/po-identity/phone', () => ({
  createPhoneAccount: (host: { fetch: typeof fetch }) => {
    fake.clients.push(host);
    return { selectedIdentityIssuer: async () => 'https://identity.example' };
  },
  createHostedAccount: (host: { fetch: typeof fetch }) => {
    fake.clients.push(host);
    return {
      cookie: fake.cookie,
      discover: async () => ({ issuer: 'https://identity.example', session: { email: 'alex@example.com' } }),
    };
  },
}));
vi.mock('@agimon-ai/po-identity/team', () => ({}));
vi.mock('expo-apple-authentication', () => ({}));
vi.mock('expo-constants', () => ({ default: {} }));
vi.mock('expo-secure-store', () => ({}));
vi.mock('expo-web-browser', () => ({}));
vi.mock('expo/fetch', () => ({ fetch: fake.fetch }));
vi.mock('../modules/po-device-key', () => ({}));
vi.mock('../src/services/hostSnapshots', () => ({ purgeHostSnapshots: vi.fn() }));

import { hostedInvitation } from '../src/services/accountClient';

it('both native identity clients send the app Origin while preserving request headers and options', async () => {
  expect(fake.clients).toHaveLength(2);
  for (const client of fake.clients) {
    const request = new Request('https://identity.example/api/auth/bootstrap', {
      headers: { 'x-request': 'retained' },
    });
    await client.fetch(request, { redirect: 'error' });
    const inherited = fake.fetch.mock.calls.at(-1)![1]!;
    expect(new Headers(inherited.headers).get('origin')).toBe('po://');
    expect(new Headers(inherited.headers).get('x-request')).toBe('retained');
    expect(inherited.redirect).toBe('error');

    const headers = new Headers({ cookie: 'synthetic-cookie', origin: 'https://wrong.invalid' });
    await client.fetch('https://identity.example/api/auth/sign-in/email-otp', { method: 'POST', headers, body: '{}' });
    const explicit = fake.fetch.mock.calls.at(-1)![1]!;
    expect(new Headers(explicit.headers).get('origin')).toBe('po://');
    expect(new Headers(explicit.headers).get('cookie')).toBe('synthetic-cookie');
    expect(explicit).toMatchObject({ method: 'POST', body: '{}' });
    expect(headers.get('origin')).toBe('https://wrong.invalid');
  }
});
const link = 'https://identity.example/api/owner/invitations/abc';
const preview = { organizationName: 'Studio', role: 'member', email: 'alex@example.com', id: 'abc' };
it('binds a team invitation to its issuer and submits only one explicit decision', async () => {
  for (const bad of [link + '?next=x', link + '/..', link.replace('identity.example', 'other.example')])
    expect(await hostedInvitation(bad)).toBeUndefined();
  const invitation = await hostedInvitation(link);
  fake.fetch.mockResolvedValueOnce(Response.json(preview));
  const result = await invitation!.preview();
  expect(result).toMatchObject({ status: 'pending', team: 'Studio', role: 'member', email: preview.email });
  if (result.status !== 'pending') throw new Error('Expected preview');
  const count = fake.fetch.mock.calls.length;
  expect(await Promise.all([result.answer('accept'), result.answer('decline')])).toEqual(['done', 'stale']);
  expect(fake.fetch.mock.calls.length).toBe(count + 1);
  expect(fake.fetch).toHaveBeenLastCalledWith(
    'https://identity.example/api/auth/organization/accept-invitation',
    expect.objectContaining({ method: 'POST', redirect: 'error', body: JSON.stringify({ invitationId: 'abc' }) }),
  );
});
it('retains the destination through sign-in but never posts for a stale account, another identity or a spent invitation', async () => {
  const invitation = await hostedInvitation(link);
  fake.cookie.mockResolvedValueOnce('');
  expect(await invitation!.preview()).toEqual({ status: 'sign-in' });
  fake.fetch
    .mockResolvedValueOnce(Response.json({ ...preview, email: 'someone@example.com' }))
    .mockResolvedValueOnce(Response.json({ ...preview, status: 'accepted' }))
    .mockResolvedValueOnce(Response.json(preview));
  expect(await invitation!.preview()).toEqual({ status: 'switch-account' });
  expect(await invitation!.preview()).toEqual({ status: 'expired' });
  const result = await invitation!.preview();
  if (result.status !== 'pending') throw new Error('Expected preview');
  fake.cookie.mockResolvedValueOnce('another');
  expect(await result.answer('decline')).toBe('stale');
});

it('accepts an app invitation only for the selected issuer', async () => {
  const prefix = 'po://invitation?url=';
  expect(await hostedInvitation(prefix + encodeURIComponent(link))).toBeDefined();
  for (const bad of ['%', link + '?other=1', link.replace('identity.example', 'other.example'), link + '/extra'])
    expect(await hostedInvitation(prefix + encodeURIComponent(bad))).toBeUndefined();
});
