import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  values: new Map<string, string>(),
  expo: vi.fn(),
  create: vi.fn(),
  fetch: vi.fn(),
  social: vi.fn(),
  signOut: vi.fn(async () => ({ error: null })),
}));
vi.mock('@better-auth/expo/client', () => ({ expoClient: fake.expo }));
vi.mock('better-auth/client', () => ({ createAuthClient: fake.create }));
vi.mock('better-auth/client/plugins', () => ({ emailOTPClient: () => ({}) }));

import { bindClientMetadata } from '@agimon-ai/po-web-security/browser';

import { issuerNamespace } from '../src/services/accountTrust';
import { createPhoneAccount } from '../src/services/phoneAccount';
import type { PhoneAccountHost } from '../src/services/phoneAccount/type';

const host = {
  keys: { generateKey: vi.fn(), getPublicKey: vi.fn(), deleteKey: vi.fn(), sign: vi.fn(async () => 'signature') },
  secureStore: {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'unlocked',
    getItem: (key: string) => fake.values.get(key) ?? null,
    setItem: (key: string, value: string) => void fake.values.set(key, value),
    getItemAsync: async (key: string) => fake.values.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => void fake.values.set(key, value),
    deleteItemAsync: async (key: string) => void fake.values.delete(key),
  } as unknown as PhoneAccountHost['secureStore'],
  fetch: vi.fn(),
  appleCredential: vi.fn(),
  completeAuthSession: vi.fn(),
  configuredIssuer: vi.fn((): unknown => 'https://build.example'),
  purgeSnapshots: vi.fn(),
  pairedHosts: vi.fn(async () => []),
  hostRequest: vi.fn(),
} satisfies PhoneAccountHost;
const record = {
  issuer: 'https://build.example',
  subject: 'person',
  alias: 'key',
  publicKey: 'public',
  deviceId: 'phone',
  assurance: 'hardware' as const,
  trust: 'approved' as const,
};

beforeEach(() => {
  vi.clearAllMocks();
  fake.values.clear();
  fake.create.mockImplementation(() => ({
    $fetch: fake.fetch,
    signIn: { social: fake.social },
    signOut: fake.signOut,
  }));
  fake.fetch.mockResolvedValue({ data: {}, error: null });
  fake.social.mockResolvedValue({ data: {}, error: null });
  host.appleCredential.mockResolvedValue({ identityToken: 'id-token', authorizationCode: 'one-use-code' });
  host.configuredIssuer.mockReturnValue('https://build.example');
});

describe('phone issuer authentication adapter', () => {
  it('decorates Better Auth fetch per request, preserves options and refuses foreign destinations', async () => {
    let value = 'first';
    const unbind = bindClientMetadata(() => value);
    host.fetch.mockResolvedValue(new Response('{}'));
    try {
      await createPhoneAccount(host).createAccountClient('https://a.example.com');
      const send = fake.create.mock.calls[0][0].fetchOptions.customFetchImpl as typeof fetch;
      const controller = new AbortController();
      await send('https://a.example.com/api/auth/get-session', {
        headers: { cookie: 'session=1' },
        signal: controller.signal,
      });
      value = 'renamed';
      await send('https://a.example.com/api/auth/sign-out', { method: 'POST', body: '{}' });
      const first = host.fetch.mock.calls[0][1];
      expect(first).toMatchObject({ signal: controller.signal, redirect: 'error' });
      expect(new Headers(first.headers).get('cookie')).toBe('session=1');
      expect(new Headers(first.headers).get('x-po-client-metadata')).toBe('first');
      const second = host.fetch.mock.calls[1][1];
      expect(second).toMatchObject({ method: 'POST', body: '{}', redirect: 'error' });
      expect(new Headers(second.headers).get('x-po-client-metadata')).toBe('renamed');
      await expect(send('https://third.example/api/auth/get-session')).rejects.toThrow('identity home');
      await expect(send('https://a.example.com/assets/icon.png')).rejects.toThrow('identity home');
      expect(host.fetch).toHaveBeenCalledTimes(2);
    } finally {
      unbind();
    }
  });

  it('reads only build configuration and refuses missing or insecure issuer values', () => {
    const account = createPhoneAccount(host);
    expect(account.configuredIdentityIssuer()).toBe('https://build.example');
    for (const value of ['', 'http://build.example', undefined]) {
      host.configuredIssuer.mockReturnValue(value);
      expect(() => account.configuredIdentityIssuer()).toThrow();
    }
  });

  it('isolates Expo session storage per issuer and uses the registered Po callback', async () => {
    const account = createPhoneAccount(host);
    const a = await account.createAccountClient('https://a.example.com');
    await account.createAccountClient('https://b.example.com');
    expect(fake.expo.mock.calls[0][0].storagePrefix).not.toEqual(fake.expo.mock.calls[1][0].storagePrefix);
    expect(fake.expo.mock.calls[0][0]).toMatchObject({ scheme: 'po', disableCache: true, storage: host.secureStore });
    await a.social('Google');
    expect(fake.social).toHaveBeenCalledWith({ provider: 'google', callbackURL: 'po://auth/callback' });
    // Expo owns openAuthSessionAsync. This adapter never opens a second browser flow.
    expect(host.completeAuthSession).toHaveBeenCalledTimes(2);
  });

  it('forwards both Apple credentials and the fresh nonce, never an ID-token-only signup', async () => {
    const a = await createPhoneAccount(host).createAccountClient('https://a.example.com');
    await a.social('Apple');
    const nonce = host.appleCredential.mock.calls[0][0];
    expect(typeof nonce).toBe('string');
    expect(fake.fetch).toHaveBeenCalledWith('/sign-in/social', {
      method: 'POST',
      body: { provider: 'apple', idToken: { token: 'id-token', nonce }, authorizationCode: 'one-use-code' },
    });
    expect(fake.social).not.toHaveBeenCalled();
  });

  it('refuses unavailable Apple sign-in or a missing authorization code, and preserves cancellation', async () => {
    const a = await createPhoneAccount(host).createAccountClient('https://a.example.com');
    host.appleCredential.mockResolvedValueOnce(undefined);
    await expect(a.social('Apple')).rejects.toThrow('unavailable');
    host.appleCredential.mockResolvedValueOnce({ identityToken: 'id-token' });
    await expect(a.social('Apple')).rejects.toThrow('credentials needed');
    expect(fake.fetch).not.toHaveBeenCalled();
    host.appleCredential.mockRejectedValueOnce(new Error('Cancelled'));
    await expect(a.social('Apple')).rejects.toThrow('Cancelled');
    expect(fake.social).not.toHaveBeenCalled();
  });

  it('sends roster registrations with the native origin and CSRF header', async () => {
    const auth = await createPhoneAccount(host).createAccountClient('https://a.example.com');
    const body = { entry: { signature: 'signed' } };
    await auth.request('/api/networks/team/hosts', body);
    expect(fake.fetch).toHaveBeenCalledWith('https://a.example.com/api/networks/team/hosts', {
      method: 'POST',
      body,
      headers: { origin: 'po://', 'x-po-csrf': '1' },
    });
  });

  it('sends raw Global YAML and signed visibility changes as issuer PUTs with CSRF protection', async () => {
    const auth = await createPhoneAccount(host).createAccountClient('https://a.example.com');
    await auth.put('/api/account/settings?org=team&expectedHash=previous', 'voice:\n  language: en\n');
    expect(fake.fetch).toHaveBeenCalledWith(
      'https://a.example.com/api/account/settings?org=team&expectedHash=previous',
      {
        method: 'PUT',
        body: 'voice:\n  language: en\n',
        headers: { origin: 'po://', 'x-po-csrf': '1', 'content-type': 'text/yaml' },
      },
    );
    await auth.put('/api/networks/team/hosts/mac/visibility', {
      visibility: 'org',
      authorization: { signature: 'signed' },
    });
    expect(fake.fetch).toHaveBeenLastCalledWith(
      'https://a.example.com/api/networks/team/hosts/mac/visibility',
      expect.objectContaining({
        method: 'PUT',
        headers: expect.objectContaining({ 'x-po-csrf': '1', 'content-type': 'application/json' }),
      }),
    );
    fake.fetch.mockResolvedValueOnce({ error: { message: 'Settings changed' } });
    await expect(auth.put('/api/account/settings?org=team&expectedHash=stale', '')).rejects.toThrow('Settings changed');
  });
});

describe('phone account HTTP lifecycle', () => {
  it('returns the deletion deadline and clears issuer account metadata and grants immediately', async () => {
    const account = createPhoneAccount(host);
    const namespace = await issuerNamespace(record.issuer);
    fake.values.set(`${namespace}.record`, JSON.stringify(record));
    fake.values.set(`${namespace}.grants`, '[{"saved":true}]');
    const receipt = { deleted: true, deletedAt: 1_000_000, purgeDueAt: 2_593_000_000 };
    fake.fetch.mockResolvedValue({ data: receipt });
    const auth = await account.createAccountClient(record.issuer);
    expect(await auth.deleteAccount()).toEqual(receipt);
    expect(fake.fetch).toHaveBeenCalledExactlyOnceWith('/delete-account', { method: 'POST', body: {} });
    expect(await account.loadLocalAccount(record.issuer)).toBeUndefined();
    expect(fake.values.get(`${namespace}.grants`)).toBe('[]');
    expect(host.purgeSnapshots).toHaveBeenCalled();
  });

  it('revokes a lost account device through the identity registry, never the host settings API', async () => {
    fake.fetch.mockResolvedValue({ data: { revoked: true } });
    const auth = await createPhoneAccount(host).createAccountClient(record.issuer);
    await auth.revokeDevice(record, 'lost');
    expect(fake.fetch).toHaveBeenCalledExactlyOnceWith('/devices/revoke', {
      method: 'POST',
      body: expect.objectContaining({ deviceId: 'phone', targetDeviceId: 'lost', signature: 'signature' }),
    });
    await expect(auth.revokeDevice(record, 'phone')).rejects.toThrow('another trusted device');
  });

  it('does not forget the account when deletion is refused', async () => {
    const namespace = await issuerNamespace(record.issuer);
    fake.values.set(`${namespace}.grants`, '[{"saved":true}]');
    fake.fetch.mockResolvedValue({ error: { message: 'Transfer ownership first' } });
    const auth = await createPhoneAccount(host).createAccountClient(record.issuer);
    await expect(auth.deleteAccount()).rejects.toThrow('Transfer ownership');
    expect(fake.values.get(`${namespace}.grants`)).toBe('[{"saved":true}]');
  });

  it('signs out the previous issuer and invalidates provider choices before switching', async () => {
    const account = createPhoneAccount(host);
    const old = await account.selectedIdentityIssuer();
    const namespace = await issuerNamespace(old);
    fake.values.set(`${namespace}.record`, 'old-account');
    fake.values.set(`${namespace}.grants`, 'old-grants');
    const generation = account.accountGeneration.state;
    await account.selectIdentityIssuer('https://self.example');
    expect(fake.signOut).toHaveBeenCalledOnce();
    expect(fake.values.has(`${namespace}.record`)).toBe(false);
    expect(fake.values.get(`${namespace}.grants`)).toBe('[]');
    expect(account.accountGeneration.state).toBe(generation + 1);
    expect(await account.selectedIdentityIssuer()).toBe('https://self.example');
  });

  it('announces a new identity home only once it is the selected one', async () => {
    const account = createPhoneAccount(host);
    const seen: Promise<string>[] = [];
    const subscription = account.accountGeneration.subscribe(() => seen.push(account.selectedIdentityIssuer()));
    await account.selectIdentityIssuer('https://self.example');
    subscription.unsubscribe();
    expect(seen.length).toBeGreaterThan(0);
    expect(await Promise.all(seen)).toEqual(seen.map(() => 'https://self.example'));
  });

  it('switches away from an unreachable identity home and still clears its session on this phone', async () => {
    const account = createPhoneAccount(host);
    await account.selectIdentityIssuer('https://unreachable.example');
    const namespace = await issuerNamespace('https://unreachable.example');
    fake.values.set(`${namespace}.record`, 'old-account');
    // Better Auth's Expo storage: a chunk marker on the base key, the cookie spread over slot keys.
    fake.values.set(`${namespace}_cookie`, 'ba-chunks:{"count":2,"slot":0}');
    fake.values.set(`${namespace}_cookie.0.0`, 'session-token-part-1');
    fake.values.set(`${namespace}_cookie.0.1`, 'session-token-part-2');
    fake.values.set(`${namespace}_session_data`, 'cached-session');
    fake.signOut.mockRejectedValueOnce(
      new Error('fetch failed: A server with the specified hostname could not be found.'),
    );
    await account.selectIdentityIssuer('https://localhost:7735');
    expect(await account.selectedIdentityIssuer()).toBe('https://localhost:7735');
    expect(fake.values.has(`${namespace}.record`)).toBe(false);
    for (const key of [`_cookie`, `_cookie.0.0`, `_cookie.0.1`, `_session_data`])
      expect(fake.values.has(`${namespace}${key}`)).toBe(false);
  });

  it('fences cached host data synchronously when signing out, before the network call', async () => {
    const auth = await createPhoneAccount(host).createAccountClient(record.issuer);
    const signedOut = auth.signOut();
    expect(host.purgeSnapshots).toHaveBeenCalledOnce();
    await signedOut;
  });
});

describe('phone account principal for federated requests', () => {
  const save = async () => fake.values.set(`${await issuerNamespace(record.issuer)}.record`, JSON.stringify(record));
  it('admits only a session that matches the saved identity and the expected owner', async () => {
    await save();
    host.keys.getPublicKey.mockResolvedValue({ publicKey: 'public', assurance: 'hardware' });
    const getSession = vi.fn(async () => ({ data: { user: { id: 'person' } }, error: null }));
    fake.create.mockImplementation(() => ({ $fetch: fake.fetch, getSession, signOut: fake.signOut }));
    fake.fetch.mockResolvedValue({ data: { hasEnrolled: true, devices: [] }, error: null });
    const account = createPhoneAccount(host);
    expect(await account.signedInAccount(record.issuer, 'person')).toMatchObject({ auth: { issuer: record.issuer } });
    expect(await account.signedInAccount(record.issuer, 'someone-else')).toBeUndefined();
    getSession.mockResolvedValueOnce({ data: { user: { id: 'intruder' } }, error: null });
    expect(await account.signedInAccount(record.issuer)).toBeUndefined();
    getSession.mockResolvedValueOnce({ data: null, error: null } as never);
    expect(await account.signedInAccount(record.issuer)).toBeUndefined();
  });

  it('mints a network token with a device proof and refuses an empty answer', async () => {
    const account = createPhoneAccount(host);
    const auth = await account.createAccountClient(record.issuer);
    fake.fetch.mockResolvedValueOnce({ data: 'token-1', error: null });
    expect(await account.identityToken(auth, record, 'team')).toBe('token-1');
    expect(fake.fetch).toHaveBeenLastCalledWith('/identity-token', {
      method: 'POST',
      body: expect.objectContaining({ org: 'team', deviceId: 'phone', signature: 'signature' }),
    });
    fake.fetch.mockResolvedValueOnce({ data: { token: 'token-2' }, error: null });
    expect(await account.identityToken(auth, record, 'team')).toBe('token-2');
    fake.fetch.mockResolvedValueOnce({ data: '', error: null });
    await expect(account.identityToken(auth, record, 'team')).rejects.toThrow('did not return a token');
  });
});

describe('phone account device operations', () => {
  it('discovers configured providers and rejects malformed discovery', async () => {
    const auth = await createPhoneAccount(host).createAccountClient(record.issuer);
    const discovery = { data: { providers: ['apple', 'github'], emailOtp: true } };
    // The bootstrap says whether this identity home runs Po Cloud. One that says nothing, or fails, does.
    const answers = (bootstrap: unknown) => (path: string) =>
      Promise.resolve(path === '/providers' ? discovery : bootstrap);
    fake.fetch.mockImplementation(answers({ data: { cloud: false } }));
    expect(await auth.providers()).toEqual({ providers: ['apple', 'github'], emailOtp: true, cloud: false });
    expect(fake.fetch).toHaveBeenLastCalledWith(`${record.issuer}/api/auth/bootstrap`, { method: 'GET' });
    fake.fetch.mockImplementation(answers({ data: { version: 1 } }));
    expect((await auth.providers()).cloud).toBe(true);
    fake.fetch.mockImplementation(answers({ error: { message: 'Not found' } }));
    expect((await auth.providers()).cloud).toBe(true);
    fake.fetch.mockReset();
    fake.fetch.mockResolvedValue({ data: { providers: [42], emailOtp: true } });
    await expect(auth.providers()).rejects.toThrow('invalid sign-in methods');
  });

  it('rejects using a signed proof targeting the pending device', async () => {
    fake.fetch.mockResolvedValue({ data: { rejected: true } });
    await (
      await createPhoneAccount(host).createAccountClient(record.issuer)
    ).rejectDevice(record, 'pending-code', 'new-phone');
    expect(fake.fetch).toHaveBeenCalledExactlyOnceWith('/devices/approval/reject', {
      method: 'POST',
      body: {
        code: 'pending-code',
        proof: expect.objectContaining({ targetDeviceId: 'new-phone', deviceId: 'phone', signature: 'signature' }),
      },
    });
  });

  it('rotates recovery and returns the new real code and date', async () => {
    fake.fetch.mockResolvedValue({ data: { recoveryCode: 'new-private-code', createdAt: 1234 } });
    expect(await (await createPhoneAccount(host).createAccountClient(record.issuer)).rotateRecovery(record)).toEqual({
      recoveryCode: 'new-private-code',
      createdAt: 1234,
    });
    expect(fake.fetch).toHaveBeenCalledExactlyOnceWith('/devices/recovery/rotate', {
      method: 'POST',
      body: { proof: expect.objectContaining({ deviceId: 'phone', signature: 'signature' }) },
    });
  });
});

describe('phone global settings grant', () => {
  it('hands team settings to the host of that team, naming it both ways, and to no other computer', async () => {
    fake.values.set(`${await issuerNamespace(record.issuer)}.record`, JSON.stringify(record));
    host.keys.getPublicKey.mockResolvedValue({ publicKey: 'public', assurance: 'hardware' });
    const getSession = vi.fn(async () => ({ data: { user: { id: 'person' } }, error: null }));
    fake.create.mockImplementation(() => ({ $fetch: fake.fetch, getSession, signOut: fake.signOut }));
    fake.fetch.mockImplementation(async (path: string) =>
      path === '/devices'
        ? { data: { hasEnrolled: true, devices: [{ deviceId: 'phone', trust: 'approved', revocationEpoch: 0 }] } }
        : path === '/identity-token'
          ? {
              data: `header.${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 600 }))}.signature`,
              error: null,
            }
          : // A team is no network of computers: it has no roster.
            { data: null, error: { message: 'Network not found' } },
    );
    const person = { issuer: record.issuer, subject: 'person' };
    host.pairedHosts.mockResolvedValue([
      // A team host is someone else's computer: its pairing is tied to no account on this phone.
      { id: 'team-host', federationHostId: 'home' },
      { id: 'guest-host', federationHostId: 'guest' },
      { id: 'own-laptop', federationHostId: 'laptop', person },
      { id: 'stranger', federationHostId: 'home', person: { ...person, subject: 'someone-else' } },
    ] as never);
    const posted: { id: string; path: string; body: string }[] = [];
    host.hostRequest.mockImplementation((id: string) => async (path: string, init?: { body?: string }) => {
      if (path !== '/api/compositions') posted.push({ id, path, body: init?.body ?? '' });
      return Response.json(
        id === 'team-host'
          ? { network: { hostId: 'home', networkId: 'theirs', enrollmentGeneration: 2, team: 'team' } }
          : {
              network: {
                hostId: id === 'guest-host' ? 'guest' : 'laptop',
                networkId: id === 'guest-host' ? 'other' : 'own',
              },
            },
      );
    });
    const account = createPhoneAccount(host);
    await account.grantGlobalSettings(record.issuer, 'team');
    expect(posted.map(({ id, path }) => [id, path])).toEqual([['team-host', '/api/network/settings-consent']]);
    expect(JSON.parse(posted[0].body).payload).toMatchObject({
      subject: 'person',
      deviceKeyId: 'phone',
      networkId: 'team',
      workspaceId: 'account',
      callingHostId: 'home',
      targetHostId: 'home',
      callingEnrollmentGeneration: 2,
      targetEnrollmentGeneration: 2,
      operations: ['settings.global.read'],
    });
    // Their own network's settings go to their own computers, never to a host that only admits their team.
    await account.grantGlobalSettings(record.issuer, 'own');
    expect(posted.slice(1).map(({ id, body }) => [id, JSON.parse(body).payload.targetHostId])).toEqual([
      ['own-laptop', 'po-cloud'],
    ]);
  });
});
