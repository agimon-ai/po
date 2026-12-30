import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createIdentityHome } from '@agimon-ai/po-auth-server';
import type { CalendarEvent, CalendarEventInput, CalendarOwner } from '@agimon-ai/po-calendar';
import { createCalendarCloudAuthority, type CalendarCloudSessions } from '@agimon-ai/po-calendar/edge';
import { serverPlugin as calendarServerPlugin } from '@agimon-ai/po-calendar/extensions/server';
import {
  identityProofFields,
  PO_CALENDAR_HOST_PAIR_SERVICE,
  type FederationEnvelope,
  type FederationRoster,
  type IdentityProof,
  FederationGrant,
  FederationPartialResult,
  FederationFireRequest,
} from '@agimon-ai/po-core';
import type { HeadlessHub } from '@agimon-ai/po-core/headlessHub';
import type { PoApiContext, PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { defineServiceContract, PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { serverPlugin as poDbServerPlugin } from '@agimon-ai/po-db/extensions/server';
import { createNodePlatform, nodeWebSecurityCrypto, openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import { createDefaultHubFederation } from '@agimon-ai/po-remote';
import { attestationBytes } from '@agimon-ai/po-web-security';
import {
  federationDigest,
  federationKeyThumbprint,
  signEnvelope,
  verifyEnvelope,
} from '@agimon-ai/po-web-security/deviceProof';
import { afterEach, describe, expect, it, vi } from 'vitest';

import calendarMigrations from '../../../../../layers/automation/po-calendar/dist/extensions/migrations.sqlite.mjs';
import calendarModels from '../../../../../layers/automation/po-calendar/dist/extensions/models.sqlite.mjs';
import { cliFederationPlatform } from '../../src/builders/server/federation';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function calendarDatabase(hostId: string, now: () => number) {
  const database = await openNodeSqliteDatabase(':memory:');
  cleanup.push(() => database.close());
  return {
    database,
    // Seed Node-owned local/private records directly, without pretending to exercise Node wiring.
    async seed(input: CalendarEventInput): Promise<CalendarEvent> {
      const event: CalendarEvent = {
        ...input,
        id: randomUUID(),
        homeHostId: hostId,
        revision: 1,
        status: 'active',
        nextDueAt: input.schedule.kind === 'once' ? input.schedule.at : now(),
        createdAt: now(),
        updatedAt: now(),
      };
      await database.run('INSERT INTO calendar_events (id,data) VALUES (?,?)', event.id, JSON.stringify(event));
      return event;
    },
    outbox: () => database.all('SELECT data FROM calendar_outbox'),
  };
}

// No verifier mocks. Only issuer HTTP, roster discovery, and session execution are
// injected, like the existing federation tests. SQLite and all C3/C4/C5 signatures are real.
async function twoHosts() {
  let now = 1_800_000_000_000;
  const person = { issuer: 'https://identity.example', subject: 'owner' };
  const device = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const issuer = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const issuerJwk = issuer.publicKey.export({ format: 'jwk' });
  if (issuerJwk.kty !== 'EC' || issuerJwk.crv !== 'P-256' || !issuerJwk.x || !issuerJwk.y)
    throw new Error('Expected a P-256 issuer key');
  const issuerKey = { kty: 'EC' as const, crv: 'P-256' as const, x: issuerJwk.x, y: issuerJwk.y, kid: 'issuer' };
  const keys = new Map(
    ['home', 'provider', 'offline'].map((id) => [id, generateKeyPairSync('ec', { namedCurve: 'prime256v1' })]),
  );
  const spki = (key: typeof device.publicKey) => key.export({ format: 'der', type: 'spki' }).toString('base64url');
  function jwt(host?: string, grantId?: string) {
    const seconds = Math.floor(now / 1000);
    const prefix = [
      { alg: 'ES256', kid: 'issuer' },
      {
        iss: person.issuer,
        sub: person.subject,
        aud: 'network',
        org: 'network',
        org_role: 'owner',
        cnf: {
          jkt: federationKeyThumbprint(
            spki(host ? keys.get(host)!.publicKey : device.publicKey),
            nodeWebSecurityCrypto,
          ),
        },
        iat: seconds,
        exp: seconds + 300,
        jti: randomUUID(),
        revocation_epoch: 0,
        ...(host ? { act: { hostId: host }, grant: grantId } : {}),
      },
    ]
      .map((value) => Buffer.from(JSON.stringify(value)).toString('base64url'))
      .join('.');
    return `${prefix}.${sign('sha256', Buffer.from(prefix), { key: issuer.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
  }
  const hosts = new Map<string, ReturnType<typeof createDefaultHubFederation>>();
  let providerCalendar: Awaited<ReturnType<typeof createCalendarCloudAuthority>>;
  const fires: FederationFireRequest[] = [];
  const receipts: unknown[] = [];
  const transport: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (url.origin === person.issuer) {
      if (url.pathname.endsWith('/revocations')) return Response.json([]);
      if (url.pathname.endsWith('/api/auth/jwks')) return Response.json({ keys: [issuerKey] });
      if (url.pathname.endsWith('/device-key'))
        return Response.json({
          ...person,
          keyId: 'device',
          publicKey: spki(device.publicKey),
          revoked: false,
          revocationEpoch: 0,
          trust: 'tofu',
          organizationId: null,
        });
      if (url.pathname.endsWith('/delegated-token')) {
        expect(request.headers.get('origin')).toBe(person.issuer);
        expect(request.headers.has('cookie')).toBe(false);
        const body = (await request.json()) as { grant: FederationEnvelope<'po/grant/v1'> };
        expect(verifyEnvelope(spki(device.publicKey), 'po/grant/v1', body.grant, now, nodeWebSecurityCrypto)).toBe(
          true,
        );
        return Response.json({ token: jwt(body.grant.payload.callingHostId, body.grant.payload.grantId) });
      }
      throw new Error(`Unexpected issuer route: ${url.pathname}`);
    }
    const id = url.hostname.split('.')[0];
    if (id === 'offline') throw new Error('Provider offline');
    const host = hosts.get(id)!;
    if (url.pathname === '/api/network/fire') {
      fires.push((await request.clone().json()) as FederationFireRequest);
      const response = (await host.requestNetwork(request))!;
      receipts.push(await response.clone().json());
      return response;
    }
    const caller = await host.verify(request.clone());
    if (!caller) return Response.json({ error: 'Proof refused' }, { status: 401 });
    // Test transport glue only: verify C4 first, then map ordinary provider HTTP
    // paths to the public runtime and fix the admitted workspace owner.
    const path = url.pathname.replace('/api/workspaces/w/plugins/calendar', '');
    if (path !== '/events') throw new Error(`Unexpected calendar route: ${path}`);
    const owner: CalendarOwner = { level: 'workspace', workspaceId: 'w' };
    if (request.method === 'GET')
      return Response.json(await providerCalendar.federated('list', owner, Object.fromEntries(url.searchParams)));
    if (request.method === 'POST')
      return Response.json(await providerCalendar.federated('create', owner, await request.json()), { status: 201 });
    throw new Error(`Unexpected calendar method: ${request.method}`);
  };
  const create = vi.fn(async () => ({ sessionId: 'new-home-session' }));
  const prompt = vi.fn(async () => undefined);
  for (const id of ['home', 'provider']) {
    const key = keys.get(id)!;
    const state: ReturnType<Parameters<typeof createDefaultHubFederation>[0]['store']['read']> = {
      hostId: id,
      publicKey: spki(key.publicKey),
      owner: person,
      ownerNetworkId: 'network',
      issuers: [{ issuer: person.issuer, jwks: { keys: [issuerKey] } }],
      pins: [{ person, deviceKeyId: 'device', publicKey: spki(device.publicKey), revocationEpoch: 0, source: 'qr' }],
      usedProofs: [],
    };
    const platform = cliFederationPlatform({
      sqlite: createNodePlatform().sqlite,
      fetch: transport,
      publicKey: () => spki(key.publicKey),
      attest: (tag, fields) =>
        sign('sha256', attestationBytes(tag, fields), { key: key.privateKey, dsaEncoding: 'ieee-p1363' }).toString(
          'base64url',
        ),
      hub: {
        workspaces: () => [{ id: 'w', root: '/workspace' }],
        session: () => undefined,
        sessionService: { create, prompt } as unknown as HeadlessHub['sessionService'],
        apiOperation: (_mount, base, method, pathname) =>
          id === 'provider' && base === 'calendar' && pathname === '/events'
            ? `calendar.workspace.${method === 'GET' ? 'list' : 'create'}`
            : undefined,
      },
    });
    const service = createDefaultHubFederation({
      hostCrypto: createNodePlatform().hostCrypto,
      ...platform,
      now: () => now,
      databaseFile: ':memory:',
      store: { read: () => state, save: () => true },
      network: async () => ({
        hostKey: (host) => (keys.has(host) ? spki(keys.get(host)!.publicKey) : undefined),
        endpoints: (host) => [`https://${host}.example`],
        request: async () => undefined,
        close: async () => {},
        manifest: async (hostId) => ({
          hostId,
          networkId: 'network',
          issuedAt: now,
          expiresAt: now + 3_600_000,
          templates: [],
          packages: [
            {
              name: '@agimon-ai/po-calendar',
              version: '1',
              contractFingerprint: 'a'.repeat(64),
              operations: [{ scope: 'workspace', names: ['calendar.workspace.list', 'calendar.workspace.create'] }],
            },
          ],
        }),
      }),
    });
    hosts.set(id, service);
    cleanup.push(() => service.close());
  }
  const home = hosts.get('home')!;
  const provider = hosts.get('provider')!;
  const db = await calendarDatabase('provider', () => now);
  const errors: unknown[] = [];
  providerCalendar = await createCalendarCloudAuthority({
    database: db.database,
    hostId: 'provider',
    sessionDirectory: '/workspace',
    now: () => now,
    arm: async () => {},
    client: provider.client,
    sessions: NO_SESSIONS,
    onError: (error) => {
      errors.push(error);
    },
  });
  const calendar = providerCalendar;
  cleanup.push(() => calendar.close());
  function grant(
    callingHostId: string,
    targetHostId: string,
    operations: string[],
    constraints: FederationGrant['constraints'],
  ): FederationEnvelope<'po/grant/v1'> {
    return signEnvelope(
      device.privateKey,
      'po/grant/v1',
      {
        ...person,
        grantId: randomUUID(),
        deviceKeyId: 'device',
        networkId: 'network',
        workspaceId: 'w',
        callingHostId,
        targetHostId,
        operations,
        constraints,
        issuedAt: now,
        notBefore: now,
        expiresAt: now + 3_600_000,
        redelegable: false,
      },
      nodeWebSecurityCrypto,
    );
  }
  async function ownerRequest(path: string, body: object) {
    const token = jwt();
    const text = JSON.stringify(body);
    const proof = signEnvelope(
      device.privateKey,
      'po/request/v1',
      {
        ...person,
        deviceKeyId: 'device',
        tokenHash: federationDigest(token, nodeWebSecurityCrypto),
        destinationHostId: 'home',
        networkId: 'network',
        workspaceId: 'w',
        method: 'POST',
        canonicalTarget: path,
        bodyDigest: federationDigest(text, nodeWebSecurityCrypto),
        issuedAt: now,
        expiresAt: now + 60_000,
        nonce: randomUUID(),
      },
      nodeWebSecurityCrypto,
    );
    return (await home.requestNetwork(
      new Request(`https://home.example${path}`, {
        method: 'POST',
        body: text,
        headers: { 'x-po-identity-token': token, 'x-po-federation-envelope': JSON.stringify(proof) },
      }),
    ))!;
  }
  for (const target of ['provider', 'offline']) {
    const response = await ownerRequest('/api/network/workspaces/w/consents', {
      providerHostId: target,
      packageName: '@agimon-ai/po-calendar',
      grants: [
        grant('home', target, ['calendar.workspace.list'], { package: '@agimon-ai/po-calendar' }),
        grant('home', target, ['calendar.workspace.create'], { package: '@agimon-ai/po-calendar' }),
      ],
    });
    expect(await response.clone().json()).not.toHaveProperty('error');
    expect(response.status).toBe(201);
  }
  return {
    home,
    provider,
    calendar,
    db,
    grant,
    ownerRequest,
    person,
    create,
    prompt,
    fires,
    receipts,
    errors,
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

// The provider's events here fire only to other hosts, so it has no sessions of its own.
const NO_SESSIONS = { workspaces: () => [], sessions: () => [] } as unknown as CalendarCloudSessions;

const draft = {
  title: 'Remote check',
  prompt: 'Check my workspace',
  schedule: { kind: 'interval', seconds: 30 },
  target: { kind: 'newSession', hostId: 'home', workspaceId: 'w', cwd: '/workspace' },
};

describe('two-host calendar acceptance with signed in-process fetch', () => {
  it('schedules without a calendar mount, admits into its own unattended session, and deduplicates fire', async () => {
    const f = await twoHosts();
    const consent = f.grant('provider', 'home', ['fire'], { package: '@agimon-ai/po-calendar', eventId: 'event' });
    const response = await f.ownerRequest('/api/network/workspaces/w/calendar/create', {
      destinationHostId: 'provider',
      input: { event: { ...draft, grant: consent } },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject([
      { hostId: 'provider', status: 'ok', items: [{ id: 'event', homeHostId: 'provider' }] },
    ]);
    await f.calendar.alarm();
    expect(f.errors).toEqual([]);
    expect(f.create).toHaveBeenCalledExactlyOnceWith({
      workspaceId: 'w',
      cwd: '/workspace',
      name: 'Remote check',
      sessionProvenance: 'calendar',
      interaction: 'unattended',
    });
    expect(f.prompt).toHaveBeenCalledExactlyOnceWith('new-home-session', 'Check my workspace');
    expect(f.receipts).toEqual([
      expect.objectContaining({ firstAdmission: true, sessionId: 'new-home-session', receiptId: expect.any(String) }),
    ]);
    expect(
      await f.calendar.federated('history', { level: 'workspace', workspaceId: 'w' }, { id: 'event' }),
    ).toMatchObject({
      occurrences: [
        { state: 'succeeded', sessionId: 'new-home-session', summary: 'Admitted by home (not completion)' },
      ],
    });
    const duplicate = await f.provider.client.fire('provider/event', f.fires[0]);
    expect(duplicate).toEqual({ ok: true, receipt: { ...(f.receipts[0] as object), firstAdmission: false } });
    expect(f.prompt).toHaveBeenCalledTimes(1);
    expect(f.create).toHaveBeenCalledTimes(1);
    expect(await f.db.outbox()).toEqual([]);
  });

  it('retains an offline provider row alongside the healthy provider C8 list', async () => {
    const f = await twoHosts();
    const response = await f.ownerRequest('/api/network/workspaces/w/calendar/list', {
      input: { query: { from: f.now(), to: f.now() + 60_000 } },
    });
    expect(response.status).toBe(200);
    const rows = (await response.json()) as FederationPartialResult<CalendarEvent>[];
    expect(rows).toEqual(
      expect.arrayContaining([
        { hostId: 'provider', fetchedAt: f.now(), status: 'ok', items: [] },
        { hostId: 'offline', fetchedAt: f.now(), status: 'unavailable', items: [], message: 'Host unreachable' },
      ]),
    );
    expect(rows).toHaveLength(2);
  });

  it('expired signed consent pauses only the remote-target event on direct tick', async () => {
    const f = await twoHosts();
    const remote = (await f.calendar.federated(
      'create',
      { level: 'workspace', workspaceId: 'w' },
      {
        ...draft,
        grant: f.grant('provider', 'home', ['fire'], { package: '@agimon-ai/po-calendar', eventId: 'expiring' }),
      },
    )) as CalendarEvent;
    const local = await f.db.seed({
      title: 'Local',
      prompt: 'Local work',
      owner: { level: 'workspace', workspaceId: 'w' },
      schedule: { kind: 'once', at: f.now() + 7_200_000, tz: 'UTC' },
      target: { kind: 'existingSession', sessionId: 'provider-session' },
    });
    // The local event is not due on this tick, so no session executor substitute is needed.
    f.advance(3_600_001);
    await f.calendar.alarm();
    expect(
      await f.calendar.federated('get', { level: 'workspace', workspaceId: 'w' }, { id: remote.id }),
    ).toMatchObject({
      status: 'paused',
      pauseReason: 'grant-expired',
    });
    expect(await f.calendar.federated('get', { level: 'workspace', workspaceId: 'w' }, { id: local.id })).toMatchObject(
      {
        status: 'active',
      },
    );
    expect(f.fires).toEqual([]);
    expect(f.prompt).not.toHaveBeenCalled();
    expect(f.errors).toEqual([]);
  });

  it('joins two calendar hubs for the same principal but excludes private and other-person globals', async () => {
    const f = await twoHosts();
    const second = await calendarDatabase('second-calendar', f.now);
    const secondCalendar = await createCalendarCloudAuthority({
      database: second.database,
      hostId: 'second-calendar',
      sessionDirectory: '/workspace',
      now: f.now,
      arm: async () => {},
      client: f.provider.client,
      sessions: NO_SESSIONS,
      onError: (error) => {
        f.errors.push(error);
      },
    });
    cleanup.push(() => secondCalendar.close());
    for (const db of [f.db, second]) {
      for (const principal of [f.person, { ...f.person, subject: 'someone-else' }, undefined]) {
        await db.seed({
          title: principal?.subject ?? 'private',
          prompt: 'Check',
          owner: { level: 'global', ...(principal ? { principal } : {}) },
          schedule: { kind: 'interval', seconds: 30 },
          target: { kind: 'existingSession', sessionId: 'session' },
        });
      }
    }
    const results = await Promise.all(
      [f.calendar, secondCalendar].map(async (calendar) => {
        // A host boundary fixes the global owner to the authenticated principal.
        const read = async (subject: string) =>
          (await calendar.federated(
            'list',
            { level: 'global', principal: { ...f.person, subject } },
            { from: f.now(), to: f.now() + 60_000 },
          )) as { events: CalendarEvent[] };
        expect((await read('someone-else')).events.map((event) => event.title)).toEqual(['someone-else']);
        return read('owner');
      }),
    );
    const joined = results.flatMap((result) => result.events);
    expect(joined.map((event) => [event.homeHostId, event.title])).toEqual([
      ['provider', 'owner'],
      ['second-calendar', 'owner'],
    ]);
    expect(new Set(joined.map((event) => `${event.homeHostId}/${event.id}`)).size).toBe(2);
  });
});

// The real issuer mints the delegated token, the real signed gateway verifies it, and the real mounted Calendar
// answers. Only the transport between the two hosts and the mount's session bridge are test glue.
describe('owned-host calendar pair through the real issuer and a mounted Calendar', () => {
  it('lists across hosts with an issuer-minted token, then is denied once the grant is revoked', async () => {
    const issuerOrigin = 'https://identity.example';
    const directory = await mkdtemp(join(tmpdir(), 'po-calendar-pair-'));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const mail = new Map<string, string>();
    const home = await createIdentityHome(
      {
        issuer: issuerOrigin,
        cloud: false,
        jwtKeyWrap: 'acceptance-only-wrap-secret-0123456789',
        filename: join(directory, 'identity.sqlite'),
      },
      {
        crypto: nodeWebSecurityCrypto,
        sqlite: createNodePlatform().sqlite,
        email: {
          async send(message) {
            mail.set(message.to, message.text);
          },
        },
      },
    );
    cleanup.push(() => home.close());
    const post = (path: string, body?: unknown, cookie = '') =>
      home.fetch(
        new Request(`${issuerOrigin}${path}`, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    const email = 'owner@example.com';
    await post('/api/auth/email-otp/send-verification-otp', { email, type: 'sign-in' });
    const signedIn = await post('/api/auth/sign-in/email-otp', {
      email,
      otp: /\b\d{6}\b/.exec(mail.get(email) ?? '')?.[0],
      name: 'Owner',
    });
    expect(signedIn.status).toBe(200);
    const subject = ((await signedIn.json()) as { user: { id: string } }).user.id;
    const cookie = signedIn.headers.get('set-cookie')!.split(';')[0]!;
    const owner = { issuer: issuerOrigin, subject };
    const device = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const spki = (key: typeof device.publicKey) => key.export({ type: 'spki', format: 'der' }).toString('base64url');
    const proofFor = (action: string, org: string, extra: Partial<IdentityProof> = {}) => {
      const issuedAt = Date.now();
      const proof: IdentityProof = {
        deviceId: 'device',
        org,
        issuedAt,
        expiresAt: issuedAt + 60_000,
        nonce: randomUUID(),
        signature: '',
        ...extra,
      };
      proof.signature = sign(
        'sha256',
        attestationBytes('po/identity-mint/v1', identityProofFields(issuerOrigin, subject, action, proof)),
        {
          key: device.privateKey,
          dsaEncoding: 'ieee-p1363',
        },
      ).toString('base64url');
      return proof;
    };
    expect(
      (await post('/api/auth/devices/enroll', proofFor('enroll', '', { publicKey: spki(device.publicKey) }), cookie))
        .status,
    ).toBe(200);
    const org = (await home.personalOrg(subject)) as string;
    const mint = async () => {
      const response = await post('/api/auth/identity-token', proofFor('mint', org), cookie);
      expect(response.status).toBe(200);
      const value = (await response.json()) as string | { token: string };
      return typeof value === 'string' ? value : value.token;
    };
    const claimsOf = (token: string) =>
      JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { revocation_epoch: number };
    const epoch = claimsOf(await mint()).revocation_epoch;
    const keys = new Map(
      ['host-a', 'host-b'].map((id) => [id, generateKeyPairSync('ec', { namedCurve: 'prime256v1' })]),
    );
    for (const [hostId, key] of keys)
      await home.registerRosterHost(
        subject,
        org,
        signEnvelope(
          device.privateKey,
          'po/roster/v1',
          {
            networkId: org,
            hostId,
            owner,
            publicKey: spki(key.publicKey),
            deviceKeyId: 'device',
            voter: false,
            endpoints: [],
            issuedAt: Date.now(),
            expiresAt: Date.now() + 3_600_000,
          },
          nodeWebSecurityCrypto,
        ),
      );
    // Each host is also a claimed hub, so the real issuer answers the hosts' own device-key lookups.
    for (const [hostId, key] of keys) {
      const hostPublicKey = spki(key.publicKey);
      const claimed = await post(
        '/api/auth/hubs/claim',
        {
          claim: signEnvelope(
            device.privateKey,
            'po/hub-claim/v1',
            {
              issuer: issuerOrigin,
              subject,
              hostId,
              hostPublicKey,
              networkId: org,
              deviceKeyId: 'device',
              enrollment: signEnvelope(
                key.privateKey,
                'po/hub-enrollment/v1',
                {
                  issuer: issuerOrigin,
                  subject,
                  hostId,
                  hostPublicKey,
                  deviceKeyId: 'device',
                  devicePublicKey: spki(device.publicKey),
                  pairingId: randomUUID(),
                  pairedAt: Date.now(),
                  issuedAt: Date.now(),
                  expiresAt: Date.now() + 60_000,
                },
                nodeWebSecurityCrypto,
              ),
              issuedAt: Date.now(),
              expiresAt: Date.now() + 60_000,
            },
            nodeWebSecurityCrypto,
          ),
        },
        cookie,
      );
      expect(claimed.status, await claimed.clone().text()).toBe(200);
    }
    const jwks = (await (await post('/api/auth/jwks')).json()) as { keys: Record<string, unknown>[] };
    const hubs = new Map<string, ReturnType<typeof createDefaultHubFederation>>();
    const transport: typeof fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (url.origin === issuerOrigin) return home.fetch(request);
      const target = hubs.get(url.hostname.split('.')[0]!);
      return (await target?.requestNetwork(request)) ?? new Response(null, { status: 404 });
    };
    // The real Core host mount with the real Calendar and po-db plugins, pair ports bound from host-b's gateway.
    const platform = createNodePlatform({
      homeDirectory: directory,
      temporaryDirectory: directory,
      sessionsRoot: join(directory, 'sessions'),
    });
    const scope = await PoServerScope.open('host');
    cleanup.push(() => scope.dispose());
    const handlers = new Map<string, PoApiHandler>();
    const context: PoApiContext = {
      scope: 'host',
      cwd: directory,
      homeDirectory: directory,
      environment: { HOME: directory },
      onNotice: () => undefined,
      sessionService: {
        scopes: () => [],
        dormant: () => [],
        isLive: () => false,
        prompt: async () => ({ settled: Promise.resolve() }),
        readExecutionState: async () => ({ isIdle: true, hasPendingMessages: false }),
        release: async () => undefined,
        revive: async () => undefined,
      } as unknown as PoApiContext['sessionService'],
    };
    const channels = new Set<string>();
    const mountHost: PoServerHostService = {
      scope: 'host',
      context,
      registerApi(api) {
        handlers.set(api.basePath, api.start(context));
        return { mounted: true, dispose: () => handlers.delete(api.basePath) };
      },
      registerChannel(channel) {
        channels.add(channel.frameType);
        return { mounted: true, dispose: () => channels.delete(channel.frameType) };
      },
      registerMethod: () => ({ dispose: () => undefined }),
      mounted: () => [...handlers.keys()],
      mountedChannels: () => [...channels],
    };
    const { payload } = await home.networkRoster(subject, org);
    const roster = () => {
      return {
        hosts: payload.hosts.map((h: FederationRoster['hosts'][number]) => ({
          hostId: h.payload.hostId,
          owner: h.payload.owner,
          enrollmentGeneration: h.payload.enrollmentGeneration,
        })),
        expiresAt: payload.expiresAt,
      };
    };
    for (const hostId of ['host-a', 'host-b']) {
      const key = keys.get(hostId)!;
      const state: Parameters<typeof createDefaultHubFederation>[0]['store'] extends { read(): infer S } ? S : never = {
        hostId,
        publicKey: spki(key.publicKey),
        owner,
        ownerNetworkId: org,
        issuers: [
          {
            issuer: issuerOrigin,
            jwks: { keys: jwks.keys } as never,
            fetchedAt: Date.now(),
            rosterPublicKey: home.rosterIssuerPublicKey(),
          },
        ],
        pins: [
          {
            person: owner,
            deviceKeyId: 'device',
            publicKey: spki(device.publicKey),
            revocationEpoch: epoch,
            source: 'qr',
          },
        ],
        usedProofs: [],
      };
      const federation = cliFederationPlatform({
        sqlite: createNodePlatform().sqlite,
        fetch: transport,
        publicKey: () => state.publicKey,
        attest: (tag, fields) =>
          sign('sha256', attestationBytes(tag, fields), { key: key.privateKey, dsaEncoding: 'ieee-p1363' }).toString(
            'base64url',
          ),
        hub: {
          workspaces: () => [],
          session: () => undefined,
          sessionService: {} as unknown as HeadlessHub['sessionService'],
          apiOperation: () => undefined,
        },
      });
      const service = createDefaultHubFederation({
        hostCrypto: createNodePlatform().hostCrypto,
        ...federation,
        now: Date.now,
        databaseFile: ':memory:',
        store: { read: () => state, save: () => true },
        forwardPlugin: async (request) => {
          const handler = handlers.get('calendar');
          if (!handler || hostId !== 'host-b') return new Response(null, { status: 503 });
          return handler.fetch(
            new Request(`http://calendar/host-pair/${new URL(request.url).pathname.split('/').pop()}`, {
              method: 'POST',
              headers: request.headers,
              body: await request.text(),
            }),
          );
        },
        network: async () => ({
          hostKey: (id) => (keys.has(id) ? spki(keys.get(id)!.publicKey) : undefined),
          endpoints: (id) => [`https://${id}.example`],
          hostEnrollmentGeneration: () => 1,
          roster,
          request: async () => undefined,
          close: async () => {},
        }),
      });
      hubs.set(hostId, service);
      cleanup.push(() => service.close());
    }
    await scope.serve({
      host: mountHost,
      platform: {
        ...platform,
        dbMigrationSources: [
          {
            ownerPackage: calendarServerPlugin.name,
            required: true,
            contributions: calendarMigrations,
            models: calendarModels,
          },
        ],
      },
    });
    await scope.bind(
      defineServiceContract<never>(PO_CALENDAR_HOST_PAIR_SERVICE, { scope: 'host' }),
      hubs.get('host-b')!.calendarHostPair as never,
    );
    await scope.install([poDbServerPlugin, calendarServerPlugin], {
      onNotice: (message) => {
        throw new Error(message);
      },
    });
    expect(mountHost.mounted()).toEqual(['calendar']);

    // The owner's pinned device provisions the exact pair grant on both hosts.
    const ownerRequest = async (hostId: string, method: string, path: string, body = '') => {
      const token = await mint();
      const envelope = signEnvelope(
        device.privateKey,
        'po/request/v1',
        {
          ...owner,
          tokenHash: federationDigest(token, nodeWebSecurityCrypto),
          deviceKeyId: 'device',
          destinationHostId: hostId,
          networkId: org,
          workspaceId: '',
          method,
          canonicalTarget: path,
          bodyDigest: federationDigest(body, nodeWebSecurityCrypto),
          nonce: randomUUID(),
          issuedAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        },
        nodeWebSecurityCrypto,
      );
      return (await hubs.get(hostId)!.requestNetwork(
        new Request(`https://${hostId}.example${path}`, {
          method,
          ...(body ? { body } : {}),
          headers: { 'x-po-identity-token': token, 'x-po-federation-envelope': JSON.stringify(envelope) },
        }),
      ))!;
    };
    const CONSENTS = '/api/network/calendar-host-pair/consents';
    const pairGrant = signEnvelope(
      device.privateKey,
      'po/grant/v1',
      {
        ...owner,
        grantId: randomUUID(),
        deviceKeyId: 'device',
        revocationEpoch: epoch,
        networkId: org,
        workspaceId: '',
        callingHostId: 'host-a',
        targetHostId: 'host-b',
        callingEnrollmentGeneration: 1,
        targetEnrollmentGeneration: 1,
        operations: ['calendar.host-pair.list'],
        constraints: { package: '@agimon-ai/po-calendar', scope: 'host-pair' },
        issuedAt: Date.now(),
        notBefore: Date.now(),
        expiresAt: Date.now() + 3_600_000,
        redelegable: false as const,
      },
      nodeWebSecurityCrypto,
    );
    const body = JSON.stringify({ grant: pairGrant });
    for (const hostId of ['host-a', 'host-b']) {
      const r = await ownerRequest(hostId, 'POST', CONSENTS, body);
      expect(r.status, await r.clone().text()).toBe(201);
    }
    const list = () =>
      hubs.get('host-a')!.calendarHostPair.send({
        targetHostId: 'host-b',
        grantId: pairGrant.payload.grantId,
        operation: 'list',
        body: { input: { limit: 5 } },
      });
    expect(await list()).toMatchObject({ events: [] });
    expect((await ownerRequest('host-b', 'DELETE', `${CONSENTS}/host-a/host-b`)).status).toBe(204);
    await expect(list()).rejects.toThrow();
  });
});
