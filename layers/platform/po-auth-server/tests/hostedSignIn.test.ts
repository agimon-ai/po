import { Script } from 'node:vm';

import type { AuthBootstrap } from '@agimon-ai/po-core';
import { NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import { openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import { base32 } from '@better-auth/utils/base32';
import { createOTP } from '@better-auth/utils/otp';
import { afterEach, expect, it } from 'vitest';

import { createIdentityHome, type IdentityHomePorts } from '../src/exports';
import { createIdentityPairing } from '../src/services/identityPairing';
import { IDENTITY_WEB_ROUTES, identityWebResponse } from '../src/services/identityWebRoutes';
const issuer = 'http://localhost:3000';
const homes: Awaited<ReturnType<typeof createIdentityHome>>[] = [];
afterEach(async () => {
  for (const home of homes.splice(0)) await home.close();
});

async function setup(
  purgePersonalOrg?: IdentityHomePorts['purgePersonalOrg'],
  language?: IdentityHomePorts['language'],
  now?: () => number,
) {
  const mail: { to: string; subject: string; text: string; key?: string }[] = [];
  const invited: string[] = [];
  const home = await createIdentityHome(
    {
      issuer,
      jwtKeyWrap: 'test-only-identity-wrap-secret-0123456789',
      filename: ':memory:',
      emailPassword: true,
      deviceSignIn: { verificationUri: `${issuer}/device`, clientId: 'po-desktop' },
      invitationUrl: `${issuer}/invitations/`,
    },
    {
      crypto: NodeWebSecurityCryptoLive,
      sqlite: { abiVersion: 1 as const, open: (file: string) => openNodeSqliteDatabase(file) },
      email: {
        async send(message) {
          mail.push(message);
        },
      },
      language,
      now,
      invited: async (invite) => {
        invited.push(invite.email);
      },
      ...(purgePersonalOrg ? { purgePersonalOrg } : {}),
    },
  );
  homes.push(home);
  const call = (path: string, body?: unknown, cookie = '') =>
    home.fetch(
      new Request(`${issuer}/api/auth/${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json', origin: issuer, ...(cookie ? { cookie } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const codeFor = (email: string) => /\b\d{6}\b/.exec(mail.filter((message) => message.to === email).at(-1)!.text)![0];
  const signIn = async (email: string) => {
    expect((await call('email-otp/send-verification-otp', { email, type: 'sign-in' })).status).toBe(200);
    const response = await call('sign-in/email-otp', { email, otp: codeFor(email) });
    expect(response.status, await response.clone().text()).toBe(200);
    return response.headers.get('set-cookie')!.split(';')[0]!;
  };
  return { home, mail, invited, call, signIn };
}

const cookies = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');

it('requires Better Auth MFA after email OTP and magic links, consuming backup codes without granting device trust', async () => {
  const s = await setup();
  const email = 'mfa@example.test';
  const other = await s.signIn(email);
  const session = await s.signIn(email);
  const setupResponse = await s.call('two-factor/enable', {}, session);
  expect(setupResponse.status).toBe(200);
  const { totpURI, backupCodes } = (await setupResponse.json()) as { totpURI: string; backupCodes: string[] };
  const otp = createOTP(base32.decode(new URL(totpURI).searchParams.get('secret')!));
  const verified = await s.call('two-factor/verify-totp', { code: await otp.totp() }, session);
  expect(verified.status).toBe(200);
  expect((await s.call('devices', undefined, other)).status).toBe(401);
  expect((await s.call('devices', undefined, cookies(verified))).status).toBe(200);
  await s.home.database.run('DELETE FROM identity_email_send');
  const stored = await s.home.database.get<{ backupCodes: string }>('SELECT backupCodes FROM twoFactor');
  expect(stored?.backupCodes.includes(backupCodes[0]!)).toBe(false);
  await s.call('sign-out', {}, cookies(verified));
  const challenge = async () => {
    await s.call('email-otp/send-verification-otp', { email, type: 'sign-in' });
    const code = /\b\d{6}\b/.exec(s.mail.at(-1)!.text)![0];
    const response = await s.call('sign-in/email-otp', { email, otp: code });
    const body = (await response.json()) as { twoFactorRedirect?: boolean };
    expect(body.twoFactorRedirect).toBe(true);
    expect('token' in body).toBe(false);
    expect(Boolean(await s.home.signedIn(new Headers({ cookie: cookies(response) })))).toBe(false);
    expect((await s.call('devices', undefined, cookies(response))).status).toBe(401);
    return cookies(response);
  };
  const code = backupCodes[0]!;
  const recovered = await s.call('two-factor/verify-backup-code', { code }, await challenge());
  expect(recovered.status).toBe(200);
  const proof = {
    deviceId: 'untrusted',
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60000,
    nonce: crypto.randomUUID(),
    org: '',
    publicKey: '',
    signature: '',
  };
  expect((await s.call('devices/enroll', proof, cookies(recovered))).status).toBe(401);
  expect((await s.call('devices/recovery/code', { proof, recoveryCode: code }, cookies(recovered))).status).toBe(401);
  expect((await s.call('identity-token', proof, cookies(recovered))).ok).toBe(false);
  const devices = await s.call('devices', undefined, cookies(recovered));
  expect(devices.status).toBe(200);
  expect(await devices.json()).toMatchObject({ devices: [], hasEnrolled: false });
  const next = await challenge();
  expect((await s.call('two-factor/verify-backup-code', { code }, next)).ok).toBe(false);
  expect((await s.call('two-factor/verify-totp', { code: await otp.totp() }, next)).status).toBe(200);
  await s.home.database.run('DELETE FROM identity_email_send');
  expect((await s.call('sign-in/magic-link', { email, callbackURL: '/pair' })).status).toBe(200);
  const link = s.mail.at(-1)!.text.match(/https?:[^\s]+/u)![0];
  const redirect = await s.home.fetch(new Request(link));
  expect(Boolean(await s.home.signedIn(new Headers({ cookie: cookies(redirect) })))).toBe(false);
  expect(redirect.headers.get('location')).toBe('/api/auth/browser/two-factor?next=%2Fpair');
  expect((await s.call('two-factor/verify-totp', { code: await otp.totp() }, cookies(redirect))).status).toBe(200);
});

it('requires the password for credential accounts and challenges sign-in until authenticator verification', async () => {
  const s = await setup();
  const email = 'credentials@example.test';
  const password = crypto.randomUUID();
  expect((await s.call('sign-up/email', { email, password, name: 'Credentials' })).status).toBe(200);
  const link = /https?:\/\/\S+/u.exec(s.mail.at(-1)!.text)![0];
  const session = cookies(await s.home.fetch(new Request(link, { headers: { origin: issuer } })));
  expect((await s.call('two-factor/enable', {}, session)).ok).toBe(false);
  const enabled = await s.call('two-factor/enable', { password }, session);
  expect(enabled.status).toBe(200);
  const { totpURI } = (await enabled.json()) as { totpURI: string };
  const otp = createOTP(base32.decode(new URL(totpURI).searchParams.get('secret')!));
  const activated = await s.call('two-factor/verify-totp', { code: await otp.totp() }, session);
  expect(activated.status).toBe(200);
  expect((await s.call('two-factor/get-totp-uri', { password }, cookies(activated))).ok).toBe(false);
  const challenge = await s.call('sign-in/email', { email, password });
  expect(((await challenge.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect).toBe(true);
  expect((await s.call('devices', undefined, cookies(challenge))).status).toBe(401);
  const verified = await s.call('two-factor/verify-totp', { code: await otp.totp() }, cookies(challenge));
  expect(verified.status).toBe(200);
  expect((await s.call('two-factor/generate-backup-codes', { password }, cookies(verified))).status).toBe(200);
  expect((await s.call('two-factor/disable', {}, cookies(verified))).ok).toBe(false);
  expect((await s.call('two-factor/disable', { password }, cookies(verified))).status).toBe(200);
  expect((await s.home.database.all('SELECT id FROM twoFactor')).length).toBe(0);
});
it('serves nonce-locked MFA pages, gating management and allowing only local continuations', async () => {
  const s = await setup();
  const { security, challenge, signIn, org } = IDENTITY_WEB_ROUTES;
  const page = async (path: string, cookie = '') =>
    (await identityWebResponse(new Request(issuer + path, { headers: { cookie } }), s.home))!;
  expect((await page(security)).headers.get('location')).toBe(signIn + '?next=' + encodeURIComponent(security));
  const session = await s.signIn('security@example.test');
  const pages = [await page(security, session), await page(challenge + '?next=//other.example')];
  for (const response of pages) {
    expect(response.headers.get('cache-control')).toBe('no-store');
    const html = await response.text();
    const script = html.match(/<script nonce="[^"]+">([\s\S]+?)<\/script>/u)![1]!;
    expect(() => new Script(script)).not.toThrow();
    expect(html).not.toContain('other.example');
    if (response === pages[1]) expect(script).toContain(JSON.stringify(org));
  }
});
it('bootstraps signed out with every configured method, then the session and its one team', async () => {
  const s = await setup();
  const signedOut = (await (await s.call('bootstrap')).json()) as AuthBootstrap;
  expect(signedOut).toEqual({
    version: 1,
    issuer,
    authBasePath: '/api/auth',
    methods: {
      emailPassword: true,
      magicLink: true,
      emailOtp: true,
      emailConfigured: true,
      deviceSignIn: true,
      providers: [],
    },
    session: null,
    cloud: true,
  });
  const cookie = await s.signIn('ada@example.com');
  expect(((await (await s.call('bootstrap', undefined, cookie)).json()) as AuthBootstrap).session).toMatchObject({
    email: 'ada@example.com',
    org: null,
    needsOrg: 'create',
    orgs: [],
  });
  const team = (await (await s.call('organization/create', { name: 'Lab', slug: 'lab' }, cookie)).json()) as {
    id: string;
  };
  const after = ((await (await s.call('bootstrap', undefined, cookie)).json()) as AuthBootstrap).session;
  expect(after).toMatchObject({ org: team.id, orgName: 'Lab', role: 'owner', needsOrg: null });
  const foreign = await s.home.fetch(
    new Request(`${issuer}/api/auth/bootstrap`, { headers: { origin: 'https://evil.example', cookie } }),
  );
  expect(foreign.status).toBe(403);
});

it('auto-selects only a sole membership and rechecks an explicit team selection', async () => {
  const s = await setup();
  const email = 'teams@example.com';
  const cookie = await s.signIn(email);
  const create = async (slug: string) =>
    (await (await s.call('organization/create', { name: slug, slug }, cookie)).json()) as { id: string };
  const first = await create('first');
  const session = (token: string) => s.home.signedIn(new Headers({ cookie: token }));
  expect(await session(await s.signIn(email))).toMatchObject({ org: first.id, needsOrg: null });
  await create('second');
  const fresh = await s.signIn(email);
  expect(await session(fresh)).toMatchObject({ org: null, needsOrg: 'choose' });
  const select = (organizationId: string) => s.call('organization/set-active', { organizationId }, fresh);
  expect((await select('missing')).ok).toBe(false);
  expect(await session(fresh)).toMatchObject({ org: null, needsOrg: 'choose' });
  expect((await select(first.id)).ok).toBe(true);
  expect(await session(fresh)).toMatchObject({ org: first.id, needsOrg: null });
});

it('says in the bootstrap when it runs no Po Cloud, as a Node host does not', async () => {
  const home = await createIdentityHome(
    { issuer, jwtKeyWrap: 'test-only-identity-wrap-secret-0123456789', filename: ':memory:', cloud: false },
    {
      crypto: NodeWebSecurityCryptoLive,
      sqlite: { abiVersion: 1 as const, open: (file: string) => openNodeSqliteDatabase(file) },
      email: { async send() {} },
    },
  );
  homes.push(home);
  const answer = (await (await home.fetch(new Request(`${issuer}/api/auth/bootstrap`))).json()) as AuthBootstrap;
  expect(answer.cloud).toBe(false);
});

it('creates and returns to the same account with one six-digit code per browser sign-in', async () => {
  const s = await setup();
  const email = 'browser@example.com';
  const first = await s.signIn(email);
  const account = await s.home.signedIn(new Headers({ cookie: first }));
  expect(account?.email).toBe(email);
  const returning = await s.signIn(email);
  expect(returning).not.toBe(first);
  expect((await s.home.signedIn(new Headers({ cookie: returning })))?.userId).toBe(account?.userId);
  expect(s.mail).toHaveLength(2);
});

it('signs up with a password only after the mailed link verifies the address', async () => {
  const s = await setup();
  const signUp = await s.call('sign-up/email', {
    email: 'grace@example.com',
    password: 'correct horse 42',
    name: 'Grace',
  });
  expect(signUp.status, await signUp.clone().text()).toBe(200);
  const verify = s.mail.filter((message) => message.to === 'grace@example.com').at(-1)!;
  expect(verify.subject).toBe('Confirm your Po email');
  expect(verify.key).toMatch(/^v2:po-auth:verify-email:[0-9a-f]{64}$/);
  expect((await s.call('sign-in/email', { email: 'grace@example.com', password: 'correct horse 42' })).status).toBe(
    403,
  );
  const link = new URL(/https?:\/\/\S+/.exec(verify.text)![0]);
  const verified = await s.home.fetch(new Request(link, { headers: { origin: issuer }, redirect: 'manual' }));
  expect(verified.status).toBeLessThan(400);
  const cookie = verified.headers.get('set-cookie')!.split(';')[0]!;
  expect(await s.home.signedIn(new Headers({ cookie }))).toMatchObject({ email: 'grace@example.com' });
  const signedIn = await s.call('sign-in/email', { email: 'grace@example.com', password: 'correct horse 42' });
  expect(signedIn.status, await signedIn.clone().text()).toBe(200);
});

it('signs Po Desktop in with a device code, into the team its person chose, with the session cookie', async () => {
  const s = await setup();
  expect((await s.call('device/code', { client_id: 'someone-else' })).status).toBe(400);
  const started = (await (await s.call('device/code', { client_id: 'po-desktop' })).json()) as {
    device_code: string;
    user_code: string;
  };
  const cookie = await s.signIn('lin@example.com');
  const first = (await (await s.call('organization/create', { name: 'One', slug: 'one' }, cookie)).json()) as {
    id: string;
  };
  const second = (await (await s.call('organization/create', { name: 'Two', slug: 'two' }, cookie)).json()) as {
    id: string;
  };
  // Another person's team is refused, and nothing is recorded.
  const other = await s.signIn('mallory@example.com');
  const theirs = (await (await s.call('organization/create', { name: 'Theirs', slug: 'theirs' }, other)).json()) as {
    id: string;
  };
  // The device page claims the code for the signed-in person before they answer it.
  const claimed = await s.call(`device?user_code=${started.user_code}`, undefined, cookie);
  expect(claimed.status, await claimed.clone().text()).toBe(200);
  const refused = await s.call(
    'device/organization',
    { userCode: started.user_code, organizationId: theirs.id },
    cookie,
  );
  expect(refused.status).toBe(403);
  const chose = await s.call('device/organization', { userCode: started.user_code, organizationId: first.id }, cookie);
  expect(chose.status, await chose.clone().text()).toBe(200);
  expect((await s.call('device/approve', { userCode: started.user_code }, cookie)).status).toBe(200);
  const token = await s.call('device/token', {
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    device_code: started.device_code,
    client_id: 'po-desktop',
  });
  expect(token.status, await token.clone().text()).toBe(200);
  const desktop = token.headers.get('set-cookie')!.split(';')[0]!;
  const session = ((await (await s.call('bootstrap', undefined, desktop)).json()) as AuthBootstrap).session!;
  expect(session.org).toBe(first.id);
  expect(session.orgs.map((team) => team.org).sort()).toEqual([first.id, second.id].sort());
  // The code is spent: a second poll never mints another session.
  const replay = await s.call('device/token', {
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    device_code: started.device_code,
    client_id: 'po-desktop',
  });
  expect(replay.status).toBe(400);
});

it('lets one network check a device code ten times a minute, not five per half hour', async () => {
  const s = await setup();
  const started = (await (await s.call('device/code', { client_id: 'po-desktop' })).json()) as { user_code: string };
  const cookie = await s.signIn('retry@example.com');
  const check = (address: string) =>
    s.home.fetch(
      new Request(`${issuer}/api/auth/device?user_code=${started.user_code}`, {
        headers: { cookie, origin: issuer, 'cf-connecting-ip': address },
      }),
    );
  // Five page loads and Allow clicks used to lock this person out for the code's whole 30-minute life.
  for (let attempt = 0; attempt < 10; attempt++) expect((await check('198.51.100.20')).status).toBe(200);
  expect((await check('198.51.100.20')).status).toBe(429);
  // Another network is not starved by this one.
  expect((await check('198.51.100.21')).status).toBe(200);
});

it('signs Po Desktop into the only team of a person who was never asked to choose', async () => {
  const s = await setup();
  const started = (await (await s.call('device/code', { client_id: 'po-desktop' })).json()) as {
    device_code: string;
    user_code: string;
  };
  const cookie = await s.signIn('solo@example.com');
  const team = (await (await s.call('organization/create', { name: 'Solo', slug: 'solo' }, cookie)).json()) as {
    id: string;
  };
  expect((await s.call(`device?user_code=${started.user_code}`, undefined, cookie)).status).toBe(200);
  expect((await s.call('device/approve', { userCode: started.user_code }, cookie)).status).toBe(200);
  const token = await s.call('device/token', {
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    device_code: started.device_code,
    client_id: 'po-desktop',
  });
  const desktop = token.headers.get('set-cookie')!.split(';')[0]!;
  // The Team page reads the active team, which only the session itself carries.
  const full = await s.call('organization/get-full-organization', undefined, desktop);
  expect(full.status, await full.clone().text()).toBe(200);
  expect(((await full.json()) as { id: string }).id).toBe(team.id);
});

it('signs a person with one team into that team on every later sign-in, and never picks between several', async () => {
  const s = await setup();
  const first = await s.signIn('again@example.com');
  const team = (await (await s.call('organization/create', { name: 'Again', slug: 'again' }, first)).json()) as {
    id: string;
  };
  // A phone signing in to an account that already has its team: the Team page reads the active team.
  const later = await s.signIn('again@example.com');
  const full = await s.call('organization/get-full-organization', undefined, later);
  expect(full.status, await full.clone().text()).toBe(200);
  expect(((await full.json()) as { id: string }).id).toBe(team.id);
  await s.call('organization/create', { name: 'Second', slug: 'second' }, later);
  const several = await s.signIn('again@example.com');
  expect(((await (await s.call('bootstrap', undefined, several)).json()) as AuthBootstrap).session?.org).toBeNull();
});

it('limits mail to one address atomically, however many requests race for it', async () => {
  const s = await setup();
  const sends = await Promise.all(
    Array.from({ length: 6 }, () =>
      s.call('email-otp/send-verification-otp', { email: 'race@example.com', type: 'sign-in' }),
    ),
  );
  expect(sends.map((response) => response.status).sort((a, b) => a - b)).toEqual([200, 200, 200, 429, 429, 429]);
  expect(s.mail.filter((message) => message.to === 'race@example.com')).toHaveLength(3);
  // Magic links count against the same address.
  expect((await s.call('sign-in/magic-link', { email: 'race@example.com' })).status).toBe(429);
});

it('mails invitations as links to the invitation page, and tells the host so it can push', async () => {
  const s = await setup();
  const cookie = await s.signIn('owner@example.com');
  const team = (await (await s.call('organization/create', { name: 'Crew', slug: 'crew' }, cookie)).json()) as {
    id: string;
  };
  const invited = await s.call(
    'organization/invite-member',
    { email: 'new@example.com', role: 'member', organizationId: team.id },
    cookie,
  );
  expect(invited.status, await invited.clone().text()).toBe(200);
  const message = s.mail.filter((entry) => entry.to === 'new@example.com').at(-1)!;
  expect(message.subject).toBe('Join Crew on Po');
  expect(message.text).toContain(`${issuer}/invitations/`);
  expect(s.invited).toEqual(['new@example.com']);
  // The mail says 7 days, so the invitation lasts that long.
  const { expiresAt } = (await invited.json()) as { expiresAt: string };
  const days = (new Date(expiresAt).getTime() - Date.now()) / 86_400_000;
  expect(days).toBeGreaterThan(6.9);
  expect(days).toBeLessThan(7.1);
});

it('limits sign-in per stated caller address, reading a forwarded chain only past trusted proxies', async () => {
  const home = await createIdentityHome(
    {
      issuer,
      jwtKeyWrap: 'test-only-identity-wrap-secret-0123456789',
      filename: ':memory:',
      clientAddress: { header: 'x-peer', trustedProxies: ['10.0.0.1'] },
    },
    {
      crypto: NodeWebSecurityCryptoLive,
      sqlite: { abiVersion: 1 as const, open: (file: string) => openNodeSqliteDatabase(file) },
      email: { async send() {} },
    },
  );
  homes.push(home);
  let sent = 0;
  const send = (headers: Record<string, string>) =>
    home
      .fetch(
        new Request(`${issuer}/api/auth/email-otp/send-verification-otp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: issuer, ...headers },
          body: JSON.stringify({ email: `limit-${(sent += 1)}@example.com`, type: 'sign-in' }),
        }),
      )
      .then((response) => response.status);
  // A header the caller chose never moves them to another bucket.
  for (const spoofed of ['198.51.100.1', '198.51.100.2', '198.51.100.3'])
    expect(await send({ 'x-peer': '203.0.113.5', 'cf-connecting-ip': spoofed, 'x-forwarded-for': spoofed })).toBe(200);
  expect(await send({ 'x-peer': '203.0.113.5', 'cf-connecting-ip': '198.51.100.4' })).toBe(429);
  // Behind the trusted proxy each person has their own bucket, and a forged first hop does not change it.
  for (let attempt = 0; attempt < 3; attempt += 1)
    expect(await send({ 'x-peer': `192.0.2.${attempt}, 198.51.100.7, 10.0.0.1` })).toBe(200);
  expect(await send({ 'x-peer': '192.0.2.9, 198.51.100.7, 10.0.0.1' })).toBe(429);
  expect(await send({ 'x-peer': '198.51.100.8, 10.0.0.1' })).toBe(200);
  // A request the host could not place is still limited, in one shared bucket.
  const unplaced = [await send({}), await send({}), await send({}), await send({})];
  expect(unplaced).toEqual([200, 200, 200, 429]);
});

it('deletes a team for its owner: members are out at once, and the purge stays pending until it succeeds', async () => {
  const purges: string[] = [];
  let storesUp = false;
  let time = Date.now();
  const s = await setup(
    async (org) => {
      purges.push(org);
      if (!storesUp) return { status: 'pending' };
      return { status: 'complete', receipt: org };
    },
    undefined,
    () => time,
  );
  const owner = await s.signIn('owner@example.com');
  const team = (await (await s.call('organization/create', { name: 'Lab', slug: 'lab' }, owner)).json()) as {
    id: string;
  };
  const invitation = (await (
    await s.call(
      'organization/invite-member',
      { organizationId: team.id, email: 'bo@example.com', role: 'admin' },
      owner,
    )
  ).json()) as { id: string };
  const admin = await s.signIn('bo@example.com');
  expect((await s.call('organization/accept-invitation', { invitationId: invitation.id }, admin)).status).toBe(200);
  const session = async (cookie: string) => (await s.home.signedIn(new Headers({ cookie })))!;
  expect(await session(admin)).toMatchObject({ org: team.id, role: 'admin' });

  // Only the owner, and the team a request names: an admin's delete changes nothing.
  expect((await s.call('organization/delete', { organizationId: team.id }, admin)).status).toBe(403);
  expect(purges).toEqual([]);
  expect((await s.call('organization/delete', { organizationId: team.id }, owner)).status).toBe(200);
  for (const cookie of [owner, admin]) {
    const after = await session(cookie);
    expect(after).toMatchObject({ org: null, needsOrg: 'create', orgs: [] });
    expect(await s.home.isOrgMember(after.userId, team.id)).toBe(false);
  }
  // The purge failed, so it is still owed; the next drain finishes it and nothing is owed after.
  expect(purges).toEqual([team.id]);
  time += 1000;
  expect(await s.home.drainOutbox()).toMatchObject({ pending: 1 });
  storesUp = true;
  time += 2000;
  expect(await s.home.drainOutbox()).toMatchObject({ pending: 0, failed: [] });
  expect(purges).toEqual([team.id, team.id, team.id]);
  expect((await s.call('organization/delete', { organizationId: team.id }, owner)).status).toBe(403);
});

it('names the one team a person owns for the host that admits it, and never picks between several', async () => {
  const s = await setup();
  const owner = await s.signIn('owner@example.com');
  const ownerId = (await s.home.signedIn(new Headers({ cookie: owner })))!.userId;
  // The Personal organization made for a hub claim is not a team.
  await s.home.personalOrg(ownerId);
  expect(await s.home.ownedTeam(ownerId)).toBeUndefined();

  const team = (await (await s.call('organization/create', { name: 'Lab', slug: 'lab' }, owner)).json()) as {
    id: string;
  };
  const invitation = (await (
    await s.call(
      'organization/invite-member',
      { organizationId: team.id, email: 'bo@example.com', role: 'admin' },
      owner,
    )
  ).json()) as { id: string };
  const admin = await s.signIn('bo@example.com');
  const adminId = (await s.home.signedIn(new Headers({ cookie: admin })))!.userId;
  expect(await s.home.ownedTeam(ownerId)).toEqual({
    org: team.id,
    members: [{ subject: ownerId, role: 'owner', orgIncarnation: 1 }],
  });
  expect((await s.call('organization/accept-invitation', { invitationId: invitation.id }, admin)).status).toBe(200);
  expect(await s.home.ownedTeam(ownerId)).toEqual({
    org: team.id,
    members: [
      { subject: ownerId, role: 'owner', orgIncarnation: 1 },
      { subject: adminId, role: 'admin', orgIncarnation: 1 },
    ],
  });
  // An admin of a team does not own it, so it is not theirs to host.
  expect(await s.home.ownedTeam(adminId)).toBeUndefined();

  await s.call('organization/create', { name: 'Second', slug: 'second' }, owner);
  expect(await s.home.ownedTeam(ownerId)).toBe('several');
  const source = s.home.hostTeamSource(ownerId, team.id);
  expect(await source.team(ownerId)).toMatchObject({
    org: team.id,
    members: [{ subject: ownerId }, { subject: adminId }],
  });
  expect(await source.team(adminId)).toBeUndefined();
  const before = await s.home.database.get<{ id: string; createdAt: number }>(
    'SELECT id, createdAt FROM member WHERE organizationId=? AND userId=?',
    team.id,
    adminId,
  );
  await s.home.database.run('DELETE FROM member WHERE id=?', before!.id);
  expect(await source.team(ownerId)).toMatchObject({ members: [{ subject: ownerId }] });
  await s.home.database.run(
    "INSERT INTO member(id, organizationId, userId, role, createdAt) VALUES(?,?,?,'admin',?)",
    before!.id,
    team.id,
    adminId,
    before!.createdAt,
  );
  expect(await source.team(ownerId)).toMatchObject({
    members: [{ subject: ownerId }, { subject: adminId, orgIncarnation: 2 }],
  });
  expect(await source.settings!(adminId, team.id)).toEqual({ yaml: '' });
  expect(await source.settings!(adminId, 'other')).toBeUndefined();
  expect(await source.settings!('outsider', team.id)).toBeUndefined();
  await s.home.database.run("UPDATE member SET role='admin' WHERE organizationId=? AND userId=?", team.id, ownerId);
  expect(await source.team(ownerId)).toBeUndefined();
  expect(await source.settings!(adminId, team.id)).toBeUndefined();
});

it('serves the existing account pages on Node without approving Desktop or accepting redirect URLs', async () => {
  const s = await setup();
  const web = (path: string, cookie = '') =>
    identityWebResponse(new Request(`${issuer}${path}`, { headers: { cookie } }), s.home);
  expect(await web('/api/workspaces')).toBeUndefined();
  const signIn = (await web(`${IDENTITY_WEB_ROUTES.signIn}?next=${encodeURIComponent('//evil.example')}`))!;
  expect(signIn.headers.get('cache-control')).toBe('no-store');
  expect(signIn.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  expect(await signIn.text()).toContain(`const next="${IDENTITY_WEB_ROUTES.org}"`);
  const started = (await (await s.call('device/code', { client_id: 'po-desktop' })).json()) as {
    device_code: string;
    user_code: string;
  };
  const target = `${IDENTITY_WEB_ROUTES.device}?user_code=${started.user_code}`;
  const signedOut = (await web(target))!;
  expect(signedOut.status).toBe(302);
  expect(signedOut.headers.get('location')).toBe(`${IDENTITY_WEB_ROUTES.signIn}?next=${encodeURIComponent(target)}`);
  expect((await web(`${IDENTITY_WEB_ROUTES.device}?user_code=${encodeURIComponent('<script>')}`))!.status).toBe(400);
  const cookie = await s.signIn('node-desktop@example.com');
  const teamPage = await (await web(target, cookie))!.text();
  expect(teamPage).toContain('Name your team');
  expect(teamPage).toContain('Signed in as node-desktop@example.com');
  await s.call('organization/create', { name: 'Node team', slug: 'node-team' }, cookie);
  const devicePage = await (await web(target, cookie))!.text();
  expect(devicePage).toContain('Allow this Po host?');
  expect(devicePage).not.toContain('Po Desktop');
  expect(devicePage).toContain('inputmode="text" autocapitalize="characters"');
  expect((await web(IDENTITY_WEB_ROUTES.org, cookie))!.headers.get('location')).toBe('/pair');
  // Signed in already: the sign-in page sends the browser on, still only to an allowed page.
  const again = (await web(`${IDENTITY_WEB_ROUTES.signIn}?next=${encodeURIComponent(target)}`, cookie))!;
  expect(again.status).toBe(302);
  expect(again.headers.get('location')).toBe(target);
  expect(
    (await web(`${IDENTITY_WEB_ROUTES.signIn}?next=${encodeURIComponent('//evil.example')}`, cookie))!.headers.get(
      'location',
    ),
  ).toBe(IDENTITY_WEB_ROUTES.org);
  // Switching teams survives sign-in, and with one team there is nothing to choose.
  const teamSwitch = `${IDENTITY_WEB_ROUTES.org}?switch=1`;
  expect((await web(teamSwitch))!.headers.get('location')).toBe(
    `${IDENTITY_WEB_ROUTES.signIn}?next=${encodeURIComponent(teamSwitch)}`,
  );
  expect((await web(teamSwitch, cookie))!.headers.get('location')).toBe('/pair');
  await s.call('organization/create', { name: 'Second team', slug: 'second-team' }, cookie);
  const chooser = await (await web(teamSwitch, cookie))!.text();
  expect(chooser).toContain('Choose a team');
  expect(chooser).toContain('Use {team}');
  const pending = await s.call('device/token', {
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    device_code: started.device_code,
    client_id: 'po-desktop',
  });
  expect(pending.status).toBe(400);
  expect(await pending.json()).toMatchObject({ error: 'authorization_pending' });
  const invitePath = `${IDENTITY_WEB_ROUTES.invitations}test-invitation`;
  expect((await web(invitePath))!.headers.get('location')).toBe(
    `${IDENTITY_WEB_ROUTES.signIn}?next=${encodeURIComponent(invitePath)}`,
  );
  expect(await (await web(invitePath, cookie))!.text()).toContain('Join a team on Po');
});

it('switches the Node browser account only with a same-origin CSRF-checked sign-out', async () => {
  const s = await setup();
  const cookie = await s.signIn('node-browser@example.com');
  const signOut = (origin: string, csrf?: string) =>
    identityWebResponse(
      new Request(`${issuer}${IDENTITY_WEB_ROUTES.ownerSession}`, {
        method: 'DELETE',
        headers: { cookie, origin, ...(csrf ? { 'x-po-csrf': csrf } : {}) },
      }),
      s.home,
    );
  expect((await signOut('https://evil.example', '1'))!.status).toBe(403);
  expect((await signOut(issuer))!.status).toBe(403);
  expect(await s.home.signedIn(new Headers({ cookie }))).not.toBeNull();
  expect((await signOut(issuer, '1'))!.status).toBe(200);
  expect(await s.home.signedIn(new Headers({ cookie }))).toBeNull();
});

it('binds a verified account to one pairing and host, once, with expiry, CSRF and membership checks', async () => {
  const s = await setup();
  let now = 1000;
  const pairing = createIdentityPairing(issuer, s.home, () => now);
  const input = { requestId: 'pending-pairing', hostPublicKey: 'a'.repeat(90) };
  const cookie = await s.signIn('pairing-account@example.com');
  const issue = (body: unknown = input, overrides: Record<string, string> = {}) =>
    pairing.fetch(
      new Request(`${issuer}/api/auth/pairing-proof`, {
        method: 'POST',
        headers: { cookie, origin: issuer, 'x-po-csrf': '1', 'content-type': 'application/json', ...overrides },
        body: JSON.stringify(body),
      }),
    );
  expect((await issue(input, { cookie: '' }))!.status).toBe(401);
  expect((await issue(input, { origin: 'https://evil.example' }))!.status).toBe(403);
  expect((await issue(input, { 'x-po-csrf': '' }))!.status).toBe(403);
  expect((await issue())!.status).toBe(409);
  const team = (await (
    await s.call('organization/create', { name: 'Pairing team', slug: 'pairing-team' }, cookie)
  ).json()) as { id: string };
  expect((await issue({ ...input, subject: 'somebody-else' }))!.status).toBe(400);
  expect((await issue({ ...input, requestId: 'invalid/request' }))!.status).toBe(400);
  expect((await issue({ padding: 'x'.repeat(3000) }))!.status).toBe(413);
  const mint = async () => {
    const response = (await issue())!;
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const result = (await response.json()) as { proof: string; expiresAt: number };
    expect(result.proof).toMatch(/^[0-9a-f]{64}$/u);
    expect(result.expiresAt).toBe(now + 60_000);
    return result.proof;
  };
  const subject = (await s.home.signedIn(new Headers({ cookie })))!.userId;
  const proof = await mint();
  const answers = await Promise.all([pairing.consume(proof, input), pairing.consume(proof, input)]);
  expect(answers).toEqual([{ issuer, subject, org: team.id }, undefined]);
  const wrongHost = await mint();
  expect(await pairing.consume(wrongHost, { ...input, hostPublicKey: 'b'.repeat(90) })).toBeUndefined();
  expect(await pairing.consume(wrongHost, input)).toBeUndefined();
  const wrongPairing = await mint();
  expect(await pairing.consume(wrongPairing, { ...input, requestId: 'another-pairing' })).toBeUndefined();
  const expired = await mint();
  now += 60_000;
  expect(await pairing.consume(expired, input)).toBeUndefined();
  for (let i = 0; i < 8; i += 1) await mint();
  expect((await issue())!.status).toBe(429);
  pairing.clear();
  const removed = await mint();
  expect((await s.call('organization/delete', { organizationId: team.id }, cookie)).status).toBe(200);
  expect(await pairing.consume(removed, input)).toBeUndefined();
});

it('negotiates request-local auth language and safely renders all account page scripts', async () => {
  const { authLanguage } = await import('../src/services/authLocale');
  const { AuthWebPages } = await import('../src/services/authWebPages');
  const { formatMessage } = await import('@agimon-ai/po-core/locale');
  const source = () => ({
    locales: () => ['zh-CN'],
    register: () => () => {},
    t: (locale: string | undefined, key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
      formatMessage(locale === 'zh-CN' ? `中文 ${key}: ${fallback}` : fallback, vars),
  });
  const choose = (header: string) => authLanguage(new Headers({ 'accept-language': header }), source);
  expect(choose('fr;q=1,zh-Hans-CN;q=0.8,en;q=0.5').locale).toBe('zh-CN');
  expect(choose('zh-CN;q=0,en').locale).toBe('en');
  expect(choose('zh-CN;q=2,not_a_locale').locale).toBe('en');
  expect(choose('en;q=1,zh;q=.5').locale).toBe('en');
  expect(authLanguage(new Headers({ 'accept-language': 'zh-CN' })).locale).toBe('en');
  const malicious = '</script><script>alert(1)</script><img src=x onerror=alert(1)>';
  const chinese = choose('zh-CN');
  const pages = new AuthWebPages(IDENTITY_WEB_ROUTES, () => 'test-nonce', {
    ...chinese,
    t: (key, fallback, vars) => chinese.t(key, fallback, vars) + malicious,
  });
  const results = [
    ...[true, false].flatMap((emailPassword) =>
      [true, false].map((magicLink) => pages.signIn({ emailPassword, magicLink, google: true, github: true })),
    ),
    pages.signIn({ emailOtp: true, emailPassword: false, magicLink: false, google: false, github: false }),
    pages.invitation(malicious),
    pages.org('create', [], '/pair', `user&${malicious}@example.com`),
    pages.org('choose', [{ org: 'one', name: malicious, role: 'owner' }], '/pair'),
    pages.device('ABCD-EFGH', malicious, { orgs: [], active: null }),
    pages.forgotPassword(),
    pages.resetPassword(),
  ];
  for (const response of results) {
    const html = await response.text();
    expect(html).toContain('<html lang="zh-CN">');
    expect(html).toContain('中文 auth.');
    expect(html).not.toContain(malicious);
    expect(html).toContain('&lt;/script&gt;');
    expect(html.match(/<script /g)).toHaveLength(1);
    expect(response.headers.get('content-security-policy')).toBe(
      "default-src 'none'; script-src 'nonce-test-nonce'; style-src 'nonce-test-nonce'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
    );
    expect(html.match(/<input[^>]*type="email"/g)?.length ?? 0).toBeLessThanOrEqual(1);
    for (const [svg] of html.matchAll(/<svg\b[^]*?<\/svg>/g)) {
      expect(svg).not.toMatch(/\s(?:style|on\w+|(?:xlink:)?href)\s*=|<(?:img|image|script)\b/i);
    }
    if (html.includes('auth.account.signedInAs')) expect(html).toContain('user&amp;&lt;/script&gt;');
    const script = /<script nonce="test-nonce">([\s\S]*)<\/script>/.exec(html)![1]!;
    // Compilation verifies embedded copy cannot break JS syntax; no page code or requests execute.
    expect(() => new Script(script)).not.toThrow();
  }
  const english = new AuthWebPages(IDENTITY_WEB_ROUTES, () => 'test-nonce', choose('en'));
  expect(await english.signIn({ emailPassword: true, magicLink: true, google: false, github: false }).text()).toContain(
    '<html lang="en">',
  );
  const methods = { emailPassword: true, magicLink: true, google: true, github: false };
  const otp = await english.signIn({ ...methods, emailOtp: true }).text();
  expect(otp.match(/autocomplete="one-time-code"/g)).toHaveLength(1);
  expect(otp).toContain('<button id="verify" disabled>');
  expect(otp).toContain('<details id="more"><summary>More options</summary><form id="email-form">');
  expect(otp.indexOf('Email me a code')).toBeLessThan(otp.indexOf('data-provider="google"'));
  expect(await english.signIn(methods).text()).not.toContain('one-time-code');
  // Providers show in a fixed order and only when configured; the page uses the shared theme tokens.
  const providers = await english
    .signIn({ emailPassword: false, magicLink: false, google: true, github: true, microsoft: true, apple: false })
    .text();
  expect([...providers.matchAll(/data-provider="(\w+)"/g)].map((match) => match[1])).toEqual([
    'google',
    'microsoft',
    'github',
  ]);
  expect(providers).toContain('--po-selected:');
  expect(providers).toContain('prefers-color-scheme: dark');
});

it('runs the device page with one code check shared by load and Allow, and says why a check failed', async () => {
  const { AuthWebPages } = await import('../src/services/authWebPages');
  const pages = new AuthWebPages(IDENTITY_WEB_ROUTES, () => 'test-nonce');
  const html = await pages.device('ABCD-EFGH', 'kim@example.com').text();
  const script = /<script nonce="test-nonce">([\s\S]*)<\/script>/.exec(html)![1]!;
  // Runs the real page script against a minimal DOM. Each answer is one GET /device result: a status, or a network failure.
  const run = async (answers: (number | 'offline')[]) => {
    const elements = new Map<string, Record<string, unknown>>();
    const element = (id: string) => {
      if (!elements.has(id)) {
        const listeners: Record<string, () => void> = {};
        elements.set(id, {
          id,
          value: '',
          textContent: '',
          hidden: false,
          listeners,
          classList: { add: () => undefined },
          focus: () => undefined,
          closest: () => ({ hidden: false }),
          addEventListener: (type: string, listener: () => void) => (listeners[type] = listener),
        });
      }
      return elements.get(id)!;
    };
    const checks: string[] = [];
    const posts: string[] = [];
    const fetch = async (url: string, init?: { method?: string }) => {
      if (init?.method === 'POST') {
        posts.push(url);
        return new Response('{}');
      }
      checks.push(url);
      const answer = answers.shift() ?? 200;
      if (answer === 'offline') throw new TypeError('Failed to fetch');
      return answer === 200 ? Response.json({}) : new Response('{}', { status: answer });
    };
    const document = { title: 'Allow this Po host?', getElementById: element };
    new Script(script).runInNewContext({ document, fetch, JSON, Map, Object, String, encodeURIComponent });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
    await settle();
    const allow = async () => {
      (element('allow').listeners as Record<string, () => void>).click!();
      await settle();
    };
    return { checks, posts, allow, text: (id: string) => element(id).textContent, element };
  };

  const shared = await run([200]);
  await shared.allow();
  expect(shared.checks).toHaveLength(1);
  expect(shared.posts).toEqual([`${IDENTITY_WEB_ROUTES.authBase}/device/approve`]);
  expect(shared.text('title')).toBe('Signed in. Go back to the Po host. You can close this tab.');
  expect(shared.text('scope')).toBe('Allow lets it act as you. You can sign it out later on that device.');

  // An expired code says so on load and blocks Allow until the person types another code.
  const stale = await run([404]);
  expect(stale.text('error')).toBe(
    'That code has expired or was already used. Start again on the device that showed it.',
  );
  expect(stale.element('allow').disabled).toBe(true);
  (stale.element('code').listeners as Record<string, () => void>).input!();
  expect(stale.element('allow').disabled).toBe(false);

  const limited = await run([429, 429]);
  await limited.allow();
  expect(limited.text('error')).toBe('Too many tries from this network. Wait a minute, then try again.');
  expect(limited.posts).toEqual([]);

  // A failed check is never kept: the next Allow checks again and succeeds.
  const offline = await run(['offline', 'offline', 200]);
  await offline.allow();
  expect(offline.text('error')).toBe('Po could not be reached. Check your connection, then try again.');
  await offline.allow();
  expect(offline.checks).toHaveLength(3);
  expect(offline.posts).toHaveLength(1);
});

it('explains a failed callback by its code and the step that sent the person back, and never hides an error', async () => {
  const { AuthWebPages } = await import('../src/services/authWebPages');
  const html = await new AuthWebPages(IDENTITY_WEB_ROUTES, () => 'test-nonce')
    .signIn({ emailPassword: true, magicLink: true, google: true, github: false })
    .text();
  const script = /<script nonce="test-nonce">([\s\S]*)<\/script>/.exec(html)![1]!;
  expect(script).toContain("tagged('from=social')");
  expect(script).toContain("tagged('from=link')");
  expect(script).toContain("tagged('verified=1&from=verify')");
  const shown = (search: string) => {
    const elements = new Map<string, { textContent: string; addEventListener: () => void }>();
    const getElementById = (id: string) => {
      if (!elements.has(id)) elements.set(id, { textContent: '', addEventListener: () => undefined });
      return elements.get(id)!;
    };
    const document = { getElementById, querySelectorAll: () => [] };
    new Script(script).runInNewContext({
      document,
      location: { search },
      URLSearchParams,
      JSON,
      Object,
      String,
      encodeURIComponent,
    });
    return { error: getElementById('error').textContent, status: getElementById('status').textContent };
  };
  expect(shown('?error=access_denied&from=social').error).toBe(
    'Sign-in was cancelled before it finished. Try again when you are ready.',
  );
  expect(shown('?error=mystery&from=social').error).toBe('Sign-in with that provider did not finish. Try again.');
  expect(shown('?error=TOKEN_EXPIRED&from=link').error).toBe('That link has expired. Request a new one.');
  const verify = shown('?verified=1&from=verify&error=INVALID_TOKEN');
  expect(verify.error).toBe('That confirmation link did not work. Sign in and Po will send a new one.');
  expect(verify.status).toBe('');
  expect(shown('?verified=1&from=verify').status).toBe('Email confirmed. Sign in to continue.');
});

it('resets a password from a mailed link, only on a host that can mail, and recovers from a used or expired link', async () => {
  const s = await setup();
  const web = (path: string, home: Parameters<typeof identityWebResponse>[1] = s.home) =>
    identityWebResponse(new Request(`${issuer}${path}`), home);
  // The pages live under /browser/, so Better Auth's own reset endpoints still reach it.
  expect(await web('/api/auth/reset-password')).toBeUndefined();
  expect(await web('/api/auth/request-password-reset')).toBeUndefined();
  expect(await (await web(IDENTITY_WEB_ROUTES.signIn))!.text()).toContain(
    `href="${IDENTITY_WEB_ROUTES.forgotPassword}"`,
  );
  expect(await (await web(IDENTITY_WEB_ROUTES.forgotPassword))!.text()).toContain('Email me a reset link');
  expect(await (await web(IDENTITY_WEB_ROUTES.resetPassword))!.text()).toContain('Choose a new password');
  // Without a mail sender no link can arrive: no reset link, and the pages send the person back to sign in.
  const unmailed = {
    ...s.home,
    bootstrap: async (headers: Headers) => {
      const found = await s.home.bootstrap(headers);
      return { ...found, methods: { ...found.methods, emailConfigured: false } };
    },
  };
  expect(await (await web(IDENTITY_WEB_ROUTES.signIn, unmailed))!.text()).not.toContain('Forgot your password?');
  for (const path of [IDENTITY_WEB_ROUTES.forgotPassword, IDENTITY_WEB_ROUTES.resetPassword]) {
    const sent = (await web(path, unmailed))!;
    expect(sent.status).toBe(302);
    expect(sent.headers.get('location')).toBe(IDENTITY_WEB_ROUTES.signIn);
  }

  // The real round trip: a mailed link lands on the reset page with a token that works once.
  const email = 'reset@example.com';
  expect((await s.call('sign-up/email', { email, password: 'first-password', name: 'Reset' })).status).toBe(200);
  expect(
    (await s.call('request-password-reset', { email, redirectTo: IDENTITY_WEB_ROUTES.resetPassword })).status,
  ).toBe(200);
  const link = /https?:\/\/\S+\/reset-password\/\S+/.exec(mail(s, email))![0];
  const landed = await s.home.fetch(new Request(link));
  const location = new URL(landed.headers.get('location')!, issuer);
  expect(location.pathname).toBe(IDENTITY_WEB_ROUTES.resetPassword);
  const token = location.searchParams.get('token')!;
  expect(token).toBeTruthy();
  expect((await s.call('reset-password', { newPassword: 'second-password', token })).status).toBe(200);
  const reused = await s.call('reset-password', { newPassword: 'third-password', token });
  expect(reused.status).toBe(400);
  expect(await reused.json()).toMatchObject({ code: 'INVALID_TOKEN' });
  const unknown = await s.home.fetch(new Request(link.replace(/reset-password\/[^?]+/, 'reset-password/unknown')));
  expect(new URL(unknown.headers.get('location')!, issuer).searchParams.get('error')).toBe('INVALID_TOKEN');

  // The page script: busy while saving, then sign-in; an expired link hides the form and offers a new one.
  const { AuthWebPages } = await import('../src/services/authWebPages');
  const html = await new AuthWebPages(IDENTITY_WEB_ROUTES, () => 'test-nonce').resetPassword().text();
  const script = /<script nonce="test-nonce">([\s\S]*)<\/script>/.exec(html)![1]!;
  const page = (search: string, answer: () => Promise<Response>) => {
    const elements = new Map<string, Record<string, unknown>>();
    const element = (id: string) => {
      if (!elements.has(id)) {
        const listeners: Record<string, (event?: unknown) => void> = {};
        elements.set(id, {
          id,
          value: 'a-new-password',
          textContent: '',
          hidden: id === 'again',
          disabled: false,
          listeners,
          checkValidity: () => true,
          setAttribute: () => undefined,
          addEventListener: (type: string, listener: () => void) => (listeners[type] = listener),
        });
      }
      return elements.get(id)!;
    };
    const replaced: string[] = [];
    const sent: unknown[] = [];
    const fetch = async (_url: string, init: { body: string }) => {
      sent.push(JSON.parse(init.body));
      return answer();
    };
    new Script(script).runInNewContext({
      document: { getElementById: element },
      location: { search, pathname: IDENTITY_WEB_ROUTES.resetPassword, replace: (to: string) => replaced.push(to) },
      history: { replaceState: () => undefined },
      fetch,
      URLSearchParams,
      JSON,
      Object,
      String,
    });
    const submit = () =>
      (element('reset-form').listeners as Record<string, (event: unknown) => void>).submit!({
        preventDefault: () => undefined,
      });
    return { element, replaced, sent, submit, text: (id: string) => element(id).textContent };
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
  let release: (response: Response) => void = () => undefined;
  const good = page('?token=abc', () => new Promise((resolve) => (release = resolve)));
  expect(good.text('error')).toBe('');
  good.submit();
  expect(good.element('submit').disabled).toBe(true);
  release(Response.json({ status: true }));
  await settle();
  expect(good.sent).toEqual([{ newPassword: 'a-new-password', token: 'abc' }]);
  expect(good.replaced).toEqual([`${IDENTITY_WEB_ROUTES.signIn}?reset=1`]);

  const expiredText = 'This reset link has expired or was already used. Ask for a new one.';
  const expired = page('?error=INVALID_TOKEN', () => Promise.resolve(Response.json({})));
  expect(expired.text('error')).toBe(expiredText);
  expect(expired.element('reset-form').hidden).toBe(true);
  expect(expired.element('again').hidden).toBe(false);

  const used = page('?token=old', () => Promise.resolve(Response.json({ code: 'INVALID_TOKEN' }, { status: 400 })));
  used.submit();
  await settle();
  expect(used.text('error')).toBe(expiredText);
  expect(used.element('again').hidden).toBe(false);
  expect(used.element('submit').disabled).toBe(false);
});

function mail(s: Awaited<ReturnType<typeof setup>>, to: string): string {
  return s.mail.filter((message) => message.to === to).at(-1)!.text;
}

it.each([
  ['Error', 'EMAIL_DELIVERY_FAILED'],
  ['TimeoutError', 'EMAIL_DELIVERY_TIMEOUT'],
])('reports %s without exposing email provider details', async (name, code) => {
  const { authMail } = await import('../src/services/identityHome/hostedSignIn');
  const mail = authMail({
    async send({ to }) {
      throw Object.assign(new Error('Provider rejected ' + to), { name });
    },
  });
  await expect(
    mail.link('verify-email', 'ada@example.test', 'https://example.test/verify', 'token'),
  ).rejects.toMatchObject({
    status: 'SERVICE_UNAVAILABLE',
    body: { code, message: 'The email could not be sent. Try again in a moment.' },
  });
});
it('localizes every email variant without changing delivery identifiers or substituting data twice', async () => {
  const { authMail } = await import('../src/services/identityHome/hostedSignIn');
  const { formatMessage } = await import('@agimon-ai/po-core/locale');
  const sent: { to: string; subject: string; text: string; key?: string }[] = [];
  const mail = authMail(
    {
      async send(message) {
        sent.push(message);
      },
    },
    () => ({
      locales: () => ['zh-CN'],
      register: () => () => {},
      t: (locale, _key, fallback, vars) => formatMessage((locale === 'zh-CN' ? '中文 ' : '') + fallback, vars),
    }),
  );
  const headers = new Headers({ 'accept-language': 'zh-CN' });
  const url = 'https://example.test/verify?token=unchanged';
  for (const kind of ['verify-email', 'magic-link', 'reset-password', 'invitation'] as const) {
    await mail.link(kind, 'ada@example.test', url, 'private-token', '{url}', 'Team', headers);
    expect(sent.at(-1)?.subject).toMatch(/^中文 /);
    expect(sent.at(-1)?.text).toContain(url);
    expect(sent.at(-1)?.key).toMatch(/^v2:po-auth:[a-z-]+:[0-9a-f]{64}$/);
  }
  expect(sent.at(-1)?.text).toContain('{url} invited');
  for (const type of ['sign-in', 'email-verification', 'forget-password', 'change-email'] as const) {
    await mail.code('ada@example.test', '123456', type, headers);
    expect(sent.at(-1)?.text).toContain('123456');
    expect(sent.at(-1)?.text).toMatch(/^中文 /);
    expect(sent.at(-1)?.key).toMatch(/^v2:po-auth:email-otp:[a-z-]+:[0-9a-f]{64}$/);
  }
  await mail.link('magic-link', 'ada@example.test', url, 'private-token');
  expect(sent.at(-1)?.subject).toBe('Your Po sign-in link');
});

it('passes each initiating request language through Better Auth mail callbacks and browser routes', async () => {
  const { formatMessage } = await import('@agimon-ai/po-core/locale');
  const source: NonNullable<IdentityHomePorts['language']> = () => ({
    locales: () => ['zh-CN'],
    register: () => () => {},
    t: (locale, _key, fallback, vars) => formatMessage((locale === 'zh-CN' ? '中文 ' : '') + fallback, vars),
  });
  const s = await setup(undefined, source);
  const post = (path: string, body: unknown, language: string, cookie = '') =>
    s.home.fetch(
      new Request(`${issuer}/api/auth/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: issuer, 'accept-language': language, cookie },
        body: JSON.stringify(body),
      }),
    );
  expect((await post('sign-in/magic-link', { email: 'link@example.test' }, 'zh-CN')).status).toBe(200);
  expect(s.mail.at(-1)?.subject).toBe('中文 Your Po sign-in link');
  expect(
    (await post('email-otp/send-verification-otp', { email: 'code@example.test', type: 'sign-in' }, 'en')).status,
  ).toBe(200);
  expect(s.mail.at(-1)?.subject).toBe('Your Po sign-in code');
  expect(
    (await post('email-otp/send-verification-otp', { email: 'code-zh@example.test', type: 'sign-in' }, 'zh-CN')).status,
  ).toBe(200);
  expect(s.mail.at(-1)?.subject).toBe('中文 Your Po sign-in code');
  expect(
    (await post('sign-up/email', { email: 'verify@example.test', password: 'correct horse 42', name: 'Ada' }, 'zh-CN'))
      .status,
  ).toBe(200);
  expect(s.mail.at(-1)?.subject).toBe('中文 Confirm your Po email');
  expect((await post('request-password-reset', { email: 'verify@example.test' }, 'zh-CN')).status).toBe(200);
  expect(s.mail.at(-1)?.subject).toBe('中文 Reset your Po password');
  const cookie = await s.signIn('owner-locale@example.test');
  const team = await post('organization/create', { name: 'Lab', slug: 'locale-lab' }, 'en', cookie);
  const { id } = (await team.json()) as { id: string };
  expect(
    (
      await post(
        'organization/invite-member',
        { email: 'invited-locale@example.test', role: 'member', organizationId: id },
        'zh-CN',
        cookie,
      )
    ).status,
  ).toBe(200);
  expect(s.mail.at(-1)?.subject).toBe('中文 Join Lab on Po');
  const page = await identityWebResponse(
    new Request(`${issuer}${IDENTITY_WEB_ROUTES.signIn}`, { headers: { 'accept-language': 'zh-Hans-CN' } }),
    s.home,
    source,
  );
  expect(await page!.text()).toContain('<html lang="zh-CN">');
});
