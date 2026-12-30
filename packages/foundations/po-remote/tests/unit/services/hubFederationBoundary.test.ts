import { generateKeyPairSync, sign } from 'node:crypto';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createFederationHomeAccess, createHubFederationBoundary, type HubTrustState } from '@agimon-ai/po-federation';
import { createNodePlatform, NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import {
  federationDigest as rawFederationDigest,
  federationKeyThumbprint as rawFederationKeyThumbprint,
  signEnvelope as rawSignEnvelope,
  type FederationJwk,
} from '@agimon-ai/po-web-security/deviceProof';
import { Hono } from 'hono';
import { afterEach, expect, it, vi } from 'vitest';

import { createHubDeviceTrust, createHubQrEnrollment } from '../../../src/services/hubDeviceTrust';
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

const databases: import('@agimon-ai/po-contract/sqlite').SqliteDatabase[] = [];
afterEach(async () => {
  for (const database of databases.splice(0)) await database.close();
});
async function open() {
  const database = await createNodePlatform().sqlite.open(':memory:', BACKGROUND_CONTEXT);
  databases.push(database);
  return database;
}
const person = { issuer: 'https://issuer.example', subject: 'person' };

it.each([false, true])(
  'mounted real-token admission observes downgrade, unshare, removed hosts and deletion without restart (delegated %s)',
  async (delegated) => {
    const time = 1_000_000;
    const issuer = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const device = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const publicKey = device.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
    const host = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const hostPublicKey = host.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
    let hostCurrent = true;
    let callingGeneration = 1;
    let targetGeneration = 1;
    const jwks = { keys: [{ ...issuer.publicKey.export({ format: 'jwk' }), kid: 'key' } as FederationJwk] };
    const state = {
      hostId: 'home',
      publicKey,
      owner: person,
      pins: [{ person, publicKey, deviceKeyId: 'device', revocationEpoch: 0, source: 'qr' as const }],
      usedProofs: [],
      issuers: [{ issuer: person.issuer, jwks, fetchedAt: time }],
    };
    const trust = createHubDeviceTrust({
      hostCrypto,
      crypto: NodeWebSecurityCryptoLive,
      hostId: 'home',
      publicKey,
      now: () => time,
      store: { read: () => state, save: () => true },
      accountDevice: async () => ({ publicKey, trust: 'hub', revoked: false, revocationEpoch: 0 }),
    });
    let deleted = false;
    const accountDeleted = vi.fn(async () => undefined);
    const database = await open();
    const access = await createFederationHomeAccess(database);
    await access.share('w', person, ['view', 'run']);
    await access.consent('w', person, 'caller', ['run']);
    const signedGrant = signEnvelope(device.privateKey, 'po/grant/v1', {
      ...person,
      grantId: 'saved',
      deviceKeyId: 'device',
      revocationEpoch: 0,
      networkId: 'n',
      workspaceId: 'w',
      callingHostId: 'caller',
      targetHostId: 'home',
      operations: ['run'],
      constraints: {},
      issuedAt: time,
      notBefore: time,
      expiresAt: time + 3600_000,
      redelegable: false,
    });
    const boundary = await createHubFederationBoundary({
      crypto: NodeWebSecurityCryptoLive,
      database,
      trust,
      hostId: 'home',
      now: () => time,
      fetch: async () =>
        Response.json(
          deleted ? [{ sequence: 1, subject: person.subject, deviceId: null, epoch: null, createdAt: time }] : [],
        ),
      hostKey: async () => (hostCurrent ? hostPublicKey : undefined),
      hostEnrollmentGeneration: async (hostId) => (hostId === 'caller' ? callingGeneration : targetGeneration),
      authorize: (caller, input, grant) => access.permits(caller, input.workspaceId, 'run', 'run', grant),
      accountDeleted,
      resolve: async () => ({ networkId: 'n', org: 'org', workspaceId: 'w', operation: 'run' }),
    });
    const claims = {
      iss: person.issuer,
      sub: person.subject,
      aud: 'n',
      org: 'org',
      org_role: 'owner',
      cnf: { jkt: federationKeyThumbprint(delegated ? hostPublicKey : publicKey) },
      iat: time / 1000,
      exp: time / 1000 + 600,
      jti: 'issued',
      ...(delegated ? { act: { hostId: 'caller' }, grant: 'saved' } : {}),
      revocation_epoch: 0,
    };
    const prefix = [
      Buffer.from(JSON.stringify({ alg: 'ES256', kid: 'key' })).toString('base64url'),
      Buffer.from(JSON.stringify(claims)).toString('base64url'),
    ].join('.');
    const token = `${prefix}.${sign('sha256', Buffer.from(prefix), { key: issuer.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
    const request = () =>
      new Request('https://hub/op', {
        method: 'POST',
        body: '{}',
        headers: {
          'x-po-identity-token': token,
          ...(delegated ? { 'x-po-federation-grant': JSON.stringify(signedGrant) } : {}),
          'x-po-federation-envelope': JSON.stringify(
            signEnvelope(
              delegated ? host.privateKey : device.privateKey,
              delegated ? 'po/host-request/v1' : 'po/request/v1',
              {
                ...(delegated
                  ? {
                      callingHostId: 'caller',
                      grantId: 'saved',
                      delegatedTokenHash: federationDigest(token),
                      actingPrincipal: person,
                    }
                  : {}),
                issuer: person.issuer,
                subject: person.subject,
                tokenHash: federationDigest(token),
                deviceKeyId: 'device',
                destinationHostId: 'home',
                networkId: 'n',
                workspaceId: 'w',
                method: 'POST',
                canonicalTarget: '/op',
                bodyDigest: federationDigest('{}'),
                nonce: crypto.randomUUID(),
                issuedAt: time,
                expiresAt: time + 60_000,
              },
            ),
          ),
        },
      });
    const app = new Hono();
    app.post('/op', async (context) =>
      (await boundary.verify(context.req.raw.clone()))
        ? context.json({ ok: true })
        : context.json({ error: 'Refused' }, 403),
    );
    expect((await app.request(request())).status).toBe(200);
    await access.share('w', person, ['view']);
    expect((await app.request(request())).status).toBe(403);
    await access.share('w', person, []);
    expect((await app.request(request())).status).toBe(403);
    await access.share('w', person, ['run']);
    expect((await app.request(request())).status).toBe(200);
    if (delegated) {
      hostCurrent = false;
      expect((await app.request(request())).status).toBe(403);
      hostCurrent = true;
      callingGeneration = 2;
      expect((await app.request(request())).status).toBe(403);
      callingGeneration = 1;
      targetGeneration = 2;
      expect((await app.request(request())).status).toBe(403);
      targetGeneration = 1;
      expect((await app.request(request())).status).toBe(200);
    }
    expect(accountDeleted).not.toHaveBeenCalled();
    deleted = true;
    expect((await app.request(request())).status).toBe(403);
    expect(accountDeleted).toHaveBeenCalledOnce();
  },
);

it('saves the QR pin and signed reconnect identity together once, including replay protection', async () => {
  const host = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const device = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const publicKey = host.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const devicePublicKey = device.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const now = () => 100000;
  let state: HubTrustState = { pins: [], usedProofs: [] };
  const save = vi.fn((next: HubTrustState) => {
    state = next;
    return true;
  });
  const ports = { hostId: 'host', publicKey, now };
  const trust = createHubDeviceTrust({
    hostCrypto,
    crypto: NodeWebSecurityCryptoLive,
    ...ports,
    store: { read: () => structuredClone(state), save },
  });
  const tag = 'po/hub-enrollment/v1';
  const enroll = createHubQrEnrollment({
    hostCrypto,
    crypto: NodeWebSecurityCryptoLive,
    ...ports,
    trust,
    sign: (payload) => signEnvelope(host.privateKey, tag, payload),
  });
  const proof = signEnvelope(device.privateKey, tag, {
    ...person,
    hostId: 'host',
    hostPublicKey: publicKey,
    devicePublicKey,
    deviceKeyId: 'key',
    pairingId: 'pair',
    pairedAt: now(),
    issuedAt: now(),
    expiresAt: now() + 60000,
  });
  const [first, replay] = await Promise.all([enroll('pair', proof, 'trusted'), enroll('pair', proof, 'other')]);
  expect(first).toBeDefined();
  expect(replay).toBeUndefined();
  expect(save).toHaveBeenCalledOnce();
  expect(state.pins).toMatchObject([{ pairingId: 'pair', trustedDeviceId: 'trusted' }]);
  expect(state.usedProofs).toContain('qr:pair');
});
