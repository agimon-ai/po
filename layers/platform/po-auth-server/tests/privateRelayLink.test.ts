import { createHash, generateKeyPairSync, sign } from 'node:crypto';

import { NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import { openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import { attestationBytes } from '@agimon-ai/po-web-security';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createIdentityHome } from '../src/exports';

const issuer = 'https://po.example.test';
const verificationUri = `${issuer}/api/auth/browser/device`;
const homes: Awaited<ReturnType<typeof createIdentityHome>>[] = [];
beforeEach(() => {
  // Better Auth spaces polls by its own clock: the test moves it instead of waiting.
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterEach(async () => {
  vi.useRealTimers();
  for (const home of homes.splice(0)) await home.close();
});

/** Past Better Auth's 5 second polling interval. */
const nextPoll = () => vi.setSystemTime(Date.now() + 6_000);

/** A host key and the id a host derives from it. */
function hostKeys() {
  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const publicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  return { keys, publicKey, hostId: `relay-${createHash('sha256').update(publicKey).digest('base64url')}` };
}
type Host = ReturnType<typeof hostKeys>;

async function setup(settings: { privateRelay?: boolean } = {}) {
  let code = '';
  const home = await createIdentityHome(
    {
      issuer,
      jwtKeyWrap: 'test-only-identity-wrap-secret-0123456789',
      filename: ':memory:',
      deviceSignIn: { verificationUri, clientId: 'po-desktop' },
      ...(settings.privateRelay === false ? {} : { privateRelay: true }),
    },
    {
      crypto: NodeWebSecurityCryptoLive,
      sqlite: { abiVersion: 1 as const, open: (file: string) => openNodeSqliteDatabase(file) },
      email: {
        async send(message: { text: string }) {
          code = /\b\d{6}\b/.exec(message.text)?.[0] ?? message.text;
        },
      },
    },
  );
  homes.push(home);
  const call = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
    home.fetch(
      new Request(`${issuer}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  async function signIn(email: string) {
    await call('/api/auth/email-otp/send-verification-otp', { email, type: 'sign-in' });
    const response = await call('/api/auth/sign-in/email-otp', { email, otp: code, name: email });
    const user = ((await response.json()) as { user: { id: string } }).user;
    return { subject: user.id, cookie: response.headers.get('set-cookie')!.split(';')[0]! };
  }
  const person = await signIn('person@example.com');
  const org = (await home.ensurePersonalOrg(person.subject, 'cloud-workspace')).orgId;
  const browser = (cookie: string) => ({ cookie, origin: issuer, 'x-po-csrf': '1' });
  const host = hostKeys();
  async function start(target: Host = host, label = 'Studio Mac') {
    const response = await call('/api/auth/device/code', {
      client_id: 'po-relay-host',
      hostId: target.hostId,
      publicKey: target.publicKey,
      label,
    });
    return { response, body: (await response.clone().json()) as Record<string, string> };
  }
  const finish = (deviceCode: string, target: Host = host, fields = [issuer, deviceCode]) =>
    call('/api/auth/private-relay/link/finish', {
      device_code: deviceCode,
      signature: sign('sha256', attestationBytes('po/private-relay-link/v1', fields), {
        key: target.keys.privateKey,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url'),
    });
  /** What the device page does on Allow: claim the code, then approve it as the signed-in person. */
  async function allow(userCode: string, who = person, answer: 'approve' | 'deny' = 'approve') {
    const claimed = await call(`/api/auth/device?user_code=${userCode}`, undefined, browser(who.cookie));
    expect(claimed.status).toBe(200);
    const response = await call(`/api/auth/device/${answer}`, { userCode }, browser(who.cookie));
    expect(response.status, await response.clone().text()).toBe(200);
    return (await claimed.json()) as Record<string, unknown>;
  }
  return { home, call, signIn, person, org, host, start, finish, allow, browser };
}

it('links a host only after the member allows its device code, once, and never signs the host in', async () => {
  const t = await setup();
  const { response, body: link } = await t.start();
  expect(response.status).toBe(200);
  expect(link.verification_uri_complete).toBe(`${verificationUri}?user_code=${link.user_code}`);
  expect(link.verification_uri_complete).not.toContain(link.device_code);
  const pending = await t.finish(link.device_code!);
  expect(pending.status).toBe(400);
  expect(await pending.json()).toMatchObject({ error: 'authorization_pending' });
  expect(await t.home.privateRelayHostEnrollment(t.org, t.host.hostId)).toBeUndefined();

  // The page learns it is a relay link, and for which computer, only after the person claims the code.
  expect(await t.allow(link.user_code!)).toMatchObject({ relay_label: 'Studio Mac', client_id: 'po-relay-host' });
  // Better Auth's own token endpoint never turns a relay code into a session.
  const token = await t.call('/api/auth/device/token', {
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    device_code: link.device_code,
    client_id: 'po-relay-host',
  });
  expect(token.status).toBe(400);
  expect(token.headers.get('set-cookie')).toBeNull();

  nextPoll();
  const linked = await t.finish(link.device_code!);
  expect(linked.status, await linked.clone().text()).toBe(200);
  expect(await linked.json()).toEqual({ org: t.org, hostId: t.host.hostId, subject: t.person.subject });
  expect(await t.home.privateRelayHostEnrollment(t.org, t.host.hostId)).toEqual({
    publicKey: t.host.publicKey,
    generation: 1,
  });
  nextPoll();
  const again = await t.finish(link.device_code!);
  expect(again.status).toBe(400);
  expect(await again.json()).toMatchObject({ error: 'invalid_grant' });
});

it('needs the key the host asked with, and leaves the code waiting when the proof is wrong', async () => {
  const t = await setup();
  const { body: link } = await t.start();
  await t.allow(link.user_code!);
  const stranger = await t.finish(link.device_code!, hostKeys());
  expect(stranger.status).toBe(400);
  expect(await stranger.json()).toMatchObject({ error: 'invalid_grant' });
  const otherIssuer = await t.finish(link.device_code!, t.host, ['https://elsewhere.test', link.device_code!]);
  expect(otherIssuer.status).toBe(400);
  expect(await t.home.privateRelayHostEnrollment(t.org, t.host.hostId)).toBeUndefined();
  nextPoll();
  expect((await t.finish(link.device_code!)).status).toBe(200);
});

it('ends the link when the member denies it', async () => {
  const t = await setup();
  const { body: link } = await t.start();
  await t.allow(link.user_code!, t.person, 'deny');
  const denied = await t.finish(link.device_code!);
  expect(denied.status).toBe(400);
  expect(await denied.json()).toMatchObject({ error: 'access_denied' });
  expect(await t.home.privateRelayHostEnrollment(t.org, t.host.hostId)).toBeUndefined();
});

it('links into the team the member chose on the device page', async () => {
  const t = await setup();
  const created = await t.call(
    '/api/auth/organization/create',
    { name: 'Second', slug: 'second-team' },
    t.browser(t.person.cookie),
  );
  expect(created.status, await created.clone().text()).toBe(200);
  const second = ((await created.json()) as { id: string }).id;
  const { body: link } = await t.start();
  const chosen = await t.call(
    '/api/auth/device/organization',
    { userCode: link.user_code, organizationId: second },
    t.browser(t.person.cookie),
  );
  expect(chosen.status, await chosen.clone().text()).toBe(200);
  await t.allow(link.user_code!);
  expect(await (await t.finish(link.device_code!)).json()).toMatchObject({ org: second });
  expect(await t.home.privateRelayHostEnrollment(second, t.host.hostId)).toBeDefined();
  expect(await t.home.privateRelayHostEnrollment(t.org, t.host.hostId)).toBeUndefined();
});

it('never overrides a legacy roster or hub enrollment', async () => {
  const t = await setup();
  await t.home.database.run(
    "INSERT INTO identity_roster_host (networkId, hostId, subject, entry) VALUES (?,?,?,'{}')",
    t.org,
    t.host.hostId,
    t.person.subject,
  );
  expect((await t.start()).response.status).toBe(400);

  const hub = hostKeys();
  const { body: link } = await t.start(hub);
  await t.allow(link.user_code!);
  // A legacy enrollment that appears after approval still wins at redemption.
  await t.home.database.run(
    "INSERT INTO identity_hub (hostId, subject, publicKey, deviceKeyId, enrollmentGeneration) VALUES (?,?,?,'d',1)",
    hub.hostId,
    t.person.subject,
    hub.publicKey,
  );
  expect((await t.finish(link.device_code!, hub)).status).toBe(400);
  expect(await t.home.privateRelayHostEnrollment(t.org, hub.hostId)).toBeUndefined();
});

it('unlinks a host, and a later link bumps the generation', async () => {
  const t = await setup();
  const first = (await t.start()).body;
  await t.allow(first.user_code!);
  expect((await t.finish(first.device_code!)).status).toBe(200);
  const unlink = await t.call(
    '/api/auth/private-relay/link/unlink',
    { org: t.org, hostId: t.host.hostId },
    t.browser(t.person.cookie),
  );
  expect(unlink.status).toBe(200);
  expect(await t.home.privateRelayHostEnrollment(t.org, t.host.hostId)).toBeUndefined();

  const next = (await t.start()).body;
  await t.allow(next.user_code!);
  expect((await t.finish(next.device_code!)).status).toBe(200);
  expect(await t.home.privateRelayHostEnrollment(t.org, t.host.hostId)).toEqual({
    publicKey: t.host.publicKey,
    generation: 2,
  });
});

it('refuses a malformed relay request, and keeps Po Desktop sign-in as it was', async () => {
  const t = await setup();
  const bad = await t.call('/api/auth/device/code', {
    client_id: 'po-relay-host',
    hostId: 'relay-short',
    publicKey: '!',
    label: '',
  });
  expect(bad.status).toBe(400);
  const mismatch = await t.call('/api/auth/device/code', {
    client_id: 'po-relay-host',
    hostId: t.host.hostId,
    publicKey: hostKeys().publicKey,
    label: 'Another computer',
  });
  expect(mismatch.status).toBe(400);
  expect((await t.call('/api/auth/device/code', { client_id: 'po-desktop' })).status).toBe(200);
  expect((await t.call('/api/auth/device/code', { client_id: 'someone-else' })).status).toBe(400);
});

it('asks no relay code, and redeems none, while the relay is off', async () => {
  const t = await setup({ privateRelay: false });
  const { response } = await t.start();
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: 'invalid_client' });
  expect((await t.call('/api/auth/private-relay/link/finish', { device_code: 'x', signature: 'y' })).status).toBe(404);
});

it('lists only the signed-in person’s live links in the active team, without keys', async () => {
  const t = await setup();
  const first = (await t.start()).body;
  await t.allow(first.user_code!);
  expect((await t.finish(first.device_code!)).status).toBe(200);
  const active = await t.call(
    '/api/auth/organization/set-active',
    { organizationId: t.org },
    t.browser(t.person.cookie),
  );
  expect(active.status, await active.clone().text()).toBe(200);

  expect(await t.home.privateRelayLinkedHosts(t.person.cookie)).toEqual([
    { hostId: t.host.hostId, label: 'Studio Mac', generation: 1, publicKey: t.host.publicKey },
  ]);
  expect(await t.home.privateRelayLinkedHost(t.person.cookie, t.host.hostId)).toEqual({
    hostId: t.host.hostId,
    label: 'Studio Mac',
    generation: 1,
    publicKey: t.host.publicKey,
  });
  expect(await t.home.privateRelayLinkedHost(t.person.cookie, 'relay-unknown')).toBeUndefined();
  const expected = { org: t.org, userId: t.person.subject };
  expect(await t.home.privateRelayLinkedHost(t.person.cookie, t.host.hostId, expected)).toMatchObject({
    generation: 1,
  });
  expect(await t.home.privateRelayLinkedHosts(t.person.cookie, { ...expected, org: 'other-team' })).toEqual([]);
  expect(
    await t.home.privateRelayLinkedHost(t.person.cookie, t.host.hostId, { ...expected, userId: 'another-person' }),
  ).toBeUndefined();
  // No session, and another person's session, see nothing.
  expect(await t.home.privateRelayLinkedHosts('')).toEqual([]);
  expect(await t.home.privateRelayLinkedHosts('better-auth.session_token=forged')).toEqual([]);
  const other = await t.signIn('other@example.com');
  expect(await t.home.privateRelayLinkedHosts(other.cookie)).toEqual([]);
  expect(await t.home.privateRelayLinkedHost(other.cookie, t.host.hostId)).toBeUndefined();

  // A removed membership ends discovery even before the revoke trigger is considered.
  await t.home.database.run('DELETE FROM member WHERE userId = ? AND organizationId = ?', t.person.subject, t.org);
  expect(await t.home.privateRelayLinkedHosts(t.person.cookie)).toEqual([]);
});

it('does not list an unlinked host', async () => {
  const t = await setup();
  const first = (await t.start()).body;
  await t.allow(first.user_code!);
  expect((await t.finish(first.device_code!)).status).toBe(200);
  await t.call('/api/auth/organization/set-active', { organizationId: t.org }, t.browser(t.person.cookie));
  await t.call(
    '/api/auth/private-relay/link/unlink',
    { org: t.org, hostId: t.host.hostId },
    t.browser(t.person.cookie),
  );
  expect(await t.home.privateRelayLinkedHosts(t.person.cookie)).toEqual([]);
  expect(await t.home.privateRelayLinkedHost(t.person.cookie, t.host.hostId)).toBeUndefined();
});

it('bounds relay rows and settings reads under repeated and concurrent traffic', async () => {
  const samples: Record<string, number[]> = {};
  let active = 0;
  let peak = 0;
  async function measure<A>(name: string, task: () => Promise<A>) {
    const start = performance.now();
    peak = Math.max(peak, ++active);
    try {
      return await task();
    } finally {
      active--;
      (samples[name] ??= []).push(performance.now() - start);
    }
  }
  const t = await setup();
  const db = t.home.database;
  const headers = t.browser(t.person.cookie);
  expect((await t.call('/api/auth/organization/set-active', { organizationId: t.org }, headers)).ok).toBe(true);
  for (let i = 0; i < 32; i++)
    await db.run(
      'INSERT INTO identity_relay_member (org,hostId,subject,publicKey,label,createdAt) VALUES (?,?,?,?,?,?)',
      t.org,
      'host' + i,
      t.person.subject,
      'key',
      'host',
      i,
    );
  const all = vi.spyOn(db, 'all');
  const get = vi.spyOn(db, 'get');
  const lookup = () => t.home.privateRelayLinkedHost(t.person.cookie, 'host31');
  for (let i = 0; i < 20; i++) {
    expect(await measure('warm', lookup)).toMatchObject({ hostId: 'host31' });
    await Promise.all(Array.from({ length: 4 }, () => measure('concurrent', lookup)));
  }
  let rows = 0;
  for (const [index, [sql]] of all.mock.calls.entries()) {
    if (sql.includes('FROM identity_relay_member')) rows += (await all.mock.results[index]!.value).length;
  }
  for (const [index, [sql]] of get.mock.calls.entries()) {
    if (sql.includes('FROM identity_relay_member') && (await get.mock.results[index]!.value)) rows++;
  }
  all.mockRestore();
  get.mockRestore();
  const path = issuer + '/api/account/settings?org=' + t.org;
  const { hash, memberId } = (await (await t.home.fetch(new Request(path, { headers }))).json()) as {
    hash: string;
    memberId: string;
  };
  let reads = 0;
  let memberships = 0;
  const transaction = db.transaction.bind(db);
  db.transaction = (callback) =>
    transaction((tx) => {
      const read = tx.get.bind(tx);
      tx.get = (sql, ...args) => {
        if (sql.includes('FROM member_settings')) reads++;
        if (sql.startsWith('SELECT role FROM member')) memberships++;
        return read(sql, ...args);
      };
      return callback(tx);
    });
  const put = () =>
    new Request(path + '&expectedHash=' + hash + '&expectedMemberId=' + memberId, {
      method: 'PUT',
      headers: { ...headers, 'content-type': 'text/yaml' },
      body: '',
    });
  for (let i = 0; i < 20; i++) expect((await measure('settings', () => t.home.fetch(put()))).status).toBe(200);
  db.transaction = transaction;
  for (let i = 0; i < 20; i++) {
    const request = put();
    await request.body!.cancel();
    expect((await measure('cancelledBody', () => t.home.fetch(request))).status).toBe(200);
  }
  let closed = 0;
  for (let i = 0; i < 20; i++) {
    const home = await measure('cold', () =>
      createIdentityHome(
        { issuer, jwtKeyWrap: 'test-only-identity-wrap-secret-0123456789', filename: ':memory:' },
        {
          crypto: NodeWebSecurityCryptoLive,
          sqlite: { abiVersion: 1, open: (file) => openNodeSqliteDatabase(file) },
          email: { async send() {} },
        },
      ),
    );
    await home.close();
    closed++;
  }
  console.info(
    'identity measurements',
    JSON.stringify({
      peak,
      active,
      closed,
      rows,
      reads,
      memberships,
      ms: Object.fromEntries(
        Object.entries(samples).map(([name, times]) => {
          times.sort((a, b) => a - b);
          return [name, [times[times.length / 2 - 1], times[Math.ceil(times.length * 0.95) - 1]]];
        }),
      ),
    }),
  );
  expect({ peak, active, closed }).toEqual({ peak: 4, active: 0, closed: 20 });
  expect(rows).toBe(100);
  expect(reads).toBe(20);
  expect(memberships).toBe(40);
});

it('derives stable separate admissions for two authenticated sessions without exposing the session token', async () => {
  const t = await setup();
  const other = await t.signIn('person@example.com');
  const expected = { org: t.org, userId: t.person.subject };
  const lookup = (cookie: string) => t.home.relaySessionFromCookie(cookie, expected);
  const first = await lookup(t.person.cookie);
  const second = await lookup(other.cookie);
  expect(first?.deviceAdmissionId).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  expect(second?.deviceAdmissionId).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  expect(first?.deviceAdmissionId).not.toBe(second?.deviceAdmissionId);
  expect(await lookup(t.person.cookie + '; device=forged')).toEqual(first);
  expect(await lookup('device=forged')).toBeUndefined();
});
