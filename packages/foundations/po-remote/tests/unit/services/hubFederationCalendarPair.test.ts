import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

import { PO_API_CALLER_FEDERATION_HEADER, poApiCallerFrom } from '@agimon-ai/po-core/packageApi';
import type { HubFederationPlatform, HubTrustState } from '@agimon-ai/po-federation';
import { createNodePlatform, NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import { attestationBytes } from '@agimon-ai/po-web-security';
import {
  federationDigest as rawFederationDigest,
  federationKeyThumbprint as rawFederationKeyThumbprint,
  signEnvelope as rawSignEnvelope,
  type FederationJwk,
} from '@agimon-ai/po-web-security/deviceProof';
import { afterEach, describe, expect, it } from 'vitest';

import { createDefaultHubFederation } from '../../../src/services/hubFederation';
import { hostCrypto } from '../hostCrypto';

const federationDigest = (value: Parameters<typeof rawFederationDigest>[0]) =>
  rawFederationDigest(value, NodeWebSecurityCryptoLive);
const federationKeyThumbprint = (spki: Parameters<typeof rawFederationKeyThumbprint>[0]) =>
  rawFederationKeyThumbprint(spki, NodeWebSecurityCryptoLive);
const signEnvelope = <
  T extends Parameters<typeof rawSignEnvelope>[2],
  Tag extends Parameters<typeof rawSignEnvelope>[1],
>(
  privateKey: Parameters<typeof rawSignEnvelope>[0],
  tag: Tag,
  payload: T,
) => rawSignEnvelope(privateKey, tag, payload, NodeWebSecurityCryptoLive);

// Two real hub federations, A and B. Nothing between them is mocked but the network: requests are signed with real
// keys, verified by the real boundary (token, grant, host key, enrollment, replay) and carried by a fetch that
// delivers to the other host's own `requestNetwork`.
const ISSUER = 'https://issuer.example';
const OWNER = { issuer: ISSUER, subject: 'owner' };
const now = 1_000_000;
const pair = (name: string) => `calendar.host-pair.${name}`;
const OPS = ['list', 'get', 'update', 'action'].map(pair);
type KeyPairKeyObjectResult = { publicKey: KeyObject; privateKey: KeyObject };
const spki = (key: KeyPairKeyObjectResult['publicKey']) =>
  key.export({ type: 'spki', format: 'der' }).toString('base64url');

const issuerKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const deviceKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const devicePublic = spki(deviceKey.publicKey);
const jwks = { keys: [{ ...issuerKey.publicKey.export({ format: 'jwk' }), kid: 'key' } as FederationJwk] };

const jwt = (claims: Record<string, unknown>) => {
  const head = Buffer.from(JSON.stringify({ alg: 'ES256', kid: 'key' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signature = sign('sha256', Buffer.from(`${head}.${body}`), {
    key: issuerKey.privateKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
  return `${head}.${body}.${signature}`;
};

type Network = NonNullable<HubFederationPlatform['network']>;
interface Fixture {
  id: string;
  service: ReturnType<typeof createDefaultHubFederation>;
  forwarded: Request[];
}
const world = {
  fixtures: new Map<string, Fixture>(),
  hostKeys: new Map<string, KeyPairKeyObjectResult>(),
  generations: new Map<string, number>(),
  roster: undefined as
    | { hosts: { hostId: string; owner: typeof OWNER; enrollmentGeneration?: number }[]; expiresAt: number }
    | undefined,
};
const resetRoster = () => {
  world.roster = {
    hosts: [
      { hostId: 'host-a', owner: OWNER },
      { hostId: 'host-b', owner: OWNER },
    ],
    expiresAt: now + 600_000,
  };
  world.generations.clear();
};
afterEach(async () => {
  for (const fixture of world.fixtures.values()) await fixture.service.close();
  world.fixtures.clear();
  world.hostKeys.clear();
  resetRoster();
});

const hostPublic = (id: string) => spki(world.hostKeys.get(id)!.publicKey);

async function host(
  id: string,
  options: {
    supported?: boolean;
    forward?: boolean;
    transport?: Awaited<ReturnType<Network>>['transport'];
    capture?(ports: Parameters<Network>[0]): void;
  } = {},
): Promise<Fixture> {
  const supported = options.supported ?? true;
  const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  world.hostKeys.set(id, key);
  const state: HubTrustState = {
    hostId: id,
    publicKey: spki(key.publicKey),
    owner: OWNER,
    ownerNetworkId: 'n',
    issuers: [{ issuer: ISSUER, jwks, fetchedAt: now, rosterPublicKey: 'roster' }],
    pins: [{ person: OWNER, deviceKeyId: 'device', publicKey: devicePublic, revocationEpoch: 0, source: 'qr' }],
    usedProofs: [],
  };
  const forwarded: Request[] = [];
  const fetchHost = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (url.origin === ISSUER) {
      if (url.pathname === '/api/auth/revocations') return Response.json([]);
      if (url.pathname === '/api/auth/jwks') return Response.json(jwks);
      if (url.pathname === '/api/auth/device-key') {
        const { proof } = JSON.parse(String(init?.body as string)) as { proof: { payload: { keyId: string } } };
        return Response.json({
          ...OWNER,
          keyId: proof.payload.keyId,
          publicKey: devicePublic,
          revoked: false,
          trust: 'hub',
          organizationId: null,
          revocationEpoch: 0,
        });
      }
      return new Response(null, { status: 404 });
    }
    const target = world.fixtures.get(url.hostname.replace('.example', ''));
    if (!target) return new Response(null, { status: 503 });
    return (
      (await target.service.requestNetwork(new Request(url, { ...init, redirect: undefined }))) ??
      new Response(null, { status: 404 })
    );
  };
  const service = createDefaultHubFederation({
    hostCrypto,
    crypto: NodeWebSecurityCryptoLive,
    sqlite: createNodePlatform().sqlite,
    databaseFile: ':memory:',
    now: () => now,
    store: { read: () => state, save: () => true },
    publicKey: () => state.publicKey,
    attest: (tag, fields) =>
      sign('sha256', attestationBytes(tag, fields), {
        key: key.privateKey.export({ format: 'pem', type: 'pkcs8' }),
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url'),
    fetch: fetchHost as typeof fetch,
    resolve: async () => undefined,
    refreshGrant: async (grant) => {
      const g = grant.payload;
      const exp = now / 1000 + 600;
      return {
        expiresAt: exp * 1000,
        token: jwt({
          iss: g.issuer,
          sub: g.subject,
          aud: g.networkId,
          org: g.networkId,
          org_role: 'owner',
          cnf: { jkt: federationKeyThumbprint(hostPublic(g.callingHostId)) },
          iat: now / 1000,
          exp,
          jti: crypto.randomUUID(),
          act: { hostId: g.callingHostId, enrollmentGeneration: g.callingEnrollmentGeneration },
          grant: g.grantId,
          revocation_epoch: 0,
        }),
      };
    },
    ...(supported && options.forward !== false
      ? {
          forwardPlugin: async (request: Request) => {
            forwarded.push(request.clone());
            return Response.json({ items: [], from: id });
          },
        }
      : {}),
    network: async (ports) => {
      options.capture?.(ports);
      return {
        transport: options.transport,
        endpoints: (hostId) => (options.transport ? [] : [`https://${hostId}.example`]),
        hostKey: (hostId) =>
          world.hostKeys.has(hostId) && world.roster?.hosts.some((h) => h.hostId === hostId)
            ? hostPublic(hostId)
            : undefined,
        hostEnrollmentGeneration: (hostId) => world.generations.get(hostId) ?? 1,
        ...(supported ? { roster: () => world.roster } : {}),
        request: async () => undefined,
        close: async () => undefined,
      };
    },
  });
  const fixture = { id, service, forwarded };
  world.fixtures.set(id, fixture);
  return fixture;
}

/** One request signed by the owner's pinned device (or another person) for one host's own route. */
function ownerRequest(target: string, method: string, path: string, body = '', subject = OWNER.subject) {
  const exp = now / 1000 + 600;
  const token = jwt({
    iss: ISSUER,
    sub: subject,
    aud: 'n',
    org: 'n',
    org_role: 'owner',
    cnf: { jkt: federationKeyThumbprint(devicePublic) },
    iat: now / 1000,
    exp,
    jti: crypto.randomUUID(),
    revocation_epoch: 0,
  });
  const envelope = signEnvelope(deviceKey.privateKey, 'po/request/v1', {
    issuer: ISSUER,
    subject,
    tokenHash: federationDigest(token),
    deviceKeyId: 'device',
    destinationHostId: target,
    networkId: 'n',
    workspaceId: '',
    method,
    canonicalTarget: path,
    bodyDigest: federationDigest(body),
    nonce: crypto.randomUUID(),
    issuedAt: now,
    expiresAt: now + 60_000,
  });
  return new Request(`https://${target}.example${path}`, {
    method,
    ...(body ? { body } : {}),
    headers: { 'x-po-identity-token': token, 'x-po-federation-envelope': JSON.stringify(envelope) },
  });
}

const grantFor = (calling: string, target: string, patch: Record<string, unknown> = {}) =>
  signEnvelope(deviceKey.privateKey, 'po/grant/v1', {
    ...OWNER,
    grantId: `grant-${calling}-${target}`,
    deviceKeyId: 'device',
    revocationEpoch: 0,
    networkId: 'n',
    workspaceId: '',
    callingHostId: calling,
    targetHostId: target,
    callingEnrollmentGeneration: 1,
    targetEnrollmentGeneration: 1,
    operations: OPS,
    constraints: { package: '@agimon-ai/po-calendar', scope: 'host-pair' },
    issuedAt: now,
    notBefore: now,
    expiresAt: now + 3_600_000,
    redelegable: false,
    ...patch,
  });

const CONSENTS = '/api/network/calendar-host-pair/consents';
async function provision(a: Fixture, b: Fixture, grant = grantFor('host-a', 'host-b')) {
  const body = JSON.stringify({ grant });
  const first = await a.service.requestNetwork(ownerRequest('host-a', 'POST', CONSENTS, body));
  const second = await b.service.requestNetwork(ownerRequest('host-b', 'POST', CONSENTS, body));
  return [first?.status, second?.status];
}
async function fixtures() {
  resetRoster();
  const a = await host('host-a');
  const b = await host('host-b');
  return { a, b };
}
const listBody = { input: { limit: 5 } };

describe('owned-host Calendar pair over signed federation', () => {
  it('delivers a signed request without an origin and rejects replay before a second delivery', async () => {
    resetRoster();
    let receiver: Parameters<Network>[0] | undefined;
    const b = await host('host-b', {
      capture: (ports) => {
        receiver = ports;
      },
    });
    const a = await host('host-a', {
      transport: {
        async request(destination, input, signal) {
          expect(destination).toEqual({ hostId: 'host-b', networkId: 'n' });
          const request = new Request(input.url, input);
          const deliver = await receiver!.prepareNetwork!(request.clone());
          expect(await receiver!.prepareNetwork!(request)).toBeUndefined();
          return deliver!(signal);
        },
      },
    });
    expect(await provision(a, b)).toEqual([201, 201]);
    expect(
      await a.service.calendarHostPair.send({
        targetHostId: 'host-b',
        grantId: 'grant-host-a-host-b',
        operation: 'list',
        body: listBody,
      }),
    ).toEqual({ items: [], from: 'host-b' });
    expect(b.forwarded).toHaveLength(1);
  });

  it('provisions both ends with the owner device, then sends one fixed signed route that B verifies', async () => {
    const { a, b } = await fixtures();
    expect(await provision(a, b)).toEqual([201, 201]);
    const result = await a.service.calendarHostPair.send({
      targetHostId: 'host-b',
      grantId: 'grant-host-a-host-b',
      operation: 'list',
      body: listBody,
    });
    expect(result).toEqual({ items: [], from: 'host-b' });
    expect(b.forwarded).toHaveLength(1);
    const forwarded = b.forwarded[0]!;
    expect(new URL(forwarded.url).pathname).toBe('/api/plugins/calendar/host-pair/list');
    expect(await forwarded.json()).toEqual(listBody);
    // The host stamps the verified sender and grant; the body never carries them.
    const caller = JSON.parse(forwarded.headers.get(PO_API_CALLER_FEDERATION_HEADER)!) as {
      principal: typeof OWNER;
      via: { callingHostId: string; grantId: string };
    };
    expect(caller.principal).toEqual(OWNER);
    expect(caller.via).toEqual({ callingHostId: 'host-a', grantId: 'grant-host-a-host-b' });
    // The receiver's package API parser needs a complete remote stamp, derived from the verified sender only.
    expect(forwarded.headers.get('x-po-api-caller-locality')).toBe('remote');
    expect(forwarded.headers.get('x-po-api-caller-device-id')).toBe('device');
    expect(forwarded.headers.get('x-po-api-caller-step-up')).toBe('not-required');
    expect(forwarded.headers.has('x-po-api-caller-access')).toBe(false);
    expect(poApiCallerFrom(forwarded.headers)).toMatchObject({ locality: 'remote', via: caller.via });
    expect(a.forwarded).toHaveLength(0);
    // A's pair ports report the owner-device consent from the pinned key, read live.
    expect(await a.service.calendarHostPair.grant({ callingHostId: 'host-a', targetHostId: 'host-b' })).toMatchObject({
      ownerDeviceConsent: true,
      revoked: false,
    });
    expect(a.service.calendarHostPair.self()).toMatchObject({ hostId: 'host-a', owner: OWNER });
  });

  it('refuses sending before any grant, and after the receiver or the sender revokes it', async () => {
    const { a, b } = await fixtures();
    const send = () =>
      a.service.calendarHostPair.send({
        targetHostId: 'host-b',
        grantId: 'grant-host-a-host-b',
        operation: 'get',
        body: { id: 'e' },
      });
    await expect(send()).rejects.toThrow('No current Calendar host pair consent');
    await provision(a, b);
    await expect(send()).resolves.toBeDefined();
    // Revoked on the receiver only: A still holds the grant, and B refuses at the boundary.
    const revoke = await b.service.requestNetwork(ownerRequest('host-b', 'DELETE', `${CONSENTS}/host-a/host-b`));
    expect(revoke?.status).toBe(204);
    await expect(send()).rejects.toThrow();
    expect(b.forwarded).toHaveLength(1);
    await provision(a, b);
    await expect(send()).resolves.toBeDefined();
    const revokedAtSender = await a.service.requestNetwork(
      ownerRequest('host-a', 'DELETE', `${CONSENTS}/host-a/host-b`),
    );
    expect(revokedAtSender?.status).toBe(204);
    await expect(send()).rejects.toThrow('No current Calendar host pair consent');
    expect(await a.service.calendarHostPair.grant({ callingHostId: 'host-a', targetHostId: 'host-b' })).toBeUndefined();
  });

  it('refuses a stale or changed roster, a bumped enrollment and a removed host on the next request', async () => {
    const { a, b } = await fixtures();
    await provision(a, b);
    const send = () =>
      a.service.calendarHostPair.send({
        targetHostId: 'host-b',
        grantId: 'grant-host-a-host-b',
        operation: 'list',
        body: listBody,
      });
    await expect(send()).resolves.toBeDefined();
    world.generations.set('host-b', 2);
    await expect(send()).rejects.toThrow();
    world.generations.clear();
    await expect(send()).resolves.toBeDefined();
    world.roster = { ...world.roster!, hosts: world.roster!.hosts.filter((entry) => entry.hostId !== 'host-a') };
    await expect(send()).rejects.toThrow();
    resetRoster();
    expect(b.forwarded).toHaveLength(2);
    // Roster authority that has lapsed admits no new grant either.
    world.roster = { ...world.roster!, expiresAt: now };
    expect(await provision(a, b, grantFor('host-a', 'host-b', { grantId: 'later' }))).toEqual([400, 400]);
  });

  it('admits only the exact Calendar pair grant from the owner device, for hosts in the roster', async () => {
    const { a, b } = await fixtures();
    const refused = async (patch: Record<string, unknown>) =>
      (await provision(a, b, grantFor('host-a', 'host-b', patch)))[0];
    expect(await refused({ workspaceId: 'w' })).toBe(400);
    expect(await refused({ constraints: { package: '@agimon-ai/po-calendar' } })).toBe(400);
    expect(await refused({ constraints: { package: '@agimon-ai/po-calendar', scope: 'host-pair', extra: 1 } })).toBe(
      400,
    );
    expect(await refused({ constraints: { package: 'other', scope: 'host-pair' } })).toBe(400);
    expect(await refused({ operations: ['calendar.workspace.list'] })).toBe(400);
    expect(await refused({ operations: [...OPS, pair('run-now')] })).toBe(400);
    expect(await refused({ operations: [] })).toBe(400);
    expect(await refused({ targetHostId: 'host-z' })).toBe(400);
    expect(await refused({ callingHostId: 'host-c', targetHostId: 'host-a' })).toBe(400);
    expect(await refused({ targetEnrollmentGeneration: 2 })).toBe(400);
    expect(await refused({ expiresAt: now + 31 * 24 * 3_600_000 })).toBe(400);
    expect(await refused({ revocationEpoch: 1 })).toBe(400);
    // Signed by some other key, not the pinned owner device.
    const stranger = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const forged = signEnvelope(stranger.privateKey, 'po/grant/v1', grantFor('host-a', 'host-b').payload);
    expect((await provision(a, b, forged))[0]).toBe(400);
    // Another person's proof cannot provision, list or revoke.
    const other = ownerRequest(
      'host-a',
      'POST',
      CONSENTS,
      JSON.stringify({ grant: grantFor('host-a', 'host-b') }),
      'mate',
    );
    expect((await a.service.requestNetwork(other))?.status).toBe(403);
    expect((await a.service.requestNetwork(ownerRequest('host-a', 'GET', CONSENTS, '', 'mate')))?.status).toBe(403);
    expect((await a.service.requestNetwork(ownerRequest('host-a', 'GET', CONSENTS)))?.status).toBe(200);
    expect(await a.service.calendarHostPair.grant({ callingHostId: 'host-a', targetHostId: 'host-b' })).toBeUndefined();
  });

  it('never accepts a workspace grant, a run-now route or a foreign path on the pair route', async () => {
    const { a, b } = await fixtures();
    await provision(a, b);
    // A workspace consent grant names a workspace and calendar.workspace operations: refused as a pair grant.
    expect(
      await provision(
        a,
        b,
        grantFor('host-a', 'host-b', {
          workspaceId: 'w',
          operations: ['calendar.workspace.list', 'calendar.workspace.update'],
        }),
      ),
    ).toEqual([400, 400]);
    // Only the four fixed routes exist; run-now and arbitrary paths are not pair routes at all.
    for (const path of [
      '/api/network/calendar-host-pair/run-now',
      '/api/network/calendar-host-pair/list/extra',
      '/api/network/calendar-host-pair/../fire',
    ]) {
      const response = await b.service.requestNetwork(ownerRequest('host-b', 'POST', path, '{}'));
      expect(response === undefined || response.status >= 400).toBe(true);
    }
    expect(b.forwarded).toHaveLength(0);
    // The owner's own device cannot use the host-to-host route: it needs a signed host request.
    const direct = await b.service.requestNetwork(
      ownerRequest('host-b', 'POST', '/api/network/calendar-host-pair/list', '{}'),
    );
    expect(direct?.status).toBe(401);
    expect(b.forwarded).toHaveLength(0);
  });

  it('fails closed on a node without the roster port or a plugin forwarder', async () => {
    resetRoster();
    const a = await host('host-a');
    const old = await host('host-b', { supported: false });
    // No roster port: the pair cannot be provisioned, so nothing is stored.
    expect(await provision(a, old)).toEqual([201, 400]);
    expect(await old.service.calendarHostPair.roster()).toBeUndefined();
    expect(
      await old.service.calendarHostPair.grant({ callingHostId: 'host-a', targetHostId: 'host-b' }),
    ).toBeUndefined();
    await expect(
      a.service.calendarHostPair.send({
        targetHostId: 'host-b',
        grantId: 'grant-host-a-host-b',
        operation: 'list',
        body: listBody,
      }),
    ).rejects.toThrow();
  });

  it('answers 503 and forwards nothing when the receiver has no plugin forwarder', async () => {
    resetRoster();
    const a = await host('host-a');
    const b = await host('host-b', { forward: false });
    expect(await provision(a, b)).toEqual([201, 201]);
    await expect(
      a.service.calendarHostPair.send({
        targetHostId: 'host-b',
        grantId: 'grant-host-a-host-b',
        operation: 'list',
        body: listBody,
      }),
    ).rejects.toThrow('Calendar host pair unavailable');
  });
});
