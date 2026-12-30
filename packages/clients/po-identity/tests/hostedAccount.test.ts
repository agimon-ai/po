import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  values: new Map<string, string>(),
  expo: vi.fn(),
  create: vi.fn(),
  fetch: vi.fn(),
  sendOtp: vi.fn(),
  signInOtp: vi.fn(),
  signOut: vi.fn(),
  cookie: vi.fn(async () => ''),
}));
vi.mock('@better-auth/expo/client', () => ({ expoClient: fake.expo }));
vi.mock('better-auth/client', () => ({ createAuthClient: fake.create }));
vi.mock('better-auth/client/plugins', () => ({ emailOTPClient: () => ({}) }));

import { issuerNamespace } from '../src/services/accountTrust';
import { createHostedAccount, hostedBootstrapOf, teamSlug } from '../src/services/hostedAccount';
import type { PhoneSecureStore } from '../src/services/phoneAccount/type';

const issuer = 'https://cloud.example';
const store = {
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'unlocked',
  getItem: (key: string) => fake.values.get(key) ?? null,
  setItem: (key: string, value: string) => void fake.values.set(key, value),
  getItemAsync: async (key: string) => fake.values.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => void fake.values.set(key, value),
  deleteItemAsync: async (key: string) => void fake.values.delete(key),
} as unknown as PhoneSecureStore;
const host = { secureStore: store, fetch: vi.fn(), purgeSnapshots: vi.fn() };
const team = (org: string, name = org) => ({ org, name, role: 'owner' });
const wire = (session: unknown, workspace: unknown = null) => ({
  version: 1,
  kind: 'hosted',
  issuer,
  authBasePath: '/api/auth',
  cloudApiPrefix: '/hosts/cloud',
  pushInstallationsPath: '/api/owner/push/installations/',
  csrfHeader: 'x-po-csrf',
  methods: { emailOtp: true, google: false },
  session,
  workspace,
});
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  vi.clearAllMocks();
  fake.fetch.mockReset();
  fake.values.clear();
  fake.cookie.mockResolvedValue('');
  fake.create.mockImplementation(() => ({
    $fetch: fake.fetch,
    getCookie: fake.cookie,
    emailOtp: { sendVerificationOtp: fake.sendOtp },
    signIn: { emailOtp: fake.signInOtp },
    signOut: fake.signOut,
  }));
  fake.sendOtp.mockResolvedValue({ data: {}, error: null });
  fake.signInOtp.mockResolvedValue({ data: {}, error: null });
  fake.signOut.mockResolvedValue({ data: {}, error: null });
});

describe('hosted bootstrap', () => {
  it('reads hosted Po Cloud, and says a self-hosted identity home is not it', () => {
    expect(hostedBootstrapOf(issuer, wire(null))).toMatchObject({
      kind: 'hosted',
      issuer,
      authBasePath: '/api/auth',
      cloudApiPrefix: '/hosts/cloud',
      emailOtp: true,
      session: null,
      workspace: null,
    });
    expect(hostedBootstrapOf(issuer, { providers: [], emailOtp: true })).toBeUndefined();
  });

  it('preserves legacy workspace and validates the full list when supplied', () => {
    const first = { id: 'a', name: 'First' };
    const legacy = wire(null, first);
    expect(hostedBootstrapOf(issuer, legacy)).not.toHaveProperty('workspaces');
    const workspaces = [first, { id: 'b' }];
    expect(hostedBootstrapOf(issuer, { ...legacy, workspaces })).toMatchObject({ workspace: first, workspaces });
    expect(() => hostedBootstrapOf(issuer, { ...legacy, workspaces: [{}] })).toThrow('invalid workspace');
  });

  it('refuses a bootstrap naming another issuer or an odd path', () => {
    expect(() => hostedBootstrapOf(issuer, { ...wire(null), issuer: 'https://other.example' })).toThrow('invalid');
    expect(() => hostedBootstrapOf(issuer, { ...wire(null), cloudApiPrefix: 'https://x/hosts' })).toThrow('invalid');
  });

  it('treats a team the person no longer belongs to as no team, so this device asks again', () => {
    const removed = hostedBootstrapOf(
      issuer,
      wire({
        userId: 'p',
        email: 'a@example.com',
        org: 'gone',
        orgName: 'Gone',
        role: 'owner',
        needsOrg: null,
        orgs: [team('a'), team('b')],
      }),
    );
    expect(removed?.session).toMatchObject({ org: null, orgName: null, needsOrg: 'choose' });
    const none = hostedBootstrapOf(
      issuer,
      wire({ userId: 'p', email: 'a@example.com', org: 'gone', needsOrg: null, orgs: [] }),
    );
    expect(none?.session).toMatchObject({ org: null, needsOrg: 'create' });
  });

  it('makes team slugs Better Auth accepts', () => {
    expect(teamSlug('Ngo Family!', () => 'abc123')).toBe('ngo-family-abc123');
    expect(teamSlug('日本', () => 'x')).toBe('team-x');
  });
});

describe('hosted account', () => {
  it('discovers without a cookie, and answers undefined for a self-hosted identity home', async () => {
    const account = createHostedAccount(host);
    expect(await account.cookie(issuer)).toBeUndefined();
    host.fetch.mockResolvedValueOnce(json(wire(null)));
    expect(await account.discover(issuer)).toMatchObject({ kind: 'hosted', session: null });
    expect(host.fetch).toHaveBeenCalledWith(`${issuer}/api/auth/bootstrap`, {
      method: 'GET',
      headers: {},
      redirect: 'error',
    });
    host.fetch.mockResolvedValueOnce(
      new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } }),
    );
    expect(await account.discover(issuer)).toBeUndefined();
    host.fetch.mockResolvedValueOnce(json({ error: 'down' }, 503));
    await expect(account.discover(issuer)).rejects.toThrow('503');
  });

  it('keeps its session apart from a self-hosted account and sends the cookie it holds', async () => {
    const account = createHostedAccount(host);
    host.fetch.mockImplementation(async () => json(wire(null)));
    const setup = (await account.discover(issuer))!;
    await account.sendCode(setup, 'a@example.com');
    const prefixes = fake.expo.mock.calls.map((call) => call[0].storagePrefix);
    expect(prefixes.every((prefix: string) => prefix === `${prefixes[0]}`)).toBe(true);
    expect(prefixes[0]).not.toBe(await issuerNamespace(issuer));
    expect(fake.create.mock.calls.at(-1)?.[0].baseURL).toBe(`${issuer}/api/auth`);
    fake.cookie.mockResolvedValue('po.session_token=abc');
    await account.discover(issuer);
    expect(host.fetch).toHaveBeenLastCalledWith(
      `${issuer}/api/auth/bootstrap`,
      expect.objectContaining({ headers: { cookie: 'po.session_token=abc' } }),
    );
  });

  it('refuses foreign requests from its auth client', async () => {
    const account = createHostedAccount(host);
    host.fetch.mockImplementation(async () => json(wire(null)));
    await account.discover(issuer);
    const send = fake.create.mock.calls[0][0].fetchOptions.customFetchImpl as typeof fetch;
    await expect(send('https://evil.example/api/auth/sign-in/email-otp')).rejects.toThrow('Po Cloud sign-in');
    await expect(send(`${issuer}/hosts/cloud/api/workspaces`)).rejects.toThrow('Po Cloud sign-in');
  });

  it('retries discovery without consuming the code again', async () => {
    const account = createHostedAccount(host);
    const setup = hostedBootstrapOf(issuer, wire(null))!;
    await account.signInWithCode(setup, 'a@example.com', '123456');
    expect(host.fetch).not.toHaveBeenCalled();
    host.fetch.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(json(wire(null)));
    await expect(account.discover(issuer)).rejects.toThrow('offline');
    await expect(account.discover(issuer)).resolves.toMatchObject({ kind: 'hosted' });
    expect(fake.signInOtp).toHaveBeenCalledTimes(1);
  });

  it('signs in with a code, then reads who this device now is', async () => {
    const account = createHostedAccount(host);
    host.fetch.mockResolvedValueOnce(json(wire(null)));
    const setup = (await account.discover(issuer))!;
    host.fetch.mockResolvedValueOnce(
      json(wire({ userId: 'p', email: 'a@example.com', org: null, needsOrg: 'create', orgs: [] })),
    );
    const next = await account.verifyCode(setup, 'a@example.com', '123456');
    expect(fake.signInOtp).toHaveBeenCalledWith({ email: 'a@example.com', otp: '123456' });
    expect(next.session).toMatchObject({ needsOrg: 'create' });
    fake.signInOtp.mockResolvedValueOnce({ error: { message: 'Invalid OTP' } });
    await expect(account.verifyCode(setup, 'a@example.com', '000000')).rejects.toThrow('wrong or expired');
  });

  it('creates a team and makes it active as the app, then reads the session again', async () => {
    const account = createHostedAccount(host);
    host.fetch.mockResolvedValueOnce(json(wire({ userId: 'p', email: 'a@example.com', orgs: [] })));
    const setup = (await account.discover(issuer))!;
    fake.fetch
      .mockResolvedValueOnce({ data: { id: 'org-new' }, error: null })
      .mockResolvedValueOnce({ data: {}, error: null });
    host.fetch.mockResolvedValueOnce(json(wire({ userId: 'p', email: 'a@example.com', orgs: [team('org-new')] })));
    host.fetch.mockResolvedValueOnce(
      json(
        wire(
          {
            userId: 'p',
            email: 'a@example.com',
            org: 'org-new',
            orgName: 'Home',
            role: 'owner',
            needsOrg: null,
            orgs: [team('org-new', 'Home')],
          },
          { id: 'ws' },
        ),
      ),
    );
    const next = await account.createTeam(setup, '  Home ');
    expect(fake.fetch).toHaveBeenNthCalledWith(1, '/organization/create', {
      method: 'POST',
      body: { name: 'Home', slug: expect.stringMatching(/^home-/u) },
      headers: { origin: 'po://' },
    });
    expect(fake.fetch).toHaveBeenNthCalledWith(2, '/organization/set-active', {
      method: 'POST',
      body: { organizationId: 'org-new' },
      headers: { origin: 'po://' },
    });
    expect(next).toMatchObject({ session: { org: 'org-new', orgName: 'Home' }, workspace: { id: 'ws' } });
    await expect(account.createTeam(setup, '   ')).rejects.toThrow('Name your team');
  });

  it('chooses only a team the person belongs to, and checks the switch took', async () => {
    const account = createHostedAccount(host);
    const several = wire({
      userId: 'p',
      email: 'a@example.com',
      org: null,
      needsOrg: 'choose',
      orgs: [team('a'), team('b')],
    });
    host.fetch.mockResolvedValueOnce(json(several));
    const setup = (await account.discover(issuer))!;
    host.fetch.mockResolvedValueOnce(json(several));
    await expect(account.chooseTeam(setup, 'c')).rejects.toThrow('no longer in that team');
    expect(fake.fetch).not.toHaveBeenCalled();
    fake.fetch.mockResolvedValue({ data: {}, error: null });
    host.fetch.mockResolvedValueOnce(json(several));
    await expect(account.chooseTeam(setup, 'b')).rejects.toThrow('did not switch');
    host.fetch.mockResolvedValueOnce(
      json(
        wire(
          {
            userId: 'p',
            email: 'a@example.com',
            org: 'b',
            orgName: 'b',
            role: 'owner',
            needsOrg: null,
            orgs: [team('a'), team('b')],
          },
          { id: 'ws' },
        ),
      ),
    );
    expect((await account.chooseTeam(setup, 'b')).session?.org).toBe('b');
  });

  it('signs out locally even when Po Cloud cannot be reached', async () => {
    const account = createHostedAccount(host);
    host.fetch.mockResolvedValueOnce(json(wire(null)));
    const setup = (await account.discover(issuer))!;
    const namespace = fake.expo.mock.calls[0][0].storagePrefix as string;
    fake.values.set(`${namespace}_cookie`, 'cookie');
    fake.values.set(`${namespace}_session_data`, 'session');
    fake.signOut.mockRejectedValueOnce(new Error('offline'));
    await account.signOut(setup);
    expect(host.purgeSnapshots).toHaveBeenCalledOnce();
    expect(fake.values.has(`${namespace}_cookie`)).toBe(false);
    expect(fake.values.has(`${namespace}_session_data`)).toBe(false);
  });

  it('distinguishes rate limits and outages from a wrong code without exposing issuer errors', async () => {
    const account = createHostedAccount(host);
    host.fetch.mockResolvedValueOnce(json(wire(null)));
    const setup = (await account.discover(issuer))!;
    const limited = { error: { status: 429, message: 'private issuer details' } };
    fake.sendOtp.mockResolvedValueOnce(limited);
    fake.signInOtp.mockResolvedValueOnce(limited);
    const expected = { status: 429, message: 'Too many attempts. Try again later.' };
    await expect(account.sendCode(setup, 'a@example.com')).rejects.toMatchObject(expected);
    await expect(account.signInWithCode(setup, 'a@example.com', '123456')).rejects.toMatchObject(expected);
    fake.signInOtp.mockResolvedValueOnce({ error: { status: 503 } });
    await expect(account.signInWithCode(setup, 'a@example.com', '123456')).rejects.toThrow('temporarily unavailable');
  });
  it('never leaks raw server error bodies from sendCode or team requests', async () => {
    const sentinel = 'SENTINEL_INTERNAL_DB_SECRET_42';
    const account = createHostedAccount(host);
    host.fetch.mockResolvedValueOnce(json(wire({ userId: 'p', email: 'a@example.com', orgs: [] })));
    const setup = (await account.discover(issuer))!;
    fake.sendOtp.mockResolvedValueOnce({ data: null, error: { message: sentinel } });
    await expect(account.sendCode(setup, 'a@example.com')).rejects.toThrow('Could not send the email code.');
    fake.sendOtp.mockResolvedValueOnce({ data: null, error: { message: sentinel } });
    await expect(account.sendCode(setup, 'a@example.com')).rejects.not.toThrow(sentinel);

    fake.fetch.mockResolvedValueOnce({ data: null, error: { message: sentinel } });
    await expect(account.createTeam(setup, 'Home')).rejects.toThrow('Po Cloud could not finish this request.');
    expect(fake.fetch).toHaveBeenCalledOnce();
  });
});

it.each(['X-Retry-After', 'Retry-After'])('preserves %s on IP throttles only', async (header) => {
  const account = createHostedAccount(host);
  const setup = hostedBootstrapOf(issuer, wire(null))!;
  fake.sendOtp.mockImplementationOnce(async (_, options) => {
    options.onError({ response: new Response(null, { status: 429, headers: { [header]: '17' } }) });
    return { error: { status: 429 } };
  });
  await expect(account.sendCode(setup, 'a@example.com')).rejects.toMatchObject({ status: 429, retryAfter: 17 });
  fake.sendOtp.mockResolvedValueOnce({ error: { status: 429, code: 'EMAIL_SEND_LIMITED' } });
  await expect(account.sendCode(setup, 'a@example.com')).rejects.toMatchObject({
    status: 429,
    inboxLimited: true,
    retryAfter: undefined,
  });
});

const person = { userId: 'person', email: 'test@example.com', orgs: [] };
it('persists the confirmed identity-bound ID before activation and resumes without creating twice', async () => {
  const initial = hostedBootstrapOf(issuer, wire(person))!;
  fake.fetch.mockResolvedValueOnce({ data: { id: 'created' }, error: null });
  await createHostedAccount(host).createOrganization(initial, 'Home');
  const record = [...fake.values.values()].find((value) => value.startsWith('{'))!;
  expect(JSON.parse(record)).toEqual({
    version: 1,
    issuer,
    subject: 'person',
    orgName: 'Home',
    orgId: 'created',
    createdAt: expect.any(Number),
  });
  const restarted = createHostedAccount(host);
  host.fetch.mockResolvedValueOnce(json(wire(person)));
  const recovered = (await restarted.discover(issuer))!;
  expect(recovered.pendingOrgId).toBe('created');
  const membership = { ...person, orgs: [team('other', 'Home'), team('created', 'Home')] };
  host.fetch
    .mockResolvedValueOnce(json(wire(membership)))
    .mockResolvedValueOnce(json(wire({ ...membership, org: 'created' })));
  fake.fetch.mockResolvedValueOnce({ data: {}, error: null });
  await restarted.activateTeam(recovered, recovered.pendingOrgId!);
  expect(fake.fetch.mock.calls.map(([route]) => route)).toEqual(['/organization/create', '/organization/set-active']);
  expect(fake.values.size).toBe(0);
});

it.each([0, 1, 2])(
  'reconciles a lost create response against %i memberships without choosing by name',
  async (count) => {
    const setup = hostedBootstrapOf(issuer, wire(person))!;
    fake.fetch.mockRejectedValueOnce(new TypeError('timeout'));
    await expect(createHostedAccount(host).createOrganization(setup, 'Home')).rejects.toThrow('timeout');
    const orgs = [team('a', 'Home'), team('b', 'Home')].slice(0, count);
    host.fetch.mockResolvedValueOnce(json(wire({ ...person, org: 'a', orgs })));
    const next = await createHostedAccount(host).discover(issuer);
    expect(next?.session).toMatchObject({ org: null, orgs, needsOrg: count ? 'choose' : 'create' });
    expect(fake.fetch).toHaveBeenCalledOnce();
  },
);

it.each(['subject change', 'sign-out'])('clears the pending activation on %s', async (reason) => {
  const setup = hostedBootstrapOf(issuer, wire(person))!;
  fake.fetch.mockResolvedValueOnce({ data: { id: 'created' }, error: null });
  const account = createHostedAccount(host);
  await account.createOrganization(setup, 'Home');
  if (reason === 'sign-out') await account.signOut(setup);
  else {
    host.fetch.mockResolvedValueOnce(json(wire({ ...person, userId: 'other' })));
    expect((await account.discover(issuer))?.pendingOrgId).toBeUndefined();
  }
  expect([...fake.values.keys()].some((key) => key.includes('.team'))).toBe(false);
});
